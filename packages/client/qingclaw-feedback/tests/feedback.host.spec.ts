import type { Agent } from '@deepseek-ai/dsh-agent'
import { Context } from '@deepseek-ai/cordis'
import * as Connection from '@deepseek-ai/dsh-client-connection'
import { randomUUID } from 'node:crypto'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import * as Feedback from '../src/index.ts'
import { feedbackPath, archivePath } from '../src/feedback-protocol.ts'

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface PrincipalMap {
    /** A guest cannot inspect local diagnostics or submit on behalf of the owner. */
    'feedback-guest': { readonly kind: 'feedback-guest' }
  }
}

const origin = 'https://qingclaw.com'
const grant = { origin, token: 'host-secret', userId: '42' }
const body = { submission_id: randomUUID(), category: 'suggestion' as const, description: '改进更新提示' }
const base = 'https://desktop.example/'
const url = new URL(feedbackPath, base)
function ok(id = body.submission_id) {
  return Response.json({ code: 0, data: { biz_code: 0, biz_data: { feedback_id: id, private: true } } })
}
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

async function mount() {
  vi.stubEnv('DSH_CLIENT_VERSION', '0.3.0-rc.4.1')
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  const session = vi.fn(async (): Promise<typeof grant | null> => grant)
  ctx.provide('deepseekAccount', { getPlatformSession: session })
  await ctx.plugin(Connection).await()
  const plugin = ctx.plugin(Feedback)
  await plugin.await()
  const connection = ctx.connection
  const shared = connection.createSharedFetchHandler('/api')
  const handle = (input: URL, init?: RequestInit) => shared.fetch(new Request(input, init), connection.browserPeer)
  const website = vi.fn(async (_url: URL, _init: RequestInit) => ok())
  vi.stubGlobal('fetch', website)
  const post = (payload: unknown) => handle(url, {
    method: 'POST', headers: { 'content-type': 'application/json', 'X-DSH-Auth-Token': 'forged', cookie: 'private' },
    body: JSON.stringify(payload),
  })
  return { ctx, plugin, connection, shared, handle, website, session, post }
}

it('binds the upstream session exporter to one login and refuses stale or foreign credentials', async () => {
  const { ctx, session, plugin } = await mount()
  const exporter = ctx.get('qingclawFeedbackExporter')!
  expect(exporter).toMatchObject({ url: origin + '/auth-api/v0/dsh/feedback/v1/logs', compression: 'gzip' })
  expect(session).not.toHaveBeenCalled()
  session.mockResolvedValueOnce(null)
  await expect(exporter.headers()).rejects.toMatchObject({ code: 'QINGCLAW_FEEDBACK_LOGIN_REQUIRED' })
  session.mockResolvedValueOnce({ ...grant, origin: 'https://other.example' })
  await expect(exporter.headers()).rejects.toMatchObject({ code: 'QINGCLAW_FEEDBACK_LOGIN_REQUIRED' })
  await expect(exporter.headers()).resolves.toEqual({ 'X-DSH-Auth-Token': grant.token })
  const pending = exporter.headers()
  ctx.emit('deepseek-account/signed-out')
  await expect(pending).rejects.toMatchObject({ code: 'QINGCLAW_FEEDBACK_LOGIN_REQUIRED' })
  session.mockResolvedValue({ ...grant, token: 'replacement' })
  ctx.emit('credentials/record-updated', 'deepseek-account-platform/default' as never)
  await expect(exporter.headers()).rejects.toMatchObject({ code: 'QINGCLAW_FEEDBACK_LOGIN_REQUIRED' })
  await expect(ctx.get('qingclawFeedbackExporter')!.headers()).resolves.toEqual({ 'X-DSH-Auth-Token': 'replacement' })
  await plugin.dispose()
  expect(ctx.get('qingclawFeedbackExporter')).toBeUndefined()
})

it('keeps preview local, blocks guests and unregisters the route on unload', async () => {
  const { plugin, connection, shared, handle, session, website } = await mount()
  const guest = connection.createPeer({ principal: { kind: 'feedback-guest' } })
  for (const method of ['GET', 'POST']) {
    expect((await shared.fetch(new Request(url, { method }), guest)).status).toBe(403)
  }
  const preview = await handle(url)
  expect(preview.headers.get('cache-control')).toBe('no-store')
  expect(await preview.json()).toMatchObject({ version: '0.3.0-rc.4.1', events: [] })
  expect(session).not.toHaveBeenCalled()
  expect(website).not.toHaveBeenCalled()
  await plugin.dispose()
  expect((await handle(url)).status).toBe(404)
})

