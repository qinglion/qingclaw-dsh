/** Session, cancellation and coverage contracts for document recognition. */
import { describe, expect, it, vi } from 'vitest'
import { DocumentReader } from '../src/document-reader.ts'
import { readPdfText } from '../src/local-pdf.ts'
import { formatOcrPreview, processingTotals, type OcrPage } from '../src/ocr-output.ts'
import { OcrTrace } from '../src/ocr-run.ts'
import { textPdf } from './annotated-pdf.ts'

const bytes = new Uint8Array([1, 2, 3])
const args = { path: 'reports/input.png', source: 'cloud' } as const
const receipt = { page_count: 1, pages: [{ index: 0, text: 'recognized', finish_reason: 'stop' }] }

describe('DocumentReader', () => {
  it.each([
    ['invalid', 'pdf_export_failed_pages'],
    ['attachment', 'pdf_invalid_export_pages'],
  ] as const)('keeps a page with an %s annotation out of uploads without blaming the file size', async (kind, field) => {
    const data = Buffer.from(textPdf(['first', 'blocked', 'last'], { pages: [2], indirect: true, kind }))
    const input = {
      key: 'annotated', size: data.length, verify: async (signal: AbortSignal) => { signal.throwIfAborted() },
      read: async (offset: number, length: number) => data.subarray(offset, offset + length),
    }
    const reader = new DocumentReader()
    const upload = vi.fn(async (_payload: Uint8Array) => receipt)
    try {
      const result = await reader.read({}, input, { path: 'marked.pdf', source: 'cloud' }, upload)
      expect(result.processing).toMatchObject({
        unresolved_pages: [2], oversized_or_unsplittable_pages: [2], [field]: [2], cloud_ocr_pages: 2,
      })
      expect(result.processing.oversized_pages).toBeUndefined()
      expect(result.note).toContain('not uploaded')
      expect(result.note).not.toContain('20 MiB')
      const sent = await Promise.all(upload.mock.calls.map(([payload]) => readPdfText(payload)))
      expect(sent.flat().map(page => page.text)).toEqual(['first', 'last'])
    } finally {
      await reader.dispose()
    }
  })

  it.each([{ split: false, count: 1 }, { split: true, count: 3 }])(
    'reports a cloud page count mismatch after local recovery (split=$split, returned=$count)', async ({ split, count }) => {
      const reader = new DocumentReader()
      const trace = new OcrTrace()
      const data = Buffer.from(textPdf(['first', 'omitted', 'last']))
      const input = split ? {
        key: 'selection', size: data.length, verify: async (signal: AbortSignal) => { signal.throwIfAborted() },
        read: async (offset: number, length: number) => data.subarray(offset, offset + length),
      } : data
      const pages = Array.from({ length: count }, (_, index) => ({ index, text: 'unexpected', finish_reason: 'stop' }))
      const upload = vi.fn(async (_payload: Uint8Array) => ({ page_count: count, pages }))
      try {
        const result = await reader.read({}, input, { path: 'example.pdf', source: 'cloud', pages: [1, 3] }, upload, undefined, { trace })
        expect(upload).toHaveBeenCalledOnce()
        expect((await readPdfText(upload.mock.calls[0]![0])).map(page => page.text)).toEqual(['first', 'last'])
        expect(result.pages.map(page => [page.index, page.text])).toEqual([[0, 'first'], [2, 'last']])
        expect(result.processing).toMatchObject({ cloud_ocr_pages: null, pdf_order_check_pages: [1, 3] })
        expect(trace.cloud).toBe('error')
      } finally {
        await reader.dispose()
      }
    },
  )

  it('keeps large diagnostic lists from hiding the preview or changing complete results', () => {
    const pages = Array.from({ length: 10_000 }, (_, index): OcrPage => ({
      index, text: 'check', source: 'local_ocr', finish_reason: index % 2 ? 'stop' : 'review',
    }))
    const processing = { ...processingTotals(pages, 0), selected_pages: pages.map(page => page.index + 1) }
    const preview = formatOcrPreview({ pages, page_count: pages.length, processing })
    expect(preview.length).toBeLessThanOrEqual(7_500)
    expect(preview).toContain('Page 1\ncheck')
    expect(JSON.parse(preview.split('\n')[0]!)).toMatchObject({
      selected_pages_count: 10_000, selected_pages_ranges: '1-10000', unresolved_pages_count: 5000,
      unresolved_pages_ranges_truncated: true, truncated: true,
    })
    expect(processing.unresolved_pages).toHaveLength(5_000)
  })

  it('shares one upload and lets a cancelled caller leave the other reader running', async () => {
    const reader = new DocumentReader()
    const owner = {}
    const first = new AbortController()
    const pending = Promise.withResolvers<typeof receipt>()
    const upload = vi.fn((_payload: Uint8Array, _signal?: AbortSignal) => pending.promise)
    const a = reader.read(owner, bytes, args, upload, first.signal)
    const b = reader.read(owner, bytes, { ...args, output_path: 'second.json' }, upload)
    first.abort(new Error('user stopped'))
    await expect(a).rejects.toThrow('user stopped')
    expect(upload.mock.calls[0]![1]?.aborted).toBe(false)
    pending.resolve(receipt)
    await expect(b).resolves.toMatchObject(receipt)
    expect(upload).toHaveBeenCalledOnce()
    await reader.dispose()
  })

  it('aborts work on last cancellation or account disposal and does not cache abandoned results', async () => {
    const reader = new DocumentReader()
    const owner = {}
    const first = new AbortController()
    const upload = vi.fn((_payload: Uint8Array, signal?: AbortSignal) => new Promise<typeof receipt>((_, reject) => {
      signal?.addEventListener('abort', () => { reject(new DOMException('Aborted', 'AbortError')) }, { once: true })
    }))
    const a = reader.read(owner, bytes, args, upload, first.signal)
    first.abort(new Error('no readers'))
    await expect(a).rejects.toThrow('no readers')
    expect(upload.mock.calls[0]![1]?.aborted).toBe(true)
    const b = reader.read(owner, bytes, args, upload)
    const aborted = expect(b).rejects.toMatchObject({ name: 'AbortError' })
    await reader.dispose()
    await aborted
    expect(upload).toHaveBeenCalledTimes(2)
    const retry = vi.fn(async () => receipt)
    await expect(reader.read(owner, bytes, args, retry)).resolves.toMatchObject(receipt)
    expect(retry).toHaveBeenCalledOnce()
  })

  it('isolates session, source bytes, format, purpose and inspection policy and excludes unscoped reads', async () => {
    const reader = new DocumentReader()
    const owner = {}
    const upload = vi.fn(async () => receipt)
    await reader.read(owner, bytes, args, upload)
    const second = await reader.read(owner, bytes.slice(), { ...args, path: 'copy.png' }, upload)
    expect(second.processing).toMatchObject({ cached_pages: [1], cloud_ocr_pages: 0 })
    expect(upload).toHaveBeenCalledOnce()
    await reader.read({}, bytes, args, upload)
    await reader.read(owner, new Uint8Array([2, 3]), args, upload)
    await reader.read(owner, bytes, { ...args, path: 'different.jpeg' }, upload)
    await reader.read(owner, bytes, { ...args, purpose: 'rich_layout_recognition' }, upload)
    await reader.read(owner, bytes, { ...args, inspect_images: true }, upload)
    await reader.read(undefined, bytes, args, upload)
    await reader.read(undefined, bytes, args, upload)
    expect(upload).toHaveBeenCalledTimes(8)
  })

  it('evicts old files and never reuses a partial non-PDF as a selection of PDF pages', async () => {
    const reader = new DocumentReader()
    const owner = {}
    const upload = vi.fn(async () => receipt)
    for (let n = 0; n < 33; n++) await reader.read(owner, new Uint8Array([n]), args, upload)
    await reader.read(owner, new Uint8Array([0]), args, upload)
    expect(upload).toHaveBeenCalledTimes(34)
    const two = vi.fn(async () => ({
      page_count: 2, pages: [...receipt.pages, { index: 1, text: '合同额'.repeat(1_400_000), finish_reason: 'stop' }],
    }))
    await reader.read(owner, bytes, { ...args, path: 'file.docx' }, two)
    const again = await reader.read(owner, bytes, { ...args, path: 'file.docx' }, two)
    expect(again.processing.cloud_ocr_pages).toBe(2)
    expect(two).toHaveBeenCalledTimes(2)
  })
})

