import sharp from 'sharp'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, expect, it, vi } from 'vitest'
import { installOcrDiagnostics } from '../src/ocr-diagnostics.ts'
import { OcrTrace } from '../src/ocr-run.ts'
import { installOcrSettings, sampleResponse } from '../src/ocr-settings.ts'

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
  await vi.waitFor(() => { expect(host.routes.size).toBe(4) })
  expect(web.routes.size).toBe(0)
  expect(host.enabled()).toBe(false)
  const route = host.routes.get(path)!
  expect(await (await route.fetch(new Request('http://localhost/'))).json()).toEqual({ enabled: false, locked: false })
  expect((await route.fetch(post({ enabled: true, text: 'private' }))).status).toBe(422)
  expect(host.mutate).not.toHaveBeenCalled()
  expect((await route.fetch(post({ enabled: true }))).status).toBe(200)
  expect(host.mutate).toHaveBeenCalledWith('account', [{ op: 'set', path: ['ocrDiagnostics'], value: true }])
  expect(host.enabled()).toBe(true)
  expect(host.routes.get('/api/qingclaw-ocr/sample')?.fetch).toBe(sampleResponse)
})

it('drops unfinished OCR statistics when the owner switches off reporting', async () => {
  const host = mount('desktop', false, true)
  const send = vi.fn()
  vi.stubGlobal('fetch', send)
  const begin = installOcrDiagnostics(host.ctx, host.enabled)
  await vi.waitFor(() => { expect(host.routes.size).toBe(4) })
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
  await vi.waitFor(() => { expect(host.routes.size).toBe(4) })
  const route = host.routes.get('/api/qingclaw-ocr/diagnostics')!
  expect((await route.fetch(post({ enabled: true }))).status).toBe(403)
  expect(host.enabled()).toBe(false)
  expect(host.mutate).not.toHaveBeenCalled()
})

it('rejects samples with missing approval without echoing private text', async () => {
  const response = await sampleResponse(post({ text: 'private', userApproved: false }))
  expect(response.status).toBe(422)
  expect(await response.text()).not.toContain('private')
})

const id = 'a7cb5df7-790f-4113-a52c-a73d55413bc5'
const sample = {
  page: 815, text: '人民币38,590.43元', submissionId: id,
  userApproved: true, uploadApproved: true, crop: { left: 1, top: 3, width: 18, height: 4 },
}

async function uploadFixture() {
  const host = mount('desktop')
  await vi.waitFor(() => { expect(host.routes.size).toBe(4) })
  const source = await sharp({ create: { width: 30, height: 20, channels: 3, background: 'green' } })
    .withExif({ IFD0: { ImageDescription: 'Do not transmit this page' } }).png().toBuffer()
  const body = { ...sample, image: source.toString('base64') }
  return {
    host, body, upload: host.routes.get('/api/qingclaw-ocr/upload')!.fetch,
    withdraw: host.routes.get('/api/qingclaw-ocr/withdraw')!.fetch,
  }
}

