import { describe, expect, it, vi } from 'vitest'
import { readLocalDocument } from '../src/local-document.ts'
import { readDocument } from '../src/document-routing.ts'
import { formatOcrPreview } from '../src/ocr-output.ts'
import { pdfPageCount, readPdfText, selectPdfPages } from '../src/local-pdf.ts'
import * as macOcr from '../src/mac-document-ocr.ts'

/** Small valid PDF with an explicit xref, CJK font mapping and an image XObject. */
function twoPagePdf(first: string, second: string, attachment = false): Uint8Array {
  const stream = (data: string): string => `<< /Length ${data.length} >>\nstream\n${data}\nendstream`
  const page = (contents: number): string => `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 500]
    /Resources << /Font << /F1 7 0 R >> /XObject << /Im 9 0 R >> >> /Contents ${contents} 0 R >>`
  const objects = [
    `<< /Type /Catalog /Pages 2 0 R ${attachment ? '/Names << /EmbeddedFiles << /Names [(extra.txt) 10 0 R] >> >>' : ''} >>`,
    '<< /Type /Pages /Count 2 /Kids [3 0 R 5 0 R] >>',
    page(4), stream(first), page(6), stream(second),
    '<< /Type /Font /Subtype /Type0 /BaseFont /STSong-Light /Encoding /UniGB-UCS2-H /DescendantFonts [8 0 R] >>',
    '<< /Type /Font /Subtype /CIDFontType0 /BaseFont /STSong-Light /CIDSystemInfo << /Registry (Adobe) /Ordering (GB1) /Supplement 4 >> >>',
    '<< /Type /XObject /Subtype /Image /Width 1 /Height 1 /BitsPerComponent 8 /ColorSpace /DeviceGray /Length 1 >>\nstream\nA\nendstream',
  ]
  if (attachment) objects.push('<< /Type /Filespec /F (extra.txt) /EF << /F 11 0 R >> >>', stream('attached text'))
  return assemblePdf(objects)
}

function assemblePdf(objects: string[]): Uint8Array {
  let file = '%PDF-1.7\n'
  const offsets = ['0000000000 65535 f \n']
  for (const [index, object] of objects.entries()) {
    offsets.push(`${String(file.length).padStart(10, '0')} 00000 n \n`)
    file += `${index + 1} 0 obj\n${object}\nendobj\n`
  }
  const xref = file.length
  return Buffer.from(file + `xref\n0 ${offsets.length}\n${offsets.join('')}trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`)
}

// Stale form values and annotation comments intentionally differ from the drawn appearance.
function markedPage(kind: string, body = '', flags = '/F 4', mode: number | 'missing' = 0): Uint8Array {
  const resources = '/Resources << /Font << /F1 3 0 R >> /XObject << /Im 8 0 R >> >>'
  const form = kind === 'Widget' ? '/AcroForm << /Fields [6 0 R] >>' : ''
  const field = kind === 'Widget' ? '/FT /Tx /T (receipt) /V (stale value)' : ''
  const border = '1 1 298 58 re S'
  const ref = mode === 'missing' ? '' : '/AP << /N 7 0 R >>'
  const appearance = kind === 'Square' || kind === 'Link' || mode === 'missing' ? border : border + ` BT ${mode} Tr /F1 24 Tf 10 14 Td (Paid 12000.00) Tj ET`
  return assemblePdf([
    `<< /Type /Catalog /Pages 2 0 R ${form} >>`,
    '<< /Type /Pages /Count 1 /Kids [4 0 R] >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 300] ${resources} /Contents 5 0 R /Annots [6 0 R] >>`,
    `<< /Length ${body.length} >>\nstream\n${body}\nendstream`,
    `<< /Type /Annot /Subtype /${kind} /P 4 0 R /Rect [50 100 350 160] ${flags} /Contents (private comment)
      /DA (/F1 24 Tf 0 g) ${ref} ${field} >>`,
    `<< /Type /XObject /Subtype /Form /BBox [0 0 300 60] ${resources} /Length ${appearance.length} >>\nstream\n${appearance}\nendstream`,
    '<< /Type /XObject /Subtype /Image /Width 1 /Height 1 /BitsPerComponent 8 /ColorSpace /DeviceGray /Length 1 >>\nstream\nA\nendstream',
  ])
}

