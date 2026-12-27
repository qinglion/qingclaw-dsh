/** Page-indexed OCR output for downstream document processing and review. @module */
import { createHash } from 'node:crypto'
import type { FileSystem, FsTarget } from '@deepseek-ai/dsh-fs'
import { LlmError } from '@deepseek-ai/dsh-llm'
import type { SandboxPolicyService } from '@deepseek-ai/dsh-sandbox-policy'
import type { Session } from '@deepseek-ai/dsh-session'
import type { DocumentArgs } from './document-reader.ts'
import { MediaArgumentError } from './media.ts'
import { ocrIssue } from './ocr-quality.ts'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** One page in the original document, indexed from zero. */
export interface OcrPage {
  index: number
  text: string
  finish_reason: string
  quality?: 'blank' | 'review' | 'unchecked'
  quality_reason?: string
  confidence?: number
  text_layer?: string
  source: 'text_layer' | 'local_ocr' | 'cloud_ocr' | 'unresolved'
}

/** The cloud count is unknown when the request failed before a valid receipt arrived. */
export interface OcrDocument {
  page_count: number
  source_page_count?: number
  pages: OcrPage[]
  processing: {
    text_layer_pages: number
    local_ocr_pages: number
    cloud_ocr_pages: number | null
    /** Host notice when unavailable discovery limited an automatic PDF read to local text. */
    cloud_ocr_notice?: string
    unresolved_pages: number[]
    confirmed_cloud_ocr_pages?: number
    /** All local split failures, followed by the affected one-based pages for each cause. */
    oversized_or_unsplittable_pages?: number[]
    oversized_pages?: number[]
    pdf_read_limit_pages?: number[]
    pdf_export_failed_pages?: number[]
    pdf_invalid_export_pages?: number[]
    /** A structural upload check withheld these pages. They may still have usable local text. */
    pdf_upload_blocked_pages?: number[]
    /** Original pages read locally because a previous upload has no durable outcome. */
    pdf_order_check_pages?: number[]
    review_pages?: number[]
    unchecked_image_pages?: number[]
    blank_pages?: number[]
    cached_pages?: number[]
    selected_pages?: number[]
  }
  note?: string
  usage?: unknown
}

/**
 * Count local page sources and retain the number processed by the cloud, including incomplete pages.
 * @param pages - indexed results in original document order.
 * @param cloudCount - page count reported by the cloud, zero before upload, or null on a failed request.
 * @returns totals plus one-based page numbers requiring further work.
 */
export function processingTotals(pages: OcrPage[], cloudCount: number | null): OcrDocument['processing'] {
  const byQuality = (quality: OcrPage['quality']) => pages.filter(page => page.quality === quality).map(page => page.index + 1)
  const review = byQuality('review')
  const unchecked = byQuality('unchecked')
  const blank = byQuality('blank')
  return {
    text_layer_pages: pages.filter(page => page.source === 'text_layer').length,
    local_ocr_pages: pages.filter(page => page.source === 'local_ocr').length,
    cloud_ocr_pages: cloudCount,
    unresolved_pages: pages.filter(page => page.finish_reason !== 'stop').map(page => page.index + 1),
    ...(review.length ? { review_pages: review } : {}),
    ...(unchecked.length ? { unchecked_image_pages: unchecked } : {}),
    ...(blank.length ? { blank_pages: blank } : {}),
  }
}

/**
 * Validate cloud page identity before relating the response to any source pages.
 * @param result - provider response from the account site.
 * @param quality - whether a suspicious number should interrupt successful page completion.
 * @returns indexed pages with their original cloud metadata and processing totals.
 */
export function cloudOcrDocument(result: Record<string, unknown>, quality: 'fast' | 'accurate' = 'fast'): OcrDocument {
  const count = result.page_count
  if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 1 || !Array.isArray(result.pages) || result.pages.length !== count) {
    throw new LlmError('OCR page count does not match the returned pages.', 'INVALID_RESPONSE')
  }
  const pages = result.pages.map((page: unknown, index): OcrPage => {
    if (!isRecord(page) || page.index !== index || typeof page.text !== 'string') {
      throw new LlmError(`OCR page ${index + 1} has an invalid index or text.`, 'INVALID_RESPONSE')
    }
    const reason = typeof page.finish_reason === 'string' ? page.finish_reason : 'unknown'
    const issue = ocrIssue(page.text)
    const parsed: OcrPage = { ...page, index, text: page.text, finish_reason: reason, source: 'cloud_ocr' }
    if (issue) {
      parsed.quality = 'review'
      parsed.quality_reason = issue
      if (reason === 'stop' && (issue !== 'suspicious_number' || quality === 'accurate')) parsed.finish_reason = 'review'
    }
    return parsed
  })
  return { ...result, page_count: count, pages, processing: processingTotals(pages, count) }
}

// Leave headroom below the DSH tool pruner (8192 code points), including the PTC envelope.
const PREVIEW_LIMIT = 7_500
const NOISY_OCR = new Set(['column_placeholders', 'repeated_text', 'replacement_characters'])

