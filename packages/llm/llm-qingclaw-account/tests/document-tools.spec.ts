/** Document recognition and speech transcription tools: upload, mapping, and failures. */
import { Buffer } from 'node:buffer'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, posix } from 'node:path'
import type { ProfileContext } from '@deepseek-ai/dsh-app-boot'
import { Context } from '@deepseek-ai/cordis'
import type { PlatformSession } from '@deepseek-ai/dsh-deepseek-account'
import type { ToolExecution } from '@deepseek-ai/dsh-tools'
import { LlmRuntime } from '@deepseek-ai/dsh-llm'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import * as QingClawAccount from '../src/index.ts'
import * as localDocument from '../src/local-document.ts'
import { readPdfText, selectPdfPages } from '../src/local-pdf.ts'
import * as macOcr from '../src/mac-document-ocr.ts'
import * as windowsOcr from '../src/windows-document-ocr.ts'
import { annotatedPdf, textPdf } from './annotated-pdf.ts'

const contexts: Context[] = []
const profiles: string[] = []

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  for (const dir of profiles.splice(0)) await rm(dir, { recursive: true, force: true })
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

interface RegisteredTool {
  readonly name: string
  execute(args: unknown, exec?: { agent?: object; signal?: AbortSignal; callId?: string }): Promise<unknown>
}

function serve(handler: (url: string, body: FormData) => unknown): typeof fetch {
  return async (input, init) => {
    const request = new Request(input, init)
    const path = new URL(request.url).pathname
    if (path === '/auth-api/v0/dsh/model_key') {
      expect(new URL(request.url).origin).toBe('https://platform.test')
      expect(request.headers.get('x-dsh-auth-token')).toBe('device-session')
      return Response.json({ code: 0, data: { biz_code: 0, biz_data: { direct_tools: true, api_key: 'gateway-key' } } })
    }
    expect(new URL(request.url).origin).toBe('https://gateway.test')
    expect(request.headers.get('authorization')).toBe('Bearer gateway-key')
    expect(request.headers.has('x-dsh-auth-token')).toBe(false)
    expect(request.redirect).toBe('error')
    const payload = await handler(request.url, await request.formData())
    if (payload instanceof Response) return payload
    return Response.json(payload)
  }
}

async function mount({
  sourceText = '%PDF-1.4 synthetic document', profileDir, catalogURL, readOnly, ocrDiagnostics = false, ocrCloudTimeoutMs = 90_000,
}: {
  sourceText?: string
  profileDir?: string
  catalogURL?: string
  readOnly?: boolean
  ocrDiagnostics?: boolean
  ocrCloudTimeoutMs?: number
} = {}) {
  const registered: RegisteredTool[] = []
  const ctx = new Context()
  contexts.push(ctx)
  if (profileDir) ctx.provide('profileContext', { name: 'desktop', dir: profileDir })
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
    baseURL: 'https://gateway.test/v1', ocrDiagnostics, ocrCloudTimeoutMs,
    ...(catalogURL === undefined ? {} : { catalogURL }),
  })
  // Session services can become available after the account plugin has registered its tools.
  const ensure = vi.fn(async () => '/session/book')
  ctx.provide('workingDirectory', { ensure })
  const resolve = vi.fn(async (path: string, options?: { cwd?: string; signal?: AbortSignal }) => {
    const displayPath = posix.resolve(options?.cwd ?? '/default', path)
    return { displayPath, targetKey: displayPath }
  })
  const readBytes = vi.fn(async (): Promise<Uint8Array> => Buffer.from(sourceText))
  const stat = vi.fn(async (_target: { targetKey: string }): Promise<{ type: 'file'; size?: number; version?: string } | undefined> => undefined)
  const readByteRange = vi.fn(async (_target: object, _range: { offset: number; length: number }) => new Uint8Array(0))
  const writeText = vi.fn(async (_target: { displayPath: string }, _content: string, _intent: object) => ({
    operation: 'create', version: '1',
  }))
  ctx.provide('fs', { resolve, readBytes, readByteRange, stat, writeText, sandboxMode: readOnly ? 'read-only' : undefined })
  if (readOnly) ctx.provide('sandboxPolicy', { resolve: () => ({ mode: 'read-only' }) })
  return { registered, resolve, ensure, stat, writeText, readBytes, readByteRange, ctx, session }
}

function tool(registered: RegisteredTool[], name: string): RegisteredTool {
  const found = registered.find(candidate => candidate.name === name)
  if (found === undefined) throw new Error(`${name} was not registered`)
  return found
}

function mixedLocalResult() {
  return vi.spyOn(localDocument, 'readLocalDocument').mockResolvedValue({
    page_count: 4,
    pages: [
      { index: 0, text: 'Local text', source: 'text_layer', finish_reason: 'stop' },
      { index: 1, text: '', source: 'unresolved', finish_reason: 'unresolved' },
      { index: 2, text: 'Local scan', source: 'local_ocr', finish_reason: 'stop' },
      { index: 3, text: '', source: 'unresolved', finish_reason: 'unresolved' },
    ],
    processing: { text_layer_pages: 1, local_ocr_pages: 1, cloud_ocr_pages: 0, unresolved_pages: [2, 4] },
  })
}

describe('PDF orders after media discovery', () => {
  async function discover(response: Response, mixed = false) {
    const upload = vi.fn(() => ({ page_count: 1, pages: [{ index: 0, text: 'recognized', finish_reason: 'stop' }] }))
    const grant = serve(upload)
    const query = vi.fn(async () => response)
    vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
      if (typeof init?.body === 'string' && init.body.includes('capabilities')) return query()
      if (new Headers(init?.headers).get('x-dsh-auth-token') === 'next-login') {
        return Promise.resolve(Response.json({ code: 0, data: { biz_code: 0, biz_data: { direct_tools: true, api_key: 'gateway-key' } } }))
      }
      return grant(input, init)
    })
    const { registered, ctx, session, stat } = await mount({ sourceText: textPdf(mixed ? ['a', 'b', 'c', 'd'] : ['local page']) })
    const agent = { session: { id: 'pdf-reopen', header: { isSeeded: false } } } as NonNullable<ToolExecution['agent']>
    const exec = { agent, signal: new AbortController().signal }
    await ctx.serial('agent/created', { ...exec, source: 'startup' })
    expect(query).toHaveBeenCalledOnce()
    stat.mockImplementation(async file => file.targetKey.endsWith('.pdf') ? { type: 'file', version: 'v1' } : undefined)
    return { parse: tool(registered, 'parse_document'), exec, session, ctx, query, upload }
  }

  it('pauses paid reads when discovery fails and keeps local text available without another query', async () => {
    const { parse, exec, query, upload } = await discover(new Response(null, { status: 404 }))
    const path = 'sample.pdf'
    await expect(parse.execute({ path, source: 'cloud' }, exec)).rejects.toThrow('核对')
    const preview = String(await parse.execute({ path }, exec))
    expect(preview).toContain('local page')
    expect(preview).toContain('未上传')
    expect(preview).not.toContain('核对订单')
    expect(String(await parse.execute({ path, source: 'local' }, exec))).toContain('local page')
    expect(upload).not.toHaveBeenCalled()
    expect(query).toHaveBeenCalledOnce()
  })

  it('does not silently use a previous cloud offset during a local fallback', async () => {
    const { parse, exec, upload } = await discover(new Response(null, { status: 404 }))
    const args = { path: 'input.pdf', start_page: 1, start_offset: 2 }
    await expect(parse.execute(args, exec)).rejects.toThrow('start_offset')
    await expect(parse.execute({ ...args, start_page_version: '0000000000000000' }, exec)).rejects.toThrow('text before start_offset')
    expect(String(await parse.execute({ ...args, source: 'local' }, exec))).toContain('cal page')
    expect(upload).not.toHaveBeenCalled()
  })

  it.each([true, false])('explains the local fallback in an export receipt with unresolved pages: %s', async (partial) => {
    const { parse, exec, upload } = await discover(new Response(null, { status: 404 }), partial)
    if (partial) mixedLocalResult()
    const value = await parse.execute({ path: 'sample.pdf', output_path: 'result.json', allow_partial: true }, exec)
    const receipt: unknown = JSON.parse(String(value))
    expect(receipt).toMatchObject({ partial, processing: { cloud_ocr_pages: 0 } })
    expect(receipt).toHaveProperty('processing.cloud_ocr_notice', expect.stringContaining('未上传'))
    expect(String(value).includes('核对订单')).toBe(partial)
    expect(receipt).not.toHaveProperty('processing.pdf_order_check_pages')
    expect(upload).not.toHaveBeenCalled()
  })

  it.each(['unsupported', 'omitted'])('uses confirmed legacy OCR when the capability is %s', async (mode) => {
    const response = mode === 'unsupported'
      ? Response.json({ error: { code: 'unsupported_model' } }, { status: 400 })
      : Response.json({ schema_version: 1, models: [], tools: {} })
    const { parse, exec, upload } = await discover(response)
    const args = { path: 'sample.pdf', source: 'cloud' }
    expect(String(await parse.execute(args, exec))).toContain('recognized')
    expect(String(await parse.execute(args, exec))).toContain('recognized')
    expect(upload).toHaveBeenCalledOnce()
  })

  it.each(['switch', 'logout'])('rejects a stale declaration after a login %s', async (change) => {
    const ocr = { model: 'ocr', version: 'v1', formats: ['pdf'], max_bytes: 4096 }
    const { parse, exec, ctx, session, upload } = await discover(Response.json({ schema_version: 1, models: [], tools: { ocr } }))
    if (change === 'switch') Object.assign(session, { token: 'next-login' })
    else ctx.emit('deepseek-account/signed-out')
    await expect(parse.execute({ path: 'sample.pdf', source: 'cloud' }, exec)).rejects.toThrow('核对')
    expect(upload).not.toHaveBeenCalled()
  })
})

