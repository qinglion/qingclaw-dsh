/** Document recognition and speech transcription tools: upload, mapping, and failures. */
import { Buffer } from 'node:buffer'
import { posix } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { PlatformSession } from '@deepseek-ai/dsh-deepseek-account'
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
  execute(args: unknown, exec?: { agent?: object; signal?: AbortSignal }): Promise<unknown>
}

function jwt(): string {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url')
  return `${encode({ alg: 'RS256' })}.${encode({ exp: Math.floor(Date.now() / 1_000) + 900 })}.sig`
}

function serve(handler: (url: string, body: FormData) => unknown): typeof fetch {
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
    const payload = handler(request.url, await request.formData())
    if (payload instanceof Response) return payload
    return Response.json(payload)
  }
}

async function mount({
  sourceText = '%PDF-1.4 synthetic document', catalogURL, readOnly,
}: { sourceText?: string; catalogURL?: string; readOnly?: boolean } = {}) {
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
  })
  ctx.provide('tools', {
    register: (definition: RegisteredTool) => { registered.push(definition); return () => {} },
  })
  await ctx.plugin(QingClawAccount, {
    baseURL: 'https://gateway.test/v1',
    ...(catalogURL === undefined ? {} : { catalogURL }),
  })
  // Session services can become available after the account plugin has registered its tools.
  const ensure = vi.fn(async () => '/session/book')
  ctx.provide('workingDirectory', { ensure })
  const resolve = vi.fn(async (path: string, options?: { cwd?: string; signal?: AbortSignal }) => {
    const displayPath = posix.resolve(options?.cwd ?? '/default', path)
    return { displayPath, targetKey: displayPath }
  })
  const readBytes = vi.fn(async () => Buffer.from(sourceText))
  const stat = vi.fn(async (_target: { targetKey: string }): Promise<{ type: 'file' } | undefined> => undefined)
  const writeText = vi.fn(async (_target: { displayPath: string }, _content: string, _intent: object) => ({
    operation: 'create', version: '1',
  }))
  ctx.provide('fs', { resolve, readBytes, stat, writeText, sandboxMode: readOnly ? 'read-only' : undefined })
  if (readOnly) ctx.provide('sandboxPolicy', { resolve: () => ({ mode: 'read-only' }) })
  return { registered, resolve, ensure, stat, writeText }
}

function tool(registered: RegisteredTool[], name: string): RegisteredTool {
  const found = registered.find(candidate => candidate.name === name)
  if (found === undefined) throw new Error(`${name} was not registered`)
  return found
}

