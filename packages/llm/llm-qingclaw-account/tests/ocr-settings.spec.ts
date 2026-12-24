import { Context } from '@deepseek-ai/cordis'
import { afterEach, expect, it, vi } from 'vitest'
import { installOcrDiagnostics } from '../src/ocr-diagnostics.ts'
import { OcrTrace } from '../src/ocr-run.ts'
import { installOcrSettings } from '../src/ocr-settings.ts'

const contexts: Context[] = []
afterEach(async () => {
  vi.unstubAllGlobals()
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
})

type Route = { path: string; fetch: (request: Request) => Promise<Response> }

function mount(name: string, locked = false, enabledByProfile = locked) {
  const ctx = new Context()
  contexts.push(ctx)
  const routes = new Map<string, Route>()
  const account = vi.fn(async (): Promise<{ origin: string; token: string } | undefined> =>
    ({ origin: 'https://qingclaw.com', token: 'fixture-token' }))
  ctx.provide('deepseekAccount', { getPlatformSession: account })
  let preference = enabledByProfile
  const mutate = vi.fn(async (_namespace: string, changes: { value: boolean }[]) => { preference = changes[0]!.value })
  ctx.provide('settings', { mutate })
  ctx.provide('profileContext', { name, ...(locked && { telemetryDisabledEnv: 'DO_NOT_TRACK' }) })
  ctx.provide('connection', { fetch: { register(route: Route) {
    routes.set(route.path, route)
    return () => { routes.delete(route.path) }
  } } })
  const enabled = installOcrSettings(ctx, 'account', () => preference)
  return { ctx, enabled, mutate, routes, account }
}

function post(value: unknown) {
  return new Request('http://localhost/', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(value),
  })
}

it('registers owner controls for desktop only and persists a validated preference', async () => {
  const host = mount('desktop')
  const web = mount('web')
  const path = '/api/qingclaw-ocr/diagnostics'
  await vi.waitFor(() => { expect(host.routes.has('/api/qingclaw-ocr/diagnostics')).toBe(true) })
  expect(web.routes.size).toBe(0)
  expect(host.enabled()).toBe(false)
  const route = host.routes.get(path)!
  expect(await (await route.fetch(new Request('http://localhost/'))).json()).toEqual({ enabled: false, locked: false })
  expect((await route.fetch(post({ enabled: true, text: 'private' }))).status).toBe(422)
  expect(host.mutate).not.toHaveBeenCalled()
  expect((await route.fetch(post({ enabled: true }))).status).toBe(200)
  expect(host.mutate).toHaveBeenCalledWith('account', [{ op: 'set', path: ['ocrDiagnostics'], value: true }])
  expect(host.enabled()).toBe(true)
  expect([...host.routes.keys()].sort()).toEqual([path, '/api/qingclaw-ocr/withdraw'])
  expect(host.routes.has('/api/qingclaw-ocr/sample')).toBe(false)
  expect(host.routes.has('/api/qingclaw-ocr/upload')).toBe(false)
})

it('drops unfinished OCR statistics when the owner switches off reporting', async () => {
  const host = mount('desktop', false, true)
  const send = vi.fn()
  vi.stubGlobal('fetch', send)
  const begin = installOcrDiagnostics(host.ctx, host.enabled)
  await vi.waitFor(() => { expect(host.routes.has('/api/qingclaw-ocr/diagnostics')).toBe(true) })
  const finish = begin('auto', false, new OcrTrace(), 1, 'fast')
  expect(finish).toBeDefined()
  const route = host.routes.get('/api/qingclaw-ocr/diagnostics')!
  expect(await (await route.fetch(post({ enabled: false }))).json()).toEqual({ enabled: false, locked: false })
  finish!('ok', 1)
  expect(begin('cloud', false, new OcrTrace(), 1, 'fast')).toBeUndefined()
  expect(host.account).toHaveBeenCalledOnce()
  expect(send).not.toHaveBeenCalled()
})