describe('parse_document', () => {
  it('saves unresolved PDF pages with original indexes and warnings only on explicit request', async () => {
    const sourceText = textPdf(['a', 'b', 'c', 'd', 'e'])
    const { registered, stat, writeText } = await mount({ sourceText })
    stat.mockImplementation(async target => target.targetKey.endsWith('.pdf') ? { type: 'file', version: 'v1' } : undefined)
    const parse = tool(registered, 'parse_document')
    const args = { path: 'scan.pdf', source: 'local', pages: [5, 1, 3], output_path: 'review.json' }
    const pages = [
      { index: 0, text: 'a', source: 'text_layer', finish_reason: 'stop' },
      {
        index: 2, text: 'uncertain', text_layer: 'c', source: 'local_ocr', finish_reason: 'review',
        confidence: 0.3, quality: 'review', quality_reason: 'low_confidence',
      },
      { index: 4, text: '', source: 'unresolved', finish_reason: 'unresolved' },
    ] as const
    vi.spyOn(localDocument, 'readLocalDocument').mockResolvedValue({
      page_count: 3, pages: [...pages],
      processing: { text_layer_pages: 1, local_ocr_pages: 1, cloud_ocr_pages: 0, unresolved_pages: [3, 5], review_pages: [3] },
    })
    await expect(parse.execute(args)).rejects.toMatchObject({ code: 'INVALID_RESPONSE' })
    await expect(parse.execute({ ...args, allow_partial: false })).rejects.toMatchObject({ code: 'INVALID_RESPONSE' })
    expect(writeText).not.toHaveBeenCalled()
    const receipt = await parse.execute({ ...args, allow_partial: true })
    const summary = {
      partial: true, page_count: 3, source_page_count: 5,
      processing: { selected_pages: [1, 3, 5], unresolved_pages: [3, 5], review_pages: [3] },
    }
    expect(JSON.parse(String(receipt))).toMatchObject({ ...summary, output_path: '/default/review.json' })
    expect(writeText).toHaveBeenCalledOnce()
    expect(writeText.mock.calls[0]![2]).toEqual({ kind: 'createIfAbsent' })
    expect(JSON.parse(writeText.mock.calls[0]![1])).toMatchObject({ ...summary, pages })
  })

  it('marks a completed selection as complete only in the opted-in format and reuses the same pages', async () => {
    const { registered, stat, writeText } = await mount({ sourceText: textPdf(['a', 'b']) })
    stat.mockImplementation(async target => target.targetKey.endsWith('.pdf') ? { type: 'file', version: 'v1' } : undefined)
    const parse = tool(registered, 'parse_document')
    const args = { path: 'book.pdf', source: 'local', pages: [2] }
    const exec = { agent: {} }
    const strict = await parse.execute({ ...args, output_path: 'full.json' }, exec)
    expect(JSON.parse(String(strict))).not.toHaveProperty('partial')
    expect(JSON.parse(writeText.mock.calls[0]![1])).not.toHaveProperty('partial')
    const receipt = await parse.execute({ ...args, allow_partial: true, output_path: 'review.json' }, exec)
    const expected = { partial: false, source_page_count: 2, processing: { cached_pages: [2], unresolved_pages: [] } }
    expect(JSON.parse(String(receipt))).toMatchObject(expected)
    expect(JSON.parse(writeText.mock.calls[1]![1])).toMatchObject(expected)
  })

  it('stops an opted-in export if the original PDF changes or the operation is cancelled', async () => {
    const { registered, stat, writeText } = await mount({ sourceText: textPdf(['a']) })
    const parse = tool(registered, 'parse_document')
    const args = { path: 'book.pdf', source: 'local', allow_partial: true, output_path: 'review.json' }
    stat.mockResolvedValueOnce(undefined).mockResolvedValueOnce({ type: 'file', version: 'a' })
      .mockResolvedValue({ type: 'file', version: 'b' })
    await expect(parse.execute(args)).rejects.toThrow('PDF changed')
    stat.mockResolvedValueOnce(undefined)
    await expect(parse.execute(args, { signal: AbortSignal.abort() })).rejects.toMatchObject({ name: 'AbortError' })
    expect(writeText).not.toHaveBeenCalled()
  })

  it.each(['switch', 'sign-out'] as const)('stops an OCR export on a login %s during the final PDF check', async (change) => {
    const upload = vi.fn(() => ({ page_count: 1, pages: [{ index: 0, text: 'first account', finish_reason: 'stop' }] }))
    vi.stubGlobal('fetch', serve(upload))
    const { registered, stat, writeText, session, ctx } = await mount({ sourceText: textPdf(['one']) })
    stat.mockImplementation(async (target) => {
      if (!target.targetKey.endsWith('.pdf')) return
      if (upload.mock.calls.length) {
        if (change === 'switch') Object.assign(session, { token: 'new-login' })
        else ctx.emit('deepseek-account/signed-out')
      }
      return { type: 'file', version: 'v1' }
    })
    await expect(tool(registered, 'parse_document').execute({
      path: 'book.pdf', source: 'cloud', allow_partial: true, output_path: 'review.json',
    })).rejects.toMatchObject({ code: 'ABORTED' })
    expect(upload).toHaveBeenCalledOnce()
    expect(writeText).not.toHaveBeenCalled()
  })

  it('keeps the original OCR receipt when the login changes during a successful write', async () => {
    const upload = vi.fn(() => ({ page_count: 1, pages: [{ index: 0, text: 'first account', finish_reason: 'stop' }] }))
    vi.stubGlobal('fetch', serve(upload))
    const { registered, stat, writeText, ctx } = await mount({ sourceText: textPdf(['one']) })
    stat.mockImplementation(async target => target.targetKey.endsWith('.pdf') ? { type: 'file', version: 'v1' } : undefined)
    writeText.mockImplementationOnce(async () => {
      ctx.emit('deepseek-account/signed-out')
      return { operation: 'create', version: '1' }
    })
    const receipt = await tool(registered, 'parse_document').execute({
      path: 'book.pdf', source: 'cloud', allow_partial: true, output_path: 'review.json',
    })
    expect(JSON.parse(String(receipt))).toMatchObject({ output_path: '/default/review.json', partial: false })
    expect(String(receipt)).not.toContain('first account')
    expect(upload).toHaveBeenCalledOnce()
    expect(writeText).toHaveBeenCalledOnce()
  })

  it('reads a noncontiguous PDF range in source order and saves original indexes with a selected-page receipt', async () => {
    const sourceText = textPdf(['one', 'two', 'three', 'four'])
    const { registered, writeText } = await mount({ sourceText })
    const read = tool(registered, 'parse_document')
    const args = { path: 'test.pdf', source: 'local', pages: [4, 2] }
    const exec = { agent: {} }
    const preview = String(await read.execute(args, exec))
    expect(preview).toContain('Page 2\ntwo\n\nPage 4\nfour')
    expect(preview).not.toContain('Page 1')
    const receipt = await read.execute({ ...args, output_path: 'part.json' }, exec)
    expect(JSON.parse(String(receipt))).toMatchObject({
      page_count: 2, source_page_count: 4, processing: { selected_pages: [2, 4], cached_pages: [2, 4] },
    })
    expect(JSON.parse(writeText.mock.calls[0]![1])).toMatchObject({ pages: [{ index: 1, text: 'two' }, { index: 3, text: 'four' }] })
  })

  it('sends only requested pages and reuses overlapping pages after checking the source file again', async () => {
    const payloads: File[] = []
    vi.stubGlobal('fetch', serve((_url, body) => {
      payloads.push(body.get('file') as File)
      const count = payloads.length === 1 ? 2 : 1
      return { page_count: count, pages: Array.from({ length: count }, (_, index) => ({
        index, text: 'cloud ' + String(payloads.length) + '-' + String(index), finish_reason: 'stop',
      })) }
    }))
    const { registered, readBytes, ctx } = await mount({ sourceText: textPdf(['first', 'second', 'third']) })
    const parse = tool(registered, 'parse_document')
    const exec = { agent: {} }
    const args = { source: 'cloud', path: 'input.pdf' }
    await parse.execute({ ...args, pages: [3, 1] }, exec)
    const preview = String(await parse.execute({ ...args, pages: [2, 3] }, exec))
    expect(preview).toContain('Page 2\ncloud 2-0\n\nPage 3\ncloud 1-1')
    expect(JSON.parse(preview.split('\n')[0]!)).toMatchObject({ cloud_ocr_pages: 1, cached_pages: [3] })
    expect(String(await parse.execute(args, exec))).toContain('"cached_pages":[1,2,3]')
    expect(readBytes).toHaveBeenCalledTimes(3)
    expect(payloads).toHaveLength(2)
    const markers = async (file: File) => (await readPdfText(new Uint8Array(await file.arrayBuffer()))).map(p => p.text)
    expect(await markers(payloads[0]!)).toEqual(['first', 'third'])
    expect(await markers(payloads[1]!)).toEqual(['second'])
    readBytes.mockRejectedValueOnce(new Error('permission revoked'))
    await expect(parse.execute(args, exec)).rejects.toThrow('permission revoked')
    ctx.emit('deepseek-account/signed-out')
    await parse.execute({ ...args, pages: [1] }, exec)
    expect(payloads).toHaveLength(3)
  }, 30_000)

  it('isolates automatic OCR to the original page selected even when that entire selection is unreadable locally', async () => {
    const request = vi.fn(() => ({ page_count: 1, pages: [{ index: 0, text: 'recovered', finish_reason: 'stop' }] }))
    let sent: File | undefined
    vi.stubGlobal('fetch', serve((_url, body) => { sent = body.get('file') as File; return request() }))
    const { registered } = await mount({ sourceText: textPdf(['a', 'b', 'c']) })
    vi.spyOn(localDocument, 'readLocalDocument').mockResolvedValue({
      page_count: 1, pages: [{ index: 2, source: 'unresolved', text: 'header', finish_reason: 'unresolved' }],
      processing: { text_layer_pages: 0, local_ocr_pages: 0, cloud_ocr_pages: 0, unresolved_pages: [3] },
    })
    const preview = await tool(registered, 'parse_document').execute({ path: 'doc.pdf', pages: [3] })
    expect(preview).toContain('Page 3\nheader\nrecovered')
    expect((await readPdfText(new Uint8Array(await sent!.arrayBuffer()))).map(p => p.text)).toEqual(['c'])
  })

  it('does not count a repeated text-layer header as a recovered scan', async () => {
    vi.stubGlobal('fetch', serve(() => ({ page_count: 1, pages: [{ index: 0, text: ' A B ', finish_reason: 'stop' }] })))
    const { registered, writeText } = await mount({ sourceText: textPdf(['AB']) })
    vi.spyOn(localDocument, 'readLocalDocument').mockResolvedValue({
      page_count: 1, pages: [{ index: 0, source: 'unresolved', text: 'AB', finish_reason: 'unresolved' }],
      processing: { text_layer_pages: 0, local_ocr_pages: 0, cloud_ocr_pages: 0, unresolved_pages: [1] },
    })
    const parse = tool(registered, 'parse_document')
    const preview = String(await parse.execute({ path: 'doc.pdf' }))
    expect(JSON.parse(preview.split('\n')[0]!)).toMatchObject({ unresolved_pages: [1], review_pages: [1] })
    expect(preview).toContain('Page 1 [review: only_text_layer]\nAB')
    await expect(parse.execute({ path: 'doc.pdf', output_path: 'corrupt.json' })).rejects.toMatchObject({ code: 'INVALID_RESPONSE' })
    expect(writeText).not.toHaveBeenCalled()
  })

  it('recovers the entire local document when a cloud PDF response silently omits the last page', async () => {
    vi.stubGlobal('fetch', serve(() => ({ page_count: 1, pages: [{ index: 0, text: 'one', finish_reason: 'stop' }] })))
    const { registered } = await mount({ sourceText: textPdf(['one', 'two']) })
    const preview = String(await tool(registered, 'parse_document').execute({ path: 'doc.pdf', source: 'cloud' }))
    expect(JSON.parse(preview.split('\n')[0]!)).toMatchObject({ source_page_count: 2, processed_pages: 2, displayed_pages: 2 })
    expect(preview).toContain('Page 2\ntwo')
    expect(preview).toContain('Cloud page count differs')
  })

  it('coalesces intersecting reads while preserving their individual page order and result scope', async () => {
    const cloud = vi.fn(() => {
      const count = cloud.mock.calls.length === 1 ? 2 : 1
      return { page_count: count, pages: Array.from({ length: count }, (_, index) => ({
        index, text: 'OCR ' + String(cloud.mock.calls.length === 1 ? index + 1 : 3), finish_reason: 'stop',
      })) }
    })
    vi.stubGlobal('fetch', serve(cloud))
    const { registered } = await mount({ sourceText: textPdf(['a', 'b', 'c']) })
    const parse = tool(registered, 'parse_document')
    const exec = { agent: {} }
    const args = { path: 'doc.pdf', source: 'cloud' }
    const [left, right] = await Promise.all([
      parse.execute({ ...args, pages: [1, 2] }, exec),
      parse.execute({ ...args, pages: [2, 3] }, exec),
    ])
    expect(left).toContain('Page 1\nOCR 1\n\nPage 2\nOCR 2')
    expect(right).toContain('Page 2\nOCR 2\n\nPage 3\nOCR 3')
    expect(JSON.parse(String(right).split('\n')[0]!)).toMatchObject({ cloud_ocr_pages: 1, cached_pages: [2] })
    expect(cloud).toHaveBeenCalledTimes(2)
  })

  it('continues from a cursor on a later page without sending earlier pages to OCR on a cache miss', async () => {
    let sent: File | undefined
    vi.stubGlobal('fetch', serve((_url, body) => {
      sent = body.get('file') as File
      return { page_count: 2, pages: [
        { index: 0, text: 'already read and the rest', finish_reason: 'stop' }, { index: 1, text: 'end', finish_reason: 'stop' },
      ] }
    }))
    const { registered } = await mount({ sourceText: textPdf(['private', 'second', 'third']) })
    const preview = String(await tool(registered, 'parse_document').execute({
      path: 'doc.pdf', source: 'cloud', start_page: 2, start_offset: 13,
    }))
    expect(preview).toContain('Page 2\nand the rest\n\nPage 3\nend')
    expect((await readPdfText(new Uint8Array(await sent!.arrayBuffer()))).map(p => p.text)).toEqual(['second', 'third'])
  })

  it('rejects malformed or incomplete page versions before paying for OCR', async () => {
    const { registered } = await mount({ sourceText: textPdf(['first']) })
    const parse = tool(registered, 'parse_document')
    const request = vi.fn()
    vi.stubGlobal('fetch', request)
    const args = { path: 'doc.pdf', source: 'cloud', start_page: 1, start_offset: 2, start_page_version: '0123456789abcdef' }
    for (const bad of [{ start_page: undefined }, { start_offset: undefined }, { start_offset: 0 }, { output_path: 'out.json' },
      ...[null, '', 123, ['0123456789abcdef'], 'abcd', 'x'.repeat(16), '1'.repeat(17)].map(start_page_version => ({ start_page_version }))]) {
      await expect(parse.execute({ ...args, ...bad })).rejects.toMatchObject({ code: 'MEDIA_ARGUMENT_INVALID' })
    }
    expect(request).not.toHaveBeenCalled()
  })

  it.each(['input.pdf', 'input.docx'])('verifies partial previews of %s before allowing more uploads', async (path) => {
    const text = '合同金额'.repeat(2_500)
    const cloud = vi.fn(() => ({ page_count: 2, pages: [
      { index: 0, text: 'first', finish_reason: 'stop' }, { index: 1, text, finish_reason: 'stop' },
    ] }))
    vi.stubGlobal('fetch', serve(cloud))
    const { registered } = await mount({ sourceText: textPdf(['first', 'second']) })
    const parse = tool(registered, 'parse_document')
    const exec = { agent: {} }
    const args = { path, source: 'cloud' }
    const chunk = String(await parse.execute(args, exec))
    const cursor = JSON.parse(chunk.split('\n')[0]!) as { next_page: number; next_offset: number; next_page_version: string }
    expect(cursor.next_page_version).toMatch(/^[a-f0-9]{16}$/u)
    expect(cursor.next_page).toBe(2)
    const resume = { ...args, start_page: cursor.next_page, start_offset: cursor.next_offset, start_page_version: cursor.next_page_version }
    const other = { ...resume, start_page_version: '0000000000000000' }
    await expect(parse.execute(other, exec)).rejects.toThrow('text before start_offset')
    await expect(parse.execute(resume, { agent: {} })).rejects.toThrow('before a possible paid OCR request')
    const rest = String(await parse.execute(resume, exec))
    expect(chunk.split('Page 2\n')[1]! + rest.split('Page 2\n')[1]!).toBe(text)
    expect(cloud).toHaveBeenCalledOnce()
  })

  it('refuses invalid page selections and preview options without paying for a fallback', async () => {
    const request = vi.fn()
    vi.stubGlobal('fetch', request)
    const { registered, readBytes } = await mount({ sourceText: textPdf(['only']) })
    const parse = tool(registered, 'parse_document')
    for (const bad of [{ pages: [] }, { pages: '1' }, { pages: [0] }, { pages: [1, 1] }, { pages: [1.1] }, { pages: [2] },
      { path: 'img.png', pages: [1] }, { start_offset: -1 }, { start_offset: 1, output_path: 'out.json' },
      { start_page: 0 }, { start_page: 2 }, { pages: [1], start_page: 2 }, { start_page: 1, output_path: 'out.json' },
      { allow_partial: true }, { allow_partial: 'true', output_path: 'out.json' },
      { path: 'img.png', allow_partial: true, output_path: 'out.json' },
      { inspect_images: 1 }, { purpose: 'wrong' }]) {
      await expect(parse.execute({ path: 'doc.pdf', source: 'cloud', ...bad })).rejects.toMatchObject({ code: 'MEDIA_ARGUMENT_INVALID' })
    }
    readBytes.mockResolvedValueOnce(Buffer.from('broken PDF'))
    await expect(parse.execute({ path: 'bad.pdf', pages: [1] })).rejects.toThrow('No file was uploaded')
    expect(request).not.toHaveBeenCalled()
  })

  it('returns a cursor at the last visible character and resumes on the same source page without another OCR request', async () => {
    const text = '🦁材料'.repeat(2_000)
    const cloud = vi.fn(() => ({ page_count: 1, pages: [{ index: 0, text, finish_reason: 'stop' }] }))
    vi.stubGlobal('fetch', serve(cloud))
    const { registered } = await mount({ sourceText: textPdf(['first', 'second']) })
    const args = { path: 'test.pdf', source: 'cloud', pages: [2] }
    const parse = tool(registered, 'parse_document')
    const exec = { agent: {} }
    const chunk = String(await parse.execute(args, exec))
    const cursor = JSON.parse(chunk.split('\n')[0]!) as { next_offset: number }
    const first = chunk.split('Page 2\n')[1]!
    expect(cursor).toMatchObject({ truncated: true, next_page: 2, next_offset: first.length })
    expect(first.isWellFormed()).toBe(true)
    const rest = String(await parse.execute({ ...args, start_offset: cursor.next_offset }, exec))
    expect(rest).not.toContain('"truncated"')
    expect(first + rest.split('Page 2\n')[1]!).toBe(text)
    await expect(parse.execute({ ...args, start_offset: 1 }, exec)).rejects.toThrow('splits a character')
    expect(cloud).toHaveBeenCalledOnce()
  })

  it.each(['', '地 '.repeat(200), 'Col1 '.repeat(25)])('keeps unusable paid OCR for review without saving or resubmitting it', async (text) => {
    const response = vi.fn(() => ({ page_count: 1, pages: [{ index: 0, text, finish_reason: 'stop' }] }))
    vi.stubGlobal('fetch', serve(response))
    const { registered, writeText } = await mount()
    const parse = tool(registered, 'parse_document')
    const exec = { agent: {} }
    const args = { path: 'test.pdf', source: 'cloud' }
    const preview = String(await parse.execute(args, exec))
    expect(JSON.parse(preview.split('\n')[0]!)).toMatchObject({ review_pages: [1], unresolved_pages: [1] })
    if (text) {
      expect(preview).not.toContain(text)
      expect(preview).toContain('OCR omitted for review')
    }
    await expect(parse.execute({ ...args, output_path: 'no.json' }, exec)).rejects.toMatchObject({ code: 'INVALID_RESPONSE' })
    const repeated = String(await parse.execute(args, exec))
    expect(JSON.parse(repeated.split('\n')[0]!)).toMatchObject({
      review_pages: [1], unresolved_pages: [1], cached_pages: [1], cloud_ocr_pages: 0,
    })
    expect(response).toHaveBeenCalledOnce()
    expect(writeText).not.toHaveBeenCalled()
  })

  it('reads a PDF text layer locally by default and writes the processing breakdown', async () => {
    const request = vi.fn()
    vi.stubGlobal('fetch', request)
    const sourceText = textPdf(['Offline text'])
    const { registered, writeText } = await mount({ sourceText })
    const parse = tool(registered, 'parse_document')
    const preview = await parse.execute({ path: 'book.pdf' })
    expect(preview).toContain('Offline text')
    expect(preview).toContain('"cloud_ocr_pages":0')
    const receipt = await parse.execute({ path: 'book.pdf', source: 'auto', output_path: 'book.json' })
    expect(JSON.parse(String(receipt))).toMatchObject({ processing: { text_layer_pages: 1, cloud_ocr_pages: 0 } })
    expect(JSON.parse(writeText.mock.calls[0]![1])).toMatchObject({
      pages: [{ index: 0, text: 'Offline text', source: 'text_layer', finish_reason: 'stop' }],
    })
    expect(request).not.toHaveBeenCalled()
  }, 30_000)

  it('keeps unresolved images off the network in explicit local mode', async () => {
    const request = vi.fn()
    vi.stubGlobal('fetch', request)
    vi.spyOn(macOcr, 'recognizeMacPages').mockRejectedValue(new Error('Decoder unavailable'))
    vi.spyOn(windowsOcr, 'recognizeWindowsPages').mockRejectedValue(new Error('Decoder unavailable'))
    const { registered, writeText } = await mount({ sourceText: 'unreadable image bytes' })
    const parse = tool(registered, 'parse_document')
    const summary = '"local_ocr_pages":0,"cloud_ocr_pages":0,"unresolved_pages":[1]'
    await expect(parse.execute({ source: 'local', path: 'unreadable.png' })).resolves.toContain(summary)
    await expect(parse.execute({ source: 'local', path: 'unreadable.png', output_path: 'out.json' })).rejects.toThrow(summary)
    expect(writeText).not.toHaveBeenCalled()
    expect(request).not.toHaveBeenCalled()
  })

  it('keeps unsupported types, local-only Office documents and aborted operations off the network', async () => {
    const request = vi.fn()
    vi.stubGlobal('fetch', request)
    const { registered, writeText } = await mount()
    const parse = tool(registered, 'parse_document')
    await expect(parse.execute({ path: 'book.xyz' })).rejects.toThrow()
    await expect(parse.execute({ path: 'book.pdf', source: 'offline' })).rejects.toThrow()
    await expect(parse.execute({ path: 'book.pdf', source: null })).rejects.toThrow()
    await expect(parse.execute({ source: 'local', path: 'book.docx' })).rejects.toThrow()
    await expect(parse.execute({ source: 'local', path: 'broken.pdf' })).rejects.toThrow()
    const signal = AbortSignal.abort(new Error('user stopped the read'))
    await expect(parse.execute({ path: 'book.pdf' }, { signal })).rejects.toThrow()
    expect(writeText).not.toHaveBeenCalled()
    expect(request).not.toHaveBeenCalled()
  })

  it.each([
    ['image.png', undefined],
    ['damaged.pdf', 'auto'],
    ['report.docx', undefined],
    ['slides.pptx', 'auto'],
  ])('uploads the original %s once when local decoding cannot complete', async (path, source) => {
    vi.spyOn(macOcr, 'recognizeMacPages').mockRejectedValue(new Error('Image could not be decoded'))
    vi.spyOn(windowsOcr, 'recognizeWindowsPages').mockRejectedValue(new Error('Image could not be decoded'))
    const sourceText = 'These bytes were read successfully but the local parser cannot decode them.'
    const cloud = vi.fn((_url: string, _body: FormData) => ({
      page_count: 1, pages: [{ index: 0, text: 'From cloud', finish_reason: 'stop' }],
    }))
    vi.stubGlobal('fetch', serve(cloud))
    const { registered, writeText } = await mount({ sourceText })
    await tool(registered, 'parse_document').execute({ path, ...(source === undefined ? {} : { source }), output_path: 'out.json' })
    expect(cloud).toHaveBeenCalledOnce()
    const file = cloud.mock.calls[0]![1].get('file') as File
    expect(await file.text()).toBe(sourceText)
    expect(JSON.parse(writeText.mock.calls[0]![1])).toMatchObject({
      page_count: 1, pages: [{ index: 0, text: 'From cloud' }], processing: { cloud_ocr_pages: 1, unresolved_pages: [] },
    })
  })

  it('uploads only unresolved PDF pages and restores cloud page indexes to the original page order', async () => {
    mixedLocalResult()
    const cloud = vi.fn((_url: string, _body: FormData) => ({
      page_count: 2, pages: [
        { index: 0, text: 'Recovered second page', finish_reason: 'stop' },
        { index: 1, text: 'Recovered fourth page', finish_reason: 'stop' },
      ],
    }))
    vi.stubGlobal('fetch', serve(cloud))
    const sourceText = textPdf(['First', 'Second', 'Third', 'Fourth'])
    const { registered, writeText } = await mount({ sourceText })
    await tool(registered, 'parse_document').execute({ path: 'book.pdf', output_path: 'out.json' })
    expect(cloud).toHaveBeenCalledOnce()
    const uploaded = cloud.mock.calls[0]![1].get('file') as File
    const subset = await readPdfText(new Uint8Array(await uploaded.arrayBuffer()))
    expect(subset.map(page => page.text)).toEqual(['Second', 'Fourth'])
    expect(JSON.parse(writeText.mock.calls[0]![1])).toMatchObject({
      page_count: 4, processing: { text_layer_pages: 1, local_ocr_pages: 1, cloud_ocr_pages: 2, unresolved_pages: [] },
      pages: [
        { index: 0, text: 'Local text', source: 'text_layer' },
        { index: 1, text: 'Recovered second page', finish_reason: 'stop' },
        { index: 2, text: 'Local scan', source: 'local_ocr' },
        { index: 3, text: 'Recovered fourth page', finish_reason: 'stop' },
      ],
    })
  }, 30_000)

  it.each([
    ['quota error', new Response('{"error":{"message":"quota exhausted"}}', { status: 402 })],
    ['wrong subset length', { page_count: 1, pages: [{ index: 0, text: 'Only one page', finish_reason: 'stop' }] }],
    ['mismatched order', { page_count: 2, pages: [
      { index: 1, text: 'Unverified', finish_reason: 'stop' }, { index: 0, text: 'Other', finish_reason: 'stop' },
    ] }],
    ['truncation', { page_count: 2, pages: [
      { index: 0, text: 'Finished', finish_reason: 'stop' }, { index: 1, text: 'Incomplete', finish_reason: 'length' },
    ] }],
  ])('does not write a complete document after a cloud subset %s', async (_name, response) => {
    mixedLocalResult()
    const cloud = vi.fn(() => response)
    vi.stubGlobal('fetch', serve(cloud))
    const { registered, writeText } = await mount({ sourceText: textPdf(['First', 'Second', 'Third', 'Fourth']) })
    await expect(tool(registered, 'parse_document').execute({ path: 'mixed.pdf', source: 'auto', output_path: 'out.json' }))
      .rejects.toThrow()
    expect(cloud).toHaveBeenCalledOnce()
    expect(writeText).not.toHaveBeenCalled()
  })

  it('retains local text and the failed pages in a mixed preview when cloud OCR is unavailable', async () => {
    mixedLocalResult()
    vi.stubGlobal('fetch', serve(() => new Response('{"error":{"message":"quota exhausted"}}', { status: 402 })))
    const { registered, writeText } = await mount({ sourceText: textPdf(['First', 'Second', 'Third', 'Fourth']) })
    const preview = String(await tool(registered, 'parse_document').execute({ path: 'mixed.pdf' }))
    expect(preview).toContain('Local text')
    expect(preview).toContain('Local scan')
    expect(preview).toContain('quota exhausted')
    expect(JSON.parse(preview.split('\n')[0]!)).toMatchObject({
      text_layer_pages: 1, local_ocr_pages: 1, unresolved_pages: [2, 4],
    })
    expect(writeText).not.toHaveBeenCalled()
  })

  it('propagates the cloud error when neither reader can recover any text', async () => {
    vi.stubGlobal('fetch', serve(() => new Response('{"error":{"message":"account quota exhausted"}}', { status: 402 })))
    const { registered, writeText } = await mount({ sourceText: 'broken PDF' })
    await expect(tool(registered, 'parse_document').execute({ path: 'broken.pdf' }))
      .rejects.toMatchObject({ code: 'ACCOUNT_QUOTA', message: 'account quota exhausted' })
    expect(writeText).not.toHaveBeenCalled()
  })

  it('falls back to a readable local PDF after cloud-preferred processing fails', async () => {
    const cloud = vi.fn(() => new Response('{"error":{"message":"provider unavailable"}}', { status: 503 }))
    const local = vi.spyOn(localDocument, 'readLocalDocument')
    vi.stubGlobal('fetch', serve(cloud))
    const { registered } = await mount({ sourceText: textPdf(['Recover locally']) })
    const preview = await tool(registered, 'parse_document').execute({ path: 'book.pdf', source: 'cloud' })
    expect(preview).toContain('Recover locally')
    expect(cloud).toHaveBeenCalledOnce()
    expect(local).toHaveBeenCalledOnce()
    expect(cloud.mock.invocationCallOrder[0]!).toBeLessThan(local.mock.invocationCallOrder[0]!)
  })

  it('retains local pages without sending the entire PDF when the remaining pages cannot be isolated', async () => {
    mixedLocalResult()
    const cloud = vi.fn()
    vi.stubGlobal('fetch', cloud)
    const { registered, writeText } = await mount({ sourceText: 'Document with invalid page tree' })
    const preview = String(await tool(registered, 'parse_document').execute({ path: 'mixed.pdf' }))
    expect(preview).toContain('Local text')
    expect(preview).toContain('Local scan')
    expect(JSON.parse(preview.split('\n')[0]!)).toMatchObject({ unresolved_pages: [2, 4], cloud_ocr_pages: 0 })
    expect(cloud).not.toHaveBeenCalled()
    expect(writeText).not.toHaveBeenCalled()
  })

  it('keeps complete cloud pages and restores a truncated page from local text in cloud-preferred mode', async () => {
    const cloud = vi.fn(() => ({
      page_count: 2,
      pages: [
        { index: 0, text: 'Complete cloud text', finish_reason: 'stop' },
        { index: 1, text: 'Truncated', finish_reason: 'length' },
      ],
    }))
    vi.stubGlobal('fetch', serve(cloud))
    const { registered, writeText } = await mount({ sourceText: textPdf(['First local', 'Second local']) })
    await tool(registered, 'parse_document').execute({ source: 'cloud', path: 'book.pdf', output_path: 'book.json' })
    expect(cloud).toHaveBeenCalledOnce()
    expect(JSON.parse(writeText.mock.calls[0]![1])).toMatchObject({
      pages: [
        { index: 0, source: 'cloud_ocr', text: 'Complete cloud text', finish_reason: 'stop' },
        { index: 1, source: 'text_layer', text: 'Second local', finish_reason: 'stop' },
      ],
      processing: { text_layer_pages: 1, cloud_ocr_pages: 2, unresolved_pages: [] },
    })
  })

  it('reads from the active session, uploads the file to the inference gateway and joins recognized pages', async () => {
    const local = vi.spyOn(localDocument, 'readLocalDocument')
    const seen: { url: string; body: FormData }[] = []
    vi.stubGlobal('fetch', serve((url, body) => {
      seen.push({ url, body })
      return { page_count: 2, pages: [{ index: 0, text: 'page one', finish_reason: 'stop' }, { index: 1, text: 'page two', finish_reason: 'stop' }] }
    }))
    const source = '%PDF-1.4 synthetic report'
    const { registered, resolve, ensure } = await mount({
      sourceText: source, catalogURL: 'https://platform.test/auth-api/v0/dsh/models',
    })
    const agent = { id: 'agent-a' }
    const signal = new AbortController().signal

    await expect(tool(registered, 'parse_document').execute({ source: 'cloud', path: 'reports/a.pdf' }, { agent, signal }))
      .resolves.toContain('"cloud_ocr_pages":2,"unresolved_pages":[]}\n\nPage 1\npage one\n\nPage 2\npage two')

    expect(local).not.toHaveBeenCalled()
    expect(ensure).toHaveBeenCalledWith(agent, signal)
    expect(resolve).toHaveBeenCalledWith('reports/a.pdf', { cwd: '/session/book', signal })
    expect(seen[0]!.url).toBe('https://gateway.test/auth-api/v0/dsh/tools/ocr')
    expect(seen[0]!.body.get('purpose')).toBe('text_recognition')
    const file = seen[0]!.body.get('file') as File
    expect(file.name).toBe('a.pdf')
    expect(Buffer.from(await file.arrayBuffer()).equals(Buffer.from(source))).toBe(true)
  })

  it('sends the rich-layout purpose when asked', async () => {
    let purpose: unknown
    vi.stubGlobal('fetch', serve((_path, body) => {
      purpose = body.get('purpose')
      return { page_count: 1, pages: [{ index: 0, text: 'x', finish_reason: 'stop' }] }
    }))
    const { registered } = await mount()

    await tool(registered, 'parse_document').execute({ source: 'cloud', path: 'deck.pptx', purpose: 'rich_layout_recognition' })

    expect(purpose).toBe('rich_layout_recognition')
  })

  it('stores every recognized page and returns a short receipt while inline output remains bounded', async () => {
    const text = '甲乙丙'.repeat(66_667)
    const result = {
      page_count: 3,
      pages: [
        { index: 0, text, finish_reason: 'stop' },
        { index: 1, text: '第二页', finish_reason: 'stop' },
        { index: 2, text: '书末', finish_reason: 'stop' },
      ],
      usage: { output_tokens: 84_200 },
    }
    vi.stubGlobal('fetch', serve(() => result))
    const { registered, writeText } = await mount()
    const parse = tool(registered, 'parse_document')
    const exec = { agent: { id: 'agent-a' }, signal: new AbortController().signal }
    const preview = String(await parse.execute({ source: 'cloud', path: 'book.pdf' }, exec))
    expect(preview.length).toBeLessThanOrEqual(7_500)
    expect(preview).toContain('"cloud_ocr_pages":3')
    const cursor: unknown = JSON.parse(preview.split('\n')[0]!)
    expect(cursor).toMatchObject({ truncated: true, next_page: 1, next_offset: preview.split('\n').at(-1)!.length })
    expect(writeText).not.toHaveBeenCalled()

    const receipt = await parse.execute({ source: 'cloud', path: 'book.pdf', output_path: 'book.json' }, exec)
    expect(writeText).toHaveBeenCalledTimes(1)
    const [target, saved, intent] = writeText.mock.calls[0]!
    expect(target.displayPath).toBe('/session/book/book.json')
    expect(intent).toEqual({ kind: 'createIfAbsent' })
    expect(JSON.parse(saved)).toMatchObject({
      ...result, processing: { cloud_ocr_pages: 0, cached_pages: [1, 2, 3] },
    })
    expect(typeof receipt).toBe('string')
    expect(JSON.parse(String(receipt))).toMatchObject({ page_count: 3, output_path: '/session/book/book.json' })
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

    await expect(tool(registered, 'parse_document').execute({ source: 'cloud', path: 'book.pdf', output_path: 'book.json' }))
      .rejects.toMatchObject({ code: 'INVALID_RESPONSE' })
    expect(writeText).not.toHaveBeenCalled()
  })

  it.each([false, true])('rejects a read-only session before charging for OCR output (allow_partial=%s)', async (allow_partial) => {
    const request = vi.fn(serve(() => ({})))
    vi.stubGlobal('fetch', request)
    const { registered, writeText } = await mount({ readOnly: true })

    await expect(tool(registered, 'parse_document').execute({ source: 'cloud', path: 'book.pdf', output_path: 'book.json', allow_partial }))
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

    await expect(tool(registered, 'parse_document').execute({ source: 'cloud', path: 'book.pdf', output_path: 'book.json' }))
      .rejects.toBe(failure)
    expect(writeText).toHaveBeenCalledOnce()
  })

  it.each(['./book.pdf', 'existing.json'])('preserves %s before requesting paid recognition', async (outputPath) => {
    const request = vi.fn(serve(() => ({})))
    vi.stubGlobal('fetch', request)
    const { registered, stat, writeText } = await mount()
    if (outputPath === 'existing.json') stat.mockResolvedValue({ type: 'file' })

    await expect(tool(registered, 'parse_document').execute({ source: 'cloud', path: 'book.pdf', output_path: outputPath }))
      .rejects.toMatchObject({ code: 'MEDIA_ARGUMENT_INVALID' })
    expect(request).not.toHaveBeenCalled()
    expect(writeText).not.toHaveBeenCalled()
  })
})

