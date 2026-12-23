/** Boundary between the local owner route, the device credential and the free gateway probe. */
import { Context } from '@deepseek-ai/cordis'
import type { PlatformSession } from '@deepseek-ai/dsh-deepseek-account'
import { afterEach, expect, it, vi } from 'vitest'
import { ModelKeyCache } from '../src/model-key.ts'
import { installQuotaCheck } from '../src/quota-status.ts'

type Route = { path: string; methods: string[]; fetch: (request: Request) => Promise<Response> }

const owner = '/api/qingclaw/quota-status'
const gateway = 'https://gateway.test/v1'
const login = { origin: 'https://account.test', token: 'device', userId: null }

const cleanup: (() => Promise<void>)[] = []
afterEach(async () => {
  vi.unstubAllGlobals()
  for (const close of cleanup.splice(0)) await close()
})

async function mount() {
  const ctx = new Context()
  const routes = new Map<string, Route>()
  ctx.provide('connection', { fetch: { register(route: Route) {
    routes.set(route.path, route)
    return () => { routes.delete(route.path) }
  } } })
  const request = vi.fn<typeof fetch>(async () => Response.json({ code: 0, data: { biz_code: 0, biz_data: { api_key: 'fixture' } } }))
  const getPlatformSession = vi.fn<() => Promise<PlatformSession | null>>(async () => login)
  const cache = new ModelKeyCache({
    account: { getPlatformSession, refreshUsage: async () => {} },
    timeoutMs: () => 3_000, request,
  })
  const probe = vi.fn<typeof fetch>(async () => Response.json({ status: 'ready' }))
  vi.stubGlobal('fetch', probe)
  installQuotaCheck(ctx, cache, () => ({ protocol: { baseURL: gateway }, modelTokenTimeoutMs: 3_000 }))
  cleanup.push(async () => {
    await ctx.fiber.dispose()
    expect(routes.size).toBe(0)
    await cache.dispose()
  })
  await vi.waitFor(() => { expect(routes.get(owner)?.methods).toEqual(['GET']) })
  const read = (suffix = '', signal?: AbortSignal) =>
    routes.get(owner)!.fetch(new Request('http://localhost' + owner + suffix, { signal: signal ?? null }))
  return { read, request, probe, getPlatformSession, ctx }
}

it.each(['ready', 'waiting', 'empty'])('only returns the status %s from an explicit no-store gateway read', async (status) => {
  const { read, request, probe } = await mount()
  expect(probe).not.toHaveBeenCalled()
  expect(request).not.toHaveBeenCalled()
  probe.mockResolvedValueOnce(Response.json({ status, debug: 'private' }))
  const result = await read()
  expect(result.status).toBe(200)
  expect(result.headers.get('cache-control')).toBe('no-store')
  expect(await result.json()).toEqual({ status })
  expect(request).toHaveBeenCalledOnce()
  expect(probe).toHaveBeenCalledOnce()
  const [url, options] = probe.mock.calls[0]!
  expect(url).toEqual(new URL(gateway + '/quota/status'))
  expect(options).toMatchObject({ method: 'GET', cache: 'no-store', credentials: 'omit', redirect: 'error' })
  expect(options?.body).toBeUndefined()
  expect(new Headers(options?.headers).get('authorization')).toBe('Bearer fixture')
  expect(new Headers(options?.headers).get('x-dsh-auth-token')).toBeNull()
})

it('does not send a probe with owner-supplied parameters or without a signed-in account', async () => {
  const { read, getPlatformSession, request, probe } = await mount()
  expect((await read('?user=other')).status).toBe(400)
  getPlatformSession.mockResolvedValue(null)
  expect((await read()).status).toBe(401)
  expect(request).not.toHaveBeenCalled()
  expect(probe).not.toHaveBeenCalled()
})

it('treats old gateways, upstream errors and invalid replies as unavailable, never as a release', async () => {
  const { read, probe } = await mount()
  for (const value of [
    new Response(null, { status: 404 }), Response.json({ status: 'ready' }, { status: 503 }),
    new Response('{"status":"ready"}'), new Response('{', { headers: { 'content-type': 'application/json' } }),
    Response.json({ status: 'ready', debug: 'private'.repeat(300) }), Response.json({ status: 'ok' }),
  ]) {
    probe.mockResolvedValueOnce(value)
    const response = await read()
    expect(response.status).toBe(502)
    expect(await response.text()).toBe('')
  }
  probe.mockRejectedValueOnce(new Error('private'))
  expect((await read()).status).toBe(502)
  expect(probe).toHaveBeenCalledTimes(7)
})

it.each([[10, 'waiting'], [0, 'empty']])('recognizes explicit credit refusal during key refresh at balance %s', async (quota_available, status) => {
  const { read, probe, request } = await mount()
  request.mockResolvedValueOnce(Response.json({ data: { reason: 'no_quota', quota_available, quota_held: 0 } }, { status: 403 }))
  expect(await (await read()).json()).toEqual({ status })
  expect(probe).not.toHaveBeenCalled()
})

it('discards a late reply after a change of login, an aborted request or sign-out', async () => {
  const { read, probe, getPlatformSession, ctx } = await mount()
  probe.mockImplementationOnce(async () => {
    getPlatformSession.mockResolvedValue({ ...login, token: 'changed' })
    return Response.json({ status: 'ready' })
  })
  expect((await read()).status).toBe(401)
  for (const signOut of [false, true]) {
    const request = new AbortController()
    probe.mockImplementationOnce(async (_url, init) => {
      if (signOut) ctx.emit('deepseek-account/signed-out')
      else request.abort()
      expect(init?.signal?.aborted).toBe(true)
      return Response.json({ status: 'ready' })
    })
    expect((await read('', request.signal)).status).toBe(504)
  }
})

it('discards a credit denial returned after the login changed', async () => {
  const { read, probe, request, getPlatformSession } = await mount()
  request.mockImplementationOnce(async () => {
    getPlatformSession.mockResolvedValue({ ...login, token: 'changed' })
    return Response.json({ data: { reason: 'no_quota', quota_available: 0 } }, { status: 403 })
  })
  expect((await read()).status).toBe(401)
  expect(probe).not.toHaveBeenCalled()
})
