/** Check both visible drawings and the bytes excluded from a submitted PDF selection. */
import { describe, expect, it, vi } from 'vitest'
import { DocumentReader } from '../src/document-reader.ts'
import { readPdfText } from '../src/local-pdf.ts'
import { inspectPdfUpload } from '../src/large-pdf.ts'

const runtime = process.env.DSH_PRIMARY_RUNTIME
const marker = 'OtherPageConfidential'
const blue = '0000FF0000FF0000FF0000FF'

function content(body: string, attrs = '') {
  return `<< ${attrs} /Length ${body.length} >>\nstream\n${body}\nendstream`
}

function sharedPdf(option = '', thumbnail = false) {
  const form = '/Type /XObject /Subtype /Form /BBox [0 0 240 120]'
  const image = '/Type /XObject /Subtype /Image /ColorSpace /DeviceRGB /Width 2 /Height 2 /BitsPerComponent 8 /Filter /ASCIIHexDecode'
  const draw = 'q 40 0 0 40 10 5 cm /Patch Do Q'
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Count 3 /Kids [3 0 R 4 0 R 5 0 R] /MediaBox [0 0 240 120] >>',
    ...[6, 7, 8].map(index => `<< /Type /Page /Parent 2 0 R /Resources 9 0 R /Contents ${index} 0 R ${thumbnail ? '/Thumb 15 0 R' : ''} >>`),
    content('BT /F1 14 Tf 10 95 Td (First) Tj ET /Panel Do'),
    content(thumbnail ? '/Panel Do' : `/Unused Do ${draw}`),
    content('BT /F1 14 Tf 10 95 Td (Third) Tj ET /Panel Do'),
    '<< /Font << /F1 10 0 R >> /XObject 11 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    '<< /Panel 12 0 R /Unused 13 0 R /Patch 15 0 R >>',
    // The form shadows the page-level /Patch with its own image.
    content(`BT /F1 12 Tf 12 70 Td (PanelText) Tj ET ${draw}`,
      `${form} /Resources << /Font << /F1 10 0 R >> /XObject << /Patch 14 0 R /Hidden 13 0 R >> >>`),
    content(`BT /F1 12 Tf 12 70 Td (${marker}) Tj ET`,
      `${form} /Resources << /Font << /F1 10 0 R >> >> ${option}`),
    content('FF0000FF0000FF0000FF0000>', image),
    content(blue + '>', image),
  ]
  let pdf = '%PDF-1.7\n'
  const offsets = ['0000000000 65535 f ']
  for (const [index, object] of objects.entries()) {
    offsets.push(String(pdf.length).padStart(10, '0') + ' 00000 n ')
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`
  }
  return Buffer.from(pdf + `xref\n0 ${offsets.length}\n${offsets.join('\n')}\ntrailer\n<< /Root 1 0 R /Size ${offsets.length} >>\nstartxref\n${pdf.length}\n%%EOF\n`)
}

async function appearance(bytes: Uint8Array, number: number) {
  const { getDocument, VerbosityLevel } = await import('pdfjs-dist/legacy/build/pdf.mjs')
  const task = getDocument({ data: new Uint8Array(bytes), verbosity: VerbosityLevel.ERRORS })
  try {
    const pdf = await task.promise
    const page = await pdf.getPage(number)
    const viewport = page.getViewport({ scale: 1 })
    // PDF.js supplies its own Node canvas factory, typed as Object.
    const factory = pdf.canvasFactory as {
      create(w: number, h: number): {
        canvas: Parameters<typeof page.render>[0]['canvas']
        context: { getImageData(x: number, y: number, w: number, h: number): { data: Uint8ClampedArray } }
      }
    }
    const { canvas, context } = factory.create(viewport.width, viewport.height)
    await page.render({ canvas, viewport }).promise
    return Buffer.from(context.getImageData(0, 0, viewport.width, viewport.height).data)
  } finally { await task.destroy() }
}

describe.runIf(runtime)('shared PDF drawing resources', () => {
  it.each(['memory', 'range'])('keeps form-local images and discards unselected streams from a %s PDF', async (mode) => {
    const data = sharedPdf()
    const reader = new DocumentReader()
    const upload = vi.fn(async (bytes: Uint8Array) => {
      const pages = (await readPdfText(bytes)).map(({ text }, index) => ({ index, text, finish_reason: 'stop' }))
      return { pages, page_count: pages.length }
    })
    const input = mode === 'memory' ? data : {
      key: 'sample', size: data.length, verify: async (signal: AbortSignal) => { signal.throwIfAborted() },
      read: async (start: number, length: number) => data.subarray(start, start + length),
    }
    const checkUpload = vi.fn()
    try {
      const result = await reader.read({}, input, { path: 'example.pdf', source: 'cloud', pages: [3, 1] }, upload,
        undefined, { runtime: runtime!, checkUpload })
      expect(upload).toHaveBeenCalledOnce()
      const submitted = upload.mock.calls[0]![0]
      expect(checkUpload).toHaveBeenLastCalledWith(submitted.byteLength)
      expect(result.processing).toMatchObject({ cloud_ocr_pages: 2, selected_pages: [1, 3], unresolved_pages: [] })
      expect(result.pages.map(p => p.index)).toEqual([0, 2])
      const text = Buffer.from(submitted).toString('latin1')
      expect(text).not.toContain(marker)
      expect(text).not.toContain(blue)
      expect(text).not.toMatch(/\/Unused\b|\/Hidden\b/u)
      const pages = await readPdfText(submitted)
      expect(pages.map(page => page.text)).toEqual([
        expect.stringMatching(/First.*PanelText/su), expect.stringMatching(/Third.*PanelText/su),
      ])
      for (const [index, number] of [1, 3].entries()) {
        const original = await appearance(data, number)
        const rendered = await appearance(submitted, index + 1)
        expect(original.includes(Buffer.from([255, 0, 0, 255]))).toBe(true)
        expect(rendered.equals(original)).toBe(true)
      }
    } finally { await reader.dispose() }
  }, 30_000)

  it('refuses an associated file even inside a form that could otherwise be discarded', async () => {
    const bytes = sharedPdf('/AF [<< /Type /Filespec /F (extra.txt) >>]')
    await expect(inspectPdfUpload(bytes, runtime!, true, new AbortController().signal)).rejects.toThrow('file attachments')
  })

  it('refuses an unused image still reachable through a separate page thumbnail', async () => {
    const bytes = sharedPdf('', true)
    await expect(inspectPdfUpload(bytes, runtime!, true, new AbortController().signal)).rejects.toThrow('unused graphics')
  })
})