/** Synthetic PCM with a one-byte padded metadata chunk, just like a recorder might write. */
function recording(seconds = 1, rate = 16_000, channels = 1) {
  const frameSize = channels * 2
  const bytes = Buffer.alloc(54 + rate * seconds * frameSize, 1)
  bytes.write('RIFF', 0)
  bytes.writeUInt32LE(bytes.length - 8, 4)
  bytes.write('WAVEfmt ', 8)
  bytes.writeUInt32LE(16, 16)
  bytes.writeUInt16LE(1, 20)
  bytes.writeUInt16LE(channels, 22)
  bytes.writeUInt32LE(rate, 24)
  bytes.writeUInt32LE(rate * frameSize, 28)
  bytes.writeUInt16LE(frameSize, 32)
  bytes.writeUInt16LE(16, 34)
  bytes.write('JUNK', 36)
  bytes.writeUInt32LE(1, 40)
  bytes.write('data', 46)
  bytes.writeUInt32LE(bytes.length - 54, 50)
  return bytes
}

function voice(ctx: Context, phase: string, choice = 'auto') {
  const local = { id: 'sensevoice-local', location: 'host-local', preparation: { phase } }
  const cloud = { id: 'deepseek-asr', location: 'cloud', preparation: { phase: 'ready' } }
  const resolve = vi.fn(({ audio }: { audio: Uint8Array }) => ({ provider: { info: local }, audio, language: 'zh' }))
  const transcribe = vi.fn(async (_spec: ReturnType<typeof resolve>, _signal: AbortSignal) => ({ text: ' 本地转写 ' }))
  ctx.provide('speechToText', {
    snapshot: () => ({
      selection: { mode: choice === 'auto' ? 'auto' : 'explicit', providerId: choice === 'auto' ? cloud.id : choice },
      providers: phase === 'absent' ? [cloud] : [cloud, local],
    }),
    resolve, transcribe,
  })
  return { resolve, transcribe }
}

