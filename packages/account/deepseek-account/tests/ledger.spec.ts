/** Settlement read through the same grant, trusted origin and timeout as the account balance. */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:http'
import { Context } from '@deepseek-ai/cordis'
import AuthorizationService from '@deepseek-ai/dsh-authorization'
import { LocalCredentialProvider } from '@deepseek-ai/dsh-credentials-local'
import { credentialKey } from '@deepseek-ai/dsh-credentials'
import { afterEach, expect, it, vi } from 'vitest'
import { DeepSeekAccount, type LedgerSessionId } from '../src/index.ts'
import { parseLedger } from '../src/ledger.ts'

const session = 'dsh:35-01' as LedgerSessionId
const client = { version: '1.2.3', locale: 'zh', timezoneOffsetSeconds: 28_800 }
const stamp = '2026-12-19T07:03:05.123456+08:00'
const order = {
  id: 'one', turn: 4, step: 1, charged_micro: '9007199254740993', model: 'qwen4-max',
  purpose: 'chat', kind: 'text', child_session_id: '', state: 'settled', closed_at: stamp,
}
const held = { ...order, id: 'pending', state: 'held', charged_micro: '0', closed_at: null }
const released = { ...order, id: 'freed', turn: 3, charged_micro: '0', state: 'released' }
const other = { ...order, id: 'child', turn: 3, child_session_id: 'secret-child', charged_micro: '5' }
const wire = {
  as_of: stamp, session_id: session, turn: 4,
  session_micro: '9007199254740998', turn_micro: '9007199254740993',
  pending_count: 1, turn_pending_count: 1, settled_count: 2, turn_settled_count: 1,
  total_count: 4, orders: [held, order, released, other], turn_orders: [held, order], turn_total_count: 2,
}
const cleanup: Array<() => Promise<unknown>> = []
afterEach(async () => {
  vi.restoreAllMocks()
  while (cleanup.length) await cleanup.pop()!()
})

async function fixture(origin = 'https://account.example', timeout = 3000) {
  const home = await mkdtemp(join(tmpdir(), 'dsh-ledger-'))
  cleanup.push(() => rm(home, { recursive: true, force: true }))
  const ctx = new Context()
  cleanup.push(() => ctx.fiber.dispose())
  await ctx.plugin(LocalCredentialProvider, { path: join(home, 'credentials.yaml'), watch: false })
  await ctx.plugin(AuthorizationService)
  const key = credentialKey('deepseek-account-platform', 'default')
  const grant = (token: string) => ctx.credentials.modifyRecord(key, () => Promise.resolve({
    kind: 'grant', payload: { version: 1, issuer: origin, token },
  }))
  await grant('fixture-grant')
  await ctx.plugin(DeepSeekAccount, { platformOrigin: origin, allowLoopbackHttp: true, requestTimeoutMs: timeout })
  return { account: ctx.deepseekAccount, credentials: ctx.credentials, grant, signOut: () => ctx.credentials.deleteRecord(key) }
}

it('keeps decimal microcredits and hidden account fields out of unrelated rows over HTTP', async () => {
  const requests: unknown[] = []
  const server = createServer((req, res) => {
    requests.push([req.method, req.url, req.headers['x-dsh-auth-token'], req.headers['x-client-locale']])
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ code: 0, data: { biz_code: 0, biz_data: { ...wire, user: 'secret' } } }))
  })
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
  cleanup.push(() => new Promise<void>((resolve) => { server.close(() => { resolve() }); server.closeAllConnections() }))
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw new Error('missing port')
  const { account, signOut } = await fixture(`http://127.0.0.1:${addr.port}`)
  const response = await account.getUsageLedger(session, 4, client)
  expect(response).toMatchObject({
    sessionMicro: '9007199254740998', turnMicro: '9007199254740993', turnPendingCount: 1, settledCount: 2,
    orders: [{ state: 'held' }, { chargedMicro: order.charged_micro }, { state: 'released' }, { subtask: true }],
  })
  expect(JSON.stringify(response)).not.toMatch(/secret|grant/)
  await signOut()
  expect(await account.getUsageLedger(session, 4, client)).toBeNull()
  expect(requests).toEqual([['GET', '/auth-api/v0/dsh/model/ledger?session_id=dsh%3A35-01&turn=4', 'fixture-grant', 'zh_CN']])
})

