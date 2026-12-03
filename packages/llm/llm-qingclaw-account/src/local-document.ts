/** Local document text and page provenance, before any account or network access. @module */
import { extname } from 'node:path'
import { readPdfText } from './local-pdf.ts'
import { recognizeMacPages } from './mac-document-ocr.ts'
import { imageMediaTypeOf, MediaArgumentError } from './media.ts'
import { processingTotals } from './ocr-output.ts'
import type { OcrDocument, OcrPage } from './ocr-output.ts'

/**
 * Read PDF text layers and recognize image-only pages with the local operating system.
 * @param bytes - file bytes obtained from the session filesystem.
 * @param path - file name used to select the reader.
 * @param signal - cancels extraction and recognition.
 * @returns indexed pages and counts suitable for previews and complete on-disk results.
 */
export async function readLocalDocument(bytes: Uint8Array, path: string, signal?: AbortSignal): Promise<OcrDocument> {
  signal?.throwIfAborted()
  const pdf = extname(path).toLowerCase() === '.pdf'
  if (!pdf && !imageMediaTypeOf(path)) {
    throw new MediaArgumentError('For a Word or PowerPoint file use the office skill to read it locally. Local document recognition accepts PDF, JPEG, PNG, WebP and BMP. No file was uploaded.')
  }
  const extracted = pdf ? await readPdfText(bytes, signal) : [{ text: '', needsOcr: true }]
  const pages: OcrPage[] = extracted.map(({ text, needsOcr }, index) => ({
    index, text, finish_reason: needsOcr ? 'unresolved' : 'stop', source: needsOcr ? 'unresolved' : 'text_layer',
  }))
  const pending = pages.filter(page => page.source === 'unresolved')
  let note: string | undefined
  if (pending.length > 0 && process.platform === 'darwin') {
    try {
      const texts = await recognizeMacPages(bytes, pending.map(page => page.index), pdf ? 'pdf' : 'image', signal)
      for (const [offset, page] of pending.entries()) {
        const text = texts[offset]
        if (text?.trim()) {
          page.text = text
          page.finish_reason = 'stop'
          page.source = 'local_ocr'
        }
      }
    } catch (error) {
      signal?.throwIfAborted()
      note = error instanceof Error ? error.message : 'Local image recognition failed.'
    }
  } else if (pending.length > 0) {
    note = 'System image recognition is unavailable on this platform. Use an available local reader for the unresolved pages.'
  }
  return {
    page_count: pages.length,
    pages,
    processing: processingTotals(pages, 0),
    ...(note ? { note } : {}),
  }
}
