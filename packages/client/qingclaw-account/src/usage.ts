import { z } from 'zod'
import { groupUsage } from './usage-groups.ts'
import { historySnapshot, parseUsageFilters, parseUsageReceipt, USAGE_PATH, type UsageReceipt } from './usage-protocol.ts'

export { USAGE_PAGE_SIZE } from './usage-protocol.ts'

/** A single line of local display text, independent of billing and conversation titles. */
export const taskLabel = z.string().trim().min(1).max(96).regex(/^[^\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]+$/u)
const localTasks = z.object({
  local_tasks: z.array(z.tuple([z.string().min(1).max(128), taskLabel])).max(10_000),
})

/** Calendar periods are interpreted by the account's billing service. */
export type UsagePeriod = UsageReceipt['period']

/** Filters never identify an account. Page numbers start at one. */
export interface UsageQuery {
  readonly period?: UsagePeriod
  readonly sessionId?: string
  readonly turn?: number
  readonly model?: string
  readonly unassigned?: boolean
  readonly page?: number
  readonly sessionPage?: number
  readonly turnPage?: number
}

function queryParams(query: UsageQuery): URLSearchParams {
  const params = new URLSearchParams()
  if (query.period !== undefined) params.set('period', query.period)
  if (query.sessionId !== undefined) params.set('session_id', query.sessionId)
  if (query.turn !== undefined) params.set('turn', String(query.turn))
  if (query.model !== undefined) params.set('model', query.model)
  if (query.unassigned) params.set('unassigned', '1')
  if (query.page !== undefined) params.set('page', String(query.page))
  if (query.sessionPage !== undefined) params.set('session_page', String(query.sessionPage))
  if (query.turnPage !== undefined) params.set('turn_page', String(query.turnPage))
  return params
}

function subtotal(row: Pick<UsageReceipt, 'charged_micro' | 'settled_count'>) {
  return { chargedMicro: row.charged_micro, settledCount: row.settled_count }
}

/** A title may be supplied by the local conversation list only. */
export interface UsageSession {
  readonly sessionId: string
  readonly title?: string
  readonly taskLabel?: string
  readonly chargedMicro: string
  readonly settledCount: number
}

/** Stable non-content task labels. The renderer localizes their names. */
export type UsageTask = 'memory' | 'title' | 'compact' | 'subagent' | 'ocr' | 'asr' | 'search' | 'fetch' | 'image' | 'audio' | 'video'

function taskCode(row: UsageReceipt['orders'][number] | NonNullable<UsageReceipt['tasks']>[number]): UsageTask | undefined {
  if (row.task_name) return row.task_name
  if (row.task_source !== 'tool' && row.task_source !== 'media') return row.task_source
}

function orderDetails(row: UsageReceipt['orders'][number]) {
  const task = taskCode(row)
  return {
    ...(task && { task }),
    model: row.model, kind: row.kind, sessionId: row.session_id, turn: row.turn, step: row.step,
    closedAt: row.closed_at, inputTokens: row.input_tokens, cacheReadTokens: row.cache_read_tokens,
    outputTokens: row.output_tokens, units: row.units, chargedMicro: row.charged_micro,
  }
}

/** One paid gateway operation, including tool usage. */
export type UsageOrder = ReturnType<typeof orderDetails> & { readonly taskLabel?: string }

function summary(data: UsageReceipt, tasks: ReadonlyMap<string, string>) {
  function label(id: string) {
    const name = tasks.get(id)
    return name ? { taskLabel: name } : {}
  }
  return {
    period: data.period, asOf: data.as_of, ...subtotal(data),
    unassignedMicro: data.unassigned_micro, unassignedCount: data.unassigned_count,
    unassignedTurnMicro: data.unassigned_turn_micro, unassignedTurnCount: data.unassigned_turn_count,
    sessionCount: data.session_count, turnCount: data.turn_count, totalCount: data.total_count,
    ...(data.tasks && { tasks: data.tasks.map(row => ({ task: taskCode(row), ...subtotal(row) })) }),
    models: data.models.map(row => ({ model: row.model, kind: row.kind, ...subtotal(row) })),
    sessions: data.sessions.map((row): UsageSession => ({
      sessionId: row.session_id, ...subtotal(row), ...label(row.session_id),
    })),
    turns: data.turns.map(row => ({ turn: row.turn, ...subtotal(row) })),
    orders: data.orders.map((row): UsageOrder => ({ ...orderDetails(row), ...label(row.session_id) })),
  }
}

