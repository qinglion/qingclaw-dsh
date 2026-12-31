// Web e2e scenarios: live-turn interactions — running-draft submission,
// cancellation, error surfacing, transient-retry recovery, and retry
// exhaustion, all through the real composition and wire. The model adapter is
// dsh-llm-replay with override
// sidecars: `hang` (+ a readyFile marker) makes mid-stream cancel
// deterministic by construction, `throw` entries express provider failures by
// stable code, and `{ patches }` augmentation injects transient throws before
// (or instead of) the recorded success so llm-retry's recovery and exhaustion
// are proven end-to-end in the browser. Sidecar CONTENT is authored here
// (single-sourced against the fixture via deriveReplayScript — no committed
// copy of recorded chunks); the file is a per-run artifact in the temp
// workspace. One recorded base fixture serves every scenario.
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import type { Browser, Locator, Page } from 'playwright'
import { chromium } from 'playwright'
import { afterEach, describe, expect, it, onTestFailed, onTestFinished, vi } from 'vitest'
import type { AccountView } from '@deepseek-ai/dsh-deepseek-account/types'
import type {} from '@deepseek-ai/dsh-deepseek-account'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { RetryPolicyConfig, StreamChunk, ToolCallId } from '@deepseek-ai/dsh-llm'
import { deriveReplayScript, parseSessionLog } from '@deepseek-ai/dsh-llm-replay'
import type { ReplayEntry, ReplayOverrideDoc } from '@deepseek-ai/dsh-llm-replay'
import { interruptedTurnClosers, type SessionEvent } from '@deepseek-ai/dsh-session'
import {
  assertFixtureInventory, captureExpandedTurnProcessAria, captureStableAria,
  compareOrRefreshGolden, fixtureUserPrompts,
  launchWebScaffold, parseSeedFixture, recordFixture, renderSeedFixture, seedSession,
  watchConsole, webSnapshotMode, type LaunchOptions, type WebScaffold,
} from './scaffold.ts'
import { connectFreshWorkspace, newEnglishPage, saveFailureShot, writeComposerDraft } from './support.ts'

const SNAPSHOT_DIR = fileURLToPath(new URL('../../../snapshots/web/live-interactions', import.meta.url))
const FIXTURE = join(SNAPSHOT_DIR, 'session.v3.jsonl')
// One golden pins the empty mid-turn loading state, one pins the sendable draft
// state, and the other four capture what remains after cancel, after a
// non-retryable failure, after retry recovery, and after retry exhaustion.
const CANCEL_EXPECTED = join(SNAPSHOT_DIR, 'cancel.expected.md')
const CANCEL_EXPANDED_EXPECTED = join(SNAPSHOT_DIR, 'cancel-expanded.expected.md')
const LOADING_EXPECTED = join(SNAPSHOT_DIR, 'loading.expected.md')
const RUNNING_DRAFT_EXPECTED = join(SNAPSHOT_DIR, 'running-draft.expected.md')
const ERROR_EXPECTED = join(SNAPSHOT_DIR, 'error-auth.expected.md')
const RETRY_EXPECTED = join(SNAPSHOT_DIR, 'retry.expected.md')
const RETRY_EXPANDED_EXPECTED = join(SNAPSHOT_DIR, 'retry-expanded.expected.md')
const RETRY_REQUEST_EXPECTED = join(SNAPSHOT_DIR, 'retry-request.expected.md')
const RETRY_EXHAUSTED_EXPECTED = join(SNAPSHOT_DIR, 'retry-exhausted.expected.md')
const MODE = webSnapshotMode()
const AUTH_PROVIDER_MESSAGE = 'Authentication Fails, Your api key: sk-preview-secret is invalid'
const QUOTA_NOTICE = 'Not enough credits. Top up with the model provider, then send the message again.'

const qingclawOverlay = {
  extraOverlayPath: fileURLToPath(new URL('./qingclaw-credits.overlay.yml', import.meta.url)),
  extraInstallAnchors: ['qingclaw-platform', 'qingclaw-account'].map(name =>
    fileURLToPath(new URL(`../../../packages/client/${name}/package.json`, import.meta.url))),
}

const continuationOverlay = {
  extraOverlayPath: [qingclawOverlay.extraOverlayPath, fileURLToPath(new URL('./qingclaw-continuation.overlay.yml', import.meta.url))],
  extraInstallAnchors: [...qingclawOverlay.extraInstallAnchors,
    fileURLToPath(new URL('../../../packages/bundle/qingclaw/package.json', import.meta.url))],
  replayProviders: [{
    id: 'deepseek-account', name: 'QingClaw',
    models: [{ id: 'deepseek-v4-flash', name: 'DeepSeek-V4-Flash', contextWindow: 128_000 }],
  }],
}

function mockCredits(world: WebScaffold, credits: { quotaRemaining: number; quotaHeld: number; quotaTotal?: number }) {
  const account = world.ctx.deepseekAccount
  const state: AccountView = {
    status: 'credential-stored', attempt: null,
    links: { usageUrl: 'https://qingclaw.test/usage', topUpUrl: 'https://qingclaw.test/top_up' },
  }
  const readProfile = vi.spyOn(account, 'getProfile').mockResolvedValue({
    status: 'ready', value: { id: null, name: '演示账号', contact: null, quotaTotal: 1, ...credits },
  })
  const mocks = [
    readProfile,
    vi.spyOn(account, 'getState').mockResolvedValue(state),
    vi.spyOn(account, 'watch').mockImplementation(async function* (signal) {
      yield { type: 'snapshot', state }
      if (signal.aborted) return
      await new Promise<void>((resolve) => { signal.addEventListener('abort', () => { resolve() }, { once: true }) })
    }),
  ]
  onTestFinished(() => { mocks.forEach((mock) => { mock.mockRestore() }) })
  return readProfile
}

function mockGrant(world: WebScaffold) {
  const account = world.ctx.deepseekAccount
  const grant = vi.spyOn(account, 'getPlatformSession').mockResolvedValue({
    origin: 'https://qingclaw.com', token: 'fixture', userId: null, requestHeaders: {},
  })
  onTestFinished(() => { grant.mockRestore() })
}

function watchContinuations(page: Page) {
  const submissions: string[] = []
  page.on('request', (request) => {
    if (new URL(request.url()).pathname.endsWith('/api/qingclaw/continue')) submissions.push(request.method())
  })
  return submissions
}

async function checkRecoveryCard(card: Locator, guidance: string, actions: string[]) {
  expect(await card.locator('details, summary').count()).toBe(0)
  expect(await card.ariaSnapshot()).toBe([
    '- status:',
    '  - strong: 进度已保存',
    `  - text: ${guidance}`,
    ...actions.map(label => `  - button "${label}"`),
  ].join('\n'))
  const topUp = card.page().getByRole('button', { name: '去充值', exact: true })
  expect(await topUp.count()).toBe(actions.includes('去充值') ? 1 : 0)
  const layout = await card.evaluate((element) => {
    const targets = Array.from(element.querySelectorAll('button'))
    return {
      heights: targets.map(target => target.getBoundingClientRect().height),
      overflow: [element, ...targets, document.documentElement].some(node => node.scrollWidth > node.clientWidth),
    }
  })
  expect(layout.overflow).toBe(false)
  expect(layout.heights).toHaveLength(actions.length)
  for (const height of layout.heights) expect(height).toBeGreaterThanOrEqual(44)
}

function textChunks(text: string): StreamChunk[] {
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text },
    { type: 'block-end', index: 0, block: { type: 'text', text } },
  ]
}

function toolChunks(name: string, input: object, index: number): StreamChunk[] {
  const id = brandString<ToolCallId>(`call_${name}_${index}`)
  const args = JSON.stringify(input)
  return [
    { type: 'block-start', index, blockType: 'tool-call' },
    { type: 'tool-call-delta', index, id, name, argumentsDelta: args },
    { type: 'block-end', index, block: { type: 'tool-call', id, name, arguments: args } },
  ]
}

function step(chunks: StreamChunk[], kind: 'stop' | 'tool-calls' | 'max-tokens'): ReplayEntry {
  return { kind: 'chunks', chunks: [
    ...chunks,
    { type: 'usage', usage: { inputTokens: 10, outputTokens: 10 } },
    { type: 'finish', reason: { kind } },
  ] }
}

function toolStep(name: string, input: object, reply?: string): ReplayEntry {
  if (reply === undefined) return step(toolChunks(name, input, 0), 'tool-calls')
  return step([...textChunks(reply), ...toolChunks(name, input, 1)], 'tool-calls')
}

/** Save the synthetic account view only when an evidence directory was requested. */
async function creditScreenshot(page: Page, name: string) {
  const dir = process.env.DSH_QUOTA_SCREENSHOT_DIR
  if (dir) await page.screenshot({ path: join(dir, `${name}.png`), animations: 'disabled' })
}

// The recorded base: one text-only turn whose derived script the sidecars
// patch. Kept deliberately tool-free so the derived script is exactly one
// model call.
const PROMPT = 'Reply with a one-sentence description of event sourcing, then stop.'
const RUNNING_DRAFT = 'Queue this follow-up while the current turn is running.'
const RETRY_PARTIAL = 'This partial reply must disappear when the attempt fails.'

/** turn/end reasons observed, in order. */
function turnEndReasons(events: SessionEvent[]): string[] {
  return events
    .filter(e => e.type === 'turn/end')
    .map(e => (e as SessionEvent & { data: { reason: { kind: string } } }).data.reason.kind)
}

