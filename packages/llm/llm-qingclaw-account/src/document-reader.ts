/** Session-owned recognition of authorized file bytes. @module */
import { createHash } from 'node:crypto'
import { extname } from 'node:path'
import { readDocument } from './document-routing.ts'
import { pdfPageCount } from './local-pdf.ts'
import { MediaArgumentError } from './media.ts'
import { processingTotals, type OcrDocument, type OcrPage } from './ocr-output.ts'

/** Tool arguments. Page numbers are one-based, offsets are zero-based UTF-16 positions. */
export interface DocumentArgs {
  path: string
  source?: 'auto' | 'local' | 'cloud'
  purpose?: 'text_recognition' | 'rich_layout_recognition'
  output_path?: string
  pages?: number[]
  inspect_images?: boolean
  start_page?: number
  start_offset?: number
}

interface CachedFile {
  total: number
  receipt?: Omit<OcrDocument, 'pages' | 'page_count' | 'processing'>
  pages: Map<number, OcrPage>
  size: number
}

interface ReadJob {
  key: string
  indexes: number[] | undefined
  controller: AbortController
  readers: number
  result: Promise<OcrDocument>
}

interface SessionReads {
  files: Map<string, CachedFile>
  jobs: Map<string, ReadJob>
}

const CACHE_BYTES = 8 * 1024 * 1024

function selection(args: DocumentArgs): number[] | undefined {
  if (args.start_page !== undefined && (!Number.isSafeInteger(args.start_page) || args.start_page < 1 || args.output_path !== undefined)) {
    throw new MediaArgumentError('start_page must be a positive page number for previews without output_path.')
  }
  if (args.start_offset !== undefined
    && (!Number.isSafeInteger(args.start_offset) || args.start_offset < 0 || args.output_path !== undefined)) {
    throw new MediaArgumentError('start_offset must be a nonnegative integer for previews without output_path.')
  }
  if (args.inspect_images !== undefined && typeof args.inspect_images !== 'boolean') {
    throw new MediaArgumentError('inspect_images must be a boolean.')
  }
  if (args.source !== undefined && !['auto', 'local', 'cloud'].includes(args.source)) {
    throw new MediaArgumentError('source must be auto, local or cloud.')
  }
  if (args.purpose !== undefined && !['text_recognition', 'rich_layout_recognition'].includes(args.purpose)) {
    throw new MediaArgumentError('purpose must be text_recognition or rich_layout_recognition.')
  }
  const pages = args.pages
  if (pages === undefined) return
  if (extname(args.path).toLowerCase() !== '.pdf' || !Array.isArray(pages) || !pages.length
    || new Set(pages).size !== pages.length || pages.some(page => !Number.isSafeInteger(page) || page < 1)) {
    throw new MediaArgumentError('pages must be a nonempty list of distinct, one-based PDF page numbers.')
  }
  const start = args.start_page
  if (start !== undefined && !pages.includes(start)) throw new MediaArgumentError('start_page must be a selected page.')
  return pages.filter(page => start === undefined || page >= start).map(page => page - 1).sort((a, b) => a - b)
}

async function checkedCount(bytes: Uint8Array, indexes: readonly number[], signal: AbortSignal): Promise<number> {
  let count: number
  try {
    count = await pdfPageCount(bytes, signal)
  } catch {
    signal.throwIfAborted()
    throw new MediaArgumentError('Cannot open the PDF to check the requested pages. No file was uploaded.')
  }
  if (indexes.some(index => index >= count)) throw new MediaArgumentError(`The PDF has only ${count} pages.`)
  return count
}

function remember(
  files: Map<string, CachedFile>, key: string, total: number, result: OcrDocument, pdf: boolean,
): void {
  const { pages, page_count, processing, ...receipt } = result
  const file: CachedFile = files.get(key) ?? { total, pages: new Map<number, OcrPage>(), size: 0 }
  for (const page of pages) {
    if (page.finish_reason !== 'stop' || page.quality === 'review' || file.pages.has(page.index)) continue
    const size = JSON.stringify(page).length * 2
    if (file.size + size > CACHE_BYTES) continue
    file.pages.set(page.index, page)
    file.size += size
  }
  // Only PDF inputs support independent retries of the uncached pages.
  if (!file.pages.size || (!pdf && file.pages.size !== total)) return
  if (page_count === total && !processing.unresolved_pages.length && file.pages.size === total && !file.receipt) {
    const size = JSON.stringify(receipt).length * 2
    if (file.size + size <= CACHE_BYTES) {
      file.receipt = receipt
      file.size += size
    }
  }
  files.delete(key)
  files.set(key, file)
  let size = [...files.values()].reduce((sum, entry) => sum + entry.size, 0)
  for (const [candidate, entry] of files) {
    if (size <= CACHE_BYTES && files.size <= 32) break
    files.delete(candidate)
    size -= entry.size
  }
}

async function join(job: ReadJob, signal?: AbortSignal): Promise<OcrDocument> {
  job.readers++
  let onAbort: (() => void) | undefined
  try {
    if (!signal) return await job.result
    const cancelled = new Promise<never>((_, reject) => {
      onAbort = () => { reject(signal.reason instanceof Error ? signal.reason : new DOMException('Cancelled', 'AbortError')) }
      signal.addEventListener('abort', onAbort, { once: true })
      if (signal.aborted) onAbort()
    })
    return await Promise.race([job.result, cancelled])
  } finally {
    if (signal && onAbort) signal.removeEventListener('abort', onAbort)
    if (--job.readers === 0 && signal?.aborted) job.controller.abort(signal.reason)
  }
}