/** One snapshot. All monetary fields are exact decimal strings in millionths of a credit. */
export type UsageSummary = ReturnType<typeof summary>
/** One model and operation across all pages. */
export type UsageModel = UsageSummary['models'][number]
/** One numbered turn in the selected conversation. */
export type UsageTurn = UsageSummary['turns'][number]

type ShellTransport = { __DSH_TRANSPORT__?: { fetch?: (url: URL, init: RequestInit) => Promise<Response> } }

/**
 * Read one complete snapshot through the owner's authenticated Host connection.
 * @param query - scope and independent list pages.
 * @param signal - aborts a read when the account, page or filters change.
 * @returns The account snapshot. Unavailable or malformed responses reject instead of displaying zero.
 */
export async function getUsageSummary(query: UsageQuery, signal?: AbortSignal): Promise<UsageSummary> {
  signal?.throwIfAborted()
  const params = queryParams(query)
  const filters = parseUsageFilters(params)
  if (!filters) throw new DOMException('Invalid usage query', 'DataError')
  const url = new URL(USAGE_PATH.slice(1), document.baseURI)
  url.search = params.toString()
  const carrier = (globalThis as ShellTransport).__DSH_TRANSPORT__?.fetch ?? globalThis.fetch
  const response = await carrier(url, { method: 'GET', cache: 'no-store', signal: signal ?? null })
  if (!response.ok) throw new DOMException('Usage unavailable', 'NetworkError')
  const payload: unknown = await response.json()
  const data = parseUsageReceipt(payload, filters)
  signal?.throwIfAborted()
  if (!data) throw new DOMException('Invalid usage receipt', 'DataError')
  return summary(data, new Map(localTasks.safeParse(payload).data?.local_tasks))
}

/** In-memory history belongs only to the open, signed-in settings screen. */
export interface HistoryView {
  readonly recovered: number
  readonly read: typeof getUsageSummary
}

/**
 * Request explicit matching on this Host. No session list is uploaded to the website.
 * @param period - one complete range from the gateway.
 * @param signal - aborted if the user leaves the range or switches accounts.
 * @returns A read-only report for all dimensions of the matched snapshot.
 */
export async function getUsageHistory(period: UsagePeriod, signal: AbortSignal): Promise<HistoryView> {
  const url = new URL(USAGE_PATH.slice(1), document.baseURI)
  url.search = new URLSearchParams({ period, history: '1' }).toString()
  const carrier = (globalThis as ShellTransport).__DSH_TRANSPORT__?.fetch ?? globalThis.fetch
  const response = await carrier(url, { method: 'GET', cache: 'no-store', signal })
  if (!response.ok) throw new DOMException('History unavailable', response.status === 413 ? 'QuotaExceededError' : 'NetworkError')
  const payload: unknown = await response.json()
  const view = historySnapshot.safeParse(payload).data
  signal.throwIfAborted()
  if (!view || view.period !== period || view.orders.length !== view.settled_count || view.recovered > view.settled_count
    || view.orders.reduce((n, row) => n + BigInt(row.charged_micro), 0n) !== BigInt(view.charged_micro)) {
    throw new DOMException('Incomplete history', 'DataError')
  }
  const labels = new Map(localTasks.safeParse(payload).data?.local_tasks)
  return {
    recovered: view.recovered,
    read: (query, current) => Promise.resolve().then(() => {
      current?.throwIfAborted()
      const filters = parseUsageFilters(queryParams(query))
      const data = filters && parseUsageReceipt(groupUsage(view, query), filters)
      if (!data) throw new DOMException('Invalid history view', 'DataError')
      return summary(data, labels)
    }),
  }
}
