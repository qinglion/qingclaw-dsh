/** Keyless real browser and DSH archive producer. Only the remote QingClaw website is replaced. */
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { strFromU8, unzipSync } from 'fflate'
import { chromium } from 'playwright'
import { expect, it, onTestFinished, vi } from 'vitest'
import type {} from '@deepseek-ai/dsh-deepseek-account'
import { SESSION_FORMAT_VERSION } from '@deepseek-ai/dsh-session'
import { captureStableAria, compareOrRefreshGolden, launchWebScaffold, seedSession, webSnapshotMode } from './scaffold.ts'
import { ZH_BROWSER_LOCALE } from './support.ts'

it('reports failures automatically and archives only an authorized session with its full turn history', async () => {
  const world = await launchWebScaffold({
    extraOverlayPath: fileURLToPath(new URL('./qingclaw-feedback.overlay.yml', import.meta.url)),
    extraInstallAnchors: [fileURLToPath(new URL('../../../packages/client/qingclaw-feedback/package.json', import.meta.url))],
  })
  onTestFinished(() => world.close())
  const raw = await readFile(new URL('../../../snapshots/web/navigation-panes/session.v3.jsonl', import.meta.url), 'utf8')
  await seedSession(world, raw, 'feedback-archive-seed')
  const requests: string[] = []
  const archives: Uint8Array[] = []
  const fetch = globalThis.fetch
  const ok = (id: string | null) => Response.json({
    code: 0, data: { biz_code: 0, biz_data: { feedback_id: id, missing_attachments: false } },
  })
  vi.stubGlobal('fetch', async (url: URL | RequestInfo, init?: RequestInit) => {
    const href = url instanceof Request ? url.url : url.toString()
    if (href === 'https://qingclaw.com/auth-api/v0/dsh/session-archives') {
      if (!(init?.body instanceof Blob)) return new Response(null, { status: 400 })
      const head = new Headers(init.headers)
      archives.push(new Uint8Array(await init.body.arrayBuffer()))
      return ok(head.get('X-Qingclaw-Submission-Id'))
    }
    if (href !== 'https://qingclaw.com/auth-api/v0/dsh/feedback') return fetch(url, init)
    if (typeof init?.body !== 'string') return new Response(null, { status: 400 })
    requests.push(init.body)
    const draft = JSON.parse(init.body) as { submission_id: string }
    return ok(draft.submission_id)
  })
  onTestFinished(() => { vi.unstubAllGlobals() })
  const grant = vi.spyOn(world.ctx.deepseekAccount, 'getPlatformSession')
    .mockResolvedValue({ origin: 'https://qingclaw.com', token: 'local-test-only', userId: null })
  onTestFinished(() => { grant.mockRestore() })
  const executablePath = process.env.DSH_PLAYWRIGHT_EXECUTABLE_PATH
  const browser = await chromium.launch(executablePath ? { executablePath } : {})
  onTestFinished(() => browser.close())
  const page = await browser.newPage({ locale: ZH_BROWSER_LOCALE, viewport: { width: 1200, height: 850 }, colorScheme: 'light' })
  await page.goto(world.authenticatedUrl)
  const open = page.getByRole('button', { name: '意见反馈', exact: true })
  await open.waitFor()
  await page.evaluate(() => window.dispatchEvent(new Event('offline')))
  await expect.poll(() => requests.length, { timeout: 15_000 }).toBe(1)
  expect(JSON.parse(requests[0]!)).toMatchObject({ category: 'diagnostic', diagnostics: { events: [{ error_code: 'OFFLINE' }] } })
  expect(archives).toHaveLength(0)
  const search = page.getByRole('button', { name: '搜索会话' })
  if (await search.getAttribute('aria-expanded') !== 'true') await search.click()
  await page.getByRole('textbox', { name: '搜索会话', exact: true }).fill('WATERFALL')
  await page.getByRole('tree', { name: '搜索结果' }).getByRole('treeitem').click()
  await page.getByText('FIRST_DONE', { exact: true }).waitFor({ timeout: 15_000 })
  await open.click()
  const dialog = page.getByRole('dialog', { name: '意见反馈' })
  const submit = dialog.getByRole('button', { name: '提交反馈' })
  const attach = dialog.getByRole('checkbox', { name: '附上诊断日志' })
  const consent = dialog.getByRole('checkbox', { name: /我有权分享/u })
  const start = dialog.getByRole('button', { name: '开启本会话自动上传' })
  await expect.poll(() => consent.isEnabled()).toBe(true)
  expect(await submit.isDisabled()).toBe(true)
  expect(await attach.isChecked()).toBe(false)
  expect(await start.isDisabled()).toBe(true)
  const form = await captureStableAria(page, '[role="dialog"]', world.workspaceCwd)
  const golden = fileURLToPath(new URL('./expected/qingclaw-feedback/form.expected.md', import.meta.url))
  await compareOrRefreshGolden(golden, form, webSnapshotMode())
  await consent.check()
  expect(archives).toHaveLength(0)
  await start.click()
  await dialog.getByText(/已归档，后续轮次/u).waitFor({ timeout: 15_000 })
  expect(archives).toHaveLength(1)
  const files = unzipSync(archives[0]!)
  const log = strFromU8(files['session.v' + String(SESSION_FORMAT_VERSION) + '.jsonl']!)
  expect(log).toContain('FIRST_DONE')
  expect(log).toContain('WATERFALL')
  expect(log).toContain('tool/call')
  await dialog.getByRole('button', { name: '停止自动上传' }).click()
  await consent.waitFor()
  expect(await consent.isChecked()).toBe(false)
  await dialog.getByRole('textbox').fill('客户端断网后未恢复')
  await attach.check()
  await dialog.locator('summary').click({ timeout: 10_000 })
  expect(await dialog.locator('pre').textContent()).toContain('OFFLINE')
  expect(requests).toHaveLength(1)
  await page.setViewportSize({ width: 390, height: 700 })
  await page.emulateMedia({ colorScheme: 'dark' })
  await submit.scrollIntoViewIfNeeded()
  expect(await dialog.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true)
  await submit.click()
  await dialog.getByText('反馈已收到，谢谢！').waitFor({ timeout: 10_000 })
  expect(requests).toHaveLength(2)
  const reference = await dialog.locator('code').textContent()
  const sent = JSON.parse(requests[1]!) as { diagnostics: { events: { error_code: string }[] } }
  expect(sent.diagnostics.events.some(event => event.error_code === 'OFFLINE')).toBe(true)
  expect(sent).toMatchObject({
    submission_id: reference, category: 'bug', description: '客户端断网后未恢复',
  })
}, 120_000)