it('sends text only by default, using the current Host credential and a fixed QingClaw URL', async () => {
  const { website, post } = await mount()
  const response = await post(body)
  const [target, init] = website.mock.calls[0]!
  expect(target.href).toBe('https://qingclaw.com/auth-api/v0/dsh/feedback')
  expect(Object.fromEntries(new Headers(init.headers))).toEqual({
    'content-type': 'application/json', 'x-dsh-auth-token': grant.token,
  })
  expect(init).toMatchObject({ method: 'POST', redirect: 'error', cache: 'no-store' })
  expect(init.body).toBe(JSON.stringify(body))
  expect(await response.json()).toEqual({ feedback_id: body.submission_id })
})

it('forwards exactly the approved snapshot through the shared client transport and verifies the receipt', async () => {
  const { website, post } = await mount()
  const diagnostics = { version: '0.3.0-rc.4.1', arch: 'x64' as const, platform: 'win32' as const, events: [] }
  const payload = { ...body, diagnostics }
  expect((await post(payload)).status).toBe(200)
  const forwarded = website.mock.calls[0]![1].body
  expect(typeof forwarded === 'string' && JSON.parse(forwarded)).toEqual(payload)
  website.mockImplementationOnce(async () => ok(randomUUID()))
  expect((await post(payload)).status).toBe(502)
  website.mockImplementationOnce(async () => Response.json({ code: 0, detail: 'private' }))
  expect((await post(payload)).status).toBe(502)
  website.mockImplementationOnce(async () => Response.json('private'.repeat(1024)))
  expect((await post(payload)).status).toBe(502)
  website.mockImplementationOnce(async () => new Response(null, { status: 429 }))
  expect((await post(payload)).status).toBe(429)
})

it('rejects ambiguous bodies, untrusted destinations, raw logs and missing credentials', async () => {
  const { post, handle, session, website } = await mount()
  const diagnostics = { version: '1.2.3', platform: 'darwin', arch: 'arm64', events: [] }
  const event = { at: Date.now(), category: 'network', phase: 'network', outcome: 'failed' }
  for (const extra of [
    { description: '   ' }, { description: 'a'.repeat(2001) }, { user_id: 1 }, { diagnostics: null },
    { diagnostics: { ...diagnostics, file: 'document' } },
    { diagnostics: { ...diagnostics, events: [{ ...event, error_code: 'private' }] } },
    { diagnostics: { ...diagnostics, events: Array(31).fill(event) } },
  ]) expect((await post({ ...body, ...extra })).status).toBe(422)
  expect((await post({ ...body, description: '中'.repeat(12_000) })).status).toBe(413)
  expect((await handle(url, { method: 'POST', body: 'bad' })).status).toBe(415)
  expect((await handle(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: 'bad' })).status).toBe(400)
  expect(session).not.toHaveBeenCalled()
  session.mockResolvedValueOnce({ ...grant, origin: 'https://other.example' })
  expect((await post(body)).status).toBe(403)
  session.mockResolvedValueOnce(null)
  expect((await post(body)).status).toBe(401)
  expect(website).not.toHaveBeenCalled()
})

it('batches renderer and web errors automatically, retries unchanged and clears the queue on logout', async () => {
  vi.stubEnv('QINGCLAW_NATIVE_DIAGNOSTICS', '0')
  vi.stubEnv('QINGCLAW_AUTO_DIAGNOSTICS', '1')
  const { ctx, website, post } = await mount()
  vi.useFakeTimers()
  website.mockRejectedValueOnce(new Error('offline'))
  website.mockImplementation(async (_, init) => {
    if (typeof init.body !== 'string') throw new Error('Expected a JSON submission')
    const payload = JSON.parse(init.body) as { submission_id: ReturnType<typeof randomUUID> }
    return ok(payload.submission_id)
  })
  expect((await post({ error_code: 'OFFLINE', path: '/secret' })).status).toBe(422)
  expect((await post({ error_code: 'OFFLINE' })).status).toBe(204)
  ctx.emit('agent/error', { agent: {} as Agent, step: 1, turn: 1, error: { code: 'TIMEOUT', message: 'private' } })
  await vi.advanceTimersByTimeAsync(2000)
  expect(website).toHaveBeenCalledTimes(1)
  const wire = website.mock.calls[0]![1].body
  if (typeof wire !== 'string') throw new Error('Expected a JSON submission')
  expect(wire).not.toMatch(/private|description|secret/u)
  expect(JSON.parse(wire)).toMatchObject({
    category: 'diagnostic', diagnostics: { events: [{ error_code: 'OFFLINE' }, { error_code: 'TIMEOUT' }] },
  })
  await vi.advanceTimersByTimeAsync(60_000)
  expect(website.mock.calls[1]![1].body).toBe(wire)
  await post({ error_code: 'OFFLINE' })
  ctx.emit('deepseek-account/signed-out')
  await vi.advanceTimersByTimeAsync(180_000)
  expect(website).toHaveBeenCalledTimes(2)
})