it('keeps questionable numbers visible beside the reason and measured confidence', () => {
  const pages: OcrPage[] = [{
    text: '7359.40', index: 4, source: 'local_ocr', finish_reason: 'review',
    quality: 'review', confidence: 0.3, quality_reason: 'low_confidence',
  }]
  const preview = formatOcrPreview({ pages, page_count: 1, source_page_count: 13, processing: processingTotals(pages, 0) })
  expect(preview).toContain('Page 5 [review: low_confidence, confidence 0.30]\n7359.40')
  expect(preview).toContain('"review_pages":[5]')
})

it('advances preview cursors through text despite oversized diagnostics with surrogate pairs', () => {
  const text = '🦁金额'.repeat(2_900)
  const note = 'OCR failure ' + '😕'.repeat(5_000)
  const pages: OcrPage[] = [{
    index: 1, text, source: 'local_ocr', finish_reason: 'review', quality: 'review',
    quality_reason: '🚩'.repeat(5_000),
  }]
  const result = { pages, page_count: 1, processing: processingTotals(pages, null), note }
  let seen = ''
  for (let step = 0; step < 4; step++) {
    const preview = formatOcrPreview(result, seen.length, 2)
    expect(preview.length).toBeLessThanOrEqual(7_500)
    expect(preview.isWellFormed()).toBe(true)
    expect(preview).toContain('OCR failure ')
    expect(preview).toContain('Page 2 [review: ')
    const info = JSON.parse(preview.split('\n')[0]!) as { truncated?: boolean; next_offset?: number }
    const chunk = preview.split('\n').at(-1)!
    expect(chunk.length).toBeGreaterThan(0)
    seen += chunk
    if (!info.truncated) break
    expect(info.next_offset).toBe(seen.length)
  }
  expect(seen).toBe(text)
  expect(result.note).toBe(note)
})

