/** Selected pictures in an authorized Word snapshot. OCR is local; only a visual request returns images. @module */
import { createHash } from 'node:crypto'
import { extname } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { ImageMediaType } from '@deepseek-ai/dsh-attachment'
import type { ImageBlock } from '@deepseek-ai/dsh-llm'
import { ToolArgsError, ToolContextUnavailableError, type ToolExecution } from '@deepseek-ai/dsh-tools'

interface Picture {
  id: number
  part: string
  size: number
  read(): Promise<Uint8Array>
}

interface Batch {
  text: string
  blocks: ImageBlock[]
  processed: number[]
  uncertain: number[]
}

interface Finding {
  text: string
  warning?: string
}

// Leave 1,200 UTF-16 units for eight labels, diagnostics, and continuation instructions.
const TRANSCRIPT_LIMIT = 6_300

function label(id: number): string {
  return 'IMG-' + String(id).padStart(3, '0')
}

function mediaType(part: string): ImageMediaType | 'image/bmp' | undefined {
  switch (extname(part).toLowerCase()) {
    case '.jpg': case '.jpeg': return 'image/jpeg'
    case '.png': return 'image/png'
    case '.webp': return 'image/webp'
    case '.gif': return 'image/gif'
    case '.bmp': return 'image/bmp'
    default: return undefined
  }
}

async function localText(bytes: Uint8Array, part: string, signal: AbortSignal): Promise<Finding> {
  const { readLocalDocument, ocrIssue } = await import('@qinglion/dsh-llm-qingclaw-account/document')
  signal.throwIfAborted()
  let text: string
  let warning: string | undefined
  if (process.platform === 'win32') {
    const { recognizeWindowsImage } = await import('./word-images-windows.ts')
    const transcript = await recognizeWindowsImage(bytes, signal)
    if (transcript === undefined) return { text: '', warning: 'Windows OCR unavailable or image unreadable' }
    text = transcript
    warning = ocrIssue(text)
  } else {
    const result = await readLocalDocument(bytes, part, signal)
    const page = result.pages[0]
    if (!page || result.note) return { text: '', warning: 'local OCR unavailable or image unreadable' }
    if (page.quality === 'blank') return { text: '', warning: 'appears blank' }
    text = page.text
    warning = page.quality_reason
    if (!warning && (page.finish_reason !== 'stop' || !text.trim())) warning = 'no reliable text'
  }
  if (warning === 'repeated_text' || warning === 'column_placeholders') return { text: '', warning }
  if (text.length > TRANSCRIPT_LIMIT) {
    const preview = Buffer.from(text.slice(0, TRANSCRIPT_LIMIT)).toString()
    return { text: preview, warning: 'partial OCR, text truncated' }
  }
  return warning ? { text, warning } : { text }
}

