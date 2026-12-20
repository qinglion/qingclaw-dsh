import { USAGE_PAGE_SIZE, type UsageReceipt } from './usage-protocol.ts'
import type { UsageQuery } from './usage.ts'

type Order = UsageReceipt['orders'][number]
type Total = { charged_micro: string; settled_count: number }

function sum(rows: readonly Order[]): Total {
  return { charged_micro: rows.reduce((n, row) => n + BigInt(row.charged_micro), 0n).toString(), settled_count: rows.length }
}

function groups<T extends object>(rows: readonly Order[], select: (row: Order) => T | undefined): (T & Total)[] {
  const bins = new Map<string, T & Total>()
  for (const row of rows) {
    const key = select(row)
    if (!key) continue
    const id = JSON.stringify(key)
    const entry = bins.get(id) ?? { ...key, charged_micro: '0', settled_count: 0 }
    entry.settled_count++
    entry.charged_micro = (BigInt(entry.charged_micro) + BigInt(row.charged_micro)).toString()
    bins.set(id, entry)
  }
  return [...bins.values()].sort((a, b) => Number(BigInt(b.charged_micro) - BigInt(a.charged_micro)))
}

function page<T>(rows: T[], n = 1) {
  return rows.slice((n - 1) * USAGE_PAGE_SIZE, n * USAGE_PAGE_SIZE)
}

/**
 * Rebuild every filter from a verified complete list, never from one displayed page.
 * @param snapshot - exact, account-scoped paid orders with confirmed local associations.
 * @param query - filters inside the same calendar period.
 * @returns One page with exact subtotals, in the normal website receipt shape.
 */
export function groupUsage(snapshot: Pick<UsageReceipt, 'period' | 'as_of' | 'orders'>, query: UsageQuery): UsageReceipt {
  const orders = snapshot.orders.filter(row => (!query.sessionId || row.session_id === query.sessionId)
    && (!query.turn || row.turn === query.turn)
    && (!query.unassigned || !row.session_id)
    && (!query.model || query.model === row.model))
  const missing = sum(orders.filter(row => !row.session_id))
  const background = sum(orders.filter(row => row.session_id && !row.turn))
  const sessions = groups(orders, row => row.session_id ? { session_id: row.session_id } : undefined)
  const turns = query.sessionId ? groups(orders, row => row.turn ? { turn: row.turn } : undefined)
    .sort((a, b) => b.turn - a.turn) : []
  const tasks = groups(orders, row => row.task_source && row.task_name !== undefined
    ? { task_source: row.task_source, task_name: row.task_name } : undefined)
  return {
    ...sum(orders), period: snapshot.period, as_of: snapshot.as_of,
    total_count: orders.length, orders: page(orders, query.page),
    unassigned_count: missing.settled_count, unassigned_micro: missing.charged_micro,
    unassigned_turn_count: background.settled_count, unassigned_turn_micro: background.charged_micro,
    session_count: sessions.length, sessions: page(sessions, query.sessionPage),
    turn_count: turns.length, turns: page(turns, query.turnPage),
    models: groups(orders, row => ({ model: row.model, kind: row.kind })),
    ...(tasks.length && { tasks }),
  }
}
