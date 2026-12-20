import { createHash } from 'node:crypto'
import { Context } from '@deepseek-ai/cordis'
import * as Connection from '@deepseek-ai/dsh-client-connection'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import * as Account from '../src/index.ts'
import { getUsageHistory, getUsageSummary } from '../src/usage.ts'
import { USAGE_PATH } from '../src/usage-protocol.ts'

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface PrincipalMap {
    /** Simulate a non-owner caller on the shared route. */
    'test-guest': { readonly kind: 'test-guest'; readonly guest: string }
  }
}

const origin = 'https://qingclaw.example'
const grant = { origin, token: 'secret', userId: 'user1', requestHeaders: { 'X-Deployment': 'test' } }
const base = 'https://shell.example/'
const stamp = '2026-12-20T16:25:00.123456+08:00'
const model = { model: 'deepseek-flash', kind: 'text' }
const session = { session_id: 'case:1' }
const cost = { charged_micro: '9007199254740993' }
const subtotal = { ...cost, settled_count: 1 }
const order = {
  ...model, ...session, ...cost, turn: 2, step: 7, closed_at: stamp,
  input_tokens: 1410, cache_read_tokens: 850, output_tokens: 35, units: 0,
}
const snapshot = {
  period: 'month', as_of: stamp, ...subtotal,
  unassigned_micro: '0', unassigned_count: 0, unassigned_turn_micro: '0', unassigned_turn_count: 0,
  session_count: 1, turn_count: 0, total_count: 1,
  models: [{ ...model, ...subtotal }], sessions: [{ ...session, ...subtotal }], turns: [], orders: [order],
}
const empty = {
  ...snapshot, charged_micro: '0', settled_count: 0, session_count: 0, total_count: 0,
  models: [], sessions: [], orders: [],
}

function ok(data: unknown): Response {
  return Response.json({ code: 0, data: { biz_code: 0, biz_data: data } }, { headers: { 'X-Secret': 'private' } })
}

afterEach(() => vi.unstubAllGlobals())

// Use the real Connection registry and Peer checks. Only the website and
// account credential provider are local substitutes.
async function mount(local = false) {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  const getPlatformSession = vi.fn(async (): Promise<typeof grant | null> => grant)
  ctx.provide('deepseekAccount', { getPlatformSession })
  if (local) {
    const header = { id: 'history-7', origin: 'user' }
    const event = { seq: 1, type: 'tool/call', data: { turn: 5, step: 2, name: 'image_generate', callId: 'submission' } }
    ctx.provide('sessionPersistence', {
      list: async () => [{ header, revision: 'r' }],
      open: async () => ({
        header, id: header.id, inheritedEventCount: 0, read: async () => ({ events: [event] }), close: async () => {},
      }),
    })
  }
  await ctx.plugin(Connection).await()
  const plugin = ctx.plugin(Account)
  await plugin.await()
  const connection = ctx.connection
  const shared = connection.createSharedFetchHandler('/api')
  const fetch = vi.fn((url: URL, init: RequestInit) => shared.fetch(new Request(url, init), connection.browserPeer))
  vi.stubGlobal('document', { baseURI: base })
  vi.stubGlobal('__DSH_TRANSPORT__', { fetch })
  function request(query = '', init?: RequestInit) {
    return shared.fetch(new Request(new URL(USAGE_PATH + '?' + query, base), init), connection.browserPeer)
  }
  return { request, fetch, plugin, getPlatformSession, shared, connection }
}

it('serves only the owner over GET and releases the route when the plugin is removed', async () => {
  const website = vi.fn(async () => ok(snapshot))
  vi.stubGlobal('fetch', website)
  const { connection, shared, request, plugin, getPlatformSession } = await mount()
  const guest = connection.createPeer({ principal: { kind: 'test-guest', guest: 'usage' } })
  expect((await shared.fetch(new Request(new URL(USAGE_PATH, base)), guest)).status).toBe(403)
  expect((await request('', { method: 'POST' })).status).toBe(404)
  expect(getPlatformSession).not.toHaveBeenCalled()
  await plugin.dispose()
  expect((await request()).status).toBe(404)
  expect(website).not.toHaveBeenCalled()
})

