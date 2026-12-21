/** The optional local sample contains only approved visible pixels and one corrected line. */
import sharp from 'sharp'
import { describe, expect, it } from 'vitest'
import { createOcrSample, type OcrSampleRequest } from '../src/ocr-sample.ts'
import { recognizeMacPages } from '../src/mac-document-ocr.ts'
import { recognizeWindowsPages } from '../src/windows-document-ocr.ts'

const request: OcrSampleRequest = {
  userApproved: true, page: 7, crop: { left: 2, top: 2, width: 8, height: 2 }, text: '合同编号 7316',
}

function samplePage() {
  return sharp({ create: { width: 16, height: 12, channels: 4, background: '#ff0000' } })
    .composite([{ input: { create: { width: 8, height: 2, channels: 4, background: '#00ff00' } }, left: 2, top: 2 }])
    .withExif({ IFD0: { ImageDescription: 'Private original name' } }).png().toBuffer()
}

describe('createOcrSample', () => {
  it('exports only the approved line, with no image metadata, page number or filename', async () => {
    const source = await samplePage()
    expect((await sharp(source).metadata()).exif).toBeDefined()
    const { png, json } = await createOcrSample(source, request)
    expect(JSON.parse(json)).toEqual({ text: '合同编号 7316' })
    const metadata = await sharp(png).metadata()
    expect(metadata).toMatchObject({ format: 'png', width: 8, height: 2, hasAlpha: false })
    expect(metadata.exif).toBeUndefined()
    expect(metadata.icc).toBeUndefined()
    expect(metadata.xmp).toBeUndefined()
    const green = Buffer.from([0, 255, 0])
    expect(await sharp(png).raw().toBuffer()).toEqual(Buffer.alloc(8 * 2 * 3, green))
  })

  it('obeys the displayed JPEG orientation and rejects coordinates outside of it', async () => {
    const source = await sharp({ create: { width: 12, height: 40, channels: 3, background: '#0000ff' } })
      .withMetadata({ orientation: 6 }).jpeg().toBuffer()
    const approved = { ...request, crop: { ...request.crop, left: 24 } }
    const { png } = await createOcrSample(source, approved)
    expect(await sharp(png).metadata()).toMatchObject({ width: 8, height: 2 })
    await expect(createOcrSample(source, { ...request, crop: { ...request.crop, top: 24 } }))
      .rejects.toMatchObject({ code: 'OCR_SAMPLE_INVALID_CROP' })
  })

  it('removes invisible RGB data, and holds the exact selection across asynchronous work', async () => {
    const source = await sharp({ create: { width: 16, height: 12, channels: 4, background: '#ff110000' } }).png().toBuffer()
    const selection = { ...request, crop: { ...request.crop } }
    const result = createOcrSample(source, selection)
    selection.crop.width = 16
    selection.text = 'changed after approval'
    source.fill(0)
    const { png, json } = await result
    expect(JSON.parse(json)).toEqual({ text: request.text })
    expect(await sharp(png).raw().toBuffer()).toEqual(Buffer.alloc(8 * 2 * 3, 255))
  })

  it.each([false, 1, 'true', undefined])('rejects a request without explicit approval (%s)', async (userApproved) => {
    const unapproved = { ...request, userApproved } as OcrSampleRequest
    await expect(createOcrSample(new Uint8Array(), unapproved)).rejects.toMatchObject({ code: 'OCR_SAMPLE_APPROVAL_REQUIRED' })
  })

  it.each([
    { left: 0, top: 0, width: 16, height: 12 },
    { left: 0, top: 0, width: 16, height: 4 },
    { ...request.crop, left: -1 },
    { ...request.crop, top: 11 },
    { ...request.crop, width: 0 },
    { ...request.crop, height: 1.5 },
  ])('rejects a whole page, excessive area or invalid selection %j', async (crop) => {
    await expect(createOcrSample(await samplePage(), { ...request, crop })).rejects.toMatchObject({ code: 'OCR_SAMPLE_INVALID_CROP' })
  })

  it('requires an original page number, a single corrected line and a bounded raster', async () => {
    const source = await samplePage()
    await expect(createOcrSample(source, { ...request, page: 0 })).rejects.toMatchObject({ code: 'OCR_SAMPLE_INVALID_PAGE' })
    for (const text of ['', '  ', 'a\nb', 'a'.repeat(513)]) {
      await expect(createOcrSample(source, { ...request, text })).rejects.toMatchObject({ code: 'OCR_SAMPLE_INVALID_TEXT' })
    }
    for (const invalid of [Buffer.from('%PDF-1.7'), source.subarray(0, 16), Buffer.alloc(20 * 1024 * 1024 + 1)]) {
      await expect(createOcrSample(invalid, request)).rejects.toMatchObject({ code: 'OCR_SAMPLE_INVALID_IMAGE' })
    }
    const controller = new AbortController()
    const result = createOcrSample(source, request, controller.signal)
    controller.abort(new Error('cancelled sample'))
    await expect(result).rejects.toThrow('cancelled sample')
  })

  it('rejects unbounded rendering requests before starting either operating system', async () => {
    for (const recognize of [recognizeMacPages, recognizeWindowsPages]) {
      for (const maxEdge of [0, 4097, 1234.5, Number.NaN]) {
        await expect(recognize(new Uint8Array(), [0], 'pdf', undefined, { maxEdge })).rejects.toMatchObject({ code: 'OCR_INVALID_REQUEST' })
      }
    }
  })
})
