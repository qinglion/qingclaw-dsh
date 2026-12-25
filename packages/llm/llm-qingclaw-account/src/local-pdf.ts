/** Local PDF text extraction for the QingClaw account document tool. @module */
import type { OcrRun } from './ocr-run.ts'
import { fileURLToPath } from 'node:url'
import type { PDFDocumentProxy, PDFPageProxy } from 'pdfjs-dist'
import { MediaArgumentError } from './media.ts'

/** Text and recognition status for one source page. */
export interface LocalPdfPage {
  readonly text: string
  readonly needsOcr: boolean
  readonly uncheckedImages?: true
}

/** Page selection is zero-based. Omit it to read every page. */
export interface LocalReadOptions {
  readonly run?: OcrRun
  readonly quality?: 'fast' | 'accurate'
  readonly indexes?: readonly number[]
  /** Also inspect small graphics and images behind substantial text layers. */
  readonly inspectImages?: boolean
}

type PdfJs = typeof import('pdfjs-dist/legacy/build/pdf.mjs')

/** Own the PDF.js task and release it on normal completion, cancellation or parser failure. */
async function withPdfDocument<T>(
  bytes: Uint8Array,
  signal: AbortSignal | undefined,
  use: (document: PDFDocumentProxy, library: PdfJs) => Promise<T>,
): Promise<T> {
  signal?.throwIfAborted()
  const library = await import('pdfjs-dist/legacy/build/pdf.mjs')
  signal?.throwIfAborted()
  const root = import.meta.resolve('pdfjs-dist/package.json')
  const assetPath = (directory: string): string => fileURLToPath(new URL(directory, root)) + '/'
  const loading = library.getDocument({
    data: new Uint8Array(bytes),
    cMapUrl: assetPath('cmaps'),
    standardFontDataUrl: assetPath('standard_fonts'),
    wasmUrl: assetPath('wasm'),
    useWorkerFetch: false,
    stopAtErrors: true,
    maxImageSize: 32 * 1024 * 1024,
  })
  let disposal: Promise<void> | undefined
  const destroy = (): Promise<void> => disposal ??= loading.destroy()
  const onAbort = (): void => { void destroy().catch(() => {}) }
  signal?.addEventListener('abort', onAbort, { once: true })

  try {
    const pdf = await loading.promise
    signal?.throwIfAborted()
    const value = await use(pdf, library)
    signal?.throwIfAborted()
    return value
  } catch (error) {
    signal?.throwIfAborted()
    throw error
  } finally {
    signal?.removeEventListener('abort', onAbort)
    await destroy()
  }
}

/**
 * Read the source PDF's page count without parsing page content.
 * @param bytes - PDF bytes authorized by the caller.
 * @param signal - cancels loading when supplied.
 * @returns the number of original pages.
 */
export async function pdfPageCount(bytes: Uint8Array, signal?: AbortSignal): Promise<number> {
  return withPdfDocument(bytes, signal, pdf => Promise.resolve(pdf.numPages))
}

/**
 * Read embedded text in page order, preserving blank pages and flagging graphics that may need OCR.
 * @param bytes - PDF bytes owned by the caller, including subarrays and Node Buffers.
 * @param signal - cancels loading or page extraction.
 * @param options - optional selection of source pages and embedded images to inspect.
 * @returns one result per requested page, including pages with no embedded text.
 */
