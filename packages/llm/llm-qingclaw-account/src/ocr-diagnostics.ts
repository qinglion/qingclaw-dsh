/** Optional counters for cloud-enabled PDF recognition. No source metadata or text is accepted. @module */
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { OcrTrace } from './ocr-run.ts'
import type { OcrDocument } from './ocr-output.ts'
import { waitForRequest } from './network-recovery.ts'

type Outcome = 'ok' | 'partial' | 'error' | 'cancelled'

type Recorder = (outcome: Outcome, pages: number, counts?: OcrDocument['processing']) => void
type StartRecording = (source: unknown, large: boolean, trace: OcrTrace, revision: number, quality: string) => Recorder | undefined

/**
 * Bind optional recognition counters to the login present when reading starts.
 * @param ctx - account plugin context and lifetime.
 * @param enabled - live preference including the launcher's telemetry opt-out.
 * @returns a per-operation recorder. Local-only calls never query credentials.
 */
export function installOcrDiagnostics(ctx: Context, enabled: () => boolean): StartRecording {
  const active = new Set<Promise<void>>()
  const lifetime = new AbortController()
  ctx.effect(() => async () => {
    lifetime.abort()
    await Promise.allSettled(active)
  }, 'llm-qingclaw-account: OCR diagnostics')
  return (source: unknown, large: boolean, trace: OcrTrace, revision: number, quality: string) => {
    if (!enabled() || lifetime.signal.aborted || (source !== 'auto' && source !== 'cloud')) return
    const started = Date.now()
    const initial = ctx.deepseekAccount.getPlatformSession().catch(() => null)
    let sent = false
    return (outcome: Outcome, pages: number, counts?: OcrDocument['processing']) => {
      if (sent || !enabled() || lifetime.signal.aborted || active.size >= 4) return
      sent = true
      if (outcome === 'ok' && counts?.pdf_order_check_pages?.length) outcome = 'partial'
      const body = JSON.stringify({
        event_id: randomUUID(),
        platform: process.platform === 'darwin' || process.platform === 'win32' ? process.platform : 'other',
        mode: source, outcome, large_pdf: large,
        policy_revision: revision, quality_mode: quality, local_status: trace.local, cloud_status: trace.cloud,
        cached_pages: counts?.cached_pages?.length ?? 0,
        number_warnings: Math.min(pages, trace.warnings),
        elapsed_ms: Math.max(0, Date.now() - started), pages,
        text_pages: counts?.text_layer_pages ?? 0, local_pages: counts?.local_ocr_pages ?? 0,
        cloud_pages: counts?.cloud_ocr_pages ?? null, unresolved_pages: counts?.unresolved_pages.length ?? 0,
        review_pages: counts?.review_pages?.length ?? 0,
      })
      const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(5_000)])
      const send = async () => {
        const first = await waitForRequest(initial, signal)
        if (!first) return
        const current = await waitForRequest(ctx.deepseekAccount.getPlatformSession(), signal)
        signal.throwIfAborted()
        if (!enabled() || current?.origin !== first.origin || current.token !== first.token) return
        const response = await fetch(new URL('/auth-api/v0/dsh/ocr_diagnostics', current.origin), {
          method: 'POST', body, headers: { 'x-dsh-auth-token': current.token, 'content-type': 'application/json' },
          credentials: 'omit', redirect: 'error', signal,
        })
        await response.body?.cancel()
      }
      // Dropping a counter must never retry an upload or change the result of a paid request.
      const job = send().catch(() => undefined).finally(() => active.delete(job))
      active.add(job)
    }
  }
}
