/** Bounded PDF reads and ordered assembly of local and DeepSeek results. @module */
import { randomBytes, randomUUID } from 'node:crypto'
import type { FileSystem, FsTarget } from '@deepseek-ai/dsh-fs'
import { LlmError } from '@deepseek-ai/dsh-llm'
import type { DocumentArgs } from './document-reader.ts'
import { readDocument, type CloudUpload, type PdfBatchAttempt } from './document-routing.ts'
import type { OcrRun } from './ocr-run.ts'
import { assertPdfSize, BATCH_PAGES, withLargePdf, type LargePdf, type PdfExportFailure } from './large-pdf.ts'
import { restorePdfPages } from './ocr-receipt.ts'
import { refreshAmountHint } from './ocr-quality.ts'
import { MediaArgumentError } from './media.ts'
import { checkCachedPreviewOffset, processingTotals, type OcrDocument, type OcrPage } from './ocr-output.ts'

/** A bounded in-memory snapshot or a range reader bound to one authorized source version. */
export type PdfInput = {
  key: string
  size: number
  verify(signal: AbortSignal): Promise<void>
} & ({ data: Uint8Array; pageCount?: number } | { read(offset: number, length: number, signal: AbortSignal): Promise<Uint8Array> })

/**
 * Choose a read method before allocating any document buffers.
 * @param files - active session filesystem.
 * @param input - resolved source target.
 * @param path - requested name, used only for format selection.
 * @param signal - cancels opening the file.
 * @returns a bounded file or a versioned PDF range reader.
 */
export async function documentInput(
  files: FileSystem, input: FsTarget, path: string, signal?: AbortSignal,
): Promise<Uint8Array | PdfInput> {
  const limit = 20 * 1024 * 1024
  const info = /\.pdf$/iu.test(path) ? await files.stat(input, signal) : undefined
  if (info?.type !== 'file' || info.size === undefined || info.size <= limit) return files.readBytes(input, signal, limit)
  assertPdfSize(info.size)
  return {
    key: JSON.stringify([input.targetKey, info.version, info.size]),
    size: info.size,
    read: (offset, length, current) => files.readByteRange(input, { offset, length }, current),
    async verify(current) {
      current.throwIfAborted()
      const now = await files.stat(input, current)
      if (now?.type !== 'file' || now.version !== info.version || now.size !== info.size) {
        throw new MediaArgumentError('The PDF changed while reading. Reopen it before continuing.')
      }
    },
  }
}

/** A batch with no definitive receipt keeps its original upload identity. */
export interface PendingBatch {
  id: string
  indexes: readonly number[]
  /** Secret stored only inside the encrypted, session-scoped progress record. */
  recovery?: { key: string; origin: string }
  blocked?: true
  /** The process might have stopped between submission and saving its receipt. */
  interrupted?: true
  /** A handled transport failure may retry the same group under its original ID. */
  retryable?: true
}

/** Receipt metadata and the point at which the transport may have sent the request. */
export interface PdfDispatch {
  readonly origin: string
  readonly key: string
  sent: boolean
}

/**
 * List selected pages whose orders still lack verified receipts, including locally readable pages.
 * @param orders - outstanding orders for this document and configuration.
 * @param requested - original zero-based pages in this read.
 * @returns one-based page numbers that need order verification.
 */
export function pendingPages(orders: Iterable<Pick<PendingBatch, 'indexes'>>, requested: readonly number[]): number[] {
  const affected = new Set<number>()
  for (const order of orders) {
    if (!order.indexes.length) return requested.map(index => index + 1)
    for (const index of order.indexes) affected.add(index)
  }
  return requested.filter(index => affected.has(index)).map(index => index + 1)
}

/**
 * Journal before submission and retain a durable stop after an explicit
 * duplicate-order response. A gateway conflict has no replayable transcript.
 * @param orders - unconfirmed requests for this source.
 * @param indexes - ordered original pages, or an empty array for the whole short PDF.
 * @param checkpoint - commits the journal before the next external action.
 * @param submit - invokes the authenticated transport once.
 * @param origin - HTTPS gateway for a new durable order with receipt recovery.
 * @returns the original provider response.
 */