describe('readPdfText', () => {
  it.each(['FreeText', 'Widget'])('reads the visible %s appearance without exposing metadata or paying for OCR', async (kind) => {
    const upload = vi.fn(async () => { throw new Error('unexpected upload') })
    for (const header of ['', 'BT /F1 18 Tf 50 250 Td (Transaction) Tj ET']) {
      const file = markedPage(kind, header)
      const document = await readDocument(file, 'bill.pdf', 'auto', upload, undefined, { inspectImages: true })
      expect(document.pages).toEqual([{
        index: 0, text: header ? 'Transaction\nPaid 12000.00' : 'Paid 12000.00', finish_reason: 'stop', source: 'text_layer',
      }])
      expect(document.processing.blank_pages).toBeUndefined()
    }
    expect(upload).not.toHaveBeenCalled()
  })

  it('omits hidden appearances and flags unread annotation text without requesting paid OCR', async () => {
    const upload = vi.fn(async () => { throw new Error('unexpected upload') })
    const hidden = await readDocument(markedPage('FreeText', '', '/F 2'), 'hidden.pdf', 'auto', upload)
    expect(hidden.pages[0]?.text).toBe('')
    const password = await readDocument(markedPage('Widget', '', '/F 4 /Ff 8192'), 'protected.pdf', 'auto', upload)
    expect(password.pages[0]?.text).toBe('')
    const stamp = await readDocument(markedPage('Stamp'), 'marked.pdf', 'auto', upload)
    expect(stamp.processing).toMatchObject({ review_pages: [1], unresolved_pages: [1] })
    expect(stamp.processing.blank_pages).toBeUndefined()
    expect(formatOcrPreview(stamp)).toContain('Check the original page')
    expect(upload).not.toHaveBeenCalled()
  })

  it('distinguishes plain annotation borders from scans behind form text', async () => {
    const upload = vi.fn(async () => { throw new Error('unexpected upload') })
    for (const kind of ['Square', 'Link']) {
      const doc = await readDocument(markedPage(kind), 'shape.pdf', 'auto', upload)
      expect(doc.pages[0]?.text).toBe('')
      expect(doc.processing.unresolved_pages).toEqual([])
    }
    expect(upload).not.toHaveBeenCalled()
    const scan = markedPage('Widget', 'q 400 0 0 300 0 0 cm /Im Do Q')
    expect(await readPdfText(scan)).toEqual([{ text: 'Paid 12000.00', needsOcr: true }])
    const outlines = markedPage('Widget', '50 50 200 200 re f')
    expect(await readPdfText(outlines)).toEqual([{ text: 'Paid 12000.00', needsOcr: true }])
  })

  it.each([3, 7])('keeps the body and warns about invisible or clip-only form text (%i Tr)', async (mode) => {
    const upload = vi.fn(async () => { throw new Error('unexpected upload') })
    const file = markedPage('Widget', 'BT /F1 18 Tf 50 250 Td (Transaction) Tj ET', '/F 4', mode)
    const result = await readDocument(file, 'bill.pdf', 'auto', upload)
    expect(result.pages[0]).toMatchObject({ text: 'Transaction', finish_reason: 'review', quality_reason: 'annotation_text_unchecked' })
    expect(formatOcrPreview(result)).toContain('Transaction\n[Check the original page')
    expect(upload).not.toHaveBeenCalled()
  })

  it.each(['Widget', 'FreeText'])('flags %s without an appearance instead of copying metadata or claiming a blank page', async (kind) => {
    const upload = vi.fn(async () => { throw new Error('unexpected upload') })
    const result = await readDocument(markedPage(kind, '', '/F 4', 'missing'), 'form.pdf', 'auto', upload)
    expect(result.pages[0]).toMatchObject({ text: '', quality_reason: 'annotation_text_unchecked' })
    expect(result.processing).toMatchObject({ unresolved_pages: [1], review_pages: [1] })
    expect(result.processing.blank_pages).toBeUndefined()
    expect(upload).not.toHaveBeenCalled()
  })

  it('does not pass password fields to native or cloud OCR even on a scan or a malformed content stream', async () => {
    const upload = vi.fn(async () => { throw new Error('unexpected upload') })
    const native = vi.spyOn(macOcr, 'recognizeMacPages').mockResolvedValue([{ text: 'unexpected native OCR' }])
    const platform = vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin')
    try {
      for (const body of ['q 400 0 0 300 0 0 cm /Im Do Q', '2 Do']) {
        const file = markedPage('Widget', body, '/F 4 /Ff 8192', 'missing')
        const result = await readDocument(file, 'secret.pdf', 'auto', upload, undefined, { inspectImages: true })
        expect(result.pages[0]).toMatchObject({ text: '', quality_reason: 'annotation_text_unchecked' })
        expect(result.processing.unresolved_pages).toEqual([1])
      }
      expect(native).not.toHaveBeenCalled()
      expect(upload).not.toHaveBeenCalled()
    } finally {
      platform.mockRestore()
      native.mockRestore()
    }
  })

  it('reads Chinese text using bundled CMaps, preserves a blank second page and leaves caller bytes intact', async () => {
    const bytes = twoPagePdf('BT /F1 16 Tf 30 100 Td <4E2D6587> Tj ET', '')
    const original = new Uint8Array(bytes)
    expect(await readPdfText(bytes)).toEqual([{ text: '中文', needsOcr: false }, { text: '', needsOcr: false }])
    expect([...bytes]).toEqual([...original])
  }, 30_000)

  it('flags a page-sized image with only a page number, and vector outlines with no text', async () => {
    const bytes = twoPagePdf('q 400 0 0 500 0 0 cm /Im Do Q BT /F1 10 Tf 200 12 Td <0031> Tj ET', '50 50 200 200 re f')
    expect(await readPdfText(bytes)).toEqual([{ text: '1', needsOcr: true }, { text: '', needsOcr: true }])
  })

  it('isolates a malformed PDF content stream and retains the neighboring page before or after it', async () => {
    const good = 'BT /F1 16 Tf 30 100 Td <4E2D6587> Tj ET'
    const bad = '2 Do' // A painted XObject must be named; this operand is a number.
    const goodResult = { text: '中文', needsOcr: false }
    const badResult = { text: '', needsOcr: true }
    expect(await readPdfText(twoPagePdf(bad, good))).toEqual([badResult, goodResult])
    expect(await readPdfText(twoPagePdf(good, bad))).toEqual([goodResult, badResult])
  }, 30_000)

  it('keeps a short title when the image is a small logo', async () => {
    const bytes = twoPagePdf('q 20 0 0 20 4 4 cm /Im Do Q BT /F1 16 Tf 30 100 Td <4E2D6587> Tj ET', '')
    const normal = await readLocalDocument(bytes, 'title.pdf')
    expect(normal.pages[0]).toMatchObject({ text: '中文', quality: 'unchecked', finish_reason: 'stop' })
    expect(normal.processing).toMatchObject({ unchecked_image_pages: [1], blank_pages: [2] })
    expect((await readPdfText(bytes, undefined, { inspectImages: true }))[0]).toEqual({ text: '中文', needsOcr: true })
  })

  it('counts verified form text when deciding whether a tiny logo needs OCR', async () => {
    const bytes = markedPage('Widget', 'q 7 0 0 7 4 4 cm /Im Do Q')
    expect(await readPdfText(bytes)).toEqual([{ text: 'Paid 12000.00', needsOcr: false, uncheckedImages: true }])
    expect(await readPdfText(bytes, undefined, { inspectImages: true })).toEqual([{ text: 'Paid 12000.00', needsOcr: true }])
  })

  it('checks full-page scans under long headers but defers images behind body text until requested', async () => {
    const scan = 'q 400 0 0 500 0 0 cm /Im Do Q '
    const heading = 'BT /F1 8 Tf 10 450 Td <' + '4E2D'.repeat(41) + '> Tj ET'
    const body = [380, 300, 200].map(y => 'BT /F1 8 Tf 10 ' + String(y) + ' Td <' + '6587'.repeat(18) + '> Tj ET').join(' ')
    const bytes = twoPagePdf(scan + heading, scan + body)
    expect(await pdfPageCount(bytes)).toBe(2)
    const pages = await readPdfText(bytes)
    expect(pages[0]).toEqual({ text: '中'.repeat(41), needsOcr: true })
    expect(pages[1]).toMatchObject({ needsOcr: false, uncheckedImages: true })
    expect(await readPdfText(bytes, undefined, { indexes: [1], inspectImages: true })).toEqual([
      { text: pages[1]!.text, needsOcr: true },
    ])
    await expect(readPdfText(bytes, undefined, { indexes: [2] })).rejects.toThrow('outside')
  })

  it('retains native text and original page indexes when selected scans need review', async () => {
    const bytes = twoPagePdf('', 'q 400 0 0 500 0 0 cm /Im Do Q BT /F1 10 Tf 200 12 Td <4E2D6587> Tj ET')
    const vision = vi.spyOn(macOcr, 'recognizeMacPages').mockResolvedValueOnce([{ text: 'blurred', confidence: 0.3 }])
    const platform = vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin')
    try {
      const doc = await readLocalDocument(bytes, 'brief.pdf', undefined, { indexes: [1] })
      expect(vision).toHaveBeenCalledWith(bytes, [1], 'pdf', undefined)
      expect(doc).toMatchObject({
        page_count: 1, processing: { review_pages: [2], unresolved_pages: [2] },
        pages: [{ index: 1, text: 'blurred', text_layer: '中文', confidence: 0.3, quality: 'review', quality_reason: 'low_confidence' }],
      })
    } finally {
      platform.mockRestore()
      vision.mockRestore()
    }
  })

  it('separates a confirmed blank page from an unreadable image and a header-only result', async () => {
    const image = 'q 400 0 0 500 0 0 cm /Im Do Q '
    const bytes = twoPagePdf(image, image + 'BT /F1 10 Tf 200 12 Td <4E2D6587> Tj ET')
    const vision = vi.spyOn(macOcr, 'recognizeMacPages')
      .mockResolvedValueOnce([{ text: '', blank: true }, { text: '中 文', confidence: 1 }])
      .mockResolvedValueOnce([{ text: '' }, null])
    const platform = vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin')
    try {
      const checked = await readLocalDocument(bytes, 'receipt.pdf')
      expect(checked.processing).toMatchObject({ blank_pages: [1], review_pages: [2], unresolved_pages: [2] })
      expect(checked.pages[1]).toMatchObject({ quality_reason: 'only_text_layer', text_layer: '中文' })
      const empty = await readLocalDocument(bytes, 'receipt.pdf')
      expect(empty.processing).toMatchObject({ review_pages: [1], unresolved_pages: [1, 2] })
      expect(empty.pages[0]).toMatchObject({ quality_reason: 'empty_text' })
      expect(empty.pages[1]).toMatchObject({ text: '中文', source: 'unresolved' })
    } finally {
      platform.mockRestore()
      vision.mockRestore()
    }
  })

  it.runIf(process.platform === 'darwin')('checks for solid white pixels before marking a rendered page blank', async () => {
    const pdf = twoPagePdf('1 1 1 rg 0 0 400 500 re f', '')
    const doc = await readLocalDocument(pdf, 'white.pdf', undefined, { indexes: [0] })
    expect(doc.pages).toMatchObject([{ index: 0, quality: 'blank', finish_reason: 'stop' }])
  }, 100_000)

  it('releases the loading task when cancelled during parsing', async () => {
    const controller = new AbortController()
    const add = controller.signal.addEventListener.bind(controller.signal)
    vi.spyOn(controller.signal, 'addEventListener').mockImplementationOnce((...args) => {
      add(...args)
      queueMicrotask(() => { controller.abort(new Error('cancelled while loading')) })
    })
    await expect(readPdfText(twoPagePdf('', ''), controller.signal)).rejects.toThrow('cancelled while loading')
  })

  it('propagates cancellation and rejects invalid files', async () => {
    await expect(readPdfText(new Uint8Array(), AbortSignal.abort(new Error('stopped')))).rejects.toThrow('stopped')
    await expect(readPdfText(new Uint8Array())).rejects.toThrow()
  })
})

