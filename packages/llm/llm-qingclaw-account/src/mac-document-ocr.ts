/** macOS Vision OCR on authorized document bytes, with PDFKit rendering selected pages. @module */
import { execFile } from 'node:child_process'
import { statfs } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { createInterface } from 'node:readline'
import { HarnessError } from '@deepseek-ai/dsh-llm'

const RECOGNITION_FAILURE = 'Vision could not recognize the page.'
const PROBE_STARTED = 'qingclaw-vision-probe-start'
const PROBE_REJECTED = 'qingclaw-vision-probe-rejected'
const PROBE_READY = 'qingclaw-vision-probe-ready'
const PROBE_FAILURE = 'Vision failed the Chinese text and number test.'
// The native compiler can keep working after its client exits. Don't queue
// another default-model compilation for every image in a Word document.
const COMPILER_COOLDOWN_MS = 120_000
let defaultProbeStalledAt: number | undefined
const BATCH_SIZE = 8
const OUTPUT_LIMIT = 16 * 1024 * 1024

/** Vision returns a transcript and the lowest line confidence, or a page with no recognized text. */
interface MacOcrPage {
  readonly text: string
  readonly confidence?: number
  readonly revision?: number
  readonly blank?: boolean
}

// The executable and script are fixed. Binary data arrives on stdin and page indexes are numeric argv.
const visionScript = String.raw`
ObjC.import('AppKit')
ObjC.import('CoreImage')
ObjC.import('CoreGraphics')
ObjC.import('PDFKit')
ObjC.import('Vision')

function isWhite(image) {
  // Use all RGB channels. A faint gray figure on white must remain eligible for review.
  const extent = $.CIVector.vectorWithCGRect(image.extent)
  const min = image.imageByApplyingFilterWithInputParameters('CIAreaMinimum', $({ inputExtent: extent }))
  const context = $.CIContext.contextWithOptions($({}))
  const pixel = $.NSMutableData.dataWithLength(4)
  context.renderToBitmapRowBytesBoundsFormatColorSpace(min, pixel.mutableBytes, 4, $.CGRectMake(0, 0, 1, 1),
    $.kCIFormatRGBA8, $.CGColorSpaceCreateDeviceRGB())
  return ObjC.unwrap(pixel.base64EncodedStringWithOptions(0)) === '/////w==' // RGBA [255, 255, 255, 255]
}

// A batch runs sequentially in its own process. Initialize Vision only for nonblank pages.
let request
let preferRevision2 = false
let standaloneImage = false
let maxEdge
function makeRequest() {
  const next = $.VNRecognizeTextRequest.alloc.init
  if (preferRevision2 && $.VNRecognizeTextRequest.supportedRevisions.containsIndex(2)) next.revision = 2
  next.usesCPUOnly = true
  next.recognitionLevel = 0 // VNRequestTextRecognitionLevelAccurate
  next.recognitionLanguages = $(['zh-Hans', 'zh-Hant', 'en-US'])
  next.usesLanguageCorrection = true
  return next
}

function recognizePixels(image) {
  if (!request) request = makeRequest()
  const handler = $.VNImageRequestHandler.alloc.initWithCIImageOptions(image, $({}))
  if (!handler.performRequestsError($([request]), null)) {
    // Distinguish a failed calibration request from a successful but inaccurate transcript.
    if (!checked && standaloneImage && Number(request.revision) === 2) console.log(${JSON.stringify(PROBE_REJECTED)})
    // Switching models inside a failed image worker may retain an unusable
    // Vision runtime. Let the parent restart it with a fresh self-test.
    if (!checked || standaloneImage) throw Error(${JSON.stringify(RECOGNITION_FAILURE)})
    // Some Vision models can fail to compile even with usesCPUOnly. Retry once
    // on the older Chinese/English model and keep it for subsequent pages.
    if (Number(request.revision) <= 2 || !$.VNRecognizeTextRequest.supportedRevisions.containsIndex(2)) {
      throw Error(${JSON.stringify(RECOGNITION_FAILURE)})
    }
    preferRevision2 = true
    request = makeRequest()
    if (!handler.performRequestsError($([request]), null)) throw Error(${JSON.stringify(RECOGNITION_FAILURE)})
  }
  const lines = []
  let confidence = 1
  const observations = request.results
  for (let i = 0; i < observations.count; ++i) {
    const candidates = observations.objectAtIndex(i).topCandidates(1)
    if (!candidates.count) continue
    const candidate = candidates.firstObject
    lines.push(ObjC.unwrap(candidate.string))
    confidence = Math.min(confidence, candidate.confidence)
  }
  return lines.length ? { text: lines.join('\n'), confidence, revision: Number(request.revision) } : { text: '' }
}

// The same request and revision must read Chinese and digits before processing a scan.
let checked = false
function probeEngine() {
  const generator = $.CIFilter.filterWithName('CITextImageGenerator')
  generator.setDefaults
  generator.setValueForKey($('中文合同 7316'), 'inputText')
  generator.setValueForKey($('PingFangSC-Regular'), 'inputFontName')
  generator.setValueForKey($(48), 'inputFontSize')
  const ink = generator.outputImage
  const paper = $.CIImage.imageWithColor($.CIColor.colorWithRedGreenBlueAlpha(1, 1, 1, 1))
    .imageByCroppingToRect($.CGRectInset(ink.extent, -30, -30))
  return recognizePixels(ink.imageByCompositingOverImage(paper)).text.replace(/\s/g, '')
}

function recognize(image) {
  if (image.isNil()) throw Error('The image could not be decoded.')
  const size = image.extent.size
  const edge = Math.max(size.width, size.height)
  if (!Number.isFinite(edge) || Math.min(size.width, size.height) <= 0) throw Error('Invalid image dimensions.')
  const scale = Math.min(1, maxEdge / edge)
  // Require fully opaque white pixels before any resampling. In particular,
  // don't mistake white lettering on a transparent background for an empty page.
  if (scale === 1 && isWhite(image)) return { text: '', blank: true }
  const scaled = image.imageByApplyingTransform($.CGAffineTransformMakeScale(scale, scale))
  // A solid background gives Vision the same pixels a reader sees when viewing transparent artwork.
  function flatten(shade) {
    const color = $.CIColor.colorWithRedGreenBlueAlpha(shade, shade, shade, 1)
    const background = $.CIImage.imageWithColor(color).imageByCroppingToRect(scaled.extent)
    return scaled.imageByCompositingOverImage(background)
  }
  const light = scaled.isOpaque ? scaled : flatten(1)
  if (!checked) {
    const canRestart = $.VNRecognizeTextRequest.supportedRevisions.containsIndex(2)
    if (canRestart) console.log(${JSON.stringify(PROBE_STARTED)})
    if (probeEngine() !== '中文合同7316') throw Error(${JSON.stringify(PROBE_FAILURE)})
    checked = true
    if (canRestart) console.log(${JSON.stringify(PROBE_READY)})
  }
  const first = recognizePixels(light)
  if (first.text) return first
  return scaled.isOpaque ? first : recognizePixels(flatten(0))
}

function run(args) {
  const data = $.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile
  const indexes = JSON.parse(args[1])
  maxEdge = Number(args[2])
  preferRevision2 = args[3] === '2'
  if (args[0] === 'image') {
    standaloneImage = true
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
    const scale = Math.min(3, maxEdge / Math.max(width, height))
    const pixels = $.NSMakeSize(Math.max(1, Math.round(width * scale)), Math.max(1, Math.round(height * scale)))
    const thumbnail = page.thumbnailOfSizeForBox(pixels, cropBox)
    if (thumbnail.isNil()) throw Error('The PDF page could not be rendered.')
    return recognize($.CIImage.imageWithData(thumbnail.TIFFRepresentation))
  }
  const pages = indexes.map(index => {
    try { return readPage(index) } catch (error) {
      // Retry an engine that cannot even read the calibration image. Once
      // calibrated, preserve every usable page around a page-level failure.
      if (!checked && (error.message === ${JSON.stringify(PROBE_FAILURE)}
        || error.message === ${JSON.stringify(RECOGNITION_FAILURE)})) throw error
      return null
    }
  })
  return JSON.stringify(pages)
}
`

