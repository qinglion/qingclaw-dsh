/** Limit automatic resends after slow failures of a single QingClaw account step. */
import type { Context } from '@deepseek-ai/cordis'
import { lastAssistantStreamChunk } from '@deepseek-ai/dsh-llm'
import type { Session } from '@deepseek-ai/dsh-session'

const FAILED_REQUEST_LIMIT_MS = 300_000
const transportFailures = new Set(['TIMEOUT', 'TRANSPORT', 'SERVER', 'RATE_LIMIT'])

/**
 * Require manual retry for reserved credits and stop normal transport recovery after five minutes of failed requests.
 * The current request finishes normally. Its failure and timing stay in the session log.
 * @param ctx - account adapter plugin lifetime.
 * @param provider - registered QingClaw account route.
 */
export function installRetryBudget(ctx: Context, provider: string): void {
  const failedMs = new WeakMap<Session, number>()
  ctx.on('session/event', (session, event) => {
    if (event.type === 'step/start' || event.type === 'turn/end' || event.type === 'request/context') {
      failedMs.delete(session)
      return
    }
    if (event.type !== 'assistant/attempt' || session.requestContext()?.provider !== provider) return
    const finish = lastAssistantStreamChunk(event.data.stream, 'finish')
    if (finish?.reason.kind !== 'error' || !transportFailures.has(finish.reason.failure.code)) return
    const timing = finish.requestTiming
    const duration = timing?.totalMs
    if (typeof duration !== 'number' || !Number.isFinite(duration) || duration <= 0) return
    // A local queue can outlast the entire transport budget before any request is sent.
    const ready = timing?.credentialReadyMs
    const admitted = timing?.subagentAdmittedMs
    const waited = typeof ready === 'number' && typeof admitted === 'number'
      && ready >= 0 && ready <= admitted && admitted <= duration ? admitted - ready : 0
    failedMs.set(session, (failedMs.get(session) ?? 0) + duration - waited)
  })

  // The loop records the failed attempt before recovery. Decide before llm-retry
  // schedules its wait, leaving image offload and context recovery to their owners.
  ctx.on('agent/request-error', ({ agent, provider: route, retryPolicy, failure }, next) => {
    if (route !== provider) return next()
    if (failure.code === 'ACCOUNT_QUOTA_HELD' || failure.code === 'ACCOUNT_QUOTA'
      || failure.code === 'ACCOUNT_ORDER_CHECK') return Promise.resolve(undefined)
    if (retryPolicy?.mode !== 'normal' || !transportFailures.has(failure.code)) return next()
    const selected = agent.model.current()
    if ((failedMs.get(agent.session) ?? 0) >= FAILED_REQUEST_LIMIT_MS
      || selected?.provider !== route || selected.model !== agent.session.requestContext()?.model) {
      return Promise.resolve(undefined)
    }
    return next()
  }, { prepend: true })
}
