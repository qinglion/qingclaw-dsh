/** Range-backed, page-limited PDF extraction for the QingClaw document reader. @module */
import { MessageChannel, Worker as Thread } from 'node:worker_threads'
import { verifyPdfSelection } from './local-pdf.ts'
import { MediaArgumentError } from './media.ts'
import { pythonPdf } from './pdf-range-python.ts'

/**
 * Check that every authorized filesystem offset can be represented exactly.
 * @param size - byte length supplied by the filesystem.
 */
export function assertPdfSize(size: number): void {
  if (!Number.isSafeInteger(size) || size <= 0) {
    throw new MediaArgumentError('The PDF must have a positive, safely addressable byte length.')
  }
}

/** Reject unbounded page lists before allocating the document result. */
export const MAX_LARGE_PDF_PAGES = 10_000

/** Keep short, directly readable PDFs as a single transaction. */
export const BATCH_PAGES = 16
const BATCH_BYTES = 20 * 1024 * 1024
const READ_BYTES = 256 * 1024
// PDF.js reserves the source length and retains every fetched chunk. Reopen the
// document before the next batch once the cache grows, and cap even a single export.
const REOPEN_BYTES = 32 * 1024 * 1024
const WINDOW_BYTES = 96 * 1024 * 1024

type ReadRange = (offset: number, length: number) => Promise<Uint8Array>
type PdfLibrary = typeof import('pdfjs-dist/legacy/build/pdf.mjs')

interface Batch {
  readonly indexes: readonly number[]
  /** Omitted for a single page that cannot be safely exported within the limits. */
  readonly bytes?: Uint8Array
}

/** A source that remains open only during the document reader's callback. */
export interface LargePdf {
  readonly count: number
  /**
   * @param indexes - distinct source page indexes in ascending order, starting at zero.
   * @returns sequential PDF batches, or an isolated unresolved page without bytes.
   */
  split(indexes: readonly number[]): AsyncIterable<Batch>
}

// Run the PDF.js editor in a separate thread. A failed range has no error
// callback in PDFDataRangeTransport, and waiting for an editor task to finish
// while it waits for that range would deadlock PDFDocumentLoadingTask.destroy().
const bootstrap = `
  import { workerData } from 'node:worker_threads'
  const { WorkerMessageHandler } = await import(workerData.url)
  WorkerMessageHandler.initializeFromPort(workerData.port)
  workerData.port.start()
`

async function openSource(library: PdfLibrary, size: number, read: ReadRange, signal: AbortSignal) {
  signal.throwIfAborted()
  const { port1, port2 } = new MessageChannel()
  const thread = new Thread(new URL('data:text/javascript,' + encodeURIComponent(bootstrap)), {
    workerData: { url: import.meta.resolve('pdfjs-dist/legacy/build/pdf.worker.mjs'), port: port2 },
    transferList: [port2], execArgv: [], env: {},
    resourceLimits: { maxOldGenerationSizeMb: 256, maxYoungGenerationSizeMb: 32 },
  })
  const failure = Promise.withResolvers<never>()
  const abort = (): void => { failure.reject(signal.reason) }
  const exited = (): void => { failure.reject(new MediaArgumentError('The local PDF worker exited unexpectedly.')) }
  thread.once('error', failure.reject)
  thread.once('exit', exited)
  signal.addEventListener('abort', abort, { once: true })

  // PDF.js uses postMessage and EventTarget. Node's MessagePort implements both.
  const worker = library.PDFWorker.create({ port: port1 as typeof port1 & Worker })
  port1.start()
  let pending = Promise.resolve()
  let received = 0
  let stopped = false
  const isStopped = (): boolean => stopped
  const limit = new MediaArgumentError('The PDF requires too much data for a single extraction.')
  const transport = new library.PDFDataRangeTransport(size, null, true)
  transport.requestDataRange = (begin, end) => {
    pending = pending.then(async () => {
      if (isStopped()) return
      if (!Number.isSafeInteger(begin) || !Number.isSafeInteger(end) || begin < 0 || end <= begin || end > size) {
        throw new MediaArgumentError('Invalid PDF byte range.')
      }
      received += end - begin
      if (received > WINDOW_BYTES) throw limit
      // One response per requested range. Copy even a single read so transferring
      // the buffer cannot detach caller-owned bytes or disclose adjacent data.
      const data = new Uint8Array(end - begin)
      for (let offset = begin; offset < end;) {
        signal.throwIfAborted()
        const length = Math.min(end - offset, READ_BYTES)
        const part = await read(offset, length)
        if (isStopped()) return
        if (part.byteLength !== length) throw new MediaArgumentError('The PDF changed during reading. Please reopen it.')
        data.set(part, offset - begin)
        offset += length
      }
      signal.throwIfAborted()
      transport.onDataRange(begin, data)
    }).catch((error: unknown) => {
      stopped = true
      failure.reject(error)
    })
  }

  const close = async (): Promise<void> => {
    stopped = true
    signal.removeEventListener('abort', abort)
    thread.off('exit', exited)
    worker.destroy()
    port1.close()
    await Promise.all([thread.terminate(), pending])
  }
  try {
    const loading = library.getDocument({
      range: transport, worker, disableAutoFetch: true, disableStream: true,
      // Avoid a huge chunk index when PDF.js tries to repair a damaged cross-reference table.
      rangeChunkSize: Math.max(4096, Math.ceil(size / 131_072)), stopAtErrors: true, useWorkerFetch: false,
    })
    const pdf = await Promise.race([loading.promise, failure.promise])
    if (!Number.isSafeInteger(pdf.numPages) || pdf.numPages < 1 || pdf.numPages > MAX_LARGE_PDF_PAGES) {
      throw new MediaArgumentError(`A PDF must contain between 1 and ${MAX_LARGE_PDF_PAGES} pages.`)
    }
    // The PDF.js editor copies catalog attachments even when extracting one page.
    const attachments = await Promise.race([pdf.getAttachments(), failure.promise])
    if (attachments?.size) throw new MediaArgumentError('Cannot export PDF pages containing file attachments.')
    const headerBytes = received
    return {
      count: pdf.numPages,
      close,
      shouldReopen: () => stopped || received - headerBytes >= REOPEN_BYTES,
      async extract(indexes: number[]): Promise<Uint8Array | undefined> {
        const exportPages = pdf.extractPages([{ document: null, includePages: indexes }])
        let bytes: Uint8Array
        try {
          bytes = await Promise.race([exportPages, failure.promise])
        } catch (error) {
          signal.throwIfAborted()
          if (error === limit) return
          throw error
        }
        // The editor can return null for pages it cannot serialize.
        if (bytes instanceof Uint8Array && bytes.length && bytes.length <= BATCH_BYTES) return bytes
      },
    }
  } catch (error) {
    await close()
    signal.throwIfAborted()
    throw error
  }
}

