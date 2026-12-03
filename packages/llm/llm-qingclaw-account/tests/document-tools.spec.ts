/** Document recognition and speech transcription tools: upload, mapping, and failures. */
import { Buffer } from 'node:buffer'
import { posix } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { PlatformSession } from '@deepseek-ai/dsh-deepseek-account'
import { LlmRuntime } from '@deepseek-ai/dsh-llm'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as QingClawAccount from '../src/index.ts'
import * as localDocument from '../src/local-document.ts'
import { readPdfText } from '../src/local-pdf.ts'
import * as macOcr from '../src/mac-document-ocr.ts'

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

/** Each PDF page carries its own marker so a reduced cloud upload can be inspected independently. */
function textPdf(markers: string[]): string {
  const pageRefs = markers.map((_, index) => `${4 + index * 2} 0 R`)
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Count ${markers.length} /Kids [${pageRefs.join(' ')}] >>`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ]
  for (const [index, marker] of markers.entries()) {
    const commands = `BT /F1 12 Tf 20 60 Td (${marker}) Tj ET`
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 240 100] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + index * 2} 0 R >>`,
      `<< /Length ${commands.length} >>\nstream\n${commands}\nendstream`,
    )
  }
  let pdf = '%PDF-1.4\n'
  const offsets = ['0000000000 65535 f ']
  for (const [index, body] of objects.entries()) {
    offsets.push(`${String(pdf.length).padStart(10, '0')} 00000 n `)
    pdf += `${index + 1} 0 obj\n${body}\nendobj\n`
  }
  return pdf + `xref\n0 ${offsets.length}\n${offsets.join('\n')}\ntrailer << /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${pdf.length}\n%%EOF`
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

describe('parse_document', () => {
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

  it('reads from the active session, uploads the file to the account website and joins recognized pages', async () => {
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
      return { page_count: 1, pages: [{ index: 0, text: 'x', finish_reason: 'stop' }] }
    }))
    const { registered } = await mount()

    await tool(registered, 'parse_document').execute({ source: 'cloud', path: 'deck.pptx', purpose: 'rich_layout_recognition' })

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
    const preview = String(await parse.execute({ source: 'cloud', path: 'book.pdf' }, exec))
    expect(preview).toHaveLength(200_000)
    expect(preview).toContain('"cloud_ocr_pages":3')
    expect(preview).toMatch(/甲+$/u)
    expect(writeText).not.toHaveBeenCalled()

    const receipt = await parse.execute({ source: 'cloud', path: 'book.pdf', output_path: 'book.json' }, exec)
    expect(writeText).toHaveBeenCalledTimes(1)
    const [target, saved, intent] = writeText.mock.calls[0]!
    expect(target.displayPath).toBe('/session/book/book.json')
    expect(intent).toEqual({ kind: 'createIfAbsent' })
    expect(JSON.parse(saved)).toMatchObject({ ...result, processing: { cloud_ocr_pages: 3 } })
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

  it('rejects a read-only session before charging for OCR output', async () => {
    const request = vi.fn(serve(() => ({})))
    vi.stubGlobal('fetch', request)
    const { registered, writeText } = await mount({ readOnly: true })

    await expect(tool(registered, 'parse_document').execute({ source: 'cloud', path: 'book.pdf', output_path: 'book.json' }))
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
