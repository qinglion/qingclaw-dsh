/** In-memory Web and renderer failure batches. Desktop owns its native diagnostic journal separately. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-deepseek-account'
import type { PlatformSession } from '@deepseek-ai/dsh-deepseek-account/types'
import { randomUUID } from 'node:crypto'
import { environment, onAccountReset } from './diagnostics.ts'
import { diagnosticEventSchema, type DiagnosticEvent, type Diagnostics } from './feedback-protocol.ts'

/** Automatic reports never include a description or a manual feedback draft. */
export interface AutomaticReport {
  category: 'diagnostic'
  submission_id: string
  diagnostics: Diagnostics
}

type Send = (session: PlatformSession, report: AutomaticReport, signal: AbortSignal) => Promise<Response>

/**
 * Batch new failures and retry with the original submission ID while the account remains active.
 * @param ctx - Account owner and plugin lifetime.
 * @param send - Authenticated transport which verifies the website receipt.
 * @returns A nonblocking recorder for a single failure, including on the error dispatch path.
 */
export function createReporter(ctx: Context, send: Send): (event: DiagnosticEvent) => void {
  const enabled = process.env.QINGCLAW_AUTO_DIAGNOSTICS !== '0'
  const queue: DiagnosticEvent[] = []
  let batch: AutomaticReport | undefined
  let owner: Promise<PlatformSession | null> | undefined
  let lifetime = new AbortController()
  let timer: NodeJS.Timeout | undefined
  let retryMs = 0
  let next = 0

  function clear() {
    lifetime.abort()
    clearTimeout(timer)
    timer = undefined
    queue.length = 0
    batch = owner = undefined
    retryMs = next = 0
  }
  function reset() {
    clear()
    lifetime = new AbortController()
  }
  ctx.effect(() => clear, 'qingclaw-feedback: cancel pending failures')
  onAccountReset(ctx, reset)

  function schedule() {
    const { signal } = lifetime
    timer = setTimeout(() => {
      void flush(signal).catch(() => {
        // A failed delivery must never generate another diagnostic.
      }).finally(() => {
        if (signal.aborted) return
        timer = undefined
        retryMs = batch ? Math.min(900_000, Math.max(60_000, retryMs * 2)) : 0
        next = Date.now() + Math.max(60_000, retryMs)
        if (batch || queue.length) schedule()
        else owner = undefined
      })
    }, Math.max(1500, next - Date.now()))
    timer.unref()
  }

  async function flush(signal: AbortSignal) {
    batch ??= { submission_id: randomUUID(), category: 'diagnostic', diagnostics: environment(queue.splice(0, 30)) }
    const [initial, current] = await Promise.all([owner, ctx.deepseekAccount.getPlatformSession()])
    if (signal.aborted) return
    if (!initial?.token || !current || current.token !== initial.token || current.origin !== initial.origin
      || (initial.userId && current.userId && initial.userId !== current.userId)) {
      reset()
      return
    }
    const response = await send(current, batch, AbortSignal.any([signal, AbortSignal.timeout(15_000)]))
    signal.throwIfAborted()
    if (response.ok || [400, 401, 403, 409, 413, 415, 422].includes(response.status)) batch = undefined
  }

  return (event) => {
    if (!enabled || lifetime.signal.aborted || queue.length >= 300) return
    const parsed = diagnosticEventSchema.safeParse(event)
    if (!parsed.success || parsed.data.outcome !== 'failed') return
    owner ??= ctx.deepseekAccount.getPlatformSession().catch(() => null)
    queue.push(parsed.data)
    if (!timer) schedule()
  }
}
