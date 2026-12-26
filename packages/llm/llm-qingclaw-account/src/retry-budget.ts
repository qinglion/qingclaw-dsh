/** Limit automatic resends after slow failures of a single QingClaw account step. */
import type { Context } from '@deepseek-ai/cordis'
import { lastAssistantStreamChunk } from '@deepseek-ai/dsh-llm'
import type { Session } from '@deepseek-ai/dsh-session'
import type { BillingContext } from './billing-context.ts'
import { hasTerminalEvidence } from './response-end.ts'

/** The gateway stopped reading the chat body before creating a model order. */
export const UPLOAD_INTERRUPTED = 'ACCOUNT_UPLOAD_INTERRUPTED'

/** A response began but the gateway did not confirm a complete stream. */
export const STREAM_INTERRUPTED = 'ACCOUNT_STREAM_INTERRUPTED'

const FAILED_REQUEST_LIMIT_MS = 300_000
const transportFailures = new Set([
  'TIMEOUT', 'TRANSPORT', 'SERVER', 'RATE_LIMIT', UPLOAD_INTERRUPTED, 'ACCOUNT_TOKEN_INVALID', 'ACCOUNT_QUOTA_HELD',
])

/**
 * Allow at most one automatic upload retry per live step. Stop normal transport
 * recovery after five minutes of failed requests. Billing conflicts require manual review.
 * The current request finishes normally. Its failure and timing stay in the session log.
 * @param ctx - account adapter plugin lifetime.
 * @param provider - registered QingClaw account route.
 * @param billing - lookup for the active step's payment identity.
 */
export function installRetryBudget(ctx: Context, provider: string, billing: BillingContext): void {
  const invalidReplies = new WeakSet<Session>()
  const failedMs = new WeakMap<Session, number>()
  ctx.on('session/event', (session, event) => {
    if (event.type === 'step/start' || event.type === 'turn/end' || event.type === 'request/context') {
      invalidReplies.delete(session)
      failedMs.delete(session)
      return
    }
    if (event.type !== 'assistant/attempt' || session.requestContext()?.provider !== provider) return
    const finish = lastAssistantStreamChunk(event.data.stream, 'finish')
    invalidReplies.delete(session)
    if (finish?.reason.kind !== 'error') return
    // A gateway terminal frame can accompany an unusable reply. The order may have settled.
    if (hasTerminalEvidence(finish.requestTiming)
      && ['TRANSPORT', 'EMPTY_RESPONSE', 'INVALID_TOOL_ARGUMENTS', 'PI_AI_ERROR'].includes(finish.reason.failure.code)) {
      invalidReplies.add(session)
      return
    }
    if (!transportFailures.has(finish.reason.failure.code)) return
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
  ctx.on('agent/request-finish', ({ agent, turn, step, config, retryPolicy, reason }, next) => {
    if (reason.kind !== 'error' && reason.kind !== 'aborted') return next()
    const { failure } = reason
    const route = config.provider
    if (route !== provider) return next()
    // Account revocation can abort a request without cancelling the agent's signal.
    if (failure.code === 'ABORTED' || failure.code === 'ACCOUNT_SIGN_IN_REQUIRED') return Promise.resolve(undefined)
    if (reason.kind === 'error' && invalidReplies.has(agent.session)) return Promise.resolve(undefined)
    if (failure.code === 'ACCOUNT_QUOTA' || failure.code === 'ACCOUNT_ORDER_CHECK' || failure.code === STREAM_INTERRUPTED) {
      return Promise.resolve(undefined)
    }
    if (failure.code === 'ACCOUNT_TOKEN_INVALID' || failure.code === 'ACCOUNT_QUOTA_HELD') {
      // A key exchange that failed before chat has no order. Never retry that
      // exchange on its own or invent a delay for a held wallet.
      const delay = failure.providerRetryAfterMs
      if (failure.code === 'ACCOUNT_QUOTA_HELD' && (!delay || !Number.isFinite(delay) || delay <= 0
        || !retryPolicy || delay > retryPolicy.maxDelayMs)) return Promise.resolve(undefined)
      if (!billing.orderFor(agent.session, turn, step)?.claimAdmissionRetry()) return Promise.resolve(undefined)
    } else if (failure.code === UPLOAD_INTERRUPTED) {
      // Even unbounded mode must not loop on a body that cannot reach the gateway.
      const order = billing.orderFor(agent.session, turn, step)
      if (!order?.claimUploadRetry()) return Promise.resolve(undefined)
    } else if (retryPolicy?.mode !== 'normal' || !transportFailures.has(failure.code)) return next()
    const selected = agent.model.current()
    if (((retryPolicy?.mode === 'normal' || failure.code === UPLOAD_INTERRUPTED)
      && (failedMs.get(agent.session) ?? 0) >= FAILED_REQUEST_LIMIT_MS)
      || selected?.provider !== route || selected.model !== agent.session.requestContext()?.model) {
      return Promise.resolve(undefined)
    }
    return next()
  }, { prepend: true })
}