function speechProfile(): ProfileContext {
  const home = mkdtempSync(join(tmpdir(), 'qingclaw-file-speech-'))
  onTestFinished(() => { rmSync(home, { recursive: true, force: true }) })
  const dir = join(home, 'profile')
  mkdirSync(dir)
  return {
    name: 'desktop', home, dir, cwd: dir, patchPath: join(dir, 'cordis.patch.yml'), startedBundles: [],
    installAnchor: join(home, 'package.json'), overlayPaths: [], telemetryDisabledEnv: undefined,
  }
}

function speechOverride(provider: string): string {
  return `- id: speech-to-text
  name: '@deepseek-ai/dsh-experimental-speech-to-text'
  config:
    defaultProvider: ${provider}
    language: zh
`
}

describe('transcribe_audio', () => {
  it('honors a saved local choice with no voice bundle after disablement, removal and restart', async () => {
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    const profile = speechProfile()
    writeFileSync(profile.patchPath, speechOverride('sensevoice-local') + '- id: speech-to-text\n  disabled: true\n')
    for (const startedBundles of [['@deepseek-ai/dsh-experimental-voice-input-bundle'], []]) {
      const { registered, ctx, readBytes } = await mount()
      ctx.provide('profileContext', { ...profile, startedBundles })
      await expect(tool(registered, 'transcribe_audio').execute({ path: 'private.wav' }))
        .rejects.toMatchObject({ code: 'LOCAL_ASR_UNAVAILABLE' })
      expect(readBytes).not.toHaveBeenCalled()
    }
    expect(fetch).not.toHaveBeenCalled()
  })

  it('allows cloud use with no saved preference or a later reset and respects profile, home and overlay order', async () => {
    const fetch = vi.fn(serve(() => ({ text: '云端' })))
    vi.stubGlobal('fetch', fetch)
    const profile = speechProfile()
    const { registered, ctx, readBytes } = await mount()
    ctx.provide('profileContext', profile)
    const run = () => tool(registered, 'transcribe_audio').execute({ path: 'call.wav' })
    await expect(run()).resolves.toBe('云端')
    writeFileSync(profile.patchPath, speechOverride('sensevoice-local') + speechOverride('auto'))
    await expect(run()).resolves.toBe('云端')
    const homePatch = join(profile.home, 'cordis.patch.yml')
    writeFileSync(homePatch, speechOverride('sensevoice-local'))
    await expect(run()).rejects.toMatchObject({ code: 'LOCAL_ASR_UNAVAILABLE' })
    writeFileSync(homePatch, speechOverride('deepseek-asr'))
    await expect(run()).resolves.toBe('云端')
    expect(readBytes).toHaveBeenCalledTimes(3)
    const overlay = join(profile.home, 'launch.patch.yml')
    writeFileSync(overlay, speechOverride('sensevoice-local'))
    const restarted = await mount()
    restarted.ctx.provide('profileContext', { ...profile, overlayPaths: [overlay] })
    await expect(tool(restarted.registered, 'transcribe_audio').execute({ path: 'call.wav' }))
      .rejects.toMatchObject({ code: 'LOCAL_ASR_UNAVAILABLE' })
    expect(restarted.readBytes).not.toHaveBeenCalled()
  })

  it('does not upload or expose profile contents if a stored choice cannot be read', async () => {
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    const profile = speechProfile()
    writeFileSync(profile.patchPath, 'unrelated-setting: [synthetic-value')
    const { registered, ctx, readBytes } = await mount()
    ctx.provide('profileContext', profile)
    await expect(tool(registered, 'transcribe_audio').execute({ path: 'call.wav' })).rejects.toMatchObject({
      code: 'ASR_PREFERENCE_UNAVAILABLE', message: '无法确认语音识别偏好，请检查“语音输入”设置后重试。录音未上传。',
    })
    expect(readBytes).not.toHaveBeenCalled()
    expect(fetch).not.toHaveBeenCalled()
  })

  it('pins installed SenseVoice across a long stereo file without requesting gateway credentials', async () => {
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    const { registered, ctx, readBytes } = await mount()
    const { resolve, transcribe } = voice(ctx, 'standby')
    const signal = new AbortController().signal
    readBytes.mockResolvedValue(recording(121, 44_100, 2))
    transcribe.mockResolvedValueOnce({ text: '一' }).mockResolvedValueOnce({ text: ' ' }).mockResolvedValueOnce({ text: '三' })
    await expect(tool(registered, 'transcribe_audio').execute({ path: 'long.wav' }, { signal })).resolves.toBe('一\n三')
    expect(readBytes).toHaveBeenCalledWith(expect.anything(), signal, 64 * 1024 * 1024)
    expect(resolve).toHaveBeenCalledOnce()
    expect(resolve.mock.calls[0]![0]).toHaveProperty('providerId', 'sensevoice-local')
    expect(transcribe.mock.calls.map(([{ audio, language }, cancellation]) => {
      expect(cancellation).toBe(signal)
      expect(language).toBe('zh')
      const wave = Buffer.from(audio)
      expect(wave.readUInt16LE(22)).toBe(1)
      expect(wave.readUInt32LE(24)).toBe(16_000)
      expect(wave.readUInt32LE(40)).toBe(wave.length - 44)
      expect(wave.readInt16LE(44)).toBe(257)
      return (wave.length - 44) / 32_000
    })).toEqual([60, 60, 1])
    expect(fetch).not.toHaveBeenCalled()
  })

  it('keeps all samples when cutting in a pause and upsampling a local-only recording', async () => {
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    const { registered, ctx, readBytes } = await mount()
    const { transcribe } = voice(ctx, 'waking', 'sensevoice-local')
    const input = recording(62, 8000)
    input.fill(0, 54 + 58 * 16_000, 54 + 59 * 16_000)
    readBytes.mockResolvedValue(input)
    await expect(tool(registered, 'transcribe_audio').execute({ path: 'call.wav', source: 'local' }))
      .resolves.toBe('本地转写\n本地转写')
    const lengths = transcribe.mock.calls.map(([{ audio }]) => audio.length - 44)
    expect(lengths[0]).toBeLessThan(60 * 32_000)
    expect(lengths[0]! + lengths[1]!).toBe(62 * 32_000)
    expect(fetch).not.toHaveBeenCalled()
  })

  it.each([
    ['unprepared', 'auto'], ['absent', 'auto'], ['ready', 'deepseek-asr'],
  ])('keeps the gateway available for phase %s and preference %s', async (phase, preference) => {
    vi.stubGlobal('fetch', serve(() => ({ text: '云端' })))
    const { registered, ctx, readBytes } = await mount()
    const { transcribe } = voice(ctx, phase, preference)
    await expect(tool(registered, 'transcribe_audio').execute({ path: 'voice.ogg' })).resolves.toBe('云端')
    expect(readBytes).toHaveBeenCalledWith(expect.anything(), undefined, 8 * 1024 * 1024)
    expect(transcribe).not.toHaveBeenCalled()
  })

  it.each([
    ['disabled', 'auto', 'local'], ['unprepared', 'auto', 'local'], ['unprepared', 'sensevoice-local', 'auto'],
    ['absent', 'sensevoice-local', 'auto'], ['ready', 'deepseek-asr', 'local'], ['checking', 'auto', 'auto'],
  ])('blocks upload before reading when %s with preference %s and source %s', async (phase, preference, source) => {
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    const { registered, ctx, readBytes } = await mount()
    if (phase !== 'disabled') voice(ctx, phase, preference)
    await expect(tool(registered, 'transcribe_audio').execute({ path: 'secret.wav', source })).rejects.toThrow('未上传')
    expect(readBytes).not.toHaveBeenCalled()
    expect(fetch).not.toHaveBeenCalled()
  })

  it('rejects unsupported audio and corrupt wave headers without silently sending audio to the cloud', async () => {
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    const { registered, ctx, readBytes } = await mount()
    const { transcribe } = voice(ctx, 'ready')
    const invalid = recording()
    invalid.writeUInt32LE(0xffffffff, 50)
    readBytes.mockResolvedValueOnce(Buffer.from('OggS')).mockResolvedValueOnce(invalid)
    const run = tool(registered, 'transcribe_audio')
    await expect(run.execute({ path: 'voice.ogg' })).rejects.toThrow(/Ogg.*PCM WAV.*手动切换.*云端.*未上传/)
    await expect(run.execute({ path: 'corrupt.wav' })).rejects.toThrow('未上传')
    await expect(run.execute({ path: 'voice.wav', source: 'cloud' })).rejects.toMatchObject({ code: 'MEDIA_ARGUMENT_INVALID' })
    expect(transcribe).not.toHaveBeenCalled()
    expect(fetch).not.toHaveBeenCalled()
  })

  it('stops on cancellation or a withdrawn provider without uploading earlier chunks', async () => {
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    const { registered, ctx, readBytes } = await mount()
    const { transcribe } = voice(ctx, 'ready')
    readBytes.mockResolvedValue(recording(121))
    transcribe.mockResolvedValueOnce({ text: '一' }).mockRejectedValueOnce(new Error('withdrawn'))
    const run = tool(registered, 'transcribe_audio')
    await expect(run.execute({ path: 'voice.wav' })).rejects.toMatchObject({ code: 'LOCAL_ASR_FAILED' })
    expect(transcribe).toHaveBeenCalledTimes(2)
    const abort = new AbortController()
    transcribe.mockImplementationOnce(async () => { abort.abort(); return { text: '一' } })
    await expect(run.execute({ path: 'voice.wav' }, { signal: abort.signal })).rejects.toMatchObject({ name: 'AbortError' })
    expect(transcribe).toHaveBeenCalledTimes(3)
    expect(fetch).not.toHaveBeenCalled()
  })

  it('uploads audio to the inference gateway without a configured catalog URL and returns the transcript', async () => {
    const seen: { url: string; body: FormData }[] = []
    vi.stubGlobal('fetch', serve((url, body) => {
      seen.push({ url, body })
      return { text: '你好', duration_ms: 3_200 }
    }))
    const source = 'RIFF synthetic WAVE fixture'
    const { registered } = await mount({ sourceText: source })

    await expect(tool(registered, 'transcribe_audio').execute({ path: 'voice.wav' })).resolves.toBe('你好')

    expect(seen[0]!.url).toBe('https://gateway.test/auth-api/v0/dsh/tools/asr')
    const file = seen[0]!.body.get('file') as File
    expect(file.name).toBe('voice.wav')
    expect(Buffer.from(await file.arrayBuffer()).equals(Buffer.from(source))).toBe(true)
  })

  it('surfaces the gateway quota refusal', async () => {
    vi.stubGlobal('fetch', serve(path => path.endsWith('/asr')
      ? new Response(JSON.stringify({ error: { message: '额度不足' } }), { status: 402 })
      : { text: '' }))
    const { registered } = await mount()

    await expect(tool(registered, 'transcribe_audio').execute({ path: 'voice.wav' }))
      .rejects.toMatchObject({ code: 'ACCOUNT_QUOTA', message: '额度不足' })
  })
})

