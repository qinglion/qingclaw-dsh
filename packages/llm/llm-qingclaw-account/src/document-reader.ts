/** Session-owned recognition of authorized file bytes. @module */
import { createHash } from 'node:crypto'
import { extname } from 'node:path'
import { BATCH_PAGES } from './large-pdf.ts'
import { readPdfBatches, submitPdfOrder, type PdfInput, type PendingBatch } from './pdf-batches.ts'
import { readDocument } from './document-routing.ts'
import { refreshAmountHint } from './ocr-quality.ts'
import { PdfProgress } from './ocr-resume.ts'
import type { OcrRun } from './ocr-run.ts'
import { pdfPageCount } from './local-pdf.ts'
import { MediaArgumentError } from './media.ts'
import { waitForRequest } from './network-recovery.ts'
import { processingTotals, type OcrDocument, type OcrPage } from './ocr-output.ts'

/** Tool arguments. Page numbers are one-based, offsets are zero-based UTF-16 positions. */
export interface DocumentArgs {
  path: string
  quality?: 'fast' | 'accurate'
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
  request: string
  resumeDir: string | undefined
  indexes: number[] | undefined
  controller: AbortController
  readers: number
  result: Promise<OcrDocument>
}

interface SessionReads {
  files: Map<string, CachedFile>
  jobs: Map<string, ReadJob>
  pending: Map<string, Map<string, PendingBatch>>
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
  if (args.quality !== undefined && !['fast', 'accurate'].includes(args.quality)) {
    throw new MediaArgumentError('quality must be fast or accurate.')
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
    if (page.finish_reason !== 'stop' || file.pages.has(page.index)) continue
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
  private largeJob: Promise<void> = Promise.resolve()

  /** Invalidate recognized content and cancel active reads, including PDF page counting. */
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
   * @param run - host-owned policy, local storage and per-operation measurements.
   * @param signal - cancels this reader independently of concurrent readers.
   * @param capability - gateway model and revision for isolating completed pages and active reads.
   * @returns the selected pages in source order with per-call cloud and cache counts.
   */
  async read(
    owner: object | undefined, bytes: Uint8Array | PdfInput, args: DocumentArgs,
    upload: Parameters<typeof readDocument>[3], signal?: AbortSignal, run: OcrRun = {}, capability?: string,
  ): Promise<OcrDocument> {
    signal?.throwIfAborted()
    const indexes = selection(args)
    const scope: SessionReads = (owner && this.sessions.get(owner)) ?? { files: new Map(), jobs: new Map(), pending: new Map() }
    if (owner) this.sessions.set(owner, scope)
    const identity = bytes instanceof Uint8Array ? createHash('sha256').update(bytes).digest('hex') : bytes.key
    const format = extname(args.path).toLowerCase()
    const key = JSON.stringify([identity, format, run.resume && createHash('sha256').update(run.resume.secret).digest('hex'),
      args.source ?? 'auto', args.purpose ?? 'text_recognition', args.inspect_images ?? false, args.quality ?? 'fast',
      ...(capability ? [capability] : [])])
    const resumeDir = run.resume?.dir
    const request = key + JSON.stringify([indexes, args.start_page, resumeDir])
    // The durable session and account can survive a live owner replacement.
    // Join an identical request even if its first receipt is still uncertain.
    const existing = run.resume
      ? [...this.active].find(job => job.request === request && !job.controller.signal.aborted)
      : scope.jobs.get(request)
    if (existing && !existing.controller.signal.aborted) return join(existing, signal)
    // Distinct live session objects may share a single checkpoint. Even a cancelled
    // writer must close its handle before another reader restores the order journal.
    const wanted = indexes && new Set(indexes)
    const previous = run.resume ? this.active : scope.jobs.values()
    const overlaps = [...previous].filter((job) => {
      if (job.key !== key || job.resumeDir !== resumeDir) return false
      if (run.resume) return true
      return !job.controller.signal.aborted && (!wanted || !job.indexes || job.indexes.some(index => wanted.has(index)))
    })
    const controller = new AbortController()
    const job: ReadJob = {
      key, request, resumeDir, indexes, controller, readers: 0,
      result: this.recognize(scope, key, bytes, args, indexes, upload, controller.signal, overlaps, run).finally(() => {
        this.active.delete(job)
        if (scope.jobs.get(request) === job) scope.jobs.delete(request)
      }),
    }
    scope.jobs.set(request, job)
    this.active.add(job)
    return join(job, signal)
  }

  private large(
    scope: SessionReads, key: string, input: PdfInput, args: DocumentArgs, indexes: number[] | undefined,
    upload: Parameters<typeof readDocument>[3], signal: AbortSignal, run: OcrRun,
  ): Promise<OcrDocument> {
    const read = this.largeJob.then(() => PdfProgress.use(run.resume, key, signal, async (disk) => {
      const pending = disk?.pending ?? scope.pending.get(key) ?? new Map<string, PendingBatch>()
      scope.pending.set(key, pending)
      // Retain uncertain orders separately from the page cache. Do not silently evict an active order.
      try {
        return await readPdfBatches({
          input, args, indexes, cached: disk?.pages ?? scope.files.get(key)?.pages, pending, upload, signal, run,
          checkpoint: (total, pages, settled) => {
            signal.throwIfAborted()
            if (disk) disk.save(total, pending, pages, settled)
            else remember(scope.files, key, total, { pages, page_count: pages.length, processing: processingTotals(pages, 0) }, true)
          },
        })
      } finally {
        if (disk || !pending.size) scope.pending.delete(key)
      }
    }))
    this.largeJob = read.then(() => undefined, () => undefined)
    return read
  }

  private async recognize(
    scope: SessionReads, key: string, bytes: Uint8Array | PdfInput, args: DocumentArgs,
    indexes: number[] | undefined, upload: Parameters<typeof readDocument>[3], signal: AbortSignal, overlaps: ReadJob[], run: OcrRun,
  ): Promise<OcrDocument> {
    if (overlaps.length) {
      // Only an identical request shares the upload. Waiting for the checkpoint
      // must not keep another caller's cancelled upload alive.
      const settled = overlaps.map(async (job) => {
        try {
          await job.result
        } catch (error) {
          const prior = job.controller.signal
          if (!run.resume || !prior.aborted || error !== prior.reason) throw error
        }
      })
      await waitForRequest(Promise.all(settled), signal)
      signal.throwIfAborted()
    }
    if (!(bytes instanceof Uint8Array)) return this.large(scope, key, bytes, args, indexes, upload, signal, run)
    const pdf = extname(args.path).toLowerCase() === '.pdf'
    if (pdf) {
      // An explicit multi-page upload may need more than one receipt after a
      // structural refusal. Keep it on the journaled batch path even for a
      // short in-memory PDF. Never expand an unscoped damaged-file recovery.
      const selected = run.runtime && args.source !== 'local' && ((indexes?.length ?? 0) > 1 || (args.start_page ?? 1) > 1)
      const needsOrders = selected || scope.pending.has(key)
      const count = needsOrders || run.resume
        ? await pdfPageCount(bytes, signal).catch(() => { signal.throwIfAborted(); return 0 }) : 0
      signal.throwIfAborted()
      if (count > BATCH_PAGES || needsOrders) {
        const input: PdfInput = {
          key, size: bytes.byteLength, data: bytes, pageCount: count,
          verify(current) {
            current.throwIfAborted()
            return Promise.resolve()
          },
        }
        return this.large(scope, key, input, args, indexes, upload, signal, run)
      }
    }
    return PdfProgress.use(pdf ? run.resume : undefined, key, signal, disk =>
      this.small(scope.files, key, bytes, args, indexes, upload, signal, run, disk, pdf))
  }

  private async small(
    files: Map<string, CachedFile>, key: string, bytes: Uint8Array, args: DocumentArgs,
    indexes: number[] | undefined, upload: Parameters<typeof readDocument>[3], signal: AbortSignal,
    run: OcrRun, disk: PdfProgress | undefined, pdf: boolean,
  ): Promise<OcrDocument> {
    const cached = files.get(key)
    const restored = disk ? (disk.total ? disk : undefined) : cached
    const start = (args.start_page ?? 1) - 1
    const check = indexes ?? (pdf && start > 0 ? [start] : undefined)
    const count = check ? await checkedCount(bytes, check, signal) : restored?.total
    const range = indexes ?? (pdf && start > 0 && count !== undefined
      ? Array.from({ length: count - start }, (_, i) => i + start) : undefined)
    const requested = range ?? (restored && Array.from({ length: restored.total }, (_, i) => i))
    const hits = requested?.flatMap(index => restored?.pages.get(index) ?? [])
      .map(page => refreshAmountHint(page, run.policy?.amountPatterns)) ?? []
    const missing = requested?.filter(index => !restored?.pages.has(index))
    const selected = hits.length ? missing : range
    let fresh: OcrDocument | undefined
    let order: string | undefined
    const send: typeof upload = !disk ? upload : async (payload, current, subset) => {
      const group = subset ?? []
      order = JSON.stringify(group)
      const prior = disk.pending.get(order)
      if (!prior && disk.pending.size) throw new MediaArgumentError('Check the previous OCR order before changing page ranges.')
      return submitPdfOrder(disk.pending, group, () => { disk.save(count ?? 0, disk.pending) },
        id => upload(payload, current, subset, id))
    }
    if (missing?.length !== 0) {
      fresh = await readDocument(bytes, args.path, args.source, send, signal, {
        ...(selected ? { indexes: selected } : {}), inspectImages: args.inspect_images === true, quality: args.quality ?? 'fast', run,
      })
    }
    signal.throwIfAborted()
    const pages = [...hits, ...(fresh?.pages ?? [])].sort((a, b) => a.index - b.index)
    const total = count ?? pages.length
    // Local fallback can be shown now. Caching it as a cloud result would
    // remove pages from the exact selection needed to resume a pending order.
    const cacheable = args.source !== 'cloud' || (fresh?.processing.cloud_ocr_pages ?? 0) > 0
    if (disk && fresh && cacheable) {
      let settled: readonly number[] | undefined
      if (order && fresh.processing.cloud_ocr_pages) {
        const group = disk.pending.get(order)?.indexes
        settled = group?.length ? group : fresh.pages.map(page => page.index)
        disk.pending.delete(order)
      }
      disk.save(total, disk.pending, fresh.pages, settled)
    }
    if (fresh && cacheable && !fresh.note && fresh.processing.cloud_ocr_pages !== null) {
      remember(files, key, total, fresh, pdf)
    }
    const processing = processingTotals(pages, fresh ? fresh.processing.cloud_ocr_pages : 0)
    if (hits.length) processing.cached_pages = hits.map(page => page.index + 1)
    if (indexes) processing.selected_pages = indexes.map(index => index + 1)
    // Preserve the original provider receipt only when reusing the whole document.
    const receipt = fresh ?? (!range ? cached?.receipt : undefined)
    return {
      ...receipt, pages, page_count: pages.length, ...(range ? { source_page_count: total } : {}), processing,
      ...(disk?.pending.size && !receipt?.note ? { note: 'Check the previous unconfirmed OCR order before retrying.' } : {}),
    }
  }
}
