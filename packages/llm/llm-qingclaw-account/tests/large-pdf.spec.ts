import { execFileSync } from 'node:child_process'
import { mkdtemp, open, rmdir, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { withLargePdf, type LargePdf } from '../src/large-pdf.ts'
import { readPdfText, selectPdfPages } from '../src/local-pdf.ts'
import { annotatedPdf, textPdf } from './annotated-pdf.ts'

const MiB = 1024 * 1024

// Keep only the page dictionaries and text in memory. Each page has its own
// opaque image stream; a skipped page can occupy hundreds of MiB on disk.
function sparsePdf(images: number[], attachment = false) {
  let size = 0
  const parts: { offset: number; data: Buffer }[] = []
  const rows = ['0000000000 65535 f \n']
  function write(value: string) {
    const data = Buffer.from(value)
    parts.push({ offset: size, data })
    size += data.length
  }
  function obj(value: string, padding = 0) {
    rows.push(`${String(size).padStart(10, '0')} 00000 n \n`)
    write(`${rows.length - 1} 0 obj\n${value}`)
    size += padding
    if (padding) write('\nendstream')
    write('\nendobj\n')
  }
  write('%PDF-1.7\n')
  const file = 4 + images.length * 3
  const names = `/Names << /EmbeddedFiles << /Names [(extra.txt) ${file} 0 R] >> >>`
  obj(`<< /Type /Catalog /Pages 2 0 R ${attachment ? names : ''} >>`)
  const kids = images.map((_, i) => `${4 + i * 3} 0 R`).join(' ')
  obj(`<< /Type /Pages /Kids [${kids}] /Count ${images.length} >>`)
  obj('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>')
  for (const [index, length] of images.entries()) {
    const n = 4 + index * 3
    const text = `BT /F1 12 Tf 30 50 Td (page-${index}) Tj ET`
    obj(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 240 240] /Contents ${n + 1} 0 R
      /Resources << /Font << /F1 3 0 R >> /XObject << /Im ${n + 2} 0 R >> >> >>`)
    obj(`<< /Length ${text.length} >>\nstream\n${text}\nendstream`)
    obj(`<< /Type /XObject /Subtype /Image /Width ${index + 1} /Height 1 /BitsPerComponent 8
      /ColorSpace /DeviceGray /Filter /DCTDecode /Length ${length} >>\nstream\n${String.fromCharCode(65 + index)}`, length - 1)
  }
  if (attachment) {
    obj(`<< /Type /Filespec /F (extra.txt) /EF << /F ${file + 1} 0 R >> >>`)
    obj('<< /Length 5 >>\nstream\nextra\nendstream')
  }
  write(`xref\n0 ${rows.length}\n${rows.join('')}trailer\n<< /Size ${rows.length} /Root 1 0 R >>\nstartxref\n${size}\n%%EOF\n`)
  const read = vi.fn(async (offset: number, length: number) => {
    if (length > 256 * 1024 || offset < 0 || offset + length > size) throw new Error('unbounded read')
    const bytes = Buffer.alloc(length)
    for (const part of parts) {
      const start = Math.max(offset, part.offset)
      const end = Math.min(offset + length, part.offset + part.data.length)
      if (end > start) bytes.set(part.data.subarray(start - part.offset, end - part.offset), start - offset)
    }
    return bytes
  })
  return { size, read, parts }
}

async function collect(pdf: LargePdf, indexes: number[]) {
  const results = []
  for await (const batch of pdf.split(indexes)) results.push(batch)
  return results
}

describe('withLargePdf', () => {
  it.each([true, false])('keeps page order and square annotations across cold exports (indirect: %s)', async (indirect) => {
    const file = annotatedPdf({ indirect })
    const signal = new AbortController().signal
    const read = async (offset: number, length: number) => file.subarray(offset, offset + length)
    const indexes = Array.from({ length: 17 }, (_, i) => i)
    const batches = await withLargePdf(file.length, read, signal, pdf => collect(pdf, indexes))
    expect(batches.map(batch => batch.indexes)).toEqual([indexes.slice(0, 16), [16]])
    const text = []
    for (const batch of batches) text.push(...(await readPdfText(batch.bytes!)).map(page => page.text))
    expect(text).toEqual(indexes.map(i => `Page ${i + 1}`))

    const [single] = await withLargePdf(file.length, read, signal, pdf => collect(pdf, [0]))
    expect(single?.bytes).toBeInstanceOf(Uint8Array)
    const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs')
    const task = getDocument({ data: single!.bytes! })
    try {
      const pdf = await task.promise
      expect(pdf.numPages).toBe(1)
      expect(await (await pdf.getPage(1)).getAnnotations()).toMatchObject([{ subtype: 'Square' }])
    } finally {
      await task.destroy()
    }
  })

  it.each(['cancel', 'denied'])('propagates %s during an indirect annotation range read', async (cause) => {
    const file = annotatedPdf()
    const offset = Buffer.from(file).indexOf('obj\n[')
    expect(offset).toBeGreaterThan(4096)
    const controller = new AbortController()
    const error = new Error(cause)
    const read = async (start: number, length: number) => {
      if (start <= offset && offset < start + length) {
        if (cause === 'denied') throw error
        controller.abort(error)
      }
      return file.subarray(start, start + length)
    }
    await expect(withLargePdf(file.length, read, controller.signal, pdf => collect(pdf, [0]))).rejects.toBe(error)
  })

  it.each([true, false])('refuses embedded files on the selected page only (indirect: %s)', async (indirect) => {
    const file = Buffer.from(textPdf(['first', 'file', 'last'], { pages: [2], indirect, kind: 'attachment' }))
    await expect(selectPdfPages(file, [1])).rejects.toThrow('attachments')
    const read = async (offset: number, length: number) => file.subarray(offset, offset + length)
    const batches = await withLargePdf(file.length, read, new AbortController().signal, pdf => collect(pdf, [0, 1, 2]))
    expect(batches.map(batch => batch.indexes)).toEqual([[0], [1], [2]])
    expect(batches[0]?.bytes).toBeInstanceOf(Uint8Array)
    expect(batches[1]).toEqual({ indexes: [1], reason: 'invalid_export' })
    expect(batches[2]?.bytes).toBeInstanceOf(Uint8Array)
  })

  it.each([513, 1536])('reads only selected pages of a sparse PDF exceeding %i MiB', async (mib) => {
    const { size, read } = sparsePdf([100, mib * MiB, 100])
    expect(size).toBeGreaterThan(mib * MiB)
    const batches = await withLargePdf(size, read, new AbortController().signal, async (pdf) => {
      expect(pdf.count).toBe(3)
      return collect(pdf, [0, 2])
    })
    expect(read.mock.calls.reduce((sum, [, length]) => sum + length, 0)).toBeLessThan(MiB)
    expect(batches.map(batch => batch.indexes)).toEqual([[0, 2]])
    const pages = await readPdfText(batches[0]!.bytes!)
    expect(pages.map(page => page.text)).toEqual(['page-0', 'page-2'])
  }, 30_000)

  it('requires the trusted runtime before addressing offsets beyond PDF.js', async () => {
    const { size, read } = sparsePdf([5 * 1024 * MiB, 100])
    await expect(withLargePdf(size, read, new AbortController().signal, pdf => collect(pdf, [1])))
      .rejects.toThrow('pypdf')
    await expect(withLargePdf(size, read, new AbortController().signal,
      pdf => collect(pdf, [1]), join(tmpdir(), 'no-such-bundled-runtime'))).rejects.toThrow('pypdf')
    expect(read).not.toHaveBeenCalled()
  })

  const runtime = process.env.DSH_PRIMARY_RUNTIME
  it.runIf(runtime)('reads beyond 4 GiB with bundled pypdf and isolates an oversized stream', async () => {
    const { size, read } = sparsePdf([100, 5 * 1024 * MiB, 100])
    const batches = await withLargePdf(size, read, new AbortController().signal, async (pdf) => {
      expect(pdf.count).toBe(3)
      return collect(pdf, [0, 1, 2])
    }, runtime)
    expect(batches.map(batch => batch.indexes)).toEqual([[0], [1], [2]])
    expect(batches[1]?.bytes).toBeUndefined()
    expect(read.mock.calls.reduce((sum, [, length]) => sum + length, 0)).toBeLessThan(MiB)
    expect(read.mock.calls.some(([offset]) => offset > 2 ** 32)).toBe(true)
    for (const i of [0, 2]) {
      const pages = await readPdfText(batches[i]!.bytes!)
      expect(pages.map(page => page.text)).toEqual([`page-${i}`])
    }
  }, 30_000)

  const sparse = process.platform !== 'win32' || process.env.DSH_TEST_WINDOWS_SPARSE === '1'
  it.runIf(runtime && sparse)('seeks past a 5 GiB sparse hole on disk', async () => {
    const { size, parts } = sparsePdf([100, 5 * 1024 * MiB, 100])
    const folder = await mkdtemp(join(tmpdir(), 'qingclaw-pdf-'))
    const path = join(folder, 'sparse.pdf')
    const file = await open(path, 'wx+', 0o600)
    try {
      // NTFS requires an explicit sparse flag. Never write the large offset
      // unless the opted-in Windows runner successfully enabled it.
      if (process.platform === 'win32') {
        const root = process.env.SystemRoot
        if (!root) throw new Error('Missing Windows system directory')
        execFileSync(join(root, 'System32', 'fsutil.exe'), ['sparse', 'setflag', path], { windowsHide: true })
      }
      for (const { data, offset } of parts) await file.write(data, 0, data.length, offset)
      await file.sync()
      const info = await file.stat()
      expect(info.size).toBe(size)
      let received = 0
      const batches = await withLargePdf(info.size, async (offset, length) => {
        expect(length).toBeLessThanOrEqual(256 * 1024)
        const data = Buffer.alloc(length)
        const { bytesRead } = await file.read(data, 0, length, offset)
        received += bytesRead
        return data.subarray(0, bytesRead)
      }, new AbortController().signal, pdf => collect(pdf, [0, 2]), runtime)
      expect(received).toBeLessThan(MiB)
      expect(batches.map(batch => batch.indexes)).toEqual([[0, 2]])
      const pages = await readPdfText(batches[0]!.bytes!)
      expect(pages.map(page => page.text)).toEqual(['page-0', 'page-2'])
    } finally {
      await file.close()
      await unlink(path)
      await rmdir(folder)
    }
  }, 30_000)

  it.runIf(runtime)('cancels bundled Python during an authorized range read and refuses attachments', async () => {
    const { size, read } = sparsePdf([3 * 1024 * MiB, 100])
    const controller = new AbortController()
    const cancel = new Error('stop Python extraction')
    let extracting = false
    await expect(withLargePdf(size, async (offset, length) => {
      if (extracting) controller.abort(cancel)
      return read(offset, length)
    }, controller.signal, async (pdf) => {
      extracting = true
      return collect(pdf, [1])
    }, runtime)).rejects.toBe(cancel)
    const attached = sparsePdf([3 * 1024 * MiB, 100], true)
    await expect(withLargePdf(attached.size, attached.read, new AbortController().signal,
      pdf => collect(pdf, [1]), runtime)).rejects.toThrow('attachments')
  }, 30_000)

  it('bisects oversized batches, isolates an oversized page and preserves its neighbors', async () => {
    const { size, read } = sparsePdf([11 * MiB, 11 * MiB, 21 * MiB, 100])
    const batches = await withLargePdf(size, read, new AbortController().signal, pdf => collect(pdf, [0, 1, 2, 3]))
    expect(batches.map(batch => batch.indexes)).toEqual([[0], [1], [2], [3]])
    expect(batches[2]).toEqual({ indexes: [2], reason: 'oversized' })
    for (const index of [0, 1, 3]) expect(batches[index]!.bytes!.byteLength).toBeLessThanOrEqual(20 * MiB)
  }, 30_000)

  it('recovers from an over-budget range without reading the entire oversized page', async () => {
    const { size, read } = sparsePdf([120 * MiB, 100])
    const batches = await withLargePdf(size, read, new AbortController().signal, pdf => collect(pdf, [0, 1]))
    expect(batches[0]).toEqual({ indexes: [0], reason: 'read_limit' })
    expect(batches[1]?.bytes).toBeInstanceOf(Uint8Array)
    expect(read.mock.calls.reduce((sum, [, length]) => sum + length, 0)).toBeLessThan(MiB)
  }, 30_000)

  it('rejects invalid page selections before any export and caps each batch at 16 pages', async () => {
    const { size, read } = sparsePdf(Array.from({ length: 17 }, () => 10))
    await withLargePdf(size, read, new AbortController().signal, async (pdf) => {
      expect(await collect(pdf, [])).toEqual([])
      for (const selection of [[2, 2], [3, 1], [17], [0.5], [-1]]) {
        await expect(collect(pdf, selection)).rejects.toThrow('ascending')
      }
      const groups = []
      for await (const batch of pdf.split(Array.from({ length: 17 }, (_, i) => i))) {
        groups.push(batch.indexes.length)
        await expect(collect(pdf, [0])).rejects.toThrow('active PDF batch')
      }
      expect(groups).toEqual([16, 1])
    })
  })

  it('rejects invalid lengths before reading and refuses to export file attachments', async () => {
    const { size, read } = sparsePdf([100], true)
    const use = vi.fn(async () => {})
    const signal = new AbortController().signal
    for (const length of [0, -1, 5.1, Number.MAX_SAFE_INTEGER + 1]) {
      await expect(withLargePdf(length, read, signal, use)).rejects.toThrow('byte length')
    }
    expect(read).not.toHaveBeenCalled()
    await expect(withLargePdf(size, read, signal, use)).rejects.toThrow('attachments')
    expect(use).not.toHaveBeenCalled()
  })

  it('propagates short reads, file access failures and cancellation during extraction', async () => {
    const { size, read } = sparsePdf([MiB])
    const controller = new AbortController()
    const use = (pdf: LargePdf) => collect(pdf, [0])
    await expect(withLargePdf(size, async () => new Uint8Array(), controller.signal, use)).rejects.toThrow('changed')
    const denied = new Error('access denied')
    await expect(withLargePdf(size, async () => { throw denied }, controller.signal, use)).rejects.toBe(denied)
    const cancel = new Error('cancelled')
    let exporting = false
    await expect(withLargePdf(size, async (offset, length) => {
      if (exporting) controller.abort(cancel)
      return read(offset, length)
    }, controller.signal, async (pdf) => {
      exporting = true
      return use(pdf)
    })).rejects.toBe(cancel)
    read.mockClear()
    await expect(withLargePdf(size, read, controller.signal, use)).rejects.toBe(cancel)
    expect(read).not.toHaveBeenCalled()
  })
})