/** Bounded in-memory page reuse per live session, discarded on account change or plugin disposal. */
export class DocumentReader {
  private sessions = new WeakMap<object, SessionReads>()
  private readonly active = new Set<ReadJob>()

  /** Invalidate recognized content and cancel work authenticated by the old account. */
  clear(): void {
    this.sessions = new WeakMap()
    for (const job of this.active) job.controller.abort()
  }

  /**
   * Clear cached pages and cancel active reads during teardown.
   * @returns a promise that resolves once all local and remote reads have settled.
   */
  async dispose(): Promise<void> {
    this.clear()
    await Promise.allSettled([...this.active].map(job => job.result))
  }

  /**
   * Read only after resolving the session file and checking its contents again.
   * @param owner - active session or agent. Unscoped requests have no shared state.
   * @param bytes - original file, read with current permissions.
   * @param args - tool request, including any selected source pages.
   * @param upload - sends only the requested subset and observes shared cancellation.
   * @param signal - cancels this reader independently of concurrent readers.
   * @returns the selected pages in source order with per-call cloud and cache counts.
   */
  async read(
    owner: object | undefined, bytes: Uint8Array, args: DocumentArgs,
    upload: Parameters<typeof readDocument>[3], signal?: AbortSignal,
  ): Promise<OcrDocument> {
    signal?.throwIfAborted()
    const indexes = selection(args)
    const scope: SessionReads = (owner && this.sessions.get(owner)) ?? { files: new Map(), jobs: new Map() }
    if (owner) this.sessions.set(owner, scope)
    const key = JSON.stringify([createHash('sha256').update(bytes).digest('hex'), extname(args.path).toLowerCase(),
      args.source ?? 'auto', args.purpose ?? 'text_recognition', args.inspect_images ?? false])
    const request = key + JSON.stringify([indexes, args.start_page])
    const existing = scope.jobs.get(request)
    if (existing && !existing.controller.signal.aborted) return join(existing, signal)
    // Wait only for already running, overlapping reads. Disjoint page ranges run independently.
    const wanted = indexes && new Set(indexes)
    const overlaps = [...scope.jobs.values()].filter(job => job.key === key && !job.controller.signal.aborted
      && (!wanted || !job.indexes || job.indexes.some(index => wanted.has(index))))
    const controller = new AbortController()
    const job: ReadJob = {
      key, indexes, controller, readers: 0,
      result: this.recognize(scope.files, key, bytes, args, indexes, upload, controller.signal, overlaps).finally(() => {
        this.active.delete(job)
        if (scope.jobs.get(request) === job) scope.jobs.delete(request)
      }),
    }
    scope.jobs.set(request, job)
    this.active.add(job)
    return join(job, signal)
  }

  private async recognize(
    files: Map<string, CachedFile>, key: string, bytes: Uint8Array, args: DocumentArgs,
    indexes: number[] | undefined, upload: Parameters<typeof readDocument>[3], signal: AbortSignal, overlaps: ReadJob[],
  ): Promise<OcrDocument> {
    if (overlaps.length) {
      await Promise.all(overlaps.map(job => join(job, signal)))
      signal.throwIfAborted()
    }
    const cached = files.get(key)
    const pdf = extname(args.path).toLowerCase() === '.pdf'
    const start = (args.start_page ?? 1) - 1
    const check = indexes ?? (pdf && start > 0 ? [start] : undefined)
    const count = check ? await checkedCount(bytes, check, signal) : cached?.total
    const range = indexes ?? (pdf && start > 0 && count !== undefined
      ? Array.from({ length: count - start }, (_, i) => i + start) : undefined)
    const requested = range ?? (cached && Array.from({ length: cached.total }, (_, i) => i))
    const hits = requested?.flatMap(index => cached?.pages.get(index) ?? []) ?? []
    const missing = requested?.filter(index => !cached?.pages.has(index))
    const selected = hits.length ? missing : range
    let fresh: OcrDocument | undefined
    if (missing?.length !== 0) {
      fresh = await readDocument(bytes, args.path, args.source, upload, signal, {
        ...(selected ? { indexes: selected } : {}), inspectImages: args.inspect_images === true,
      })
    }
    signal.throwIfAborted()
    const pages = [...hits, ...(fresh?.pages ?? [])].sort((a, b) => a.index - b.index)
    const total = count ?? pages.length
    if (fresh && !fresh.note && fresh.processing.cloud_ocr_pages !== null) {
      remember(files, key, total, fresh, pdf)
    }
    const processing = processingTotals(pages, fresh ? fresh.processing.cloud_ocr_pages : 0)
    if (hits.length) processing.cached_pages = hits.map(page => page.index + 1)
    if (indexes) processing.selected_pages = indexes.map(index => index + 1)
    // Preserve the original provider receipt only when reusing the whole document.
    const receipt = fresh ?? (!range ? cached?.receipt : undefined)
    return { ...receipt, pages, page_count: pages.length, ...(range ? { source_page_count: total } : {}), processing }
  }
}
