import type { AccountUserId, PlatformSession } from '@deepseek-ai/dsh-deepseek-account/types'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import { ClientDiagnostics } from '../src/client-diagnostics.ts'
import { DiagnosticUploads } from '../src/diagnostic-uploads.ts'

const account: PlatformSession = {
  userId: 'account-one' as AccountUserId, token: 'private-token', origin: 'https://qingclaw.com',
  requestHeaders: { cookie: 'private-cookie' },
}

function submitted(init?: RequestInit) {
  if (typeof init?.body !== 'string') throw new Error('Expected a JSON submission')
  return JSON.parse(init.body) as { submission_id: string; diagnostics: { events: { operation_id: string }[] } }
}

function receipt(id: string) {
  return Response.json({ code: 0, data: { biz_code: 0, biz_data: { feedback_id: id } } })
}

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'desktop-uploads-'))
  const path = join(root, 'diagnostic-uploads-v1.json')
  const writers: ClientDiagnostics[] = []
  const queues: DiagnosticUploads[] = []
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  const post = vi.fn<typeof fetch>(async (_, init) => receipt(submitted(init).submission_id))
  vi.stubGlobal('fetch', post)
  function launch(enabled = true, version = '1.2.3') {
    const uploads = new DiagnosticUploads(root, version, enabled)
    queues.push(uploads)
    const diagnostics = new ClientDiagnostics(root, version, (event) => { uploads.record(event) })
    writers.push(diagnostics)
    function fail() {
      const id = diagnostics.start('update', '1.2.4')
      diagnostics.record(id, { phase: 'verify', outcome: 'failed', durationMs: 4.6, exitCode: 17,
        error: { code: 'ERR_UPDATER_INVALID_SIGNATURE', stack: '/private/path', message: 'secret' } })
      return id
    }
    async function close() {
      await diagnostics.flush()
      await uploads.close()
    }
    return { uploads, diagnostics, fail, close }
  }
  onTestFinished(async () => {
    for (const queue of queues) await queue.close()
    for (const writer of writers) await writer.flush()
    await rm(root, { recursive: true, force: true })
  })
  async function waitForPost(number: number, delay = 5000) {
    await vi.advanceTimersByTimeAsync(delay)
    await vi.waitFor(() => { expect(post).toHaveBeenCalledTimes(number) })
  }
  return { launch, post, path, waitForPost }
}

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it('posts only new failures to the production issuer and leaves the raw report local', async () => {
  const { launch, post, path, waitForPost } = await fixture()
  const { uploads, diagnostics, fail } = launch()
  fail()
  uploads.setSession({ ...account, origin: 'https://other.invalid' })
  fail()
  uploads.setSession({ ...account, token: 'different-token', userId: null })
  fail()
  await vi.advanceTimersByTimeAsync(90_000)
  expect(post).not.toHaveBeenCalled()
  uploads.setSession(account)
  diagnostics.record(diagnostics.start('plugin'), { phase: 'install', outcome: 'succeeded' })
  const at = Date.now()
  const id = fail()
  await uploads.flush()
  expect(await readFile(path, 'utf8')).not.toMatch(/private|secret|account-one/)
  await waitForPost(1)
  const [url, init] = post.mock.calls[0]!
  expect(url).toBe('https://qingclaw.com/auth-api/v0/dsh/feedback')
  expect(init).toMatchObject({ method: 'POST', redirect: 'error', cache: 'no-store', credentials: 'omit' })
  expect(init?.headers).toEqual({ 'X-DSH-Auth-Token': account.token, 'Content-Type': 'application/json' })
  const payload = submitted(init)
  expect(payload.submission_id).toMatch(/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u)
  expect(payload).toEqual({
    submission_id: payload.submission_id, category: 'diagnostic',
    diagnostics: { version: '1.2.3', platform: process.platform, arch: process.arch, events: [
      { operation_id: id, category: 'update', phase: 'verify', at, outcome: 'failed',
        version: '1.2.3', target_version: '1.2.4', error_code: 'ERR_UPDATER_INVALID_SIGNATURE', exit_code: 17, duration_ms: 5 },
    ] },
  })
  await vi.waitFor(async () => { expect(await readFile(path, 'utf8')).not.toContain(id) })
  expect((await diagnostics.feedbackSnapshot()).events).toHaveLength(4)
})

