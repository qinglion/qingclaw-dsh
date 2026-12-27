/** Range-backed, page-limited PDF extraction for the QingClaw document reader. @module */
import { MessageChannel, Worker as Thread } from 'node:worker_threads'
import { verifyPdfSelection } from './local-pdf.ts'
import { MediaArgumentError } from './media.ts'
import { PdfParserError, pythonPdf } from './pdf-range-python.ts'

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
const parserLimits = { windowBytes: WINDOW_BYTES, batchBytes: BATCH_BYTES, maxPages: MAX_LARGE_PDF_PAGES, readBytes: READ_BYTES }

type ReadRange = (offset: number, length: number) => Promise<Uint8Array>
type PdfLibrary = typeof import('pdfjs-dist/legacy/build/pdf.mjs')

/** Only a measured export size establishes that the output exceeds the upload limit. */
export type PdfExportFailure = 'oversized' | 'read_limit' | 'export_failed' | 'invalid_export'
type Extraction = Uint8Array | PdfExportFailure
type Batch = { readonly indexes: readonly number[] } & (
  | { readonly bytes: Uint8Array; readonly reason?: never }
  | { readonly bytes?: never; readonly reason: PdfExportFailure }
)

/** A source that remains open only during the document reader's callback. */
export interface LargePdf {
  readonly count: number
  /**
   * @param indexes - distinct source page indexes in ascending order, starting at zero.
   * @returns sequential verified PDF batches, or an isolated page with its local failure reason.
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

async function openSource(
  library: PdfLibrary, size: number, read: ReadRange, signal: AbortSignal, data?: Uint8Array, runtime?: string,
) {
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
  const worker = library.PDFWorker.create({
    port: port1 as typeof port1 & Worker,
    // Recoverable editor warnings otherwise leak into the Host's output even after a successful retry.
    verbosity: library.VerbosityLevel.ERRORS,
  })
  port1.start()
  let pending = Promise.resolve()
  let received = 0
  let stopped = false
  const isStopped = (): boolean => stopped
  const limit = new MediaArgumentError('The PDF requires too much data for a single extraction.')
  const padding = new PdfParserError('Repeated PDF look-ahead through whitespace or comments.')
  let exporting = false
  let paddingEnd = -1
  let paddingReads = 0
  let inComment = false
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
      const buffer = new Uint8Array(end - begin)
      for (let offset = begin; offset < end;) {
        signal.throwIfAborted()
        const length = Math.min(end - offset, READ_BYTES)
        const part = await read(offset, length)
        if (isStopped()) return
        if (part.byteLength !== length) throw new MediaArgumentError('The PDF changed during reading. Please reopen it.')
        buffer.set(part, offset - begin)
        offset += length
      }
      signal.throwIfAborted()
      // When looking for the next token, PDF.js can restart the same scan
      // from its beginning for every missing chunk. Count consecutive small
      // look-ahead requests, not blank bytes within a large stream read.
      if (exporting && buffer.length <= 32 * 1024) {
        if (begin !== paddingEnd) {
          paddingReads = 0
          inComment = false
        }
        paddingEnd = end
        // A percent comment ends at CR or LF and can span range boundaries.
        // Count only whole chunks of padding. Any token restarts the counter.
        let onlyPadding = true
        for (const byte of buffer) {
          if (byte === 10 || byte === 13) inComment = false
          else if (byte === 37) inComment = true
          else if (!inComment && byte !== 32 && byte !== 9 && byte !== 12 && byte !== 0) onlyPadding = false
        }
        paddingReads = onlyPadding ? paddingReads + 1 : 0
        if (paddingReads >= 8) throw padding
      } else paddingEnd = -1
      transport.onDataRange(begin, buffer)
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
    // Keep an authorized in-memory snapshot complete. The editor can access
    // page boxes and structure references without requesting the missing ranges.
    const loading = library.getDocument({
      ...(data ? { data: new Uint8Array(data) } : { range: transport }),
      worker, disableAutoFetch: true, disableStream: true,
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
    async function exportSelection(indexes: number[]): Promise<Extraction> {
      const extract = async () => {
        const output: unknown = await pdf.extractPages([{ document: null, includePages: indexes }])
        return output instanceof Uint8Array && output.length ? output : undefined
      }
      let bytes = await extract()
      // PDF.js can return null when its editor reads an indirect /Annots array
      // outside the loaded ranges. Warm only this selection, then retry once.
      if (!bytes && !data) {
        for (const index of indexes) {
          signal.throwIfAborted()
          const page = await pdf.getPage(index + 1)
          signal.throwIfAborted()
          await page.getAnnotations()
          signal.throwIfAborted()
          await page.getStructTree()
          signal.throwIfAborted()
          // Resolve indirect resource dictionaries without rendering page images.
          await page.getTextContent().catch(() => { signal.throwIfAborted() })
        }
        signal.throwIfAborted()
        bytes = await extract()
      }
      if (!bytes) return 'export_failed'
      return bytes.length > BATCH_BYTES ? 'oversized' : bytes
    }
    return {
      count: pdf.numPages,
      close,
      shouldReopen: () => stopped || received - headerBytes >= REOPEN_BYTES,
      async extract(indexes: number[]): Promise<Extraction> {
        // Isolate editor/annotation failures by bisection. Transport, worker and
        // cancellation failures must still stop the caller, including during warmup.
        exporting = true
        const exported = exportSelection(indexes).catch((): PdfExportFailure => 'export_failed')
        try {
          const result = await Promise.race([exported, failure.promise]).catch((error: unknown) => {
            if (error === padding) return 'padding' as const
            throw error
          })
          if (result !== 'padding' && (result !== 'export_failed' || data || indexes.length !== 1)) return result
          if (!runtime) return 'export_failed'
          // A distant page box (e.g. TrimBox) has no PDF.js loading API.
          // Retry that isolated page, or the same batch after a padding
          // stall, using only the remainder of this source's read budget.
          signal.throwIfAborted()
          const retry = await pythonPdf({
            ...parserLimits, runtime, size, signal, windowBytes: WINDOW_BYTES - received,
            read: async (offset, length) => {
              received += length
              if (received > WINDOW_BYTES) throw limit
              return read(offset, length)
            },
          }, indexes)
          if (retry.count !== pdf.numPages) throw new MediaArgumentError('The PDF changed during reading. Please reopen it.')
          return retry.bytes ?? 'export_failed'
        } catch (error) {
          signal.throwIfAborted()
          if (error === limit) return 'read_limit'
          if (error instanceof PdfParserError) return 'export_failed'
          throw error
        } finally {
          exporting = false
          paddingEnd = -1
        }
      },
    }
  } catch (error) {
    await close()
    signal.throwIfAborted()
    throw error
  }
}

async function openPdf(size: number, input: ReadRange | Uint8Array, signal: AbortSignal, runtime?: string) {
  const read: ReadRange = input instanceof Uint8Array
    ? (offset, length) => Promise.resolve(input.subarray(offset, offset + length))
    : input
  // PDF.js 6.3 decodes cross-reference stream offsets with signed 32-bit shifts.
  // Its ChunkedStream also reserves size bytes, charged up front on Windows.
  const available = process.availableMemory()
  if (size >= 2 ** 31 || (process.platform === 'win32' && available > 0 && size > available / 2)) {
    const request = { ...parserLimits, runtime: runtime ?? '', size, read, signal }
    const { count } = await pythonPdf(request, [])
    return {
      count,
      close: () => Promise.resolve(),
      shouldReopen: () => false,
      async extract(indexes: number[]): Promise<Extraction> {
        const result = await pythonPdf(request, indexes)
        if (result.count !== count) throw new MediaArgumentError('The PDF changed during reading. Please reopen it.')
        return result.bytes ?? 'export_failed'
      },
    }
  }
  return openSource(await import('pdfjs-dist/legacy/build/pdf.mjs'), size, read, signal,
    input instanceof Uint8Array ? input : undefined, runtime)
}

/**
 * Inspect the bounded, final upload in the bundled parser without opening a path.
 * @param bytes - exact contents that would be sent to the provider.
 * @param runtime - trusted primary runtime.
 * @param selected - check shared drawing resources when other pages were excluded.
 * @param signal - stops the child process on cancellation.
 * @returns page count and, when unused graphics were removed, the verified replacement upload.
 */
export async function inspectPdfUpload(
  bytes: Uint8Array, runtime: string, selected: boolean, signal: AbortSignal,
): Promise<{ count: number; bytes?: Uint8Array }> {
  const result = await pythonPdf({
    ...parserLimits, runtime, signal, size: bytes.length, inspect: selected ? 'selection' : 'whole',
    read: (offset, length) => Promise.resolve(bytes.subarray(offset, offset + length)),
  }, [])
  if (result.bytes) await verifyPdfSelection(result.bytes, result.count, signal)
  return result
}

/**
 * Open a bounded PDF and close the worker after the callback settles.
 * @param size - authorized file size in bytes.
 * @param input - an authorized snapshot up to 20 MiB or an exact range reader respecting cancellation.
 * @param signal - stops queued reads and active extraction.
 * @param use - called once with the source and responsible for consuming its batches.
 * @param primaryRuntime - trusted desktop runtime directory. Without it only PDF.js can be used.
 * @returns the reader result, propagating filesystem failure and cancellation.
 */
export async function withLargePdf<T>(
  size: number, input: ReadRange | Uint8Array, signal: AbortSignal, use: (pdf: LargePdf) => Promise<T>, primaryRuntime?: string,
): Promise<T> {
  signal.throwIfAborted()
  assertPdfSize(size)
  if (input instanceof Uint8Array && (input.length !== size || size > BATCH_BYTES)) {
    throw new MediaArgumentError('The in-memory PDF must match the authorized size and fit within 20 MiB.')
  }
  let source = await openPdf(size, input, signal, primaryRuntime)
  const count = source.count
  async function* batch(indexes: number[]): AsyncGenerator<Batch> {
    signal.throwIfAborted()
    if (source.shouldReopen()) {
      await source.close()
      source = await openPdf(size, input, signal, primaryRuntime)
      if (source.count !== count) throw new MediaArgumentError('The PDF changed during reading. Please reopen it.')
    }
    let result = await source.extract(indexes)
    signal.throwIfAborted()
    if (result instanceof Uint8Array) {
      try {
        await verifyPdfSelection(result, indexes.length, signal)
      } catch (_invalidExport) {
        // Retry smaller selections. Never substitute source bytes for a failed export.
        signal.throwIfAborted()
        result = 'invalid_export'
      }
    }
    if (result instanceof Uint8Array) {
      yield { indexes, bytes: result }
    } else if (indexes.length === 1) {
      yield { indexes, reason: result }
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
