/** Check what reaches the cloud callback after PDF page selection. */
import { LlmError } from '@deepseek-ai/dsh-llm'
import { describe, expect, it, vi } from 'vitest'
import { DocumentReader } from '../src/document-reader.ts'
import * as localDocument from '../src/local-document.ts'
import { readPdfText, selectPdfPages } from '../src/local-pdf.ts'
import { MediaArgumentError } from '../src/media.ts'
import { processingTotals } from '../src/ocr-output.ts'
import { readPdfBatches, type PdfInput, type PendingBatch } from '../src/pdf-batches.ts'
import { PdfUploadRefusal, pythonPdf } from '../src/pdf-range-python.ts'
import { textPdf } from './annotated-pdf.ts'

const runtime = process.env.DSH_PRIMARY_RUNTIME
const note = 'FirstNote'.repeat(4096)
const forms = ['inline resources', 'indirect resources', 'indirect XObject dictionary'] as const
const files = ['catalog names', 'catalog AF', 'page AF', 'page attachment'] as const
interface Stamp {
  labels?: boolean
  flags?: number
  rect?: string
  attributes?: string
  stateful?: boolean
  unused?: boolean
  attached?: boolean
}
type Sample = typeof forms[number] | typeof files[number] | 'annotated resources' | 'document properties' | 'thumbnail' | Stamp
type Mode = 'memory' | 'range'

function stream(body: string, attributes = '') {
  return '<< ' + attributes + ' /Length ' + String(body.length) + ' >>\nstream\n' + body + '\nendstream'
}

