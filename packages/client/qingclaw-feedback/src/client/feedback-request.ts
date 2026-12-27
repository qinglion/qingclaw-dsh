/** Feedback uses the same authenticated Host transport as the account page. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-ui-chat/client'
import {
  diagnosticEventSchema, diagnosticsSchema, feedbackPath, archivePath, archiveView,
  type ArchiveCommand, type ArchiveView, type DiagnosticEvent, type Diagnostics, type Submission,
} from '../feedback-protocol.ts'

type Shell = { __DSH_TRANSPORT__?: { fetch?: (url: URL, init: RequestInit) => Promise<Response> } }

function request(init: RequestInit, path = feedbackPath): Promise<Response> {
  const url = new URL(path.slice(1), document.baseURI)
  const carrier = (globalThis as Shell).__DSH_TRANSPORT__?.fetch ?? globalThis.fetch
  return carrier(url, { ...init, cache: 'no-store', redirect: 'error' })
}

/** Keep consent-only chat observations separate from the automatic failure path.
 * @param ctx - Renderer lifetime.
 * @returns A bounded preview reader and reset operation.
 */
function chatEvidence(ctx: Context) {
  const attempts = new Map<string, { startedAt: number; events: DiagnosticEvent[] }>()
  let since = Date.now()
  ctx.on('chat/assistant-settled', ({ operationId, startedAt, elapsedMs }) => {
    const now = Date.now()
    if (!Number.isSafeInteger(startedAt) || startedAt < since || startedAt > now
      || !diagnosticEventSchema.shape.operation_id.unwrap().safeParse(operationId).success
      || attempts.has(operationId)) return
    const events: DiagnosticEvent[] = []
    if (elapsedMs !== undefined && Number.isSafeInteger(elapsedMs) && elapsedMs >= 0) {
      events.push({
        at: now, category: 'network', phase: 'network', outcome: 'succeeded',
        operation_id: operationId, duration_ms: elapsedMs,
      })
    }
    attempts.set(operationId, { startedAt, events })
    if (attempts.size > 5) {
      const oldest = attempts.keys().next()
      if (!oldest.done) attempts.delete(oldest.value)
    }
  })
  ctx.on('chat/assistant-rendered', ({ operationId, startedAt }) => {
    const attempt = attempts.get(operationId)
    if (!attempt || attempt.startedAt !== startedAt || attempt.events.some(event => event.phase === 'render')) return
    attempt.events.push({
      at: Date.now(), category: 'runtime', phase: 'render', outcome: 'succeeded', operation_id: operationId,
    })
  })
  return {
    reset() { since = Date.now(); attempts.clear() },
    read(limit: number, now: number) {
      const result: DiagnosticEvent[] = []
      for (const { events, startedAt } of [...attempts.values()].reverse()) {
        if (startedAt < now - 7 * 86400000 || events.some(event => event.at > now)) continue
        if (result.length + events.length > limit) break
        result.unshift(...events)
      }
      return result
    },
  }
}

/** Only structured facts survive. No exception, stack or message text is inspected.
 * @param ctx - Client lifetime that owns the listeners.
 * @param nativePreview - Desktop's structured preview, when available. Web uses live Host failures.
 * @returns A reader combining the local Host snapshot with recent renderer failures.
 */
export function createPreview(
  ctx: Context,
  nativePreview?: () => Promise<unknown>,
): (signal: AbortSignal) => Promise<Diagnostics | undefined> {
  const recent: DiagnosticEvent[] = []
  const chat = chatEvidence(ctx)
  let active = new AbortController()
  let windowStart = 0
  let count = 0
  function remember(code: 'OFFLINE' | 'UNHANDLED_ERROR' | 'UNHANDLED_REJECTION'): void {
    const offline = code === 'OFFLINE'
    recent.push({
      at: Date.now(), category: offline ? 'network' : 'runtime', phase: offline ? 'connection' : 'unhandled',
      outcome: 'failed', error_code: code,
    })
    if (recent.length > 30) recent.shift()
    const now = Date.now()
    if (now - windowStart >= 60_000) { windowStart = now; count = 0 }
    if (++count > 30) return
    void publish(code, active.signal)
  }
  async function publish(code: string, signal: AbortSignal) {
    let response: Response
    try {
      response = await request({
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ error_code: code }),
        signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
      })
    } catch {
      // Local transport failure cannot recurse into the window error handlers.
      return
    }
    try {
      await response.body?.cancel()
    } catch (_cancelFailed) {
      // This best-effort report has no consumer for the response body.
    }
  }
  ctx.effect(() => {
    const lifetime = new AbortController()
    const options = { signal: lifetime.signal }
    window.addEventListener('offline', () => { remember('OFFLINE') }, options)
    window.addEventListener('error', () => { remember('UNHANDLED_ERROR') }, options)
    window.addEventListener('unhandledrejection', () => { remember('UNHANDLED_REJECTION') }, options)
    return () => { lifetime.abort(); active.abort() }
  }, 'qingclaw-feedback: local error kinds')
  ctx.on('account-ui/change', (_, reset) => {
    if (!reset) return
    recent.length = count = 0
    chat.reset()
    active.abort()
    active = new AbortController()
  })
  return async (signal) => {
    try {
      const account = active.signal
      let payload: unknown
      if (nativePreview) {
        payload = await nativePreview()
      } else {
        const response = await request({ method: 'GET', signal })
        if (!response.ok) return
        payload = await response.json()
      }
      signal.throwIfAborted()
      account.throwIfAborted()
      const snapshot = diagnosticsSchema.parse(payload)
      const now = Date.now()
      const events = [...snapshot.events, ...recent].filter(event => event.at <= now && event.at >= now - 7 * 86400000)
        .sort((a, b) => a.at - b.at).slice(-30)
      events.push(...chat.read(30 - events.length, now))
      return { ...snapshot, events: events.sort((a, b) => a.at - b.at) }
    } catch {
      return undefined
    }
  }
}

/** A lost receipt is an unknown outcome. Keep the same draft for a safe retry.
 * @param submission - User-approved body including the original preview, if selected.
 * @param signal - Aborted when the dialog closes or the account changes.
 * @returns Localized status key for this attempt.
 */
export async function sendFeedback(
  submission: Submission,
  signal: AbortSignal,
): Promise<'sent' | 'signIn' | 'rateLimited' | 'invalid' | 'unconfirmed'> {
  try {
    const response = await request({
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(submission), signal,
    })
    if (response.status === 401) return 'signIn'
    if (response.status === 429) return 'rateLimited'
    if (response.status === 422 || response.status === 413) return 'invalid'
    if (response.ok) {
      const data: unknown = await response.json()
      if (data && typeof data === 'object' && 'feedback_id' in data && data.feedback_id === submission.submission_id) {
        return 'sent'
      }
    }
  } catch {
    return 'unconfirmed'
  }
  return 'unconfirmed'
}

/** Control a single Host share. The ZIP never crosses the renderer.
 * @param input - Status, explicit consent or revocation.
 * @param signal - The dialog lifetime.
 * @returns A status snapshot or a localized error key.
 */
export async function archiveRequest(input: ArchiveCommand, signal: AbortSignal): Promise<ArchiveView | 'signIn' | 'archiveError'> {
  try {
    const response = await request({
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input),
      signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
    }, archivePath)
    if (response.status === 401) return 'signIn'
    if (response.ok) return archiveView.parse(await response.json())
  } catch {
    return 'archiveError'
  }
  return 'archiveError'
}