describe('web e2e: live-turn interactions (cancel / error / retry)', () => {
  let scaffold: WebScaffold | undefined
  let browser: Browser | undefined
  let page: Page
  let tripwire: ReturnType<typeof watchConsole>
  let sessionEvents: SessionEvent[]
  let sidecarDir: string | undefined

  afterEach(async () => {
    // scaffold.close() failures MUST fail the scenario: assertConsumed() is
    // the fixture-drift tripwire and cleanup problems are real defects. Run
    // every teardown step regardless, then rethrow what failed.
    const failures: unknown[] = []
    await browser?.close().catch((error: unknown) => failures.push(error))
    browser = undefined
    const closing = scaffold
    scaffold = undefined
    await closing?.close().catch((error: unknown) => failures.push(error))
    if (sidecarDir !== undefined) await rm(sidecarDir, { recursive: true, force: true }).catch((error: unknown) => failures.push(error))
    sidecarDir = undefined
    if (failures.length === 1) throw failures[0]
    if (failures.length > 1) throw new AggregateError(failures, 'live-interactions teardown failed')
  })

  /** Boot scaffold + page with an optional override doc materialized per run. */
  async function launch(
    buildOverride?: (sidecarHome: string) => ReplayOverrideDoc,
    retryPolicy?: RetryPolicyConfig,
    overlays?: Pick<LaunchOptions, 'extraOverlayPath' | 'extraInstallAnchors' | 'replayProviders'>,
  ): Promise<void> {
    sessionEvents = []
    let overridePath: string | undefined
    if (buildOverride !== undefined) {
      // The sidecar CONTENT is authored in this spec; the file is a per-run
      // artifact minted in a spec-owned temp dir. It must exist BEFORE the
      // scaffold boots — installLlmReplay resolves the script at install.
      sidecarDir = await mkdtemp(join(tmpdir(), 'dsh-web-e2e-sidecar-'))
      overridePath = join(sidecarDir, 'replay.override.json')
      await writeFile(overridePath, JSON.stringify(buildOverride(sidecarDir)))
    }
    scaffold = await launchWebScaffold({
      ...overlays,
      replayFixture: FIXTURE,
      // Throughput snapshots need a nonzero interval between replayed chunks.
      paceMs: 1,
      ...(overridePath === undefined ? {} : { replayOverride: overridePath }),
      ...(overridePath === undefined ? {} : { compareReplaySession: false }),
      ...(retryPolicy === undefined ? {} : { replayRetryPolicy: retryPolicy }),
    })
    scaffold.ctx.on('session/event', (_session, event: SessionEvent) => { sessionEvents.push(event) })
    browser = await chromium.launch()
    page = await newEnglishPage(browser)
    tripwire = watchConsole(page)
    await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
    await page.waitForSelector('[class*="frame"]', { timeout: 30_000 })
    // Fresh world: connect a Workspace so the composer scenarios start live.
    await connectFreshWorkspace(page, scaffold.workspaceCwd)
  }

  /**
   * Type the prompt and send, with the settled barrier pre-armed.
   * Returned WRAPPED ({ settled }) — a bare returned promise would be
   * flattened by the caller's await, blocking on turn/end before the caller
   * can act mid-turn (the cancel scenario's whole point).
   */
  async function sendPrompt(timeoutMs?: number, prompt = PROMPT): Promise<{ settled: ReturnType<WebScaffold['whenTurnSettled']> }> {
    const input = page.locator('[data-composer-input]').first()
    await input.waitFor({ timeout: 10_000 })
    const settled = scaffold!.whenTurnSettled(timeoutMs)
    await input.fill(prompt)
    await input.press('Enter')
    return { settled }
  }

  it.skipIf(MODE !== 'record')('records the base fixture live through the composer', async () => {
    await launch()
    onTestFailed(() => saveFailureShot(page, 'web-e2e-interactions-record'))
    const { settled } = await sendPrompt(180_000)
    const sessionId = await settled
    await recordFixture(scaffold!, sessionId, FIXTURE)
  }, 200_000)

  it.skipIf(MODE === 'record')('matches the canonical persisted session', async () => {
    await launch()
    const { settled } = await sendPrompt(30_000)
    await settled
  })

  it.skipIf(MODE === 'record')('links reply receipt and visible Markdown only in the opt-in diagnostic preview', async () => {
    const reply = 'Synthetic closing paragraph'
    const operationId = '10000000-1234-4321-8abc-100000000001'
    await launch(() => [{ kind: 'chunks', chunks: [
      { type: 'block-start', index: 0, blockType: 'text' },
      { type: 'text-delta', index: 0, text: reply },
      { type: 'block-end', index: 0, block: { type: 'text', text: reply } },
      { type: 'usage', usage: { inputTokens: 8, outputTokens: 4 } },
      { type: 'finish', reason: { kind: 'stop' } },
    ] }], undefined, {
      extraOverlayPath: fileURLToPath(new URL('./qingclaw-feedback.overlay.yml', import.meta.url)),
      extraInstallAnchors: [fileURLToPath(new URL('../../../packages/client/qingclaw-feedback/package.json', import.meta.url))],
    })
    const replay = scaffold!.ctx.on('llm/stream', async function* (_request, next) {
      const startedAt = Date.now()
      for await (const chunk of next()) {
        if (chunk.type !== 'finish') yield chunk
        else yield { ...chunk, requestTiming: { startedAt, deliveryOperationId: operationId, sseEnd: 'done', responseBodyEndMs: 42 } }
      }
    })
    const requests: string[] = []
    page.on('request', (request) => {
      if (new URL(request.url()).pathname.endsWith('/api/qingclaw-feedback')) requests.push(request.method())
    })
    try {
      const { settled } = await sendPrompt(30_000)
      await settled
      await page.locator('[data-text-interaction-source]').getByText(reply, { exact: true }).waitFor({ timeout: 10_000 })
      await page.getByRole('button', { name: 'Feedback', exact: true }).click()
      const dialog = page.getByRole('dialog', { name: 'Feedback', exact: true })
      const attach = dialog.getByRole('checkbox', { name: 'Include diagnostic logs' })
      expect(await attach.isChecked()).toBe(false)
      expect(requests).toEqual([])
      await attach.check()
      await dialog.locator('summary').click({ timeout: 10_000 })
      const preview = await dialog.locator('pre').innerText()
      expect(preview).not.toContain(reply)
      expect(JSON.parse(preview)).toMatchObject({ events: [
        { outcome: 'succeeded', phase: 'network', operation_id: operationId, duration_ms: 42 },
        { outcome: 'succeeded', phase: 'render', operation_id: operationId },
      ] })
      await attach.uncheck()
      expect(await dialog.locator('pre').count()).toBe(0)
      expect(requests).toEqual(['GET'])
      expect(tripwire.pageErrors).toEqual([])
    } finally {
      replay()
    }
  }, 90_000)

  it.skipIf(MODE === 'record')('cancels a hung stream deterministically via the readyFile marker', async () => {
    expect(fixtureUserPrompts(await readFile(FIXTURE, 'utf8'))).toEqual([PROMPT])
    let marker = ''
    await launch((sidecarHome) => {
      marker = join(sidecarHome, '.hang-ready')
      return { patches: [{ at: 0, entry: { kind: 'hang', readyFile: marker } }] }
    })
    onTestFailed(() => saveFailureShot(page, 'web-e2e-cancel'))
    const { settled } = await sendPrompt()
    // The marker IS the synchronization: the stream is provably parked in the
    // hang (prefix chunks delivered to the loop) before the stop click.
    await expect.poll(() => existsSync(marker), { timeout: 15_000 }).toBe(true)
    await expect.poll(
      () => page.getByRole('status').filter({ hasText: 'Deep diving' }).isVisible(),
      { timeout: 10_000 },
    ).toBe(true)
    await page.locator('[data-streaming="true"]:not([inert] *)')
      .getByText('partial', { exact: true })
      .waitFor({ timeout: 30_000 })
    const loadingSnapshot = await captureStableAria(page, '[class*="centerCol"]', scaffold!.workspaceCwd)
    await compareOrRefreshGolden(LOADING_EXPECTED, loadingSnapshot, MODE)

    const input = page.locator('[data-composer-input]').first()
    await input.fill(RUNNING_DRAFT)
    // The running primary names its delivery: the default busy-state
    // preference is Queue, so the button reads Queue rather than plain Send.
    const send = page.getByRole('button', { name: 'Queue message', exact: true })
    await send.waitFor({ timeout: 10_000 })
    expect(await page.getByRole('button', { name: 'Stop generating', exact: true }).count()).toBe(0)
    expect(await page.getByRole('button', { name: 'Send message', exact: true }).count()).toBe(0)
    const runningDraftSnapshot = await captureStableAria(page, '[class*="centerCol"]', scaffold!.workspaceCwd)
    await compareOrRefreshGolden(RUNNING_DRAFT_EXPECTED, runningDraftSnapshot, MODE)
    await send.click()
    await expect.poll(() => input.textContent(), { timeout: 10_000 }).toBe('')
    const queuedRow = page.locator('[data-queue-dock]').getByRole('listitem').filter({ hasText: RUNNING_DRAFT })
    await queuedRow.waitFor({ timeout: 10_000 })
    await page.getByRole('button', { name: 'Stop generating', exact: true }).waitFor({ timeout: 10_000 })
    await queuedRow.getByRole('button', { name: 'Remove queued message' }).click()
    await expect.poll(() => queuedRow.count(), { timeout: 10_000 }).toBe(0)

    const stopButton = page.getByRole('button', { name: 'Stop generating' })
    await stopButton.hover()
    await page.getByRole('tooltip', { name: 'Stop generating Esc Esc', exact: true }).waitFor()
    await stopButton.click()
    await settled
    expect(turnEndReasons(sessionEvents).at(-1)).toBe('aborted')
    // Composer recovered; no streaming node lingers. The host settled first
    // (awaited above), but the abort frame reaches the browser over SSE — the
    // frozen-partial swap is eventually consistent, so poll rather than count.
    await expect.poll(() => page.locator('[data-composer-input]').first().isEnabled(), { timeout: 10_000 }).toBe(true)
    await expect.poll(() => page.locator('[data-streaming="true"]:not([inert] *)').count(), { timeout: 10_000 }).toBe(0)
    await expect.poll(() => page.getByRole('tooltip').count()).toBe(0)
    // Golden of the aborted end-state: the prompt bubble plus the frozen
    // partial ('partial' is the hang entry's replayed prefix) and no more.
    const snapshot = await captureStableAria(page, '[class*="centerCol"]', scaffold!.workspaceCwd)
    await compareOrRefreshGolden(CANCEL_EXPECTED, snapshot, MODE)
    const expanded = await captureExpandedTurnProcessAria(
      page,
      '[class*="centerCol"]',
      scaffold!.workspaceCwd,
    )
    await compareOrRefreshGolden(CANCEL_EXPANDED_EXPECTED, expanded, MODE)
    expect(tripwire.pageErrors).toEqual([])
    expect(tripwire.warnings).toEqual([])
  }, 120_000)

  it.skipIf(MODE === 'record')('surfaces a non-retryable AUTH failure without retrying', async () => {
    await launch(() => ({
      patches: [{ at: 0, entry: { kind: 'throw', chunks: [], message: AUTH_PROVIDER_MESSAGE, code: 'AUTH' } }],
    }))
    onTestFailed(() => saveFailureShot(page, 'web-e2e-error-auth'))
    const { settled } = await sendPrompt()
    await settled
    expect(turnEndReasons(sessionEvents).at(-1)).toBe('error')
    // AUTH is outside llm-retry's retryable set: no retry record.
    expect(sessionEvents.filter(e => e.type === 'llm/retry').length).toBe(0)
    await expect.poll(() => page.locator('[data-composer-input]').first().isEnabled(), { timeout: 10_000 }).toBe(true)
    expect(await page.locator('[data-streaming="true"]:not([inert] *)').count()).toBe(0)
    const errorStatus = page.getByRole('status').filter({ hasText: 'This turn failed' })
    await errorStatus.waitFor({ timeout: 10_000 })
    expect(await errorStatus.textContent()).toContain('Authentication failed. Check your model provider credentials and try again.')
    expect(await errorStatus.textContent()).toContain('AUTH')
    expect(await page.locator('body').textContent()).not.toContain('sk-preview-secret')
    const snapshot = await captureStableAria(page, '[class*="centerCol"]', scaffold!.workspaceCwd)
    await compareOrRefreshGolden(ERROR_EXPECTED, snapshot, MODE)
    await page.getByRole('tab', { name: 'Trajectory' }).click()
    const requestMarker = page.locator('tr[data-request-only="true"]').last()
      .getByRole('button', { name: /Request #/ })
    await requestMarker.click()
    await page.getByText('API key is invalid', { exact: true }).waitFor({ timeout: 10_000 })
    expect(await page.locator('body').textContent()).not.toContain('sk-preview-secret')
    expect(tripwire.pageErrors).toEqual([])
    expect(tripwire.warnings).toEqual([])
  }, 120_000)

  it.skipIf(MODE === 'record').each(['QUOTA', 'ACCOUNT_QUOTA'])(
    'retains a %s failure after its Web notice expires and history reloads', async (code) => {
      await launch(() => ({
        patches: [{ at: 0, entry: { kind: 'throw', chunks: [], message: 'Provider quota exhausted', code } }],
      }))
      onTestFailed(() => saveFailureShot(page, `web-e2e-quota-${code}`))
      const { settled } = await sendPrompt()
      await settled
      const notice = page.getByRole('alert').filter({ hasText: QUOTA_NOTICE })
      await notice.waitFor({ timeout: 10_000 })
      expect(await page.getByRole('dialog').count()).toBe(0)
      const failure = page.getByRole('status').filter({ hasText: code })
      await failure.waitFor({ timeout: 10_000 })
      expect(await failure.textContent()).toContain(QUOTA_NOTICE)
      await notice.waitFor({ state: 'hidden', timeout: 10_000 })
      expect(await failure.isVisible()).toBe(true)
      const expected = fileURLToPath(new URL(`./expected/quota-notice/${code.toLowerCase()}.expected.md`, import.meta.url))
      const persistedFailure = await failure.ariaSnapshot()
      await compareOrRefreshGolden(expected, persistedFailure, MODE)

      await page.reload({ waitUntil: 'load' })
      await failure.waitFor({ timeout: 15_000 })
      expect(await failure.ariaSnapshot()).toBe(persistedFailure)
      expect(await notice.count()).toBe(0)
      expect(await page.getByRole('dialog').count()).toBe(0)
      expect(tripwire.pageErrors).toEqual([])
    }, 120_000,
  )

  it.skipIf(MODE === 'record')('opens QingClaw usage from the balance menu in the full settings window', async () => {
    await launch(() => [{ kind: 'chunks', chunks: [
      { type: 'block-start', index: 0, blockType: 'text' },
      { type: 'text-delta', index: 0, text: '模拟审查已完成。' },
      { type: 'block-end', index: 0, block: { type: 'text', text: '模拟审查已完成。' } },
      { type: 'usage', usage: { inputTokens: 8, outputTokens: 24 } },
      { type: 'finish', reason: { kind: 'stop' } },
    ] }], undefined, qingclawOverlay)
    const { settled } = await sendPrompt(30_000, '股权转让协议审查与修订')
    const session = { session_id: await settled }
    mockCredits(scaffold!, { quotaRemaining: 7385.6, quotaHeld: 85.3, quotaTotal: 10_000 })
    await scaffold!.ctx.settings.update('locale', { preference: 'zh' })
    const review = { session_id: 'mnemon-review-owner-v1-12345678-1234-4123-8123-123456789abc', charged_micro: '14000000' }
    const amount = { charged_micro: '2628400000', settled_count: 123 }
    const models = [
      { model: 'deepseek-flash', kind: 'text', charged_micro: '2428400000', settled_count: 97 },
      { model: 'tool:ocr', kind: 'parse', charged_micro: '120000000', settled_count: 10 },
      { model: 'tool:search', kind: 'search', charged_micro: '80000000', settled_count: 16 },
    ]
    const asOf = '2026-12-19T14:34:00+08:00'
    await page.route('**/api/qingclaw-account/usage?*', async (route) => {
      const params = new URL(route.request().url()).searchParams
      const history = params.has('history')
      function charge(i: number) {
        if (i < 10) return { kind: 'parse', model: 'tool:ocr', units: 7, charged_micro: '12000000' }
        if (i < 26) return { kind: 'search', model: 'tool:search', units: 1, charged_micro: '5000000' }
        return { kind: 'text', model: 'deepseek-flash', units: 0, charged_micro: '25150000' }
      }
      const orders = Array.from({ length: history ? 122 : 20 }, (_, i) => ({
        session_id: i === 0 && !history ? '' : session.session_id, turn: i === 0 && !history ? 0 : 3,
        step: 122 - i, closed_at: asOf, input_tokens: 0, cache_read_tokens: 0, output_tokens: 0,
        ...charge(i),
      }))
      if (history) orders.push({
        ...review, turn: 0, step: 1, closed_at: asOf, input_tokens: 2000, cache_read_tokens: 100000, output_tokens: 750,
        kind: 'text', model: 'deepseek-flash', units: 0,
      })
      const data = { ...amount, period: params.get('period'), as_of: asOf, orders }
      await route.fulfill({ json: history ? { ...data, recovered: 1 } : {
        ...data, session_count: 2, total_count: 123, turn_count: 0,
        unassigned_micro: '12000000', unassigned_count: 1, unassigned_turn_micro: review.charged_micro, unassigned_turn_count: 1,
        sessions: [{ ...session, settled_count: 121, charged_micro: '2602400000' }, { ...review, settled_count: 1 }], models, turns: [],
      } })
    })
    await page.reload({ waitUntil: 'load' })
    // Leave the billed session first. Closing settings alone must not satisfy this test.
    const original = page.locator(`[data-conversation-session="${session.session_id}"]`)
    await original.waitFor({ timeout: 15_000 })
    await page.getByRole('button', { name: '新建会话', exact: true }).last().click({ timeout: 10_000 })
    await original.waitFor({ state: 'hidden', timeout: 10_000 })
    await page.getByRole('button', { name: /^账户余额 · /u }).click({ timeout: 15_000 })
    expect(await page.getByText('任务暂占', { exact: true }).isVisible()).toBe(true)
    expect(await page.getByText('当前可用', { exact: true }).isVisible()).toBe(true)
    expect(await page.getByText('总额度', { exact: true }).count()).toBe(0)
    await page.getByText('管理用量', { exact: true }).click()
    const dialog = page.getByRole('dialog', { name: '设置' })
    await dialog.getByRole('heading', { name: '使用情况和计费' }).waitFor({ timeout: 10_000 })
    expect(await dialog.boundingBox()).toMatchObject({ x: 0, y: 0, ...page.viewportSize() })
    expect(await dialog.getByRole('button', { name: '去充值' }).isEnabled()).toBe(true)
    expect(await dialog.getByRole('button', { name: '账号与余额' }).count()).toBe(0)
    const previous = dialog.getByRole('button', { name: /调用 121 次/u })
    await previous.waitFor({ timeout: 10_000 })
    expect(await previous.textContent()).toContain('2,602 额度')
    expect(await dialog.getByText('当前可用 · 7,386', { exact: true }).count()).toBe(1)
    expect(await dialog.getByText('7,471', { exact: true }).count()).toBe(1)
    expect(await dialog.getByText('剩余 75%', { exact: true }).count()).toBe(1)
    expect(await dialog.getByText(/总额度|10,000/u).count()).toBe(0)
    const hold = dialog.getByText('任务暂占 · 85', { exact: true })
    const memory = dialog.getByRole('button', { name: /后台记忆复盘/u })
    const expected = fileURLToPath(new URL('./expected/quota-notice/usage.expected.md', import.meta.url))
    await compareOrRefreshGolden(expected, [await hold.ariaSnapshot(), await memory.ariaSnapshot()].join('\n'), MODE)
    expect(await dialog.textContent()).not.toMatch(/\d+\.\d+ 额度/u)
    await dialog.getByRole('button', { name: '核对本机历史' }).scrollIntoViewIfNeeded()
    await dialog.getByRole('button', { name: '核对本机历史' }).click()
    await dialog.getByText(/已将 1 次调用归回原对话/u).waitFor({ timeout: 10_000 })
    const conversation = dialog.getByRole('button', { name: /调用 122 次/u })
    await conversation.waitFor({ timeout: 10_000 })
    expect(await conversation.textContent()).toContain('股权转让协议')
    expect(await conversation.textContent()).toContain('2,614 额度')
    expect(await memory.textContent()).toContain('14 额度')
    await memory.click()
    await dialog.getByText('调用明细', { exact: true }).waitFor()
    expect(await dialog.getByRole('button', { name: '打开对话' }).count()).toBe(0)
    await dialog.getByRole('button', { name: '返回', exact: true }).click()
    await conversation.waitFor()
    await page.context().route('https://qingclaw.test/**', async (route) => {
      await route.fulfill({ contentType: 'text/html', body: '<div id="quota"></div>' })
    })
    const topUp = page.context().waitForEvent('page', { timeout: 10_000 })
    await dialog.getByRole('button', { name: '去充值' }).click()
    const purchase = await topUp
    await purchase.waitForURL('https://qingclaw.test/usage#quota', { timeout: 10_000 })
    await purchase.close()
    await conversation.click()
    await dialog.getByRole('button', { name: /第 3 轮/u }).click()
    await dialog.getByText('1 / 7').waitFor()
    expect(await dialog.getByText('7 页').count()).toBe(10)
    expect(await dialog.getByText('2,614 额度', { exact: true }).count()).toBeGreaterThan(0)
    expect(await dialog.getByText('12 额度', { exact: true }).count()).toBe(10)
    expect(await dialog.textContent()).not.toMatch(/\d+\.\d+ 额度/u)
    await dialog.getByRole('button', { name: '打开对话' }).click()
    await dialog.waitFor({ state: 'detached' })
    await original.waitFor({ timeout: 10_000 })
    await original.getByText('模拟审查已完成。', { exact: true }).first().waitFor({ timeout: 10_000 })
    expect(tripwire.pageErrors).toEqual([])
  }, 120_000)

  it.skipIf(MODE === 'record').each([
    { quotaRemaining: 0.000001, quotaHeld: 0, warning: true },
    { quotaRemaining: 0.05, quotaHeld: 0, warning: true },
    { quotaRemaining: 0.050001, quotaHeld: 0, warning: false },
    { quotaRemaining: 0.01, quotaHeld: 0.04, warning: true },
  ])('accepts a full reply with QingClaw credits of $quotaRemaining and $quotaHeld on hold', async ({ quotaRemaining, quotaHeld, warning }) => {
    const reply = '模拟清单已整理完毕，包含案件摘要、证据目录和待核实事项。'
    await launch(() => [{ kind: 'chunks', chunks: [
      { type: 'block-start', index: 0, blockType: 'text' },
      { type: 'text-delta', index: 0, text: reply },
      { type: 'block-end', index: 0, block: { type: 'text', text: reply } },
      { type: 'usage', usage: { inputTokens: 8, outputTokens: 24 } },
      { type: 'finish', reason: { kind: 'stop' } },
    ] }], undefined, qingclawOverlay)
    mockCredits(scaffold!, { quotaRemaining, quotaHeld })
    await scaffold!.ctx.settings.update('locale', { preference: 'zh' })
    await page.reload({ waitUntil: 'load' })
    const balance = page.getByRole('button', { name: /^账户余额 · /u })
    await balance.waitFor({ timeout: 15_000 })
    const banner = page.getByRole('status').filter({ hasText: '青狮额度' })
    const topUp = page.getByRole('button', { name: '去充值', exact: true })
    if (!warning) {
      expect(await banner.count()).toBe(0)
      expect(await topUp.count()).toBe(0)
    } else {
      await topUp.waitFor({ timeout: 5_000 })
      expect(await banner.textContent()).toContain('青狮额度即将用完，仍可继续使用。')
      expect(await topUp.isEnabled()).toBe(true)
    }
    const { settled } = await sendPrompt(30_000, '请整理模拟案件的材料清单。')
    await settled
    expect(turnEndReasons(sessionEvents).at(-1)).toBe('completed')
    await page.getByText(reply, { exact: true }).waitFor({ timeout: 10_000 })
    await balance.click()
    await page.locator('dd').filter({ hasText: /^<1$/u }).first().waitFor({ timeout: 5_000 })
    await page.keyboard.press('Escape')
    expect(tripwire.pageErrors).toEqual([])
  }, 120_000)

  it.skipIf(MODE === 'record').each([
    ['ACCOUNT_UPLOAD_INTERRUPTED', 'Upload interrupted. Check your connection before sending “Continue”.'],
    ['ACCOUNT_ORDER_CHECK', 'The previous request may have been charged. Check usage before submitting it again.'],
  ] as const)('keeps QingClaw recovery guidance for %s on reload', async (code, advice) => {
    await launch(() => ({
      patches: [{ at: 0, entry: { kind: 'throw', chunks: [], message: code, code } }],
    }), undefined, qingclawOverlay)
    const { settled } = await sendPrompt(30_000, 'Continue')
    await settled
    const status = page.getByRole('status').filter({ hasText: advice })
    await status.waitFor({ timeout: 10_000 })
    expect(await status.textContent()).not.toContain(code)
    await page.setViewportSize({ width: 390, height: 844 })
    await page.reload({ waitUntil: 'load' })
    await status.waitFor({ timeout: 15_000 })
    await scaffold!.ctx.settings.update('locale', { preference: 'zh' })
    const guidance = code === 'ACCOUNT_UPLOAD_INTERRUPTED'
      ? '请求上传中断，请检查网络，恢复后再发“继续”。'
      : '上次请求可能已扣费，请先核对用量明细，避免重复提交。'
    const translated = page.getByRole('status').filter({ hasText: guidance })
    await translated.waitFor({ timeout: 10_000 })
    expect(await translated.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
  }, 120_000)

  it.skipIf(MODE === 'record').each([
    { balance: 3, automatic: false },
    { balance: 55, automatic: true },
  ])('resumes a QingClaw answer in the same chat without a limit notice (automatic=$automatic)', async ({ balance, automatic }) => {
    const part = '已核对证据目录。'
    const answer = '还需要补充原件的签收日期。'
    function reply(text: string, kind: 'stop' | 'max-tokens'): ReplayEntry {
      return { kind: 'chunks', chunks: [
        { type: 'block-start', index: 0, blockType: 'text' },
        { type: 'text-delta', index: 0, text },
        { type: 'block-end', index: 0, block: { type: 'text', text } },
        { type: 'usage', usage: { inputTokens: 8, outputTokens: 24 } },
        { type: 'finish', reason: { kind } },
      ] }
    }
    const file = '证据目录.md'
    const evidence = automatic ? [] : [
      toolStep('read', { file_path: file }),
      toolStep('todo_write', { todos: [{ content: '核对证据目录', status: 'completed' }] }),
    ]
    await launch(() => [...evidence, reply(part, 'max-tokens'), reply(answer, 'stop')], undefined, continuationOverlay)
    if (!automatic) await writeFile(join(scaffold!.workspaceCwd, 'workspace', file), '材料签收页，日期待核实。\n'.repeat(250))
    const submissions = watchContinuations(page)
    mockCredits(scaffold!, { quotaRemaining: balance, quotaTotal: 100, quotaHeld: 0 })
    mockGrant(scaffold!)
    await scaffold!.ctx.settings.update('locale', { preference: 'zh' })
    await page.reload({ waitUntil: 'load' })
    await page.getByRole('button', { name: /^账户余额 · /u }).waitFor({ timeout: 15_000 })
    await page.locator('[data-composer-input][contenteditable="true"]').first().waitFor({ timeout: 15_000 })
    const { settled } = await sendPrompt(30_000, '帮我核对证据目录，列出缺项。')
    const session = await settled
    const pause = page.getByRole('status').filter({ hasText: '进度已保存' })
    if (!automatic) {
      const proceed = pause.getByRole('button', { name: '用剩余额度继续', exact: true })
      await proceed.waitFor({ timeout: 10_000 })
      await checkRecoveryCard(pause, '额度不多了，可能不够做完。', ['用剩余额度继续', '去充值'])
      expect(await page.locator('body').innerText()).not.toMatch(/截断|输出上限|max-tokens|output limit/ui)
      await page.reload({ waitUntil: 'load' })
      await proceed.waitFor({ timeout: 15_000 })
      expect(submissions).toEqual([])
      const resumed = scaffold!.whenTurnSettled(30_000)
      await proceed.click()
      expect(await resumed).toBe(session)
    }
    await page.getByText(answer, { exact: true }).waitFor({ timeout: 10_000 })
    expect(submissions).toEqual(automatic ? [] : ['POST'])
    expect(turnEndReasons(sessionEvents)).toEqual(['max-tokens', 'completed'])
    await page.locator('[data-turn-process="2"]').filter({ hasText: '已完成' }).waitFor({ timeout: 10_000 })
    if (!automatic) {
      expect(sessionEvents.filter(event => event.type === 'compaction/prune')).toHaveLength(1)
      expect(sessionEvents.filter(event => event.type === 'tool/call')).toHaveLength(2)
    }
    expect(await page.getByText(part, { exact: true }).isVisible()).toBe(true)
    expect(await pause.count()).toBe(0)
    expect(await page.locator('body').innerText()).not.toMatch(/截断|输出上限|max-tokens|The user chose to continue/ui)
    expect(tripwire.pageErrors).toEqual([])
  }, 120_000)

  it.skipIf(MODE === 'record').each(['ACCOUNT_QUOTA', 'ACCOUNT_QUOTA_HELD'])(
    'shows QingClaw account guidance for %s on the original turn and after reload', async (code) => {
      await launch(() => ({
        patches: [{ at: 0, entry: { kind: 'throw', chunks: [], message: code, code } }],
      }), undefined, qingclawOverlay)
      const { settled } = await sendPrompt(30_000, '请帮我整理模拟案件的证据目录。')
      await settled
      const pause = page.getByRole('status').filter({
        hasText: code === 'ACCOUNT_QUOTA' ? /Work paused|本次工作已暂停/u : /Waiting for other tasks to settle|等待其他任务结算/u,
      })
      await pause.waitFor({ timeout: 10_000 })
      expect(await pause.textContent()).toContain('QingClaw')
      expect(await pause.textContent()).not.toContain(code)
      expect(await page.getByText('This turn failed', { exact: true }).count()).toBe(0)
      expect(await page.getByText('Failed', { exact: true }).count()).toBe(0)
      expect(await page.getByText(QUOTA_NOTICE).count()).toBe(0)
      const expected = fileURLToPath(new URL(`./expected/quota-notice/qingclaw-${code.toLowerCase()}.expected.md`, import.meta.url))
      const persistedPause = await pause.ariaSnapshot()
      await compareOrRefreshGolden(expected, persistedPause, MODE)
      // Reopen the original turn with a signed-in account. A zero available
      // balance can also mean that the remaining credit is on hold.
      const credits = code === 'ACCOUNT_QUOTA'
        ? { quotaRemaining: -0.000001, quotaHeld: 0 }
        : { quotaRemaining: 0, quotaHeld: 1 }
      const readProfile = mockCredits(scaffold!, credits)
      await page.setViewportSize({ width: 390, height: 844 })
      await page.reload({ waitUntil: 'load' })
      const saved = page.getByRole('status').filter({ hasText: /Progress saved|进度已保存/u })
      const held = code === 'ACCOUNT_QUOTA_HELD'
      await saved.getByRole('button', { name: held ? 'Check again' : 'Check after top-up' }).waitFor({ timeout: 15_000 })
      await scaffold!.ctx.settings.update('locale', { preference: 'zh' })
      const guidance = held ? '其他任务正在使用额度，请稍后再查。' : '额度已用完，充值会先抵扣超出的额度。'
      await saved.filter({ hasText: guidance }).waitFor({ timeout: 10_000 })
      expect(await saved.textContent()).not.toContain('模型提供商')
      expect(await page.getByText('处理失败', { exact: true }).count()).toBe(0)
      expect(readProfile).toHaveBeenCalled()
      await checkRecoveryCard(saved, guidance, held ? ['重新查询'] : ['去充值', '已充值，查额度'])
      const submissions = watchContinuations(page)
      if (!held) {
        await page.context().route('https://qingclaw.test/**', async (route) => {
          await route.fulfill({ contentType: 'text/html', body: '<div id="quota"></div>' })
        })
        const opened = page.context().waitForEvent('page', { timeout: 10_000 })
        await saved.getByRole('button', { name: '去充值', exact: true }).click()
        const purchase = await opened
        await purchase.waitForURL('https://qingclaw.test/usage#quota', { timeout: 10_000 })
        await purchase.close()
        await page.bringToFront()
        await saved.getByRole('button', { name: '已充值，查额度' }).click()
        await saved.filter({ hasText: '暂无额度，已充值请稍后再查。' }).waitFor({ timeout: 10_000 })
        await checkRecoveryCard(saved, '暂无额度，已充值请稍后再查。', ['去充值', '重新查询'])
      }
      readProfile.mockResolvedValue({
        status: 'ready', value: { id: null, name: '演示账号', contact: null, quotaRemaining: 50, quotaHeld: 0, quotaTotal: 100 },
      })
      if (held) await page.route('**/api/qingclaw/quota-status', route => route.fulfill({ json: { status: 'ready' } }))
      await saved.getByRole('button', { name: '重新查询' }).click()
      await saved.getByRole('button', { name: '继续处理', exact: true }).waitFor({ timeout: 10_000 })
      await checkRecoveryCard(saved, '继续处理会消耗额度。', ['继续处理'])
      expect(submissions).toEqual([])
      expect(turnEndReasons(sessionEvents)).toHaveLength(1)
      expect(tripwire.pageErrors).toEqual([])
    }, 120_000,
  )

  it.skipIf(MODE === 'record')('restores QingClaw credit guidance when an earlier paused turn has funds again', async () => {
    const file = '材料清单.md'
    const reply = '已核对材料清单，接下来查找相关来源。'
    await launch(() => [
      toolStep('read', { file_path: file }),
      toolStep('web_search', { queries: ['模拟资料'] }, reply),
      { kind: 'throw', chunks: [], message: 'ACCOUNT_QUOTA', code: 'ACCOUNT_QUOTA' },
    ], undefined, qingclawOverlay)
    const search = vi.spyOn(scaffold!.ctx.web, 'search').mockResolvedValue({ sources: [], truncated: false })
    onTestFinished(() => { search.mockRestore() })
    await writeFile(join(scaffold!.workspaceCwd, 'workspace', file), '模拟资料清单')
    await scaffold!.ctx.settings.update('locale', { preference: 'zh' })
    const { settled } = await sendPrompt(30_000, '请核对材料清单并检索相关来源。')
    await settled
    expect(search).toHaveBeenCalledOnce()
    const pause = page.getByRole('status').filter({ hasText: '本次工作已暂停' })
    await pause.filter({ hasText: '额度已用完' }).waitFor({ timeout: 10_000 })
    expect(await pause.locator('details, summary').count()).toBe(0)
    expect(await pause.textContent()).not.toMatch(/查看进度|已读取|搜索返回|工具操作|部分答复/u)
    const readProfile = mockCredits(scaffold!, { quotaRemaining: 0.000001, quotaHeld: 0 })
    await scaffold!.ctx.settings.update('ui-theme', { preference: 'light' })
    await page.setViewportSize({ width: 390, height: 844 })
    await page.reload({ waitUntil: 'load' })
    const saved = page.getByRole('status').filter({ hasText: '进度已保存' })
    await saved.getByRole('button', { name: '用剩余额度继续' }).waitFor({ timeout: 15_000 })
    expect(readProfile).toHaveBeenCalled()
    await checkRecoveryCard(saved, '额度不多了，可能不够做完。', ['用剩余额度继续', '去充值'])
    expect(await page.getByText(reply, { exact: true }).isVisible()).toBe(true)
    expect(await saved.getByRole('button', { name: '去充值' }).isEnabled()).toBe(true)
    expect(await page.getByText('青狮额度即将用完，仍可继续使用。').count()).toBe(0)
    await scaffold!.ctx.settings.update('ui-theme', { fontSize: 17 })
    await expect.poll(() => saved.evaluate(card => getComputedStyle(card).fontSize)).toBe('17px')
    await checkRecoveryCard(saved, '额度不多了，可能不够做完。', ['用剩余额度继续', '去充值'])
    await page.setViewportSize({ width: 1680, height: 1000 })
    // Opening the balance menu refreshes the same card without changing
    // the original turn, even when another task now holds every credit.
    readProfile.mockResolvedValue({
      status: 'ready', value: { id: null, name: '演示账号', contact: null, quotaRemaining: 0, quotaHeld: 1, quotaTotal: 1 },
    })
    await page.getByRole('button', { name: '账户余额 · <1', exact: true }).click()
    await saved.filter({ hasText: '其他任务正在使用额度，请稍后再查。' }).waitFor({ timeout: 10_000 })
    await checkRecoveryCard(saved, '其他任务正在使用额度，请稍后再查。', ['重新查询'])
    expect(tripwire.pageErrors).toEqual([])
  }, 120_000)

  it.skipIf(MODE === 'record')('shows finished QingClaw work in the chat file card after credits run out', async () => {
    const file = '案件摘要及证据目录核对记录（模拟材料第一版）.md'
    const content = '本次演示使用模拟材料，待核对证据目录。'
    await launch(() => [
      toolStep('write', { file_path: file, content }),
      toolStep('todo_write', { todos: [
        { content: '整理案件摘要，列出材料中已确认的事项和仍需核实的时间节点', status: 'completed' },
        { content: '核对证据目录，按材料编号检查附件与清单是否一一对应', status: 'in_progress' },
      ] }),
      { kind: 'throw', chunks: [], message: 'ACCOUNT_QUOTA', code: 'ACCOUNT_QUOTA' },
      step(textChunks('已继续核对。'), 'stop'),
    ], undefined, continuationOverlay)
    await scaffold!.ctx.settings.update('locale', { preference: 'zh' })
    const { settled } = await sendPrompt(30_000, '请先整理模拟案件摘要，再核对证据目录。')
    const session = await settled
    expect(await readFile(join(scaffold!.workspaceCwd, 'workspace', file), 'utf8')).toBe(content)
    const pause = page.getByRole('status').filter({ hasText: /本次工作已暂停|进度已保存/u })
    await pause.waitFor({ timeout: 5_000 })
    expect(await page.getByText('处理失败', { exact: true }).count()).toBe(0)
    expect(await pause.locator('details, summary, button').count()).toBe(0)
    expect(await pause.textContent()).not.toMatch(/查看进度|已写入|任务进度|整理案件摘要|核对证据目录|ACCOUNT_QUOTA/u)
    const tasks = page.getByTestId('todo-panel')
    const notice = tasks.getByText('额度不足，任务已暂停', { exact: true })
    await notice.waitFor({ timeout: 5_000 })
    expect(await tasks.getByRole('button').getAttribute('aria-expanded')).toBe('false')
    expect(await tasks.innerText()).not.toContain('进行中')
    await tasks.getByRole('button').click()
    await tasks.getByRole('img', { name: '已暂停' }).waitFor({ timeout: 5_000 })
    expect(await tasks.locator('[data-state="ongoing"]').count()).toBe(0)
    await creditScreenshot(page, 'todo-paused')
    await tasks.getByRole('button').click()
    // The change summary can arrive after the failed turn closes, before any reload or sidebar navigation.
    const reviewFile = page.locator('[data-changed-files]').getByRole('button', { name: `查看 ${file} 的改动`, exact: true })
    await reviewFile.waitFor({ timeout: 10_000 })
    await page.locator('[data-sidebar-right-expand]').click({ timeout: 8_000 })
    const sidebar = page.locator('[data-rightbar-col]')
    await sidebar.locator('[data-sidebar-right-guide-entry="files"]').click({ timeout: 8_000 })
    await sidebar.locator('[data-files-navigator]').getByRole('button', { name: file, exact: true }).click({ timeout: 8_000 })
    await sidebar.getByText(content, { exact: true }).waitFor({ timeout: 8_000 })
    await page.getByRole('button', { name: '收起右侧边栏', exact: true }).click({ timeout: 8_000 })
    await page.locator('[data-sidebar-right-expand]').waitFor({ timeout: 8_000 })
    const readProfile = mockCredits(scaffold!, { quotaRemaining: 0, quotaHeld: 0 })
    mockGrant(scaffold!)
    await scaffold!.ctx.settings.update('ui-theme', { preference: 'dark' })
    await page.setViewportSize({ width: 390, height: 844 })
    await page.reload({ waitUntil: 'load' })
    await pause.filter({ hasText: '额度已用完，充值后可继续。' }).waitFor({ timeout: 15_000 })
    await checkRecoveryCard(pause, '额度已用完，充值后可继续。', ['去充值', '已充值，查额度'])
    await notice.waitFor({ timeout: 5_000 })
    expect(await notice.evaluate(label => label.scrollWidth <= label.clientWidth)).toBe(true)
    expect(await tasks.innerText()).not.toContain('进行中')
    const results = page.locator('[data-stopped-work]')
    await results.getByRole('button', { name: file }).waitFor({ timeout: 10_000 })
    expect(await results.textContent()).toContain('核对证据目录，按材料编号')
    expect(await results.evaluate(work => work.scrollWidth <= work.clientWidth)).toBe(true)
    await creditScreenshot(page, 'narrow-dark')
    await reviewFile.waitFor({ timeout: 10_000 })
    await scaffold!.ctx.settings.update('ui-theme', { fontSize: 17 })
    await expect.poll(() => pause.evaluate(card => getComputedStyle(card).fontSize)).toBe('17px')
    await checkRecoveryCard(pause, '额度已用完，充值后可继续。', ['去充值', '已充值，查额度'])
    expect(await page.getByText(content, { exact: true }).isVisible()).toBe(false)
    await reviewFile.press('Enter')
    const review = page.locator('[data-changes-review]')
    await review.locator('[data-review-tool="open-file"]').click({ timeout: 10_000 })
    await review.waitFor({ state: 'hidden', timeout: 6_000 })
    await page.getByText(content, { exact: true }).waitFor({ timeout: 6_000 })
    await page.setViewportSize({ width: 1440, height: 900 })
    // Rechecking credits does not restart work. Only the next accepted turn retires the paused list.
    readProfile.mockResolvedValue({
      status: 'ready', value: { id: null, name: '演示账号', contact: null, quotaRemaining: 50, quotaHeld: 0, quotaTotal: 100 },
    })
    await page.route('**/api/qingclaw/quota-status', route => route.fulfill({ json: { status: 'ready' } }))
    await pause.getByRole('button', { name: '已充值，查额度' }).click({ timeout: 8_000 })
    const resume = pause.getByRole('button', { name: '继续处理', exact: true })
    await resume.waitFor({ timeout: 8_000 })
    expect(await notice.isVisible()).toBe(true)
    expect(turnEndReasons(sessionEvents)).toEqual(['error'])
    const resumed = scaffold!.whenTurnSettled(30_000)
    await resume.click()
    expect(await resumed).toBe(session)
    await tasks.waitFor({ state: 'detached', timeout: 8_000 })
    expect(turnEndReasons(sessionEvents)).toEqual(['error', 'completed'])
    expect(tripwire.pageErrors).toEqual([])
  }, 120_000)

  it.skipIf(MODE === 'record')('shows missing tool outcomes in an interrupted QingClaw history without rerunning them', async () => {
    // Crash after the first of two requests starts. Let Session repair produce
    // one unknown result and one not-started result, as it does after a restart.
    const history = await readFile(new URL('../../../snapshots/web/seeded-history/session.v3.jsonl', import.meta.url), 'utf8')
    const { headerLine, events } = parseSeedFixture(history)
    const first = events.findIndex(event => event.type === 'tool/call')
    expect(first).toBeGreaterThan(0)
    const prefix = events.slice(0, first + 1)
    const fixture = renderSeedFixture(headerLine, [...prefix, ...interruptedTurnClosers(prefix)])
    scaffold = await launchWebScaffold(qingclawOverlay)
    await seedSession(scaffold, fixture, 'qingclaw-interrupted-tools')
    await scaffold.ctx.settings.update('locale', { preference: 'zh' })
    sessionEvents = []
    scaffold.ctx.on('session/event', (_session, event: SessionEvent) => { sessionEvents.push(event) })
    browser = await chromium.launch()
    page = await newEnglishPage(browser)
    tripwire = watchConsole(page)
    await page.goto(scaffold.authenticatedUrl)
    const rows = page.getByRole('treeitem')
    await rows.first().click()
    await rows.nth(1).click()
    const notice = page.locator('[data-stopped-work]')
    await notice.waitFor({ timeout: 15_000 })
    expect(await page.locator('[data-turn-process="1"]').textContent()).toBe('已停止')
    expect(await page.getByText('工具操作记录', { exact: true }).isVisible()).toBe(true)
    expect(await page.getByText('已读取文件', { exact: true }).count()).toBe(0)
    expect(await notice.textContent()).toContain('结果未确认的工具操作 1 次')
    expect(await page.locator('[data-stopped-work]').textContent()).toContain('未执行的工具请求 1 项')
    expect(await notice.textContent()).not.toMatch(/已读取|已完成|充值|可发送/u)
    expect(sessionEvents.filter(event => event.type === 'tool/call' || event.type === 'turn/start')).toHaveLength(0)
    await creditScreenshot(page, 'interrupted-unknown')
    expect(tripwire.pageErrors).toEqual([])
    expect(tripwire.warnings).toEqual([])
  }, 120_000)

  it.skipIf(MODE === 'record')('keeps QingClaw waiting distinct from exhaustion with no money frozen across reload', async () => {
    const code = 'ACCOUNT_QUOTA_HELD'
    await launch(() => [{ kind: 'throw', chunks: [], message: code, code }], undefined, qingclawOverlay)
    const checks: string[] = []
    const release = Promise.withResolvers<undefined>()
    await page.route('**/api/qingclaw/quota-status', async (route) => {
      checks.push(route.request().method())
      if (checks.length === 1) {
        await release.promise
        await route.fulfill({ status: 503 })
      } else {
        await route.fulfill({ json: { status: checks.length === 2 ? 'waiting' : 'ready' } })
      }
    })
    mockCredits(scaffold!, { quotaRemaining: 10, quotaHeld: 0, quotaTotal: 100 })
    await scaffold!.ctx.settings.update('locale', { preference: 'zh' })
    await page.reload()
    const balance = page.getByRole('button', { name: /^账户余额 · /u })
    await balance.waitFor({ timeout: 15_000 })
    await page.locator('[data-composer-input][contenteditable="true"]').first().waitFor({ timeout: 15_000 })
    const { settled } = await sendPrompt(30_000, '请整理模拟清单。')
    await settled
    const submissions = watchContinuations(page)
    const wait = page.getByRole('status').filter({ hasText: '进度已保存' })
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 844 })
      if (width === 390) await page.reload()
      await wait.getByRole('button', { name: '重新查询' }).waitFor({ timeout: 15_000 })
      expect(await wait.textContent()).not.toMatch(/充值|已用完/u)
      expect(await page.getByRole('button', { name: '去充值', exact: true }).count()).toBe(0)
      expect(await wait.evaluate(card => card.scrollWidth <= card.clientWidth)).toBe(true)
      await creditScreenshot(page, `waiting-${width}`)
    }
    const check = wait.getByRole('button', { name: '重新查询', exact: true })
    expect(checks).toEqual([])
    try {
      await check.click({ timeout: 10_000 })
      const checking = wait.getByRole('button', { name: '正在查询…' })
      await checking.waitFor({ timeout: 10_000 })
      expect(await checking.isDisabled()).toBe(true)
    } finally {
      release.resolve(undefined)
    }
    await wait.filter({ hasText: '暂时查不到额度' }).waitFor({ timeout: 10_000 })
    await creditScreenshot(page, 'waiting-unavailable')
    await check.click({ timeout: 10_000 })
    await wait.filter({ hasText: '其他任务正在使用额度' }).waitFor({ timeout: 10_000 })
    expect(await wait.textContent()).not.toMatch(/充值|已用完/u)
    await check.click({ timeout: 10_000 })
    await wait.getByRole('button', { name: '继续处理' }).waitFor({ timeout: 10_000 })
    expect(submissions).toEqual([])
    expect(checks).toEqual(['GET', 'GET', 'GET'])
    await creditScreenshot(page, 'waiting-cleared')
    expect(turnEndReasons(sessionEvents)).toEqual(['error'])
    expect(tripwire.pageErrors).toEqual([])
    expect(tripwire.warnings).toEqual([])
  }, 120_000)

  it.skipIf(MODE === 'record')('shows truncated QingClaw text and never runs the proposed write', async () => {
    const partial = '已经完成摘要，下一项是核对'
    const file = '尚未写入.md'
    await launch(() => [step([
      ...textChunks(partial), ...toolChunks('write', { file_path: file, content: '未执行' }, 1),
    ], 'max-tokens')], undefined, qingclawOverlay)
    await scaffold!.ctx.settings.update('locale', { preference: 'zh' })
    const { settled } = await sendPrompt(30_000, '请检查材料清单并保存。')
    await settled
    expect(turnEndReasons(sessionEvents)).toEqual(['max-tokens'])
    expect(sessionEvents.filter(event => event.type === 'tool/call')).toHaveLength(0)
    expect(existsSync(join(scaffold!.workspaceCwd, 'workspace', file))).toBe(false)
    const notice = page.getByRole('status').filter({ hasText: '已达到输出 token 上限' })
    await notice.waitFor({ timeout: 10_000 })
    expect(await page.locator('[data-turn-process="1"]').textContent()).toBe('已暂停')
    await creditScreenshot(page, 'truncated')
    expect(await page.getByText(partial, { exact: true }).isVisible()).toBe(true)
    expect(await page.locator('[data-stopped-work]').textContent()).toContain('未执行的工具请求 1 项')
    expect(await page.getByRole('button', { name: file }).count()).toBe(0)
    await page.reload()
    await notice.waitFor({ timeout: 15_000 })
    expect(await page.getByText(partial, { exact: true }).isVisible()).toBe(true)
    expect(await page.locator('[data-stopped-work]').textContent()).toContain('未执行的工具请求 1 项')
    expect(tripwire.pageErrors).toEqual([])
    expect(tripwire.warnings).toEqual([])
  }, 120_000)

  it.skipIf(MODE === 'record')('keeps QingClaw receipts, partial output and failed work until one manual continuation', async () => {
    const file = '已完成的材料清单.md'
    const content = '模拟清单第一项。'
    const partial = '已核对两份材料，还差第三份。'
    const pending = '尚未写入的结论.md'
    const final = '清单核对完成，请补交缺失的第三份材料。'
    // A second read reuses the prior step’s id. Its missing file and successful
    // sibling must remain distinct from the earlier success and the proposed write.
    await launch(() => [
      toolStep('write', { file_path: file, content }),
      toolStep('read', { file_path: '材料一.txt' }),
      step([...toolChunks('read', { file_path: '缺失.txt' }, 0), ...toolChunks('read', { file_path: '材料二.txt' }, 1)], 'tool-calls'),
      { kind: 'throw', message: 'ACCOUNT_QUOTA', code: 'ACCOUNT_QUOTA', chunks: [
        ...textChunks(partial), ...toolChunks('write', { file_path: pending, content: '未执行' }, 1),
      ] },
      step(textChunks(final), 'stop'),
    ], undefined, qingclawOverlay)
    const dir = join(scaffold!.workspaceCwd, 'workspace')
    await writeFile(join(dir, '材料一.txt'), '模拟材料甲')
    await writeFile(join(dir, '材料二.txt'), '模拟材料乙')
    let requests = 0
    const release = Promise.withResolvers<undefined>()
    const dispose = scaffold!.ctx.on('llm/stream', async function* (_request, next) {
      requests++
      for await (const chunk of next()) {
        yield chunk
        if (chunk.type === 'text-delta' && chunk.text === partial) await release.promise
      }
    })
    onTestFinished(() => { dispose() })
    await scaffold!.ctx.settings.update('locale', { preference: 'zh' })
    const { settled } = await sendPrompt(45_000, '请整理材料清单，并逐份核对后写出结论。')
    try {
      // Reconnect while the same final attempt is still running.
      const streaming = page.locator('[data-streaming="true"]').getByText(partial, { exact: true })
      await streaming.waitFor({ timeout: 15_000 })
      await page.reload()
      await streaming.waitFor({ timeout: 15_000 })
      await creditScreenshot(page, 'stream-reconnected')
      expect(requests).toBe(4)
    } finally {
      release.resolve(undefined)
    }
    const session = await settled
    const pause = page.locator('[data-stopped-work]')
    await pause.waitFor({ timeout: 15_000 })
    await creditScreenshot(page, 'mixed')
    expect(requests).toBe(4)
    expect(await readFile(join(dir, file), 'utf8')).toBe(content)
    expect(existsSync(join(dir, pending))).toBe(false)
    expect(sessionEvents.filter(event => event.type === 'tool/result')).toHaveLength(4)
    expect(await pause.textContent()).toContain('失败的工具操作 1 次')
    expect(await pause.textContent()).toContain('未执行的工具请求 1 项')
    expect(await page.getByText(partial, { exact: true }).isVisible()).toBe(true)
    const saved = pause.getByRole('button', { name: file })
    expect(await saved.isVisible()).toBe(true)
    expect(await pause.getByRole('button', { name: pending }).count()).toBe(0)
    const expected = fileURLToPath(new URL('./expected/quota-notice/qingclaw-progress.expected.md', import.meta.url))
    await compareOrRefreshGolden(expected, await pause.ariaSnapshot(), MODE)

    await saved.focus()
    await saved.press('Enter')
    await page.getByText(content, { exact: true }).waitFor({ timeout: 10_000 })
    await creditScreenshot(page, 'file-preview')
    mockCredits(scaffold!, { quotaRemaining: 50, quotaHeld: 0, quotaTotal: 100 })
    await page.reload()
    await page.getByRole('button', { name: '继续处理' }).waitFor({ timeout: 15_000 })
    await creditScreenshot(page, 'recharged-cached')
    expect(await page.getByText(partial, { exact: true }).isVisible()).toBe(true)
    expect(requests).toBe(4)
    const continuation = await sendPrompt(30_000, '继续')
    expect(await continuation.settled).toBe(session)
    await page.getByText(final, { exact: true }).waitFor({ timeout: 15_000 })
    expect(requests).toBe(5)
    expect(sessionEvents.filter(event => event.type === 'tool/call')).toHaveLength(4)
    expect(turnEndReasons(sessionEvents)).toEqual(['error', 'completed'])
    expect(existsSync(join(dir, pending))).toBe(false)
    expect(await page.getByRole('button', { name: '继续处理' }).count()).toBe(0)
    expect(await pause.getByRole('button', { name: file }).isVisible()).toBe(true)
    await creditScreenshot(page, 'continued')
    expect(tripwire.pageErrors).toEqual([])
    expect(tripwire.warnings).toEqual([])
  }, 120_000)

  it.skipIf(MODE === 'record')('keeps interrupted QingClaw stream receipts on reload without dispatching a proposed tool or retry', async () => {
    const file = '已核对的材料.md'
    const content = '材料一和材料二均已核对。'
    const pending = '待确认的结论.md'
    const partial = '材料一和材料二已核对，材料三还需要签收日期。'
    const answer = '请补充材料三的签收日期。'
    await launch(() => [
      toolStep('write', { file_path: file, content }),
      // The account adapter converts the terminal chunk to an error. Neither
      // block has received its final block-end when the connection breaks.
      { kind: 'chunks', chunks: [
        ...textChunks(partial).slice(0, -1), ...toolChunks('write', { file_path: pending, content: '未执行' }, 1).slice(0, -1),
        { type: 'finish', reason: { kind: 'error', failure: { code: 'ACCOUNT_STREAM_INTERRUPTED', message: 'private response fragment' } } },
      ] },
      step(textChunks(answer), 'stop'),
    ], undefined, qingclawOverlay)
    const dir = join(scaffold!.workspaceCwd, 'workspace')
    mockCredits(scaffold!, { quotaRemaining: 50, quotaHeld: 0, quotaTotal: 100 })
    const ledger = vi.spyOn(scaffold!.ctx.deepseekAccount, 'getUsageLedger').mockResolvedValue({
      asOf: '2026-12-24T11:28:31Z', sessionMicro: '1000000', turnMicro: '1000000',
      pendingCount: 1, turnPendingCount: 1, settledCount: 1, turnSettledCount: 1,
      totalCount: 2, turnTotalCount: 2, orders: [], turnOrders: [],
    })
    onTestFinished(() => { ledger.mockRestore() })
    await scaffold!.ctx.settings.update('locale', { preference: 'zh' })
    await scaffold!.ctx.settings.update('ui-theme', { preference: 'light' })
    await page.reload()
    await page.locator('[data-composer-input][contenteditable="true"]').waitFor({ timeout: 15_000 })
    const submitted = watchContinuations(page)
    let requests = 0
    const dispose = scaffold!.ctx.on('llm/stream', async function* (_request, next) {
      requests++
      yield* next()
    })
    onTestFinished(() => { dispose() })
    const { settled } = await sendPrompt(45_000, '请核对材料，先整理已确认的部分，再写结论。')
    const session = await settled
    const work = page.locator('[data-stopped-work]')
    const interrupted = page.getByRole('status').filter({ hasText: '回复中断，暂时无法确认扣费' })
    const saved = work.getByRole('button', { name: file })
    const usage = page.getByRole('button', { name: /本轮已用 1 额度/u })
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 844 })
      if (width === 390) {
        await scaffold!.ctx.settings.update('ui-theme', { preference: 'dark', fontSize: 17 })
        await page.reload()
      }
      await interrupted.waitFor({ timeout: 15_000 })
      await saved.waitFor({ timeout: 10_000 })
      await usage.waitFor({ timeout: 10_000 })
      expect(await page.locator('[data-turn-process="1"]').textContent()).toBe('已停止')
      expect(await page.getByText(partial, { exact: true }).count()).toBe(1)
      expect(await work.getByText(partial, { exact: true }).isVisible()).toBe(true)
      expect(await work.textContent()).toContain('未执行的工具请求 1 项')
      expect(await work.getByRole('button', { name: pending }).count()).toBe(0)
      expect(await page.getByRole('button', { name: /继续处理|去充值/u }).count()).toBe(0)
      expect(await interrupted.evaluate(el => el.outerHTML)).not.toMatch(/ACCOUNT_STREAM_INTERRUPTED|private response fragment/u)
      for (const row of [work, interrupted]) expect(await row.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
      expect(requests).toBe(2)
      await creditScreenshot(page, `stream-interrupted-${width}`)
    }
    await usage.click()
    const detail = page.getByRole('dialog', { name: '第 1 轮用量' })
    await detail.getByText('部分用量仍在结算，当前仅显示已结算用量。').waitFor({ timeout: 10_000 })
    await creditScreenshot(page, 'stream-pending')
    await detail.getByRole('button', { name: '关闭' }).click()
    await page.setViewportSize({ width: 1280, height: 844 })
    await saved.press('Enter')
    await page.getByText(content, { exact: true }).waitFor({ timeout: 10_000 })
    await creditScreenshot(page, 'stream-open-file')
    expect(await readFile(join(dir, file), 'utf8')).toBe(content)
    expect(requests).toBe(2)
    expect(turnEndReasons(sessionEvents)).toEqual(['error'])
    expect(sessionEvents.some(event => event.type === 'llm/retry')).toBe(false)
    expect(submitted).toEqual([])
    ledger.mockResolvedValue({
      asOf: '2026-12-24T11:59:01Z', sessionMicro: '1000000', turnMicro: '1000000',
      pendingCount: 0, turnPendingCount: 0, settledCount: 1, turnSettledCount: 1,
      totalCount: 2, turnTotalCount: 2, orders: [], turnOrders: [],
    })
    await usage.click()
    await detail.getByText('1 额度', { exact: true }).first().waitFor({ timeout: 10_000 })
    await detail.getByText('部分用量仍在结算，当前仅显示已结算用量。').waitFor({ state: 'hidden', timeout: 10_000 })
    await detail.getByRole('button', { name: '关闭' }).click()
    expect(requests).toBe(2)
    const next = await sendPrompt(30_000, '我已核对用量和文件。只告诉我还缺什么，不要重写文件。')
    expect(await next.settled).toBe(session)
    await page.getByText(answer, { exact: true }).waitFor({ timeout: 15_000 })
    expect(requests).toBe(3)
    expect(turnEndReasons(sessionEvents)).toEqual(['error', 'completed'])
    expect(sessionEvents.filter(event => event.type === 'tool/call')).toHaveLength(1)
    expect(existsSync(join(dir, pending))).toBe(false)
    expect(await saved.isVisible()).toBe(true)
    expect(await work.getByText(partial, { exact: true }).isVisible()).toBe(true)
    await creditScreenshot(page, 'stream-continued')
    expect(tripwire.pageErrors).toEqual([])
    expect(tripwire.warnings).toEqual([])
  }, 120_000)

  it.skipIf(MODE === 'record')('keeps a terminal request marker inside the trajectory table', async () => {
    await launch(() => ({
      patches: [{ at: 0, entry: { kind: 'throw', chunks: [], message: AUTH_PROVIDER_MESSAGE, code: 'AUTH' } }],
    }))
    const { settled } = await sendPrompt()
    await settled
    await page.getByRole('tab', { name: 'Trajectory' }).click()
    // The boundary marker row itself is a 0-height hairline except at the
    // table tail; the marker button is absolutely positioned and stays
    // visible, so wait on it directly.
    const tailRequest = page.locator('tr[data-request-only="true"]').last()
    const requestMarker = tailRequest.getByRole('button', { name: /Request #/ })
    await requestMarker.waitFor({ timeout: 10_000 })

    const markerWithinTable = await requestMarker.evaluate((element) => {
      const marker = element.getBoundingClientRect()
      const table = element.closest('table')?.getBoundingClientRect()
      if (table === undefined) throw new Error('request marker has no table')
      return marker.bottom <= table.bottom
    })

    expect(markerWithinTable).toBe(true)
    expect(tripwire.pageErrors).toEqual([])
    expect(tripwire.warnings).toEqual([])
  }, 120_000)

  it.skipIf(MODE === 'record')('wraps an active retry label inside a narrow conversation column', async () => {
    await launch(() => ({ patches: [{ at: 0, entry: { kind: 'throw', chunks: [], message: 'upstream 503', code: 'SERVER' } }] }),
      { mode: 'normal', maxRetries: 1, retryableCodes: ['SERVER'],
        backoff: { initialDelayMs: 60_000, maxDelayMs: 60_000, jitterRatio: 0 } })
    await scaffold!.ctx.settings.update('ui-theme', { fontSize: 17 })
    const { settled } = await sendPrompt(90_000)
    const retry = page.locator('[data-retry-row][data-active="true"]')
    await retry.waitFor()
    const originalStyle = await retry.getAttribute('style')
    try {
      const geometry = await retry.evaluate((element) => {
        element.style.width = '200px'
        const row = element.querySelector<HTMLElement>('[data-disclosure-row]')!
        return { width: row.getBoundingClientRect().width,
          scrollWidth: row.scrollWidth, clientWidth: row.clientWidth,
          height: row.getBoundingClientRect().height,
          minHeight: Number.parseFloat(getComputedStyle(row).minHeight) }
      })
      expect(geometry.width).toBeLessThanOrEqual(200)
      expect(geometry.scrollWidth).toBe(geometry.clientWidth)
      // The status wraps: the row grows past its single-line height.
      expect(geometry.height).toBeGreaterThan(geometry.minHeight)
      expect(await retry.getByRole('status').textContent()).toMatch(/^Waiting to retry \(1\/1\) · \d+s$/)
    } finally {
      await retry.evaluate((element, style) => {
        if (style === null) element.removeAttribute('style')
        else element.setAttribute('style', style)
      }, originalStyle)
      await page.getByRole('button', { name: 'Stop generating', exact: true }).click()
      await settled
    }
    expect(tripwire.pageErrors).toEqual([])
  })

  it.skipIf(MODE === 'record')('recovers a transient SERVER failure through llm-retry and completes', async () => {
    const derived = deriveReplayScript(parseSessionLog(await readFile(FIXTURE, 'utf8')))
    expect(derived).toHaveLength(1)
    await launch(() => ({
      patches: [
        { at: 0, entry: {
          kind: 'throw', message: 'upstream 503', code: 'SERVER',
          chunks: [
            { type: 'block-start', index: 0, blockType: 'text' },
            { type: 'text-delta', index: 0, text: RETRY_PARTIAL },
          ],
        } },
        // Append the fixture's own success as the retry attempt — single-
        // sourced from the recording, never copied into a committed sidecar.
        { at: 1, entry: derived[0]! },
      ],
    }), {
      mode: 'normal', maxRetries: 5, retryableCodes: ['SERVER'],
      backoff: { initialDelayMs: 25, maxDelayMs: 25, jitterRatio: 0 },
    })
    onTestFailed(() => saveFailureShot(page, 'web-e2e-retry'))
    const releaseFailure = Promise.withResolvers<undefined>()
    const retryReady = Promise.withResolvers<undefined>()
    const releaseRetry = Promise.withResolvers<undefined>()
    const requestStates: string[] = []
    let attempts = 0
    // Retirement must follow a visible partial, not race the first browser paint.
    const stopHolding = scaffold!.ctx.on('llm/stream', async function* (_request, next) {
      if (++attempts === 2) {
        retryReady.resolve(undefined)
        await releaseRetry.promise
      }
      for await (const chunk of next()) {
        yield chunk
        if (chunk.type === 'text-delta' && chunk.text === RETRY_PARTIAL) await releaseFailure.promise
      }
    })
    try {
      const { settled } = await sendPrompt(60_000)
      await page.getByText(RETRY_PARTIAL, { exact: true }).waitFor({ timeout: 15_000 })
      releaseFailure.resolve(undefined)
      await retryReady.promise
      const waiting = page.locator('[data-retry-row][data-active="true"]').getByRole('status')
      await expect.poll(() => waiting.textContent(), { timeout: 10_000 }).toBe('Resent, waiting for a response (1/5)')
      await page.getByRole('tab', { name: 'Trajectory', exact: true }).click()
      await page.getByRole('table').getByRole('button', { name: 'Request #1', exact: true }).click()
      const overview = page.getByRole('tabpanel').locator('dl').first()
      await overview.getByText('Pending', { exact: true }).waitFor()
      await overview.getByText('Last attempt error', { exact: true }).waitFor()
      expect(await overview.getByText('Error', { exact: true }).count()).toBe(0)
      requestStates.push('# Retrying request', await overview.ariaSnapshot())
      await page.getByRole('tab', { name: 'Chat', exact: true }).click()
      releaseRetry.resolve(undefined)
      await settled
    } finally {
      releaseFailure.resolve(undefined)
      releaseRetry.resolve(undefined)
      stopHolding()
    }
    expect(turnEndReasons(sessionEvents).at(-1)).toBe('completed')
    // The durable retry record proves the second attempt (request/header logs
    // only on change, so attempt count is invisible there).
    expect(sessionEvents.filter(e => e.type === 'llm/retry').length).toBeGreaterThanOrEqual(1)
    await expect.poll(() => page.getByText('event sourcing', { exact: false }).count(), { timeout: 10_000 }).toBeGreaterThan(0)
    await expect.poll(() => page.getByText(RETRY_PARTIAL, { exact: true }).count()).toBe(0)
    expect(tripwire.pageErrors).toEqual([])
    expect(tripwire.warnings).toEqual([])
    // Golden of the recovered end-state: the discarded partial stays absent,
    // while the settled retry row remains as durable recovery context.
    const snapshot = await captureStableAria(page, '[class*="centerCol"]', scaffold!.workspaceCwd)
    await compareOrRefreshGolden(RETRY_EXPECTED, snapshot, MODE)
    const expanded = await captureExpandedTurnProcessAria(
      page,
      '[class*="centerCol"]',
      scaffold!.workspaceCwd,
    )
    await compareOrRefreshGolden(RETRY_EXPANDED_EXPECTED, expanded, MODE)
    await page.getByRole('tab', { name: 'Trajectory', exact: true }).click()
    await page.getByRole('table').getByRole('button', { name: 'Request #1', exact: true }).click()
    const overview = page.getByRole('tabpanel').locator('dl').first()
    await overview.getByText('Completed', { exact: true }).waitFor()
    await overview.getByText('Last attempt error', { exact: true }).waitFor()
    expect(await overview.getByText('Error', { exact: true }).count()).toBe(0)
    requestStates.push('# Recovered request', await overview.ariaSnapshot())
    await compareOrRefreshGolden(RETRY_REQUEST_EXPECTED, requestStates.join('\n\n'), MODE)
    expect(tripwire.pageErrors).toEqual([])
    expect(tripwire.warnings).toEqual([])
  }, 120_000)

  it.skipIf(MODE === 'record')('continues after transient retries exhaust without another user bubble', async () => {
    // A whole-script replacement: three throw entries cover the first request
    // plus both budgeted retries (patches cannot reach past the one-call
    // derived script). The scenario-owned policy keeps exhaustion fast and
    // jitter-free instead of walking the shared default's five backed-off
    // attempts.
    const failure: ReplayEntry = { kind: 'throw', chunks: [], message: 'upstream 503', code: 'SERVER' }
    const derived = deriveReplayScript(parseSessionLog(await readFile(FIXTURE, 'utf8')))
    await launch(
      () => [failure, failure, failure, ...derived],
      { mode: 'normal', maxRetries: 2, retryableCodes: ['SERVER'], backoff: { initialDelayMs: 25, maxDelayMs: 50, jitterRatio: 0 } },
    )
    onTestFailed(() => saveFailureShot(page, 'web-e2e-retry-exhausted'))
    const { settled } = await sendPrompt(60_000)
    await settled
    expect(turnEndReasons(sessionEvents).at(-1)).toBe('error')
    expect(sessionEvents.filter(e => e.type === 'llm/retry').length).toBe(2)
    await expect.poll(() => page.locator('[data-composer-input]').first().isEnabled(), { timeout: 10_000 }).toBe(true)
    expect(await page.locator('[data-streaming="true"]:not([inert] *)').count()).toBe(0)
    // The terminal error row must render even though the turn owns a retry
    // chain: exhausted recovery shares the failing turn, so suppressing the
    // row by retry history would leave the failure invisible.
    const errorStatus = page.getByRole('status').filter({ hasText: 'This turn failed' })
    await errorStatus.waitFor({ timeout: 10_000 })
    expect(await errorStatus.textContent()).toContain('The service is temporarily unavailable. Send the message again in a moment.')
    expect(await errorStatus.textContent()).not.toContain('upstream 503')
    expect(await errorStatus.textContent()).toContain('SERVER')
    // The settled retry chain stays alongside the terminal row as recovery
    // context; the golden pins both.
    const snapshot = await captureStableAria(page, '[class*="centerCol"]', scaffold!.workspaceCwd)
    await compareOrRefreshGolden(RETRY_EXHAUSTED_EXPECTED, snapshot, MODE)
    await page.reload({ waitUntil: 'load' })
    const resume = page.getByRole('button', { name: 'Continue generating', exact: true })
    await resume.waitFor()
    const input = page.locator('[data-composer-input]').first()
    await writeComposerDraft(page, input, '/plan ')
    await input.press('Enter')
    const plan = page.getByRole('button', { name: 'Plan mode on, press to turn off', exact: true })
    await plan.waitFor()
    await expect.poll(() => input.textContent()).toBe('')
    await plan.click()
    await plan.waitFor({ state: 'hidden' })
    await resume.waitFor()
    expect(await resume.isEnabled()).toBe(true)
    expect(turnEndReasons(sessionEvents)).toEqual(['error'])
    await writeComposerDraft(page, input, 'A different instruction')
    expect(await resume.count()).toBe(0)
    expect(await page.getByRole('button', { name: 'Send message', exact: true }).isEnabled()).toBe(true)
    await writeComposerDraft(page, input, '')
    await resume.waitFor()
    await page.setViewportSize({ width: 390, height: 844 })
    // ResizeObserver collapses the model label after the viewport changes.
    await expect.poll(async () => {
      const bounds = await resume.boundingBox()
      return bounds !== null && bounds.x + bounds.width <= 390
    }).toBe(true)
    expect(await resume.isEnabled()).toBe(true)
    const continued = scaffold!.whenTurnSettled()
    await resume.click()
    await continued
    expect(turnEndReasons(sessionEvents)).toEqual(['error', 'completed'])
    expect(sessionEvents.some(event => event.type === 'user/message' && event.data.source.kind === 'plan-mode')).toBe(true)
    const userMessages = sessionEvents.flatMap(event => event.type === 'user/message' && event.data.source.kind === 'user'
      ? [event.data] : [])
    expect(userMessages.map(message => message.content)).toEqual([[{ type: 'text', text: PROMPT }]])
    const retries = sessionEvents.filter(event => event.type === 'user/message' && event.data.source.kind === 'retry')
    expect(retries).toHaveLength(1)
    expect(retries[0]?.data).toMatchObject({ content: [], source: { kind: 'retry' } })
    expect(sessionEvents.filter(event => event.type === 'turn/start')).toHaveLength(2)
    expect(sessionEvents.filter(event => event.type === 'turn/end')).toHaveLength(2)
    expect(await resume.count()).toBe(0)
    await page.setViewportSize({ width: 1440, height: 900 })
    await compareOrRefreshGolden(join(SNAPSHOT_DIR, 'continued.expected.md'),
      await captureStableAria(page, '[class*="centerCol"]', scaffold!.workspaceCwd), MODE)
    expect(tripwire.pageErrors).toEqual([])
    expect(tripwire.warnings).toEqual([])
  }, 120_000)

  it.skipIf(MODE === 'record')('keeps the fixture inventory closed', async () => {
    await assertFixtureInventory(SNAPSHOT_DIR, [
      'session.v3.jsonl', 'cancel.expected.md', 'cancel-expanded.expected.md',
      'loading.expected.md', 'running-draft.expected.md', 'error-auth.expected.md',
      'retry.expected.md', 'retry-expanded.expected.md', 'retry-request.expected.md', 'retry-exhausted.expected.md', 'continued.expected.md',
    ])
  })
})