it('continues a 371-page read after batch 37 loses its connection without submitting prior batches again', async () => {
  const ids: string[] = []
  const batches: number[] = []
  const issuedAt = Date.now()
  let now = issuedAt
  vi.spyOn(Date, 'now').mockImplementation(() => now)
  const headers: (string | null)[] = []
  const pages = Array.from({ length: 371 }, (_, i) => i + 1)
  const input = textPdf(pages.map(n => 'page' + String(n)))
  const serveGrant = serve(() => { throw new Error('unexpected grant request') })
  const request: typeof fetch = async (url, init) => {
    if (!(init?.body instanceof FormData)) return serveGrant(url, init)
    const id = new Headers(init.headers).get('x-qingclaw-request-id')
    if (!id) throw new Error('missing upload id')
    ids.push(id)
    headers.push(new Headers(init.headers).get('authorization'))
    if (ids.length === 37) {
      now += 2_000
      throw new TypeError('socket disconnected')
    }
    const count = batches.length === 46 ? 3 : 8
    batches.push(count)
    return Response.json({ page_count: count, pages: Array.from({ length: count }, (_, index) => ({
      index, text: 'Document recognition complete', finish_reason: 'stop',
    })) })
  }
  vi.stubGlobal('fetch', request)
  const { registered } = await mount({ sourceText: input })
  const parse = tool(registered, 'parse_document')
  const exec = { agent: {} }
  const args = { source: 'cloud', path: 'book.pdf' }
  for (let i = 0; i < pages.length; i += 8) {
    if (i === 288) now = issuedAt + 838_000
    const selected = pages.slice(i, i + 8)
    const preview = String(await parse.execute({ ...args, pages: selected }, exec))
    expect(JSON.parse(preview.split('\n')[0]!)).toMatchObject({ cloud_ocr_pages: selected.length })
  }
  const cached = String(await parse.execute({ ...args, pages: [1, 288, 289, 371] }, exec))
  expect(JSON.parse(cached.split('\n')[0]!)).toMatchObject({ cloud_ocr_pages: 0, cached_pages: [1, 288, 289, 371] })
  expect(ids).toHaveLength(48)
  expect(ids[36]).toBe(ids[37])
  expect(new Set(headers)).toEqual(new Set(['Bearer gateway-key']))
  expect(new Set(ids).size).toBe(47)
  expect(batches.reduce((count, n) => count + n, 0)).toBe(371)
}, 60_000)

it.each([null, 'missing document', false, []].map(payload => ({ payload })))('rejects a non-object OCR receipt $payload before decoding pages', async ({ payload }) => {
  const request = vi.fn(() => payload)
  vi.stubGlobal('fetch', serve(request))
  const { registered } = await mount({ sourceText: 'broken PDF' })
  await expect(tool(registered, 'parse_document').execute({ source: 'cloud', path: 'book.pdf' }))
    .rejects.toMatchObject({ code: 'INVALID_RESPONSE' })
  expect(request).toHaveBeenCalledOnce()
})

it('preserves local text and the pending order after a null OCR receipt and restart', async () => {
  const profileDir = await mkdtemp(join(tmpdir(), 'qc-ocr-null-'))
  profiles.push(profileDir)
  const request = vi.fn(() => null)
  vi.stubGlobal('fetch', serve(request))
  for (const callId of ['first', 'after-restart']) {
    const { registered, ctx } = await mount({ profileDir, sourceText: textPdf(['Visible source text']) })
    const result = await tool(registered, 'parse_document').execute({ path: 'book.pdf', source: 'cloud' }, {
      agent: { session: { id: 'pdf-null-receipt' } }, callId,
    })
    expect(String(result)).toContain('Visible source text')
    expect(JSON.parse(String(result).split('\n')[0]!)).toMatchObject({ pdf_order_check_pages: [1] })
    expect(request).toHaveBeenCalledOnce()
    contexts.splice(contexts.indexOf(ctx), 1)
    await ctx.fiber.dispose()
  }
})

it.each([
  { status: 502, code: 'billing_pending', stop: true },
  { status: 409, code: 'duplicate_request', stop: true },
  { status: 502, code: '', stop: false },
  { status: 502, code: 'upstream_error', stop: false },
  { status: 502, code: 'unknown', stop: false },
  { status: 503, code: 'provider_rejected', stop: false },
  { status: 503, code: 'billing_pending', stop: false },
])('restores a PDF order after HTTP $status with $code', async ({ status, code, stop }) => {
  const profileDir = await mkdtemp(join(tmpdir(), 'qc-ocr-pending-'))
  profiles.push(profileDir)
  const ids: (string | null)[] = []
  const grant = serve(() => { throw new Error('unexpected grant request') })
  vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
    if (!(init?.body instanceof FormData)) return grant(input, init)
    ids.push(new Headers(init.headers).get('x-qingclaw-request-id'))
    if (ids.length === 1 && !code) return new Response(null, { status })
    if (ids.length === 1) return Response.json({ error: { code, message: 'billing_pending' } }, { status })
    if (stop) return Response.json({ error: { code: 'duplicate_request' }, state: 'held' }, { status: 409 })
    return Response.json({ page_count: 1, pages: [{ index: 0, text: 'Recovered', finish_reason: 'stop' }] })
  })
  for (const callId of ['first', 'after-restart']) {
    const { registered, ctx } = await mount({ profileDir, sourceText: textPdf(['Visible source text']) })
    const preview = await tool(registered, 'parse_document').execute({ path: 'book.pdf', source: 'cloud' }, {
      agent: { session: { id: 'pdf-pending' } }, callId,
    })
    const info = JSON.parse(String(preview).split('\n')[0]!) as { pdf_order_check_pages?: number[]; cloud_ocr_pages: number | null }
    if (callId === 'first' || stop) {
      expect(info.pdf_order_check_pages).toEqual([1])
      if (callId !== 'first' && code === 'billing_pending') expect(info.cloud_ocr_pages).toBe(0)
      expect(String(preview)).toContain('Visible source text')
      expect(ids).toHaveLength(1)
    } else {
      expect(info.pdf_order_check_pages).toBeUndefined()
      expect(info.cloud_ocr_pages).toBe(1)
      expect(ids).toEqual([ids[0], ids[0]])
    }
    expect(ids[0]).toBeTruthy()
    contexts.splice(contexts.indexOf(ctx), 1)
    await ctx.fiber.dispose()
  }
})

it('stops when the gateway reports that a lost OCR request was already submitted', async () => {
  const ids: (string | null)[] = []
  const grant = serve(() => { throw new Error('unexpected grant request') })
  const request: typeof fetch = async (url, init) => {
    if (!(init?.body instanceof FormData)) return grant(url, init)
    ids.push(new Headers(init.headers).get('x-qingclaw-request-id'))
    if (ids.length === 1) throw new TypeError('lost response')
    return new Response(null, { status: 409 })
  }
  vi.stubGlobal('fetch', request)
  const { registered, writeText } = await mount({ sourceText: 'broken PDF' })
  const parse = tool(registered, 'parse_document')
  await expect(parse.execute({ source: 'cloud', path: 'book.pdf', output_path: 'book.json' }))
    .rejects.toMatchObject({ code: 'HTTP_409' })
  expect(ids[0]).toBeTruthy()
  expect(ids).toEqual([ids[0], ids[0]])
  expect(writeText).not.toHaveBeenCalled()
})

it('scopes OCR and speech order IDs to the originating session, operation and tool call', async () => {
  const seen: Headers[] = []
  const requests = serve(url => url.endsWith('/asr') ? { text: 'ok' } : { page_count: 1, pages: [{ index: 0, text: 'ok', finish_reason: 'stop' }] })
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.body instanceof FormData) seen.push(new Headers(init.headers))
    return requests(input, init)
  })
  const { registered } = await mount({ sourceText: 'unreadable fixture' })
  const recognize = tool(registered, 'parse_document')
  const transcribe = tool(registered, 'transcribe_audio')
  for (const id of ['chat-1', 'chat-1', 'chat-2']) {
    const exec = { agent: { session: { id } }, callId: 'call-1' }
    await recognize.execute({ source: 'cloud', path: 'doc.png' }, exec)
    await transcribe.execute({ path: 'sound.wav' }, exec)
  }
  expect(seen.map(h => h.get('x-qc-session-id'))).toEqual(['chat-1', 'chat-1', 'chat-1', 'chat-1', 'chat-2', 'chat-2'])
  expect(seen.every(h => h.get('x-qc-purpose') === 'tool')).toBe(true)
  const ids = seen.map(h => h.get('x-qingclaw-request-id'))
  expect(ids.slice(2, 4)).toEqual(ids.slice(0, 2))
  expect(new Set(ids).size).toBe(4)
})

describe.each([false, true])('cloud transcription with segmentation %s', (segmented) => {
  const args = { path: 'voice.wav', ...(segmented ? { segment_seconds: 1 } : {}) }

  it.each([null, { duration_ms: 1 }, { text: null }, { text: 42 }])('rejects invalid ASR data %j without retry', async (data) => {
    const upload = vi.fn(() => data)
    vi.stubGlobal('fetch', serve(upload))
    const { registered, readBytes } = await mount()
    readBytes.mockResolvedValue(recording())
    await expect(tool(registered, 'transcribe_audio').execute(args)).rejects.toMatchObject({ code: 'INVALID_RESPONSE' })
    expect(upload).toHaveBeenCalledOnce()
  })

  it('accepts a silent ASR recording with an explicit empty transcript', async () => {
    const upload = vi.fn(() => ({ text: '', duration_ms: 1000 }))
    vi.stubGlobal('fetch', serve(upload))
    const { registered, readBytes } = await mount()
    readBytes.mockResolvedValue(recording())
    const result = await tool(registered, 'transcribe_audio').execute(args)
    if (segmented) expect(JSON.parse(String(result))).toMatchObject({ completed: [{ segment: 1, text: '' }] })
    else expect(result).toBe('')
    expect(upload).toHaveBeenCalledOnce()
  })

  it('does not upload a file read under another login', async () => {
    const requests = vi.fn(async (_url: URL | RequestInfo, init?: RequestInit) => init?.body instanceof FormData
      ? Response.json({ text: 'wrong account' })
      : Response.json({ code: 0, data: { biz_code: 0, biz_data: { direct_tools: true, api_key: 'another' } } }))
    vi.stubGlobal('fetch', requests)
    const { registered, session, readBytes } = await mount()
    readBytes.mockImplementationOnce(async () => {
      Object.assign(session, { token: 'new-login' })
      return recording(2)
    })
    await expect(tool(registered, 'transcribe_audio').execute(args)).rejects.toMatchObject({ code: 'ABORTED' })
    expect(requests).not.toHaveBeenCalled()
  })

  it('withholds the final transcript when the login changes during the last response', async () => {
    let sent = 0
    vi.stubGlobal('fetch', serve(() => {
      sent++
      if (sent === (segmented ? 2 : 1)) Object.assign(session, { token: 'new-login' })
      return { text: 'first account result' }
    }))
    const { registered, session, readBytes } = await mount()
    readBytes.mockResolvedValue(recording(2))
    await expect(tool(registered, 'transcribe_audio').execute(args)).rejects.toMatchObject({ code: 'ABORTED' })
    expect(sent).toBe(segmented ? 2 : 1)
  })

  it('discards the transcript after sign-out even if the same login is restored', async () => {
    const upload = vi.fn(() => {
      ctx.emit('deepseek-account/signed-out')
      return { text: 'discard' }
    })
    vi.stubGlobal('fetch', serve(upload))
    const { registered, ctx, readBytes } = await mount()
    readBytes.mockResolvedValue(recording(1))
    await expect(tool(registered, 'transcribe_audio').execute(args)).rejects.toMatchObject({ code: 'ABORTED' })
    expect(upload).toHaveBeenCalledOnce()
  })
})

it('stops before resending a paid upload after an account change', async () => {
  const grant = serve(() => { throw new Error('unexpected upload') })
  const calls: string[] = []
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push(new URL(input instanceof Request ? input.url : input).pathname)
    if (!(init?.body instanceof FormData)) return grant(input, init)
    Object.assign(session, { token: 'different-device-session', userId: 'other' })
    throw new TypeError('connection reset')
  })
  const { registered, session } = await mount()
  await expect(tool(registered, 'transcribe_audio').execute({ path: 'voice.wav' })).rejects.toMatchObject({ code: 'ABORTED' })
  expect(calls).toEqual(['/auth-api/v0/dsh/model_key', '/auth-api/v0/dsh/tools/asr'])
})

it('accepts GIF and TIFF OCR fallbacks without uploading local-only requests', async () => {
  const cloud = vi.fn(() => ({ page_count: 1, pages: [{ index: 0, text: '识别', finish_reason: 'stop' }] }))
  vi.stubGlobal('fetch', serve(cloud))
  const { registered } = await mount()
  const parse = tool(registered, 'parse_document')
  for (const path of ['example.gif', 'example.tiff', 'example.tif']) {
    await expect(parse.execute({ path, source: 'local' })).rejects.toThrow()
    await expect(parse.execute({ path })).resolves.toContain('识别')
  }
  expect(cloud).toHaveBeenCalledTimes(3)
})

