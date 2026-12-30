/** Session-owned recognition of authorized file bytes. @module */
import { createHash } from 'node:crypto'
import { extname } from 'node:path'
import { HarnessError } from '@deepseek-ai/dsh-llm'
import { BATCH_PAGES, MAX_LARGE_PDF_PAGES } from './large-pdf.ts'
import { pendingPages, readPdfBatches, submitPdfOrder, type PdfInput, type PendingBatch } from './pdf-batches.ts'
import { readDocument } from './document-routing.ts'
import { refreshAmountHint } from './ocr-quality.ts'
import { PdfProgress, pdfProgressKeys } from './ocr-resume.ts'
import type { OcrRun } from './ocr-run.ts'
import { pdfPageCount } from './local-pdf.ts'
import { MediaArgumentError } from './media.ts'
import { waitForRequest } from './network-recovery.ts'
import { checkCachedPreviewOffset, OcrPreviewOffsetError, processingTotals, type OcrDocument, type OcrPage } from './ocr-output.ts'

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
  start_page_version?: string
}

interface CachedFile {
  total: number
  receipt?: Omit<OcrDocument, 'pages' | 'page_count' | 'processing'>
  pages: Map<number, OcrPage>
  size: number
  /** Paid pages whose text did not fit. The final slot covers larger provider-only files. */
  omitted?: Uint8Array
}

// Shared only by overlapping in-memory PDF reads. The session LRU can evict
// the file while a batch finishes or another selection is waiting for it.
interface LivePdf {
  file: CachedFile | undefined
}

interface ReadJob {
  live: LivePdf | undefined
  orderKey: string | undefined
  key: string
  request: string
  selection: string
  resumeDir: string | undefined
  controller: AbortController
  readers: number
  result: Promise<OcrDocument>
}

interface SessionReads {
  files: Map<string, CachedFile>
  jobs: Set<ReadJob>
  pending: Map<string, LiveOrders>
}

interface ReadScope extends SessionReads {
  readonly live?: LivePdf
  readonly memoryOrderKey?: string
  readonly otherOrders?: readonly Pick<PendingBatch, 'indexes'>[]
}

const CACHE_BYTES = 8 * 1024 * 1024
const MAX_PENDING_ORDERS = 32

// Keep uncertain order IDs separate from the page cache. Refuse new work
// instead of evicting an order that might already have been charged.
class LiveOrders extends Map<string, PendingBatch> {
  constructor(private readonly journals: ReadonlyMap<string, LiveOrders>, readonly orderKey: string) { super() }

  override set(name: string, batch: PendingBatch): this {
    if (!this.has(name)) {
      let total = 0
      for (const orders of this.journals.values()) total += orders.size
      if (total >= MAX_PENDING_ORDERS) throw new MediaArgumentError('Check pending OCR orders before submitting another document.')
    }
    return super.set(name, batch)
  }
}

