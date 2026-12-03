/** macOS Vision OCR on authorized document bytes, with PDFKit rendering selected pages. @module */
import { execFile } from 'node:child_process'

const BATCH_SIZE = 8
const OUTPUT_LIMIT = 16 * 1024 * 1024

// The executable and script are fixed. Binary data arrives on stdin and page indexes are numeric argv.
const visionScript = String.raw`
ObjC.import('AppKit')
ObjC.import('CoreImage')
ObjC.import('CoreGraphics')
ObjC.import('PDFKit')
ObjC.import('Vision')

function recognizePixels(image) {
  const handler = $.VNImageRequestHandler.alloc.initWithCIImageOptions(image, $({}))
  const request = $.VNRecognizeTextRequest.alloc.init
  request.usesCPUOnly = true // Also works in a headless session without GPU access.
  request.recognitionLevel = 0 // VNRequestTextRecognitionLevelAccurate
  request.recognitionLanguages = $(['zh-Hans', 'zh-Hant', 'en-US'])
  request.usesLanguageCorrection = true
  if (!handler.performRequestsError($([request]), null)) throw Error('Vision could not recognize the page.')
  const lines = []
  const observations = request.results
  for (let i = 0; i < observations.count; ++i) {
    const candidates = observations.objectAtIndex(i).topCandidates(1)
    if (candidates.count) lines.push(ObjC.unwrap(candidates.firstObject.string))
  }
  return lines.join('\n')
}

function recognize(image) {
  if (image.isNil()) throw Error('The image could not be decoded.')
  const size = image.extent.size
  const edge = Math.max(size.width, size.height)
  if (!Number.isFinite(edge) || Math.min(size.width, size.height) <= 0) throw Error('Invalid image dimensions.')
  const scale = Math.min(1, 3200 / edge)
  const scaled = image.imageByApplyingTransform($.CGAffineTransformMakeScale(scale, scale))
  if (scaled.isOpaque) return recognizePixels(scaled)
  // A solid background gives Vision the same pixels a reader sees when viewing transparent artwork.
  function flatten(shade) {
    const color = $.CIColor.colorWithRedGreenBlueAlpha(shade, shade, shade, 1)
    const background = $.CIImage.imageWithColor(color).imageByCroppingToRect(scaled.extent)
    return scaled.imageByCompositingOverImage(background)
  }
  return recognizePixels(flatten(1)) || recognizePixels(flatten(0))
}

function run(args) {
  const data = $.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile
  const indexes = JSON.parse(args[1])
  if (args[0] === 'image') {
    const options = $.NSMutableDictionary.alloc.init
    options.setObjectForKey($(true), $.kCIImageApplyOrientationProperty)
    const text = recognize($.CIImage.imageWithDataOptions(data, options))
    return JSON.stringify(indexes.map(() => text))
  }
  const document = $.PDFDocument.alloc.initWithData(data)
  if (document.isNil() || document.isLocked) throw Error('The PDF is unreadable or locked.')
  if (indexes.some(index => index >= document.pageCount)) throw Error('PDF page out of range.')
  function readPage(index) {
    const page = document.pageAtIndex(index)
    if (page.isNil()) throw Error('The PDF page could not be opened.')
    const cropBox = 1 // kPDFDisplayBoxCropBox
    const size = page.boundsForBox(cropBox).size
    const rotated = page.rotation % 180 !== 0
    const width = rotated ? size.height : size.width
    const height = rotated ? size.width : size.height
    if (!(width > 0 && height > 0)) throw Error('Invalid PDF page dimensions.')
    const scale = Math.min(3, 3200 / Math.max(width, height))
    const pixels = $.NSMakeSize(Math.max(1, Math.round(width * scale)), Math.max(1, Math.round(height * scale)))
    const thumbnail = page.thumbnailOfSizeForBox(pixels, cropBox)
    if (thumbnail.isNil()) throw Error('The PDF page could not be rendered.')
    return recognize($.CIImage.imageWithData(thumbnail.TIFFRepresentation))
  }
  const pages = indexes.map(index => {
    try { return readPage(index) } catch (_) { return null }
  })
  return JSON.stringify(pages)
}
`