describe('parse_document', () => {
  it('reads from the active session, uploads the file to the account website and joins recognized pages', async () => {
    const seen: { url: string; body: FormData }[] = []
    vi.stubGlobal('fetch', serve((url, body) => {
      seen.push({ url, body })
      return { page_count: 2, pages: [ { text: 'page one' }, { text: '' }, { text: 'page two' } ] }
    }))
    const source = '%PDF-1.4 synthetic report'
    const { registered, resolve, ensure } = await mount({
      sourceText: source, catalogURL: 'https://platform.test/auth-api/v0/dsh/models',
    })
    const agent = { id: 'agent-a' }
    const signal = new AbortController().signal

    await expect(tool(registered, 'parse_document').execute({ path: 'reports/a.pdf' }, { agent, signal }))
      .resolves.toBe('page one\n\n---\n\npage two')

    expect(ensure).toHaveBeenCalledWith(agent, signal)
    expect(resolve).toHaveBeenCalledWith('reports/a.pdf', { cwd: '/session/book', signal })
    expect(seen[0]!.url).toBe('https://platform.test/auth-api/v0/dsh/tools/ocr')
    expect(seen[0]!.body.get('purpose')).toBe('text_recognition')
    const file = seen[0]!.body.get('file') as File
    expect(file.name).toBe('a.pdf')
    expect(Buffer.from(await file.arrayBuffer()).equals(Buffer.from(source))).toBe(true)
  })

  it('sends the rich-layout purpose when asked', async () => {
    let purpose: unknown
    vi.stubGlobal('fetch', serve((_path, body) => {
      purpose = body.get('purpose')
      return { page_count: 1, pages: [ { text: 'x' } ] }
    }))
    const { registered } = await mount()

    await tool(registered, 'parse_document').execute({ path: 'deck.pptx', purpose: 'rich_layout_recognition' })

    expect(purpose).toBe('rich_layout_recognition')
  })

  it('stores every recognized page and returns a short receipt while inline output remains bounded', async () => {
    const text = '甲'.repeat(200_001)
    const result = {
      page_count: 3,
      pages: [
        { index: 0, text, finish_reason: 'stop' },
        { index: 1, text: '', finish_reason: 'stop' },
        { index: 2, text: '书末', finish_reason: 'stop' },
      ],
      usage: { output_tokens: 84_200 },
    }
    vi.stubGlobal('fetch', serve(() => result))
    const { registered, writeText } = await mount()
    const parse = tool(registered, 'parse_document')
    const exec = { agent: { id: 'agent-a' }, signal: new AbortController().signal }
    await expect(parse.execute({ path: 'book.pdf' }, exec)).resolves.toBe(text.slice(0, 200_000))
    expect(writeText).not.toHaveBeenCalled()

    const receipt = await parse.execute({ path: 'book.pdf', output_path: 'book.json' }, exec)
    expect(writeText).toHaveBeenCalledTimes(1)
    const [target, saved, intent] = writeText.mock.calls[0]!
    expect(target.displayPath).toBe('/session/book/book.json')
    expect(intent).toEqual({ kind: 'createIfAbsent' })
    expect(JSON.parse(saved)).toEqual(result)
    expect(typeof receipt).toBe('string')
    expect(JSON.parse(String(receipt))).toMatchObject({ page_count: 3, output_path: expect.stringMatching(/book\.json$/u) })
    expect(String(receipt).length).toBeLessThan(300)
  })

  it.each([
    ['missing page', { page_count: 2, pages: [{ index: 0, text: 'a', finish_reason: 'stop' }] }],
    ['skipped index', { page_count: 1, pages: [{ index: 1, text: 'a', finish_reason: 'stop' }] }],
    ['truncated page', { page_count: 1, pages: [{ index: 0, text: 'a', finish_reason: 'length' }] }],
    ['missing text', { page_count: 1, pages: [{ index: 0, finish_reason: 'stop' }] }],
    ['unreported status', { page_count: 1, pages: [{ index: 0, text: 'a' }] }],
    ['empty document', { page_count: 0, pages: [] }],
  ])('rejects a %s without writing a partial book', async (_name, response) => {
    vi.stubGlobal('fetch', serve(() => response))
    const { registered, writeText } = await mount()

    await expect(tool(registered, 'parse_document').execute({ path: 'book.pdf', output_path: 'book.json' }))
      .rejects.toMatchObject({ code: 'INVALID_RESPONSE' })
    expect(writeText).not.toHaveBeenCalled()
  })

  it('rejects a read-only session before charging for OCR output', async () => {
    const request = vi.fn(serve(() => ({})))
    vi.stubGlobal('fetch', request)
    const { registered, writeText } = await mount({ readOnly: true })

    await expect(tool(registered, 'parse_document').execute({ path: 'book.pdf', output_path: 'book.json' }))
      .rejects.toThrow('The session is read-only')
    expect(request).not.toHaveBeenCalled()
    expect(writeText).not.toHaveBeenCalled()
  })

  it('propagates a failed output write after recognition', async () => {
    vi.stubGlobal('fetch', serve(() => ({
      page_count: 1, pages: [{ index: 0, text: 'complete', finish_reason: 'stop' }],
    })))
    const { registered, writeText } = await mount()
    const failure = new Error('output destination unavailable')
    writeText.mockRejectedValueOnce(failure)

    await expect(tool(registered, 'parse_document').execute({ path: 'book.pdf', output_path: 'book.json' }))
      .rejects.toBe(failure)
    expect(writeText).toHaveBeenCalledOnce()
  })

  it.each(['./book.pdf', 'existing.json'])('preserves %s before requesting paid recognition', async (outputPath) => {
    const request = vi.fn(serve(() => ({})))
    vi.stubGlobal('fetch', request)
    const { registered, stat, writeText } = await mount()
    if (outputPath === 'existing.json') stat.mockResolvedValue({ type: 'file' })

    await expect(tool(registered, 'parse_document').execute({ path: 'book.pdf', output_path: outputPath }))
      .rejects.toMatchObject({ code: 'MEDIA_ARGUMENT_INVALID' })
    expect(request).not.toHaveBeenCalled()
    expect(writeText).not.toHaveBeenCalled()
  })
})

describe('transcribe_audio', () => {
  it('uploads audio to the account website without a configured catalog URL and returns the transcript', async () => {
    const seen: { url: string; body: FormData }[] = []
    vi.stubGlobal('fetch', serve((url, body) => {
      seen.push({ url, body })
      return { text: '你好', duration_ms: 3_200 }
    }))
    const source = 'RIFF synthetic WAVE fixture'
    const { registered } = await mount({ sourceText: source })

    await expect(tool(registered, 'transcribe_audio').execute({ path: 'voice.wav' })).resolves.toBe('你好')

    expect(seen[0]!.url).toBe('https://platform.test/auth-api/v0/dsh/tools/asr')
    const file = seen[0]!.body.get('file') as File
    expect(file.name).toBe('voice.wav')
    expect(Buffer.from(await file.arrayBuffer()).equals(Buffer.from(source))).toBe(true)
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