export async function readPdfText(
  bytes: Uint8Array, signal?: AbortSignal, options: LocalReadOptions = {},
): Promise<LocalPdfPage[]> {
  return withPdfDocument(bytes, signal, async (pdf, { OPS }) => {
    // PDF.js combines painted paths into constructPath and can batch repeated image operations.
    const images = new Set([OPS.paintImageXObject, OPS.paintInlineImageXObject, OPS.paintImageMaskXObject,
      OPS.paintImageXObjectRepeat, OPS.paintImageMaskXObjectRepeat, OPS.paintInlineImageXObjectGroup,
      OPS.paintImageMaskXObjectGroup, OPS.paintSolidColorImageMask])
    const readPage = async (page: PDFPageProxy): Promise<LocalPdfPage> => {
      const content = await page.getTextContent()
      const text = content.items.map(item => 'str' in item ? item.str + (item.hasEOL ? '\n' : '') : '').join('').trim()
      const letters = text.replace(/[^\p{L}\p{N}]/gu, '').length
      signal?.throwIfAborted()
      // In PDF graphics space the image spans a unit square. Track its painted area
      // so a small logo beside a title does not force that page through recognition.
      const viewport = page.getViewport({ scale: 1 })
      const pageArea = viewport.width * viewport.height / page.userUnit ** 2
      type Transform = readonly [number, number, number, number, number, number]
      const areaStack: number[] = []
      let area = 1
      let imageArea = 0
      let hasImage = false
      // In particular, a high-resolution scan may exceed the image decoder's pixel limit.
      // Retain the text we already extracted and let the local OCR stage inspect this page.
      const operators = await page.getOperatorList().catch(() => {
        signal?.throwIfAborted()
        return undefined
      })
      if (!operators) return { text, needsOcr: true }
      for (const [index, op] of operators.fnArray.entries()) {
        // PDF.js declares operator arguments as any; each opcode below selects its PDF tuple.
        const args = operators.argsArray[index] as readonly unknown[] | null
        if (op === OPS.save || op === OPS.paintFormXObjectBegin) areaStack.push(area)
        if (op === OPS.restore || op === OPS.paintFormXObjectEnd) area = areaStack.pop() ?? 1
        const matrix = (op === OPS.transform ? args : op === OPS.paintFormXObjectBegin ? args?.[0] : null) as Transform | null
        if (matrix) area *= Math.abs(matrix[0] * matrix[3] - matrix[1] * matrix[2])
        if (images.has(op)) {
          hasImage = true
          if (letters === 0 || options.inspectImages) return { text, needsOcr: true }
          // Grouped images have several independent transforms packed into a single operation.
          if (op === OPS.paintImageXObjectRepeat || op === OPS.paintImageMaskXObjectRepeat
            || op === OPS.paintInlineImageXObjectGroup || op === OPS.paintImageMaskXObjectGroup) {
            imageArea = pageArea
          }
          imageArea += area
          if (imageArea >= pageArea / 4) break
        }
        if (letters === 0 && (op === OPS.shadingFill || op === OPS.rawFillPath
          || (op === OPS.constructPath && args?.[0] !== OPS.endPath))) return { text, needsOcr: true }
      }
      if (!hasImage) return { text, needsOcr: false }
      if (imageArea >= pageArea / 4) {
        // Running headers and footers can be long. Only defer a large background image
        // when the text layer also spans at least three of the four interior page bands.
        const bands = new Set<number>()
        for (const item of content.items) {
          if (!('str' in item) || !/[\p{L}\p{N}]/u.test(item.str)) continue
          // The baseline origin is in slots 4 and 5 of the PDF text transform.
          const [, y] = viewport.convertToViewportPoint(Number(item.transform[4]), Number(item.transform[5])) as [number, number]
          const band = Math.floor(y * 6 / viewport.height)
          if (band > 0 && band < 5) bands.add(band)
        }
        if (letters <= 40 || bands.size < 3) return { text, needsOcr: true }
      }
      return { text, needsOcr: false, uncheckedImages: true }
    }
    const pages: LocalPdfPage[] = []
    const count = options.indexes?.length ?? pdf.numPages
    for (let slot = 0; slot < count; slot++) {
      const pageNumber = (options.indexes?.[slot] ?? slot) + 1
      if (!Number.isSafeInteger(pageNumber) || pageNumber < 1 || pageNumber > pdf.numPages) {
        throw new Error('Selected PDF page is outside the document.')
      }
      signal?.throwIfAborted()
      let page: PDFPageProxy | undefined
      try {
        page = await pdf.getPage(pageNumber)
        pages.push(await readPage(page))
      } catch {
        signal?.throwIfAborted()
        pages.push({ text: '', needsOcr: true })
      } finally { page?.cleanup() }
    }
    return pages
  })
}

/**
 * Build a new PDF containing the requested source pages in the caller's order.
 * @param bytes - source PDF read from the current session.
 * @param indexes - distinct zero-based source page indexes.
 * @param signal - cancels loading, extraction or verification.
 * @returns PDF bytes whose page tree contains only the selected pages.
 */
export async function selectPdfPages(bytes: Uint8Array, indexes: readonly number[], signal?: AbortSignal): Promise<Uint8Array> {
  signal?.throwIfAborted()
  // PDF.js treats an empty includePages as “include everything”.
  const requested = Array.from(indexes)
  if (!requested.length || new Set(requested).size !== requested.length
    || requested.some(index => !Number.isSafeInteger(index) || index < 0)) {
    throw new Error('Select at least one distinct, valid PDF page index.')
  }
  const selected = await withPdfDocument(bytes, signal, async (pdf) => {
    if (requested.some(index => index >= pdf.numPages)) throw new Error('Selected PDF page is outside the document.')
    // PDF.js copies the catalog's embedded files into any extracted PDF.
    if ((await pdf.getAttachments())?.size) throw new Error('Cannot export selected pages of a PDF containing file attachments.')
    signal?.throwIfAborted()
    // PDF.js visits source pages in increasing order. pageIndices places them in the requested order.
    const pageIndices = requested.map((index, slot) => ({ index, slot })).sort((a, b) => a.index - b.index).map(row => row.slot)
    // The PDF.js worker may return null when its editor cannot serialize the selected pages.
    const result: unknown = await pdf.extractPages([{ document: null, includePages: requested, pageIndices }])
    if (!(result instanceof Uint8Array) || result.byteLength === 0) throw new Error('The selected PDF pages could not be exported.')
    return result
  })
  await verifyPdfSelection(selected, requested.length, signal)
  return selected
}

/**
 * Check the exported page count and reject embedded file annotations before recognition.
 * @param selected - serialized page subset.
 * @param count - number of authorized source pages.
 * @param signal - cancels verification when supplied.
 */
export async function verifyPdfSelection(selected: Uint8Array, count: number, signal?: AbortSignal): Promise<void> {
  await withPdfDocument(selected, signal, async (pdf, library) => {
    if (pdf.numPages !== count) throw new Error('The exported PDF has an unexpected page count.')
    await pdf.getPage(pdf.numPages)
    // FileAttachment annotations need not appear in the catalog's EmbeddedFiles tree.
    const files: unknown = await pdf.getAnnotationsByType(new Set([library.AnnotationType.FILEATTACHMENT]), new Set())
    if (!Array.isArray(files) || files.length) {
      throw new MediaArgumentError('Cannot verify that the exported PDF pages are free of file attachments.')
    }
  })
}