it('reconstructs a 120-page document from preview cursors without dropping text or changing page numbers', () => {
  const pages = Array.from({ length: 120 }, (_, index): OcrPage => ({
    index, text: String(index) + '金额🦁'.repeat(500), finish_reason: 'stop', source: 'text_layer',
  }))
  const seen = Array.from(pages, () => '')
  let offset = 0
  let start = 0
  for (let step = 0; step < 120; step++) {
    const batch = pages.slice(start)
    const preview = formatOcrPreview({
      source_page_count: 120, page_count: batch.length, pages: batch, processing: processingTotals(batch, 0),
    }, offset)
    const [head, ...displayed] = preview.split('\n\nPage ')
    expect(preview.length).toBeLessThanOrEqual(7_500)
    const info = JSON.parse(head!) as { truncated: boolean; next_page: number; next_offset: number }
    expect(info).toMatchObject({ processed_pages: batch.length, displayed_pages: displayed.length, source_page_count: 120 })
    for (const item of displayed) {
      const [label, text] = item.split('\n')
      expect(text!.isWellFormed()).toBe(true)
      const index = Number(label) - 1
      seen[index] = seen[index]! + text!
    }
    if (!info.truncated) break
    start = info.next_page - 1
    offset = info.next_offset
  }
  expect(seen).toEqual(pages.map(p => p.text))
})

it('isolates cached OCR pages by selected model and capability revision', async () => {
  const reader = new DocumentReader()
  const owner = {}
  const upload = vi.fn(async () => receipt)
  for (const revision of ['ocr/one', 'ocr/one', 'ocr/two', 'other/two']) {
    await reader.read(owner, bytes, args, upload, undefined, {}, revision)
  }
  expect(upload).toHaveBeenCalledTimes(3)
  await reader.dispose()
})