it('does not duplicate native diagnostics, upload when disabled or move failures to the next credential', async () => {
  vi.stubEnv('QINGCLAW_NATIVE_DIAGNOSTICS', '1')
  vi.stubEnv('QINGCLAW_AUTO_DIAGNOSTICS', '1')
  const { ctx, website, session, post } = await mount()
  vi.useFakeTimers()
  ctx.emit('agent/error', { agent: {} as Agent, step: 1, turn: 1, error: { code: 'TIMEOUT' } })
  await vi.advanceTimersByTimeAsync(2000)
  expect(website).not.toHaveBeenCalled()
  await post({ error_code: 'OFFLINE' })
  session.mockResolvedValue({ ...grant, token: 'new' })
  await vi.advanceTimersByTimeAsync(2000)
  expect(website).not.toHaveBeenCalled()
  vi.stubEnv('QINGCLAW_AUTO_DIAGNOSTICS', '0')
  const disabled = await mount()
  await disabled.post({ error_code: 'OFFLINE' })
  await vi.advanceTimersByTimeAsync(2000)
  expect(disabled.website).not.toHaveBeenCalled()
  expect((await disabled.post(body)).status).toBe(200)
})

async function archiveHarness() {
  const world = await mount()
  const zip = vi.fn(async (_request: Request) => new Response('PK-test-only', { headers: { 'content-type': 'application/zip' } }))
  const unregister = world.connection.fetch.register({
    path: '/api/session.export', methods: ['GET'], requestBody: 'buffered', fetch: zip,
  })
  onTestFinished(unregister)
  const command = (data: unknown) => world.handle(new URL(archivePath, base), {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data),
  })
  const start = { action: 'start', session_id: 'private-session', consent: 'session-v1' }
  const status = async () => (await command({ action: 'status' })).json() as Promise<{ state: string; ref: string }>
  const success = async (_url: URL, init: RequestInit) => ok(new Headers(init.headers).get('X-Qingclaw-Submission-Id') as ReturnType<typeof randomUUID>)
  const turn = (id: string) => { world.ctx.emit('session/event', { id } as never, { type: 'turn/end' } as never) }
  return { ...world, zip, command, start, status, success, turn }
}

it('requires current session consent and owner access for the complete ZIP, and revokes on sign-out', async () => {
  const { zip, command, start, ctx, connection, shared, session, turn, website, status } = await archiveHarness()
  const guest = connection.createPeer({ principal: { kind: 'feedback-guest' } })
  const request = new Request(new URL(archivePath, base), {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(start),
  })
  expect((await shared.fetch(request, guest)).status).toBe(403)
  turn(start.session_id)
  expect(await status()).toEqual({ state: 'inactive' })
  expect((await command({ ...start, consent: undefined })).status).toBe(422)
  expect((await command({ ...start, path: 'private' })).status).toBe(422)
  session.mockResolvedValueOnce(null)
  expect((await command(start)).status).toBe(401)
  session.mockResolvedValueOnce({ ...grant, origin: 'https://other.example' })
  expect((await command(start)).status).toBe(403)
  expect(zip).not.toHaveBeenCalled()
  expect(website).not.toHaveBeenCalled()
  expect((await command(start)).status).toBe(200)
  ctx.emit('deepseek-account/session-expired')
  expect(await status()).toEqual({ state: 'inactive' })
  expect(website.mock.calls.every(([, init]) => init.signal?.aborted)).toBe(true)
})

