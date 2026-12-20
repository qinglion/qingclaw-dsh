import { createHash } from 'node:crypto'
import { afterEach, expect, it, vi } from 'vitest'
import { getUsageHistory } from '../src/usage.ts'
import { groupUsage } from '../src/usage-groups.ts'
import type { UsageReceipt } from '../src/usage-protocol.ts'
import { recoverUsage } from '../src/usage-recovery.ts'

type Order = UsageReceipt['orders'][number]
type Origin = { sessionId: string; turn?: number }
type WebsitePage = Omit<UsageReceipt, 'orders'> & {
  history_version: number
  orders: (Order & { match_keys: string[] })[]
}

const stamp = '2026-12-20T12:30:00+08:00'
const image = { model: 'image', kind: 'image' }
const request = 'bc'.repeat(32)
const media = 'mc_0123456789abcDEFghI_j-kL'
const huge = 9_007_199_254_740_993n

function key(id: string) {
  return createHash('sha256').update('qc-usage-v1/' + id).digest('hex')
}

function order(index: number, amount = 1n): Order {
  return {
    ...image, session_id: '', turn: 0, step: index, closed_at: stamp, charged_micro: String(amount),
    input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, units: 1,
  }
}

// Construct the provider's totals independently from groupUsage. One micro per call.
function page(total: number, pageNumber = 1, period: UsageReceipt['period'] = 'month'): WebsitePage {
  const offset = (pageNumber - 1) * 100
  const subtotal = { charged_micro: String(total), settled_count: total }
  return {
    history_version: 1, period, as_of: stamp, ...subtotal, total_count: total,
    unassigned_micro: String(total), unassigned_count: total, unassigned_turn_micro: '0', unassigned_turn_count: 0,
    session_count: 0, turn_count: 0, sessions: [], turns: [], models: total ? [{ ...image, ...subtotal }] : [],
    orders: Array.from({ length: Math.min(100, total - offset) }, (_, i) => ({
      ...order(offset + i), match_keys: [key(`id-${offset + i}`)],
    })),
  }
}

function sessionsPage(total: number, pageNumber = 1): WebsitePage {
  const data = page(total, pageNumber)
  const orders = data.orders.map(row => ({ ...row, session_id: `s${row.step}`, turn: 1 }))
  return {
    ...data, orders, unassigned_micro: '0', unassigned_count: 0, session_count: total,
    sessions: orders.map(row => ({ session_id: row.session_id, charged_micro: '1', settled_count: 1 })),
  }
}

function run(read: (pageNumber: number) => Promise<unknown>, history = new Map<string, Origin>()) {
  const scan = vi.fn(async () => history)
  const result = recoverUsage('month', read, scan, new AbortController().signal)
  return { result, scan }
}

afterEach(() => vi.unstubAllGlobals())

it.each([0, 100, 101, 10_000])('reads exactly the complete %i-order snapshot before matching the final debit', async (n) => {
  const read = vi.fn(async (pageNumber: number) => page(n, pageNumber))
  const { result, scan } = run(read, new Map([[`id-${n - 1}`, { sessionId: 'last', turn: 8 }]]))
  const receipt = await result
  if (typeof receipt === 'number') throw new Error(`status ${receipt}`)
  expect(read.mock.calls.flat()).toEqual(Array.from({ length: Math.max(1, Math.ceil(n / 100)) }, (_, i) => i + 1))
  expect(receipt.orders).toHaveLength(n)
  expect(receipt.charged_micro).toBe(String(n))
  expect(receipt.recovered).toBe(n ? 1 : 0)
  if (n) {
    expect(receipt.orders.at(-1)).toMatchObject({ session_id: 'last', turn: 8, step: n - 1 })
    expect(scan).toHaveBeenCalledOnce()
  }
})

it('checks the second page of session IDs even if the website orders its equal-cost sessions differently', async () => {
  const read = async (n: number) => {
    const data = sessionsPage(101, n)
    return { ...data, sessions: data.sessions.reverse() }
  }
  const data = await run(read).result
  if (typeof data === 'number') throw new Error(`status ${data}`)
  expect(data.recovered).toBe(0)
  expect(groupUsage(data, { sessionPage: 6, page: 6 })).toMatchObject({
    total_count: 101, charged_micro: '101', session_count: 101,
    sessions: [{ session_id: 's100', charged_micro: '1' }], orders: [{ step: 100 }],
  })
})