it('keeps a launcher opt-out locked even when the profile has opted in', async () => {
  const host = mount('desktop', true)
  await vi.waitFor(() => { expect(host.routes.has('/api/qingclaw-ocr/diagnostics')).toBe(true) })
  const route = host.routes.get('/api/qingclaw-ocr/diagnostics')!
  expect((await route.fetch(post({ enabled: true }))).status).toBe(403)
  expect(host.enabled()).toBe(false)
  expect(host.mutate).not.toHaveBeenCalled()
})

const id = 'a7cb5df7-790f-4113-a52c-a73d55413bc5'

async function receiptFixture() {
  const host = mount('desktop')
  const path = '/api/qingclaw-ocr/withdraw'
  await vi.waitFor(() => { expect(host.routes.has(path)).toBe(true) })
  return { host, withdraw: host.routes.get(path)!.fetch }
}

it('can still withdraw previous submissions with just an ID and the original login', async () => {
  const { withdraw } = await receiptFixture()
  const send = vi.fn<typeof fetch>(async () => new Response(null, { status: 204 }))
  vi.stubGlobal('fetch', send)
  const cleared = await withdraw(post({ submissionId: id.toUpperCase() }))
  expect(await cleared.json()).toEqual({ submissionId: id, withdrawn: true })
  expect(send).toHaveBeenCalledOnce()
  const [url, options] = send.mock.calls[0]!
  expect(url).toBe('https://qingclaw.com/auth-api/v0/dsh/ocr_samples/' + id)
  expect(options?.method).toBe('DELETE')
  expect(options?.body).toBeUndefined()
  expect(new Headers(options?.headers).get('x-dsh-auth-token')).toBe('fixture-token')
})

it('rejects extra data, invalid IDs and changed or missing account credentials', async () => {
  const { withdraw, host } = await receiptFixture()
  const send = vi.fn()
  vi.stubGlobal('fetch', send)
  expect((await withdraw(post({ submissionId: '../test' }))).status).toBe(422)
  expect((await withdraw(post({ submissionId: id, text: 'private' }))).status).toBe(422)
  for (const account of [undefined, { origin: 'https://qingclaw.com.test', token: 'unsafe' }]) {
    host.account.mockResolvedValueOnce(account)
    expect((await withdraw(post({ submissionId: id }))).status).toBe(401)
  }
  host.account.mockResolvedValueOnce({ origin: 'https://qingclaw.com', token: 'previous' })
  expect((await withdraw(post({ submissionId: id }))).status).toBe(401)
  expect(send).not.toHaveBeenCalled()
})

it('requires a definitive withdrawal response and never echoes raw upstream errors', async () => {
  const { withdraw } = await receiptFixture()
  const send = vi.fn<typeof fetch>()
    .mockRejectedValueOnce(new Error('secret error'))
    .mockResolvedValueOnce(new Response('secret response', { status: 404 }))
    .mockResolvedValueOnce(Response.json({ pending: true }, { status: 202 }))
  vi.stubGlobal('fetch', send)
  for (const status of [503, 404, 503]) {
    const response = await withdraw(post({ submissionId: id }))
    expect(response.status).toBe(status)
    expect(await response.text()).not.toContain('secret')
  }
  expect(send).toHaveBeenCalledTimes(3)
})

it('aborts a pending withdrawal on sign-out', async () => {
  const { host, withdraw } = await receiptFixture()
  const send = vi.fn<typeof fetch>((_url, init) => new Promise((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => { reject(new Error('aborted')) }, { once: true })
  }))
  vi.stubGlobal('fetch', send)
  const response = withdraw(post({ submissionId: id }))
  await vi.waitFor(() => { expect(send).toHaveBeenCalledOnce() })
  host.ctx.emit('deepseek-account/signed-out')
  expect((await response).status).toBe(503)
  expect(send.mock.calls[0]?.[1]?.signal?.aborted).toBe(true)
})