it.each([
  ['negative unassigned amount', { unassigned_turn_micro: '-1' }],
  ['numeric unassigned amount', { unassigned_turn_micro: 0 }],
  ['double-counted unassigned amount', { unassigned_turn_micro: '1' }],
  ['same order linked to two turns', { orders: [held, { ...order, turn: 3 }, released, other] }],
  ['different model for the same receipt', { turn_orders: [held, { ...order, model: 'other' }] }],
  ['no session', { session_id: 'another' }],
  ['other turn', { turn: 5 }],
  ['bad date', { as_of: 'today' }],
  ['numeric micros', { session_micro: 0 }],
  ['fractional micros', { turn_micro: '0.1' }],
  ['negative micros', { session_micro: '-1' }],
  ['mismatched sum', { session_micro: '9007199254740999' }],
  ['missing turn sum', { turn_micro: null }],
  ['duplicate receipt', { orders: [held, order, other, other] }],
  ['different order', { turn_orders: [held, { ...order, id: 'other' }] }],
  ['wrong turn', { turn_orders: [held, { ...order, turn: 5 }] }],
  ['missing order', { turn_orders: [order] }],
  ['count mismatch', { settled_count: 1 }],
  ['invalid releases', { orders: [held, order, { ...released, charged_micro: '1' }, other] }],
  ['unexpected state', { orders: [held, order, { ...released, state: 'unknown' }, other] }],
  ['closed hold', { turn_orders: [{ ...held, closed_at: stamp }, order] }],
  ['excess pending', { turn_pending_count: 8 }],
  ['turn amount exceeds total', { turn_micro: '9007199254740999' }],
] as const)('rejects an inconsistent %s', (_, overrides) => {
  expect(() => parseLedger({ ...wire, ...overrides }, session, 4)).toThrow('protocol')
})

it('distinguishes no linked receipt from an explicitly settled zero', () => {
  const empty = { ...wire, total_count: 0, orders: [], turn_total_count: 0, turn_orders: [],
    settled_count: 0, pending_count: 0, turn_settled_count: 0, turn_pending_count: 0, session_micro: null, turn_micro: null }
  expect(parseLedger(empty, session, 4)).toMatchObject({ sessionMicro: null, turnMicro: null })
  const free = { ...order, charged_micro: '0' }
  const zero = { ...empty, total_count: 1, orders: [free], turn_total_count: 1, turn_orders: [free],
    settled_count: 1, turn_settled_count: 1, session_micro: '0', turn_micro: '0' }
  expect(parseLedger(zero, session, 4)).toMatchObject({ sessionMicro: '0', turnMicro: '0' })
})

it('separates unnumbered charges from per-turn settlements and accepts legacy summaries', () => {
  const unnumbered = { ...wire, orders: [held, order, released, { ...other, turn: 0 }] }
  expect(parseLedger(unnumbered, session, 4)).not.toHaveProperty('unassignedTurnMicro')
  const result = parseLedger({ ...unnumbered, unassigned_turn_micro: '5' }, session, 4)
  expect(result).toMatchObject({ unassignedTurnMicro: '5', sessionMicro: wire.session_micro, turnMicro: wire.turn_micro })
  for (const amount of ['4', '6']) {
    expect(() => parseLedger({ ...unnumbered, unassigned_turn_micro: amount }, session, 4)).toThrow('protocol')
  }
})

it('accounts for unnumbered settlements outside the recent page without counting the same funds twice', () => {
  const orders = Array.from({ length: 20 }, (_, j) => ({ ...other, id: String(j) }))
  const paged = { ...wire, orders, total_count: 23, settled_count: 22, session_micro: '9007199254741098' }
  expect(parseLedger({ ...paged, unassigned_turn_micro: '5' }, session, 4)).toMatchObject({ unassignedTurnMicro: '5' })
  expect(() => parseLedger({ ...paged, unassigned_turn_micro: '6' }, session, 4)).toThrow('protocol')
})

it('does not replace totals with a truncated page of orders', () => {
  const orders = Array.from({ length: 20 }, (_, j) => ({ ...other, id: String(j) }))
  const paged = { ...wire, orders, total_count: 22, settled_count: 21, session_micro: '9007199254741093' }
  const data = parseLedger(paged, session, 4)
  expect(data.sessionMicro).toBe(paged.session_micro)
  expect(data.turnOrders).toHaveLength(2)
})

it.each([['x&account=5', 1], ['x'.repeat(129), 1], ['x', 1.5], ['x', 0], ['x', 2147483648]] as const)(
  'rejects invalid input %s %i before sending credentials', async (id, turn) => {
    const { account } = await fixture()
    const request = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unexpected'))
    expect(await account.getUsageLedger(id as LedgerSessionId, turn, client)).toBeNull()
    expect(request).not.toHaveBeenCalled()
  })

it.each([409, 422, 500, 503])('keeps the grant after HTTP %i without synthesizing a zero balance', async (code) => {
  const { account } = await fixture()
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: code }))
  expect(await account.getUsageLedger(session, 4, client)).toBeNull()
  expect((await account.getState()).status).toBe('credential-stored')
})

it('expires only a grant rejected by the authenticated endpoint', async () => {
  const { account } = await fixture()
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 401 }))
  expect(await account.getUsageLedger(session, 4, client)).toBeNull()
  expect((await account.getState()).status).toBe('signed-out')
})

it.each([200, 401])('ignores a previous grant’s late %i response after switching accounts', async (status) => {
  const { account, grant } = await fixture()
  const deferred = Promise.withResolvers<Response>()
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(() => deferred.promise)
  const read = account.getUsageLedger(session, 4, client)
  await vi.waitFor(() => { expect(fetch).toHaveBeenCalledOnce() })
  await grant('replacement')
  deferred.resolve(Response.json({ code: 0, data: { biz_code: 0, biz_data: wire } }, { status }))
  expect(await read).toBeNull()
  expect((await account.getPlatformSession())?.token).toBe('replacement')
})