class OcrOutputLimitError extends HarnessError {
  constructor() { super('Local OCR exceeded its output limit.', 'OCR_OUTPUT_LIMIT') }
}

// On a nearly full volume Vision's default model can exhaust temporary space
// while compiling. This is a preference only: failure to probe must not block OCR.
async function preferredRevision(): Promise<'2' | 'default'> {
  if (defaultProbeStalledAt !== undefined) {
    const elapsed = performance.now() - defaultProbeStalledAt
    if (elapsed >= 0 && elapsed < COMPILER_COOLDOWN_MS) return '2'
    defaultProbeStalledAt = undefined
  }
  let volume
  try {
    volume = await statfs(tmpdir())
  } catch (_unavailableVolume) {
    return 'default'
  }
  return volume.bavail * volume.bsize < 4 * 1024 ** 3 ? '2' : 'default'
}

function runBatch(
  bytes: Uint8Array,
  indexes: readonly number[],
  kind: 'pdf' | 'image',
  outputLimit: number,
  maxEdge: number,
  revision: '2' | 'default',
  signal?: AbortSignal,
  timeout = 60_000 + indexes.length * 30_000,
  allowProbeRestart = true,
): Promise<string> {
  const useDefault = revision === 'default'
  const started = performance.now()
  return new Promise((resolve, reject) => {
    let probeTimer: ReturnType<typeof setTimeout> | undefined
    let stalled = false
    let inputFailure: Error | undefined
    const child = execFile('/usr/bin/osascript', ['-l', 'JavaScript', '-e', visionScript, kind, JSON.stringify(indexes), String(maxEdge), revision], {
      encoding: 'utf8',
      timeout,
      killSignal: 'SIGKILL',
      maxBuffer: outputLimit,
      signal,
    }, (error, stdout, stderr) => {
      clearTimeout(probeTimer)
      if (!error) {
        resolve(stdout)
      } else if (signal?.aborted) {
        reject(signal.reason instanceof Error ? signal.reason : error)
      } else if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
        reject(new OcrOutputLimitError())
      } else if (inputFailure && error.signal === 'SIGKILL') {
        reject(new HarnessError('macOS local OCR could not read its input.', 'OCR_FAILED', { cause: inputFailure }))
      } else {
        // Never repeat decode errors, cancellations or malformed responses.
        const remaining = Math.floor(timeout - (performance.now() - started))
        if (stalled && useDefault) defaultProbeStalledAt = performance.now()
        // A calibrated image worker may fail in Vision even when its model
        // passed the self-test. A fresh worker shares the original deadline.
        const recognitionFailed = stderr.includes(RECOGNITION_FAILURE)
        const failedDefault = useDefault && (stderr.includes(PROBE_FAILURE) || recognitionFailed)
        const rejectedProbe = stderr.includes(PROBE_STARTED) && stderr.includes(PROBE_REJECTED)
        const failedImage = !useDefault && allowProbeRestart && kind === 'image' && indexes.length === 1
          && !error.killed && recognitionFailed && (stderr.includes(PROBE_READY) || rejectedProbe)
        if (remaining > 0 && (stalled || failedDefault || failedImage)) {
          resolve(runBatch(bytes, indexes, kind, outputLimit, maxEdge, '2', signal, remaining, useDefault))
          return
        }
        // A successful kill request can race a natural exit. Preserve the actual exit diagnostic.
        if (error.killed && !inputFailure) {
          reject(new HarnessError('Local OCR timed out.', 'OCR_TIMEOUT', { cause: error }))
          return
        }
        const detail = stderr.trim().slice(0, 512) || error.signal || error.code || 'system service unavailable'
        reject(new HarnessError(`macOS local OCR failed: ${detail}`, 'OCR_FAILED', { cause: error }))
      }
    })
    // Bound only Vision's fixed self-test, never decoding or real page work.
    // JXA console.log goes to stderr, separately from the JSON transcript.
    if (allowProbeRestart && child.stderr) {
      const lines = createInterface({ input: child.stderr })
      lines.on('line', (line) => {
        if (line === PROBE_STARTED) {
          probeTimer = setTimeout(() => { stalled = child.kill('SIGKILL') }, useDefault ? 8000 : 20_000)
        } else if (line === PROBE_READY) clearTimeout(probeTimer)
      })
    }
    // A system decoder that exits early may close its input while a write is pending.
    child.stdin?.on('error', (error) => {
      if (child.killed || child.exitCode !== null || child.signalCode !== null) return
      if (child.kill('SIGKILL')) inputFailure = error
    })
    child.stdin?.end(bytes)
  })
}