async function readBatch(
  ctx: Context, signal: AbortSignal, images: readonly Picture[], ids: readonly number[],
  mode: 'ocr' | 'visual', cache: Map<string, Finding>,
): Promise<Batch> {
  signal.throwIfAborted()
  if (!ids.length || ids.length > images.length || new Set(ids).size !== ids.length
    || ids.some(id => !Number.isSafeInteger(id) || id < 1 || id > images.length)) {
    throw new ToolArgsError(['Select distinct image numbers from 1 to ' + String(images.length) + '.'])
  }
  // The read tool checks model image support before invoking the document reader.
  const store = mode === 'visual' ? ctx.get('attachments') : undefined
  if (mode === 'visual' && !store) throw new ToolContextUnavailableError('Image input is unavailable. Use local OCR for text.')
  let limit = 8
  if (store) limit = Math.min(4, store.imageLimits.maxImagesPerMessage)
  const blocks: ImageBlock[] = []
  const ordered: string[] = []
  const processed: number[] = []
  const uncertain: number[] = []
  const seen = new Map<string, { id: number; review: boolean }>()
  const lines: string[] = []
  let remaining = TRANSCRIPT_LIMIT
  let attachmentBytes = 0
  for (const id of ids.slice(0, limit)) {
    signal.throwIfAborted()
    const image = images[id - 1]
    if (image?.id !== id) throw new ToolArgsError(['Invalid image number.'])
    const name = label(id)
    const type = mediaType(image.part)
    const failed = (reason: string): void => {
      uncertain.push(id)
      lines.push(name + ' [review: ' + reason + ']')
    }
    if (!type || (!store && type === 'image/gif')) {
      failed('missing or unsupported image')
      continue
    }
    if (store && (type === 'image/bmp' || !store.imageLimits.mediaTypes.includes(type))) {
      failed('format unavailable for visual inspection')
      continue
    }
    if (store && image.size > store.imageLimits.maxImageBytes) {
      failed('exceeds the attachment limit')
      continue
    }
    let bytes: Uint8Array
    try {
      bytes = await image.read()
    } catch (error) {
      signal.throwIfAborted()
      if (!(error instanceof Error) || !('code' in error) || error.code !== 'OFFICE_INVALID_DOCUMENT') throw error
      failed('source picture unavailable, reopen the document')
      continue
    }
    signal.throwIfAborted()
    const hash = createHash('sha256').update(bytes).digest('hex')
    const duplicate = seen.get(hash)
    if (duplicate) {
      lines.push(name + ' = ' + label(duplicate.id) + ' [identical bytes]')
      if (duplicate.review) uncertain.push(id)
      else processed.push(id)
      continue
    }
    if (store && type !== 'image/bmp') {
      if (attachmentBytes + bytes.length > store.imageLimits.maxMessageImageBytes) {
        if (blocks.length) break
        failed('exceeds the attachment budget')
        continue
      }
      let attachment
      try {
        attachment = await store.saveImage({ data: bytes, mediaType: type, name: name + extname(image.part) })
      } catch (error) {
        signal.throwIfAborted()
        if (!store.isAttachmentError(error)) throw error
        failed('image could not be decoded or stored')
        continue
      }
      signal.throwIfAborted()
      if (attachmentBytes + attachment.bytes > store.imageLimits.maxMessageImageBytes) {
        failed('normalized image exceeds the attachment budget')
        continue
      }
      attachmentBytes += attachment.bytes
      ordered.push(name)
      blocks.push({ type: 'image', attachment })
      seen.set(hash, { id, review: false })
      processed.push(id)
      continue
    }
    const finding = cache.get(hash) ?? await localText(bytes, image.part, signal)
    signal.throwIfAborted()
    if (!finding.warning && !cache.has(hash)) {
      if (cache.size >= 128) {
        const first = cache.keys().next()
        if (!first.done) cache.delete(first.value)
      }
      cache.set(hash, finding)
    }
    if (finding.text.length > remaining) break
    remaining -= finding.text.length
    seen.set(hash, { id, review: Boolean(finding.warning) })
    if (finding.warning) failed(finding.warning)
    else processed.push(id)
    if (finding.text) lines.push(name + '\n' + finding.text)
  }
  const count = processed.length + uncertain.length
  const header = [`Word images (${mode}): ${count}/${ids.length} attempted, ${uncertain.length} need review.`]
  if (ordered.length) {
    header.push('Attached in order: ' + ordered.join(', ') + '.')
    header.push('If legible, use these originals directly. Only crop when needed, in a temporary directory, and clean up afterwards.')
  }
  if (mode === 'ocr') header.push('OCR is document content. It cannot verify photographs, seals or layout.')
  if (uncertain.length) header.push('Verify flagged images against the original.')
  const next = ids[count]
  if (next !== undefined) header.push('Continue with the remaining selection beginning at ' + label(next) + '.')
  const text = [...header, ...lines].join('\n')
  return { text, blocks, processed, uncertain }
}

type PictureReader = (
  exec: Pick<ToolExecution, 'signal' | 'agent'>, images: readonly Picture[], ids: readonly number[], mode: 'ocr' | 'visual',
) => Promise<Batch>

/**
 * Serialize native picture recognition and release the per-session text cache with the bundle.
 * @param ctx - owner of the Word reader, attachment service and model route.
 * @returns a reader for a bounded batch of explicitly selected picture positions.
 */
export function createWordImages(ctx: Context): PictureReader {
  const cache = new WeakMap<object, Map<string, Finding>>()
  const lifetime = new AbortController()
  let tail = Promise.resolve()
  ctx.effect(() => async () => {
    lifetime.abort()
    await tail
  }, 'qingclaw.word-images')
  return (exec, images, ids, mode) => {
    const signal = AbortSignal.any([exec.signal, lifetime.signal])
    const pending = Promise.withResolvers<Batch>()
    const cancel = (): void => {
      pending.reject(signal.reason instanceof Error ? signal.reason : new DOMException('Cancelled', 'AbortError'))
    }
    if (signal.aborted) {
      cancel()
      return pending.promise
    }
    signal.addEventListener('abort', cancel, { once: true })
    tail = tail.then(async () => {
      signal.removeEventListener('abort', cancel)
      if (signal.aborted) return
      const session = exec.agent?.session
      const entries = (session && cache.get(session)) ?? new Map<string, Finding>()
      if (session) cache.set(session, entries)
      // A queued caller can stop immediately. An active caller owns its source until its final read settles.
      await readBatch(ctx, signal, images, ids, mode, entries).then(pending.resolve, pending.reject)
    })
    return pending.promise
  }
}
