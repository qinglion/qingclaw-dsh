/** Owner-only desktop controls. Older submission IDs can be withdrawn. @module */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-connection'
import type {} from '@deepseek-ai/dsh-settings'
import type {} from '@deepseek-ai/dsh-deepseek-account'
import { waitForRequest } from './network-recovery.ts'
import { z } from 'zod'

const withdrawal = z.strictObject({ submissionId: z.uuidv4().transform(value => value.toLowerCase()) })
const origin = 'https://qingclaw.com'
const endpoint = origin + '/auth-api/v0/dsh/ocr_samples'
const privateHeaders = { 'cache-control': 'no-store' }

function failure(status: number, error: string) {
  return Response.json({ error }, { status, headers: privateHeaders })
}

async function withdraw(ctx: Context, request: Request, lifetime: AbortSignal): Promise<Response> {
  if (request.method !== 'POST' || request.headers.get('content-type') !== 'application/json') return failure(415, 'invalid_format')
  const input = withdrawal.safeParse(await request.json().catch(() => null))
  if (!input.success) return failure(422, 'invalid_sample')
  const id = input.data.submissionId
  const signal = AbortSignal.any([request.signal, lifetime, AbortSignal.timeout(45_000)])
  try {
    signal.throwIfAborted()
    const first = await waitForRequest(ctx.deepseekAccount.getPlatformSession(), signal)
    if (first?.origin !== origin || !first.token) return failure(401, 'sign_in_required')
    const token = first.token
    const current = await waitForRequest(ctx.deepseekAccount.getPlatformSession(), signal)
    if (current?.origin !== origin || current.token !== token) return failure(401, 'sign_in_required')
    signal.throwIfAborted()
    const response = await fetch(endpoint + '/' + id, {
      method: 'DELETE', credentials: 'omit', redirect: 'error', cache: 'no-store', signal,
      headers: { 'x-dsh-auth-token': token, accept: 'application/json' },
    })
    await response.body?.cancel()
    if (response.status !== 204) {
      const status = [401, 403, 404, 422, 429].includes(response.status) ? response.status : 503
      return failure(status, 'unconfirmed')
    }
    return Response.json({ submissionId: id, withdrawn: true }, { headers: privateHeaders })
  } catch {
    return failure(503, 'unconfirmed')
  }
}

/**
 * Install the controls on the owner transport and honor the launcher's telemetry opt-out.
 * @param ctx - the active account plugin.
 * @param namespace - setting owner in the current profile.
 * @param preference - reads the effective profile setting, including any saved choice.
 * @returns whether diagnostic events may be sent at this instant.
 */
export function installOcrSettings(ctx: Context, namespace: string, preference: () => boolean): () => boolean {
  const profile: { name: string; telemetryDisabledEnv?: string | undefined } | undefined = ctx.get('profileContext')
  const locked = Boolean(profile?.telemetryDisabledEnv)
  const enabled = () => !locked && preference()
  if (profile?.name !== 'desktop') return enabled
  ctx.inject(['connection', 'settings'], (child) => {
    let lifetime = new AbortController()
    child.on('deepseek-account/signed-out', () => {
      lifetime.abort()
      lifetime = new AbortController()
    })
    child.effect(() => () => { lifetime.abort() }, 'qingclaw: cancel OCR sample withdrawal')
    child.effect(() => child.connection.fetch.register({
      path: '/api/qingclaw-ocr/withdraw', methods: ['POST'], requestBody: 'buffered',
      fetch: request => withdraw(child, request, lifetime.signal),
    }), 'qingclaw: withdraw a previous OCR sample')
    child.effect(() => child.connection.fetch.register({
      path: '/api/qingclaw-ocr/diagnostics', methods: ['GET', 'POST'], requestBody: 'buffered',
      fetch: async (request) => {
        if (request.method === 'POST') {
          if (locked) return new Response(null, { status: 403 })
          if (request.headers.get('content-type') !== 'application/json') return new Response(null, { status: 415 })
          const value = z.strictObject({ enabled: z.boolean() }).safeParse(await request.json().catch(() => null))
          if (!value.success) return new Response(null, { status: 422 })
          await child.settings.mutate(namespace, [{ op: 'set', path: ['ocrDiagnostics'], value: value.data.enabled }])
        }
        return Response.json({ enabled: enabled(), locked }, { headers: { 'cache-control': 'no-store' } })
      },
    }), 'qingclaw: OCR quality diagnostics preference')
  })
  return enabled
}
