/** Validate PDF rendering limits before starting native recognition. */
import { expect, it } from 'vitest'
import { recognizeMacPages } from '../src/mac-document-ocr.ts'
import { recognizeWindowsPages } from '../src/windows-document-ocr.ts'

it('rejects unbounded rendering requests before starting either operating system', async () => {
  for (const recognize of [recognizeMacPages, recognizeWindowsPages]) {
    for (const maxEdge of [0, 4097, 1234.5, Number.NaN]) {
      await expect(recognize(new Uint8Array(), [0], 'pdf', undefined, { maxEdge })).rejects.toMatchObject({ code: 'OCR_INVALID_REQUEST' })
    }
  }
})
