/** An owner can resume only the latest unfinished QingClaw turn. */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import type {} from '@deepseek-ai/dsh-client-connection'
import type { DeepSeekAccount } from '@deepseek-ai/dsh-deepseek-account'
import { SessionId } from '@deepseek-ai/dsh-session'
import { z } from 'zod'
import { isPrimaryConversation } from './primary-conversation.ts'

const submission = z.strictObject({
  sessionId: z.string().min(1).max(256),
  turn: z.number().int().positive(),
})

type Status = 'accepted' | 'waiting' | 'empty' | 'stale' | 'unavailable'

/**
 * Check the active grant and live balance before spending on a recovery turn.
 * @param account - Host account service.
 * @param automatic - protect the last five percent from an unsolicited follow-up.
 * @returns Whether another call can start, or why it needs to wait.
 */
export async function continuationBalance(account: DeepSeekAccount, automatic: boolean): Promise<'ready' | Exclude<Status, 'accepted'>> {
  const grant = await account.getPlatformSession()
  if (!grant) return 'unavailable'
  // A failed profile request otherwise falls back to a ready pre-charge snapshot.
  await account.refreshUsage(grant.token)
  const metadata = {
    version: process.env.DSH_CLIENT_VERSION ?? '0.0.0',
    locale: 'zh-CN',
    timezoneOffsetSeconds: -new Date().getTimezoneOffset() * 60,
  }
  let profile = await account.getProfile(metadata)
  const sameGrant = async () => {
    const current = await account.getPlatformSession()
    return current?.token === grant.token && current.origin === grant.origin
  }
  if (!await sameGrant()) return 'stale'
  // The scheduled post-turn reconciliation may invalidate an in-flight read.
  if (profile === null) {
    profile = await account.getProfile(metadata)
    if (!await sameGrant()) return 'stale'
  }
  if (profile?.status !== 'ready') return 'unavailable'
  const { quotaRemaining, quotaTotal, quotaHeld } = profile.value
  if (quotaRemaining == null) return 'unavailable'
  if (quotaRemaining <= 0) return quotaRemaining + (quotaHeld ?? 0) > 0 ? 'waiting' : 'empty'
  if (automatic && quotaTotal && quotaRemaining * 20 <= quotaTotal) return 'waiting'
  return 'ready'
}

/**
 * Bind the local, owner-only action to the paused turn number. Recheck the
 * session after account I/O so a second click cannot queue another turn.
 * @param ctx - distribution scope.
 * @param resume - queue one explicitly requested continuation on an idle agent.
 */
export function installContinueWork(ctx: Context, resume: (agent: Agent, model: string) => void): void {
  ctx.inject(['connection', 'deepseekAccount'], async (scope) => {
    const paused = await scope.sessionProjections.register<'qingclawPausedTurn', number | null>({
      key: 'qingclawPausedTurn',
      stateVersion: 1,
      stateSchema: z.number().int().positive().nullable(),
      init: () => null,
      apply(state, event) {
        if (event.type === 'turn/start') return null
        if (event.type !== 'turn/end') return state
        const { reason, turn } = event.data
        if (reason.kind === 'max-tokens') return turn
        if (reason.kind === 'error' && (reason.error.code === 'ACCOUNT_QUOTA' || reason.error.code === 'ACCOUNT_QUOTA_HELD')) return turn
        return null
      },
    })
    scope.fiber.assertActive()
    const reply = (status: Status) => Response.json({ status }, { headers: { 'cache-control': 'no-store' } })
    scope.effect(() => {
      const lifetime = new AbortController()
      const unregister = scope.connection.fetch.register({
        path: '/api/qingclaw/continue', methods: ['POST'], requestBody: 'buffered',
        async fetch(request) {
          if (request.method !== 'POST' || request.headers.get('content-type') !== 'application/json') {
            return new Response(null, { status: 415 })
          }
          const input = submission.safeParse(await request.json().catch(() => null))
          if (!input.success) return new Response(null, { status: 400 })
          const { sessionId, turn } = input.data
          const id = SessionId(sessionId)
          const cancelled = () => request.signal.aborted || lifetime.signal.aborted
          if (cancelled()) return reply('stale')
          const live = scope.agents.get(id)
          const resolved = live ? { agent: live } : await scope.get('sessionController')?.resolveAgent(id)
          if (!resolved || 'error' in resolved || cancelled()) return reply('stale')
          const { agent } = resolved
          const route = agent.session.requestContext()
          if (!isPrimaryConversation(agent.session) || route?.provider !== 'deepseek-account') return reply('stale')
          const available = () => {
            const choice = agent.model.current()
            return scope.agents.get(id) === agent && agent.status === 'idle' && paused.stateOf(agent.session) === turn
              && agent.inbox.nextStep.length === 0 && agent.inbox.nextTurn.length === 0
              && choice?.provider === route.provider && choice.model === route.model
          }
          if (!available()) return reply('stale')
          const balance = await continuationBalance(scope.deepseekAccount, false).catch(() => 'unavailable' as const)
          if (cancelled() || !available()) return reply('stale')
          if (balance !== 'ready') return reply(balance)
          resume(agent, route.model)
          return reply('accepted')
        },
      })
      return () => {
        lifetime.abort()
        return unregister()
      }
    }, 'qingclaw.continue-work')
  })
}
