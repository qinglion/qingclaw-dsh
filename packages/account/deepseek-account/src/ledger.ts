/** Account-scoped gateway settlements, independent of the desktop's usage reports. */
import { z } from 'zod'
import type { AccountLedger, AccountLedgerModel } from './types.ts'
import { PlatformAuthError } from './protocol.ts'

const count = z.int().nonnegative()
const micros = z.string().regex(/^(0|[1-9]\d{0,29})$/)
const timestamp = z.iso.datetime({ offset: true })
const order = z.object({
  id: z.string().min(1).max(256),
  step: count,
  turn: count,
  model: z.string().max(256),
  purpose: z.string().max(128),
  kind: z.string().max(128),
  child_session_id: z.string().max(128),
  charged_micro: micros,
  state: z.enum(['held', 'settled', 'released']),
  closed_at: timestamp.nullable(),
})
const group = order.pick({ model: true, kind: true, charged_micro: true }).extend({ settled_count: count.positive() })
const ledger = z.object({
  session_models: z.array(group).optional(),
  turn_models: z.array(group).optional(),
  session_id: z.string(),
  turn: count.positive(),
  as_of: timestamp,
  session_micro: micros.nullable(),
  turn_micro: micros.nullable(),
  unassigned_turn_micro: micros.optional(),
  pending_count: count,
  turn_pending_count: count,
  settled_count: count,
  turn_settled_count: count,
  total_count: count,
  orders: z.array(order).max(20),
  turn_total_count: count,
  turn_orders: z.array(order).max(20),
})

/**
 * Reject mixed sessions and inconsistent settlement summaries. A partial order page
 * can set a lower bound on a total but can never replace it.
 * @param payload - successful business response from Platform.
 * @param session - requested conversation.
 * @param turn - requested turn.
 * @returns exact account totals and the latest orders without unrelated payload fields.
 */
export function parseLedger(payload: unknown, session: string, turn: number): AccountLedger {
  const parsed = ledger.safeParse(payload)
  if (!parsed.success) throw new PlatformAuthError('protocol')
  const data = parsed.data
  if (data.session_id !== session || data.turn !== turn
    || data.turn_total_count > data.total_count
    || data.turn_orders.some(row => row.turn !== turn)
    || data.turn_pending_count > data.pending_count || data.turn_settled_count > data.settled_count
    || BigInt(data.turn_micro ?? '0') > BigInt(data.session_micro ?? '0')) {
    throw new PlatformAuthError('protocol')
  }
  for (const [rows, total, pending, settled, sum] of [
    [data.orders, data.total_count, data.pending_count, data.settled_count, data.session_micro],
    [data.turn_orders, data.turn_total_count, data.turn_pending_count, data.turn_settled_count, data.turn_micro],
  ] as const) {
    const complete = total === rows.length
    const charged = rows.filter(row => row.state === 'settled')
    const held = rows.filter(row => row.state === 'held').length
    const amount = charged.reduce((total, row) => total + BigInt(row.charged_micro), 0n)
    const expected = BigInt(sum ?? '0')
    if (pending + settled > total || rows.length !== Math.min(20, total)
      || new Set(rows.map(row => row.id)).size !== rows.length
      || rows.some(row => (row.state === 'held') !== (row.closed_at === null)
        || (row.state !== 'settled' && row.charged_micro !== '0'))
      || (sum === null) !== (settled === 0)
      || held > pending || charged.length > settled || amount > expected
      || (complete && (held !== pending || charged.length !== settled))
      || (charged.length === settled && amount !== expected)) throw new PlatformAuthError('protocol')
  }
  // A receipt present in both pages must describe the same call. Never count
  // an unnumbered settlement as part of the selected turn.
  const selected = new Map(data.turn_orders.map(row => [row.id, row]))
  let unassigned = 0n
  let other = 0n
  let otherSettled = 0
  let otherPending = 0
  let otherTotal = 0
  for (const row of data.orders) {
    const match = selected.get(row.id)
    if (row.turn === turn) {
      if (!match || match.state !== row.state || match.charged_micro !== row.charged_micro
        || match.step !== row.step || match.model !== row.model || match.kind !== row.kind
        || match.closed_at !== row.closed_at || match.child_session_id !== row.child_session_id
        || match.purpose !== row.purpose) throw new PlatformAuthError('protocol')
      continue
    }
    if (match) throw new PlatformAuthError('protocol')
    otherTotal++
    if (row.state === 'held') otherPending++
    if (row.state !== 'settled') continue
    otherSettled++
    if (row.turn === 0) unassigned += BigInt(row.charged_micro)
    else other += BigInt(row.charged_micro)
  }
  const allSettledVisible = otherSettled + data.turn_settled_count === data.settled_count
  const sessionAmount = BigInt(data.session_micro ?? '0')
  const turnAmount = BigInt(data.turn_micro ?? '0')
  const unnumbered = BigInt(data.unassigned_turn_micro ?? unassigned)
  if (otherTotal + data.turn_total_count > data.total_count
    || otherSettled + data.turn_settled_count > data.settled_count
    || otherPending + data.turn_pending_count > data.pending_count
    || unnumbered < unassigned || turnAmount + unnumbered + other > sessionAmount
    || (allSettledVisible && (unnumbered !== unassigned || turnAmount + unassigned + other !== sessionAmount))) {
    throw new PlatformAuthError('protocol')
  }
  const turnModels = modelTotals(data.turn_models, data.turn_orders, data.turn_total_count, data.turn_settled_count, turnAmount)
  const sessionModels = modelTotals(data.session_models, data.orders, data.total_count, data.settled_count, sessionAmount)
  if (turnModels && sessionModels) {
    // The turn grouping and the other visible orders are disjoint subsets.
    const grouped = new Map(sessionModels.map(row => [modelKey(row), row]))
    const visible = groupedOrders(data.orders.filter(row => row.turn !== turn))
    for (const row of turnModels) {
      const key = modelKey(row)
      const rest = visible.get(key)
      const full = grouped.get(key)
      if (!full || row.settledCount + (rest?.settledCount ?? 0) > full.settledCount
        || BigInt(row.chargedMicro) + BigInt(rest?.chargedMicro ?? '0') > BigInt(full.chargedMicro)) {
        throw new PlatformAuthError('protocol')
      }
    }
  }
  return {
    asOf: data.as_of,
    ...sessionModels && { sessionModels },
    ...turnModels && { turnModels },
    sessionMicro: data.session_micro,
    turnMicro: data.turn_micro,
    ...data.unassigned_turn_micro === undefined ? {} : { unassignedTurnMicro: data.unassigned_turn_micro },
    pendingCount: data.pending_count,
    turnPendingCount: data.turn_pending_count,
    settledCount: data.settled_count,
    turnSettledCount: data.turn_settled_count,
    totalCount: data.total_count,
    turnTotalCount: data.turn_total_count,
    orders: data.orders.map(project),
    turnOrders: data.turn_orders.map(project),
  }
}

