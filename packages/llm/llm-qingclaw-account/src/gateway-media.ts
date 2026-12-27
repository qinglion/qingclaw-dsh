/** Account-bound media submissions and delivery receipts on the inference gateway. */
import { Buffer } from 'node:buffer'
import { randomBytes } from 'node:crypto'
import { parseCapabilities, type MediaCatalog } from './media-capabilities.ts'
import { LlmError } from '@deepseek-ai/dsh-llm'
import { z } from 'zod'
import type { MediaKind } from './media.ts'
import type { ModelTokenCache } from './model-token.ts'
import type { ModelKeyCache } from './model-key.ts'

const path = '/v1/media/generations'
const maxReceiptBytes = 48 * 1024 * 1024
const receipt = z.object({
  id: z.string(),
  model: z.string().min(1).max(256),
  error: z.string().max(512).optional(),
  status: z.enum(['queued', 'in_progress', 'completed', 'failed']),
  billing: z.object({
    kind: z.enum(['image', 'video', 'audio']),
    status: z.enum(['authorized', 'charged', 'refunded']),
    amount: z.number().nonnegative(),
    net_amount: z.number().nonnegative(),
  }),
  data: z.array(z.object({
    url: z.string().optional(), content_type: z.string().optional(),
    b64_json: z.string().optional(), audio_base64: z.string().optional(),
    video_task_id: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/u).optional(),
    z_index: z.number().int().nonnegative().optional(),
    name: z.string().max(256).optional(),
    bounding_box: z.object({ absolute: z.array(z.number()).length(4) }).optional(),
  })).max(32).optional(),
})

type Submission = {
  kind: MediaKind
  model: string
  parameters: Record<string, unknown>
  attribution: Readonly<Record<string, string>>
}

/** One account and inference route shared by discovery, uploads, submissions and receipt reads. */
export interface GatewayMedia {
  /** Read the signed-in user's capabilities. An older gateway has no declaration. */
  capabilities(signal?: AbortSignal): Promise<MediaCatalog | undefined>
  /** Exchange one encoded workspace image for an account-bound upload handle. */
  asset(data: string, signal?: AbortSignal): Promise<string>
  /** Verify that the selected generation still belongs to the same login. */
  checkOwner(check?: (binding: string) => void): Promise<void>
  request(id: string, signal?: AbortSignal, submit?: Submission): Promise<z.infer<typeof receipt>>
  videoContent(this: void, task: string, signal?: AbortSignal): Promise<Response>
}

function unconfirmed(id: string, cause?: unknown) {
  return new LlmError('暂时无法确认生成结果，请用 media_get 查询 ' + id + '，请勿重新生成。', 'INVALID_RESPONSE', { cause })
}

async function readBody(response: Response, max: number): Promise<unknown> {
  if (!response.body) return
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    if (Number(response.headers.get('content-length')) > max) return
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > max) return
      chunks.push(value)
    }
  } finally {
    await reader.cancel().catch(() => { /* No further reads are needed after a terminal response. */ })
  }
  // A parse exception can include fragments of the private response.
  try {
    return JSON.parse(Buffer.concat(chunks, size).toString())
  } catch {
    return undefined
  }
}

/**
 * Keep one account and inference origin for a batch or a polling operation.
 * @param keys - Session-bound account credentials, never the website service key.
 * @param baseURL - Inference route from the active QingClaw provider.
 * @param readTokens - Only receipt reads may use a short token when credits are exhausted or reserved.
 * @param expectedSession - Device grant selected before preparing the workspace.
 * @returns A client that omits device credentials and attributes only new submissions.
 */