describe('page versions for partial previews', () => {
  function page(text: string, extra: Partial<OcrPage> = {}) {
    const pages: OcrPage[] = [{ index: 15, source: 'text_layer', text, finish_reason: 'stop', ...extra }]
    return { pages, page_count: 1, source_page_count: 34, processing: processingTotals(pages, 0) }
  }
  function next(output: string) {
    const info = JSON.parse(output.split('\n')[0]!) as { next_page: number; next_offset: number; next_page_version: string }
    expect(info.next_page_version).toMatch(/^[a-f0-9]{16}$/u)
    expect(info.next_offset).toBeGreaterThan(0)
    return info
  }

  it('resumes identical text across readers but rejects a still-valid offset in edited OCR text', () => {
    const ids = Array.from({ length: 1_600 }, (_, i) => String(i + 10_000))
    const text = ids.join(', ')
    const document = page(text)
    const preview = formatOcrPreview(document)
    const cursor = next(preview)
    const resume = (other: typeof document) =>
      formatOcrPreview(other, cursor.next_offset, cursor.next_page, cursor.next_page_version)
    expect(preview.length).toBeLessThanOrEqual(7_500)
    expect(preview.split('Page 16\n')[1]! + resume(page(text, { source: 'cloud_ocr' })).split('Page 16\n')[1]!).toBe(text)
    expect(resume(document)).not.toContain('offset_notice')
    expect(formatOcrPreview(document, cursor.next_offset, 16)).toContain('Unverified start_offset')
    expect(ids.join(',').length).toBeGreaterThan(cursor.next_offset)
    expect(() => resume(page(ids.join(',')))).toThrow('start_offset')
    expect(() => resume(page(text, { text_layer: 'added layer' }))).toThrow('start_offset')
    expect(resume(page(text, { quality_reason: 'annotation_text_unchecked' }))).toContain('Check the original page')
    expect(resume(page(text.slice(0, cursor.next_offset) + 'revised tail'))).toContain('revised tail')
    expect(() => resume(page(text, { quality: 'review', quality_reason: 'repeated_text' }))).toThrow('start_offset')
    expect(() => formatOcrPreview(document, cursor.next_offset - 1, 16, cursor.next_page_version)).toThrow('start_offset')
    expect(() => formatOcrPreview(page(text, { index: 16 }), cursor.next_offset, 17, cursor.next_page_version)).toThrow('start_offset')
  })

  it('keeps exact UTF-16 offsets across several chunks and rejects the wrong chunk version', () => {
    const text = '📄单据'.repeat(5_000)
    const document = page(text)
    const first = formatOcrPreview(document)
    const a = next(first)
    const second = formatOcrPreview(document, a.next_offset, 16, a.next_page_version)
    const b = next(second)
    expect(a.next_page_version).not.toBe(b.next_page_version)
    expect(() => formatOcrPreview(document, b.next_offset, 16, a.next_page_version)).toThrow('start_offset')
    const last = formatOcrPreview(document, b.next_offset, 16, b.next_page_version)
    const previews = [first, second, last]
    expect(previews.every(value => value.length <= 7_500 && value.isWellFormed())).toBe(true)
    expect(previews.map(value => value.split('Page 16\n')[1]).join('')).toBe(text)
    expect(last).not.toContain('next_page_version')
  })

  it('omits a version when the next page has not been started', () => {
    const first = page('a'.repeat(7_100))
    const second = page('b'.repeat(1000), { index: 16 })
    const pages = [...first.pages, ...second.pages]
    const entire = { pages, page_count: 2, processing: processingTotals(pages, 0) }
    const offset = next(formatOcrPreview(page('a'.repeat(8_000)))).next_offset
    pages[0]!.text = 'a'.repeat(offset)
    const preview = formatOcrPreview(entire)
    expect(JSON.parse(preview.split('\n')[0]!)).toMatchObject({ next_page: 17, next_offset: 0 })
    expect(preview).not.toContain('next_page_version')
  })
})

async function evict(reader: DocumentReader, owner: object): Promise<void> {
  for (let i = 0; i < 32; i++) await reader.read(owner, Uint8Array.of(i), args, async () => receipt)
}

it.each(['small', 'range'])('keeps confirmed pages for overlapping selections of a %s PDF through eviction', async (mode) => {
  const reader = new DocumentReader()
  const owner = {}
  const data = Buffer.from(textPdf(['one', 'two', 'three']))
  const input = mode === 'small' ? data : {
    key: 'input', size: data.length, verify: async (signal: AbortSignal) => { signal.throwIfAborted() },
    read: async (offset: number, length: number) => data.subarray(offset, offset + length),
  }
  const sent: string[][] = []
  const read = (pages: number[]) => reader.read(owner, input, { path: 'input.pdf', source: 'cloud', pages }, async (payload) => {
    const labels = (await readPdfText(payload)).map(page => page.text)
    sent.push(labels)
    if (sent.length === 2) await evict(reader, owner)
    return { page_count: labels.length, pages: labels.map((text, index) => ({ index, text, finish_reason: 'stop' })) }
  })
  try {
    await read([1])
    const [left, right] = await Promise.all([read([1, 2]), read([1, 3])])
    expect(left.processing).toMatchObject({ cached_pages: [1], cloud_ocr_pages: 1 })
    expect(right.processing).toMatchObject({ cached_pages: [1], cloud_ocr_pages: 1 })
    expect(right.pages.map(page => page.text)).toEqual(['one', 'three'])
    expect(sent).toEqual([['one'], ['two'], ['three']])
    await evict(reader, owner)
    expect((await read([1])).processing.cloud_ocr_pages).toBe(1)
    expect(sent).toHaveLength(4)
  } finally { await reader.dispose() }
})

