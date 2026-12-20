import { z } from 'zod'

/** Owner-only Host route, resolved against the current client's base URL. */
export const USAGE_PATH = '/api/qingclaw-account/usage'
/** Each list has its own page number and shares the website's fixed page size. */
export const USAGE_PAGE_SIZE = 20

const period = z.enum(['today', 'yesterday', 'week', 'month', 'previous', 'all'])
const sessionId = z.string().regex(/^[A-Za-z0-9_.:-]{1,128}$/u)
const page = z.string().regex(/^[1-9]\d{0,5}$/u).transform(Number).default(1)
const turn = z.int().positive().max(2_147_483_647)
const filters = z.strictObject({
  period: period.default('month'),
  session_id: sessionId.optional(),
  turn: z.string().regex(/^[1-9]\d{0,9}$/u).transform(Number).pipe(turn).optional(),
  model: z.string().regex(/^[A-Za-z0-9._:@-]{1,128}$/u).optional(),
  unassigned: z.literal('1').optional(),
  page,
  session_page: page,
  turn_page: page,
}).refine(q => q.session_id ? !q.unassigned : !q.turn && q.turn_page === 1)

type Filters = z.infer<typeof filters>

/**
 * Admit only the website's unambiguous, account-independent search parameters.
 * @param params - URL parameters received by the Host or constructed by the client.
 * @returns Valid filters with explicit defaults, or undefined for an invalid request.
 */
export function parseUsageFilters(params: URLSearchParams): Filters | undefined {
  const fields = Object.fromEntries(params)
  if (params.size !== Object.keys(fields).length) return undefined
  return filters.safeParse(fields).data
}

const count = z.int().nonnegative()
const micros = z.string().regex(/^(0|[1-9]\d{0,29})$/u)
const debit = z.string().regex(/^[1-9]\d{0,29}$/u)
const timestamp = z.iso.datetime({ offset: true })
const subtotal = { charged_micro: debit, settled_count: z.int().positive() }
const modelKey = { model: z.string().max(256), kind: z.string().max(128) }
const task = {
  task_source: z.enum(['memory', 'title', 'compact', 'subagent', 'media', 'tool']),
  task_name: z.enum(['', 'image', 'audio', 'video', 'ocr', 'asr', 'search', 'fetch']),
}
const receipt = z.object({
  period,
  as_of: timestamp,
  charged_micro: micros,
  settled_count: count,
  unassigned_micro: micros,
  unassigned_count: count,
  unassigned_turn_micro: micros,
  unassigned_turn_count: count,
  session_count: count,
  turn_count: count,
  total_count: count,
  tasks: z.array(z.object({ ...task, ...subtotal })).max(11).optional(),
  models: z.array(z.object({ ...modelKey, ...subtotal })),
  sessions: z.array(z.object({ session_id: sessionId, ...subtotal })).max(100),
  turns: z.array(z.object({ turn, ...subtotal })).max(100),
  orders: z.array(z.object({
    ...modelKey,
    task_source: task.task_source.optional(),
    task_name: task.task_name.optional(),
    session_id: z.union([sessionId, z.literal('')]),
    turn: count,
    step: count,
    closed_at: timestamp,
    input_tokens: count,
    cache_read_tokens: count,
    output_tokens: count,
    units: count,
    charged_micro: debit,
  })).max(100),
})

/** Sanitized website fields. No account, request or internal order identifiers reach the view. */
export type UsageReceipt = z.infer<typeof receipt>

function pageSize(total: number, current: number, size: number): number {
  return Math.max(0, Math.min(total - (current - 1) * size, size))
}

// A partial page can verify only a lower bound. Totals always come from the
// same receipt as the page, including work without a conversation or turn.
function reconciles(
  rows: readonly { charged_micro: string; settled_count?: number }[],
  amount: bigint, calls: number, complete: boolean,
): boolean {
  for (const row of rows) {
    amount -= BigInt(row.charged_micro)
    calls -= row.settled_count ?? 1
  }
  return complete ? calls === 0 && amount === 0n : calls > 0 && amount >= BigInt(calls)
}

/**
 * Validate the website receipt and discard extra fields at each transport boundary.
 * @param payload - business data after the Host has verified the response envelope.
 * @param q - filters associated with this request.
 * @param size - The history transport requests one hundred charges per page.
 * @returns Exact, independently paginated account data, or undefined on disagreement.
 */
