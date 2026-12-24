/** Owner-only desktop controls. Sample transfers require a separate, explicit action. @module */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-connection'
import type {} from '@deepseek-ai/dsh-settings'
import type {} from '@deepseek-ai/dsh-deepseek-account'
import { waitForRequest } from './network-recovery.ts'
import { z } from 'zod'
import { createOcrSample } from './ocr-sample.ts'

const pixel = z.number().int().min(0).max(64_000_000)
const selection = z.strictObject({
  image: z.string().min(4).max(4 * Math.ceil(20 * 1024 * 1024 / 3)),
  page: z.number().int().positive(), userApproved: z.literal(true), text: z.string().min(1).max(512),
  crop: z.strictObject({ left: pixel, top: pixel, width: pixel, height: pixel }),
})

const submissionId = z.uuidv4().transform(value => value.toLowerCase())
const submission = selection.extend({ submissionId, uploadApproved: z.literal(true) })
const withdrawal = z.strictObject({ submissionId }).transform(value => ({ ...value, uploadApproved: false as const }))
const receipt = z.strictObject({ submission_id: submissionId })
const origin = 'https://qingclaw.com'
const endpoint = origin + '/auth-api/v0/dsh/ocr_samples'
const privateHeaders = { 'cache-control': 'no-store' }

function failure(status: number, error: string) {
  return Response.json({ error }, { status, headers: privateHeaders })
}

async function prepareLine(body: z.infer<typeof selection>, signal: AbortSignal) {
  const image = Buffer.from(body.image, 'base64')
  if (image.toString('base64') !== body.image) return
  const { png, json } = await createOcrSample(image, body, signal)
  return { png: Buffer.from(png).toString('base64'), json }
}

/**
 * Convert an approved selection to two local download artifacts.
 * @param request - authenticated desktop connection request.
 * @returns only the re-encoded crop and label, or a generic error.
 */
export async function sampleResponse(request: Request): Promise<Response> {
  if (request.method !== 'POST' || request.headers.get('content-type') !== 'application/json') return new Response(null, { status: 415 })
  try {
    const body = selection.parse(await request.json())
    const line = await prepareLine(body, request.signal)
    if (!line) return failure(422, 'invalid_sample')
    return Response.json(line, { headers: privateHeaders })
  } catch {
    return Response.json({ error: 'Invalid OCR sample.' }, { status: 422 })
  }
}

async function matchesReceipt(response: Response, id: string): Promise<boolean> {
  if (!response.body || response.headers.get('content-type')?.split(';')[0]?.trim() !== 'application/json') {
    await response.body?.cancel()
    return false
  }
  const bytes = Buffer.alloc(4096)
  let length = 0
  for await (const chunk of response.body) {
    if (length + chunk.length > bytes.length) return false
    bytes.set(chunk, length)
    length += chunk.length
  }
  return receipt.safeParse(JSON.parse(bytes.toString('utf8', 0, length))).data?.submission_id === id
}

// Only the owner transport can invoke these routes. Never forward the original
// page, a filename, EXIF data, coordinates, page number or a model-supplied URL.
async function transfer(
  ctx: Context, request: Request, action: 'upload' | 'withdraw', lifetime: AbortSignal,
): Promise<Response> {
  if (request.method !== 'POST' || request.headers.get('content-type') !== 'application/json') return failure(415, 'invalid_format')
  const input = (action === 'upload' ? submission : withdrawal).safeParse(await request.json().catch(() => null))
  if (!input.success) return failure(422, 'invalid_sample')
  const body = input.data
  const id = body.submissionId
  const signal = AbortSignal.any([request.signal, lifetime, AbortSignal.timeout(45_000)])
  try {
    signal.throwIfAborted()
    const first = await waitForRequest(ctx.deepseekAccount.getPlatformSession(), signal)
    if (first?.origin !== origin || !first.token) return failure(401, 'sign_in_required')
    const token = first.token
    let payload: string | undefined
    if (body.uploadApproved) {
      const line = await prepareLine(body, signal).catch(() => undefined)
      signal.throwIfAborted()
      if (!line) return failure(422, 'invalid_sample')
      payload = JSON.stringify({ submission_id: id, png: line.png, text: body.text, consent_version: 1 })
    }
    const current = await waitForRequest(ctx.deepseekAccount.getPlatformSession(), signal)
    if (current?.origin !== origin || current.token !== token) return failure(401, 'sign_in_required')
    signal.throwIfAborted()
    const response = await fetch(payload === undefined ? endpoint + '/' + id : endpoint, {
      method: payload === undefined ? 'DELETE' : 'POST', credentials: 'omit', redirect: 'error', cache: 'no-store', signal,
      headers: { 'x-dsh-auth-token': token, 'content-type': 'application/json', accept: 'application/json' },
      ...(payload === undefined ? {} : { body: payload }),
    })
    if (!response.ok || response.redirected) {
      await response.body?.cancel()
      const status = [401, 403, 404, 409, 413, 422, 429].includes(response.status) ? response.status : 503
      return failure(status, 'request_failed')
    }
    if (action === 'withdraw') {
      await response.body?.cancel()
      if (response.status !== 204) return failure(503, 'unconfirmed')
      return Response.json({ submissionId: id, withdrawn: true }, { headers: privateHeaders })
    }
    if (![200, 201].includes(response.status)) {
      await response.body?.cancel()
      return failure(503, 'unconfirmed')
    }
    if (!await matchesReceipt(response, id)) return failure(503, 'unconfirmed')
    return Response.json({ submissionId: id }, { headers: privateHeaders })
  } catch {
    // A lost response may follow a successful write. Let the user retry with
    // the same submission ID. Never log the payload or echo a remote error.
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
    child.effect(() => () => { lifetime.abort() }, 'qingclaw: cancel OCR sample transfers')
    for (const action of ['upload', 'withdraw'] as const) {
      child.effect(() => child.connection.fetch.register({
        path: '/api/qingclaw-ocr/' + action, methods: ['POST'], requestBody: 'buffered',
        fetch: request => transfer(child, request, action, lifetime.signal),
      }), 'qingclaw: user-initiated OCR sample ' + action)
    }
    child.effect(() => child.connection.fetch.register({
      path: '/api/qingclaw-ocr/sample', methods: ['POST'], requestBody: 'buffered', fetch: sampleResponse,
    }), 'qingclaw: approved local OCR samples')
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