// In the shared-resource cases, only the second page draws the form.
function sample(kind: Sample, mode: Mode, mixed = false): Uint8Array | PdfInput {
  const font = '/Font << /F1 3 0 R >>'
  const table = '<< /Shared 8 0 R >>'
  const resources = '<< ' + font + ' /XObject ' + table + ' >>'
  let catalog = ''
  let page = ''
  let shared = '<< ' + font + ' >>'
  let draw = ''
  let extra = [
    '<< /Type /Filespec /F (extra.txt) /UF (extra.txt) /AFRelationship /Data /EF << /F 9 0 R /UF 9 0 R >> >>',
    stream('AdditionalNote', '/Type /EmbeddedFile /Subtype /text#2Fplain'),
  ]
  switch (kind) {
    case 'thumbnail':
      page = '/Thumb 8 0 R'
      extra = [stream('PagePreviewBytes', '/Type /XObject /Subtype /Image /ColorSpace /DeviceGray /Width 16 /Height 1 /BitsPerComponent 8')]
      break
    case 'document properties':
      catalog = '/Outlines 9 0 R /PageLabels << /Nums [0 << /P (InnerLabel) /S /D >>] >>'
      page = '/Annots [12 0 R]'
      extra = [
        '<< /Title (WholeTitle) /ProjectName (InternalProject) >>',
        '<< /Type /Outlines /First 10 0 R /Last 10 0 R /Count 2 >>',
        '<< /Title (OtherHeading) /Parent 9 0 R /First 11 0 R /Last 11 0 R /Count 1 /Dest [5 0 R /Fit] >>',
        '<< /Title (FirstHeading) /Parent 10 0 R /Dest [4 0 R /Fit] >>',
        '<< /Type /Annot /Subtype /Square /Rect [5 5 40 30] /Contents (' + note + ') /F 4 /AP << /N 13 0 R >> >>',
        stream('q 1 0 0 rg 0 0 35 25 re f Q', '/Type /XObject /Subtype /Form /BBox [0 0 35 25] /Resources << >>'),
      ]
      break
    case 'catalog names': catalog = '/Names << /EmbeddedFiles << /Names [(extra.txt) 8 0 R] >> >>'; break
    case 'catalog AF': catalog = '/AF [8 0 R]'; break
    case 'page AF': page = '/AF [8 0 R]'; break
    case 'page attachment':
      page = '/Annots [10 0 R]'
      extra.push('<< /Type /Annot /Subtype /FileAttachment /Rect [5 5 40 30] /FS 8 0 R >>')
      break
    default:
      if (typeof kind !== 'string') {
        if (kind.labels) catalog = '/PageLabels << /Nums [0 << /P (InnerLabel) /S /D >>] >>'
        page = '/Annots [8 0 R]'
        const appearance = kind.stateful ? '<< /Approved 9 0 R >>' : '9 0 R'
        const image = stream('FF0000FF0000FF0000FF0000>', '/Type /XObject /Subtype /Image /ColorSpace /DeviceRGB ' +
          '/Width 2 /Height 2 /BitsPerComponent 8 /Filter /ASCIIHexDecode')
        extra = [
          '<< /Type /Annot /Subtype /Stamp /Name /Approved /P 4 0 R /Rect [' + (kind.rect ?? '20 44 120 94') +
            '] /F ' + String(kind.flags ?? 4) + ' /AP << /N ' + appearance + ' >> ' + (kind.attributes ?? '') + ' >>',
          stream('q 100 0 0 50 0 0 cm /Seal Do Q', '/Type /XObject /Subtype /Form /BBox [0 0 100 50] ' +
            '/Resources << /XObject << /Seal 10 0 R ' + (kind.unused ? '/Unused 11 0 R' : '') + ' >> >>'),
          image,
        ]
        // The editor deduplicates identical streams. Give the unused image different pixels.
        if (kind.unused) extra.push(image.replaceAll('FF0000', '0000FF'))
        if (kind.attached) {
          extra.push('<< /Type /Filespec /F (note.txt) /AFRelationship /Data /EF << /F 12 0 R >> >>',
            stream('AdditionalNote', '/Type /EmbeddedFile /Subtype /text#2Fplain'))
        }
        break
      }
      shared = resources
      draw = ' /Shared Do'
      extra = [stream('BT /F1 12 Tf 5 60 Td (SecondFormOnly) Tj ET',
        '/Type /XObject /Subtype /Form /BBox [0 0 240 100] /Resources << ' + font + ' >>')]
      if (kind === 'indirect resources' || kind === 'annotated resources') {
        shared = '9 0 R'
        extra.push(resources)
        if (kind === 'annotated resources') {
          page = '/Annots [10 0 R]'
          extra.push('<< /Type /Annot /Subtype /Square /Rect [5 5 40 30] >>')
        }
      }
      if (kind === 'indirect XObject dictionary') {
        shared = '<< ' + font + ' /XObject 9 0 R >>'
        extra.push(table)
      }
  }
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R ' + catalog + ' >>',
    '<< /Type /Pages /Count 2 /Kids [4 0 R 5 0 R] /MediaBox [0 0 240 100] >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    '<< /Type /Page /Parent 2 0 R /Contents 6 0 R /Resources ' + shared + ' ' + page + ' >>',
    '<< /Type /Page /Parent 2 0 R /Contents 7 0 R /Resources ' + shared + ' >>',
    stream('BT /F1 12 Tf 5 30 Td (First) Tj ET'),
    stream('BT /F1 12 Tf 5 30 Td (Second) Tj ET' + draw),
    ...extra,
  ]
  if (mixed) {
    const third = objects.length + 1
    objects[1] = '<< /Type /Pages /Count 4 /Kids [4 0 R 5 0 R ' + String(third) + ' 0 R ' +
      String(third + 2) + ' 0 R] /MediaBox [0 0 240 100] >>'
    for (const text of ['Third', 'Fourth']) {
      objects.push('<< /Type /Page /Parent 2 0 R /Contents ' + String(objects.length + 2) +
        ' 0 R /Resources << ' + font + ' >> >>', stream('BT /F1 12 Tf 5 30 Td (' + text + ') Tj ET'))
    }
  }
  // Leave the large padding stream sparse, with a real xref after the 20 MiB boundary.
  let body = '%PDF-2.0\n'
  const offsets = ['0000000000 65535 f ']
  function beginObject() {
    const id = offsets.length
    offsets.push(String(body.length).padStart(10, '0') + ' 00000 n ')
    body += String(id) + ' 0 obj\n'
  }
  for (const object of objects) {
    beginObject()
    body += object + '\nendobj\n'
  }
  const gap = mode === 'range' ? 21 * 1024 * 1024 : 0
  if (gap) {
    beginObject()
    body += '<< /Length ' + String(gap) + ' >>\nstream\n'
  }
  const end = gap ? '\nendstream\nendobj\n' : ''
  const offset = body.length + gap
  const size = String(offsets.length)
  const info = kind === 'document properties' ? ' /Info 8 0 R' : ''
  const trailer = end + 'xref\n0 ' + size + '\n' + offsets.join('\n') + '\ntrailer\n<< /Root 1 0 R /Size ' + size + info +
    ' >>\nstartxref\n' + String(offset + end.length) + '\n%%EOF\n'
  if (!gap) return Buffer.from(body + trailer)
  const prefix = Buffer.from(body)
  const suffix = Buffer.from(trailer)
  return {
    key: typeof kind === 'string' ? kind : 'stamp', size: offset + suffix.length,
    verify: async (signal) => { signal.throwIfAborted() },
    read: async (start, length) => {
      const bytes = Buffer.alloc(length)
      if (start < prefix.length) bytes.set(prefix.subarray(start, start + length))
      if (start + length > offset) {
        bytes.set(suffix.subarray(Math.max(0, start - offset), start + length - offset), Math.max(0, offset - start))
      }
      return bytes
    },
  }
}

