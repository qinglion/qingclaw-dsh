/** Document extraction order and page-level cloud fallback for parse_document. @module */
import { LlmError } from '@deepseek-ai/dsh-llm'
import { readLocalDocument } from './local-document.ts'
import { pdfPageCount, selectPdfPages, type LocalReadOptions } from './local-pdf.ts'
import { MediaArgumentError } from './media.ts'
import { cloudOcrDocument, processingTotals } from './ocr-output.ts'
import type { OcrDocument } from './ocr-output.ts'

/** Optional page offsets identify a sub-selection within a batch. Retransmissions keep its order. */
export type CloudUpload = (
  bytes: Uint8Array, signal?: AbortSignal, indexes?: readonly number[], order?: string,
) => Promise<Record<string, unknown>>

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function checkCancellation(signal: AbortSignal | undefined, error: unknown): void {
  signal?.throwIfAborted()
  if (error instanceof LlmError && error.code === 'ABORTED') throw error
  if (error instanceof Error && error.name === 'AbortError') throw error
}

/** Keep the original indexes even if the uploaded PDF contains only a few noncontiguous pages. */
function mergePages(local: OcrDocument, cloud: OcrDocument): OcrDocument {
  const pages = new Map(local.pages.map(page => [page.index, page]))
  for (const page of cloud.pages) {
    const original = pages.get(page.index)
    if (!original) throw new LlmError('Cloud OCR could not be matched to a source page.', 'INVALID_RESPONSE')
    if (page.finish_reason !== 'stop') {
      if (original.finish_reason === 'stop' || original.quality === 'review') continue
      if (!page.text && page.quality !== 'review') continue
    }
    const layer = original.text_layer ?? (original.source === 'unresolved' ? original.text : undefined)
    if (layer && original.finish_reason !== 'stop' && page.finish_reason === 'stop'
      && layer.replace(/\s/gu, '').includes(page.text.replace(/\s/gu, ''))) {
      // Recovering only the known header says nothing about the scan underneath it.
      pages.set(page.index, { ...original, quality: 'review', quality_reason: 'only_text_layer', finish_reason: 'review' })
    } else {
      pages.set(page.index, layer && layer !== page.text ? { ...page, text_layer: layer } : page)
    }
  }
  const merged = [...pages.values()]
  return { ...cloud, pages: merged, page_count: merged.length, processing: processingTotals(merged, cloud.page_count) }
}

function hasUsablePage(local: OcrDocument): boolean {
  return local.processing.unresolved_pages.length === 0 || local.pages.some(page => page.text.trim().length > 0)
}

/**
 * Read locally unless cloud is preferred. A scoped request never falls back to uploading the entire file.
 * @param bytes - file contents already admitted by the session filesystem.
 * @param path - file name used to select the reader.
 * @param source - preferred reader, or local when upload is prohibited.
 * @param upload - one account-site request for the supplied file bytes.
 * @param signal - cancels the local and remote readers.
 * @param options - original zero-based PDF indexes to read and whether to inspect even small images.
 * @returns pages in original order, per-source totals and remaining gaps.
 */
export async function readDocument(
  bytes: Uint8Array, path: string, source: unknown, upload: CloudUpload, signal?: AbortSignal,
  options: LocalReadOptions = {},
): Promise<OcrDocument> {
  signal?.throwIfAborted()
  const localRead = () => readLocalDocument(bytes, path, signal, options)
  if (source === 'local') return localRead()
  const attempt = { started: false }
  const cloudRead = async (indexes?: readonly number[]): Promise<OcrDocument> => {
    let payload = bytes
    if (indexes) {
      try {
        payload = await selectPdfPages(bytes, indexes, signal)
      } catch (error) {
        checkCancellation(signal, error)
        throw new LlmError('The requested pages could not be separated for cloud OCR. No file was uploaded.', 'INVALID_RESPONSE', { cause: error })
      }
    }
    signal?.throwIfAborted()
    if (/\.pdf$/iu.test(path) && payload.byteLength > 20 * 1024 * 1024) {
      throw new MediaArgumentError('The extracted pages exceed 20 MiB. Select fewer pages. No file was uploaded.')
    }
    attempt.started = true
    const trace = options.run?.trace
    let result: OcrDocument
    try {
      result = cloudOcrDocument(await upload(payload, signal, indexes), options.quality)
      if (trace && trace.cloud === 'none') trace.cloud = 'ok'
    } catch (error) {
      if (trace) {
        if (error instanceof LlmError && error.code === 'HTTP_409') trace.cloud = 'order_conflict'
        else trace.cloud = error instanceof LlmError && error.code === 'TIMEOUT' ? 'timeout' : 'error'
      }
      throw error
    }
    if (!indexes) return result
    if (result.page_count !== indexes.length) {
      throw new LlmError('Cloud OCR returned a different number of pages than were submitted.', 'INVALID_RESPONSE')
    }
    const pages = result.pages.map((page, offset) => {
      const index = indexes[offset]
      if (index === undefined) throw new LlmError('Missing source page index.', 'INVALID_RESPONSE')
      return { ...page, index }
    })
    return { ...result, pages, processing: processingTotals(pages, result.page_count) }
  }

  if (source === 'cloud') {
    let cloud: OcrDocument
    try {
      cloud = await cloudRead(options.indexes)
      if (!options.indexes && /\.pdf$/iu.test(path)) {
        // A provider can return a self-consistent but incomplete list of pages.
        const count = await pdfPageCount(bytes, signal).catch((error: unknown) => { checkCancellation(signal, error) })
        if (count !== undefined && count !== cloud.page_count) {
          throw new LlmError('Cloud page count differs from the document.', 'INVALID_RESPONSE')
        }
      }
    } catch (error) {
      checkCancellation(signal, error)
      let local: OcrDocument
      try {
        local = await localRead()
      } catch (localError) {
        checkCancellation(signal, localError)
        throw error
      }
      if (!hasUsablePage(local)) throw error
      return { ...local, processing: processingTotals(local.pages, attempt.started ? null : 0), note: `Cloud OCR failed. Using available local text. ${errorText(error)}` }
    }
    if (cloud.processing.unresolved_pages.length === 0) return cloud
    try {
      const local = await localRead()
      if (local.page_count !== cloud.page_count) throw new LlmError('Cloud page count differs from the document.', 'INVALID_RESPONSE')
      return mergePages(local, cloud)
    } catch (error) {
      checkCancellation(signal, error)
      return { ...cloud, note: `Local recovery could not complete the cloud result. ${errorText(error)}` }
    }
  }
  if (source !== undefined && source !== 'auto') throw new MediaArgumentError('source must be auto, local or cloud.')

  let local: OcrDocument
  try {
    local = await localRead()
  } catch (error) {
    checkCancellation(signal, error)
    if (!/\.(?:pdf|docx?|pptx?|jpe?g|png|bmp|webp|gif|tiff?)$/iu.test(path)) throw error
    return cloudRead(options.indexes)
  }

  const missing = local.processing.unresolved_pages.map(number => number - 1)
  if (missing.length === 0) return local
  const subset = options.indexes !== undefined || missing.length < local.page_count
  try {
    const cloud = await cloudRead(subset ? missing : undefined)
    if (cloud.page_count !== missing.length) throw new LlmError('Cloud OCR page count does not match the source.', 'INVALID_RESPONSE')
    return mergePages(local, cloud)
  } catch (error) {
    checkCancellation(signal, error)
    if (!hasUsablePage(local)) throw error
    return { ...local, processing: processingTotals(local.pages, attempt.started ? null : 0), note: `Cloud OCR could not complete the unread pages. ${errorText(error)}` }
  }
}