it('uploads only a locally re-encoded crop and corrected line to the private sample API, independently of diagnostics', async () => {
  const send = vi.fn<typeof fetch>(async () => Response.json({ submission_id: id }, { status: 201 }))
  vi.stubGlobal('fetch', send)
  const { body, host, upload, withdraw } = await uploadFixture()
  const response = await upload(post(body))
  expect(response.status).toBe(200)
  expect(await response.json()).toEqual({ submissionId: id })
  expect(response.headers.get('cache-control')).toBe('no-store')
  expect(host.enabled()).toBe(false)
  expect(send).toHaveBeenCalledOnce()
  const [url, options] = send.mock.calls[0]!
  expect(url).toBe('https://qingclaw.com/auth-api/v0/dsh/ocr_samples')
  expect(options).toMatchObject({ method: 'POST', credentials: 'omit', redirect: 'error', cache: 'no-store' })
  expect(new Headers(options?.headers).get('x-dsh-auth-token')).toBe('fixture-token')
  const payload = JSON.parse(String(options?.body)) as { png: string }
  expect(payload).toEqual({ submission_id: id, text: sample.text, consent_version: 1, png: expect.any(String) })
  expect(payload.png).not.toEqual(body.image)
  const metadata = await sharp(Buffer.from(payload.png, 'base64')).metadata()
  expect(metadata).toMatchObject({ format: 'png', width: 18, height: 4, channels: 3 })
  expect(metadata.exif).toBeUndefined()
  send.mockResolvedValueOnce(new Response(null, { status: 204 }))
  const cleared = await withdraw(post({ submissionId: id }))
  expect(await cleared.json()).toEqual({ submissionId: id, withdrawn: true })
  expect(send.mock.calls[1]?.[0]).toBe('https://qingclaw.com/auth-api/v0/dsh/ocr_samples/' + id)
  expect(send.mock.calls[1]?.[1]?.method).toBe('DELETE')
  expect(send.mock.calls[1]?.[1]?.body).toBeUndefined()
})

it('keeps exports local and requires the exact authorized selection and an unchanged production account for upload', async () => {
  const send = vi.fn<typeof fetch>()
  vi.stubGlobal('fetch', send)
  const { body, upload, withdraw, host } = await uploadFixture()
  const { submissionId: _id, uploadApproved: _flag, ...local } = body
  expect((await sampleResponse(post(local))).status).toBe(200)
  for (const invalid of [local, { ...body, uploadApproved: false }, { ...body, userApproved: false },
    { ...body, filename: 'sensitive' }, { ...body, crop: { ...body.crop, height: 300 } }, { ...body, text: 'two\nlines' }]) {
    expect((await upload(post(invalid))).status).toBe(422)
  }
  expect((await withdraw(post({ submissionId: '../test' }))).status).toBe(422)
  expect((await withdraw(post(body))).status).toBe(422)
  for (const account of [undefined, { origin: 'https://qingclaw.com.test', token: 'unsafe' }]) {
    host.account.mockResolvedValueOnce(account)
    expect((await upload(post(body))).status).toBe(401)
  }
  host.account.mockResolvedValueOnce({ origin: 'https://qingclaw.com', token: 'previous' })
  expect((await upload(post(body))).status).toBe(401)
  expect(send).not.toHaveBeenCalled()
})

it('requires an exact upload receipt, never echoes raw upstream errors and permits a manual retry of the same ID', async () => {
  const { body, upload, withdraw } = await uploadFixture()
  const send = vi.fn<typeof fetch>()
    .mockRejectedValueOnce(new Error('secret error'))
    .mockResolvedValueOnce(Response.json({ submission_id: 'wrong' }))
    .mockResolvedValueOnce(new Response('secret response', { status: 409 }))
    .mockResolvedValueOnce(Response.json({ submission_id: id }))
    .mockResolvedValueOnce(Response.json({ pending: true }, { status: 202 }))
  vi.stubGlobal('fetch', send)
  for (const status of [503, 503, 409, 200]) {
    const response = await upload(post(body))
    expect(response.status).toBe(status)
    expect(await response.text()).not.toContain('secret')
  }
  expect(send).toHaveBeenCalledTimes(4)
  expect(new Set(send.mock.calls.map(([, options]) => options?.body)).size).toBe(1)
  expect((await withdraw(post({ submissionId: id }))).status).toBe(503)
})

it('aborts a pending sample transfer on sign-out', async () => {
  const { host, upload, body } = await uploadFixture()
  const send = vi.fn<typeof fetch>((_url, init) => new Promise((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => { reject(new Error('aborted')) }, { once: true })
  }))
  vi.stubGlobal('fetch', send)
  const response = upload(post(body))
  await vi.waitFor(() => { expect(send).toHaveBeenCalledOnce() })
  host.ctx.emit('deepseek-account/signed-out')
  expect((await response).status).toBe(503)
  expect(send.mock.calls[0]?.[1]?.signal?.aborted).toBe(true)
})