class OcrOutputLimitError extends Error {
  constructor() { super('Local OCR exceeded its output limit.') }
}

function runBatch(
  bytes: Uint8Array,
  indexes: readonly number[],
  kind: 'pdf' | 'image',
  outputLimit: number,
  signal?: AbortSignal,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile('/usr/bin/osascript', ['-l', 'JavaScript', '-e', visionScript, kind, JSON.stringify(indexes)], {
      encoding: 'utf8',
      timeout: 60_000 + indexes.length * 30_000,
      killSignal: 'SIGKILL',
      maxBuffer: outputLimit,
      signal,
    }, (error, stdout, stderr) => {
      if (!error) {
        resolve(stdout)
      } else if (signal?.aborted) {
        reject(signal.reason instanceof Error ? signal.reason : error)
      } else if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
        reject(new OcrOutputLimitError())
      } else if (error.killed) {
        reject(new Error('Local OCR timed out.'))
      } else {
        const detail = stderr.trim().slice(0, 512) || error.signal || error.code || 'system service unavailable'
        reject(new Error(`macOS local OCR failed: ${detail}`))
      }
    })
    // A system decoder that exits early may close its input while a write is pending.
    child.stdin?.on('error', () => child.kill('SIGKILL'))
    child.stdin?.end(bytes)
  })
}

/**
 * Recognize selected pages locally on macOS without storing the document on disk.
 * @param bytes - File contents already read under the session's filesystem policy.
 * @param pageIndexes - Zero-based pages in the desired output order. Images have a single page.
 * @param kind - The container type of the supplied data.
 * @param signal - Cancels recognition and terminates the running system process.
 * @returns One transcript per selected page. Empty strings mark pages with no recognized text,
 * including failed pages in a partial result. Throws when every selected page failed.
 */
export async function recognizeMacPages(
  bytes: Uint8Array,
  pageIndexes: readonly number[],
  kind: 'pdf' | 'image',
  signal?: AbortSignal,
): Promise<string[]> {
  signal?.throwIfAborted()
  if (process.platform !== 'darwin') throw new Error('Apple Vision OCR requires macOS.')
  if (pageIndexes.some(index => !Number.isSafeInteger(index) || index < 0 || (kind === 'image' && index !== 0))) {
    throw new Error('Invalid local OCR page index.')
  }

  const pages: (string | null)[] = []
  let lastFailure: Error | undefined
  let remainingOutput = OUTPUT_LIMIT
  // Releasing the native process between batches also releases Vision and PDFKit's image caches.
  for (let start = 0; start < pageIndexes.length; start += BATCH_SIZE) {
    signal?.throwIfAborted()
    if (remainingOutput <= 0) throw new OcrOutputLimitError()
    const indexes = pageIndexes.slice(start, start + BATCH_SIZE)
    try {
      const stdout = await runBatch(bytes, indexes, kind, remainingOutput, signal)
      remainingOutput -= Buffer.byteLength(stdout)
      const result: unknown = JSON.parse(stdout)
      if (!Array.isArray(result) || result.length !== indexes.length
        || !result.every((text: unknown) => text === null || typeof text === 'string')) {
        throw new Error('macOS local OCR returned incomplete page results.')
      }
      pages.push(...result)
    } catch (error) {
      signal?.throwIfAborted()
      if (error instanceof OcrOutputLimitError) throw error
      lastFailure = error instanceof Error ? error : new Error('macOS local OCR failed.')
      pages.push(...indexes.map(() => null))
    }
  }
  signal?.throwIfAborted()
  if (pages.length && pages.every(text => text === null)) {
    throw lastFailure ?? new Error('Vision could not recognize the selected PDF pages.')
  }
  return pages.map(text => text ?? '')
}
