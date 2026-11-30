/** Document recognition and speech transcription tools: upload, mapping, and failures. */
import { Buffer } from 'node:buffer'
import { Context } from '@deepseek-ai/cordis'
import type { DeepSeekAccount, PlatformSession } from '@deepseek-ai/dsh-deepseek-account'
import { LlmRuntime } from '@deepseek-ai/dsh-llm'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as QingClawAccount from '../src/index.ts'

const contexts: Context[] = []

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

interface RegisteredTool {
  readonly name: string
  execute(args: unknown, exec?: { signal?: AbortSignal }): Promise<unknown>
}

function jwt(): string {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url')
  return `${encode({ alg: 'RS256' })}.${encode({ exp: Math.floor(Date.now() / 1_000) + 900 })}.sig`
}

function serve(handler: (path: string, body: FormData | undefined) => unknown): typeof fetch {
  return async (input, init) => {
    const request = new Request(input, init)
    const path = new URL(request.url).pathname
    if (path === '/auth-api/v0/dsh/model_token') {
      const token = jwt()
      const exp = (JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString('utf8')) as { exp: number }).exp
      return Response.json({
        code: 0,
        data: { biz_code: 0, biz_data: { token, token_type: 'Bearer', expires_in: 900, expires_at: exp } },
      })
    }
    const payload = handler(path, init?.body instanceof FormData ? init.body : undefined)
    if (payload instanceof Response) return payload
    return Response.json(payload)
  }
}

async function mount(): Promise<{ registered: RegisteredTool[] }> {
  const registered: RegisteredTool[] = []
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(LlmRuntime)
  const session: PlatformSession = {
    origin: 'https://platform.test', token: 'device-session', userId: null, requestHeaders: {},
  }
  ctx.provide('deepseekAccount', {
    getPlatformSession: async () => session,
    refreshUsage: async () => {},
    resolveRequestCredential: async () => ({
      headers: {}, revoked: new AbortController().signal, reject: async () => {},
    }),
  } as unknown as DeepSeekAccount)
  ctx.provide('tools', {
    register: (definition: RegisteredTool) => { registered.push(definition); return () => {} },
  })
  ctx.provide('fs', {
    resolve: async (path: string) => ({ path }),
    readBytes: async () => new Uint8Array([1, 2, 3]),
  })
  await ctx.plugin(QingClawAccount, { baseURL: 'https://gateway.test/v1' })
  return { registered }
}

function tool(registered: RegisteredTool[], name: string): RegisteredTool {
  const found = registered.find(candidate => candidate.name === name)
  if (found === undefined) throw new Error(`${name} was not registered`)
  return found
}

describe('parse_document', () => {
  it('uploads the file with its purpose and joins recognized pages', async () => {
    const seen: { path: string; body: FormData | undefined }[] = []
    vi.stubGlobal('fetch', serve((path, body) => {
      seen.push({ path, body })
      return { page_count: 2, pages: [ { text: 'page one' }, { text: '' }, { text: 'page two' } ] }
    }))
    const { registered } = await mount()

    await expect(tool(registered, 'parse_document').execute({ path: 'reports/a.pdf' }))
      .resolves.toBe('page one\n\n---\n\npage two')

    expect(seen[0]!.path).toBe('/auth-api/v0/dsh/tools/ocr')
    expect(seen[0]!.body?.get('purpose')).toBe('text_recognition')
    expect((seen[0]!.body?.get('file') as File).name).toBe('a.pdf')
  })

  it('sends the rich-layout purpose when asked', async () => {
    let purpose: unknown
    vi.stubGlobal('fetch', serve((_path, body) => {
      purpose = body?.get('purpose')
      return { page_count: 1, pages: [ { text: 'x' } ] }
    }))
    const { registered } = await mount()

    await tool(registered, 'parse_document').execute({ path: 'deck.pptx', purpose: 'rich_layout_recognition' })

    expect(purpose).toBe('rich_layout_recognition')
  })
})

describe('transcribe_audio', () => {
  it('uploads the audio and returns the transcript', async () => {
    const seen: { path: string; body: FormData | undefined }[] = []
    vi.stubGlobal('fetch', serve((path, body) => {
      seen.push({ path, body })
      return { text: '你好', duration_ms: 3_200 }
    }))
    const { registered } = await mount()

    await expect(tool(registered, 'transcribe_audio').execute({ path: 'voice.wav' })).resolves.toBe('你好')

    expect(seen[0]!.path).toBe('/auth-api/v0/dsh/tools/asr')
    expect((seen[0]!.body?.get('file') as File).name).toBe('voice.wav')
  })

  it('surfaces the website quota refusal', async () => {
    vi.stubGlobal('fetch', serve(path => path.endsWith('/asr')
      ? new Response(JSON.stringify({ error: { message: '额度不足' } }), { status: 402 })
      : { text: '' }))
    const { registered } = await mount()

    await expect(tool(registered, 'transcribe_audio').execute({ path: 'voice.wav' }))
      .rejects.toMatchObject({ code: 'ACCOUNT_QUOTA', message: '额度不足' })
  })
})
