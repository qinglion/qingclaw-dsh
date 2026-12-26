/** Exercise selected pages through the bundled parser with a sparse cross-reference table beyond 4 GiB. */
import { describe, expect, it } from 'vitest'
import { withLargePdf } from '../src/large-pdf.ts'
import { readPdfText } from '../src/local-pdf.ts'
import { annotatedPdf, textPdf } from './annotated-pdf.ts'

const runtime = process.env.DSH_PRIMARY_RUNTIME

// Only the final object changes, so the existing object offsets remain valid.
function markedPage(indirect: boolean, attributes: string) {
  const file = Buffer.from(annotatedPdf({ pages: [2], indirect })).toString('ascii')
  return file.replace('/Subtype /Square', '/Subtype /Square ' + attributes)
}

async function split(file: string, indexes: number[]) {
  const start = file.indexOf('xref\n')
  const prefix = Buffer.from(file.slice(0, start))
  const offset = 2 ** 32 + 4096
  const suffix = Buffer.from(file.slice(start).replace(/startxref\n\d+/u, 'startxref\n' + String(offset)))
  let received = 0
  const read = async (position: number, length: number) => {
    received += length
    const bytes = Buffer.alloc(length, 10)
    if (position < prefix.length) bytes.set(prefix.subarray(position, position + length))
    if (position + length > offset) {
      bytes.set(suffix.subarray(Math.max(0, position - offset), position + length - offset), Math.max(0, offset - position))
    }
    return bytes
  }
  const result = await withLargePdf(offset + suffix.length, read, new AbortController().signal, async (pdf) => {
    const batches = []
    for await (const batch of pdf.split(indexes)) batches.push(batch)
    return batches
  }, runtime)
  expect(received).toBeLessThan(1024 * 1024)
  return result
}

describe.runIf(runtime)('bundled PDF range annotations', () => {
  it.each([true, false])('retains a square on its selected page without copying the old page tree (indirect: %s)', async (indirect) => {
    const file = markedPage(indirect, '/C [1 0 0] /IC [0 0 1] /Border [0 0 2] /CA 0.75 /F 4 /P 6 0 R')
    const batches = await split(file, [1, 16])
    expect(batches.map(batch => batch.indexes)).toEqual([[1, 16]])
    const bytes = batches[0]!.bytes!
    expect((await readPdfText(bytes)).map(page => page.text)).toEqual(['Page 2', 'Page 17'])
    const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs')
    const task = getDocument({ data: new Uint8Array(bytes) })
    try {
      const pdf = await task.promise
      const first = await pdf.getPage(1)
      expect(await first.getAnnotations()).toMatchObject([{
        subtype: 'Square', rect: [5, 5, 60, 30], color: new Uint8ClampedArray([255, 0, 0]),
        contentsObj: { str: 'Box 2' }, borderStyle: { width: 2 }, annotationFlags: 4,
      }])
      expect(await (await pdf.getPage(2)).getAnnotations()).toEqual([])
      expect(Buffer.from(bytes).toString('latin1')).toContain(`/P ${first.ref!.num} 0 R`)
    } finally {
      await task.destroy()
    }
  }, 30_000)

  it.each(['/P 4 0 R', '/A << /S /GoTo /D [4 0 R /Fit] >>', '/AP << /N 5 0 R >>', '/C [0 0 3 0 R]'])(
    'rejects a square with unsupported references or actions (%s)', async (attributes) => {
      const batches = await split(markedPage(true, attributes), [1])
      expect(batches).toEqual([{ indexes: [1], reason: 'export_failed' }])
    }, 30_000,
  )

  it('isolates a file attachment while retaining an adjacent page', async () => {
    const file = textPdf(['first', 'second'], { pages: [1], indirect: true, kind: 'attachment' })
    const batches = await split(file, [0, 1])
    expect(batches[0]).toEqual({ indexes: [0], reason: 'export_failed' })
    expect((await readPdfText(batches[1]!.bytes!)).map(page => page.text)).toEqual(['second'])
  }, 30_000)
})
