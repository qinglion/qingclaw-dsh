/** Complete, page-indexed OCR output for downstream document processing. @module */
import type { FileSystem, FsTarget } from '@deepseek-ai/dsh-fs'
import { LlmError } from '@deepseek-ai/dsh-llm'
import type { SandboxPolicyService } from '@deepseek-ai/dsh-sandbox-policy'
import type { Session } from '@deepseek-ai/dsh-session'
import { MediaArgumentError } from './media.ts'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** One page in the original document, indexed from zero. */
export interface OcrPage {
  index: number
  text: string
  finish_reason: string
  source: 'text_layer' | 'local_ocr' | 'cloud_ocr' | 'unresolved'
}

/** The cloud count is unknown when the request failed before a valid receipt arrived. */
export interface OcrDocument {
  page_count: number
  pages: OcrPage[]
  processing: {
    text_layer_pages: number
    local_ocr_pages: number
    cloud_ocr_pages: number | null
    unresolved_pages: number[]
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
  return {
    text_layer_pages: pages.filter(page => page.source === 'text_layer').length,
    local_ocr_pages: pages.filter(page => page.source === 'local_ocr').length,
    cloud_ocr_pages: cloudCount,
    unresolved_pages: pages.filter(page => page.finish_reason !== 'stop').map(page => page.index + 1),
  }
}

/**
 * Validate cloud page identity before relating the response to any source pages.
 * @param result - provider response from the account site.
 * @returns indexed pages with their original cloud metadata and processing totals.
 */
export function cloudOcrDocument(result: Record<string, unknown>): OcrDocument {
  const count = result.page_count
  if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 1 || !Array.isArray(result.pages) || result.pages.length !== count) {
    throw new LlmError('OCR page count does not match the returned pages.', 'INVALID_RESPONSE')
  }
  const pages = result.pages.map((page: unknown, index): OcrPage => {
    if (!isRecord(page) || page.index !== index || typeof page.text !== 'string') {
      throw new LlmError(`OCR page ${index + 1} has an invalid index or text.`, 'INVALID_RESPONSE')
    }
    return { ...page, index, text: page.text, finish_reason: typeof page.finish_reason === 'string' ? page.finish_reason : 'unknown', source: 'cloud_ocr' }
  })
  return { ...result, page_count: count, pages, processing: processingTotals(pages, count) }
}

/**
 * Keep processing totals and diagnostics ahead of the bounded plain-text preview.
 * @param result - indexed document with each page's extraction method.
 * @returns model-readable summary and available page text.
 */
export function formatOcrPreview(result: OcrDocument): string {
  const header = [JSON.stringify(result.processing), result.note].filter(Boolean).join('\n')
  const chunks = [header]
  let remaining = 200_000 - header.length
  for (const page of result.pages) {
    if (remaining <= 0) break
    if (!page.text) continue
    const chunk = (`\n\nPage ${page.index + 1}\n` + page.text).slice(0, remaining)
    chunks.push(chunk)
    remaining -= chunk.length
  }
  return chunks.join('').slice(0, 200_000)
}

/**
 * Check the destination before a paid request, then create it atomically on a complete response.
 * @param files - filesystem serving this tool invocation.
 * @param input - resolved document being recognized.
 * @param outputPath - new JSON file requested by the caller.
 * @param options - input and output share the session working directory and cancellation signal.
 * @param policies - standing write policies when the filesystem confines writes.
 * @param session - session whose policy applies to this output.
 * @returns a writer producing a compact JSON receipt after the file has been created.
 */
export async function prepareOcrOutput(
  files: FileSystem,
  input: FsTarget,
  outputPath: string,
  options: { cwd?: string; signal?: AbortSignal },
  policies: SandboxPolicyService | undefined,
  session: Session | undefined,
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

  return async (result) => {
    if (result.processing.unresolved_pages.length > 0) {
      throw new LlmError(`The complete output file was not written. ${JSON.stringify(result.processing)} ${result.note ?? 'Some pages have incomplete OCR results.'}`, 'INVALID_RESPONSE')
    }
    await files.writeText(output, JSON.stringify(result), { kind: 'createIfAbsent' }, options.signal, policy)
    return JSON.stringify({ output_path: output.displayPath, page_count: result.page_count, processing: result.processing })
  }
}
