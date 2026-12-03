/** Document extraction order and page-level cloud fallback for parse_document. @module */
import { LlmError } from '@deepseek-ai/dsh-llm'
import { readLocalDocument } from './local-document.ts'
import { selectPdfPages } from './local-pdf.ts'
import { MediaArgumentError } from './media.ts'
import { cloudOcrDocument, processingTotals } from './ocr-output.ts'
import type { OcrDocument } from './ocr-output.ts'

type CloudUpload = (bytes: Uint8Array) => Promise<Record<string, unknown>>

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function checkCancellation(signal: AbortSignal | undefined, error: unknown): void {
  signal?.throwIfAborted()
  if (error instanceof Error && error.name === 'AbortError') throw error
}

/** Relate each submitted page to its original zero-based index and retain useful local text. */
function mergePages(local: OcrDocument, cloud: OcrDocument, indexes: number[]): OcrDocument {
  if (cloud.page_count !== indexes.length) {
    throw new LlmError('Cloud OCR returned a different number of pages than were submitted.', 'INVALID_RESPONSE')
  }
  const pages = local.pages.slice()
  for (const [offset, index] of indexes.entries()) {
    const page = cloud.pages[offset]
    const original = pages[index]
    if (!page || !original) throw new LlmError('Cloud OCR could not be matched to a source page.', 'INVALID_RESPONSE')
    if (page.finish_reason === 'stop' || (original.finish_reason !== 'stop' && page.text)) {
      pages[index] = { ...page, index }
    }
  }
  return { ...cloud, pages, page_count: pages.length, processing: processingTotals(pages, cloud.page_count) }
}

function hasUsablePage(local: OcrDocument): boolean {
  return local.processing.unresolved_pages.length === 0 || local.pages.some(page => page.text.trim().length > 0)
}

async function preferCloud(
  bytes: Uint8Array, path: string, upload: CloudUpload, signal?: AbortSignal,
): Promise<OcrDocument> {
  let cloud: OcrDocument
  try {
    cloud = cloudOcrDocument(await upload(bytes))
  } catch (error) {
    checkCancellation(signal, error)
    let local: OcrDocument
    try {
      local = await readLocalDocument(bytes, path, signal)
    } catch (localError) {
      checkCancellation(signal, localError)
      throw error
    }
    if (!hasUsablePage(local)) throw error
    return { ...local, processing: processingTotals(local.pages, null), note: `Cloud OCR failed. Using available local text. ${errorText(error)}` }
  }
  if (cloud.processing.unresolved_pages.length === 0) return cloud
  // A successful but truncated cloud response can still be repaired without another paid call.
  try {
    const local = await readLocalDocument(bytes, path, signal)
    return mergePages(local, cloud, local.pages.map(page => page.index))
  } catch (error) {
    checkCancellation(signal, error)
    return { ...cloud, note: `Local recovery could not complete the cloud result. ${errorText(error)}` }
  }
}

/**
 * Read locally unless cloud is preferred; in automatic mode submit only the pages still needed.
 * @param bytes - file contents already admitted by the session filesystem.
 * @param path - file name specifying the document format.
 * @param source - preferred reader, or local when upload is prohibited.
 * @param upload - one account-site request for the supplied file bytes.
 * @param signal - cancels the operation across both readers.
 * @returns pages in original order, per-source totals and remaining gaps.
 */
export async function readDocument(
  bytes: Uint8Array, path: string, source: unknown, upload: CloudUpload, signal?: AbortSignal,
): Promise<OcrDocument> {
  signal?.throwIfAborted()
  if (source === 'local') return readLocalDocument(bytes, path, signal)
  if (source === 'cloud') return preferCloud(bytes, path, upload, signal)
  if (source !== undefined && source !== 'auto') throw new MediaArgumentError('source must be auto, local or cloud.')

  let local: OcrDocument
  try {
    local = await readLocalDocument(bytes, path, signal)
  } catch (error) {
    checkCancellation(signal, error)
    if (!/\.(?:pdf|docx?|pptx?|jpe?g|png|bmp|webp)$/iu.test(path)) throw error
    return cloudOcrDocument(await upload(bytes))
  }

  const indexes = local.processing.unresolved_pages.map(number => number - 1)
  if (indexes.length === 0) return local
  let payload = bytes
  if (indexes.length < local.page_count) {
    try {
      payload = await selectPdfPages(bytes, indexes, signal)
    } catch (error) {
      checkCancellation(signal, error)
      return { ...local, note: `The unread pages could not be separated for cloud OCR. ${errorText(error)}` }
    }
  }
  signal?.throwIfAborted()
  try {
    const cloud = cloudOcrDocument(await upload(payload))
    return mergePages(local, cloud, indexes)
  } catch (error) {
    checkCancellation(signal, error)
    if (!hasUsablePage(local)) throw error
    return { ...local, processing: processingTotals(local.pages, null), note: `Cloud OCR could not complete the unread pages. ${errorText(error)}` }
  }
}
