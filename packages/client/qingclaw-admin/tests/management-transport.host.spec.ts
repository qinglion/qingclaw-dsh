import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { Context } from '@deepseek-ai/cordis'
import { ConnectionAuthentication, HostConnectionService } from '@deepseek-ai/dsh-client-connection'
import { bridge } from '@deepseek-ai/dsh-client-connection/src/http-bridge.ts'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import { marketRequest } from '../src/market-request.ts'
import { apply } from '../src/index.ts'
import { CONTROL_PATH } from '../src/types.ts'

const httpFetch = globalThis.fetch
afterEach(() => vi.unstubAllGlobals())

async function serve() {
  const ctx = new Context()
  new ConnectionAuthentication(ctx)
  const connection = new HostConnectionService(ctx, [])
  ctx.provide('deepseekAccount', {
    getPlatformSession: async () => ({ origin: 'https://website.example', token: 'host-token', requestHeaders: {} }),
  } as Context['deepseekAccount'])
  const fiber = ctx.plugin(apply)
  await fiber.await()
  const handler = connection.createSharedFetchHandler('/api')
  const server = createServer((req, res) => {
    void bridge(req, res, handler, connection.browserPeer).catch(() => {
      res.writeHead(400)
      res.end()
    })
  })
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
  onTestFinished(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => { if (error) reject(error); else resolve() })
    })
    await fiber.dispose()
  })
  const base = 'http://127.0.0.1:' + String((server.address() as AddressInfo).port)
  vi.stubGlobal('document', { baseURI: base + '/' })
  const carrier = vi.fn((url: URL, init: RequestInit) => httpFetch(url, init))
  vi.stubGlobal('__DSH_TRANSPORT__', { fetch: carrier })
  return { base, carrier }
}

it('reads, requests and approves a listing through the owner HTTP bridge', async () => {
  const { base, carrier } = await serve()
  const website = vi.fn(async (url: URL, init: RequestInit) => {
    expect(url.origin).toBe('https://website.example')
    if (init.method === 'GET') return Response.json({ publications: [] })
    expect(new Headers(init.headers).get('content-type')).toBe('application/json')
    if (url.pathname.endsWith('/7/list')) return Response.json({ state: 'publishing' }, { status: 202 })
    expect(url.pathname).toBe('/auth-api/v0/dsh/plugin-publications')
    expect(JSON.parse(init.body as string)).toEqual({ package_name: '@qinglion/workbench', version: '2.7.2-beta.1' })
    return Response.json({ state: 'pending' }, { status: 201 })
  })
  vi.stubGlobal('fetch', website)
  const signal = new AbortController().signal
  expect(await marketRequest('publications', signal)).toEqual({ publications: [] })
  expect(await marketRequest('submit', signal, { post: true, params: { package_name: '@qinglion/workbench', version: '2.7.2-beta.1' } }))
    .toEqual({ state: 'pending' })
  expect(await marketRequest('list', signal, { post: true, params: { id: '7' } })).toEqual({ state: 'publishing' })
  for (const [input] of carrier.mock.calls) expect(input.pathname).toBe(CONTROL_PATH)
  const obsoleteUpload = new URL('/api/qingclaw-market/upload?action=submit', base)
  expect((await httpFetch(obsoleteUpload, { method: 'POST' })).status).toBe(404)
  expect(website).toHaveBeenCalledTimes(3)
})

it('keeps tester IDs in the request body and never falls back to public listing approval', async () => {
  const { carrier } = await serve()
  const website = vi.fn(async (url: URL, init: RequestInit) => {
    expect(url.origin).toBe('https://website.example')
    expect(new Headers(init.headers).get('X-DSH-Auth-Token')).toBe('host-token')
    if (url.pathname.endsWith('/7/list-with-audience')) return Response.json({}, { status: 404 })
    expect(url.pathname).toBe('/auth-api/v0/dsh/plugin-publications/7/audience')
    return Response.json({ state: 'published' })
  })
  vi.stubGlobal('fetch', website)
  const signal = new AbortController().signal
  const audience = { audience: 'selected', tester_ids: Array.from({ length: 500 }, (_, index) => index + 4000) } as const
  const options = { post: true, params: { id: '7' } }
  await expect(marketRequest('list-with-audience', signal, { ...options, payload: audience })).rejects.toThrow('audience_unavailable')
  await marketRequest('audience', signal, { ...options, payload: { audience: 'all', tester_ids: [] } })
  expect(website).toHaveBeenCalledTimes(2)
  expect(JSON.parse(website.mock.calls[0]![1].body as string)).toEqual(audience)
  expect(JSON.parse(website.mock.calls[1]![1].body as string)).toEqual({ audience: 'all', tester_ids: [] })
  expect(carrier.mock.calls[0]![0].search).toBe('?action=list-with-audience&id=7')
})

it('targets one package and sends a single publisher change in the request body', async () => {
  const { carrier } = await serve()
  const website = vi.fn(async (_url: URL, _init: RequestInit) => Response.json({}))
  vi.stubGlobal('fetch', website)
  const signal = new AbortController().signal
  const publisher = { package_name: '@qinglion/notes', owner_id: 8, user_id: 12 }
  for (const operation of ['add', 'remove'] as const) {
    const payload = { ...publisher, operation }
    await marketRequest('collaborator', signal, { post: true, payload })
    expect(carrier.mock.calls.at(-1)?.[0].search).toBe('?action=collaborator')
    const [url, init] = website.mock.calls.at(-1)!
    expect(url.href).toBe('https://website.example/auth-api/v0/dsh/registry/packages/collaborators')
    expect(init.method).toBe('PATCH')
    expect(JSON.parse(init.body as string)).toEqual(payload)
  }
})