it('matches a raw request and its mc_ receipt once, keeps paid task and session attribution, and conserves every micro', async () => {
  const data = page(7)
  const parsed = { model: 'document', kind: 'parse' }
  const text = { model: 'deepseek', kind: 'text' }
  const generation = { task_source: 'media', task_name: 'image' } as const
  const memory = { task_source: 'memory', task_name: '' } as const
  const payload: WebsitePage = {
    ...data, charged_micro: String(huge + 90n), unassigned_count: 6, unassigned_micro: '90', session_count: 1,
    sessions: [{ session_id: 'A', settled_count: 1, charged_micro: String(huge) }],
    models: [
      { ...image, settled_count: 5, charged_micro: String(huge + 60n) },
      { ...parsed, settled_count: 1, charged_micro: '11' }, { ...text, settled_count: 1, charged_micro: '19' },
    ],
    tasks: [
      { ...generation, settled_count: 1, charged_micro: '17' }, { ...memory, settled_count: 1, charged_micro: '19' },
    ],
    orders: [
      { ...order(0, huge), session_id: 'A', turn: 3, match_keys: [key('linked')] },
      { ...order(1, 7n), match_keys: [key(request), key(media)] },
      { ...order(2, 11n), ...parsed, match_keys: [key('ocr')] },
      { ...order(3, 13n), match_keys: [key('not-found'), key('child')] },
      { ...order(4, 17n), ...generation, match_keys: [key('task')] },
      { ...order(5, 19n), ...text, ...memory, match_keys: [key('memory')] },
      { ...order(6, 23n), match_keys: [key('unknown')] },
    ],
  }
  const history = new Map<string, Origin>([
    ['linked', { sessionId: 'wrong', turn: 9 }], [request, { sessionId: 'A', turn: 3 }],
    [media, { sessionId: 'A', turn: 3 }], ['ocr', { sessionId: 'A', turn: 4 }], ['child', { sessionId: 'A' }],
    ['task', { sessionId: 'wrong' }], ['memory', { sessionId: 'wrong' }],
  ])
  const recovered = await run(async () => payload, history).result
  if (typeof recovered === 'number') throw new Error(`status ${recovered}`)
  expect(recovered.recovered).toBe(3)
  expect(recovered.orders.map(row => [row.session_id, row.turn])).toEqual([
    ['A', 3], ['A', 3], ['A', 4], ['A', 0], ['', 0], ['', 0], ['', 0],
  ])
  expect(payload.orders[1]?.session_id).toBe('')
  expect(JSON.stringify(recovered)).not.toContain('match_keys')
  expect(JSON.stringify(recovered)).not.toContain(media)
  const all = groupUsage(recovered, {})
  expect(all).toMatchObject({
    charged_micro: String(huge + 90n), settled_count: 7, session_count: 1,
    sessions: [{ session_id: 'A', charged_micro: String(huge + 31n), settled_count: 4 }],
    unassigned_count: 3, unassigned_micro: '59', unassigned_turn_count: 1, unassigned_turn_micro: '13',
    turn_count: 0, turns: [],
  })
  expect(all.tasks).toEqual(payload.tasks?.toReversed())
  expect(all.models).toEqual([payload.models[0], payload.models[2], payload.models[1]])
  expect(groupUsage(recovered, { sessionId: 'A' }).turns).toEqual([
    { turn: 4, settled_count: 1, charged_micro: '11' },
    { turn: 3, settled_count: 2, charged_micro: String(huge + 7n) },
  ])
  expect(groupUsage(recovered, { sessionId: 'A', turn: 3, model: 'image' })).toMatchObject({
    total_count: 2, charged_micro: String(huge + 7n), unassigned_turn_count: 0, turn_count: 1,
    models: [{ ...image, settled_count: 2, charged_micro: String(huge + 7n) }],
  })
  expect(groupUsage(recovered, { unassigned: true, model: 'image' })).toMatchObject({
    total_count: 2, charged_micro: '40', session_count: 0, tasks: [{ ...generation, charged_micro: '17' }],
  })
  expect(groupUsage(recovered, { sessionId: 'wrong' })).toMatchObject({ settled_count: 0, charged_micro: '0' })
})

