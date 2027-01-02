/** Local video attachment preparation for the ordinary composer. */
import type { PromptContentPart } from '@deepseek-ai/dsh-api-session-controller/types'

/** Identify video uploads even when the desktop bridge omits the MIME type.
 * @param file - original dropped file.
 * @returns whether the browser should stage a video rather than paste a path.
 */
export function isVideoFile(file: File): boolean {
  return file.type.startsWith('video/') || /\.(?:mp4|mov|webm|m4v|mkv|avi|mpeg|mpg|3gp)$/iu.test(file.name)
}

/** Select one strategy for the submission so a mixed batch cannot exceed native limits.
 * @param files - all video drafts in the current message.
 * @param inputs - authoritative capabilities of the selected model.
 * @returns a local action, including explicit refusal for text-only models.
 */
export function videoRoute(files: readonly File[], inputs: readonly string[]) {
  if (!inputs.includes('image')) return 'unsupported'
  return inputs.includes('video') && files.length <= 4
    && files.every(file => /\.mp4$/iu.test(file.name))
    && files.reduce((total, file) => total + file.size, 0) <= 16 * 1024 * 1024
    ? 'native' : 'frames'
}

function decode(video: HTMLVideoElement, event: 'loadeddata' | 'seeked', start: () => void, signal: AbortSignal) {
  signal.throwIfAborted()
  return new Promise<void>((resolve, reject) => {
    const clean = () => {
      video.removeEventListener(event, done)
      video.removeEventListener('error', failed)
      signal.removeEventListener('abort', failed)
    }
    const done = () => { clean(); resolve() }
    const failed = () => { clean(); reject(signal.reason ?? new Error('video decode failed')) }
    video.addEventListener(event, done)
    video.addEventListener('error', failed)
    signal.addEventListener('abort', failed)
    try { start() } catch (error) { clean(); reject(error) }
  })
}

/** Sample a bounded sequence locally. Only time labels and JPEGs enter the prompt.
 * @param file - the browser-owned file, never a user-supplied path or URL.
 * @param count - remaining per-clip sample allowance.
 * @param cancel - caller cancellation, combined with a decoder timeout.
 * @returns strictly chronological samples, without audio or claims of full coverage.
 */
export async function videoFrames(file: File, count: number, cancel?: AbortSignal): Promise<PromptContentPart[]> {
  const timeout = AbortSignal.timeout(30_000)
  const signal = cancel ? AbortSignal.any([timeout, cancel]) : timeout
  const video = document.createElement('video')
  const canvas = document.createElement('canvas')
  const url = URL.createObjectURL(file)
  try {
    video.muted = true
    video.preload = 'auto'
    await decode(video, 'loadeddata', () => { video.src = url }, signal)
    const { duration, videoWidth, videoHeight } = video
    if (!Number.isFinite(duration) || duration <= 0 || !videoWidth || !videoHeight) throw new Error('invalid clip')
    const scale = Math.min(1, 960 / Math.max(videoWidth, videoHeight))
    canvas.width = Math.max(1, Math.round(videoWidth * scale))
    canvas.height = Math.max(1, Math.round(videoHeight * scale))
    const ctx = canvas.getContext('2d')
    if (!ctx) throw new Error('canvas unavailable')
    const total = Math.min(count, Math.max(1, Math.ceil(duration * 2)))
    const content: PromptContentPart[] = [{
      type: 'text', text: '[Video ' + JSON.stringify(file.name) + ', ' + duration.toFixed(2)
        + 's. Sampled images only, no audio. Events between frames may be missing.]',
    }]
    for (let i = 0; i < total; i++) {
      const seconds = duration * (i + 0.5) / total
      await decode(video, 'seeked', () => { video.currentTime = seconds }, signal)
      signal.throwIfAborted()
      ctx.drawImage(video, 0, 0, canvas.width, canvas.height)
      const encoded = canvas.toDataURL('image/jpeg', 0.8)
      if (!encoded.startsWith('data:image/jpeg;base64,') || encoded.length > 1024 * 1024) throw new Error('invalid sample')
      content.push({ type: 'text', text: '[t=' + seconds.toFixed(2) + 's]' },
        { type: 'image', mediaType: 'image/jpeg', data: encoded.slice('data:image/jpeg;base64,'.length), name: 'frame-' + (i + 1) + '.jpg' })
    }
    return content
  } finally {
    video.removeAttribute('src')
    video.load()
    URL.revokeObjectURL(url)
  }
}