it('forwards only checked parameters and Host credentials and strips private website fields', async () => {
  const website = vi.fn(async (_url: URL, _init: RequestInit) => ok({
    ...snapshot, account: 'secret', models: [{ ...snapshot.models[0], tariff: 'private' }],
    sessions: [{ ...snapshot.sessions[0], title: 'private' }],
    orders: [{ ...order, state: 'settled', request_id: 'private', prompt: 'private' }],
  }))
  vi.stubGlobal('fetch', website)
  const { request } = await mount()
  const response = await request('period=month', { headers: { cookie: 'private', 'X-DSH-Auth-Token': 'untrusted' } })
  const [url, init] = website.mock.calls[0]!
  expect(url.href).toBe(origin + '/auth-api/v0/dsh/model/usage_summary?period=month')
  expect(init).toMatchObject({ method: 'GET', redirect: 'error', cache: 'no-store' })
  expect(Object.fromEntries(new Headers(init.headers))).toEqual({ 'x-dsh-auth-token': 'secret', 'x-deployment': 'test' })
  expect(response.headers.get('cache-control')).toBe('no-store')
  expect(response.headers.has('x-secret')).toBe(false)
  expect(await response.json()).toEqual(snapshot)
})

it('delivers exact amounts above Number.MAX_SAFE_INTEGER to the client through the Host route', async () => {
  const website = vi.fn(async (_url: URL) => ok({
    ...snapshot, period: 'all', turn_count: 1, turns: [{ turn: 2, ...subtotal }],
  }))
  vi.stubGlobal('fetch', website)
  const { fetch } = await mount()
  const result = await getUsageSummary({
    period: 'all', sessionId: 'case:1', turn: 2, model: 'deepseek-flash', page: 1, sessionPage: 1, turnPage: 1,
  })
  expect(fetch).toHaveBeenCalledOnce()
  expect(website.mock.calls[0]![0].search).toBe('?period=all&session_id=case%3A1&turn=2&model=deepseek-flash&page=1&session_page=1&turn_page=1')
  expect(result).toEqual({
    period: 'all', asOf: stamp, chargedMicro: cost.charged_micro, settledCount: 1, totalCount: 1,
    unassignedMicro: '0', unassignedCount: 0, unassignedTurnMicro: '0', unassignedTurnCount: 0,
    sessionCount: 1, turnCount: 1,
    models: [{ ...model, chargedMicro: cost.charged_micro, settledCount: 1 }],
    sessions: [{ sessionId: session.session_id, chargedMicro: cost.charged_micro, settledCount: 1 }],
    turns: [{ turn: 2, chargedMicro: cost.charged_micro, settledCount: 1 }],
    orders: [{ ...model, sessionId: session.session_id, turn: 2, step: 7, closedAt: stamp,
      inputTokens: 1410, cacheReadTokens: 850, outputTokens: 35, units: 0, chargedMicro: cost.charged_micro }],
  })
})

it('distinguishes an empty snapshot from a failure and keeps unassigned charges separate', async () => {
  const website = vi.fn(async (_url: URL) => ok(empty))
    .mockResolvedValueOnce(ok({
      ...snapshot, unassigned_micro: cost.charged_micro, unassigned_count: 1, session_count: 0,
      sessions: [], orders: [{ ...order, session_id: '', turn: 0, step: 0 }],
    }))
  vi.stubGlobal('fetch', website)
  await mount()
  expect(await getUsageSummary({ unassigned: true })).toMatchObject({
    unassignedMicro: cost.charged_micro, unassignedCount: 1, sessionCount: 0, sessions: [],
  })
  expect(website.mock.calls[0]![0].search).toBe('?unassigned=1')
  expect(await getUsageSummary({})).toMatchObject({ chargedMicro: '0', orders: [], models: [] })
})

it('keeps the full gateway total across independently paged tool calls and unnumbered work', async () => {
  const group = { charged_micro: '4200000', settled_count: 42 }
  const calls = Array.from({ length: 42 }, (_, i) => ({
    ...order, turn: i, step: i ? 1 : 0, charged_micro: '100000', kind: 'ocr', model: 'document',
    input_tokens: 0, cache_read_tokens: 0, output_tokens: 0, units: 5,
  }))
  const turns = calls.slice(1).map(call => ({ turn: call.turn, charged_micro: call.charged_micro, settled_count: 1 }))
  vi.stubGlobal('fetch', vi.fn(async (url: URL) => {
    const offset = (Number(url.searchParams.get('page')) - 1) * 20
    return ok({
      ...snapshot, ...group, total_count: 42, unassigned_turn_micro: '100000', unassigned_turn_count: 1,
      models: [{ model: 'document', kind: 'ocr', ...group }], sessions: [{ ...session, ...group }],
      turn_count: 41, turns: turns.slice(40), orders: calls.slice(offset, offset + 20),
    })
  }))
  await mount()
  for (const page of [1, 2, 3, 4]) {
    const data = await getUsageSummary({ sessionId: session.session_id, page, turnPage: 3 })
    expect(data.chargedMicro).toBe('4200000')
    expect(data.models[0]?.settledCount).toBe(42)
    expect(data.orders).toHaveLength([20, 20, 2, 0][page - 1]!)
    expect(data.turns).toEqual([{ turn: 41, chargedMicro: '100000', settledCount: 1 }])
  }
})