describe('versioned WAV input', () => {
  async function source() {
    const host = await mount()
    const bytes = recording(18, 8000)
    const info = { version: 'v1', size: bytes.length, type: 'file' as const }
    host.stat.mockResolvedValue(info)
    host.readByteRange.mockImplementation(async (_, { offset, length }) => bytes.subarray(offset, offset + length))
    const run = tool(host.registered, 'transcribe_audio')
    return { ...host, run, info, bytes }
  }

  const args = { path: 'input.wav', segment_seconds: 1, start_segment: 9 }

  it.each(['container', 'trailing', 'width', 'rate', 'alignment', 'absent', 'past-end'])(
    'rejects %s before uploading a versioned WAV', async (mode) => {
      const fetch = vi.fn()
      vi.stubGlobal('fetch', fetch)
      const { registered, stat, readBytes, readByteRange } = await mount()
      let bytes = recording(1)
      if (mode === 'container') bytes.write('XXXX', 8)
      if (mode === 'trailing') {
        bytes = Buffer.concat([bytes, Buffer.of(1)])
        bytes.writeUInt32LE(bytes.length - 8, 4)
      }
      if (mode === 'width') bytes.writeUInt16LE(24, 34)
      if (mode === 'rate') bytes.writeUInt32LE(60_000, 24)
      if (mode === 'alignment') bytes.writeUInt32LE(bytes.length - 55, 50)
      if (mode === 'absent') bytes.write('JUNK', 46)
      stat.mockResolvedValue({ type: 'file', version: 'v1', size: bytes.length })
      readByteRange.mockImplementation(async (_, { offset, length }) => bytes.subarray(offset, offset + length))
      const args = { path: 'input.wav', segment_seconds: 1, start_segment: mode === 'past-end' ? 2 : 1 }
      await expect(tool(registered, 'transcribe_audio').execute(args)).rejects.toMatchObject({ code: 'MEDIA_ARGUMENT_INVALID' })
      expect(readBytes).not.toHaveBeenCalled()
      expect(fetch).not.toHaveBeenCalled()
    },
  )

  it('uses the bounded WAV read on a host without range access', async () => {
    const { registered, ctx, readBytes } = await mount()
    voice(ctx, 'ready')
    readBytes.mockResolvedValue(recording())
    expect(Reflect.deleteProperty(ctx.get('fs')!, 'readByteRange')).toBe(true)
    const run = tool(registered, 'transcribe_audio')
    const result: unknown = JSON.parse(String(await run.execute({ path: 'input.wav', segment_seconds: 1, source: 'local' })))
    expect(result).toMatchObject({ completed: [{ segment: 1, text: '本地转写' }], next_segment: null })
    expect(readBytes).toHaveBeenCalledExactlyOnceWith(expect.anything(), undefined, 64 * 1024 * 1024)
  })

  it.each([0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1])('invalid start segment %s never reads the WAV or submits a request', async (start_segment) => {
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    const { registered, readBytes, readByteRange } = await mount()
    await expect(tool(registered, 'transcribe_audio').execute({ path: 'input.wav', segment_seconds: 1, start_segment }))
      .rejects.toMatchObject({ code: 'MEDIA_ARGUMENT_INVALID' })
    expect(readBytes).not.toHaveBeenCalled()
    expect(readByteRange).not.toHaveBeenCalled()
    expect(fetch).not.toHaveBeenCalled()
  })

  it.each(['withdrawn', 'error'])('keeps the first local window when the provider is %s', async (mode) => {
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    const { ctx, registered, readBytes } = await mount()
    const { transcribe, resolve } = voice(ctx, 'ready')
    if (mode === 'withdrawn') {
      const original = resolve.getMockImplementation()!
      resolve.mockImplementationOnce(original).mockImplementationOnce((request) => {
        const current = original(request)
        return { ...current, provider: { info: { ...current.provider.info, location: 'cloud' } } }
      })
    } else transcribe.mockResolvedValueOnce({ text: ' 本地转写 ' }).mockRejectedValueOnce(new Error('local provider failure'))
    readBytes.mockResolvedValue(recording(2))
    const result = await tool(registered, 'transcribe_audio').execute({ path: 'input.wav', segment_seconds: 1, source: 'local' })
    const partial: unknown = JSON.parse(String(result))
    expect(partial).toMatchObject({
      completed: [{ segment: 1, text: '本地转写' }], failed_segment: 2, reason: 'RECOGNITION_FAILED', route: 'local',
    })
    expect(String(result)).not.toContain('local provider failure')
    expect(fetch).not.toHaveBeenCalled()
  })

  it('resumes at the original frame and keeps the final interpolation sample', async () => {
    const { ctx, bytes, run, readByteRange, readBytes } = await source()
    const { transcribe } = voice(ctx, 'ready')
    bytes.writeInt16LE(100, 54 + 8 * 16_000)
    bytes.writeInt16LE(300, 54 + 9 * 16_000)
    const part: unknown = JSON.parse(String(await run.execute({ ...args, source: 'local' })))
    expect(part).toMatchObject({ next_segment: 17 })
    expect(transcribe).toHaveBeenCalledTimes(8)
    const pcm = Buffer.from(transcribe.mock.calls[0]![0].audio)
    expect(pcm.readInt16LE(44)).toBe(100)
    expect(pcm.readInt16LE(pcm.length - 2)).toBe(279)
    expect(readByteRange.mock.calls.reduce((n, [, range]) => n + range.length, 0)).toBeLessThan(bytes.length)
    expect(readBytes).not.toHaveBeenCalled()
  })

  it.each(['changed', 'short', 'cancel', 'login'])('stops before uploading when a range read is %s', async (mode) => {
    const { session, run, info, stat, bytes, readByteRange, readBytes } = await source()
    const request = vi.fn()
    vi.stubGlobal('fetch', request)
    const abort = new AbortController()
    readByteRange.mockImplementation(async (_, { offset, length }) => {
      if (offset > 0) {
        if (mode === 'cancel') abort.abort()
        if (mode === 'login') Object.assign(session, { token: 'new-login' })
        if (mode === 'changed') stat.mockResolvedValue({ ...info, version: 'v2' })
      }
      return bytes.subarray(offset, offset + length - (mode === 'short' ? 1 : 0))
    })
    const code = mode === 'login' ? 'ABORTED' : 'MEDIA_ARGUMENT_INVALID'
    await expect(run.execute(args, { signal: abort.signal })).rejects.toMatchObject(
      mode === 'cancel' ? { name: 'AbortError' } : { code },
    )
    expect(request).not.toHaveBeenCalled()
    expect(readBytes).not.toHaveBeenCalled()
  })

  it.each(['local', 'cloud'])('transcribes a WAV byte view from another realm on the %s route', async (route) => {
    const { runInNewContext } = await import('node:vm')
    const bytes = runInNewContext('new Uint8Array(source)', { source: recording(1) }) as Uint8Array
    const upload = vi.fn(() => ({ text: '云端转写' }))
    vi.stubGlobal('fetch', serve(upload))
    const { registered, ctx, readBytes } = await mount()
    readBytes.mockResolvedValue(bytes)
    const { transcribe } = voice(ctx, 'ready', route === 'local' ? 'auto' : 'deepseek-asr')
    const run = tool(registered, 'transcribe_audio')
    const text = route === 'local' ? '本地转写' : '云端转写'
    const result: unknown = JSON.parse(String(await run.execute({ path: 'input.wav', segment_seconds: 1 })))
    expect(result).toMatchObject({ route, completed: [{ segment: 1, text }], next_segment: null })
    if (route === 'local') await expect(run.execute({ path: 'input.wav' })).resolves.toBe(text)
    expect(transcribe).toHaveBeenCalledTimes(route === 'local' ? 2 : 0)
    expect(upload).toHaveBeenCalledTimes(route === 'cloud' ? 1 : 0)
  })

  it('keeps the original bounded read when no source revision is available', async () => {
    const { ctx, info, stat, run, bytes, readByteRange, readBytes } = await source()
    voice(ctx, 'ready')
    stat.mockResolvedValue({ type: 'file', size: info.size })
    readBytes.mockResolvedValue(bytes)
    await run.execute({ ...args, source: 'local' })
    expect(readByteRange).not.toHaveBeenCalled()
    expect(readBytes).toHaveBeenCalledExactlyOnceWith(expect.anything(), undefined, 64 * 1024 * 1024)
  })
})

it('assigns separate stable orders to WAV windows and reports progress on a cloud rejection', async () => {
  const ids: (string | null)[] = []
  const sizes: number[] = []
  const requests = serve((_url, data) => {
    const file = data.get('file') as File
    sizes.push(file.size)
    if (sizes.length === 2) return new Response('{}', { status: 409 })
    return { text: 'done' }
  })
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.body instanceof FormData) ids.push(new Headers(init.headers).get('x-qingclaw-request-id'))
    return requests(input, init)
  })
  const { registered, readBytes } = await mount()
  readBytes.mockResolvedValue(recording(121))
  const run = tool(registered, 'transcribe_audio')
  const exec = { agent: { session: { id: 'speech-session' } }, callId: 'long-call' }
  const args = { path: 'voice.wav', segment_seconds: 120 }
  const partial: unknown = JSON.parse(String(await run.execute(args, exec)))
  expect(partial).toMatchObject({ completed: [{ segment: 1, text: 'done' }], failed_segment: 2, route: 'cloud' })
  const next: unknown = JSON.parse(String(await run.execute({ ...args, start_segment: 2 }, exec)))
  expect(next).toMatchObject({ completed: [{ segment: 2, text: 'done' }], next_segment: null })
  expect(sizes).toEqual([120 * 32000 + 44, 32044, 32044])
  expect(ids[0]).not.toEqual(ids[1])
  expect(ids[2]).toEqual(ids[1])
})

it('keeps a segmented local transcription offline and resumes without rereading completed windows', async () => {
  const request = vi.fn()
  vi.stubGlobal('fetch', request)
  const { registered, readBytes, ctx } = await mount()
  const { transcribe } = voice(ctx, 'ready')
  const login = vi.spyOn(ctx.deepseekAccount, 'getPlatformSession')
  readBytes.mockResolvedValue(recording(9))
  const run = tool(registered, 'transcribe_audio')
  const args = { path: 'voice.wav', source: 'local', segment_seconds: 1 }
  const first: unknown = JSON.parse(String(await run.execute(args)))
  expect(first).toMatchObject({ next_segment: 9 })
  const next: unknown = JSON.parse(String(await run.execute({ ...args, start_segment: 9 })))
  expect(next).toMatchObject({ completed: [{ segment: 9, text: '本地转写' }], next_segment: null })
  await expect(run.execute({ ...args, start_segment: 10 })).rejects.toThrow('超出')
  await expect(run.execute({ ...args, segment_seconds: 0 })).rejects.toThrow('segment_seconds')
  expect(transcribe).toHaveBeenCalledTimes(9)
  expect(login).not.toHaveBeenCalled()
  expect(request).not.toHaveBeenCalled()
})

it('pins all cloud windows to the same account even when a different user signs in during recognition', async () => {
  const upload = vi.fn(() => {
    Object.assign(session, { token: 'another-device', userId: 'other' })
    return { text: 'first' }
  })
  vi.stubGlobal('fetch', serve(upload))
  const { registered, readBytes, session } = await mount()
  readBytes.mockResolvedValue(recording(2))
  await expect(tool(registered, 'transcribe_audio').execute({ path: 'call.wav', segment_seconds: 1 }))
    .rejects.toMatchObject({ code: 'ABORTED' })
  expect(upload).toHaveBeenCalledOnce()
})

describe('memory PDF orders across OCR capability changes', () => {
  function refusal(status: number) {
    return Response.json({ error: { code: status === 502 ? 'billing_pending' : 'provider_rejected' } }, { status })
  }

  async function setup(reply: (call: number) => Promise<Response | undefined>) {
    const calls: { id: string | null; pages: string[] }[] = []
    let version = 'v1'
    vi.stubGlobal('fetch', async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (typeof init?.body === 'string' && init.body.includes('capabilities')) {
        return Response.json({ schema_version: 1, models: [], tools: {
          ocr: { model: 'ocr', version, formats: ['pdf'], max_bytes: 20 * 1024 * 1024 },
        } })
      }
      if (!(init?.body instanceof FormData)) {
        return Response.json({ code: 0, data: { biz_code: 0, biz_data: { direct_tools: true, api_key: 'gateway-key' } } })
      }
      const file = init.body.get('file')
      if (!(file instanceof Blob)) throw new Error('Missing PDF upload')
      const pages = (await readPdfText(new Uint8Array(await file.arrayBuffer()))).map(page => page.text)
      calls.push({ id: new Headers(init.headers).get('x-qingclaw-request-id'), pages })
      const declared = version
      const error = await reply(calls.length)
      if (error) return error
      return Response.json({ page_count: pages.length, pages: pages.map((text, index) => ({
        index, text: declared + '-' + text, finish_reason: 'stop',
      })) })
    })
    const { registered, session } = await mount({ sourceText: textPdf(['one', 'two', 'three']) })
    const exec = { agent: { session: { id: 'memory' } }, signal: new AbortController().signal }
    const change = async (next: string) => {
      version = next
      await tool(registered, 'media_capabilities').execute({}, exec)
    }
    await change(version)
    const read = async (pages?: number[]) => String(await tool(registered, 'parse_document').execute({
      path: 'book.pdf', source: 'cloud', ...(pages ? { pages } : {}),
    }, exec))
    return { calls, change, read, session }
  }

  it.each([
    { from: undefined, to: [1], held: [1], fresh: [], status: 502 },
    { from: [1], to: undefined, held: [1], fresh: ['two', 'three'], status: 502 },
    { from: [1, 3], to: [2, 3], held: [3], fresh: ['two'], status: 503 },
    { from: [2], to: [2], held: [2], fresh: [], status: 503 },
  ])('protects $held when switching from $from to $to after HTTP $status', async ({ from, to, held, fresh, status }) => {
    const { calls, change, read } = await setup(async call => call === 1 ? refusal(status) : undefined)
    const prior = await read(from)
    expect(JSON.parse(prior.split('\n')[0]!)).toMatchObject({ pdf_order_check_pages: from ?? [1, 2, 3] })
    expect(calls[0]?.id).toBeTruthy()
    await change('v2')
    const result = await read(to)
    expect(calls.slice(1).map(call => call.pages)).toEqual(fresh.length ? [fresh] : [])
    expect(JSON.parse(result.split('\n')[0]!)).toMatchObject({ pdf_order_check_pages: held, cloud_ocr_pages: fresh.length })
    const before = calls.length
    await change('v1')
    await read(from)
    expect(calls.slice(before)).toEqual(status === 502 ? [] : [calls[0]])
  })

  it('protects the union of pending ranges without blocking a free page', async () => {
    const { calls, change, read } = await setup(async call => call <= 2 ? refusal(502) : undefined)
    await read([1])
    await change('v2')
    await read([2])
    await change('v3')
    const result = await read()
    expect(calls.map(call => call.pages)).toEqual([['one'], ['two'], ['three']])
    expect(JSON.parse(result.split('\n')[0]!)).toMatchObject({ pdf_order_check_pages: [1, 2], cloud_ocr_pages: 1 })
    expect(await read([3])).toContain('v3-three')
    expect(calls).toHaveLength(3)
  })

  it('preserves a pending notice even when the current version has cached text', async () => {
    const { calls, change, read } = await setup(async call => call === 2 ? refusal(502) : undefined)
    expect(await read([1])).toContain('v1-one')
    await change('v2')
    await read([1])
    await change('v1')
    const result = await read([1])
    expect(result).toContain('v1-one')
    expect(JSON.parse(result.split('\n')[0]!)).toMatchObject({ pdf_order_check_pages: [1], cached_pages: [1], cloud_ocr_pages: 0 })
    expect(calls).toHaveLength(2)
  })

  it.each([
    { from: undefined, to: [1] },
    { from: [1], to: undefined },
  ])('refuses $to while another version is uploading $from', async ({ from, to }) => {
    const sent = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    const { calls, change, read } = await setup(async (call) => {
      if (call > 1) return
      sent.resolve(undefined)
      await release.promise
      return
    })
    const first = read(from)
    try {
      await sent.promise
      await change('v2')
      await expect(read(to)).rejects.toMatchObject({ code: 'OCR_CONCURRENT_READER' })
      expect(calls).toHaveLength(1)
    } finally {
      release.resolve(undefined)
      await first
    }
  })

  it('keeps orders and completed text scoped to the login and version', async () => {
    const { calls, change, read, session } = await setup(async call => call === 1 ? refusal(502) : undefined)
    await read([1])
    Object.assign(session, { token: 'other-login' })
    await expect(read([1])).rejects.toThrow('核对订单')
    expect(calls).toHaveLength(1)
    await change('v1')
    expect(await read([1])).toContain('v1-one')
    expect(await read([1])).toContain('v1-one')
    await change('v2')
    expect(await read([1])).toContain('v2-one')
    expect(calls).toHaveLength(3)
    expect(new Set(calls.map(call => call.id)).size).toBe(3)
    Object.assign(session, { token: 'device-session' })
    await expect(read([1])).rejects.toThrow('核对订单')
    expect(calls).toHaveLength(3)
    await change('v2')
    const back = await read([1])
    expect(back).not.toContain('v2-one')
    expect(JSON.parse(back.split('\n')[0]!)).toMatchObject({ pdf_order_check_pages: [1] })
    expect(calls).toHaveLength(3)
  })
})