async function openPdf(size: number, read: ReadRange, signal: AbortSignal, runtime?: string) {
  // PDF.js 6.3 decodes cross-reference stream offsets with signed 32-bit shifts.
  // Its ChunkedStream also reserves size bytes, charged up front on Windows.
  const available = process.availableMemory()
  if (size >= 2 ** 31 || (process.platform === 'win32' && available > 0 && size > available / 2)) {
    const request = { runtime: runtime ?? '', size, read, signal, windowBytes: WINDOW_BYTES,
      batchBytes: BATCH_BYTES, maxPages: MAX_LARGE_PDF_PAGES, readBytes: READ_BYTES }
    const { count } = await pythonPdf(request, [])
    return {
      count,
      close: () => Promise.resolve(),
      shouldReopen: () => false,
      async extract(indexes: number[]) {
        const result = await pythonPdf(request, indexes)
        if (result.count !== count) throw new MediaArgumentError('The PDF changed during reading. Please reopen it.')
        return result.bytes
      },
    }
  }
  return openSource(await import('pdfjs-dist/legacy/build/pdf.mjs'), size, read, signal)
}

/**
 * Open a bounded range-backed PDF and close the worker after the callback settles.
 * @param size - authorized file size in bytes.
 * @param read - read one exact authorized range, respecting the caller's cancellation.
 * @param signal - stops queued reads and active extraction.
 * @param use - called once with the source and responsible for consuming its batches.
 * @param primaryRuntime - trusted desktop runtime directory. Without it only PDF.js can be used.
 * @returns the reader result, propagating filesystem failure and cancellation.
 */
export async function withLargePdf<T>(
  size: number, read: ReadRange, signal: AbortSignal, use: (pdf: LargePdf) => Promise<T>, primaryRuntime?: string,
): Promise<T> {
  signal.throwIfAborted()
  assertPdfSize(size)
  let source = await openPdf(size, read, signal, primaryRuntime)
  const count = source.count
  async function* batch(indexes: number[]): AsyncGenerator<Batch> {
    signal.throwIfAborted()
    if (source.shouldReopen()) {
      await source.close()
      source = await openPdf(size, read, signal, primaryRuntime)
      if (source.count !== count) throw new MediaArgumentError('The PDF changed during reading. Please reopen it.')
    }
    let bytes = await source.extract(indexes)
    signal.throwIfAborted()
    if (bytes) {
      try {
        await verifyPdfSelection(bytes, indexes.length, signal)
      } catch (_invalidExport) {
        // Retry smaller selections. Never substitute source bytes for a failed export.
        signal.throwIfAborted()
        bytes = undefined
      }
    }
    if (bytes) {
      yield { indexes, bytes }
    } else if (indexes.length === 1) {
      yield { indexes }
    } else {
      const middle = Math.floor(indexes.length / 2)
      yield* batch(indexes.slice(0, middle))
      yield* batch(indexes.slice(middle))
    }
  }

  let splitting = false
  try {
    const result = await use({
      count,
      async *split(indexes) {
        signal.throwIfAborted()
        if (splitting) throw new MediaArgumentError('Finish the active PDF batch before splitting again.')
        // PDF.js interprets an empty includePages as the entire document.
        const pages = Array.from(indexes)
        if (!pages.length) return
        let previous = -1
        for (const index of pages) {
          if (!Number.isSafeInteger(index) || index <= previous || index >= count) {
            throw new MediaArgumentError('Select distinct, ascending page indexes within this PDF.')
          }
          previous = index
        }
        splitting = true
        try {
          for (let offset = 0; offset < pages.length; offset += BATCH_PAGES) {
            yield* batch(pages.slice(offset, offset + BATCH_PAGES))
          }
        } finally {
          splitting = false
        }
      },
    })
    signal.throwIfAborted()
    return result
  } finally {
    await source.close()
  }
}