it('rejects ambiguous filters or account overrides before requesting credentials', async () => {
  const website = vi.fn()
  vi.stubGlobal('fetch', website)
  const { request, getPlatformSession } = await mount()
  for (const query of [
    'period=all&period=today', 'period=day', 'account=other', 'session_id=../id', 'session_id=A&unassigned=1',
    'model=abc%2Fpath', 'turn=1', 'turn=0&session_id=A', 'turn=2147483648&session_id=A',
    'page=0', 'session_page=-1', 'page=1000000', 'turn_page=2', 'unassigned=true', 'limit=1', 'token=leak',
  ]) expect((await request(query)).status, query).toBe(400)
  await expect(getUsageSummary({ turn: 1 })).rejects.toMatchObject({ name: 'DataError' })
  expect(getPlatformSession).not.toHaveBeenCalled()
  expect(website).not.toHaveBeenCalled()
})

it('refuses signed-out reads and discards receipts across sign-out, account, token and origin changes', async () => {
  const website = vi.fn(async () => ok(snapshot))
  vi.stubGlobal('fetch', website)
  const { request, getPlatformSession } = await mount()
  getPlatformSession.mockResolvedValueOnce(null)
  expect((await request()).status).toBe(401)
  expect(website).not.toHaveBeenCalled()
  for (const current of [null, { ...grant, token: 'new' }, { ...grant, userId: 'u2' }, { ...grant, origin: 'https://other.example' }]) {
    getPlatformSession.mockResolvedValueOnce(grant).mockResolvedValueOnce(current)
    const result = await request()
    expect(result.status).toBe(401)
    expect(await result.text()).toBe('')
  }
  expect(website).toHaveBeenCalledTimes(4)
})

it('does not turn upstream errors, HTML, invalid JSON or oversized bodies into zero-usage snapshots', async () => {
  const website = vi.fn()
  vi.stubGlobal('fetch', website)
  const { request } = await mount()
  for (const status of [401, 409, 422, 503]) {
    website.mockResolvedValueOnce(new Response('private', { status }))
    const result = await request()
    expect(result.status).toBe(status)
    expect(result.headers.get('cache-control')).toBe('no-store')
    expect(await result.text()).toBe('')
  }
  for (const response of [
    new Response('private'), new Response(null, { status: 204 }), new Response(null, { status: 302 }),
    new Response('{', { headers: { 'content-type': 'application/json' } }), ok({ ...snapshot, large: 'x'.repeat(1024 ** 2) }),
    Response.json({ code: 1, data: { biz_code: 0, biz_data: snapshot } }),
    Response.json({ code: 0, data: { biz_code: 1, biz_data: snapshot } }), ok({}),
  ]) {
    website.mockResolvedValueOnce(response)
    const result = await request()
    expect(result.status).toBe(502)
    expect(await result.text()).toBe('')
  }
  website.mockRejectedValueOnce(new TypeError('private'))
  await expect(getUsageSummary({})).rejects.toMatchObject({ name: 'NetworkError', message: 'Usage unavailable' })
})

it('rejects missing totals, wrong scopes, invalid arithmetic, and partial or corrupt receipts', async () => {
  const website = vi.fn()
  vi.stubGlobal('fetch', website)
  const { request } = await mount()
  for (const mismatch of [
    { period: 'week' }, { charged_micro: 0 }, { charged_micro: '0.9' }, { charged_micro: '9007199254740992' },
    { charged_micro: '-1' }, { charged_micro: '01' }, { charged_micro: '1'.repeat(31) },
    { as_of: stamp.slice(0, -6) }, { total_count: 3 }, { settled_count: 2 }, { models: [] },
    { models: [snapshot.models[0], snapshot.models[0]] }, { session_count: 2 }, { sessions: [] },
    { orders: [] }, { orders: [{ ...order, model: 'foreign' }] }, { orders: [{ ...order, charged_micro: '1' }] },
    { orders: [{ ...order, charged_micro: '0' }] }, { orders: [{ ...order, input_tokens: -1 }] },
    { orders: [{ ...order, output_tokens: Number.MAX_SAFE_INTEGER + 1 }] }, { orders: [{ ...order, closed_at: null }] },
    { turns: [{ turn: 1, ...subtotal }], turn_count: 1 }, { unassigned_count: 1 }, { unassigned_micro: '1' },
    { unassigned_turn_micro: '1' }, { unassigned_turn_count: 2 }, { unassigned_turn_count: undefined },
  ]) {
    website.mockResolvedValueOnce(ok({ ...snapshot, ...mismatch }))
    expect((await request()).status, JSON.stringify(mismatch)).toBe(502)
  }
  for (const query of ['page=2', 'session_page=2', 'model=other', 'unassigned=1', 'period=all']) {
    website.mockResolvedValueOnce(ok(snapshot))
    expect((await request(query)).status, query).toBe(502)
  }
  for (const query of ['session_id=other', 'session_id=case:1&turn=4']) {
    website.mockResolvedValueOnce(ok({ ...snapshot, turn_count: 1, turns: [{ turn: 2, ...subtotal }] }))
    expect((await request(query)).status, query).toBe(502)
  }
})