export async function gatewayMedia(
  keys: ModelKeyCache, baseURL: string, readTokens?: ModelTokenCache, expectedSession?: string,
): Promise<GatewayMedia> {
  const origin = new URL(baseURL).origin
  const key = await keys.resolveBound(expectedSession).catch((error: unknown) => {
    if (readTokens && error instanceof LlmError && (error.code === 'ACCOUNT_QUOTA' || error.code === 'ACCOUNT_QUOTA_HELD')) return null
    throw error
  })
  const credential = key === null ? await readTokens?.resolveWithOrigin(expectedSession) : undefined
  const token = credential?.token
  const auth = new Headers()
  if (key) auth.set('authorization', 'Bearer ' + key.key)
  else if (token) auth.set('x-qingclaw-receipt-token', token)
  else throw new LlmError('请先登录青狮账号。', 'ACCOUNT_SIGN_IN_REQUIRED')
  const current = async (use: 'request' | 'receipt') => {
    const same = key ? await keys.isCurrent(key, use) : credential && await readTokens?.ownsListing(credential.identity)
    if (!same) throw new LlmError('账号已切换，已停止当前媒体任务。', 'ABORTED')
  }
  function reject(signal?: AbortSignal) {
    if (key) keys.reject(key)
    else if (credential && !signal?.aborted && readTokens?.listingIdentity('Bearer ' + credential.token) === credential.identity) {
      readTokens.reject(credential.token)
    }
  }

  async function control(data: string | undefined, signal?: AbortSignal) {
    if (!key || readTokens) throw new LlmError('查询凭证不能用于读取模型能力或上传素材。', 'HTTP_403')
    await current('request')
    signal?.throwIfAborted()
    const headers = new Headers(auth)
    headers.set('content-type', 'application/json')
    headers.set('idempotency-key', randomBytes(32).toString('hex'))
    const kind = data === undefined ? 'capabilities' : 'asset'
    let response: Response
    let result: unknown
    try {
      response = await fetch(new URL(path, origin), {
        method: 'POST', headers, credentials: 'omit', redirect: 'error', signal: signal ?? null,
        body: JSON.stringify({ kind, model: '*', data }),
      })
      result = await readBody(response, 512 * 1024)
    } catch (cause) {
      signal?.throwIfAborted()
      throw new LlmError('无法连接青狮媒体服务，请稍后重试。', 'TRANSPORT', { cause })
    }
    await current('request')
    if (!response.ok) {
      const status = response.status
      const code = z.object({ error: z.object({ code: z.string() }) }).safeParse(result).data?.error.code
      if (status === 401) {
        reject()
        throw new LlmError('媒体凭证已失效，请重新登录。', 'ACCOUNT_TOKEN_INVALID', { status })
      }
      if (kind === 'capabilities' && status === 400 && code === 'unsupported_model') return undefined
      const message = kind === 'asset' ? '参考图上传失败，请确认文件大小及格式。' : '读取模型能力失败，请稍后重试。'
      throw new LlmError(message, 'UNKNOWN', { status })
    }
    if (result === undefined) throw new LlmError('媒体服务响应无效。', 'INVALID_RESPONSE')
    return result
  }
  async function capabilities(signal?: AbortSignal) {
    const response = await control(undefined, signal)
    if (response !== undefined) return parseCapabilities(response)
  }
  async function asset(data: string, signal?: AbortSignal) {
    const response = await control(data, signal)
    const parsed = z.object({ asset: z.string().regex(/^qcasset:[a-f0-9]{64}$/u), expires_in: z.number().positive() }).safeParse(response)
    if (!parsed.success) throw new LlmError('未收到可用的临时素材编号。', 'INVALID_RESPONSE')
    return parsed.data.asset
  }
  async function request(id: string, signal?: AbortSignal, submit?: Submission) {
    if (!/^gm_[a-f0-9]{64}$/u.test(id)) throw new LlmError('媒体任务编号无效。', 'INVALID_RESPONSE')
    await current('request')
    signal?.throwIfAborted()
    const options: RequestInit = { redirect: 'error', credentials: 'omit', signal: signal ?? null, headers: auth }
    if (submit) {
      if (!key || readTokens) throw new LlmError('查询凭证不能用于生成素材。', 'HTTP_403')
      options.method = 'POST'
      const headers = new Headers(auth)
      for (const [name, value] of Object.entries(submit.attribution)) headers.set(name, value)
      headers.set('content-type', 'application/json')
      headers.set('idempotency-key', id.slice(3))
      options.headers = headers
      options.body = JSON.stringify({ kind: submit.kind, model: submit.model, ...submit.parameters })
    }
    let response: Response
    let result: unknown
    try {
      response = await fetch(new URL(submit ? path : path + '/' + id, origin), options)
      result = response.ok ? await readBody(response, maxReceiptBytes) : await readBody(response, 16_384).catch(() => undefined)
    } catch (cause) {
      signal?.throwIfAborted()
      throw unconfirmed(id, cause)
    }
    if (!response.ok) {
      const { status } = response
      const code = z.object({ error: z.object({ code: z.string() }) }).safeParse(result).data?.error.code
      if (status === 401) {
        reject(signal)
        throw new LlmError('媒体凭证已失效，请重新登录。', 'ACCOUNT_TOKEN_INVALID', { status })
      }
      if ((status === 402 || status === 429) && code === 'ACCOUNT_QUOTA_HELD') {
        throw LlmError.fromFailure({ code, status, message: '额度暂被进行中的任务占用，请稍后重试。' })
      }
      if (status === 402) {
        if (key) await keys.reconcileQuota(key)
        throw new LlmError('青狮账号额度不足，无法生成。请充值后重试。', 'ACCOUNT_QUOTA', { status })
      }
      if (status === 429) throw new LlmError('媒体服务繁忙，请稍后重试。', 'RATE_LIMIT', { status })
      if (status === 409 && code === 'capability_changed') {
        throw new LlmError('模型能力或价格已更新，未提交。请用 media_capabilities 刷新并重新核对选择。', 'INVALID_RESPONSE', { status })
      }
      if (code === 'billing_pending') throw unconfirmed(id)
      if (code === 'idempotency_conflict') {
        throw new LlmError('此任务已提交，请用原回执编号查询，避免重复生成。', 'INVALID_RESPONSE', { status })
      }
      if (!submit && status === 404 && code === 'not_found') {
        throw new LlmError('未找到该媒体任务，请核对登录账号和原回执编号。', 'UNKNOWN', { status })
      }
      if (code === 'media_unavailable' || (status === 404 && code === 'gateway_rejected')) {
        throw new LlmError('媒体直连服务暂不可用，请稍后再试。', 'UNKNOWN', { status })
      }
      if (code === 'provider_rejected') throw new LlmError('供应商拒绝了本次生成，未扣费。请检查模型和参数。', 'UNKNOWN', { status })
      if (status === 410) throw new LlmError('回执已过期，请查看原工作区中的素材。', 'UNKNOWN', { status })
      if (status === 400 || status === 413) throw new LlmError('请检查媒体模型、生成参数或参考文件大小。', 'UNKNOWN', { status })
      if (status === 403) throw new LlmError('当前账号无法使用媒体服务，请检查账号状态。', 'HTTP_403', { status })
      throw unconfirmed(id)
    }
    await current('receipt')
    const parsed = receipt.safeParse(result)
    if (!parsed.success || parsed.data.id !== id
      || (submit && (parsed.data.model !== submit.model || parsed.data.billing.kind !== submit.kind))) {
      throw unconfirmed(id)
    }
    return parsed.data
  }

  async function videoContent(task: string, signal?: AbortSignal) {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/u.test(task)) throw new LlmError('视频编号无效。', 'INVALID_RESPONSE')
    await current('request')
    const response = await fetch(new URL('/v1/videos/' + task + '/content', origin), {
      headers: auth, signal: signal ?? null, redirect: 'manual', credentials: 'omit',
    })
    if (response.status === 401) reject(signal)
    return response
  }

  return { request, videoContent, capabilities, asset, async checkOwner(check) {
    await current('request')
    if (key) check?.(key.sessionKey)
  } }
}

const oldVideo = z.object({
  task_id: z.string().optional(), status: z.string().optional(),
  output: z.object({ task_id: z.string().optional(), task_status: z.string().optional(), video_url: z.string().optional() }).optional(),
})

/**
 * Older video reads can omit the task ID. Reject a conflicting task before delivery or refund.
 * @param text - Gateway response for the existing task.
 * @param id - Task requested by the signed-in user.
 * @returns The status and an optional video URL.
 */
export function legacyVideoStatus(text: string, id: string) {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    throw new LlmError('旧版视频任务查询响应无效，请用 video_get 查询原编号。', 'INVALID_RESPONSE')
  }
  const task = oldVideo.safeParse(value).data
  const status = (task?.output?.task_status ?? task?.status)?.toLowerCase()
  if (!task || !status || [task.task_id, task.output?.task_id].some(key => key !== undefined && key !== id)
    || (task.status !== undefined && status !== task.status.toLowerCase())) {
    throw new LlmError('旧版视频回执与原任务不符，请用 video_get 查询原编号。', 'INVALID_RESPONSE')
  }
  return { status, url: task.output?.video_url }
}