// Diagnostics repeat on every preview. Leave room for page text and a cursor even after a long gateway error.
function diagnostic(text: string, limit: number): string {
  if (text.length <= limit) return text
  let end = limit - 1
  if (/[\uD800-\uDBFF]/u.test(text.charAt(end - 1))) end--
  return text.slice(0, end) + '…'
}

function previewText(page: OcrPage): string {
  if (page.quality_reason === 'annotation_text_unchecked') {
    return [page.text, '[Check the original page for unread annotation or form text.]'].filter(Boolean).join('\n')
  }
  if (page.quality === 'review' && page.quality_reason && NOISY_OCR.has(page.quality_reason)) {
    // Do not spend the preview budget on a failed table or a runaway transcription.
    return [page.text_layer, '[OCR omitted for review: ' + page.quality_reason + ']'].filter(Boolean).join('\n')
  }
  return page.text_layer && !page.text.includes(page.text_layer)
    ? page.text_layer + '\n' + page.text : page.text
}

/** A caller's stale cursor failed before any batch could start. */
export class OcrPreviewOffsetError extends MediaArgumentError {}

// Bind the cursor to what the reader has seen. A change to the unread suffix is harmless.
function pageVersion(text: string, page: number, end: number): string {
  return createHash('sha256').update('preview/v1:' + String(page) + ':' + String(end) + ':')
    .update(text.slice(0, end), 'utf16le').digest('hex').slice(0, 16)
}

const RESTART_PAGE = 'Keep start_page, omit start_offset and start_page_version, and replace the previous fragment of this page.'

function checkPreviewOffset(text: string, page: number, start: number, version?: string) {
  if (start > text.length || (start > 0 && /[\uDC00-\uDFFF]/u.test(text.charAt(start)))) {
    throw new OcrPreviewOffsetError('start_offset is outside the page or splits a character. ' + RESTART_PAGE)
  }
  if (version !== undefined && version !== pageVersion(text, page, start)) {
    throw new OcrPreviewOffsetError('The text before start_offset has changed. ' + RESTART_PAGE)
  }
}

/**
 * Check a known cursor before recognizing later pages. The first cache hit may be a later page.
 * @param hit - first available page in the requested order.
 * @param first - zero-based original index of the first requested page.
 * @param args - preview cursor and OCR source selected for this request.
 */
export function checkCachedPreviewOffset(hit: OcrPage | undefined, first: number | undefined, args: DocumentArgs): void {
  if (!args.start_offset) return
  if (hit && hit.index === first) {
    checkPreviewOffset(previewText(hit), hit.index + 1, args.start_offset, args.start_page_version)
  } else if (args.start_page_version && args.source !== 'local') {
    throw new OcrPreviewOffsetError('Cannot verify start_offset before a possible paid OCR request. Do not retry automatically. Check the previous order before requesting another cloud read. Try source=local if available.')
  }
}

// A large selection can have more page numbers than the entire preview budget.
// Keep exact counts and bounded ranges in tool replies. Saved JSON retains every page.
function coverage(processing: OcrDocument['processing']): Record<string, unknown> {
  if (JSON.stringify(processing).length < 4_096) return { ...processing }
  const result: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(processing)) {
    if (!Array.isArray(value) || value.length === 0) {
      result[key] = value
      continue
    }
    const ranges: string[] = []
    let start = 0
    while (start < value.length && ranges.length < 24) {
      const first = value[start]
      if (first === undefined) break
      let end = first
      while (value[++start] === end + 1) end++
      ranges.push(first === end ? String(first) : String(first) + '-' + String(end))
    }
    result[key + '_count'] = value.length
    result[key + '_ranges'] = ranges.join(',')
    if (start < value.length) result[key + '_ranges_truncated'] = true
  }
  return result
}

/**
 * Return explicit coverage before any potentially truncated text.
 * @param result - indexed document with each page's extraction method.
 * @param offset - UTF-16 offset into the first selected page, as returned by a previous preview.
 * @param startPage - original one-based page to resume, including in multi-page cloud results.
 * @param version - marker for the previously displayed prefix of the starting page.
 * @returns page text with a one-based continuation page and exact offset on overflow.
 */
