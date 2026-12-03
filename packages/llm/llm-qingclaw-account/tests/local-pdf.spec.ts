import { describe, expect, it, vi } from 'vitest'
import { readPdfText, selectPdfPages } from '../src/local-pdf.ts'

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
  let file = '%PDF-1.7\n'
  const offsets = ['0000000000 65535 f \n']
  for (const [index, object] of objects.entries()) {
    offsets.push(`${String(file.length).padStart(10, '0')} 00000 n \n`)
    file += `${index + 1} 0 obj\n${object}\nendobj\n`
  }
  const xref = file.length
  return Buffer.from(file + `xref\n0 ${offsets.length}\n${offsets.join('')}trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`)
}

describe('readPdfText', () => {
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
    expect((await readPdfText(bytes))[0]).toEqual({ text: '中文', needsOcr: false })
  })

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