function selection(args: DocumentArgs): number[] | undefined {
  if (args.start_page !== undefined && (!Number.isSafeInteger(args.start_page) || args.start_page < 1 || args.output_path !== undefined)) {
    throw new MediaArgumentError('start_page must be a positive page number for previews without output_path.')
  }
  if (args.start_offset !== undefined
    && (!Number.isSafeInteger(args.start_offset) || args.start_offset < 0 || args.output_path !== undefined)) {
    throw new MediaArgumentError('start_offset must be a nonnegative integer for previews without output_path.')
  }
  if (args.start_page_version !== undefined && (args.start_page === undefined || !args.start_offset
    || typeof args.start_page_version !== 'string' || !/^[0-9a-f]{16}$/u.test(args.start_page_version))) {
    throw new MediaArgumentError('Use start_page_version from next_page_version with start_page and a positive start_offset.')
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

// A later local read may recover part of a timed-out auto-mode group. Show
// that text now, but keep the exact order retryable if local OCR fails again.
function reusablePages(
  pages: OcrPage[], pending?: ReadonlyMap<string, PendingBatch>, otherOrders: readonly Pick<PendingBatch, 'indexes'>[] = [],
): OcrPage[] {
  if ((!pending?.size && !otherOrders.length) || !pages.length) return pages
  const waiting = new Set<number>()
  for (const { indexes } of [...pending?.values() ?? [], ...otherOrders]) {
    if (!indexes.length) return []
    for (const index of indexes) waiting.add(index)
  }
  return pages.filter(page => !waiting.has(page.index))
}

function memoryPdf(key: string, data: Uint8Array, pageCount: number): PdfInput {
  return {
    key, data, size: data.byteLength, pageCount,
    verify(current) {
      current.throwIfAborted()
      return Promise.resolve()
    },
  }
}

function cachedFile(scope: ReadScope, key: string): CachedFile | undefined {
  return scope.files.get(key) ?? scope.live?.file
}

function remember(
  scope: ReadScope, key: string, total: number, result: OcrDocument, pdf: boolean,
  settled: readonly number[] = [],
): void {
  const { pages, page_count, processing, ...receipt } = result
  const { files } = scope
  // An order-only checkpoint has no new pages to put back into the session cache.
  if (!pages.length && !files.has(key)) return
  const file: CachedFile = cachedFile(scope, key) ?? { total, pages: new Map<number, OcrPage>(), size: 0 }
  const paid = new Set(settled)
  for (const page of pages) {
    if ((page.finish_reason !== 'stop' && !paid.has(page.index)) || file.pages.has(page.index)) continue
    const size = JSON.stringify(page).length * 2
    if (file.size + size > CACHE_BYTES) {
      if (paid.has(page.index)) {
        const omitted = file.omitted ??= new Uint8Array(Math.min(total, MAX_LARGE_PDF_PAGES) + 1)
        omitted[Math.min(page.index, MAX_LARGE_PDF_PAGES)] = 1
      }
      continue
    }
    file.pages.set(page.index, page)
    file.size += size
  }
  // Only PDF inputs support independent retries of the uncached pages.
  if ((!file.pages.size && !file.omitted) || (!pdf && file.pages.size !== total)) return
  if (page_count === total && !processing.unresolved_pages.length && file.pages.size === total && !file.receipt) {
    const size = JSON.stringify(receipt).length * 2
    if (file.size + size <= CACHE_BYTES) {
      file.receipt = receipt
      file.size += size
    }
  }
  if (scope.live) scope.live.file = file
  files.delete(key)
  files.set(key, file)
  let size = [...files.values()].reduce((sum, entry) => sum + entry.size, 0)
  for (const [candidate, entry] of files) {
    if (size <= CACHE_BYTES && files.size <= 32) break
    files.delete(candidate)
    size -= entry.size
  }
}

// Keep the queue barrier independent of each cancelled reader’s file references.
async function finishPdfReads(previous: Promise<void>, read: Promise<OcrDocument>): Promise<void> {
  await Promise.allSettled([previous, read])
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
   * @param memoryAccount - login identity independent of the model revision for in-memory PDF orders.
   * @returns the selected pages in source order with per-call cloud and cache counts.
   */
  async read(
    owner: object | undefined, bytes: Uint8Array | PdfInput, args: DocumentArgs,
    upload: Parameters<typeof readDocument>[3], signal?: AbortSignal, run: OcrRun = {}, capability?: string,
    memoryAccount?: string | null,
  ): Promise<OcrDocument> {
    signal?.throwIfAborted()
    const indexes = selection(args)
    const scope: SessionReads = (owner && this.sessions.get(owner)) ?? { files: new Map(), jobs: new Set(), pending: new Map() }
    if (owner) this.sessions.set(owner, scope)
    const identity = bytes instanceof Uint8Array ? createHash('sha256').update(bytes).digest('hex') : bytes.key
    const format = extname(args.path).toLowerCase()
    const parts = [identity, format, run.resume && createHash('sha256').update(run.resume.secret).digest('hex'),
      args.source ?? 'auto', args.purpose ?? 'text_recognition', args.inspect_images ?? false, args.quality ?? 'fast',
    ]
    const { key: version, orderKey } = pdfProgressKeys(parts, capability)
    if (run.resume) {
      const previousKeys = (run.previousCapabilities ?? []).map(previous => pdfProgressKeys(parts, previous).key)
      const localOnly = args.source === 'local'
      const legacyFileKey = localOnly ? orderKey : JSON.stringify(['legacy-pdf', identity, format])
      run = { ...run, resume: { ...run.resume, orderKey, previousKeys, legacyFileKey, localOnly } }
    }
    const memoryOrderKey = !run.resume && format === '.pdf' ? JSON.stringify([memoryAccount, orderKey]) : undefined
    const key = memoryOrderKey ? JSON.stringify([memoryAccount, version]) : version
    const resumeDir = run.resume?.dir
    // A rejected cursor must not fail another reader or create a separate cache or order.
    // Unmarked non-PDF offsets are applied after the shared whole-document read.
    const cursor = format === '.pdf' || args.start_page_version !== undefined
    const offset = cursor ? args.start_offset ?? 0 : 0
    const selectionKey = JSON.stringify([indexes, args.start_page])
    const request = key + JSON.stringify([selectionKey, resumeDir, offset, args.start_page_version])
    // The durable session and account can survive a live owner replacement.
    // Join an identical request even if its first receipt is still uncertain.
    // A cancelled reader can still be closing a paid upload. A matching
    // replacement must not hide that writer from later overlapping selections.
    const previous = [...(run.resume ? this.active : scope.jobs)]
    const existing = previous.find(job => job.request === request && !job.controller.signal.aborted)
    if (existing) return join(existing, signal)
    // Check before largeJob can queue a second version behind a successful upload.
    const activeOrderKey = run.resume?.orderKey ?? memoryOrderKey
    if (activeOrderKey && previous.some(job => job.resumeDir === resumeDir && job.orderKey === activeOrderKey && job.key !== key)) {
      throw new HarnessError('This PDF is already being read. Wait for it to finish before retrying.', 'OCR_CONCURRENT_READER')
    }
    // Distinct live session objects may share a single checkpoint. Even a cancelled
    // writer must close its handle before another reader restores the order journal.
    const overlaps = previous.filter((job) => {
      if (job.key !== key || job.resumeDir !== resumeDir) return false
      return run.resume !== undefined || format === '.pdf' || !job.controller.signal.aborted
    })
    let current: ReadScope = scope
    if (memoryOrderKey) {
      // Only page ranges cross capabilities. Keep them stable until this read settles.
      const otherOrders: Pick<PendingBatch, 'indexes'>[] = []
      for (const [otherKey, orders] of scope.pending) {
        if (otherKey === key || orders.orderKey !== memoryOrderKey) continue
        for (const { indexes } of orders.values()) otherOrders.push({ indexes })
      }
      const live = overlaps[0]?.live ?? { file: scope.files.get(key) }
      current = { ...scope, memoryOrderKey, otherOrders, live }
    }
    const controller = new AbortController()
    const job: ReadJob = {
      live: current.live, key, request, selection: selectionKey, resumeDir, orderKey: activeOrderKey, controller, readers: 0,
      result: this.recognize(current, key, bytes, args, indexes, upload, controller.signal, overlaps, run, selectionKey).finally(() => {
        this.active.delete(job)
        scope.jobs.delete(job)
      }),
    }
    scope.jobs.add(job)
    this.active.add(job)
    return join(job, signal)
  }

  private withOrders(
    scope: ReadScope, key: string, signal: AbortSignal, run: OcrRun,
    read: (disk: PdfProgress | undefined, pending: Map<string, PendingBatch>) => Promise<OcrDocument>,
  ): Promise<OcrDocument> {
    return PdfProgress.use(run.resume, key, signal, async (disk) => {
      if (disk) return read(disk, disk.pending)
      const pending = scope.pending.get(key) ?? new LiveOrders(scope.pending, scope.memoryOrderKey ?? key)
      scope.pending.set(key, pending)
      try {
        const result = await read(undefined, pending)
        const omitted = cachedFile(scope, key)?.omitted
        if (!omitted || !result.pages.some(page => omitted[Math.min(page.index, MAX_LARGE_PDF_PAGES)])) return result
        const warning = 'Paid OCR pages exceeded the memory cache. Keep this result. Check the original order before another paid read.'
        return { ...result, note: [warning, result.note].filter(Boolean).join(' ') }
      } finally {
        if (!pending.size) scope.pending.delete(key)
      }
    })
  }

  private large(
    scope: ReadScope, key: string, input: PdfInput, args: DocumentArgs, indexes: number[] | undefined,
    upload: Parameters<typeof readDocument>[3], signal: AbortSignal, run: OcrRun,
  ): Promise<OcrDocument> {
    // A cancelled waiter can release its input and page references immediately.
    // Keep the lane ordered and wait for receipts once the read has started.
    const previous = this.largeJob
    const read = waitForRequest(previous, signal).then(() => this.withOrders(scope, key, signal, run, (disk, pending) =>
      this.batches(scope, key, input, args, indexes, upload, signal, run, disk, pending)))
    this.largeJob = finishPdfReads(previous, read)
    return read
  }

  private batches(
    scope: ReadScope, key: string, input: PdfInput, args: DocumentArgs, indexes: number[] | undefined,
    upload: Parameters<typeof readDocument>[3], signal: AbortSignal, run: OcrRun,
    disk: PdfProgress | undefined, pending: Map<string, PendingBatch>,
  ): Promise<OcrDocument> {
    // Both the scheduler and the checkpoint filter must see any pages held for this read.
    const otherOrders = [...(disk?.otherOrders ?? scope.otherOrders ?? [])]
    const cached = cachedFile(scope, key)
    return readPdfBatches({
      input, args, indexes, cached: disk?.pages ?? cached?.pages, pending, upload, signal, run,
      otherOrders,
      ...(disk?.legacyReview && {
        legacyReview: disk.legacyReview,
        confirmLegacyRead: (indexes) => { disk.approveLegacyRead(indexes) },
      }),
      cachedReceipt: cached?.receipt,
      checkpoint: (total, pages, settled, receipt) => {
        if (pages.length && !settled) signal.throwIfAborted()
        const eligible = reusablePages(pages, pending, otherOrders)
        if (disk) disk.save(total, pending, eligible, settled)
        if (!disk || receipt) remember(scope, key, total, {
          ...receipt, pages: eligible, page_count: eligible.length, processing: processingTotals(eligible, 0),
        }, true, settled)
      },
    })
  }

  private async recognize(
    scope: ReadScope, key: string, bytes: Uint8Array | PdfInput, args: DocumentArgs,
    indexes: number[] | undefined, upload: Parameters<typeof readDocument>[3], signal: AbortSignal, overlaps: ReadJob[], run: OcrRun,
    selectionKey: string,
  ): Promise<OcrDocument> {
    if (overlaps.length) {
      // Observe other cursors without keeping a cancelled upload alive. Use an exact
      // selection's result even when earlier batches have already left the memory cache.
      const settled = overlaps.map(async (job) => {
        try {
          const result = await job.result
          if (job.selection === selectionKey) return result
        } catch (error) {
          if (error instanceof OcrPreviewOffsetError) return false
          const prior = job.controller.signal
          if (!prior.aborted || error !== prior.reason) throw error
        }
        return true
      })
      const waited = await waitForRequest(Promise.all(settled), signal)
      signal.throwIfAborted()
      const shared = waited.find(value => typeof value !== 'boolean')
      if (shared) {
        const first = args.start_page === undefined ? indexes?.[0] ?? 0 : args.start_page - 1
        checkCachedPreviewOffset(shared.pages.find(page => page.index === first), first, args)
        return shared
      }
      if (waited.some(Boolean)) run = { ...run, deferPendingRetry: true }
    }
    const omitted = !run.resume && cachedFile(scope, key)?.omitted
    if (omitted) {
      const start = Math.min((args.start_page ?? 1) - 1, MAX_LARGE_PDF_PAGES)
      const blocked = indexes ? indexes.some(index => omitted[Math.min(index, MAX_LARGE_PDF_PAGES)]) : omitted.includes(1, start)
      if (blocked) {
        throw new HarnessError('A paid page exceeded the memory cache. Use the earlier result or select other pages. No file was uploaded.',
          'OCR_CACHE_LIMIT')
      }
    }
    if (!(bytes instanceof Uint8Array)) return this.large(scope, key, bytes, args, indexes, upload, signal, run)
    const pdf = extname(args.path).toLowerCase() === '.pdf'
    if (pdf) {
      // An explicit multi-page upload may need more than one receipt after a
      // structural refusal. Keep it on the journaled batch path even for a
      // short in-memory PDF. Never expand an unscoped damaged-file recovery.
      const selected = run.runtime && args.source !== 'local' && ((indexes?.length ?? 0) > 1 || (args.start_page ?? 1) > 1)
      const automatic = run.runtime && (args.source ?? 'auto') === 'auto' && !indexes && (args.start_page ?? 1) === 1
      const count = selected || automatic || run.resume
        ? await pdfPageCount(bytes, signal).catch(() => { signal.throwIfAborted(); return 0 }) : 0
      signal.throwIfAborted()
      if (count > BATCH_PAGES || selected || (automatic && count > 0)) {
        return this.large(scope, key, memoryPdf(key, bytes, count), args, indexes, upload, signal, run)
      }
      return this.withOrders(scope, key, signal, run, async (disk, pending) => {
        const recovering = run.recoverPdf && [...pending.values()].some(batch => batch.recovery)
        if (recovering || disk?.legacyReview || disk?.otherOrders.length || scope.otherOrders?.length) {
          const total = count || await checkedCount(bytes, indexes ?? [0], signal)
          return this.batches(scope, key, memoryPdf(key, bytes, total), args, indexes, upload, signal, run, disk, pending)
        }
        // A wider request cannot replace an uncertain selection with a new
        // whole-document order. Resume the complete group under the same lock.
        if (pending.size && !pending.has('[]')) {
          const requested = indexes && new Set(indexes)
          const start = (args.start_page ?? 1) - 1
          const intersects = [...pending.values()].some(group => group.blocked
            || group.indexes.some(index => requested ? requested.has(index) : index >= start))
          if (!run.deferPendingRetry || intersects) {
            const total = count || await checkedCount(bytes, indexes ?? [start], signal)
            return this.batches(scope, key, memoryPdf(key, bytes, total), args, indexes, upload, signal, run, disk, pending)
          }
        }
        return this.small(scope, key, bytes, args, indexes, upload, signal, run, disk, pending)
      })
    }
    return this.small(scope, key, bytes, args, indexes, upload, signal, run)
  }

  private async small(
    scope: ReadScope, key: string, bytes: Uint8Array, args: DocumentArgs,
    indexes: number[] | undefined, upload: Parameters<typeof readDocument>[3], signal: AbortSignal,
    run: OcrRun, disk?: PdfProgress, pending?: Map<string, PendingBatch>,
  ): Promise<OcrDocument> {
    const pdf = pending !== undefined
    const cached = cachedFile(scope, key)
    const diskProgress = disk?.total ? disk : undefined
    const restored = disk ? diskProgress : cached
    const start = (args.start_page ?? 1) - 1
    const check = indexes ?? (pdf && start > 0 ? [start] : undefined)
    const count = check ? await checkedCount(bytes, check, signal) : restored?.total
    const range = indexes ?? (pdf && start > 0 && count !== undefined
      ? Array.from({ length: count - start }, (_, i) => i + start) : undefined)
    const requested = range ?? (restored && Array.from({ length: restored.total }, (_, i) => i))
    const hits = requested?.flatMap(index => restored?.pages.get(index) ?? [])
      .map(page => refreshAmountHint(page, run.policy?.amountPatterns)) ?? []
    const first = pdf ? requested?.[0] : start
    const hit = hits.find(page => page.index === first)
    const missing = requested?.filter(index => !restored?.pages.has(index))
    const selected = hits.length ? missing : range
    const whole = pending?.get('[]')
    const localOnly = whole && (whole.interrupted || range !== undefined || run.deferPendingRetry
      || (whole.blocked && args.start_page_version !== undefined))
    if ((pdf || args.start_page_version !== undefined) && (!localOnly || hit)) checkCachedPreviewOffset(hit, first, args)
    let fresh: OcrDocument | undefined
    let order: string | undefined
    const send: typeof upload = !pending ? upload : async (payload, current, subset) => {
      const group = subset ?? []
      order = JSON.stringify(group)
      const prior = pending.get(order)
      if (!prior && pending.size) throw new MediaArgumentError('Check the previous OCR order before changing page ranges.')
      signal.throwIfAborted()
      return submitPdfOrder(pending, group, () => { disk?.save(count ?? 0, pending) },
        (id, recovery) => upload(payload, current, subset, id, recovery), disk && run.recoverPdf?.origin)
    }
    if (missing?.length !== 0) {
      fresh = await readDocument(bytes, args.path, localOnly ? 'local' : args.source, send, signal, {
        ...(selected ? { indexes: selected } : {}), inspectImages: args.inspect_images === true, quality: args.quality ?? 'fast', run,
      })
    }
    if (!order || !fresh?.processing.cloud_ocr_pages) signal.throwIfAborted()
    const pages = [...hits, ...(fresh?.pages ?? [])].sort((a, b) => a.index - b.index)
    const total = count ?? pages.length
    // Local fallback can be shown now. Caching it as a cloud result would
    // remove pages from the exact selection needed to resume a pending order.
    const cacheable = !localOnly && (args.source !== 'cloud' || (fresh?.processing.cloud_ocr_pages ?? 0) > 0)
    if (fresh && cacheable) {
      let settled: readonly number[] | undefined
      if (pending && order && fresh.processing.cloud_ocr_pages) {
        const group = pending.get(order)?.indexes
        settled = group?.length ? group : fresh.pages.map(page => page.index)
        pending.delete(order)
      }
      const eligible = reusablePages(fresh.pages, pending)
      if (disk) disk.save(total, disk.pending, eligible, settled)
      if (pdf || (!fresh.note && fresh.processing.cloud_ocr_pages !== null)) {
        remember(scope, key, total, { ...fresh, pages: eligible }, pdf, settled)
      }
    }
    signal.throwIfAborted()
    const processing = processingTotals(pages, fresh ? fresh.processing.cloud_ocr_pages : 0)
    const review = pending && pendingPages(pending.values(), pages.map(page => page.index))
    if (review?.length) processing.pdf_order_check_pages = review
    if (hits.length) processing.cached_pages = hits.map(page => page.index + 1)
    if (indexes) processing.selected_pages = indexes.map(index => index + 1)
    // Preserve the original provider receipt only when reusing the whole document.
    const receipt = fresh ?? (!range ? cached?.receipt : undefined)
    let note: string | undefined
    if (localOnly && whole.blocked && !whole.interrupted) note = 'Check the previous OCR order. Only local text was used.'
    else if (localOnly) note = 'A prior OCR upload was interrupted. Only local text was used. Check the original order before another paid read.'
    else if (pending?.size && !receipt?.note) note = 'Check the previous unconfirmed OCR order before retrying.'
    return {
      ...receipt, pages, page_count: pages.length, ...(range ? { source_page_count: total } : {}), processing,
      ...(note ? { note } : {}),
    }
  }
}
