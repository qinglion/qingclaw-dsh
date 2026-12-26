import type { Context } from '@deepseek-ai/cordis'
import { lastAssistantStreamChunk } from '@deepseek-ai/dsh-llm'
import type { Session } from '@deepseek-ai/dsh-session'
import type { PlatformSession } from '@deepseek-ai/dsh-deepseek-account'
import { STREAM_INTERRUPTED } from './retry-budget.ts'
import { hasTerminalEvidence } from './response-end.ts'

/**
 * Refresh the same grant after completed turns and unusable replies that may already have settled.
 * @param ctx - context that owns the turn event subscriptions and account.
 * @param provider - route whose usage requires an account refresh.
 * @param capture - Share this turn's existing grant snapshot with the paid operation guard.
 */
export function installTurnUsageRefresh(
  ctx: Context, provider: string, capture?: (session: Session, account: Promise<PlatformSession | null>) => void,
): void {
  const turns = new WeakMap<object, { account: Promise<PlatformSession | null>; used: boolean; attempted: boolean; received?: boolean }>()
  let timer: ReturnType<typeof setTimeout> | undefined
  let latest: PlatformSession | undefined
  let closed = false
  const schedule = (account: PlatformSession) => {
    latest = account
    if (timer) return
    timer = setTimeout(() => {
      timer = undefined
      const target = latest
      latest = undefined
      if (target) void ctx.deepseekAccount.refreshUsage(target.token).catch(() => {})
    }, 300)
    timer.unref()
  }
  ctx.effect(() => () => {
    closed = true
    clearTimeout(timer)
    latest = undefined
  }, 'llm-qingclaw-account: completed turn usage')
  ctx.on('session/event', (session, event) => {
    if (event.type === 'turn/start') {
      const account = ctx.deepseekAccount.getPlatformSession().catch(() => null)
      turns.set(session, { account, used: false, attempted: false })
      capture?.(session, account)
      return
    }
    const turn = turns.get(session)
    if (!turn) return
    if (event.type === 'assistant/message' && session.requestContext()?.provider === provider) turn.used = true
    if (event.type === 'assistant/attempt') {
      turn.attempted = session.requestContext()?.provider === provider
      turn.received = turn.attempted && hasTerminalEvidence(lastAssistantStreamChunk(event.data.stream, 'finish')?.requestTiming)
    }
    if (event.type !== 'turn/end') return
    turns.delete(session)
    const { reason } = event.data
    const completed = turn.used && (reason.kind === 'completed' || reason.kind === 'max-tokens')
    const failed = turn.attempted && reason.kind === 'error' && (turn.received || reason.error.code === STREAM_INTERRUPTED)
    if (!completed && !failed) return
    void turn.account.then(async (account) => {
      if (!account) return
      const current = await ctx.deepseekAccount.getPlatformSession()
      if (!closed && current?.token === account.token && current.origin === account.origin) schedule(account)
    }).catch(() => {})
  })
}
