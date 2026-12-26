/** Range extraction across padding after an object versus bytes inside a stream. */
import { expect, it, vi } from 'vitest'
import { withLargePdf } from '../src/large-pdf.ts'
import { readPdfText } from '../src/local-pdf.ts'
import * as parser from '../src/pdf-range-python.ts'
import { annotatedPdf, textPdf } from './annotated-pdf.ts'

const MiB = 1024 * 1024
const runtime = process.env.DSH_PRIMARY_RUNTIME

// Both gaps follow the last object's header, so only startxref moves.
// Generate the gap on demand to keep the large fixture out of memory.
function paddedPdf(kind: 'between' | 'stream', comments = false) {
  const padding = kind === 'between' ? 21 * MiB : MiB
  const source = kind === 'between'
    ? Buffer.from(annotatedPdf({ count: 255, pages: [237, 238] })).toString('ascii')
    : textPdf(['ordinary stream']).replace(/\/Length (\d+)/u, (_, value: string) => '/Length ' + String(Number(value) + padding))
  const xref = source.indexOf('xref\n')
  const position = kind === 'between' ? xref : source.indexOf('\nendstream')
  const head = Buffer.from(source.slice(0, position))
  const tail = Buffer.from(source.slice(position).replace(/startxref\n\d+/u, 'startxref\n' + String(xref + padding)))
  const size = head.length + padding + tail.length
  const line = Buffer.from('%' + 'x'.repeat(125) + '\r\n')
  let received = 0
  const read = async (offset: number, length: number) => {
    received += length
    if (offset < 0 || offset + length > size || length > 256 * 1024 || received > 2 * MiB) throw new Error('unbounded read')
    const bytes = Buffer.alloc(length, 32)
    if (comments) {
      for (let i = 0; i < length; i++) bytes[i] = line[(offset + i - head.length + padding) % line.length]!
    }
    if (offset < head.length) head.copy(bytes, 0, offset)
    const start = head.length + padding
    if (offset + length > start) tail.copy(bytes, Math.max(0, start - offset), Math.max(0, offset - start))
    return bytes
  }
  return { size, read, received: () => received }
}

it.runIf(runtime).each([false, true])('skips padding after indirect annotations and continues (comments=%s)', async (comments) => {
  const source = paddedPdf('between', comments)
  const signal = AbortSignal.timeout(15_000)
  await withLargePdf(source.size, source.read, signal, async (pdf) => {
    expect(pdf.count).toBe(255)
    for (const indexes of [[236, 237], [254]]) {
      const seen = []
      for await (const batch of pdf.split(indexes)) {
        expect(batch.reason).toBeUndefined()
        const pages = await readPdfText(batch.bytes!, signal)
        expect(pages.map(page => page.text)).toEqual(batch.indexes.map(index => 'Page ' + String(index + 1)))
        seen.push(...batch.indexes)
      }
      expect(seen).toEqual(indexes)
    }
  }, runtime)
  expect(source.received()).toBeLessThan(2 * MiB)
}, 20_000)

it('isolates a stalled comment scan and preserves later pages without a desktop parser', async () => {
  const source = paddedPdf('between', true)
  const signal = AbortSignal.timeout(15_000)
  await withLargePdf(source.size, source.read, signal, async (pdf) => {
    const seen = []
    for await (const batch of pdf.split([237, 254])) {
      if (batch.bytes) {
        expect(batch.indexes).toEqual([254])
        expect((await readPdfText(batch.bytes, signal))[0]?.text).toBe('Page 255')
      } else {
        expect(batch.indexes).toEqual([237])
        expect(batch.reason).toBe('export_failed')
      }
      seen.push(...batch.indexes)
    }
    expect(seen).toEqual([237, 254])
  })
  expect(source.received()).toBeLessThan(2 * MiB)
}, 20_000)

it('keeps a large contiguous content stream on the normal range reader', async () => {
  const source = paddedPdf('stream')
  const fallback = vi.spyOn(parser, 'pythonPdf').mockRejectedValue(new Error('unexpected fallback'))
  const signal = AbortSignal.timeout(15_000)
  try {
    await withLargePdf(source.size, source.read, signal, async (pdf) => {
      const texts = []
      for await (const batch of pdf.split([0])) {
        expect(batch.reason).toBeUndefined()
        texts.push(...(await readPdfText(batch.bytes!, signal)).map(page => page.text))
      }
      expect(texts).toEqual(['ordinary stream'])
    }, runtime ?? 'unused')
    expect(source.received()).toBeGreaterThanOrEqual(MiB)
    expect(fallback).not.toHaveBeenCalled()
  } finally { fallback.mockRestore() }
}, 20_000)