it('applies the agent’s current OCR declaration to byte limits, modes and page reuse', async () => {
  let version = 'v1'
  const cloud = vi.fn(() => ({ page_count: 1, pages: [{ index: 0, text: 'recognized', finish_reason: 'stop' }] }))
  const grant = serve(cloud)
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
    if (typeof init?.body !== 'string' || !init.body.includes('capabilities')) return grant(input, init)
    return Promise.resolve(Response.json({ schema_version: 1, models: [], tools: {
      ocr: { model: 'ocr', version, formats: ['gif'], max_bytes: 100 * 1024 * 1024, fields: { purpose: { enum: ['text_recognition'] } } },
    } }))
  })
  const { registered, readBytes } = await mount()
  const lookup = tool(registered, 'media_capabilities')
  const parse = tool(registered, 'parse_document')
  const exec = { agent: { session: { id: 'document-session' } }, signal: new AbortController().signal }
  const args = { path: 'sample.gif', source: 'cloud' }
  await lookup.execute({}, exec)
  await parse.execute(args, exec)
  expect(readBytes).toHaveBeenLastCalledWith(expect.anything(), exec.signal, 100 * 1024 * 1024)
  await expect(parse.execute({ ...args, purpose: 'rich_layout_recognition' }, exec)).rejects.toThrow('OCR')
  await parse.execute(args, exec)
  expect(cloud).toHaveBeenCalledTimes(1)
  version = 'v2'
  await lookup.execute({}, exec)
  await parse.execute(args, exec)
  expect(cloud).toHaveBeenCalledTimes(2)
})

it('allows fewer pages after a declared byte limit rejected a PDF before creating any order', async () => {
  const profileDir = await mkdtemp(join(tmpdir(), 'qc-ocr-limits-'))
  profiles.push(profileDir)
  const sourceText = textPdf(['first', 'second'])
  const bytes = Buffer.from(sourceText)
  const one = (await selectPdfPages(bytes, [0])).length
  const two = (await selectPdfPages(bytes, [0, 1])).length
  expect(two).toBeGreaterThan(one)
  const maxBytes = Math.floor((one + two) / 2)
  const cloud = vi.fn(() => ({ page_count: 1, pages: [{ index: 0, text: 'received', finish_reason: 'stop' }] }))
  const grant = serve(cloud)
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
    if (typeof init?.body !== 'string' || !init.body.includes('capabilities')) return grant(input, init)
    return Promise.resolve(Response.json({ schema_version: 1, models: [], tools: {
      ocr: { model: 'ocr', version: 'v1', formats: ['pdf'], max_bytes: maxBytes },
    } }))
  })
  const { registered } = await mount({ profileDir, sourceText })
  const exec = { agent: { session: { id: 'pdf-limit' } }, signal: new AbortController().signal }
  await tool(registered, 'media_capabilities').execute({}, exec)
  const parse = tool(registered, 'parse_document')
  const args = { path: 'sample.pdf', source: 'cloud' }
  const declined = String(await parse.execute({ ...args, pages: [1, 2] }, exec))
  expect(declined).toContain('文件未上传')
  expect(JSON.parse(declined.split('\n')[0]!)).toMatchObject({ cloud_ocr_pages: 0 })
  expect(cloud).not.toHaveBeenCalled()
  expect(String(await parse.execute({ ...args, pages: [1] }, exec))).toContain('received')
  expect(cloud).toHaveBeenCalledOnce()
})

/** A valid source with a large unreferenced gap before its cross-reference table. */
async function mountLarge(count: number, size = 500 * 1024 * 1024, profileDir?: string) {
  const context = await mount(profileDir ? { profileDir } : {})
  const raw = textPdf(Array.from({ length: count }, (_, i) => 'original-' + String(i + 1)))
  const start = raw.indexOf('xref\n')
  // Give the gap a stream length. A long run of PDF whitespace after
  // an object is legal, but makes a look-ahead scan consume the entire gap.
  const id = 4 + 2 * count
  const tail = raw.slice(start).replace('0 ' + String(id) + '\n', '0 ' + String(id + 1) + '\n')
    .replace('trailer', String(start).padStart(10, '0') + ' 00000 n \ntrailer')
    .replace('/Size ' + String(id), '/Size ' + String(id + 1))
  const closing = '\nendstream\nendobj\n'
  let offset = size - tail.length - closing.length
  const footer = () => Buffer.from(closing + tail.replace(/startxref\n\d+/u, 'startxref\n' + String(offset + closing.length)))
  offset = size - footer().length
  const suffix = footer()
  const header = (bytes: number) => Buffer.from(raw.slice(0, start) + String(id) + ' 0 obj\n<< /Length '
    + String(bytes).padStart(10, ' ') + ' >>\nstream\n')
  const prefix = header(offset - header(0).length)
  context.stat.mockResolvedValue({ type: 'file', version: 'one', size })
  context.readByteRange.mockImplementation(async (_, range) => {
    const result = new Uint8Array(range.length)
    const begin = range.offset
    if (begin < prefix.length) result.set(prefix.subarray(begin, begin + result.length))
    if (begin + result.length > offset) {
      result.set(suffix.subarray(Math.max(0, begin - offset), begin + result.length - offset), Math.max(0, offset - begin))
    }
    return result
  })
  return { ...context, parse: tool(context.registered, 'parse_document') }
}

async function mountAnnotatedBook() {
  const profileDir = await mkdtemp(join(tmpdir(), 'qc-ocr-host-'))
  profiles.push(profileDir)
  const sent: string[][] = []
  const request = vi.fn(serve(async (_url, body) => {
    const file = body.get('file') as File
    const labels = (await readPdfText(new Uint8Array(await file.arrayBuffer()))).map(page => page.text)
    sent.push(labels)
    return { page_count: labels.length, pages: labels.map((text, index) => ({ text, index, finish_reason: 'stop' })) }
  }))
  vi.stubGlobal('fetch', request)
  const { registered, readBytes, writeText } = await mount({ profileDir })
  readBytes.mockResolvedValue(Buffer.from(annotatedPdf({ count: 255, pages: [237, 238] })))
  const parse = tool(registered, 'parse_document')
  // A fresh session object on each call exercises the persistent checkpoint independently of the live session cache.
  const execute = (args: unknown, callId: string) => parse.execute(args, { agent: { session: { id: 'book' } }, callId })
  return { execute, sent, request, writeText }
}

describe('PDF batch admission, continuity and diagnostics', () => {
  it.each(['local', 'auto', 'cloud'])('extracts only the selected annotated pages with checkpoints enabled (%s)', async (source) => {
    const { execute, sent, request, writeText } = await mountAnnotatedBook()
    await execute({ path: 'book.pdf', source, pages: [238, 237], output_path: 'selection.json' }, 'selected')
    const result: unknown = JSON.parse(writeText.mock.calls[0]![1])
    expect(result).toMatchObject({
      source_page_count: 255, page_count: 2,
      pages: [{ index: 236, text: 'Page 237' }, { index: 237, text: 'Page 238' }],
      processing: { selected_pages: [237, 238], unresolved_pages: [], cloud_ocr_pages: source === 'cloud' ? 2 : 0 },
    })
    expect(result).not.toHaveProperty('processing.oversized_or_unsplittable_pages')
    if (source === 'cloud') expect(sent).toEqual([['Page 237', 'Page 238']])
    else expect(request).not.toHaveBeenCalled()
  }, 30_000)

  it('fills only the two annotated gaps when resuming a 255-page cloud read', async () => {
    const { execute, sent, writeText } = await mountAnnotatedBook()
    const args = { path: 'book.pdf', source: 'cloud' }
    const all = Array.from({ length: 255 }, (_, index) => index + 1)
    const completed = all.filter(page => page !== 237 && page !== 238)
    await execute({ ...args, pages: completed }, 'first')
    expect(sent.flat()).toEqual(completed.map(page => 'Page ' + String(page)))
    sent.length = 0
    await execute({ ...args, output_path: 'book.json' }, 'resume')
    expect(JSON.parse(writeText.mock.calls[0]![1])).toMatchObject({
      page_count: 255, pages: all.map(page => ({ index: page - 1, text: 'Page ' + String(page) })),
      processing: { cached_pages: completed, cloud_ocr_pages: 2, unresolved_pages: [] },
    })
    const retry = String(await execute({ ...args, pages: [237, 238] }, 'review'))
    expect(JSON.parse(retry.split('\n')[0]!)).toMatchObject({ cached_pages: [237, 238], cloud_ocr_pages: 0 })
    expect(sent).toEqual([['Page 237', 'Page 238']])
  }, 45_000)

  it('reads the selected original pages of a 500 MiB file without reading the gap or contacting the network', async () => {
    const { parse, readByteRange, readBytes } = await mountLarge(23)
    const request = vi.fn()
    vi.stubGlobal('fetch', request)
    const result = String(await parse.execute({ path: 'case.pdf', pages: [23, 2], source: 'local' }))
    expect(result).toContain('Page 2\noriginal-2\n\nPage 23\noriginal-23')
    expect(JSON.parse(result.split('\n')[0]!)).toMatchObject({ source_page_count: 23, selected_pages: [2, 23] })
    expect(readByteRange.mock.calls.reduce((n, [, { length }]) => n + length, 0)).toBeLessThan(1024 * 1024)
    expect(readBytes).not.toHaveBeenCalled()
    expect(request).not.toHaveBeenCalled()
  }, 30_000)

  it('rejects an invalid file size or a changed version before any paid operation', async () => {
    const { parse, stat, readByteRange } = await mountLarge(2)
    const request = vi.fn()
    vi.stubGlobal('fetch', request)
    stat.mockResolvedValueOnce({ type: 'file', version: 'a', size: Number.MAX_SAFE_INTEGER + 1 })
    await expect(parse.execute({ path: 'case.pdf' })).rejects.toThrow()
    expect(readByteRange).not.toHaveBeenCalled()
    stat.mockResolvedValueOnce({ type: 'file', version: 'old', size: 500 * 1024 * 1024 })
    await expect(parse.execute({ path: 'case.pdf', source: 'cloud' })).rejects.toThrow('PDF changed')
    expect(request).not.toHaveBeenCalled()
  }, 30_000)

  it.each([false, true])('resumes only the missing pages with the same order after a restart (%s)', async (restart) => {
    const dir = restart ? await mkdtemp(join(tmpdir(), 'qc-ocr-host-')) : undefined
    if (dir) profiles.push(dir)
    const exec = { agent: { session: { id: 'case-session' } }, callId: 'first' }
    const opts = { path: 'case.pdf', source: 'cloud' }
    const sent: string[][] = []
    const orders: string[] = []
    const grant = serve(() => { throw new Error('unexpected grant') })
    vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
      if (!(init?.body instanceof FormData)) return grant(input, init)
      orders.push(new Headers(init.headers).get('x-qingclaw-request-id')!)
      const file = init.body.get('file') as File
      expect(file.size).toBeLessThanOrEqual(20 * 1024 * 1024)
      const labels = (await readPdfText(new Uint8Array(await file.arrayBuffer()))).map(page => page.text)
      sent.push(labels)
      if (sent.length === 2) return new Response('', { status: 503 })
      return Response.json({ page_count: labels.length, pages: labels.map((text, index) => ({ text, index, finish_reason: 'stop' })) })
    })
    vi.spyOn(localDocument, 'readLocalDocument').mockImplementation(async (bytes) => {
      const pages = (await readPdfText(bytes)).map((_, index) => ({
        index, text: '', source: 'unresolved' as const, finish_reason: 'unresolved',
      }))
      return {
        pages, page_count: pages.length, processing: {
          text_layer_pages: 0, local_ocr_pages: 0, cloud_ocr_pages: 0, unresolved_pages: pages.map(p => p.index + 1),
        },
      }
    })
    const first = await mountLarge(35, 24 * 1024 * 1024, dir)
    const partial = String(await first.parse.execute(opts, exec))
    expect(JSON.parse(partial.split('\n')[0]!)).toMatchObject({
      processed_pages: 35, confirmed_cloud_ocr_pages: 16, cloud_ocr_pages: null,
      unresolved_pages: Array.from({ length: 19 }, (_, i) => i + 17),
    })
    expect(sent).toHaveLength(2)
    if (dir) {
      contexts.splice(contexts.indexOf(first.ctx), 1)
      await first.ctx.fiber.dispose()
      const db = await readFile(join(dir, 'qingclaw-pdf-progress', 'resume-v1.sqlite'))
      for (const value of ['original-1', 'case.pdf', 'device-session', orders[1]!]) expect(db.includes(value)).toBe(false)
    }
    const next = dir ? await mountLarge(35, 24 * 1024 * 1024, dir) : first
    const retry = String(await next.parse.execute(opts, { agent: { session: restart ? { id: 'case-session' } : exec.agent.session }, callId: 'resume' }))
    expect(sent.map(batch => batch[0])).toEqual(['original-1', 'original-17', 'original-17', 'original-33'])
    expect(orders[1]).toBe(orders[2])
    expect(new Set(orders).size).toBe(3)
    expect(JSON.parse(retry.split('\n')[0]!)).toMatchObject({
      cached_pages: Array.from({ length: 16 }, (_, i) => i + 1), cloud_ocr_pages: 19, unresolved_pages: [],
    })
    expect(retry).toContain('Page 35\noriginal-35')
  }, 45_000)

  it('bounds stalled cloud time independently and recovers local text without waiting for the tool deadline', async () => {
    const grant = serve(() => { throw new Error('unexpected grant') })
    let aborted = false
    vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
      if (!(init?.body instanceof FormData)) return grant(input, init)
      return new Promise((_resolve, reject) => init.signal?.addEventListener('abort', () => {
        aborted = true
        reject(new DOMException('Timeout', 'TimeoutError'))
      }))
    })
    const { registered } = await mount({ sourceText: textPdf(['safe-local']), ocrCloudTimeoutMs: 1_000 })
    const preview = String(await tool(registered, 'parse_document').execute({ path: 'weak.pdf', source: 'cloud' }))
    expect(preview).toContain('safe-local')
    expect(preview).toContain('"cloud_ocr_pages":null')
    expect(aborted).toBe(true)
  })

  it.each(['ocr', 'upload'])('retains the order warning when the %s deadline expires first', async (deadline) => {
    const limit = new AbortController()
    const timeout = AbortSignal.timeout.bind(AbortSignal)
    const budget = 1_003
    vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => ms === budget ? limit.signal : timeout(ms))
    const grant = serve(() => { throw new Error('unexpected grant') })
    vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
      if (!(init?.body instanceof FormData)) return grant(input, init)
      return new Promise((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => { reject(new DOMException('Timeout', 'TimeoutError')) }, { once: true })
        if (deadline === 'ocr') limit.abort(new DOMException('Timeout', 'TimeoutError'))
      })
    })
    const { registered } = await mount({ sourceText: textPdf(['safe-local']), ocrCloudTimeoutMs: budget })
    const preview = String(await tool(registered, 'parse_document').execute({ path: 'weak.pdf', source: 'cloud' }))
    expect(JSON.parse(preview.split('\n')[0]!)).toMatchObject({ cloud_ocr_pages: null, pdf_order_check_pages: [1] })
    expect(preview).toContain('safe-local')
    expect(preview).toContain('Cloud OCR timed out. Check the order before retrying.')
  })

  it.each(['success', 'duplicate', 'pending', 'invalid'])(
    'keeps a completed PDF response across a wall clock jump (%s)', async (result) => {
      const upload = vi.fn(() => {
        vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 100_000)
        if (result === 'duplicate') return new Response('', { status: 409 })
        if (result === 'pending') return Response.json({ error: { code: 'billing_pending' } }, { status: 502 })
        if (result === 'invalid') return new Response('{')
        return Response.json({ page_count: 1, pages: [{ index: 0, text: 'verified', finish_reason: 'stop' }] })
      })
      vi.stubGlobal('fetch', serve(upload))
      const { registered } = await mount({ sourceText: textPdf(['safe-local']) })
      const parse = tool(registered, 'parse_document')
      const agent = { session: { id: 'late-pdf' } }
      const read = async () => String(await parse.execute({ path: 'late.pdf', source: 'cloud' }, { agent }))
      const first = await read()
      const second = await read()
      expect(upload).toHaveBeenCalledOnce()
      if (result === 'success') {
        expect(first).toContain('verified')
        expect(JSON.parse(second.split('\n')[0]!)).toMatchObject({ cloud_ocr_pages: 0, cached_pages: [1] })
      } else {
        expect(first).toContain('safe-local')
        expect(JSON.parse(second.split('\n')[0]!)).toMatchObject({ pdf_order_check_pages: [1] })
      }
    },
  )

  it('reports a readable page with a pending order as partial without sending page numbers', async () => {
    const upload = vi.fn(() => new Response('{'))
    const api = serve(upload)
    const reports: string[] = []
    vi.stubGlobal('fetch', async (input: string | URL, init?: RequestInit) => {
      if (!String(input).endsWith('/ocr_diagnostics')) return api(input, init)
      if (typeof init?.body !== 'string') throw new Error('Expected a JSON diagnostics body')
      reports.push(init.body)
      return new Response(null, { status: 204 })
    })
    const { registered } = await mount({ sourceText: textPdf(['first', 'second']), ocrDiagnostics: true })
    const parse = tool(registered, 'parse_document')
    const args = { path: 'case.pdf', source: 'cloud' }
    const exec = { agent: { session: { id: 'read' } } }
    await parse.execute(args, exec)
    const preview = String(await parse.execute({ ...args, pages: [2] }, exec))
    expect(JSON.parse(preview.split('\n')[0]!)).toMatchObject({ pdf_order_check_pages: [2], unresolved_pages: [] })
    expect(upload).toHaveBeenCalledOnce()
    await vi.waitFor(() => { expect(reports).toHaveLength(2) })
    for (const body of reports) {
      expect(JSON.parse(body)).toMatchObject({ outcome: 'partial' })
      expect(body).not.toContain('pdf_order_check_pages')
    }
  })

  it('reports only enabled counters, never local-only reads, paths, raw errors or extracted text', async () => {
    const { registered } = await mount({ sourceText: textPdf(['sensitive-body']), ocrDiagnostics: true })
    const request = vi.fn(async (_url: URL, _init: RequestInit) => new Response(null, { status: 503 }))
    vi.stubGlobal('fetch', request)
    const parse = tool(registered, 'parse_document')
    await parse.execute({ path: 'private-file.pdf', source: 'local' })
    expect(request).not.toHaveBeenCalled()
    const preview = await parse.execute({ path: 'private-file.pdf' })
    expect(preview).toContain('sensitive-body')
    await vi.waitFor(() => { expect(request).toHaveBeenCalledOnce() })
    const [url, init] = request.mock.calls[0]!
    expect(url.href).toBe('https://platform.test/auth-api/v0/dsh/ocr_diagnostics')
    if (typeof init.body !== 'string') throw new Error('Missing diagnostics body')
    const { platform, event_id, elapsed_ms, ...fields } = JSON.parse(init.body) as Record<string, unknown>
    expect(platform).toBeTypeOf('string')
    expect(event_id).toBeTypeOf('string')
    expect(elapsed_ms).toBeTypeOf('number')
    expect(fields).toEqual({
      policy_revision: 1, quality_mode: 'fast', local_status: 'none', cloud_status: 'none', cached_pages: 0, number_warnings: 0,
      mode: 'auto', outcome: 'ok', pages: 1, local_pages: 0, cloud_pages: 0, text_pages: 1,
      review_pages: 0, unresolved_pages: 0, large_pdf: false,
    })
  })
})