export async function submitPdfOrder(
  orders: Map<string, PendingBatch>, indexes: readonly number[], checkpoint: () => void,
  submit: (id: string, recovery?: PdfDispatch) => Promise<Record<string, unknown>>, origin?: string,
): Promise<Record<string, unknown>> {
  const key = JSON.stringify(indexes)
  const previous = orders.get(key)
  if (previous?.blocked) throw new LlmError('OCR order already submitted. Check its status before retrying.', 'HTTP_409')
  const id = previous?.id ?? randomUUID()
  const recovery = !previous && origin ? { key: randomBytes(32).toString('base64url'), origin } : previous?.recovery
  const batch = { id, indexes, ...(recovery && { recovery }) }
  // Persist the stop before dispatch so that even an older client cannot
  // resubmit after an unclean exit. Verified pages replace it atomically.
  orders.set(key, { ...batch, blocked: true, interrupted: true })
  try {
    checkpoint()
  } catch (error) {
    // No dispatch yet. A later local fallback can checkpoint this same map.
    if (previous) orders.set(key, previous)
    else orders.delete(key)
    throw error
  }
  const attempt = recovery && { ...recovery, sent: false }
  try {
    return attempt ? await submit(id, attempt) : await submit(id)
  } catch (error) {
    // Only the live process knows that cancellation preceded the first fetch.
    if (attempt && !attempt.sent) {
      if (previous) orders.set(key, previous)
      else orders.delete(key)
    } else if (error instanceof LlmError && error.code === 'HTTP_409') {
      orders.set(key, { ...batch, blocked: true })
    } else if (attempt && (!(error instanceof LlmError) || ['TRANSPORT', 'TIMEOUT', 'ABORTED'].includes(error.code))) {
      orders.set(key, { ...batch, blocked: true, interrupted: true })
    } else if (!(error instanceof LlmError) || (error.code !== 'INVALID_RESPONSE' && error.code !== 'OCR_BILLING_PENDING')) {
      orders.set(key, { ...batch, retryable: true })
    }
    checkpoint()
    throw error
  }
}

type PdfReceipt = Omit<OcrDocument, 'pages' | 'page_count' | 'processing'>

/** One locked read and its durable checkpoint operation. */
export interface BatchRead {
  input: PdfInput
  run: OcrRun
  args: DocumentArgs
  indexes: readonly number[] | undefined
  cached: ReadonlyMap<number, OcrPage> | undefined
  cachedReceipt?: PdfReceipt | undefined
  pending: Map<string, PendingBatch>
  otherOrders?: Pick<PendingBatch, 'indexes'>[]
  legacyReview?: ReadonlySet<number> | 'unknown'
  confirmLegacyRead?: (indexes: readonly number[]) => void
  upload: CloudUpload
  signal: AbortSignal
  checkpoint(total: number, pages: OcrPage[], settled?: readonly number[], receipt?: PdfReceipt): void
}

function originalIndex(indexes: readonly number[], offset: number): number {
  const index = indexes[offset]
  if (index === undefined) throw new LlmError('The batch contains an unexpected page.', 'INVALID_RESPONSE')
  return index
}

function overlapsPending(orders: ReadonlyMap<string, PendingBatch>, indexes: readonly number[]): boolean {
  for (const order of orders.values()) {
    if (!order.indexes.length || order.indexes.some(index => indexes.includes(index))) return true
  }
  return false
}

function batchUpload(
  request: BatchRead, indexes: readonly number[], submittedOrder: { key?: string }, total: number, whole: boolean,
): CloudUpload {
  return async (payload, signal, selection) => {
    await request.input.verify(request.signal)
    // An empty journal group denotes the original unmodified short document.
    const group = whole ? [] : indexes
    const submitted = selection ? selection.map(offset => originalIndex(indexes, offset)) : group
    const key = JSON.stringify(submitted)
    if (request.otherOrders?.some(order => !submitted.length || !order.indexes.length
      || order.indexes.some(index => submitted.includes(index)))) {
      throw new MediaArgumentError('Check pending OCR orders before changing recognition capabilities.')
    }
    if (!request.pending.has(key) && overlapsPending(request.pending, submitted)) {
      throw new LlmError('Check the earlier OCR order before changing its page range.', 'INVALID_RESPONSE')
    }
    submittedOrder.key = key
    return submitPdfOrder(request.pending, submitted, () => { request.checkpoint(total, []) },
      (id, recovery) => request.upload(payload, signal, undefined, id, recovery),
      request.run.resume && request.run.recoverPdf?.origin)
  }
}

