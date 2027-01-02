/** Local video attachment preparation for the ordinary composer. */
import type { VideoSamples, VideoSheet } from '@deepseek-ai/dsh-agent/types'

const VIDEO_NAME = /\.(?:mp4|mov|webm|m4v|mkv|avi|mpeg|mpg|3gp|video)$/iu

/** Identify video uploads even when the desktop bridge omits the MIME type.
 * @param file - original dropped file.
 * @returns whether the browser should stage a video rather than paste a path.
 */
export function isVideoFile(file: File): boolean {
  return file.type.startsWith('video/') || VIDEO_NAME.test(file.name)
}

/**
 * The durable file receipt only carries a name, not the browser MIME type.
 * @param file - source upload.
 * @returns a fallback suffix for MIME-only clips so the Host offers sampling.
 */
export function uploadName(file: File): string | undefined {
  if (isVideoFile(file) && !VIDEO_NAME.test(file.name)) return (file.name || 'clip') + '.video'
  return file.name || undefined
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

/**
 * Sample positions are computed from the entire requested range, so adjacent
 * sheets join without gaps or repeats. A page limits pixels, never the search.
 * @param duration - decoded clip length in seconds.
 * @param request - model-selected total, interval and zero-based offset.
 * @returns times in seconds for this page.
 */
export function sampleTimes(duration: number, request: VideoSamples): number[] {
  const { count, start, offset, end = duration } = request
  if (!Number.isSafeInteger(count) || count < 1 || !Number.isSafeInteger(offset) || offset < 0 || offset >= count
    || !Number.isFinite(duration) || !Number.isFinite(start) || !Number.isFinite(end)
    || start < 0 || start >= duration || end > duration || end < start || (end === start && count !== 1)) {
    throw new Error('Invalid sample range for a clip of ' + duration + ' seconds.')
  }
  return Array.from({ length: Math.min(30, count - offset) },
    (_, i) => start + (end - start) * ((offset + i + 0.5) / count))
}

/** Decode the browser-owned attachment with a deadline and always release the decoder. */
async function withClip<T>(file: File, cancel: AbortSignal | undefined, read: (clip: HTMLVideoElement, signal: AbortSignal) => Promise<T>) {
  const timeout = AbortSignal.timeout(45_000)
  const signal = cancel ? AbortSignal.any([timeout, cancel]) : timeout
  signal.throwIfAborted()
  const video = document.createElement('video')
  const url = URL.createObjectURL(file)
  try {
    video.muted = true
    video.preload = 'auto'
    await decode(video, 'loadeddata', () => { video.src = url }, signal)
    if (!Number.isFinite(video.duration) || video.duration <= 0 || !video.videoWidth || !video.videoHeight) throw new Error('invalid clip')
    return await read(video, signal)
  } finally {
    video.removeAttribute('src')
    video.load()
    URL.revokeObjectURL(url)
  }
}

/**
 * Check decodability before the composer releases its draft. No images are sent here.
 * @param file - local clip.
 * @param signal - cancellation of this submission.
 * @returns clip duration in seconds.
 */
export function checkVideo(file: File, signal?: AbortSignal): Promise<number> {
  return withClip(file, signal, async video => video.duration)
}

/**
 * Render one model-requested sheet from an existing File. The model cannot
 * supply a path, a URL or an executable. Single samples retain more detail.
 * @param file - submitted attachment in this conversation.
 * @param request - exact sample range and page.
 * @param cancel - cancellation of the tool call.
 * @returns one timestamped JPEG in row order and its sampling metadata.
 */
export function videoFrames(file: File, request: VideoSamples, cancel?: AbortSignal): Promise<VideoSheet> {
  return withClip(file, cancel, async (video, signal) => {
    const { duration, videoWidth, videoHeight } = video
    const times = sampleTimes(duration, request)
    const columns = Math.min(times.length, Math.max(1, Math.round(Math.sqrt(times.length * videoHeight / videoWidth * 1.4))))
    const rows = Math.ceil(times.length / columns)
    const scale = Math.min(1, 1920 / (columns * videoWidth), (1600 - rows * 26) / (rows * videoHeight))
    const width = Math.max(1, Math.floor(videoWidth * scale))
    const height = Math.max(1, Math.floor(videoHeight * scale))
    const cell = Math.max(width, 128)
    const canvas = document.createElement('canvas')
    canvas.width = cell * columns
    canvas.height = (height + 26) * rows
    const ctx = canvas.getContext('2d')
    if (!ctx) throw new Error('canvas unavailable')
    ctx.fillStyle = '#121418'
    ctx.fillRect(0, 0, canvas.width, canvas.height)
    ctx.font = '16px monospace'
    ctx.fillStyle = '#fff'
    for (const [index, seconds] of times.entries()) {
      if (video.currentTime !== seconds) await decode(video, 'seeked', () => { video.currentTime = seconds }, signal)
      signal.throwIfAborted()
      const x = index % columns * cell
      const y = Math.floor(index / columns) * (height + 26)
      ctx.drawImage(video, x + Math.floor((cell - width) / 2), y, width, height)
      ctx.fillText(seconds.toFixed(3) + 's', x + 6, y + height + 18, cell - 12)
    }
    for (const quality of [0.86, 0.72, 0.55, 0.36]) {
      const encoded = canvas.toDataURL('image/jpeg', quality)
      if (encoded.startsWith('data:image/jpeg;base64,') && encoded.length <= 2 * 1024 * 1024) {
        return { duration, times, jpeg: encoded.slice('data:image/jpeg;base64,'.length) }
      }
    }
    throw new Error('Could not encode the requested video sheet.')
  })
}