it.each([{ sessionId: 'B', turn: 3 }, { sessionId: 'A', turn: 4 }, { sessionId: 'A' }])(
  'leaves contradictory request and media candidates unlinked: %o', async (alternate) => {
    const data = page(1)
    data.orders[0]!.match_keys = [key(media), key(request)]
    const history = new Map<string, Origin>([[request, { sessionId: 'A', turn: 3 }], [media, alternate]])
    await expect(run(async () => data, history).result).resolves.toMatchObject({
      recovered: 0, charged_micro: '1', orders: [{ session_id: '', turn: 0 }],
    })
  },
)

it('pages calls, descending turns and ranked sessions independently from full-range subtotals', () => {
  const orders = Array.from({ length: 42 }, (_, i) => ({
    ...order(i, BigInt(i + 1)), session_id: i < 21 ? 'A' : `B${i}`, turn: i + 1,
  }))
  const data = { period: 'previous', as_of: stamp, orders } as const
  const all = groupUsage(data, { page: 3, sessionPage: 2 })
  expect(all).toMatchObject({ period: 'previous', as_of: stamp, total_count: 42, session_count: 22, charged_micro: '903' })
  expect(all.sessions.map(row => row.session_id)).toEqual(['B22', 'B21'])
  expect(all.orders.map(row => row.step)).toEqual([40, 41])
  const result = groupUsage(data, { sessionId: 'A', page: 2, turnPage: 2 })
  expect(result).toMatchObject({
    settled_count: 21, charged_micro: '231', turn_count: 21, turns: [{ turn: 1, charged_micro: '1' }],
    orders: [{ step: 20, turn: 21 }], models: [{ ...image, charged_micro: '231', settled_count: 21 }],
  })
  expect(groupUsage(data, { sessionId: 'A', page: 3, turnPage: 3 })).toMatchObject({
    charged_micro: '231', turn_count: 21, orders: [], turns: [],
  })
})

