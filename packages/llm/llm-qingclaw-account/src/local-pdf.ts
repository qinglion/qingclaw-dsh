/** Local PDF text extraction for the QingClaw account document tool. @module */
import { HarnessError } from '@deepseek-ai/dsh-llm'
import type { OcrRun } from './ocr-run.ts'
import { fileURLToPath } from 'node:url'
import type { PDFDocumentProxy, PDFPageProxy } from 'pdfjs-dist'
import { MediaArgumentError } from './media.ts'

/** Text and recognition status for one source page. */
export interface LocalPdfPage {
  readonly text: string
  readonly needsOcr: boolean
  readonly uncheckedImages?: true
  /** A rendered annotation or form shows text whose appearance could not be read. */
  readonly uncheckedAnnotationText?: true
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

/** A catalog attachment would be copied into every selected PDF. */
export class PdfCatalogAttachmentError extends MediaArgumentError {}

/** An exported selection contains a file annotation on at least one of its pages. */
export class PdfPageAttachmentError extends MediaArgumentError {}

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
    type Operators = Awaited<ReturnType<PDFPageProxy['getOperatorList']>>
    // Page text excludes annotations. Read only text drawn by a displayed appearance,
    // never the raw field value, a password or a comment attached to a link or shape.
    const readAnnotations = async (page: PDFPageProxy, operators: Operators | undefined, body: string) => {
      const drawn = new Set<string>()
      const concealed = new Set<string>()
      let active: string | undefined
      const first = operators?.fnArray.indexOf(OPS.beginAnnotation) ?? -1
      for (let i = first; operators && i >= 0 && i < operators.fnArray.length; i++) {
        const op = operators.fnArray[i]
        if (op === OPS.beginAnnotation) {
          const args = operators.argsArray[i] as readonly unknown[] | null
          active = typeof args?.[0] === 'string' ? args[0] : undefined
        } else if (op === OPS.endAnnotation) active = undefined
        else if (active && op === OPS.showText) drawn.add(active)
        else if (active && op === OPS.setTextRenderingMode) {
          // PDF.js combines painted, invisible (3 Tr) and clip-only (7 Tr) text in textContent.
          const args = operators.argsArray[i] as readonly unknown[] | null
          if (args?.[0] === 3 || args?.[0] === 7) concealed.add(active)
        }
      }
      const annotations: readonly unknown[] = await page.getAnnotations()
      signal?.throwIfAborted()
      const lines = [body]
      const borders = new Set<string>()
      let unchecked = false
      for (const item of annotations) {
        if (!item || typeof item !== 'object' || !('id' in item) || typeof item.id !== 'string') continue
        // Some native renderers reconstruct a password field from its stored value.
        if ('password' in item && item.password) {
          unchecked = true
          continue
        }
        // Invisible, Hidden and NoView flags are not uniformly filtered by getAnnotations.
        if (('annotationFlags' in item && typeof item.annotationFlags === 'number' && (item.annotationFlags & (1 | 2 | 32)))
          || ('hidden' in item && item.hidden)) continue
        const kind = 'subtype' in item ? item.subtype : undefined
        if (kind === 'Square' || kind === 'Link') borders.add(item.id)
        const content: readonly unknown[] = 'textContent' in item && Array.isArray(item.textContent) ? item.textContent : []
        if (!drawn.has(item.id)) {
          // Without an appearance stream, a viewer may generate visible text from metadata.
          // Its presence warrants review, but its value is not a verified transcription.
          if (kind === 'FreeText' && content.some(line => typeof line === 'string' && line.trim())) unchecked = true
          if (kind === 'Widget' && 'fieldType' in item && (item.fieldType === 'Tx' || item.fieldType === 'Ch')
            && 'fieldValue' in item && item.fieldValue && (!Array.isArray(item.fieldValue) || item.fieldValue.length)) unchecked = true
          continue
        }
        if (concealed.has(item.id) || !content.every(line => typeof line === 'string')) continue
        const appearance = content.join('\n').trim()
        if (!appearance) continue
        lines.push(appearance)
        borders.add(item.id)
        drawn.delete(item.id)
      }
      return { text: lines.filter(Boolean).join('\n'), borders, unchecked: unchecked || drawn.size > 0 }
    }
    const readPage = async (page: PDFPageProxy): Promise<LocalPdfPage> => {
      const content = await page.getTextContent().catch(() => {
        signal?.throwIfAborted()
        return undefined
      })
      let text = content?.items.map(item => 'str' in item ? item.str + (item.hasEOL ? '\n' : '') : '').join('').trim() ?? ''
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
      let borders: Set<string> | undefined
      // On successfully parsed pages PDF.js leaves separateAnnots null for no annotations.
      // Missing hints, absent appearances and malformed pages still need inspection.
      if (!content || !operators || !('separateAnnots' in operators) || operators.separateAnnots !== null) {
        try {
          const annotations = await readAnnotations(page, operators, text)
          text = annotations.text
          if (annotations.unchecked) return { text, needsOcr: false, uncheckedAnnotationText: true }
          borders = annotations.borders
        } catch {
          signal?.throwIfAborted()
          return { text, needsOcr: false, uncheckedAnnotationText: true }
        }
      }
      if (!operators || !content) return { text, needsOcr: true }
      // Form text can label a small icon, but cannot stand in for body text
      // when checking vector outlines or an image that covers the page.
      const readableLabel = letters > 0 || /[\p{L}\p{N}]/u.test(text)
      let border = false
      for (const [index, op] of operators.fnArray.entries()) {
        // PDF.js declares operator arguments as any; each opcode below selects its PDF tuple.
        const args = operators.argsArray[index] as readonly unknown[] | null
        if (op === OPS.beginAnnotation) border = typeof args?.[0] === 'string' && borders?.has(args[0]) === true
        if (op === OPS.endAnnotation) border = false
        if (op === OPS.save || op === OPS.paintFormXObjectBegin) areaStack.push(area)
        if (op === OPS.restore || op === OPS.paintFormXObjectEnd) area = areaStack.pop() ?? 1
        const matrix = (op === OPS.transform ? args : op === OPS.paintFormXObjectBegin ? args?.[0] : null) as Transform | null
        if (matrix) area *= Math.abs(matrix[0] * matrix[3] - matrix[1] * matrix[2])
        if (images.has(op)) {
          hasImage = true
          if (!readableLabel || options.inspectImages) return { text, needsOcr: true }
          // Grouped images have several independent transforms packed into a single operation.
          if (op === OPS.paintImageXObjectRepeat || op === OPS.paintImageMaskXObjectRepeat
            || op === OPS.paintInlineImageXObjectGroup || op === OPS.paintImageMaskXObjectGroup) {
            imageArea = pageArea
          }
          imageArea += area
          if (imageArea >= pageArea / 4) break
        }
        if (!border && letters === 0 && (op === OPS.shadingFill || op === OPS.rawFillPath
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
        throw new HarnessError('Selected PDF page is outside the document.', 'PDF_PAGE_OUT_OF_RANGE')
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
    throw new HarnessError('Select at least one distinct, valid PDF page index.', 'PDF_INVALID_PAGE_SELECTION')
  }
  const selected = await withPdfDocument(bytes, signal, async (pdf) => {
    if (requested.some(index => index >= pdf.numPages)) throw new HarnessError('Selected PDF page is outside the document.', 'PDF_PAGE_OUT_OF_RANGE')
    // PDF.js copies the catalog's embedded files into any extracted PDF.
    if ((await pdf.getAttachments())?.size) throw new PdfCatalogAttachmentError('Cannot export selected pages of a PDF containing file attachments.')
    signal?.throwIfAborted()
    // PDF.js visits source pages in increasing order. pageIndices places them in the requested order.
    const pageIndices = requested.map((index, slot) => ({ index, slot })).sort((a, b) => a.index - b.index).map(row => row.slot)
    // The PDF.js worker may return null when its editor cannot serialize the selected pages.
    const result: unknown = await pdf.extractPages([{ document: null, includePages: requested, pageIndices }])
    if (!(result instanceof Uint8Array) || result.byteLength === 0) throw new HarnessError('The selected PDF pages could not be exported.', 'PDF_EXPORT_FAILED')
    return result
  })
  await verifyPdfSelection(selected, requested.length, signal)
  return selected
}

async function checkAttachments(pdf: PDFDocumentProxy, library: PdfJs): Promise<void> {
  // FileAttachment annotations need not appear in the catalog's EmbeddedFiles tree.
  const files: unknown = await pdf.getAnnotationsByType(new Set([library.AnnotationType.FILEATTACHMENT]), new Set())
  if (!Array.isArray(files)) throw new MediaArgumentError('Cannot verify that the PDF pages are free of file attachments.')
  if ((await pdf.getAttachments())?.size) throw new PdfCatalogAttachmentError('Cannot export PDF pages containing file attachments.')
  if (files.length) throw new PdfPageAttachmentError('Cannot export PDF pages containing file attachments.')
}

/**
 * Inspect a whole document before submission. Only an opening failure qualifies
 * for the unscoped damaged-file recovery path.
 * @param bytes - original, unselected PDF.
 * @param signal - cancels inspection.
 * @returns source page count, or undefined if the local parser could not open it.
 */
export async function wholePdfUploadCount(bytes: Uint8Array, signal?: AbortSignal): Promise<number | undefined> {
  const state = { opened: false }
  try {
    return await withPdfDocument(bytes, signal, async (pdf, library) => {
      state.opened = true
      await checkAttachments(pdf, library)
      return pdf.numPages
    })
  } catch (error) {
    signal?.throwIfAborted()
    if (state.opened || (error instanceof Error && error.name === 'AbortError')) throw error
    return undefined
  }
}

/**
 * Check the common single-scan selection without the desktop object reader.
 * @param bytes - serialized selection with a single image XObject.
 * @param signal - cancels inspection.
 * @returns whether a selected page draws the image.
 */
export async function drawsPdfImage(bytes: Uint8Array, signal?: AbortSignal): Promise<boolean> {
  return withPdfDocument(bytes, signal, async (pdf, { OPS }) => {
    for (let index = 1; index <= pdf.numPages; index++) {
      signal?.throwIfAborted()
      const page = await pdf.getPage(index)
      try {
        const ops = await page.getOperatorList()
        if (ops.fnArray.includes(OPS.paintImageXObject) || ops.fnArray.includes(OPS.paintImageXObjectRepeat)) return true
      } finally { page.cleanup() }
    }
    return false
  })
}

/**
 * Check the exported page count and reject embedded file annotations before recognition.
 * @param selected - serialized page subset.
 * @param count - number of authorized source pages.
 * @param signal - cancels verification when supplied.
 */
export async function verifyPdfSelection(selected: Uint8Array, count: number, signal?: AbortSignal): Promise<void> {
  await withPdfDocument(selected, signal, async (pdf, library) => {
    if (pdf.numPages !== count) throw new HarnessError('The exported PDF has an unexpected page count.', 'PDF_EXPORT_FAILED')
    await pdf.getPage(pdf.numPages)
    await checkAttachments(pdf, library)
  })
}