function modelKey(row: { model: string; kind: string }): string {
  return JSON.stringify([row.model, row.kind])
}

function groupedOrders(orders: z.infer<typeof order>[]): Map<string, AccountLedgerModel> {
  const groups = new Map<string, AccountLedgerModel>()
  for (const row of orders) {
    if (row.state !== 'settled' || row.charged_micro === '0') continue
    const key = modelKey(row)
    const prior = groups.get(key)
    groups.set(key, {
      model: row.model, kind: row.kind,
      chargedMicro: String(BigInt(prior?.chargedMicro ?? '0') + BigInt(row.charged_micro)),
      settledCount: (prior?.settledCount ?? 0) + 1,
    })
  }
  return groups
}

// A legacy page can stand in for the aggregate only if it contains every order.
// New responses must reconcile with both the total and each visible category.
function modelTotals(
  rows: z.infer<typeof group>[] | undefined, orders: z.infer<typeof order>[], total: number, settled: number, amount: bigint,
): AccountLedgerModel[] | undefined {
  if (!rows && orders.length !== total) return undefined
  const page = groupedOrders(orders)
  const groups = rows?.map(row => ({
    model: row.model, kind: row.kind, chargedMicro: row.charged_micro, settledCount: row.settled_count,
  })) ?? Array.from(page.values())
  const seen = new Set<string>()
  let sum = 0n
  let calls = 0
  for (const row of groups) {
    const key = modelKey(row)
    const visible = page.get(key)
    const micro = BigInt(row.chargedMicro)
    if (seen.has(key) || micro === 0n || (visible && (row.settledCount < visible.settledCount
      || micro < BigInt(visible.chargedMicro)))) throw new PlatformAuthError('protocol')
    seen.add(key)
    page.delete(key)
    sum += micro
    calls += row.settledCount
  }
  if (page.size || sum !== amount || (rows && calls !== (amount === 0n ? 0 : settled))) throw new PlatformAuthError('protocol')
  return groups.sort((a, b) => {
    if (a.chargedMicro === b.chargedMicro) return modelKey(a).localeCompare(modelKey(b))
    return BigInt(a.chargedMicro) > BigInt(b.chargedMicro) ? -1 : 1
  })
}

function project(row: z.infer<typeof order>): AccountLedger['orders'][number] {
  return {
    id: row.id, model: row.model, turn: row.turn, step: row.step,
    purpose: row.purpose, kind: row.kind, subtask: row.child_session_id !== '',
    chargedMicro: row.charged_micro, state: row.state, closedAt: row.closed_at,
  }
}
