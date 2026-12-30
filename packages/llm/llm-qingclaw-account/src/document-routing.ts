/** Document extraction order and page-level cloud fallback for parse_document. @module */
import { LlmError } from '@deepseek-ai/dsh-llm'
import { readLocalDocument } from './local-document.ts'
import {
  drawsPdfImage, PdfCatalogAttachmentError, PdfPageAttachmentError, selectPdfPages, wholePdfUploadCount, type LocalReadOptions,
} from './local-pdf.ts'
import { inspectPdfUpload } from './large-pdf.ts'
import { PdfUploadRefusal } from './pdf-range-python.ts'
import { MediaArgumentError } from './media.ts'
import { cloudOcrDocument, processingTotals } from './ocr-output.ts'
import type { PendingBatch } from './pdf-batches.ts'
import type { OcrDocument } from './ocr-output.ts'

/** Optional page offsets identify a sub-selection within a batch. Retransmissions keep its order. */
export type CloudUpload = (
  bytes: Uint8Array, signal?: AbortSignal, indexes?: readonly number[], order?: string, recovery?: PendingBatch['recovery'],
) => Promise<Record<string, unknown>>

/** One range-batch attempt. Offsets always refer to the same exported PDF. */
export interface PdfBatchAttempt {
  readonly count: number
  /** True only when the original short PDF is available and the whole file was requested. */
  readonly whole?: boolean
  readonly local?: OcrDocument
  refused?: readonly number[]
  catalog?: boolean
  restriction?: string
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function markRefusal(batch: PdfBatchAttempt | undefined, indexes: readonly number[] | undefined, error: unknown) {
  if (!batch) return
  const catalog = error instanceof PdfCatalogAttachmentError
  if (!catalog && !(error instanceof PdfPageAttachmentError || error instanceof PdfUploadRefusal)) return
  batch.refused = indexes ?? Array.from({ length: batch.count }, (_, index) => index)
  batch.catalog = catalog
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

async function checkPdfUpload(
  payload: Uint8Array, expected: number | undefined, runtime?: string, signal?: AbortSignal,
): Promise<{ count: number | undefined; bytes: Uint8Array }> {
  if (payload.byteLength > 20 * 1024 * 1024) {
    throw new MediaArgumentError('The extracted pages exceed 20 MiB. Select fewer pages. No file was uploaded.')
  }
  // Both kinds of serialized selections already passed verifyPdfSelection.
  const selected = expected !== undefined
  const count = selected ? expected : await wholePdfUploadCount(payload, signal)
  signal?.throwIfAborted()
  if (runtime && count !== undefined) {
    const inspected = await inspectPdfUpload(payload, runtime, selected, signal ?? new AbortController().signal)
    if (inspected.count !== count) throw new MediaArgumentError('The PDF readers disagree about the page count. No file was uploaded.')
    if (inspected.bytes) return { count, bytes: inspected.bytes }
  } else {
    // Outside the desktop, conservatively reject recognizable file references
    // and selected graphics that cannot be checked for shared resources.
    const raw = Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength).toString('latin1')
    if (/\/(?:AF|EF|EmbeddedFiles?|FileAttachment)(?=[\s/<>[\]()])/u.test(raw)) {
      throw new MediaArgumentError('Cannot upload a PDF containing file attachments.')
    }
    if (selected && raw.includes('/XObject')) {
      // Streams in a PDF.js export have uncompressed dictionaries. A lone
      // image can be matched to a paint operation without guessing its name.
      const singleScan = raw.match(/\/Subtype\s*\/Image\b/gu)?.length === 1 && !/\/Subtype\s*\/Form\b/u.test(raw)
      if (!singleScan || !await drawsPdfImage(payload, signal)) {
        throw new MediaArgumentError('Need the bundled PDF reader to check graphics in selected pages. No file was uploaded.')
      }
    }
  }
  return { count, bytes: payload }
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
  options: LocalReadOptions & { readonly batch?: PdfBatchAttempt } = {},
): Promise<OcrDocument> {
  signal?.throwIfAborted()
  const { batch } = options
  const localRead = () => batch?.local ? Promise.resolve(batch.local) : readLocalDocument(bytes, path, signal, options)
  if (source === 'local') return localRead()
  const attempt = { started: false }
  const cloudRead = async (indexes?: readonly number[]): Promise<OcrDocument> => {
    let payload = bytes
    if (indexes) {
      try {
        payload = await selectPdfPages(bytes, indexes, signal)
      } catch (error) {
        checkCancellation(signal, error)
        markRefusal(batch, indexes, error)
        throw new LlmError('The requested pages could not be separated for cloud OCR. No file was uploaded.', 'INVALID_RESPONSE', { cause: error })
      }
    }
    signal?.throwIfAborted()
    const selectedCount = indexes?.length ?? (batch?.whole ? undefined : batch?.count)
    function checkSize() {
      try {
        options.run?.checkUpload?.(payload.byteLength)
      } catch (error) {
        // Only a known local capability rejection can be repeated in a batch notice.
        if (batch && error instanceof MediaArgumentError) batch.restriction = error.message
        throw error
      }
    }
    checkSize()
    let count: number | undefined
    if (/\.pdf$/iu.test(path)) {
      try {
        const checked = await checkPdfUpload(payload, selectedCount, options.run?.runtime, signal)
        count = checked.count
        if (checked.bytes !== payload) {
          payload = checked.bytes
          checkSize()
        }
      } catch (error) {
        markRefusal(batch, indexes, error)
        throw error
      }
    }
    signal?.throwIfAborted()
    attempt.started = true
    const trace = options.run?.trace
    let result: OcrDocument
    try {
      result = cloudOcrDocument(await upload(payload, signal, indexes), options.quality)
      if (!indexes && count !== undefined && count !== result.page_count) {
        throw new LlmError('Cloud page count differs from the document.', 'INVALID_RESPONSE')
      }
      if (indexes && result.page_count !== indexes.length) {
        throw new LlmError('Cloud OCR returned a different number of pages than were submitted.', 'INVALID_RESPONSE')
      }
      if (trace && trace.cloud === 'none') trace.cloud = 'ok'
    } catch (error) {
      if (batch && error instanceof LlmError && (error.code === 'ACCOUNT_QUOTA' || error.code === 'ACCOUNT_QUOTA_HELD')) {
        batch.restriction = error.message
      }
      if (trace) {
        if (error instanceof LlmError && error.code === 'HTTP_409') trace.cloud = 'order_conflict'
        else trace.cloud = error instanceof LlmError && error.code === 'TIMEOUT' ? 'timeout' : 'error'
      }
      throw error
    }
    if (!indexes) return result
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
    } catch (error) {
      checkCancellation(signal, error)
      let local: OcrDocument
      try {
        local = await localRead()
      } catch (localError) {
        checkCancellation(signal, localError)
        throw error
      }
      if (!hasUsablePage(local) && (attempt.started || !batch)) throw error
      return { ...local, processing: processingTotals(local.pages, attempt.started ? null : 0), note: `Cloud OCR failed. Using available local text. ${errorText(error)}` }
    }
    if (cloud.processing.unresolved_pages.length === 0 || signal?.aborted) return cloud
    try {
      const local = await localRead()
      if (local.page_count !== cloud.page_count) throw new LlmError('Cloud page count differs from the document.', 'INVALID_RESPONSE')
      return mergePages(local, cloud)
    } catch (error) {
      // Preserve the verified receipt for the journal before the reader
      // reports cancellation. Local recovery is optional at this point.
      if (signal?.aborted) return cloud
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

  // An unverified annotation is a review warning, not permission to order a paid pass.
  const missing = local.pages.filter(page => page.finish_reason !== 'stop' && page.quality_reason !== 'annotation_text_unchecked')
    .map(page => page.index)
  if (missing.length === 0) return local
  const subset = options.indexes !== undefined || missing.length < local.page_count
  try {
    const cloud = await cloudRead(subset ? missing : undefined)
    if (cloud.page_count !== missing.length) throw new LlmError('Cloud OCR page count does not match the source.', 'INVALID_RESPONSE')
    return mergePages(local, cloud)
  } catch (error) {
    checkCancellation(signal, error)
    if (!hasUsablePage(local) && (attempt.started || !batch)) throw error
    return { ...local, processing: processingTotals(local.pages, attempt.started ? null : 0), note: `Cloud OCR could not complete the unread pages. ${errorText(error)}` }
  }
}