const exportFailures = {
  oversized: ['oversized_pages', 'Some exported pages exceeded 20 MiB and were not uploaded.'],
  read_limit: ['pdf_read_limit_pages', 'Some pages exceeded the local PDF read budget and were not uploaded.'],
  export_failed: ['pdf_export_failed_pages', 'Some PDF pages could not be exported and were not uploaded.'],
  invalid_export: ['pdf_invalid_export_pages', 'Some exported PDF pages failed validation and were not uploaded.'],
} as const satisfies Record<PdfExportFailure, readonly [string, string]>

function unavailable(index: number): OcrPage {
  return { index, source: 'unresolved', text: '', finish_reason: 'unresolved' }
}

/**
 * Process original pages sequentially, checkpoint confirmed pages and keep gaps visible.
 * @param request - one versioned read and its session-owned pending orders.
 * @returns per-page results in original file order with separate cloud and cache counts.
 */
export async function readPdfBatches(request: BatchRead): Promise<OcrDocument> {
  const { input, signal, args, indexes } = request
  const collect = async (pdf: LargePdf | { count: number; data: Uint8Array }): Promise<OcrDocument> => {
    await input.verify(signal)
    const start = (args.start_page ?? 1) - 1
    if (start >= pdf.count || indexes?.some(index => index >= pdf.count)) {
      throw new MediaArgumentError('The PDF has only ' + String(pdf.count) + ' pages.')
    }
    const requested = indexes ?? Array.from({ length: pdf.count - start }, (_, i) => i + start)
    const cached = await restorePdfPages(request, pdf.count, requested)
    const hits = requested.flatMap(index => cached?.get(index) ?? [])
      .map(page => refreshAmountHint(page, request.run.policy?.amountPatterns))
    const remaining = requested.filter(index => !cached?.has(index))
    const pages = [...hits]
    const cloud = { confirmed: 0, interrupted: false }
    const withheld: number[] = []
    const blocked: { page: number; reason: PdfExportFailure }[] = []
    const usage: unknown[] = []
    const notices = new Set<string>()
    const retryWhole = 'data' in input && request.pending.has('[]') && !hits.length
    const wholeRead = ('data' in pdf || retryWhole) && !indexes && start === 0
    // Do not attribute a previous whole-file receipt to a selection or a new order.
    let receipt = wholeRead && !remaining.length ? request.cachedReceipt : undefined
    // Preserve the exact grouping of uncertain uploads even if the last
    // successful batch was shortened by splitting or local page recovery.
    const free = new Set(remaining)
    const paused = [...request.pending.values()].filter(order =>
      order.blocked || order.interrupted || request.run.deferPendingRetry
      || (order.indexes.length ? !order.indexes.every(index => free.has(index)) : !wholeRead || hits.length > 0))
    const otherOrders = request.otherOrders ?? []
    let legacyHeld = false
    const prior = request.legacyReview
    if (prior && remaining.length) {
      const known = new Set(pendingPages([...request.pending.values(), ...otherOrders], remaining))
      const uncertain = remaining.filter(index => !known.has(index + 1) && (prior === 'unknown' || prior.has(index)))
      if (uncertain.length) {
        const approved = args.source === 'cloud'
          && await request.run.approveLegacyUpload?.(uncertain.map(index => index + 1), signal)
        signal.throwIfAborted()
        if (approved) request.confirmLegacyRead?.(uncertain)
        else {
          legacyHeld = true
          otherOrders.push({ indexes: uncertain })
          notices.add('These pages may have been recognized before. Check prior charges before requesting cloud OCR. Local results are shown.')
        }
      }
    }
    const review = pendingPages([...paused, ...otherOrders], remaining)
    const held = new Set(review)
    const first = requested[0]
    const recoverFirst = first !== undefined && held.has(first + 1)
    if (!recoverFirst) checkCachedPreviewOffset(hits[0], first, args)
    const groups: number[][] = []
    // Keep protected pages separate, even when this selection contains only
    // part of the original order. Other pages can still be uploaded.
    const protectedPages = review.map(page => page - 1)
    if (held.size) {
      groups.push(protectedPages)
      for (const page of review) free.delete(page - 1)
    }
    for (const order of request.pending.values()) {
      if (order.indexes.length && order.indexes.every(page => free.has(page))) {
        groups.push([...order.indexes])
        for (const page of order.indexes) free.delete(page)
      }
    }
    groups.push([...free])
    async function* batches() {
      for (const group of groups) {
        if (!group.length) continue
        // Older in-memory requests can have a selection larger than the current
        // batch size. Only a matching order may keep that entire selection.
        const retrySelection = group.length > BATCH_PAGES && request.pending.has(JSON.stringify(group))
        const replay = 'data' in input && ((retryWhole && wholeRead) || retrySelection) ? input.data : undefined
        const bytes = 'data' in pdf ? pdf.data : replay
        if (bytes) {
          // Read the original text locally even when attachments forbid any export.
          // Keep the original payload and order for a whole-file retry. Every
          // narrower upload, including a partial cache hit, must be extracted.
          const whole = wholeRead && group.length === pdf.count && (!request.pending.size || request.pending.has('[]'))
          yield { bytes, indexes: Array.from({ length: pdf.count }, (_, i) => i), offsets: whole ? undefined : group }
        } else if ('split' in pdf) yield* pdf.split(group)
        // Unconfirmed pages are recovered locally without entering the paid cache.
        // Verify the starting page before allowing any later group to upload.
        if (recoverFirst && group === protectedPages) {
          checkCachedPreviewOffset(pages.find(page => page.index === first), first, args)
        }
      }
    }
    // Keep offsets relative to the original export. A child
    // only retries its half of the proposed upload, never a locally read page.
    async function recognize(
      bytes: Uint8Array, originals: readonly number[], offsets?: readonly number[], local?: OcrDocument,
    ): Promise<void> {
      signal.throwIfAborted()
      const positions = offsets ?? originals.map((_, index) => index)
      const whole = wholeRead && !offsets
      const attempt: PdfBatchAttempt = { count: positions.length, whole, ...(local ? { local } : {}) }
      let result: OcrDocument
      const order: { key?: string } = {}
      const send = batchUpload(request, originals, order, pdf.count, whole)
      try {
        const localOnly = cloud.interrupted || positions.some(offset => held.has(originalIndex(originals, offset) + 1))
        result = await readDocument(bytes, args.path, localOnly ? 'local' : args.source, send, signal,
          { inspectImages: args.inspect_images === true, quality: args.quality ?? 'fast', run: request.run,
            batch: attempt, ...(offsets ? { indexes: offsets } : {}) })
        if (result.page_count !== positions.length) {
          throw new LlmError('The OCR batch does not match the extracted pages.', 'INVALID_RESPONSE')
        }
      } catch (error) {
        signal.throwIfAborted()
        if (error instanceof LlmError && error.code === 'ABORTED') throw error
        if (error instanceof Error && error.name === 'AbortError') throw error
        if (!attempt.refused) {
          if (error instanceof MediaArgumentError) throw error
          if (args.source !== 'local') cloud.interrupted = true
          if (attempt.restriction) notices.add(attempt.restriction)
          pages.push(...positions.map(offset => unavailable(originalIndex(originals, offset))))
          notices.add('A batch could not be read. Check unresolved_pages.')
          return
        }
        // The local reader also failed, but the structural check ran before any order.
        const missing = positions.map(unavailable)
        result = { pages: missing, page_count: missing.length, processing: processingTotals(missing, 0), note: 'Not uploaded.' }
      }
      // Recheck the version before saving a paid result, even if the final
      // reader cancels during this check. Do not start another upload.
      await input.verify(order.key && result.processing.cloud_ocr_pages ? AbortSignal.timeout(5000) : signal)
      const mapPage = (page: OcrPage) => ({ ...page, index: originalIndex(originals, page.index) })
      const refused = attempt.refused
      if (refused && refused.length > 1 && !attempt.catalog && !order.key
        && !overlapsPending(request.pending, refused.map(index => originalIndex(originals, index)))) {
        const retained = result.pages.filter(page => !refused.includes(page.index)).map(mapPage)
        if (retained.length) {
          pages.push(...retained)
          request.checkpoint(pdf.count, retained)
        }
        const middle = Math.floor(refused.length / 2)
        for (const part of [refused.slice(0, middle), refused.slice(middle)]) {
          const subset = result.pages.filter(page => part.includes(page.index))
          await recognize(bytes, originals, part, { pages: subset, page_count: subset.length, processing: processingTotals(subset, 0) })
        }
        return
      }
      if (refused) {
        for (const index of refused) withheld.push(originalIndex(originals, index) + 1)
      }
      const mapped = result.pages.map(mapPage)
      const count = result.processing.cloud_ocr_pages
      let settled: readonly number[] | undefined
      if (count === null) cloud.interrupted = true
      else if (count > 0) {
        cloud.confirmed += count
        if (whole) {
          const { pages: _pages, page_count: _count, processing: _processing, ...metadata } = result
          receipt = metadata
        }
        if (order.key) {
          const group = request.pending.get(order.key)?.indexes
          settled = group?.length ? group : originals
          request.pending.delete(order.key)
        }
      }
      if (result.usage !== undefined) usage.push(result.usage)
      if (attempt.restriction) notices.add(attempt.restriction)
      else if (result.note && count !== null) {
        notices.add(count === 0
          ? 'Some pages could not be prepared for cloud OCR and were not uploaded. Check unresolved_pages.'
          : 'Some pages required local recovery. Check unresolved_pages.')
      }
      pages.push(...mapped)
      // A cloud retry needs the original pending group and any later batches
      // that ran locally after the interruption. Keep their text in this reply.
      if (args.source !== 'cloud' || (count ?? 0) > 0) request.checkpoint(pdf.count, mapped, settled, receipt)
    }
    for await (const batch of batches()) {
      signal.throwIfAborted()
      await input.verify(signal)
      if (batch.bytes) await recognize(batch.bytes, batch.indexes, 'offsets' in batch ? batch.offsets : undefined)
      else {
        for (const index of batch.indexes) {
          blocked.push({ page: index + 1, reason: batch.reason })
          pages.push(unavailable(index))
        }
      }
    }
    await input.verify(signal)
    pages.sort((left, right) => left.index - right.index)
    if (pages.length !== requested.length || pages.some((page, slot) => page.index !== requested[slot])) {
      throw new LlmError('The assembled PDF has missing or duplicated pages.', 'INVALID_RESPONSE')
    }
    const processing = processingTotals(pages, cloud.interrupted ? null : cloud.confirmed)
    const unconfirmed = pendingPages([...request.pending.values(), ...otherOrders], requested)
    if (unconfirmed.length) processing.pdf_order_check_pages = unconfirmed
    if (withheld.length) processing.pdf_upload_blocked_pages = withheld.sort((a, b) => a - b)
    if (cloud.interrupted) {
      processing.confirmed_cloud_ocr_pages = cloud.confirmed
      const stopped = 'Cloud OCR stopped. Later pages used local recognition only.'
      notices.add(unconfirmed.length ? stopped + ' Check order status before retrying unread pages.' : stopped)
    }
    if ([...request.pending.values()].some(order => order.blocked)) {
      notices.add('An earlier cloud OCR order cannot be replayed. Check the order before requesting another paid pass.')
    }
    if (!legacyHeld && (request.pending.size || unconfirmed.length) && !cloud.interrupted) notices.add('A previous OCR order remains unconfirmed. Check its status before retrying.')
    if (blocked.length) {
      blocked.sort((a, b) => a.page - b.page)
      processing.oversized_or_unsplittable_pages = blocked.map(entry => entry.page)
      for (const { page, reason } of blocked) {
        const [field, notice] = exportFailures[reason]
        const affected = processing[field] ??= []
        affected.push(page)
        notices.add(notice)
      }
    }
    if (hits.length) processing.cached_pages = hits.map(page => page.index + 1)
    if (indexes) processing.selected_pages = indexes.map(index => index + 1)
    const usageReport = wholeRead && usage.length === 1 ? usage[0] : usage
    return {
      ...receipt, pages, page_count: pages.length, ...(!wholeRead ? { source_page_count: pdf.count } : {}), processing,
      ...(usage.length ? { usage: usageReport } : {}),
      ...(notices.size ? { note: [...notices].join(' ') } : {}),
    }
  }
  if ('data' in input && input.pageCount && input.pageCount <= BATCH_PAGES) {
    return collect({ count: input.pageCount, data: input.data })
  }
  const source = 'data' in input ? input.data : (offset: number, length: number) => input.read(offset, length, signal)
  return withLargePdf(input.size, source, signal, collect, request.run.runtime)
}
