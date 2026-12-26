/** Report each completed model step's token accounting to the QingClaw ledger. */
import type { Context } from '@deepseek-ai/cordis'
import type { BillingContext, ChatOrder } from './billing-context.ts'
import type { TokenUsage } from '@deepseek-ai/dsh-llm'

const REPORT_PATH = '/auth-api/v0/dsh/model/usage'
const LOG_TAG = '[llm-qingclaw-account]'

/** One reported call, keyed by the step that produced it. */
interface UsagePayload {
  readonly request_id: string
  readonly session_id: string
  readonly model: string
  readonly usage: {
    readonly input_tokens: number
    readonly output_tokens: number
    readonly cache_read_input_tokens: number
    readonly cache_creation_input_tokens: number
    readonly output_tokens_details: { readonly thinking_tokens: number }
  }
  readonly occurred_at: string
}

function payload(sessionId: string, turn: number, step: number, model: string, usage: TokenUsage): UsagePayload {
  return {
    request_id: `${sessionId}:${turn}:${step}`,
    session_id: sessionId,
    model,
    usage: {
      input_tokens: usage.inputTokens,
      output_tokens: usage.outputTokens,
      cache_read_input_tokens: usage.cacheReadTokens ?? 0,
      cache_creation_input_tokens: usage.cacheWriteTokens ?? 0,
      output_tokens_details: { thinking_tokens: usage.reasoningTokens ?? 0 },
    },
    occurred_at: new Date().toISOString(),
  }
}

/**
 * Install one ledger reporter on the session event stream.
 *
 * Every completed assistant step on the QingClaw route reports its exact token
 * accounting once. The post never blocks the turn and never throws; a failed
 * report only logs, because the gateway has already metered the call. The
 * website stores the facts and refreshes the balance; it does not charge again.
 * @param ctx - plugin context with the account service mounted.
 * @param provider - provider route whose steps are reported.
 * @param billing - Live login binding of the call that produced the report.
 */
export function installUsageReport(ctx: Context, provider: string, billing: Pick<BillingContext, 'orderFor'>): void {
  const reported = new WeakSet<ChatOrder>()
  const lifetime = new AbortController()
  ctx.effect(() => () => { lifetime.abort() }, 'llm-qingclaw-account: usage reporting')
  ctx.on('session/event', (session, event) => {
    if (event.type !== 'assistant/message') return
    const context = session.requestContext()
    if (context?.provider !== provider || typeof context.model !== 'string') return
    const usage = event.data.usage
    if (usage === undefined) return
    const { turn, step } = event.data
    const order = billing.orderFor(session, turn, step)
    if (!order || reported.has(order)) return
    reported.add(order)
    void report(ctx, order, payload(session.id, turn, step, context.model, usage), lifetime.signal)
  })
}

async function report(ctx: Context, order: ChatOrder, body: UsagePayload, signal: AbortSignal): Promise<void> {
  let response: Response
  try {
    const account = await ctx.deepseekAccount.getPlatformSession()
    if (account === null || !order.belongsTo(account) || signal.aborted) return
    response = await fetch(`${account.origin}${REPORT_PATH}`, {
      method: 'POST',
      headers: {
        'x-dsh-auth-token': account.token,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify(body),
      redirect: 'error',
      signal,
    })
  } catch (error) {
    if (!signal.aborted) console.warn(LOG_TAG, `usage report failed: ${String(error)}`)
    return
  }
  await response.body?.cancel().catch(() => undefined)
  if (!response.ok) console.warn(LOG_TAG, `usage report answered HTTP ${response.status}`)
}

export type { UsagePayload }