describe('selectPdfPages', () => {
  const source = twoPagePdf('BT /F1 16 Tf 30 100 Td <4E2D> Tj ET', 'BT /F1 16 Tf 30 100 Td <6587> Tj ET')

  it('creates a PDF containing only the selected source page and preserves arbitrary page order', async () => {
    const subset = await selectPdfPages(source, [1])
    expect(await readPdfText(subset)).toEqual([{ text: '文', needsOcr: false }])
    const reversed = await selectPdfPages(source, [1, 0])
    expect(await readPdfText(reversed)).toEqual([{ text: '文', needsOcr: false }, { text: '中', needsOcr: false }])
  }, 30_000)

  it('rejects empty, repeated, invalid and out-of-range page selections', async () => {
    for (const indexes of [[], [0, 0], [2], [-1], [0.5]]) await expect(selectPdfPages(source, indexes)).rejects.toThrow()
    await expect(selectPdfPages(source, [0], AbortSignal.abort(new Error('stop')))).rejects.toThrow('stop')
  })

  it('keeps document-level file attachments out of an extracted PDF', async () => {
    await expect(selectPdfPages(twoPagePdf('', '', true), [1])).rejects.toThrow('file attachments')
  })
})

it('reports a suspicious amount without a second pass by default and escalates only for an explicit check', async () => {
  const { readDocument } = await import('../src/document-routing.ts')
  const { OcrTrace } = await import('../src/ocr-run.ts')
  const bytes = twoPagePdf('q 400 0 0 500 0 0 cm /Im Do Q', '')
  const vision = vi.spyOn(macOcr, 'recognizeMacPages').mockResolvedValue([{ text: '人民币38.590.43元', confidence: 0.8 }])
  const platform = vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin')
  const upload = vi.fn(async () => ({ page_count: 1, pages: [{ index: 0, text: '人民币38,590.43元', finish_reason: 'stop' }] }))
  const trace = new OcrTrace()
  try {
    const run = { trace, policy: { revision: 3, maxRenderEdge: 2600, cloudTimeoutMs: 90_000, amountPatterns: ['###.###.###.##'] } }
    const fast = await readDocument(bytes, 'case.pdf', 'auto', upload, undefined, { indexes: [0], run })
    expect(fast.processing).toMatchObject({ review_pages: [1], unresolved_pages: [], cloud_ocr_pages: 0 })
    expect(fast.pages[0]?.text).toBe('人民币38.590.43元')
    expect(vision).toHaveBeenCalledWith(bytes, [0], 'pdf', undefined, { maxEdge: 2600 })
    expect(trace).toMatchObject({ warnings: 1, cloud: 'none', local: 'ok' })
    expect(upload).not.toHaveBeenCalled()
    const strict = await readDocument(bytes, 'case.pdf', 'auto', upload, undefined, { indexes: [0], quality: 'accurate', run })
    expect(strict.pages[0]?.text).toBe('人民币38,590.43元')
    expect(upload).toHaveBeenCalledOnce()
    const local = await readDocument(bytes, 'case.pdf', 'local', upload, undefined, { indexes: [0], quality: 'accurate', run })
    expect(local.processing.unresolved_pages).toEqual([1])
    expect(upload).toHaveBeenCalledOnce()
    vision.mockResolvedValue([{ text: '人民币100.000.000.00元', confidence: 0.9 }])
    const advisory = await readDocument(bytes, 'case.pdf', 'auto', upload, undefined, { indexes: [0], quality: 'accurate', run })
    expect(advisory.pages[0]).toMatchObject({ finish_reason: 'stop', quality_reason: 'amount_hint' })
    expect(upload).toHaveBeenCalledOnce()
  } finally {
    vision.mockRestore()
    platform.mockRestore()
  }
})