async function recognize(kind: Sample, mode: Mode, page: number | undefined, python: string | undefined) {
  const reader = new DocumentReader()
  const upload = vi.fn(async (bytes: Uint8Array) => {
    const pages = (await readPdfText(bytes)).map(({ text }, index) => ({ index, text, finish_reason: 'stop' }))
    return { page_count: pages.length, pages }
  })
  try {
    const result = await reader.read(undefined, sample(kind, mode), {
      path: 'example.pdf', source: 'cloud', ...(page ? { pages: [page] } : {}),
    }, upload, undefined, python ? { runtime: python } : {})
    return { upload, result }
  } catch (error) {
    if (!(error instanceof MediaArgumentError || error instanceof LlmError)) throw error
    return { upload, result: undefined }
  } finally {
    await reader.dispose()
  }
}

function mixedInput(kind: 'page AF' | 'annotated resources') {
  const input = sample(kind, 'range', true)
  if (input instanceof Uint8Array) throw new Error('Expected a range input.')
  return input
}

async function recognizeUpload(bytes: Uint8Array, _signal?: AbortSignal, _selection?: readonly number[], order?: string) {
  const pages = (await readPdfText(bytes)).map(({ text }, index) => ({ index, text: 'OCR ' + text, finish_reason: 'stop' }))
  return { page_count: pages.length, pages, usage: { order } }
}

function localReview(unread: (text: string) => boolean) {
  const read = localDocument.readLocalDocument
  return vi.spyOn(localDocument, 'readLocalDocument').mockImplementation(async (...args) => {
    const result = await read(...args)
    for (const page of result.pages) {
      if (unread(page.text)) page.finish_reason = 'review'
    }
    result.processing = processingTotals(result.pages, 0)
    return result
  })
}

it('resumes a previous whole in-memory order above the batch size without expanding a narrower selection', async () => {
  const data = Buffer.from(textPdf(Array.from({ length: 19 }, (_, i) => 'Page ' + String(i + 1))))
  const input = {
    data, key: 'previous', size: data.length, pageCount: 19,
    verify: async (signal: AbortSignal) => { signal.throwIfAborted() },
  }
  const pending = new Map<string, PendingBatch>([['[]', { id: 'existing', indexes: [] }]])
  const upload = vi.fn(recognizeUpload)
  const request = {
    input, args: { path: 'example.pdf', source: 'cloud' as const }, run: {}, cached: undefined,
    upload, signal: new AbortController().signal, pending, checkpoint: vi.fn(),
  }
  const narrower = await readPdfBatches({ ...request, indexes: [0, 16] })
  expect(narrower.pages.map(item => item.index)).toEqual([0, 16])
  expect(upload).not.toHaveBeenCalled()
  expect(pending.size).toBe(1)
  const whole = await readPdfBatches({ ...request, indexes: undefined })
  expect(whole.processing.cloud_ocr_pages).toBe(19)
  expect(upload).toHaveBeenCalledOnce()
  expect(upload.mock.calls[0]![0]).toBe(data)
  expect(upload.mock.calls[0]![3]).toBe('existing')
  expect(pending.size).toBe(0)
})

