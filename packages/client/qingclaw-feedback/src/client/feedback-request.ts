/** Feedback uses the same authenticated Host transport as the account page. */
import type { Context } from '@deepseek-ai/cordis'
import {
  diagnosticsSchema, feedbackPath, archivePath, archiveView,
  type ArchiveCommand, type ArchiveView, type DiagnosticEvent, type Diagnostics, type Submission,
} from '../feedback-protocol.ts'

type Shell = { __DSH_TRANSPORT__?: { fetch?: (url: URL, init: RequestInit) => Promise<Response> } }

function request(init: RequestInit, path = feedbackPath): Promise<Response> {
  const url = new URL(path.slice(1), document.baseURI)
  const carrier = (globalThis as Shell).__DSH_TRANSPORT__?.fetch ?? globalThis.fetch
  return carrier(url, { ...init, cache: 'no-store', redirect: 'error' })
}

/** Only error kinds and times survive. No exception, stack or event payload is inspected.
 * @param ctx - Client lifetime that owns the listeners.
 * @param nativePreview - Desktop's structured preview, when available. Web uses live Host failures.
 * @returns A reader combining the local Host snapshot with recent renderer failures.
 */
export function createPreview(
  ctx: Context,
  nativePreview?: () => Promise<unknown>,
): (signal: AbortSignal) => Promise<Diagnostics | undefined> {
  const recent: DiagnosticEvent[] = []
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
    try {
      const response = await request({
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ error_code: code }),
        signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
      })
      await response.body?.cancel()
    } catch {
      // Local transport failure cannot recurse into the window error handlers.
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
    active.abort()
    active = new AbortController()
  })
  return async (signal) => {
    try {
      let payload: unknown
      if (nativePreview) {
        payload = await nativePreview()
      } else {
        const response = await request({ method: 'GET', signal })
        if (!response.ok) return
        payload = await response.json()
      }
      signal.throwIfAborted()
      const snapshot = diagnosticsSchema.parse(payload)
      const now = Date.now()
      const events = [...snapshot.events, ...recent].filter(event => event.at <= now && event.at >= now - 7 * 86400000)
        .sort((a, b) => a.at - b.at).slice(-30)
      return { ...snapshot, events }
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