function isPage(value: unknown): value is MacOcrPage {
  if (typeof value !== 'object' || value === null || !('text' in value) || typeof value.text !== 'string') return false
  if ('revision' in value && (typeof value.revision !== 'number' || !Number.isSafeInteger(value.revision) || value.revision < 1)) return false
  if (value.text === '') return !('confidence' in value) && (!('blank' in value) || value.blank === true)
  return !('blank' in value) && 'confidence' in value && typeof value.confidence === 'number'
    && value.confidence >= 0 && value.confidence <= 1
}

/**
 * Recognize selected pages locally on macOS without storing the document on disk.
 * @param bytes - File contents already read under the session's filesystem policy.
 * @param pageIndexes - Zero-based pages in the desired output order. Images have a single page.
 * @param kind - The container type of the supplied data.
 * @param signal - Cancels recognition and terminates the running system process.
 * @param options - maximum recognition edge in pixels (512–4096). Defaults to 3200.
 * @returns One observation per selected page. Failed pages are null in a partial result.
 * Throws when every selected page failed.
 */
export async function recognizeMacPages(
  bytes: Uint8Array,
  pageIndexes: readonly number[],
  kind: 'pdf' | 'image',
  signal?: AbortSignal,
  options: { maxEdge?: number } = {},
): Promise<(MacOcrPage | null)[]> {
  signal?.throwIfAborted()
  const maxEdge = options.maxEdge ?? 3200
  if (!Number.isSafeInteger(maxEdge) || maxEdge < 512 || maxEdge > 4096) {
    throw new HarnessError('Invalid OCR edge length.', 'OCR_INVALID_REQUEST')
  }
  if (process.platform !== 'darwin') throw new HarnessError('Apple Vision OCR requires macOS.', 'OCR_UNAVAILABLE')
  if (pageIndexes.some(index => !Number.isSafeInteger(index) || index < 0 || (kind === 'image' && index !== 0))) {
    throw new HarnessError('Invalid local OCR page index.', 'OCR_INVALID_REQUEST')
  }

  const pages: (MacOcrPage | null)[] = []
  let lastFailure: Error | undefined
  let remainingOutput = OUTPUT_LIMIT
  let revision = await preferredRevision()
  // Releasing the native process between batches also releases Vision and PDFKit's image caches.
  for (let start = 0; start < pageIndexes.length; start += BATCH_SIZE) {
    signal?.throwIfAborted()
    if (remainingOutput <= 0) throw new OcrOutputLimitError()
    const indexes = pageIndexes.slice(start, start + BATCH_SIZE)
    try {
      const stdout = await runBatch(bytes, indexes, kind, remainingOutput, maxEdge, revision, signal)
      remainingOutput -= Buffer.byteLength(stdout)
      let result: unknown
      try {
        result = JSON.parse(stdout)
      } catch (cause) {
        throw new HarnessError('macOS local OCR returned invalid JSON.', 'OCR_INVALID_RESPONSE', { cause })
      }
      if (!Array.isArray(result) || result.length !== indexes.length
        || !result.every((page: unknown) => page === null || isPage(page))) {
        throw new HarnessError('macOS local OCR returned incomplete page results.', 'OCR_INVALID_RESPONSE')
      }
      // Keep a successful fallback for this document. Each later batch
      // starts a new process and would otherwise retry the failed compiler.
      if (result.some((page: MacOcrPage | null) => page?.revision === 2)) revision = '2'
      pages.push(...result)
    } catch (error) {
      signal?.throwIfAborted()
      if (error instanceof OcrOutputLimitError) throw error
      lastFailure = error instanceof HarnessError ? error : new HarnessError('macOS local OCR failed.', 'OCR_FAILED', { cause: error })
      pages.push(...indexes.map(() => null))
    }
  }
  signal?.throwIfAborted()
  if (pages.length && pages.every(page => page === null)) {
    throw lastFailure ?? new HarnessError('Vision could not recognize the selected PDF pages.', 'OCR_FAILED')
  }
  return pages
}