describe.runIf(runtime)('mixed PDF batch preflight', { timeout: 30_000 }, () => {
  it.each(files)('checks an automatic whole-file upload with %s when all pages need OCR', async (kind) => {
    const local = localReview(() => true)
    const upload = vi.fn(recognizeUpload)
    const reader = new DocumentReader()
    try {
      const result = await reader.read({}, sample(kind, 'memory', true), { path: 'example.pdf' }, upload, undefined, { runtime: runtime! })
      const catalog = kind.startsWith('catalog')
      const blocked = catalog ? [1, 2, 3, 4] : [1]
      expect(result.processing).toMatchObject({
        pdf_upload_blocked_pages: blocked, unresolved_pages: blocked, cloud_ocr_pages: 4 - blocked.length,
      })
      const sent = []
      for (const [payload] of upload.mock.calls) {
        expect(Buffer.from(payload).toString('latin1')).not.toContain('AdditionalNote')
        sent.push(...(await readPdfText(payload)).map(page => page.text))
      }
      expect(sent).toEqual(catalog ? [] : ['Second', 'Third', 'Fourth'])
      expect(local).toHaveBeenCalledOnce()
    } finally {
      local.mockRestore()
      await reader.dispose()
    }
  })

  it('resumes a whole auto order with its original bytes and does not expand a partial cache hit', async () => {
    const data = Buffer.from(textPdf(['First', 'Second']))
    const input = {
      data, key: 'short', size: data.length, pageCount: 2,
      verify: async (signal: AbortSignal) => { signal.throwIfAborted() },
    }
    const pending = new Map<string, PendingBatch>([['[]', { id: 'existing', indexes: [] }]])
    const local = localReview(() => true)
    const upload = vi.fn(recognizeUpload)
    const checkpoint = vi.fn()
    const request = {
      input, args: { path: 'example.pdf' }, indexes: undefined, run: { runtime: runtime! },
      upload, signal: new AbortController().signal, pending, checkpoint,
    }
    try {
      const result = await readPdfBatches({ ...request, cached: undefined })
      expect(upload).toHaveBeenCalledOnce()
      expect(upload.mock.calls[0]![0]).toBe(data)
      expect(upload.mock.calls[0]![3]).toBe('existing')
      expect(pending.size).toBe(0)
      expect(result.usage).toEqual({ order: 'existing' })
      expect(result.processing.cloud_ocr_pages).toBe(2)
      expect(checkpoint).toHaveBeenLastCalledWith(2, result.pages, [0, 1], { usage: { order: 'existing' } })
      const retry = await readPdfBatches({ ...request, cached: new Map([[0, result.pages[0]!]]) })
      expect(retry.processing).toMatchObject({ cloud_ocr_pages: 1, cached_pages: [1] })
      expect((await readPdfText(upload.mock.calls[1]![0])).map(page => page.text)).toEqual(['Second'])
    } finally { local.mockRestore() }
  })

  it('keeps the original whole-file automatic receipt on a cached export', async () => {
    const data = Buffer.from(textPdf(['First', 'Second']))
    const local = localReview(() => true)
    const reader = new DocumentReader()
    const owner = {}
    const upload = vi.fn(recognizeUpload)
    const read = () => reader.read(owner, data, { path: 'example.pdf' }, upload, undefined, { runtime: runtime! })
    try {
      const first = await read()
      expect(first.usage).toEqual({ order: upload.mock.calls[0]![3] })
      const cached = await read()
      expect(cached.processing).toMatchObject({ cached_pages: [1, 2], cloud_ocr_pages: 0 })
      expect(cached.usage).toEqual(first.usage)
      expect(upload).toHaveBeenCalledOnce()
    } finally {
      local.mockRestore()
      await reader.dispose()
    }
  })

  it.each(['memory', 'range'] as const)('isolates the unread subset of a whole %s PDF in auto mode', async (mode) => {
    const local = localReview(text => text === 'First' || text === 'Fourth')
    const reader = new DocumentReader()
    const upload = vi.fn(recognizeUpload)
    const owner = {}
    const input = sample('annotated resources', mode, true)
    const parse = () => reader.read(owner, input, { path: 'example.pdf', source: 'auto' }, upload, undefined, { runtime: runtime! })
    try {
      const result = await parse()
      expect(upload).toHaveBeenCalledOnce()
      expect((await readPdfText(upload.mock.calls[0]![0])).map(page => page.text)).toEqual(['Fourth'])
      expect(result.processing).toMatchObject({ cloud_ocr_pages: 1, unresolved_pages: [1], pdf_upload_blocked_pages: [1] })
      expect(result.pages.map(page => page.index)).toEqual([0, 1, 2, 3])
      expect(local).toHaveBeenCalledOnce()
      expect((await parse()).processing.cached_pages).toEqual([2, 3, 4])
      expect(upload).toHaveBeenCalledOnce()
    } finally {
      local.mockRestore()
      await reader.dispose()
    }
  })

  it.each(['auto', 'cloud'] as const)('keeps local text from a short PDF with a catalog attachment in %s', async (source) => {
    const reader = new DocumentReader()
    const upload = vi.fn(recognizeUpload)
    try {
      const result = await reader.read({}, sample('catalog names', 'memory', true), {
        path: 'example.pdf', source, pages: [4, 1, 3],
      }, upload, undefined, { runtime: runtime! })
      expect(upload).not.toHaveBeenCalled()
      expect(result.pages.map(page => page.text)).toEqual(['First', 'Third', 'Fourth'])
      expect(result.processing).toMatchObject({ cloud_ocr_pages: 0, selected_pages: [1, 3, 4], unresolved_pages: [] })
      if (source === 'cloud') expect(result.processing.pdf_upload_blocked_pages).toEqual([1, 3, 4])
    } finally { await reader.dispose() }
  })

  it.each(['page AF', 'page attachment', 'annotated resources'] as const)('isolates %s in an explicit small PDF selection', async (kind) => {
    const data = sample(kind, 'memory', true)
    const reader = new DocumentReader()
    const upload = vi.fn(recognizeUpload)
    try {
      const owner = {}
      const read = () => reader.read(owner, data, { path: 'example.pdf', source: 'cloud', pages: [4, 1, 3] },
        upload, undefined, { runtime: runtime! })
      const result = await read()
      expect(upload).toHaveBeenCalledOnce()
      const bytes = upload.mock.calls[0]![0]
      expect((await readPdfText(bytes)).map(page => page.text)).toEqual(['Third', 'Fourth'])
      expect(Buffer.from(bytes).toString('latin1')).not.toMatch(/SecondFormOnly|AdditionalNote|\/AF\b|\/Shared\b/u)
      expect(result.processing).toMatchObject({ cloud_ocr_pages: 2, selected_pages: [1, 3, 4], unresolved_pages: [] })
      expect(result.pages.map(page => page.text)).toEqual(['First', 'OCR Third', 'OCR Fourth'])
      expect(result.processing.pdf_upload_blocked_pages).toEqual([1])
      expect((await read()).processing.cached_pages).toEqual([3, 4])
      expect(upload).toHaveBeenCalledOnce()
    } finally { await reader.dispose() }
  })

  it.each(['page AF', 'annotated resources'] as const)('isolates %s and submits only the other requested pages', async (kind) => {
    const reader = new DocumentReader()
    const upload = vi.fn(recognizeUpload)
    const owner = {}
    const data = mixedInput(kind)
    const read = () => reader.read(owner, data, { path: 'example.pdf', source: 'cloud', pages: [1, 3, 4] },
      upload, undefined, { runtime: runtime! })
    try {
      const result = await read()
      expect(upload).toHaveBeenCalledOnce()
      const [bytes, , , order] = upload.mock.calls[0]!
      expect(order).toBeTruthy()
      expect((await readPdfText(bytes)).map(page => page.text)).toEqual(['Third', 'Fourth'])
      expect(Buffer.from(bytes).toString('latin1')).not.toMatch(/SecondFormOnly|AdditionalNote|\/AF\b|\/Shared\b/u)
      expect(result.pages.map(({ index, text }) => [index, text])).toEqual([[0, 'First'], [2, 'OCR Third'], [3, 'OCR Fourth']])
      expect(result.processing).toMatchObject({ cloud_ocr_pages: 2, selected_pages: [1, 3, 4], unresolved_pages: [] })
      expect(result.usage).toEqual([{ order }])
      expect(result.processing.pdf_upload_blocked_pages).toEqual([1])
      expect(result.note).toContain('not uploaded')
      expect((await read()).processing.cached_pages).toEqual([3, 4])
      expect(upload).toHaveBeenCalledOnce()
    } finally { await reader.dispose() }
  })

  it('only retries missing offsets in auto mode without repeating local recognition', async () => {
    const local = localReview(text => text !== 'Third')
    const reader = new DocumentReader()
    const upload = vi.fn(recognizeUpload)
    try {
      const result = await reader.read({}, mixedInput('annotated resources'), {
        path: 'example.pdf', source: 'auto', pages: [1, 3, 4],
      }, upload, undefined, { runtime: runtime! })
      expect(upload).toHaveBeenCalledOnce()
      expect((await readPdfText(upload.mock.calls[0]![0])).map(page => page.text)).toEqual(['Fourth'])
      expect(result.pages.map(({ index, text }) => [index, text])).toEqual([[0, 'First'], [2, 'Third'], [3, 'OCR Fourth']])
      expect(result.processing).toMatchObject({ cloud_ocr_pages: 1, unresolved_pages: [1] })
      expect(result.processing.pdf_upload_blocked_pages).toEqual([1])
      expect(local).toHaveBeenCalledOnce()
    } finally {
      local.mockRestore()
      await reader.dispose()
    }
  })

  it('does not split a pending group or replace its order on a structural refusal', async () => {
    const indexes = [0, 2, 3]
    const pending = new Map([[JSON.stringify(indexes), { id: 'existing', indexes }]])
    const checkUpload = vi.fn()
    const upload = vi.fn(recognizeUpload)
    const result = await readPdfBatches({
      input: mixedInput('page AF'), args: { path: 'example.pdf', source: 'cloud' }, indexes, cached: undefined,
      run: { runtime: runtime!, checkUpload }, upload, signal: new AbortController().signal, pending, checkpoint: vi.fn(),
    })
    expect(upload).not.toHaveBeenCalled()
    expect(checkUpload).toHaveBeenCalledOnce()
    expect([...pending.values()]).toEqual([{ id: 'existing', indexes }])
    expect(result.processing.pdf_upload_blocked_pages).toEqual([1, 3, 4])
    expect(result.note).toContain('unconfirmed')
  })

  it('retains the confirmed count and reuses the timed-out child order without replaying its sibling', async () => {
    const reader = new DocumentReader()
    const owner = {}
    const input = mixedInput('page AF')
    const upload = vi.fn(recognizeUpload).mockImplementationOnce(recognizeUpload)
      .mockRejectedValueOnce(new LlmError('No receipt', 'TIMEOUT'))
    const read = () => reader.read(owner, input, { path: 'example.pdf', source: 'cloud' }, upload, undefined, { runtime: runtime! })
    try {
      const partial = await read()
      expect(partial.processing).toMatchObject({ cloud_ocr_pages: null, confirmed_cloud_ocr_pages: 1 })
      expect(partial.pages.map(page => page.text)).toEqual(['First', 'OCR Second', 'Third', 'Fourth'])
      expect(partial.note).toContain('Check order status')
      expect(upload).toHaveBeenCalledTimes(2)
      const resumed = await read()
      expect(resumed.processing).toMatchObject({ cloud_ocr_pages: 2, cached_pages: [2] })
      expect(upload).toHaveBeenCalledTimes(3)
      const calls = upload.mock.calls
      expect(calls[0]![3]).not.toBe(calls[1]![3])
      expect(calls[1]![3]).toBeTruthy()
      expect(calls[2]![3]).toBe(calls[1]![3])
      for (const [bytes] of calls.slice(1)) {
        expect((await readPdfText(bytes)).map(page => page.text)).toEqual(['Third', 'Fourth'])
      }
    } finally { await reader.dispose() }
  })

  it('stops before the next child when cancelled after the first receipt', async () => {
    const controller = new AbortController()
    const cancelled = new Error('stop batch')
    const upload = vi.fn(recognizeUpload)
    const pending = new Map<string, PendingBatch>()
    await expect(readPdfBatches({
      input: mixedInput('page AF'), args: { path: 'example.pdf', source: 'cloud' }, indexes: undefined, cached: undefined,
      run: { runtime: runtime! }, upload, signal: controller.signal, pending,
      checkpoint(_count, _pages, settled) {
        if (settled) controller.abort(cancelled)
      },
    })).rejects.toBe(cancelled)
    expect(upload).toHaveBeenCalledOnce()
    expect((await readPdfText(upload.mock.calls[0]![0])).map(page => page.text)).toEqual(['Second'])
    expect(pending.size).toBe(0)
  })

  it('does not bisect on a missing runtime', async () => {
    const reader = new DocumentReader()
    const checkUpload = vi.fn()
    const upload = vi.fn(recognizeUpload)
    try {
      const result = await reader.read({}, mixedInput('page AF'), {
        path: 'example.pdf', source: 'cloud', pages: [1, 3, 4],
      }, upload, undefined, { runtime: 'unavailable', checkUpload })
      expect(checkUpload).toHaveBeenCalledOnce()
      expect(upload).not.toHaveBeenCalled()
      expect(result.processing.cloud_ocr_pages).toBe(0)
    } finally { await reader.dispose() }
  })
})

