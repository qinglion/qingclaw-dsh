import { createHash } from 'node:crypto'
import { z } from 'zod'
import { groupUsage } from './usage-groups.ts'
import { parseUsageFilters, parseUsageReceipt, type UsageReceipt } from './usage-protocol.ts'

const batch = z.object({
  history_version: z.literal(1),
  orders: z.array(z.object({ match_keys: z.array(z.string().regex(/^[0-9a-f]{64}$/u)).min(1).max(2) })).max(100),
})
type Origin = { sessionId: string; turn?: number }
type Order = UsageReceipt['orders'][number]
type History = ReadonlyMap<string, Origin>
type Recovered = Pick<UsageReceipt, 'period' | 'as_of' | 'orders' | 'settled_count' | 'charged_micro'> & { recovered: number }

function comparable(r: UsageReceipt) {
  return JSON.stringify([
    r.period, r.settled_count, r.charged_micro, r.unassigned_count, r.unassigned_micro,
    r.unassigned_turn_count, r.unassigned_turn_micro, r.session_count,
    r.models.map(m => JSON.stringify([m.kind, m.model, m.charged_micro, m.settled_count])).sort(),
    (r.tasks ?? []).map(m => JSON.stringify([m.task_source, m.task_name, m.charged_micro, m.settled_count])).sort(),
  ])
}

function historyByKey(index: History) {
  const keys = new Map<string, Origin>()
  for (const [id, source] of index) {
    keys.set(createHash('sha256').update('qc-usage-v1/' + id).digest('hex'), source)
  }
  return keys
}

function match(keys: string[], history: ReadonlyMap<string, Origin>) {
  let origin: Origin | undefined
  for (const key of keys) {
    const hit = history.get(key)
    if (!hit) continue
    if (origin && (origin.sessionId !== hit.sessionId || origin.turn !== hit.turn)) return
    origin = hit
  }
  return origin
}

/**
 * Resolve only previously unlinked orders. No raw order IDs or local events cross the Host boundary.
 * @param period - calendar range selected on the account.
 * @param read - authenticated website page reader.
 * @param scan - read-only metadata from the local session store.
 * @param signal - aborts on a grant or view change.
 * @returns All validated charges, or an error status if the snapshot moved or is incomplete.
 */
export async function recoverUsage(period: UsageReceipt['period'], read: (page: number) => Promise<unknown>,
  scan: () => Promise<History>, signal: AbortSignal): Promise<Recovered | 409 | 413 | 502> {
  const orders: Order[] = []
  const links: string[][] = []
  const seen = new Set<string>()
  const billed = new Map<string, { amount: bigint; count: number }>()
  let first: UsageReceipt | undefined
  for (let page = 1; ; page++) {
    signal.throwIfAborted()
    const payload = await read(page)
    signal.throwIfAborted()
    if (!z.object({ history_version: z.literal(1) }).safeParse(payload).success) return 409
    const hints = batch.safeParse(payload).data
    if (!hints) return 502
    const filters = parseUsageFilters(new URLSearchParams({ period, page: String(page), session_page: String(page) }))
    const receipt = filters && parseUsageReceipt(payload, filters, 100)
    if (!receipt || receipt.orders.length !== hints.orders.length) return 502
    if (receipt.total_count > 10_000) return 413
    first ??= receipt
    if (comparable(receipt) !== comparable(first)) return 502
    for (const { match_keys: keys } of hints.orders) {
      for (const key of keys) {
        if (seen.has(key)) return 502
        seen.add(key)
      }
      links.push(keys)
    }
    for (const row of receipt.sessions) {
      if (billed.has(row.session_id)) return 502
      billed.set(row.session_id, { amount: BigInt(row.charged_micro), count: row.settled_count })
    }
    orders.push(...receipt.orders)
    if (orders.length === first.total_count) break
    if (!receipt.orders.length || orders.length > first.total_count) return 502
  }
  const combined = { period, as_of: first.as_of, orders }
  if (comparable(groupUsage(combined, {})) !== comparable(first)) return 502
  for (const order of orders) {
    if (!order.session_id) continue
    const balance = billed.get(order.session_id)
    if (!balance) return 502
    balance.amount -= BigInt(order.charged_micro)
    balance.count--
  }
  if ([...billed.values()].some(item => item.amount !== 0n || item.count !== 0)) return 502
  const index = await scan()
  signal.throwIfAborted()
  const history = historyByKey(index)
  let recovered = 0
  for (const [i, order] of orders.entries()) {
    if (order.session_id || order.task_source) continue
    const origin = match(links[i] ?? [], history)
    if (!origin) continue
    order.session_id = origin.sessionId
    order.turn = origin.turn ?? 0
    recovered++
  }
  return { ...combined, recovered, settled_count: first.settled_count, charged_micro: first.charged_micro }
}