it.each(['before-upload', 'after-upload', 'cached'] as const)(
  'keeps one login for a cloud image read across a silent account change (%s)', async (stage) => {
    const uploads: string[] = []
    vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
      const request = new Request(input, init)
      if (new URL(request.url).pathname.endsWith('/model_key')) {
        const key = request.headers.get('x-dsh-auth-token') === 'device-session' ? 'first' : 'second'
        return Response.json({ code: 0, data: { biz_code: 0, biz_data: { direct_tools: true, api_key: key } } })
      }
      const account = request.headers.get('authorization') === 'Bearer first' ? 'first' : 'second'
      uploads.push(account)
      if (stage === 'after-upload') Object.assign(session, { token: 'new-session' })
      return Response.json({ page_count: 1, pages: [{ index: 0, text: account + ' account result', finish_reason: 'stop' }] })
    })
    const { registered, session, readBytes, writeText } = await mount({ sourceText: 'synthetic image' })
    const parse = tool(registered, 'parse_document')
    const exec = { agent: { session: { id: 'one' } }, signal: new AbortController().signal }
    const args = { path: 'image.png', source: 'cloud' }
    if (stage === 'cached') {
      expect(String(await parse.execute(args, exec))).toContain('first account result')
      Object.assign(session, { token: 'new-session' })
      expect(String(await parse.execute(args, exec))).toContain('second account result')
      expect(uploads).toEqual(['first', 'second'])
      return
    }
    if (stage === 'before-upload') {
      readBytes.mockImplementationOnce(async () => {
        Object.assign(session, { token: 'new-session' })
        return Buffer.from('synthetic image')
      })
    }
    await expect(parse.execute({ ...args, output_path: 'output.json' }, exec)).rejects.toMatchObject({ code: 'ABORTED' })
    expect(writeText).not.toHaveBeenCalled()
    expect(uploads).toEqual(stage === 'before-upload' ? [] : ['first'])
  },
)

it('stops before the next PDF upload when a different login replaces the original grant', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'qc-ocr-host-'))
  profiles.push(dir)
  const grant = serve(() => { throw new Error('unexpected grant') })
  let batches = 0
  vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
    if (!(init?.body instanceof FormData)) return grant(input, init)
    batches++
    Object.assign(session, { token: 'different-session' })
    const pages = Array.from({ length: 16 }, (_, index) => ({ index, text: 'verified', finish_reason: 'stop' }))
    return Response.json({ page_count: pages.length, pages })
  })
  const { parse, session } = await mountLarge(17, 24 * 1024 * 1024, dir)
  const exec = { agent: { session: { id: 'case-session' } }, callId: 'first' }
  await expect(parse.execute({ path: 'case.pdf', source: 'cloud' }, exec)).rejects.toMatchObject({ code: 'ABORTED' })
  expect(batches).toBe(1)
}, 45_000)

describe('read-only PDF receipt recovery', () => {
  async function interrupted(count: number, pages?: number[]) {
    const profileDir = await mkdtemp(join(tmpdir(), 'qc-ocr-receipt-'))
    profiles.push(profileDir)
    const sourceText = textPdf(Array.from({ length: count }, (_, i) => 'Local ' + (i + 1)))
    const originals = pages ?? Array.from({ length: count }, (_, i) => i + 1)
    const receipt = {
      page_count: originals.length,
      pages: originals.map((page, index) => ({ index, text: 'Restored ' + page, finish_reason: 'stop' })),
    }
    const submissions: Headers[] = []
    const lookups: Request[] = []
    const grant = serve(() => { throw new Error('unexpected request') })
    const id = 'x-qingclaw-request-id'
    const secret = 'x-qingclaw-ocr-recovery-key'
    let reply: () => Response = () => Response.json(receipt, { headers: { [id]: submissions[0]!.get(id)! } })
    vi.stubGlobal('fetch', async (input: string | URL, init?: RequestInit) => {
      if (init?.body instanceof FormData) {
        submissions.push(new Headers(init.headers))
        // The gateway settled this order but the transport lost the response body.
        return Response.json(null)
      }
      if (String(input).endsWith('/tools/ocr/result')) {
        lookups.push(new Request(input, init))
        return reply()
      }
      return grant(input, init)
    })
    async function read(selection = pages, source = 'cloud') {
      const { registered, ctx } = await mount({ profileDir, sourceText })
      try {
        return String(await tool(registered, 'parse_document').execute({ path: 'book.pdf', source, pages: selection }, {
          agent: { session: { id: 'pdf-receipt-test' } }, callId: 'original',
        }))
      } finally {
        contexts.splice(contexts.indexOf(ctx), 1)
        await ctx.fiber.dispose()
      }
    }
    expect(await read()).toContain('pdf_order_check_pages')
    expect(submissions).toHaveLength(1)
    const key = submissions[0]!.get(secret)!
    expect(key).toMatch(/^[a-zA-Z0-9_-]{43}$/u)
    expect((await readFile(join(profileDir, 'qingclaw-pdf-progress', 'resume-v1.sqlite'))).includes(key)).toBe(false)
    return { read, submissions, lookups, key, id, secret, receipt, respond: (fn: () => Response) => { reply = fn } }
  }

  it.each([
    { count: 2, pages: undefined, selected: 2 },
    { count: 3, pages: [1, 3], selected: 3 },
    { count: 255, pages: [237, 238], selected: 238 },
  ])('restores a paid group when reopening a subset of a $count-page file', async ({ count, pages, selected }) => {
    const { read, submissions, lookups, key, id, secret } = await interrupted(count, pages)
    const first = await read([selected])
    expect(first).toContain('Restored ' + selected)
    expect(first).not.toContain('Restored ' + (pages?.[0] ?? 1))
    expect(first).not.toContain(key)
    const second = await read()
    expect(second).toContain('Restored ' + (pages?.[0] ?? 1))
    expect(second).not.toContain('pdf_order_check_pages')
    expect(JSON.parse(second.split('\n')[0]!)).toMatchObject({ cached_pages: pages ?? [1, 2], cloud_ocr_pages: 0 })
    expect(submissions).toHaveLength(1)
    expect(lookups).toHaveLength(1)
    const lookup = lookups[0]!
    expect(lookup).toMatchObject({
      url: 'https://gateway.test/auth-api/v0/dsh/tools/ocr/result', method: 'GET', body: null,
      credentials: 'omit', redirect: 'error', cache: 'no-store',
    })
    expect(lookup.headers.get(id)).toBe(submissions[0]!.get(id))
    expect(lookup.headers.get(secret)).toBe(key)
    expect(lookup.headers.get('authorization')).toBe('Bearer gateway-key')
    expect(lookup.headers.has('x-dsh-auth-token')).toBe(false)
  })

  it('keeps waiting through missing, mismatched and malformed results without creating another order', async () => {
    const { read, submissions, lookups, id, receipt, respond } = await interrupted(3, [1, 3])
    const headers = { [id]: submissions[0]!.get(id)! }
    const replies = [
      () => new Response(null, { status: 404 }),
      () => Response.json(receipt, { headers: { [id]: 'another-order' } }),
      () => Response.json({ ...receipt, page_count: 1 }, { headers }),
      () => Response.json({ ...receipt, pages: [...receipt.pages].reverse() }, { headers }),
      () => Response.json(receipt, { headers: { ...headers, 'content-length': '60000000' } }),
      () => { throw new TypeError('network unavailable') },
    ]
    await read([1], 'local')
    expect(lookups).toHaveLength(0)
    for (const fail of replies) {
      respond(fail)
      const result = await read()
      expect(result).not.toContain('Restored')
      expect(result).toContain('pdf_order_check_pages')
    }
    respond(() => Response.json(receipt, { headers }))
    expect(await read()).toContain('Restored 3')
    expect(lookups).toHaveLength(replies.length + 1)
    expect(submissions).toHaveLength(1)
  })
})

it('looks up the original order after closing a read during upload', async () => {
  const profileDir = await mkdtemp(join(tmpdir(), 'qc-closed-ocr-'))
  profiles.push(profileDir)
  const controller = new AbortController()
  const grant = serve(() => { throw new Error('Unexpected request') })
  const methods: string[] = []
  let id = ''
  vi.stubGlobal('fetch', async (input: string | URL, init?: RequestInit) => {
    if (init?.body instanceof FormData) {
      methods.push('POST')
      id = new Headers(init.headers).get('x-qingclaw-request-id')!
      controller.abort()
      throw controller.signal.reason
    }
    if (!String(input).endsWith('/tools/ocr/result')) return grant(input, init)
    methods.push(String(init?.method))
    return Response.json({ page_count: 1, pages: [{ index: 0, text: 'Original OCR', finish_reason: 'stop' }] },
      { headers: { 'X-QingClaw-Request-ID': id } })
  })
  const read = async (signal: AbortSignal) => {
    const { registered, ctx } = await mount({ profileDir, sourceText: textPdf(['Local copy']) })
    try {
      return await tool(registered, 'parse_document').execute({ path: 'report.pdf', source: 'cloud' }, {
        agent: { session: { id: 'pdf-close-test' } }, signal, callId: 'original',
      })
    } finally {
      contexts.splice(contexts.indexOf(ctx), 1)
      await ctx.fiber.dispose()
    }
  }
  await expect(read(controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
  await expect(read(new AbortController().signal)).resolves.toContain('Original OCR')
  expect(methods).toEqual(['POST', 'GET'])
})
