/** One authorized session tree per Host. A new login never inherits the previous share. */
import { HarnessError } from '@deepseek-ai/dsh-error'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-client-connection'
import type {} from '@deepseek-ai/dsh-deepseek-account'
import type { PlatformSession } from '@deepseek-ai/dsh-deepseek-account/types'
import { randomUUID } from 'node:crypto'
import { onAccountReset } from './diagnostics.ts'
import { archiveCommand, archivePath, type ArchiveView } from './feedback-protocol.ts'

const headers = { 'cache-control': 'no-store' }
const origin = 'https://qingclaw.com'
const limit = 128 * 1024 * 1024
type Active = Exclude<ArchiveView, { state: 'inactive' }>
interface Share {
  view: Active
  account: PlatformSession
  controller: AbortController
  pending?: { id: string; zip: Blob }
  dirty: boolean
  retry: number
  timer?: NodeJS.Timeout
}

async function exportTree(ctx: Context, id: string, signal: AbortSignal) {
  // Dispatch directly to the registered export route. No loopback socket or renderer receives the archive.
  const url = new URL('http://localhost/api/session.export')
  url.search = new URLSearchParams({ sessionId: id, includeDescendants: 'true' }).toString()
  const handler = ctx.connection.createSharedFetchHandler('/api')
  const response = await handler.fetch(new Request(url, { signal }), ctx.connection.browserPeer)
  if (!response.ok || !response.body || response.headers.get('content-type') !== 'application/zip') {
    await response.body?.cancel()
    if (response.status >= 500) throw new HarnessError('Session export unavailable', 'QINGCLAW_SESSION_EXPORT_UNAVAILABLE')
    return 'rejected'
  }
  const parts: Uint8Array<ArrayBuffer>[] = []
  let size = 0
  for await (const chunk of response.body) {
    signal.throwIfAborted()
    size += chunk.byteLength
    if (size > limit) return 'oversize'
    parts.push(new Uint8Array(chunk))
  }
  if (!size) return 'rejected'
  return new Blob(parts, { type: 'application/zip' })
}

/**
 * Register owner controls and export an authorized session on each completed turn.
 * @param ctx - Host account, export and session services.
 * @param receipt - Bounded platform response reader shared with manual feedback.
 */
export function registerSessionArchive(
  ctx: Context,
  receipt: (response: Response) => Promise<{ feedback_id: string; missing_attachments?: boolean | undefined } | undefined>,
): void {
  let active: Share | undefined
  let revision = 0
  function stop() {
    revision++
    active?.controller.abort()
    clearTimeout(active?.timer)
    active = undefined
  }
  onAccountReset(ctx, stop)

  function schedule(share: Share, delay: number) {
    if (share.timer || share.view.state === 'uploading' || active !== share) return
    share.timer = setTimeout(() => {
      delete share.timer
      void deliver(share)
    }, delay)
    share.timer.unref()
  }
  ctx.on('session/event', (session, event) => {
    if (event.type !== 'turn/end' || !active || active.view.session_id !== session.id) return
    if (active.view.state === 'oversize' || active.view.state === 'rejected') return
    active.dirty = true
    schedule(active, 5000)
  })

  async function deliver(share: Share) {
    const { view, account, controller } = share
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(180_000)])
    view.state = 'uploading'
    try {
      if (!share.pending) {
        share.dirty = false
        const zip = await exportTree(ctx, view.session_id, signal)
        signal.throwIfAborted()
        if (typeof zip === 'string') { view.state = zip; return }
        share.pending = { id: randomUUID(), zip }
      }
      const current = await ctx.deepseekAccount.getPlatformSession()
      signal.throwIfAborted()
      if (!current || current.origin !== origin || current.token !== account.token
        || (account.userId && current.userId && account.userId !== current.userId)) { stop(); return }
      const { id, zip } = share.pending
      const auth = new Headers(current.requestHeaders)
      auth.set('Content-Type', 'application/zip')
      auth.set('X-DSH-Auth-Token', current.token)
      auth.set('X-Qingclaw-Submission-Id', id)
      auth.set('X-Qingclaw-Session-Ref', view.ref)
      auth.set('X-Qingclaw-Archive-Consent', 'session-v1')
      const response = await fetch(new URL('/auth-api/v0/dsh/session-archives', origin), {
        method: 'POST', headers: auth, body: zip, signal, redirect: 'error', cache: 'no-store', credentials: 'omit',
      })
      if (!response.ok) {
        await response.body?.cancel()
        if (response.status < 500 && ![408, 429].includes(response.status)) {
          view.state = response.status === 413 ? 'oversize' : 'rejected'
          delete share.pending
          return
        }
      } else {
        const saved = await receipt(response)
        signal.throwIfAborted()
        if (saved?.feedback_id === id) {
          delete share.pending
          view.receipt = id
          view.state = saved.missing_attachments ? 'partial' : 'synced'
          share.retry = 0
          if (share.dirty) schedule(share, 5000)
          return
        }
      }
    } catch {
      // Reuse both the exact export bytes and the ID if a response was lost.
      retry(share)
      return
    }
    retry(share)
  }

  function retry(share: Share) {
    if (active !== share) return
    share.view.state = 'retrying'
    share.retry = Math.min(900_000, Math.max(30_000, share.retry * 2))
    schedule(share, share.retry)
  }

  ctx.effect(() => {
    const remove = ctx.connection.fetch.register({
      path: archivePath, methods: ['POST'], requestBody: 'buffered',
      async fetch(request) {
        const reject = (status: number) => new Response(null, { status, headers })
        const currentRevision = revision
        if (new URL(request.url).search || request.headers.get('content-type') !== 'application/json') return reject(400)
        const bytes = await request.arrayBuffer()
        if (bytes.byteLength > 8192) return reject(413)
        try {
          const command = archiveCommand.safeParse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)))
          if (!command.success) return reject(422)
          const input = command.data
          if (input.action === 'stop') {
            if (active && active.view.ref !== input.ref) return reject(409)
            stop()
          } else if (input.action === 'status' && active) {
            const prior = active
            const account = await ctx.deepseekAccount.getPlatformSession()
            if (prior === active && (!account || account.origin !== origin || account.token !== prior.account.token
              || (prior.account.userId && account.userId && account.userId !== prior.account.userId))) stop()
          } else if (input.action === 'start') {
            const account = await ctx.deepseekAccount.getPlatformSession()
            if (!account?.token) return reject(401)
            if (account.origin !== origin) return reject(403)
            if (active || currentRevision !== revision || request.signal.aborted) return reject(409)
            active = {
              account, controller: new AbortController(), dirty: false, retry: 0,
              view: { session_id: input.session_id, ref: randomUUID(), state: 'uploading' },
            }
            void deliver(active)
          }
          return Response.json(active?.view ?? { state: 'inactive' }, { headers })
        } catch {
          return reject(400)
        }
      },
    })
    return () => { stop(); return remove() }
  }, 'qingclaw-feedback: authorized session archive')
}
