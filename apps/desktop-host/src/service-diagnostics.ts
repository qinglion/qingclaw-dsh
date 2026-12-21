/** Live, content-free OCR and network observations for the desktop process. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent'
import type { Session, SessionSeq } from '@deepseek-ai/dsh-session'

const networkCodes = new Set([
  'TRANSPORT', 'TIMEOUT', 'SERVER', 'ETIMEDOUT', 'ECONNREFUSED', 'ECONNRESET', 'ENOTFOUND', 'EAI_AGAIN', 'ECONNABORTED',
])
const ocrCodes = new Set([
  ...networkCodes, 'TOOL_TIMEOUT', 'INVALID_RESPONSE', 'EACCES', 'EPERM', 'ENOENT', 'ENOSPC', 'EIO', 'EROFS',
])

interface ServiceDiagnostic {
  category: 'ocr' | 'network'
  failed: boolean
  durationMs?: number
  errorCode?: string
}

function networkFailure(error: unknown): string | undefined {
  try {
    if (typeof error !== 'object' || error === null || !('code' in error)) return
    const code = error.code
    return typeof code === 'string' && networkCodes.has(code) ? code : undefined
  } catch (_unreadableError) {
    // Foreign error getters must not interfere with the agent's failure path.
    return undefined
  }
}

/**
 * Observe live tool results and terminal network errors without reading session history.
 * @param ctx - Host context owning the listeners.
 * @param send - Private, best-effort IPC sender. Only projected fields leave the Host.
 */
export function installServiceDiagnostics(ctx: Context, send: (record: ServiceDiagnostic) => Promise<void>): void {
  const active = new WeakMap<Session, Map<SessionSeq, number>>()
  const pending = new Set<Promise<void>>()
  const publish = (record: ServiceDiagnostic): void => {
    if (pending.size >= 32) return
    const delivery = Promise.resolve().then(async () => {
      try { await send(record) }
      catch (_transportError) { /* A disconnected shell must not change the outcome of a tool call. */ }
    })
    pending.add(delivery)
    void delivery.then(() => { pending.delete(delivery) })
  }
  ctx.on('session/event', (session, event) => {
    if (event.type === 'tool/call' && event.data.name === 'parse_document') {
      const calls = active.get(session) ?? new Map<SessionSeq, number>()
      calls.set(event.seq, event.time)
      active.set(session, calls)
    } else if (event.type === 'turn/end') {
      active.delete(session)
    } else if (event.type === 'tool/result' && event.surfaceOp === 'append') {
      // A live result cites its own call. Rewritten history and unmatched results are ignored.
      const seq = event.sourceEventSeqs?.[0]
      const calls = active.get(session)
      if (seq === undefined || calls === undefined) return
      const start = calls.get(seq)
      if (start === undefined) return
      calls.delete(seq)
      const durationMs = event.time - start
      const failed = event.data.message.isError === true
      const code = event.data.error?.code
      publish({
        category: 'ocr', failed,
        ...(Number.isSafeInteger(durationMs) && durationMs >= 0 && { durationMs }),
        ...(failed && { errorCode: code !== undefined && ocrCodes.has(code) ? code : 'UNCLASSIFIED' }),
      })
    }
  })
  ctx.on('agent/error', ({ error }) => {
    const errorCode = networkFailure(error)
    if (errorCode !== undefined) publish({ category: 'network', failed: true, errorCode })
  })
  ctx.effect(() => async () => { await Promise.allSettled(pending) }, 'desktop-host: service diagnostic deliveries')
}
