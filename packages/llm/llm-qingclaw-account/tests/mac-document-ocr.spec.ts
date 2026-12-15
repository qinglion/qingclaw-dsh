import { readFile } from 'node:fs/promises'
import { describe, expect, it } from 'vitest'
import { recognizeMacPages } from '../src/mac-document-ocr.ts'

const sample = new URL('./fixtures/local-ocr-text.png', import.meta.url)

describe.runIf(process.platform === 'darwin')('macOS document OCR', () => {
  it.each(['local-ocr-text.png', 'local-ocr-transparent-black.png', 'local-ocr-transparent-white.png'])(
    'recognizes text on opaque and transparent backgrounds (%s)',
    async (file) => {
      const data = await readFile(new URL('./fixtures/' + file, import.meta.url))
      const [page] = await recognizeMacPages(data, [0], 'image')
      expect(page?.text).toBe('QINGCLAW OCR 7316')
      expect(page?.confidence).toBeGreaterThanOrEqual(0)
      expect(page?.confidence).toBeLessThanOrEqual(1)
    }, 100_000,
  )

  it('retains neighboring PDF pages when PDFKit cannot render a zero-sized page', async () => {
    const pdf = await readFile(new URL('./fixtures/local-ocr-invalid-middle-page.pdf', import.meta.url))
    const pages = await recognizeMacPages(pdf, [0, 1, 2], 'pdf')
    expect(pages.map(page => page?.text)).toEqual(['ALPHA', undefined, 'OMEGA'])
  }, 160_000)

  it('rejects unavailable pages and malformed data', async () => {
    const invalid = new Uint8Array([0, 1, 2])
    await expect(recognizeMacPages(invalid, [1], 'image')).rejects.toThrow('Invalid local OCR page index')
    await expect(recognizeMacPages(invalid, [0], 'image')).rejects.toThrow('could not be decoded')
    await expect(recognizeMacPages(invalid, [0], 'pdf')).rejects.toThrow()
  }, 20_000)

  it('terminates an active request on cancellation', async () => {
    const controller = new AbortController()
    const running = recognizeMacPages(await readFile(sample), [0], 'image', controller.signal)
    controller.abort(new Error('stopped OCR'))
    await expect(running).rejects.toThrow('stopped OCR')
  })
})