it('uses the real export route, replays identical ZIP bytes and IDs, and follows only the authorized session until stopped', async () => {
  const { zip, command, start, website, status, success, turn } = await archiveHarness()
  vi.useFakeTimers()
  website.mockRejectedValueOnce(new Error('offline')).mockImplementation(success)
  await command(start)
  await vi.advanceTimersByTimeAsync(1)
  const pending = await status()
  expect(pending.state).toBe('retrying')
  const [target, init] = website.mock.calls[0]!
  expect(target.href).toBe('https://qingclaw.com/auth-api/v0/dsh/session-archives')
  expect(init.redirect).toBe('error')
  const headers = new Headers(init.headers)
  expect(headers.get('x-qingclaw-archive-consent')).toBe('session-v1')
  expect(headers.get('x-qingclaw-session-ref')).toBe(pending.ref)
  expect(headers.get('x-dsh-auth-token')).toBe(grant.token)
  expect(await (init.body as Blob).text()).toBe('PK-test-only')
  expect(zip.mock.calls[0]![0].url).toContain('/api/session.export?sessionId=private-session&includeDescendants=true')
  await vi.advanceTimersByTimeAsync(30_000)
  expect(website.mock.calls[1]![1].body).toBe(init.body)
  expect(new Headers(website.mock.calls[1]![1].headers).get('x-qingclaw-submission-id')).toBe(headers.get('x-qingclaw-submission-id'))
  expect(await status()).toMatchObject({ state: 'synced', receipt: headers.get('x-qingclaw-submission-id') })
  expect((await command(start)).status).toBe(409)
  expect((await command({ action: 'stop', ref: randomUUID() })).status).toBe(409)
  turn('unrelated')
  await vi.advanceTimersByTimeAsync(6000)
  expect(zip).toHaveBeenCalledTimes(1)
  turn(start.session_id)
  turn(start.session_id)
  await vi.advanceTimersByTimeAsync(6000)
  expect(zip).toHaveBeenCalledTimes(2)
  expect(website).toHaveBeenCalledTimes(3)
  await command({ action: 'stop', ref: pending.ref })
  turn(start.session_id)
  await vi.advanceTimersByTimeAsync(6000)
  expect(zip).toHaveBeenCalledTimes(2)
  expect(await status()).toEqual({ state: 'inactive' })
})

it('aborts an active ZIP request on grant replacement and blocks a different account from seeing the receipt', async () => {
  const { command, start, status, ctx, website } = await archiveHarness()
  vi.useFakeTimers()
  website.mockImplementation(async (_url, init) => {
    await new Promise<void>(resolve => init.signal?.addEventListener('abort', () => { resolve() }))
    throw new Error('cancelled')
  })
  await command(start)
  await vi.advanceTimersByTimeAsync(1)
  expect(website).toHaveBeenCalledTimes(1)
  ctx.emit('credentials/record-updated', 'deepseek-account-platform/default' as never)
  expect(website.mock.calls[0]![1].signal?.aborted).toBe(true)
  expect(await status()).toEqual({ state: 'inactive' })
})

it('retries transient export failures and explicitly reports missing attachments', async () => {
  const { command, start, status, website, zip } = await archiveHarness()
  vi.useFakeTimers()
  zip.mockImplementationOnce(async () => new Response(null, { status: 500 }))
  website.mockImplementationOnce(async (_url, init) => Response.json({ code: 0, data: { biz_code: 0, biz_data: {
    feedback_id: new Headers(init.headers).get('X-Qingclaw-Submission-Id'), missing_attachments: true,
  } } }))
  await command(start)
  await vi.advanceTimersByTimeAsync(1)
  expect((await status()).state).toBe('retrying')
  await vi.advanceTimersByTimeAsync(30_000)
  expect((await status()).state).toBe('partial')
  expect(zip).toHaveBeenCalledTimes(2)
  expect(website).toHaveBeenCalledOnce()
})

it('suspends a rejected share without exporting any future turns', async () => {
  const { command, start, status, website, zip, turn } = await archiveHarness()
  vi.useFakeTimers()
  website.mockImplementationOnce(async () => new Response(null, { status: 413 }))
  await command(start)
  await vi.advanceTimersByTimeAsync(1)
  expect((await status()).state).toBe('oversize')
  turn(start.session_id)
  await vi.advanceTimersByTimeAsync(900_000)
  expect(zip).toHaveBeenCalledOnce()
  expect(website).toHaveBeenCalledOnce()
})