describe.runIf(runtime)('desktop PDF cloud upload', () => {
  it.each(['memory', 'range'] as const)('omits document properties from a %s selection but retains the page annotation', async (mode) => {
    const { upload, result } = await recognize('document properties', mode, 1, runtime)
    expect(upload).toHaveBeenCalledOnce()
    expect(result?.processing.cloud_ocr_pages).toBe(1)
    const bytes = upload.mock.calls[0]![0]
    const { getDocument, VerbosityLevel } = await import('pdfjs-dist/legacy/build/pdf.mjs')
    const task = getDocument({ data: new Uint8Array(bytes), verbosity: VerbosityLevel.ERRORS })
    try {
      const pdf = await task.promise
      expect(pdf.numPages).toBe(1)
      const page = await pdf.getPage(1)
      expect(await page.getAnnotations()).toMatchObject([{ subtype: 'Square', hasAppearance: true, contentsObj: { str: note } }])
      expect(await pdf.getOutline()).toBeNull()
      expect(await pdf.getPageLabels()).toBeNull()
      const details = await pdf.getMetadata()
      expect(details.info).not.toHaveProperty('Title')
      expect(details.info).not.toHaveProperty('Custom')
    } finally { await task.destroy() }
  })

  it('allows a smaller batch when rebuilding a compressed annotation exceeds the upload limit', async () => {
    const input = sample('document properties', 'memory')
    if (!(input instanceof Uint8Array)) throw new Error('Expected an in-memory PDF.')
    const signal = new AbortController().signal
    const bytes = await selectPdfPages(input, [0], signal)
    // The exported note fits in a compressed object stream. The rebuilt copy expands it.
    const batchBytes = 16 * 1024
    expect(bytes.length).toBeLessThan(batchBytes)
    expect(note.length).toBeGreaterThan(batchBytes)
    await expect(pythonPdf({
      runtime: runtime!, signal, inspect: 'selection', size: bytes.length, batchBytes,
      maxPages: 16, windowBytes: 1024 * 1024, readBytes: 4096,
      read: (offset, length) => Promise.resolve(bytes.subarray(offset, offset + length)),
    }, [])).rejects.toBeInstanceOf(PdfUploadRefusal)
  })

  it('omits a separate page thumbnail from the selected upload', async () => {
    const { upload, result } = await recognize('thumbnail', 'memory', 1, runtime)
    expect(upload).toHaveBeenCalledOnce()
    expect(result?.processing.cloud_ocr_pages).toBe(1)
    const bytes = upload.mock.calls[0]![0]
    expect((await readPdfText(bytes)).map(page => page.text)).toEqual(['First'])
    // The sample uses an uncompressed, single-use image stream.
    expect(Buffer.from(bytes).includes('PagePreviewBytes')).toBe(false)
  })

  it('keeps a visible stamp when stripping document properties from a selection', async () => {
    const { upload } = await recognize({ labels: true }, 'memory', 1, runtime)
    expect(upload).toHaveBeenCalledOnce()
    const { getDocument, OPS, VerbosityLevel } = await import('pdfjs-dist/legacy/build/pdf.mjs')
    const task = getDocument({ data: new Uint8Array(upload.mock.calls[0]![0]), verbosity: VerbosityLevel.ERRORS })
    try {
      const pdf = await task.promise
      expect(await pdf.getPageLabels()).toBeNull()
      const page = await pdf.getPage(1)
      expect((await page.getOperatorList()).fnArray).toContain(OPS.paintImageXObject)
    } finally { await task.destroy() }
  })

  it('leaves the original whole-document upload unchanged', async () => {
    const { upload } = await recognize('document properties', 'memory', undefined, runtime)
    expect(upload).toHaveBeenCalledOnce()
    expect(Buffer.from(upload.mock.calls[0]![0])).toEqual(sample('document properties', 'memory'))
  })

  it('distinguishes a font resource named AF from associated files', async () => {
    const data = Buffer.from(textPdf(['first', 'second']).replaceAll('/F1', '/AF'))
    const upload = vi.fn(async () => ({ page_count: 1, pages: [{ index: 0, text: 'first', finish_reason: 'stop' }] }))
    const reader = new DocumentReader()
    try {
      await reader.read({}, data, { path: 'example.pdf', source: 'cloud', pages: [1] }, upload, undefined, { runtime: runtime! })
      expect(upload).toHaveBeenCalledOnce()
    } finally { await reader.dispose() }
  })

  for (const mode of ['memory', 'range'] as const) {
    it.each(['page AF', 'annotated resources'] as const)(mode + ' withholds unverified page resources (%s)', async (kind) => {
      const { upload } = await recognize(kind, mode, 1, runtime)
      expect(upload).not.toHaveBeenCalled()
    })

    it.each(forms)(mode + ' removes an unused form belonging to the other page (%s)', async (kind) => {
      const { upload, result } = await recognize(kind, mode, 1, runtime)
      expect(upload).toHaveBeenCalledOnce()
      const bytes = upload.mock.calls[0]![0]
      expect(Buffer.from(bytes).toString('latin1')).not.toMatch(/SecondFormOnly|\/Shared\b/u)
      expect((await readPdfText(bytes)).map(page => page.text)).toEqual(['First'])
      expect(result?.processing.cloud_ocr_pages).toBe(1)
    })

    it.each(forms)(mode + ' submits only the selected page and its drawn form (%s)', async (kind) => {
      const { upload, result } = await recognize(kind, mode, 2, runtime)
      expect(upload).toHaveBeenCalledTimes(1)
      const pages = await readPdfText(upload.mock.calls[0]![0])
      expect(pages).toHaveLength(1)
      expect(pages[0]!.text).toContain('SecondFormOnly')
      expect(pages[0]!.text).not.toContain('First')
      expect(result?.processing.cloud_ocr_pages).toBe(1)
    })

    it(mode + ' preserves an image drawn by a visible stamp on the selected page', async () => {
      const { upload, result } = await recognize({}, mode, 1, runtime)
      expect(upload).toHaveBeenCalledTimes(1)
      expect(result?.processing.cloud_ocr_pages).toBe(1)
      const { getDocument, OPS, VerbosityLevel } = await import('pdfjs-dist/legacy/build/pdf.mjs')
      const task = getDocument({ data: new Uint8Array(upload.mock.calls[0]![0]), verbosity: VerbosityLevel.ERRORS })
      try {
        const pdf = await task.promise
        expect(pdf.numPages).toBe(1)
        const page = await pdf.getPage(1)
        expect(await page.getAnnotations()).toMatchObject([{ subtype: 'Stamp', hasAppearance: true }])
        const { fnArray } = await page.getOperatorList()
        expect(fnArray.slice(fnArray.indexOf(OPS.beginAnnotation) + 1, fnArray.indexOf(OPS.endAnnotation)))
          .toContain(OPS.paintImageXObject)
      } finally {
        await task.destroy()
      }
    })
  }

  it.each([
    ['invisible', { flags: 1 }],
    ['hidden', { flags: 2 }],
    ['no-view', { flags: 32 }],
    ['transparent', { attributes: '/CA 0' }],
    ['off-page', { rect: '260 0 320 60' }],
    ['stateful', { stateful: true, attributes: '/AS /Approved' }],
    ['unused image', { unused: true }],
    ['associated file', { attached: true, attributes: '/AF [11 0 R]' }],
  ] as const)('withholds stamp with %s', async (_label, stamp) => {
    const { upload } = await recognize(stamp, 'memory', 1, runtime)
    expect(upload).not.toHaveBeenCalled()
  })

  it.each(files)('withholds whole small PDF with %s', async (kind) => {
    const { upload } = await recognize(kind, 'memory', undefined, runtime)
    expect(upload).not.toHaveBeenCalled()
  })
})

it('withholds selected page with AF even without a desktop runtime', async () => {
  const { upload } = await recognize('page AF', 'memory', 1, undefined)
  expect(upload).not.toHaveBeenCalled()
})