it('keeps failures from an unconfirmed grant in memory until the same grant has a verified account ID', async () => {
  const { launch, post, path, waitForPost } = await fixture()
  const { uploads, fail } = launch()
  uploads.setSession({ ...account, userId: null })
  const id = fail()
  await uploads.flush()
  await expect(readFile(path)).rejects.toMatchObject({ code: 'ENOENT' })
  await vi.advanceTimersByTimeAsync(60_000)
  expect(post).not.toHaveBeenCalled()
  uploads.setSession(account)
  await waitForPost(1)
  expect(submitted(post.mock.calls[0]![1]).diagnostics.events.map(event => event.operation_id)).toEqual([id])
})

it('replays the identical sealed batch after network loss, a restart and a mismatched receipt', async () => {
  const { launch, post, waitForPost, path } = await fixture()
  post.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(receipt('c9704acd-664f-403f-a227-39ba5a623113'))
  const first = launch()
  first.uploads.setSession(account)
  const id = first.fail()
  await waitForPost(1)
  await first.close()
  const second = launch(true, '1.2.5')
  second.uploads.setSession({ ...account, token: 'replacement' })
  await second.uploads.flush()
  await vi.advanceTimersByTimeAsync(50_000)
  expect(post).toHaveBeenCalledTimes(1)
  await waitForPost(2, 10_000)
  await waitForPost(3, 120_000)
  expect(post.mock.calls[1]![1]?.headers).toMatchObject({ 'X-DSH-Auth-Token': 'replacement' })
  for (const [, init] of post.mock.calls) expect(init?.body).toBe(post.mock.calls[0]![1]?.body)
  await vi.waitFor(async () => { expect(await readFile(path, 'utf8')).not.toContain(id) })
  await second.close()
  const third = launch()
  third.uploads.setSession(account)
  await third.uploads.flush()
  await vi.advanceTimersByTimeAsync(120_000)
  expect(post).toHaveBeenCalledTimes(3)
})

it.each([400, 409, 413, 415, 422])('drops a rejected batch on HTTP %i and delivers the next one', async (status) => {
  const { launch, post, path, waitForPost } = await fixture()
  post.mockResolvedValueOnce(new Response(null, { status }))
  const { uploads, fail } = launch()
  uploads.setSession(account)
  const rejected = fail()
  await waitForPost(1)
  await vi.waitFor(async () => { expect(await readFile(path, 'utf8')).not.toContain(rejected) })
  await vi.advanceTimersByTimeAsync(120_000)
  expect(post).toHaveBeenCalledTimes(1)
  const next = fail()
  await waitForPost(2)
  expect(submitted(post.mock.calls[1]![1]).diagnostics.events.map(event => event.operation_id)).toEqual([next])
})

it.each([401, 403])('pauses HTTP %i retries across restarts until the original account has a new credential', async (status) => {
  const { launch, post, path, waitForPost } = await fixture()
  post.mockResolvedValueOnce(new Response(null, { status }))
  const first = launch()
  first.uploads.setSession(account)
  const pending = first.fail()
  await waitForPost(1)
  await vi.waitFor(async () => { expect(await readFile(path, 'utf8')).toContain('"blocked":["') })
  first.uploads.setSession(null)
  first.uploads.setSession(account)
  await vi.advanceTimersByTimeAsync(120_000)
  expect(post).toHaveBeenCalledTimes(1)
  await first.close()
  const saved = await readFile(path, 'utf8')
  expect(saved).toContain(pending)
  expect(saved).not.toMatch(/private-token|account-one/)
  const second = launch()
  second.uploads.setSession(account)
  await second.uploads.flush()
  await vi.advanceTimersByTimeAsync(120_000)
  expect(post).toHaveBeenCalledTimes(1)
  second.uploads.setSession({ ...account, token: 'refreshed' })
  await waitForPost(2)
  expect(post.mock.calls[1]![1]?.headers).toMatchObject({ 'X-DSH-Auth-Token': 'refreshed' })
  expect(post.mock.calls[1]![1]?.body).toBe(post.mock.calls[0]![1]?.body)
})

it.each([429, 503])('backs off HTTP %i retries for one minute then two, preserving the original body', async (status) => {
  const { launch, post, waitForPost, path } = await fixture()
  post.mockResolvedValueOnce(new Response(null, { status })).mockResolvedValueOnce(new Response(null, { status }))
  const { uploads, fail } = launch()
  uploads.setSession(account)
  const id = fail()
  await waitForPost(1)
  await vi.advanceTimersByTimeAsync(55_000)
  expect(post).toHaveBeenCalledTimes(1)
  await waitForPost(2)
  await vi.advanceTimersByTimeAsync(115_000)
  expect(post).toHaveBeenCalledTimes(2)
  await waitForPost(3)
  for (const [, init] of post.mock.calls) expect(init?.body).toEqual(post.mock.calls[0]![1]?.body)
  await vi.waitFor(async () => { expect(await readFile(path, 'utf8')).not.toContain(id) })
})

