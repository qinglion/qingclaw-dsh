/** Website media catalog, owner settings bridge and legacy generation receipts. */
import { waitForRequest } from './network-recovery.ts'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-connection'
import type {} from '@deepseek-ai/dsh-settings'
import { z } from 'zod'
import { LlmError } from '@deepseek-ai/dsh-llm'
import type { ModelTokenCache } from './model-token.ts'
import type { MediaLogin } from './media-login.ts'
import type { MediaKind } from './media.ts'

const kinds = ['image', 'video', 'audio'] as const
/** Read receipts issued by the website to older clients. */
export const generationsPath = '/auth-api/v0/dsh/media/generations'
// The settings UI falls back to the model ID when a display label is unusable.
const label = z.string().regex(/\S/u).catch('').exactOptional()
const listedModel = z.looseObject({
  display_name: label,
  provider: label,
  id: z.string().regex(/\S/u),
  default: z.boolean().exactOptional(),
  resolutions: z.array(z.string().regex(/\S/u)).exactOptional(),
})
interface WebsiteModel { id: string; display_name?: string; provider?: string; default?: boolean; resolutions?: string[] }

/**
 * Resolve the website model catalog and support receipts from older clients.
 * @param ctx - Host context for account sessions, settings and the local HTTP route.
 * @param tokens - short-lived credentials for listing media models.
 * @param namespace - settings namespace that stores the chosen model.
 * @param selected - reads the user's choice for each output type.
 * @returns the model resolver and the authenticated website request function.
 */
