/** Local document text and the extraction method used for each page. @module */
import { extname } from 'node:path'
import { readPdfText } from './local-pdf.ts'
import type { LocalPdfPage, LocalReadOptions } from './local-pdf.ts'
import { recognizeMacPages } from './mac-document-ocr.ts'
import { imageMediaTypeOf, MediaArgumentError } from './media.ts'
import { matchesAmountPattern, ocrIssue } from './ocr-quality.ts'
import { processingTotals } from './ocr-output.ts'
import type { OcrDocument, OcrPage } from './ocr-output.ts'
import { recognizeWindowsPages } from './windows-document-ocr.ts'

function embeddedPage(page: LocalPdfPage, index: number): OcrPage {
  const { text, needsOcr } = page
  if (needsOcr) return { index, text, finish_reason: 'unresolved', source: 'unresolved' }
  const layer: OcrPage = { index, text, finish_reason: 'stop', source: 'text_layer' }
  if (page.uncheckedAnnotationText) {
    layer.finish_reason = 'review'
    layer.quality = 'review'
    layer.quality_reason = 'annotation_text_unchecked'
  } else if (page.uncheckedImages) {
    layer.quality = 'unchecked'
    layer.quality_reason = 'embedded_images'
  } else if (!text) {
    layer.quality = 'blank'
  }
  return layer
}

/**
 * Read PDF text layers and recognize image-only pages with the local operating system.
 * @param bytes - file bytes obtained from the session filesystem.
 * @param path - file name used to select the reader.
 * @param signal - cancels extraction and recognition when supplied.
 * @param options - restrict PDF processing to original indexes or inspect all embedded images.
 * @returns indexed pages and counts suitable for previews and complete on-disk results.
 */
export async function readLocalDocument(
  bytes: Uint8Array, path: string, signal?: AbortSignal, options: LocalReadOptions = {},
): Promise<OcrDocument> {
  signal?.throwIfAborted()
  const pdf = extname(path).toLowerCase() === '.pdf'
  if (!pdf && !imageMediaTypeOf(path)) {
    throw new MediaArgumentError('Use read for Word. Load office for spreadsheets or slides. Local document recognition accepts PDF, JPEG, PNG, WebP and BMP. No file was uploaded.')
  }
  const extracted = pdf ? await readPdfText(bytes, signal, options) : [{ text: '', needsOcr: true }]
  const pages = extracted.map((page, offset) => embeddedPage(page, options.indexes?.[offset] ?? offset))
  const trace = options.run?.trace
  const pending = pages.filter(page => page.source === 'unresolved')
  let note: string | undefined
  if (pending.length > 0 && (process.platform === 'darwin' || process.platform === 'win32')) {
    try {
      const recognize: typeof recognizeMacPages = process.platform === 'win32' ? recognizeWindowsPages : recognizeMacPages
      const nativeArgs = [bytes, pending.map(page => page.index), pdf ? 'pdf' : 'image', signal] as const
      const edge = options.run?.policy?.maxRenderEdge
      const results = edge === undefined ? await recognize(...nativeArgs) : await recognize(...nativeArgs, { maxEdge: edge })
      trace?.localResult(results.some(page => !page) ? 'partial' : 'ok')
      for (const [offset, page] of pending.entries()) {
        const result = results[offset]
        if (!result) continue
        if (result.blank && !page.text) {
          page.source = 'local_ocr'
          page.finish_reason = 'stop'
          page.quality = 'blank'
          continue
        }
        const layer = page.text
        if (layer) page.text_layer = layer
        if (result.text.trim()) {
          page.text = result.text
          page.source = 'local_ocr'
        }
        let issue = ocrIssue(result.text)
        if (result.confidence !== undefined) {
          page.confidence = result.confidence
          // Vision 2 gave 0.5 for an illegible amount, while Vision 3 also gives
          // 0.5 to clear print (including small stamps).
          if (result.confidence < 0.5 || (result.revision === 2 && result.confidence === 0.5)) {
            if (!issue || issue === 'suspicious_number') issue = 'low_confidence'
          }
        }
        if ((!issue || issue === 'suspicious_number') && layer && layer.replace(/\s/gu, '').includes(result.text.replace(/\s/gu, ''))) {
          issue = 'only_text_layer'
        }
        if (!issue && matchesAmountPattern(result.text, options.run?.policy?.amountPatterns)) issue = 'amount_hint'
        if (trace && (issue === 'suspicious_number' || issue === 'amount_hint')) trace.warnings++
        if (issue) {
          // In fast mode a suspect amount alone never orders another OCR pass.
          const advisory = issue === 'amount_hint' || (issue === 'suspicious_number' && options.quality !== 'accurate')
          page.finish_reason = advisory ? 'stop' : 'review'
          page.quality = 'review'
          page.quality_reason = issue
        } else {
          page.finish_reason = 'stop'
        }
      }
    } catch (error) {
      signal?.throwIfAborted()
      trace?.localFailure(error)
      note = error instanceof Error ? error.message : 'Local image recognition failed.'
    }
  } else if (pending.length > 0) {
    trace?.localResult('unsupported')
    note = 'System image recognition is unavailable on this platform. Use an available local reader for the unresolved pages.'
  }
  return {
    page_count: pages.length,
    pages,
    processing: processingTotals(pages, 0),
    ...(note ? { note } : {}),
  }
}
