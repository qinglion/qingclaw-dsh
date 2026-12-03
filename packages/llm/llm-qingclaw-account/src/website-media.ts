/** Website media catalog, owner settings bridge and provider-independent generation receipts. */
import { Buffer } from 'node:buffer'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-connection'
import type {} from '@deepseek-ai/dsh-settings'
import { LlmError } from '@deepseek-ai/dsh-llm'
import type { ModelTokenCache } from './model-token.ts'
import type { MediaKind } from './media.ts'

const kinds = ['image', 'video', 'audio'] as const
export const generationsPath = '/auth-api/v0/dsh/media/generations'
interface WebsiteModel { id: string; display_name?: string; provider?: string; default?: boolean; resolutions?: string[] }

export function websiteMedia(ctx: Context, tokens: ModelTokenCache, namespace: string, selected: (kind: MediaKind) => string) {
  async function list(kind: MediaKind, signal?: AbortSignal): Promise<WebsiteModel[]> {
    const credential = await tokens.resolveWithOrigin()
    if (!credential) throw new LlmError('请先登录青狮账号。', 'ACCOUNT_SIGN_IN_REQUIRED')
    const url = new URL('/auth-api/v0/dsh/models', credential.origin)
    url.searchParams.set('kind', kind)
    const response = await fetch(url, { redirect: 'error', signal: signal ?? null, headers: {
      'x-dsh-auth-token': 'Bearer ' + credential.token, accept: 'application/json',
    } })
    if (response.status === 401) tokens.reject(credential.token)
    if (!response.ok) throw new Error('读取官网媒体目录失败（HTTP ' + response.status + '）')
    const payload = await response.json() as { data?: (WebsiteModel & { kind?: string })[] }
    if (!Array.isArray(payload.data)) throw new Error('官网媒体目录响应格式异常。')
    return payload.data.filter(item => item?.kind === kind && typeof item.id === 'string' && item.id.length > 0)
  }

  async function model(kind: MediaKind, signal?: AbortSignal): Promise<WebsiteModel> {
    const models = await list(kind, signal)
    const id = selected(kind)
    if (id) {
      const current = models.find(item => item.id === id)
      if (!current) throw new Error('所选模型 ' + id + ' 已下架，请在设置的「媒体模型」中重新选择。')
      return current
    }
    const current = models.find(item => item.default) ?? models[0]
    if (!current) throw new Error('官网尚未上架此类型的模型，请在后台模型目录中配置。')
    return current
  }

  ctx.inject(['connection'], (child) => {
    child.effect(() => child.connection.fetch.register({
      path: '/api/qingclaw-media/result', methods: ['GET'], requestBody: 'buffered',
      fetch: async (req) => {
        const id = new URL(req.url).searchParams.get('id')
        if (!id || !/^mc_[A-Za-z0-9_-]{1,64}$/u.test(id)) return new Response(null, { status: 400 })
        const headers = { 'cache-control': 'no-store' }
        try {
          const result = await request(generationsPath + '/' + id, undefined, req.signal)
          return Response.json(result, { headers })
        } catch (error) {
          const status = error instanceof LlmError ? error.failure.status : undefined
          return Response.json({ error: error instanceof Error ? error.message : String(error) }, { status: status ?? 502, headers })
        }
      },
    }), 'qingclaw: media result for the signed-in device')
  })

  ctx.inject(['connection', 'settings'], (child) => {
    child.effect(() => child.connection.fetch.register({
      path: '/api/qingclaw-media/models', methods: ['GET', 'POST'], requestBody: 'buffered',
      fetch: async (request) => {
        const kind = new URL(request.url).searchParams.get('kind') as MediaKind
        if (!kinds.includes(kind)) return new Response(null, { status: 400 })
        try {
          const models = await list(kind, request.signal)
          if (request.method === 'POST') {
            if (request.headers.get('content-type') !== 'application/json') return new Response(null, { status: 415 })
            const { id } = await request.json() as { id?: unknown }
            if (typeof id !== 'string' || (id && !models.some(item => item.id === id))) {
              return Response.json({ error: '模型已下架，请刷新目录。' }, { status: 422 })
            }
            await child.settings.mutate(namespace, [{ op: 'set', path: [kind + 'Model'], value: id }])
            return Response.json({ models, selected: id })
          }
          return Response.json({ models, selected: selected(kind) }, { headers: { 'cache-control': 'no-store' } })
        } catch (error) {
          return Response.json({ error: error instanceof Error ? error.message : '读取媒体模型失败。' }, { status: 502 })
        }
      },
    }), 'qingclaw: website media model settings')
  })

  async function request(path: string, body?: Record<string, unknown>, signal?: AbortSignal): Promise<Record<string, unknown>> {
    const session = await ctx.deepseekAccount.getPlatformSession()
    if (!session) throw new LlmError('请先登录青狮账号。', 'ACCOUNT_SIGN_IN_REQUIRED', { status: 401 })
    const response = await fetch(new URL(path, session.origin), {
      method: body === undefined ? 'GET' : 'POST', redirect: 'error', signal: signal ?? null,
      headers: { ...session.requestHeaders, 'x-dsh-auth-token': session.token, 'content-type': 'application/json' },
      body: body === undefined ? null : JSON.stringify(body),
    })
    const envelope = await response.json().catch(() => undefined) as {
      data?: { biz_code?: number; biz_msg?: string; biz_data?: Record<string, unknown> }
    } | undefined
    const data = envelope?.data
    if (response.status === 401) throw new LlmError('请重新登录青狮账号。', 'ACCOUNT_SIGN_IN_REQUIRED', { status: 401 })
    if (response.status === 402) {
      const message = data?.biz_data?.message
      throw new LlmError(typeof message === 'string' ? message : '额度不足，请升级专业版或购买更多额度。', 'ACCOUNT_QUOTA', { status: 402 })
    }
    if (!response.ok || data?.biz_code !== 0 || !data.biz_data) {
      throw new LlmError(data?.biz_msg || ('官网媒体请求失败（HTTP ' + response.status + '）'), 'UNKNOWN', { status: response.status })
    }
    return data.biz_data
  }
  return { model, request }
}

const extensions: Record<string, string> = {
  'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'audio/mpeg': 'mp3',
  'audio/wav': 'wav', 'audio/ogg': 'ogg', 'audio/mp4': 'm4a', 'audio/aac': 'aac', 'audio/pcm': 'pcm',
}

/** Keep binary media out of model context. Private temporary files can be opened or copied from the receipt. */
export async function mediaReceipt(result: Record<string, unknown>): Promise<string> {
  if (result.status === 'failed') throw new LlmError(typeof result.error === 'string' ? result.error : '媒体生成失败。', 'UNKNOWN')
  if (!Array.isArray(result.data)) return JSON.stringify(result)
  let directory: string | undefined
  const items = []
  for (const [index, item] of result.data.entries()) {
    const encoded = item.audio_base64 ?? item.b64_json
    if (typeof encoded !== 'string') { items.push(item); continue }
    directory ??= await mkdtemp(join(tmpdir(), 'qingclaw-media-'))
    const type = item.content_type || (item.audio_base64 ? 'audio/mpeg' : 'image/png')
    const path = join(directory, String(index + 1) + '.' + (extensions[type] ?? 'bin'))
    await writeFile(path, Buffer.from(encoded, 'base64'), { mode: 0o600, flag: 'wx' })
    items.push({ path, content_type: type })
  }
  return JSON.stringify({ ...result, data: items })
}