it('keeps the matched view in its original period and never refetches on local filters', async () => {
  const signal = new AbortController().signal
  const recovered = await recoverUsage('week', async () => page(2, 1, 'week'),
    async () => new Map([['id-0', { sessionId: 'A', turn: 1 }]]), signal)
  const fetch = vi.fn(async (_url: URL) => Response.json(recovered))
  vi.stubGlobal('document', { baseURI: 'https://shell.example/' })
  vi.stubGlobal('__DSH_TRANSPORT__', { fetch })
  const view = await getUsageHistory('week', signal)
  expect(fetch.mock.calls[0]![0].search).toBe('?period=week&history=1')
  expect(await view.read({ period: 'week', sessionId: 'A' })).toMatchObject({
    period: 'week', chargedMicro: '1', sessionCount: 1, turnCount: 1, unassignedCount: 0,
  })
  expect(await view.read({ period: 'week', unassigned: true })).toMatchObject({
    chargedMicro: '1', sessionCount: 0, unassignedCount: 1,
  })
  await expect(view.read({ period: 'month' })).rejects.toMatchObject({ name: 'DataError' })
  await expect(view.read({ period: 'week', turn: 1 })).rejects.toMatchObject({ name: 'DataError' })
  await expect(view.read({ period: 'week' }, AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' })
  expect(fetch).toHaveBeenCalledOnce()
})

it('reports unsupported history as 409 and refuses over 10,000 orders as 413 before any local scan', async () => {
  for (const [payload, status] of [
    [{ ...page(1), history_version: undefined }, 409], [{ ...page(1), history_version: 2 }, 409],
    [page(10_001), 413],
  ] as const) {
    const read = vi.fn(async () => payload)
    const { result, scan } = run(read)
    await expect(result).resolves.toBe(status)
    expect(read).toHaveBeenCalledOnce()
    expect(scan).not.toHaveBeenCalled()
  }
})

it('rejects malformed v1 candidate lists and contradictory billing data before accessing local metadata', async () => {
  const single = page(1)
  const one = single.orders[0]!
  const badKeys = [[], ['raw-request'], ['F'.repeat(64)], [key('x'), key('x')], [key('x'), key('y'), key('z')]]
  for (const change of [
    ...badKeys.map(match_keys => ({ orders: [{ ...one, match_keys }] })),
    { period: 'today' }, { settled_count: 2 }, { total_count: 0 }, { charged_micro: 1 }, { charged_micro: '01' },
    { models: [] }, { orders: [] }, { unassigned_micro: '0' }, { unassigned_count: -1 },
    ...[{ session_id: 'bad id' }, { charged_micro: '0' }, { input_tokens: -1 }, { closed_at: 'not-a-date' },
      { task_source: 'memory', task_name: 'private title' }, { task_source: 'memory', task_name: '' },
    ].map(patch => ({ orders: [{ ...one, ...patch }] })),
  ]) {
    const { result, scan } = run(async () => ({ ...single, ...change }))
    await expect(result, JSON.stringify(change)).resolves.toBe(502)
    expect(scan).not.toHaveBeenCalled()
  }
})

it('detects swapped session IDs, counts or costs even when the aggregate charge still reconciles', async () => {
  const data = sessionsPage(3)
  data.orders[0]!.charged_micro = '3'
  data.orders[2]!.session_id = 's1'
  data.charged_micro = '5'
  data.models[0]!.charged_micro = '5'
  data.session_count = 2
  const first = { session_id: 's0', charged_micro: '3', settled_count: 1 }
  const second = { session_id: 's1', charged_micro: '2', settled_count: 2 }
  for (const sessions of [
    [{ ...first, session_id: 'missing' }, second],
    [{ ...first, charged_micro: '2' }, { ...second, charged_micro: '3' }],
    [{ ...first, settled_count: 2 }, { ...second, settled_count: 1 }],
  ]) {
    const { result, scan } = run(async () => ({ ...data, sessions }))
    await expect(result).resolves.toBe(502)
    expect(scan).not.toHaveBeenCalled()
  }
})

it('refuses reused keys across pages, repeated pages, changing totals and independently valid but inconsistent pages', async () => {
  const first = page(101)
  const second = page(101, 2)
  const last = second.orders[0]!
  const repeated = sessionsPage(101, 2)
  repeated.sessions[0]!.session_id = 's0'
  const oldTotal = page(200)
  const changedSecond = {
    ...second, charged_micro: '102', unassigned_micro: '102',
    models: [{ ...image, charged_micro: '102', settled_count: 101 }],
    orders: [{ ...last, charged_micro: '2' }],
  }
  for (const [before, after] of [
    [oldTotal, oldTotal], [sessionsPage(101), repeated], [first, changedSecond],
    [first, { ...second, orders: [{ ...last, match_keys: [key('id-100'), key('id-0')] }] }],
    [first, { ...second, orders: [{ ...last, charged_micro: '2' }] }],
    [first, { ...second, orders: [] }],
    [first, { ...second, models: [{ ...image, model: 'changed', settled_count: 101, charged_micro: '101' }],
      orders: [{ ...last, model: 'changed' }] }],
  ]) {
    const { result, scan } = run(async n => n === 1 ? before : after)
    await expect(result).resolves.toBe(502)
    expect(scan).not.toHaveBeenCalled()
  }
})

it.each(['before', 'between', 'last', 'scan'])('stops an aborted recovery at %s without returning a partial report', async (at) => {
  const controller = new AbortController()
  if (at === 'before') controller.abort()
  const read = vi.fn(async (n: number) => {
    if (at === 'between' || at === 'last') controller.abort()
    return page(at === 'between' ? 101 : 1, n)
  })
  const scan = vi.fn(async () => {
    if (at === 'scan') controller.abort()
    return new Map([['id-0', { sessionId: 'A' }]])
  })
  await expect(recoverUsage('month', read, scan, controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
  expect(read).toHaveBeenCalledTimes(at === 'before' ? 0 : 1)
  expect(scan).toHaveBeenCalledTimes(at === 'scan' ? 1 : 0)
})