it('cancels at sign-out and keeps pending reports isolated across account changes', async () => {
  const { launch, post, waitForPost } = await fixture()
  post.mockImplementationOnce((_, init) => new Promise((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => { reject(new Error('cancelled')) })
  }))
  const { uploads, fail } = launch()
  uploads.setSession(account)
  const original = fail()
  await waitForPost(1)
  uploads.signOut()
  expect(post.mock.calls[0]![1]?.signal?.aborted).toBe(true)
  fail()
  uploads.setSession({ ...account, userId: 'account-two' as AccountUserId, token: 'second' })
  const second = fail()
  await waitForPost(2, 60_000)
  expect(submitted(post.mock.calls[1]![1]).diagnostics.events.map(event => event.operation_id)).toEqual([second])
  uploads.setSession(account)
  await waitForPost(3, 60_000)
  expect(submitted(post.mock.calls[2]![1]).diagnostics.events.map(event => event.operation_id)).toEqual([original])
  expect(post.mock.calls[2]![1]?.body).toEqual(post.mock.calls[0]![1]?.body)
})

it('recovers an early startup failure only for the prior owner, including a crash after Host disconnect', async () => {
  const { launch, post, waitForPost } = await fixture()
  const first = launch()
  first.uploads.setSession(account)
  first.uploads.setSession(null)
  const crash = first.diagnostics.start('crash')
  first.diagnostics.record(crash, { phase: 'host', outcome: 'failed' })
  await first.close()
  const second = launch()
  const startup = second.diagnostics.start('startup')
  second.diagnostics.record(startup, { phase: 'main', outcome: 'failed' })
  await second.close()
  const third = launch()
  third.uploads.setSession({ ...account, userId: 'account-two' as AccountUserId })
  await third.uploads.flush()
  await vi.advanceTimersByTimeAsync(90_000)
  expect(post).not.toHaveBeenCalled()
  third.uploads.setSession(account)
  await waitForPost(1)
  expect(submitted(post.mock.calls[0]![1]).diagnostics.events.map(event => event.operation_id)).toEqual([crash, startup])
})

it('bounds a burst to ten pending batches and spaces requests at least one minute apart', async () => {
  const { launch, post, waitForPost, path } = await fixture()
  const { uploads, fail } = launch()
  uploads.setSession(account)
  const ids = Array.from({ length: 330 }, fail)
  await uploads.flush()
  const pending = await readFile(path, 'utf8')
  expect(pending.match(/"submission_id"/gu)).toHaveLength(10)
  expect(pending).not.toContain(ids[0])
  await waitForPost(1)
  expect(submitted(post.mock.calls[0]![1]).diagnostics.events.map(event => event.operation_id)).toEqual(ids.slice(30, 60))
  await vi.advanceTimersByTimeAsync(50_000)
  expect(post).toHaveBeenCalledTimes(1)
  await waitForPost(2, 10_000)
})

it('discards disabled queues and keeps manual previews available without backfilling them later', async () => {
  const { launch, post, path } = await fixture()
  const first = launch()
  first.uploads.setSession(account)
  first.fail()
  await first.close()
  const disabled = launch(false)
  disabled.uploads.setSession(account)
  disabled.fail()
  await disabled.close()
  await expect(readFile(path)).rejects.toMatchObject({ code: 'ENOENT' })
  const enabled = launch()
  enabled.uploads.setSession(account)
  await enabled.uploads.flush()
  await vi.advanceTimersByTimeAsync(90_000)
  expect(post).not.toHaveBeenCalled()
  expect((await enabled.diagnostics.feedbackSnapshot()).events).toHaveLength(2)
})

it.each(['expired', 'corrupt'] as const)('does not transmit a restored %s queue', async (kind) => {
  const { launch, post, path } = await fixture()
  const first = launch()
  first.uploads.setSession(account)
  first.fail()
  await first.close()
  if (kind === 'expired') await vi.advanceTimersByTimeAsync(8 * 24 * 60 * 60 * 1000)
  else await writeFile(path, (await readFile(path, 'utf8')).replace('"phase":"verify"', '"phase":"private"'))
  const next = launch()
  next.uploads.setSession(account)
  await next.uploads.flush()
  await vi.advanceTimersByTimeAsync(120_000)
  expect(post).not.toHaveBeenCalled()
})