it('isolates live PDF pages by login even when the host reuses the same model revision', async () => {
  const reader = new DocumentReader()
  const owner = {}
  const file = Buffer.from(textPdf(['one']))
  const upload = vi.fn(async (login: string) => ({
    page_count: 1, pages: [{ index: 0, text: login, finish_reason: 'stop' }],
  }))
  const read = (login: string) => reader.read(owner, file, { path: 'input.pdf', source: 'cloud' },
    () => upload(login), undefined, {}, 'same-revision', login)
  try {
    const [left, right] = await Promise.all([read('first'), read('second')])
    expect(left.pages[0]?.text).toBe('first')
    expect(right.pages[0]?.text).toBe('second')
    expect((await read('first')).pages[0]?.text).toBe('first')
    expect(upload).toHaveBeenCalledTimes(2)
  } finally { await reader.dispose() }
})

it('keeps verified pages visible while two matching readers are cancelling', async () => {
  const reader = new DocumentReader()
  const owner = {}
  const data = Buffer.from(textPdf(['one', 'two', 'three']))
  const input = {
    key: 'input', size: data.length, verify: async (signal: AbortSignal) => { signal.throwIfAborted() },
    read: async (offset: number, length: number) => data.subarray(offset, offset + length),
  }
  const started = Promise.withResolvers<undefined>()
  const release = Promise.withResolvers<undefined>()
  const sent: string[][] = []
  const read = (pages: number[], signal?: AbortSignal) => reader.read(owner, input, {
    path: 'input.pdf', source: 'cloud', pages,
  }, async (payload, current) => {
    const labels = (await readPdfText(payload)).map(page => page.text)
    sent.push(labels)
    if (labels.includes('two')) {
      started.resolve(undefined)
      await release.promise
      current?.throwIfAborted()
    }
    return { page_count: labels.length, pages: labels.map((text, index) => ({ index, text, finish_reason: 'stop' })) }
  }, signal)
  try {
    await read([1])
    for (let i = 0; i < 2; i++) {
      const controller = new AbortController()
      const current = read([1, 2], controller.signal)
      await started.promise
      if (i === 0) await evict(reader, owner)
      controller.abort()
      await expect(current).rejects.toMatchObject({ name: 'AbortError' })
    }
    await new Promise(resolve => setImmediate(resolve))
    const next = read([1, 2, 3])
    release.resolve(undefined)
    expect((await next).processing).toMatchObject({ cached_pages: [1], pdf_order_check_pages: [2], cloud_ocr_pages: 1 })
    expect(sent).toEqual([['one'], ['two'], ['three']])
  } finally {
    release.resolve(undefined)
    await reader.dispose()
  }
})

it('releases a cancelled queued PDF without letting a new model overtake a running upload', async () => {
  const reader = new DocumentReader()
  const owner = {}
  const started = Promise.withResolvers<undefined>()
  const release = Promise.withResolvers<undefined>()
  const settleReaders = () => new Promise<void>(resolve => setImmediate(resolve))
  const verified = new Set<string>()
  const sent: string[] = []
  const read = (key: string, model: string, signal?: AbortSignal) => {
    const data = Buffer.from(textPdf([key]))
    const input = {
      key, data, size: data.length, pageCount: 1,
      verify(current: AbortSignal) {
        current.throwIfAborted()
        verified.add(model)
        return Promise.resolve()
      },
    }
    return reader.read(owner, input, { path: 'input.pdf', source: 'cloud' }, async () => {
      sent.push(model)
      if (key === 'first') {
        started.resolve(undefined)
        await release.promise
      }
      return receipt
    }, signal, {}, model)
  }
  try {
    const first = read('first', 'running')
    await started.promise
    const controller = new AbortController()
    const cancelled = read('second', 'old', controller.signal)
    controller.abort()
    await expect(cancelled).rejects.toMatchObject({ name: 'AbortError' })
    await settleReaders()
    const results = Promise.allSettled([first, read('second', 'new')])
    await settleReaders()
    expect([...verified]).toEqual(['running'])
    release.resolve(undefined)
    expect((await results).map(result => result.status)).toEqual(['fulfilled', 'fulfilled'])
    expect(sent).toEqual(['running', 'new'])
  } finally {
    release.resolve(undefined)
    await reader.dispose()
  }
})