export function formatOcrPreview(result: OcrDocument, offset = 0, startPage?: number, version?: string): string {
  const first = startPage === undefined ? 0 : result.pages.findIndex(page => page.index + 1 === startPage)
  if (first < 0) throw new MediaArgumentError('start_page is outside the recognized pages.')
  const info = {
    source_page_count: result.source_page_count ?? result.page_count,
    processed_pages: result.page_count,
    ...coverage(result.processing),
    ...(offset && !version ? { offset_notice: 'Unverified start_offset. Reread this page from the beginning if the text changed.' } : {}),
  }
  const note = typeof result.note === 'string' ? diagnostic(result.note, 1_024) : undefined
  const header = [JSON.stringify(info), note].filter(Boolean).join('\n')
  const chunks: string[] = []
  let shown = 0
  // Reserve space for a cursor in the first line, which survives downstream tool-result clipping.
  let remaining = PREVIEW_LIMIT - header.length - 128
  for (const [slot, page] of result.pages.slice(first).entries()) {
    const start = slot === 0 ? offset : 0
    const text = previewText(page)
    checkPreviewOffset(text, page.index + 1, start, slot === 0 ? version : undefined)
    if (!text) continue
    let warning = ''
    if (page.quality === 'review' && typeof page.quality_reason === 'string' && !NOISY_OCR.has(page.quality_reason)) {
      const confidence = typeof page.confidence === 'number' ? ', confidence ' + page.confidence.toFixed(2) : ''
      warning = ' [review: ' + diagnostic(page.quality_reason, 128) + confidence + ']'
    }
    const label = '\n\nPage ' + String(page.index + 1) + warning + '\n'
    let end = Math.min(text.length, start + Math.max(0, remaining - label.length))
    if (end < text.length && end > start && /[\uD800-\uDBFF]/u.test(text.charAt(end - 1))) end--
    if (end > start) {
      shown++
      chunks.push(label, text.slice(start, end))
      remaining -= label.length + end - start
    }
    if (end < text.length) {
      const cursor = { displayed_pages: shown, truncated: true, next_page: page.index + 1, next_offset: end }
      const marker = end ? { next_page_version: pageVersion(text, page.index + 1, end) } : {}
      return [JSON.stringify({ ...cursor, ...marker, ...info }), note].filter(Boolean).join('\n') + chunks.join('')
    }
  }
  return [JSON.stringify({ displayed_pages: shown, ...info }), note].filter(Boolean).join('\n') + chunks.join('')
}

/**
 * Check the destination before a paid request. Create a new file only after recognition returns.
 * @param files - filesystem serving this tool invocation.
 * @param input - resolved document being recognized.
 * @param outputPath - new JSON file requested by the caller.
 * @param options - input and output share the session working directory and cancellation signal.
 * @param policies - standing write policies when the filesystem confines writes.
 * @param session - session whose policy applies to this output.
 * @param allowPartial - save unresolved PDF pages with their warnings and mark both file and receipt.
 *   Otherwise any unresolved page prevents the write.
 * @param checkLogin - recheck the original login after waiting for the final PDF metadata.
 * @returns a writer producing a compact JSON receipt after the file has been created.
 */
export async function prepareOcrOutput(
  files: FileSystem,
  input: FsTarget,
  outputPath: string,
  options: { cwd?: string; signal?: AbortSignal },
  policies: SandboxPolicyService | undefined,
  session: Session | undefined,
  allowPartial: boolean,
  checkLogin?: () => Promise<void>,
): Promise<(result: OcrDocument) => Promise<string>> {
  if (typeof outputPath !== 'string' || outputPath.trim().length === 0) {
    throw new MediaArgumentError('output_path must name a new JSON file.')
  }
  const output = await files.resolve(outputPath, options)
  if (output.targetKey === input.targetKey || await files.stat(output, options.signal) !== undefined) {
    throw new MediaArgumentError('output_path already exists. Choose a new file for the OCR result.')
  }
  if (files.sandboxMode !== undefined && policies === undefined) {
    throw new MediaArgumentError('The session write policy is unavailable for the OCR output file.')
  }
  const policy = files.sandboxMode === undefined ? undefined : policies?.resolve(session === undefined ? {} : { session })
  if (policy?.mode === 'read-only') throw new MediaArgumentError('The session is read-only and cannot save OCR output.')
  const source = allowPartial ? await files.stat(input, options.signal) : undefined
  if (allowPartial && source?.type !== 'file') throw new MediaArgumentError('Cannot verify the source PDF. Reopen it before continuing.')

  return async (result) => {
    const partial = result.processing.unresolved_pages.length > 0
    if (partial && !allowPartial) {
      throw new LlmError(`The complete output file was not written. ${JSON.stringify(coverage(result.processing))} ${result.note ?? 'Some pages have incomplete OCR results.'}`, 'INVALID_RESPONSE')
    }
    if (source) {
      const current = await files.stat(input, options.signal)
      if (current?.type !== 'file' || current.version !== source.version || current.size !== source.size) {
        throw new MediaArgumentError('The PDF changed while reading. Reopen it before continuing.')
      }
      if (checkLogin && !options.signal?.aborted) await checkLogin()
    }
    options.signal?.throwIfAborted()
    const status = allowPartial ? { partial } : {}
    const document = allowPartial ? { ...result, ...status } : result
    await files.writeText(output, JSON.stringify(document), { kind: 'createIfAbsent' }, options.signal, policy)
    return JSON.stringify({
      output_path: output.displayPath, ...status, page_count: result.page_count,
      source_page_count: result.source_page_count, processing: coverage(result.processing),
    })
  }
}