export function parseUsageReceipt(payload: unknown, q: Filters, size: 20 | 100 = USAGE_PAGE_SIZE): UsageReceipt | undefined {
  const data = receipt.safeParse(payload).data
  if (!data || data.period !== q.period || data.total_count !== data.settled_count) return
  const { models, sessions, turns, orders, total_count: total, session_count: sessionCount, turn_count: turnCount } = data
  if (orders.length !== pageSize(total, q.page, size) || sessions.length !== pageSize(sessionCount, q.session_page, size)
    || turns.length !== pageSize(turnCount, q.turn_page, size)) return
  const amount = BigInt(data.charged_micro)
  const assigned = amount - BigInt(data.unassigned_micro)
  const linked = total - data.unassigned_count
  const numbered = linked - data.unassigned_turn_count
  const numberedAmount = assigned - BigInt(data.unassigned_turn_micro)
  if (sessionCount > linked || turnCount > numbered || numberedAmount < BigInt(numbered)
    || (numbered === 0 && numberedAmount !== 0n)
    || (data.unassigned_count === 0) !== (data.unassigned_micro === '0')
    || (data.unassigned_turn_count === 0) !== (data.unassigned_turn_micro === '0')
    || (q.session_id ? data.unassigned_count || sessionCount > 1 : turnCount)
    || (q.turn && (data.unassigned_turn_count || turnCount > 1))
    || (q.unassigned && linked)) return

  if (!reconciles(models, amount, total, true)
    || !reconciles(orders, amount, total, orders.length === total)
    || !reconciles(sessions, assigned, linked, sessions.length === sessionCount)
    || (q.session_id && !reconciles(turns, numberedAmount, numbered, turns.length === turnCount))) return

  const tasks = data.tasks ?? []
  const byTask = new Map(tasks.map(row => [row.task_name || row.task_source, row]))
  const namedCount = tasks.reduce((n, row) => n + row.settled_count, 0)
  if (byTask.size !== tasks.length || tasks.some(row => !validTask(row))
    || !reconciles(tasks, BigInt(data.unassigned_micro), data.unassigned_count, namedCount === data.unassigned_count)) return
  for (const task of tasks) {
    const matching = orders.filter(row => row.task_source === task.task_source && row.task_name === task.task_name)
    const sum = matching.reduce((n, row) => n + BigInt(row.charged_micro), 0n)
    if (matching.length > task.settled_count || sum > BigInt(task.charged_micro)
      || (orders.length === total && (matching.length !== task.settled_count || sum !== BigInt(task.charged_micro)))) return
  }
  if (orders.some((row) => {
    if (row.task_source === undefined && row.task_name === undefined) return false
    if (!row.task_source || row.task_name === undefined || row.session_id) return true
    const task = byTask.get(row.task_name || row.task_source)
    return !task || task.task_source !== row.task_source || task.task_name !== row.task_name
  })) return
  const modelIds = new Set(models.map(row => JSON.stringify([row.model, row.kind])))
  if (modelIds.size !== models.length || models.some(row => q.model && row.model !== q.model)
    || new Set(sessions.map(row => row.session_id)).size !== sessions.length
    || new Set(turns.map(row => row.turn)).size !== turns.length
    || sessions.some(row => q.session_id && row.session_id !== q.session_id)
    || turns.some(row => q.turn && row.turn !== q.turn)
    || orders.some(row => !modelIds.has(JSON.stringify([row.model, row.kind]))
      || (q.session_id && row.session_id !== q.session_id) || (q.turn && row.turn !== q.turn)
      || (q.unassigned && row.session_id !== ''))) return
  return data
}

function validTask(row: NonNullable<UsageReceipt['tasks']>[number]): boolean {
  switch (row.task_source) {
    case 'media': return ['image', 'audio', 'video'].includes(row.task_name)
    case 'tool': return ['ocr', 'asr', 'search', 'fetch'].includes(row.task_name)
    default: return row.task_name === ''
  }
}

/** Session recovery stays within the current signed-in view. */
export const historySnapshot = z.object({
  period, as_of: timestamp, charged_micro: micros, settled_count: count, recovered: count,
  orders: z.array(receipt.shape.orders.element).max(10_000),
})