it('propagates cancellation before sending and while reading, even with a late response', async () => {
  const controller = new AbortController()
  const website = vi.fn(async (_url: URL, init: RequestInit) => {
    controller.abort()
    expect(init.signal?.aborted).toBe(true)
    return ok(snapshot)
  })
  vi.stubGlobal('fetch', website)
  await mount()
  await expect(getUsageSummary({}, AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' })
  expect(website).not.toHaveBeenCalled()
  await expect(getUsageSummary({}, controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
  expect(website).toHaveBeenCalledOnce()
})

it('uses a base-relative browser fallback, validates the Host reply and drops a stale response', async () => {
  vi.stubGlobal('document', { baseURI: base + 'app/' })
  const controller = new AbortController()
  const fetch = vi.fn(async (_url: URL) => Response.json(snapshot))
    .mockResolvedValueOnce(Response.json({ ...snapshot, orders: [] }))
    .mockImplementationOnce(async () => { controller.abort(); return Response.json(snapshot) })
  vi.stubGlobal('fetch', fetch)
  await expect(getUsageSummary({})).rejects.toMatchObject({ name: 'DataError' })
  await expect(getUsageSummary({}, controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
  expect((await getUsageSummary({})).chargedMicro).toBe(cost.charged_micro)
  expect(fetch.mock.calls[0]![0].href).toBe(base + 'app' + USAGE_PATH)
})

it('cancels an in-flight website read on unload and never releases its data', async () => {
  const started = Promise.withResolvers<AbortSignal>()
  vi.stubGlobal('fetch', vi.fn((_url: URL, init: RequestInit) => new Promise<Response>((resolve) => {
    const signal = init.signal!
    started.resolve(signal)
    signal.addEventListener('abort', () => { resolve(ok(snapshot)) }, { once: true })
  })))
  const { request, plugin } = await mount()
  const pending = request()
  const signal = await started.promise
  expect(signal.aborted).toBe(false)
  await plugin.dispose()
  expect(signal.aborted).toBe(true)
  const result = await pending
  expect(result.status).toBe(504)
  expect(await result.text()).toBe('')
})

it('matches only signed-in gateway receipts and never sends the local session catalog or returns order keys', async () => {
  const digest = (input: string) => createHash('sha256').update(input).digest('hex')
  const requestId = digest(JSON.stringify(['history-7', 'submission', 0]))
  const matchKey = digest('qc-usage-v1/' + requestId)
  const image = { model: 'photo', kind: 'image' }
  const website = vi.fn(async (_url: URL, _init: RequestInit) => ok({
    ...snapshot, sessions: [], session_count: 0, history_version: 1,
    unassigned_micro: cost.charged_micro, unassigned_count: 1, models: [{ ...image, ...subtotal }],
    orders: [{ ...order, ...image, turn: 0, step: 0, session_id: '', match_keys: [matchKey] }],
  }))
  vi.stubGlobal('fetch', website)
  const { request, getPlatformSession } = await mount(true)
  expect((await request('period=month&history=1&session_id=other')).status).toBe(400)
  const data = await getUsageHistory('month', new AbortController().signal)
  expect(data.recovered).toBe(1)
  const first = await data.read({ period: 'month' })
  expect(first.sessions).toEqual([{ sessionId: 'history-7', chargedMicro: cost.charged_micro, settledCount: 1 }])
  expect(first.unassignedCount).toBe(0)
  const detail = await data.read({ period: 'month', sessionId: 'history-7', turn: 5 })
  expect(detail.chargedMicro).toBe(cost.charged_micro)
  expect(detail.orders[0]?.turn).toBe(5)
  expect(website).toHaveBeenCalledOnce()
  const [url, options] = website.mock.calls[0]!
  expect(url.search).toBe('?period=month&page=1')
  expect(options.body).toBeUndefined()
  expect(new Headers(options.headers).get('X-QC-Usage-History')).toBe('1')
  const text = await (await request('period=month&history=1')).text()
  expect(text).not.toContain(requestId)
  expect(text).not.toContain(matchKey)
  getPlatformSession.mockResolvedValueOnce(grant).mockResolvedValueOnce(grant).mockResolvedValueOnce(null)
  expect((await request('period=month&history=1')).status).toBe(401)
})
