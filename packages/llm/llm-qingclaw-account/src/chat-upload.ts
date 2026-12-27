/** Lossless transport for serialized chat requests on the QingClaw gateway. */
import { Buffer } from 'node:buffer'
import { promisify } from 'node:util'
import { gzip } from 'node:zlib'
import { LlmError } from '@deepseek-ai/dsh-llm'
import { deadline } from '@deepseek-ai/dsh-timeout'
import type { ChatOrder } from './billing-context.ts'
import { DEFAULT_BASE_URL } from './config.ts'
import type { ModelKeyCache } from './model-key.ts'
import { waitForRequest } from './network-recovery.ts'
import type { AccountRequestTiming } from './request-timing.ts'

const compress = promisify(gzip)
const minBytes = 1 << 20
const maxBytes = 32 << 20
const rejected = '{"error":{"code":"gateway_rejected","message":"Request rejected by gateway"}}'

interface ChatUpload {
  input: RequestInfo | URL
  init: RequestInit & { headers: Headers }
  order: ChatOrder
  keys: Pick<ModelKeyCache, 'isCurrent'>
  binding: Parameters<ModelKeyCache['isCurrent']>[0]
  timing: AccountRequestTiming
}

async function supported(authorization: string, signal?: AbortSignal): Promise<boolean> {
  using limit = deadline(signal, 2_500, 'QINGCLAW_CHAT_UPLOAD_PROBE')
  try {
    const response = await fetch(DEFAULT_BASE_URL + '/chat/upload', {
      method: 'GET', headers: { authorization }, signal: limit.signal, cache: 'no-store', redirect: 'error',
    })
    await response.body?.cancel()
    return !response.redirected && response.status === 204 && response.headers.get('x-qc-chat-upload') === 'gzip-v1'
  } catch (_probeError) {
    // No model request was attempted. A missing route or timeout leaves the original upload usable.
    signal?.throwIfAborted()
    return false
  }
}

// A slot switch can replace a capable gateway between the probe and the POST.
// Match the exact pre-dispatch edge response. A provider 415 is not sufficient.
async function oldGateway(response: Response): Promise<boolean> {
  if (response.status !== 415 || response.redirected || response.headers.has('x-qc-request-id')
    || response.headers.get('content-type') !== 'application/json') return false
  // The proxy and gateway may independently add the same no-store directive.
  const cache = response.headers.get('cache-control')
  if (!cache || !cache.split(',').every(token => token.trim().toLowerCase() === 'no-store')) return false
  const reader = response.clone().body?.getReader()
  if (!reader) return false
  let text = ''
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) return text === rejected
      if (text.length + value.byteLength > rejected.length) return false
      text += Buffer.from(value).toString('latin1')
    }
  } finally {
    reader.releaseLock()
  }
}

async function checkLogin(op: ChatUpload, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted()
  if (!await waitForRequest(op.keys.isCurrent(op.binding, 'request', signal), signal)) {
    throw new LlmError('青狮账号已切换，已停止上传。', 'ABORTED')
  }
  signal?.throwIfAborted()
}

/** One adapter owns the compression budget. Requests never share bodies or probe results. */
export class ChatUploadTransport {
  private active = 0

  /**
   * Send the final JSON unchanged or as a single gzip member. A confirmed old
   * gateway rejection consumes the step's one upload retry with the original key.
   * @param op - current login, order, timings and final SDK fetch arguments.
   * @returns the response to hand back to the account adapter and SDK.
   */
  async send(op: ChatUpload): Promise<Response> {
    const { input, init, timing, order } = op
    await checkLogin(op, init.signal ?? undefined)
    const url = input instanceof Request ? input.url : String(input)
    const auth = init.headers.get('authorization')
    const body = init.body
    if (url !== DEFAULT_BASE_URL + '/chat/completions' || init.method?.toUpperCase() !== 'POST'
      || typeof body !== 'string' || body.length < minBytes / 3 || body.length > maxBytes
      || !auth?.startsWith('Bearer qcg_') || auth !== 'Bearer ' + op.binding.key
      || init.headers.has('content-encoding') || !init.headers.get('idempotency-key')
      || init.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json') {
      return timing.fetch(input, init)
    }
    const size = Buffer.byteLength(body)
    if (size < minBytes || size > maxBytes) return timing.fetch(input, init)
    const signal = init.signal ?? undefined
    signal?.throwIfAborted()
    const available = this.active < 2
    if (available) this.active++
    try {
      // Saturation only skips compression. A missing receipt is still ambiguous for a plain POST.
      if (!available) return await timing.fetch(input, init)
      const offered = await supported(auth, signal)
      const packed = offered
        ? await compress(body, { level: 1, maxOutputLength: Math.floor(size * 0.95) }).catch(() => undefined)
        : undefined
      await checkLogin(op, signal)
      if (!packed) return await timing.fetch(input, init)
      const headers = new Headers(init.headers)
      headers.delete('content-length')
      headers.set('content-encoding', 'gzip')
      const response = await timing.fetch(input, { ...init, headers, body: packed }, size)
      if (!await oldGateway(response) || !order.claimUploadRetry()) return response
      await response.body?.cancel()
      await checkLogin(op, signal)
      return await timing.fetch(input, init)
    } catch (error) {
      signal?.throwIfAborted()
      if (error instanceof LlmError) throw error
      throw LlmError.fromFailure({ code: 'ACCOUNT_ORDER_CHECK',
        message: '暂时无法确认上传结果，已停止重试。请在用量明细中核对。' }, { cause: error })
    } finally {
      if (available) this.active--
    }
  }
}