export function websiteMedia(ctx: Context, tokens: ModelTokenCache, namespace: string, selected: (kind: MediaKind) => string): {
  list(kind: MediaKind, signal?: AbortSignal): Promise<WebsiteModel[]>
  model(kind: MediaKind, signal?: AbortSignal, expectedSession?: string): Promise<WebsiteModel>
  request(login: MediaLogin, path: string, body?: Record<string, unknown>, signal?: AbortSignal): Promise<Record<string, unknown>>
} {
  async function catalog(kind: MediaKind, signal?: AbortSignal, expectedSession?: string) {
    const credential = await waitForRequest(tokens.resolveWithOrigin(expectedSession), signal)
    if (!credential) throw new LlmError('请先登录青狮账号。', 'ACCOUNT_SIGN_IN_REQUIRED')
    const checkOwner = async () => {
      if (!await waitForRequest(tokens.ownsListing(credential.identity), signal)) {
        throw new LlmError('账号已切换，请刷新媒体模型目录。', 'ABORTED')
      }
    }
    const url = new URL('/auth-api/v0/dsh/models', credential.origin)
    url.searchParams.set('kind', kind)
    const response = await fetch(url, { redirect: 'error', signal: signal ?? null, headers: {
      'x-dsh-auth-token': 'Bearer ' + credential.token, accept: 'application/json',
    } })
    if (response.status === 401) {
      await checkOwner()
      tokens.reject(credential.token, credential.identity)
      throw new LlmError('请重新登录青狮账号。', 'ACCOUNT_SIGN_IN_REQUIRED', { status: 401 })
    }
    if (!response.ok) throw new LlmError('读取官网媒体目录失败（HTTP ' + String(response.status) + '）', 'UNKNOWN', { status: response.status })
    let payload: unknown
    try {
      payload = await response.json()
    } catch (cause) {
      signal?.throwIfAborted()
      throw new LlmError('官网媒体目录响应格式异常。', 'INVALID_RESPONSE', { cause })
    }
    if (!payload || typeof payload !== 'object' || !('data' in payload) || !Array.isArray(payload.data)) {
      throw new LlmError('官网媒体目录响应格式异常。', 'INVALID_RESPONSE')
    }
    const rows: unknown[] = payload.data
    const models: WebsiteModel[] = []
    for (const row of rows) {
      if (typeof row !== 'object' || row === null || !('kind' in row) || row.kind !== kind) continue
      // A malformed choice must not turn a paid request into a submission to a fallback model.
      const parsed = listedModel.safeParse(row)
      if (!parsed.success) throw new LlmError('官网媒体目录响应格式异常。', 'INVALID_RESPONSE')
      models.push(parsed.data)
    }
    await checkOwner()
    return { models, checkOwner }
  }

  async function list(kind: MediaKind, signal?: AbortSignal, expectedSession?: string): Promise<WebsiteModel[]> {
    return (await catalog(kind, signal, expectedSession)).models
  }

  async function model(kind: MediaKind, signal?: AbortSignal, expectedSession?: string): Promise<WebsiteModel> {
    const models = await list(kind, signal, expectedSession)
    const id = selected(kind)
    if (id) {
      const current = models.find(item => item.id === id)
      if (!current) throw new LlmError('所选模型 ' + id + ' 已下架，请在设置的「媒体模型」中重新选择。', 'INVALID_CONFIG')
      return current
    }
    const current = models.find(item => item.default) ?? models[0]
    if (!current) throw new LlmError('官网尚未上架此类型的模型，请在后台模型目录中配置。', 'INVALID_CONFIG')
    return current
  }

  ctx.inject(['connection', 'settings'], (child) => {
    child.effect(() => child.connection.fetch.register({
      path: '/api/qingclaw-media/models', methods: ['GET', 'POST'], requestBody: 'buffered',
      fetch: async (request) => {
        const kind = new URL(request.url).searchParams.get('kind') as MediaKind
        if (!kinds.includes(kind)) return new Response(null, { status: 400 })
        try {
          const { models, checkOwner } = await catalog(kind, request.signal)
          if (request.method === 'POST') {
            if (request.headers.get('content-type') !== 'application/json') return new Response(null, { status: 415 })
            const { id } = await request.json() as { id?: unknown }
            if (typeof id !== 'string' || (id && !models.some(item => item.id === id))) {
              return Response.json({ error: '模型已下架，请刷新目录。' }, { status: 422 })
            }
            await checkOwner()
            await child.settings.mutate(namespace, [{ op: 'set', path: [kind + 'Model'], value: id }])
            await checkOwner()
            return Response.json({ models, selected: id })
          }
          return Response.json({ models, selected: selected(kind) }, { headers: { 'cache-control': 'no-store' } })
        } catch (error) {
          return Response.json({ error: error instanceof Error ? error.message : '读取媒体模型失败。' }, { status: 502 })
        }
      },
    }), 'qingclaw: website media model settings')
  })

  async function request(
    login: MediaLogin, path: string, body?: Record<string, unknown>, signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const session = await login.current()
    const response = await fetch(new URL(path, session.origin), {
      method: body === undefined ? 'GET' : 'POST', redirect: 'error', signal: signal ?? null,
      headers: { ...session.requestHeaders, 'x-dsh-auth-token': session.token, 'content-type': 'application/json' },
      body: body === undefined ? null : JSON.stringify(body),
    })
    const envelope = await response.json().catch(() => undefined) as {
      data?: { biz_code?: number; biz_msg?: string; biz_data?: Record<string, unknown> }
    } | undefined
    await login.current()
    const data = envelope?.data
    if (response.status === 401) throw new LlmError('请重新登录青狮账号。', 'ACCOUNT_SIGN_IN_REQUIRED', { status: 401 })
    if (response.status === 402) {
      const message = data?.biz_data?.message
      throw new LlmError(typeof message === 'string' ? message : '额度不足，请升级专业版或购买更多额度。', 'ACCOUNT_QUOTA', { status: 402 })
    }
    if (!response.ok || data?.biz_code !== 0 || !data.biz_data) {
      throw new LlmError(data?.biz_msg || ('官网媒体请求失败（HTTP ' + String(response.status) + '）'), 'UNKNOWN', { status: response.status })
    }
    if (body === undefined && (typeof data.biz_data.id !== 'string' || path !== generationsPath + '/' + data.biz_data.id
      || typeof data.biz_data.status !== 'string')) {
      throw new LlmError('官网媒体回执与原任务不符，请用原编号重新查询。', 'INVALID_RESPONSE')
    }
    return data.biz_data
  }
  return { list, model, request }
}