it('discards a late ledger while sign-out is still deleting the local grant', async () => {
  const { account, credentials } = await fixture()
  const response = Promise.withResolvers<Response>()
  const fetch = vi.spyOn(globalThis, 'fetch')
    .mockResolvedValue(Response.json({ code: 0, data: { biz_code: 0, biz_data: null } }))
    .mockImplementationOnce(() => response.promise)
  const read = account.getUsageLedger(session, 4, client)
  await vi.waitFor(() => { expect(fetch).toHaveBeenCalledOnce() })
  const resume = Promise.withResolvers<undefined>()
  const remove = credentials.deleteRecord.bind(credentials)
  const pending = vi.spyOn(credentials, 'deleteRecord').mockImplementationOnce(async (key) => {
    await resume.promise
    await remove(key)
  })
  const signOut = account.signOut(client)
  try {
    await vi.waitFor(() => { expect(pending).toHaveBeenCalledOnce() })
    response.resolve(Response.json({ code: 0, data: { biz_code: 0, biz_data: wire } }))
    expect(await read).toBeNull()
  } finally {
    resume.resolve(undefined)
    await signOut
  }
})

const paidTools = [
  { model: 'tool:search', kind: 'search', charged_micro: '80000000', settled_count: 16 },
  { model: 'tool:ocr', kind: 'parse', charged_micro: '120000000', settled_count: 10 },
  { model: 'deepseek-flash', kind: 'text', charged_micro: '2414400000', settled_count: 96 },
]
const recent = Array.from({ length: 20 }, (_, i) => ({
  ...order, id: String(i), model: 'deepseek-flash', step: 96 - i, charged_micro: '25150000',
}))
const review = {
  ...wire, settled_count: 122, turn_settled_count: 122, total_count: 122, turn_total_count: 122,
  orders: recent, turn_orders: recent, pending_count: 0, turn_pending_count: 0,
  session_micro: '2614400000', turn_micro: '2614400000', session_models: paidTools, turn_models: paidTools,
}

it('retains older OCR and search usage for a 122-call review when both visible pages show only text', () => {
  const data = parseLedger(review, session, 4)
  expect(data.sessionModels).toEqual([
    { model: 'deepseek-flash', kind: 'text', chargedMicro: '2414400000', settledCount: 96 },
    { model: 'tool:ocr', kind: 'parse', chargedMicro: '120000000', settledCount: 10 },
    { model: 'tool:search', kind: 'search', chargedMicro: '80000000', settledCount: 16 },
  ])
  expect(data.turnModels).toEqual(data.sessionModels)
  expect(data.sessionMicro).toBe('2614400000')
  expect(data.turnMicro).toBe('2614400000')
})

it('uses complete legacy pages only, excluding releases and holds and preserving exact totals', () => {
  const data = parseLedger(wire, session, 4)
  expect(data.sessionModels).toEqual([{ model: 'qwen4-max', kind: 'text', chargedMicro: wire.session_micro, settledCount: 2 }])
  expect(data.turnModels).toEqual([{ model: 'qwen4-max', kind: 'text', chargedMicro: wire.turn_micro, settledCount: 1 }])
  const incomplete = parseLedger({ ...review, session_models: undefined, turn_models: undefined }, session, 4)
  expect(incomplete.sessionModels).toBeUndefined()
  expect(incomplete.turnModels).toBeUndefined()
  expect(incomplete.turnMicro).toBe('2614400000')
})

it.each([
  ['sum', [{ ...paidTools[0], charged_micro: '79999999' }, ...paidTools.slice(1)]],
  ['calls', [{ ...paidTools[0], settled_count: 15 }, ...paidTools.slice(1)]],
  ['negative', [{ ...paidTools[0], charged_micro: '-5' }, ...paidTools.slice(1)]],
  ['inexact amount', [{ ...paidTools[0], charged_micro: 80000000 }, ...paidTools.slice(1)]],
  ['empty', []],
  ['inconsistent name', [...paidTools.slice(0, 2), { ...paidTools[2], model: 'qwen4-max' }]],
  ['duplicate', [...paidTools.slice(0, 2), ...Array.from({ length: 2 }, () => ({
    ...paidTools[2], charged_micro: '1207200000', settled_count: 48,
  }))]],
  ['larger tool spend in one turn', [{ ...paidTools[0], charged_micro: '80000001' },
    { ...paidTools[1], charged_micro: '119999999' }, paidTools[2]]],
])('rejects a mismatched model or tool grouping for %s', (_, rows) => {
  expect(() => parseLedger({ ...review, session_models: rows }, session, 4)).toThrow('protocol')
  expect(() => parseLedger({ ...review, turn_models: rows }, session, 4)).toThrow('protocol')
})
