/** Owner-only feedback and automatic failure reporting to QingClaw. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-connection'
import type {} from '@deepseek-ai/dsh-deepseek-account'
import type { PlatformSession } from '@deepseek-ai/dsh-deepseek-account/types'
import { z } from 'zod'
import { createReporter, type AutomaticReport } from './reporter.ts'
import { registerSessionArchive } from './session-archive.ts'
import { HarnessError } from '@deepseek-ai/dsh-error'
import { createDiagnostics, onAccountReset } from './diagnostics.ts'
import { diagnosticsSchema, feedbackPath, rendererFailure, submissionSchema, type Submission } from './feedback-protocol.ts'

/** The renderer never receives the platform credential. */
export const inject = ['connection', 'deepseekAccount']

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Host-only OTLP settings for this login. No credential is stored in the configuration. */
    qingclawFeedbackExporter: {
      url: string
      compression: 'gzip'
      timeoutMillis: number
      headers(): Promise<Record<string, string>>
    }
  }
}

// The upstream exporter may still have queued records when a user signs out.
// Retire its credential callback before Cordis drains that instance.
function registerFeedbackExporter(ctx: Context): void {
  let generation = 0
  function register() {
    const owner = generation
    return ctx.provide('qingclawFeedbackExporter', {
      url: 'https://qingclaw.com/auth-api/v0/dsh/feedback/v1/logs',
      compression: 'gzip',
      timeoutMillis: 15_000,
      async headers() {
        const session = await ctx.deepseekAccount.getPlatformSession()
        if (owner !== generation || session?.origin !== 'https://qingclaw.com' || !session.token) {
          throw new HarnessError('QingClaw feedback requires the original login', 'QINGCLAW_FEEDBACK_LOGIN_REQUIRED')
        }
        return { 'X-DSH-Auth-Token': session.token }
      },
    })
  }
  let withdraw = register()
  onAccountReset(ctx, () => {
    generation++
    withdraw()
    withdraw = register()
  })
  ctx.effect(() => () => { generation++ }, 'qingclaw-feedback: retire the session exporter')
}

const noStore = { 'cache-control': 'no-store' }
const receipt = z.object({
  code: z.literal(0),
  data: z.object({ biz_code: z.literal(0), biz_data: z.object({ feedback_id: z.uuidv4(), missing_attachments: z.boolean().optional() }) }),
})

function failure(status: number): Response {
  return new Response(null, { status, headers: noStore })
}

async function readReceipt(response: Response) {
  if (!response.body || response.headers.get('content-type')?.split(';')[0]?.trim() !== 'application/json') {
    await response.body?.cancel()
    return
  }
  const chunks: Uint8Array[] = []
  let size = 0
  for await (const chunk of response.body) {
    size += chunk.byteLength
    if (size > 4096) return
    chunks.push(chunk)
  }
  return receipt.safeParse(JSON.parse(Buffer.concat(chunks).toString('utf8'))).data?.data.biz_data
}

async function send(session: PlatformSession | null, submission: Submission | AutomaticReport, signal: AbortSignal) {
  if (!session?.token) return failure(401)
  const url = new URL('/auth-api/v0/dsh/feedback', session.origin)
  if (url.origin !== 'https://qingclaw.com') return failure(403)
  const headers = new Headers(session.requestHeaders)
  headers.set('X-DSH-Auth-Token', session.token)
  headers.set('Content-Type', 'application/json')
  signal.throwIfAborted()
  const response = await globalThis.fetch(url, {
    method: 'POST', headers, body: JSON.stringify(submission), signal, redirect: 'error', cache: 'no-store',
  })
  if (!response.ok) {
    await response.body?.cancel()
    return failure(response.status >= 400 ? response.status : 502)
  }
  const id = (await readReceipt(response))?.feedback_id
  signal.throwIfAborted()
  if (id !== submission.submission_id) return failure(502)
  return Response.json({ feedback_id: id }, { headers: noStore })
}

/**
 * GET previews local diagnostics. POST accepts a renderer failure code or a complete manual report.
 * @param ctx - Host services and plugin lifetime.
 */
export function apply(ctx: Context): void {
  registerFeedbackExporter(ctx)
  registerSessionArchive(ctx, readReceipt)
  const report = createReporter(ctx, send)
  const preview = createDiagnostics(ctx, process.env.QINGCLAW_NATIVE_DIAGNOSTICS === '1' ? undefined : report)
  ctx.effect(() => {
    const lifetime = new AbortController()
    const unregister = ctx.connection.fetch.register({
      path: feedbackPath, methods: ['GET', 'POST'], requestBody: 'buffered',
      async fetch(request) {
        if (new URL(request.url).search) return failure(400)
        const signal = AbortSignal.any([lifetime.signal, request.signal, AbortSignal.timeout(15_000)])
        try {
          signal.throwIfAborted()
          if (request.method === 'GET') {
            const snapshot = diagnosticsSchema.parse(preview())
            signal.throwIfAborted()
            return Response.json(snapshot, { headers: noStore })
          }
          if (request.headers.get('content-type') !== 'application/json') return failure(415)
          const bytes = await request.arrayBuffer()
          if (bytes.byteLength > 32 * 1024) return failure(413)
          let input: unknown
          try {
            input = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
          } catch {
            return failure(400)
          }
          const failureCode = rendererFailure.safeParse(input)
          if (failureCode.success) {
            signal.throwIfAborted()
            const code = failureCode.data.error_code
            const offline = code === 'OFFLINE'
            report({ at: Date.now(), category: offline ? 'network' : 'runtime', phase: offline ? 'connection' : 'unhandled',
              outcome: 'failed', error_code: code })
            return new Response(null, { status: 204, headers: noStore })
          }
          const submission = submissionSchema.safeParse(input)
          if (!submission.success) return failure(422)
          const session = await ctx.deepseekAccount.getPlatformSession()
          return await send(session, submission.data, signal)
        } catch {
          request.signal.throwIfAborted()
          return failure(signal.aborted ? 504 : 502)
        }
      },
    })
    return () => {
      lifetime.abort()
      return unregister()
    }
  }, 'qingclaw-feedback: preview and submission')
}
