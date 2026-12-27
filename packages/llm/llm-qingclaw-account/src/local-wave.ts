/** In-memory conversion from PCM16 RIFF files to bounded mono recordings for local speech recognition. */
import { Buffer } from 'node:buffer'
import type { FileSystem, FsTarget } from '@deepseek-ai/dsh-fs'
import { MediaArgumentError } from './media.ts'

const SAMPLE_RATE = 16_000
const HEADER = 44
// One minute at 16 kHz is well within the local worker's 4 MiB recording limit.
const SEGMENT = SAMPLE_RATE * 60

interface WaveLayout {
  readonly offset: number
  readonly frames: number
  readonly rate: number
  readonly channels: number
}

interface Pcm extends WaveLayout {
  readonly first: number
  readonly samples: Buffer
}

function invalidWave(): never {
  throw new MediaArgumentError('本地转写需要单声道或双声道的 16 位 PCM WAV，请转换后重试。录音未上传。')
}

// Both input paths inspect every padded RIFF chunk, including tags after the sample data.
function* layout(size: number): Generator<number, WaveLayout, Buffer> {
  const file = yield 0
  if (file.toString('latin1', 0, 4) === 'OggS') {
    throw new MediaArgumentError('本地识别暂不支持 Ogg。请先转为 16 位 PCM WAV，或在“语音输入”中手动切换至付费云端识别后重试。录音未上传。')
  }
  if (size < HEADER || file.toString('latin1', 0, 4) !== 'RIFF' || file.readUInt32LE(4) !== size - 8
    || file.toString('latin1', 8, 12) !== 'WAVE') invalidWave()
  let rate = 0, channels = 0, data: WaveLayout | undefined
  for (let offset = 12, chunks = 0; offset < size; chunks++) {
    if (chunks >= 1024 || offset + 8 > size) invalidWave()
    const chunk = yield offset
    const name = chunk.toString('latin1', 0, 4)
    const length = chunk.readUInt32LE(4)
    const start = offset + 8
    offset = start + length + length % 2
    if (offset > size) invalidWave()
    if (name === 'fmt ') {
      if (rate || length < 16 || chunk.readUInt16LE(8) !== 1 || chunk.readUInt16LE(22) !== 16) invalidWave()
      channels = chunk.readUInt16LE(10)
      rate = chunk.readUInt32LE(12)
      if ((channels !== 1 && channels !== 2) || rate < 8000 || rate > 48000
        || chunk.readUInt16LE(20) !== 2 * channels || chunk.readUInt32LE(16) !== rate * 2 * channels) invalidWave()
    } else if (name === 'data') {
      if (!rate || data || length === 0 || length % (channels * 2) !== 0) invalidWave()
      data = { offset: start, frames: length / (2 * channels), rate, channels }
    }
  }
  if (!data) invalidWave()
  return data
}

function readPcm(bytes: Uint8Array): Pcm {
  const file = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const parser = layout(file.length)
  let next = parser.next()
  while (!next.done) next = parser.next(file.subarray(next.value))
  const { offset, frames, channels } = next.value
  return { ...next.value, first: 0, samples: file.subarray(offset, offset + frames * channels * 2) }
}

/** At most this many complete windows are returned in one result. */
export const SPEECH_BATCH = 8

/**
 * Read just one batch on versioned filesystems. Keep the original file clock for resampling.
 * @param files - session filesystem
 * @param target - authorized recording
 * @param window - validated segment positions
 * @param maxBytes - limit for the original complete file
 * @param signal - caller cancellation
 * @returns PCM samples for this batch or a bounded complete file on older hosts
 */
export async function readSpeechWindow(
  files: FileSystem, target: FsTarget, window: { seconds: number; start: number }, maxBytes: number, signal?: AbortSignal,
): Promise<Uint8Array | Pcm> {
  signal?.throwIfAborted()
  const info = typeof files.readByteRange === 'function' && typeof files.stat === 'function' ? await files.stat(target, signal) : undefined
  signal?.throwIfAborted()
  if (info?.type !== 'file' || !info.version || info.size === undefined || !Number.isSafeInteger(info.size)
    || info.size <= 4096 || info.size > maxBytes) return files.readBytes(target, signal, maxBytes)
  const { size, version } = info
  const read = async (offset: number, length: number) => {
    signal?.throwIfAborted()
    const bytes = await files.readByteRange(target, { offset, length }, signal)
    signal?.throwIfAborted()
    if (bytes.length !== length) invalidWave()
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  }
  const parser = layout(size)
  let next = parser.next()
  let start = 0, block: Buffer = Buffer.alloc(0)
  while (!next.done) {
    // A chunk header and the 16-byte PCM format fields fit in a 24-byte view.
    if (next.value + 24 > start + block.length) {
      start = next.value
      block = await read(start, Math.min(4096, size - start))
    }
    next = parser.next(block.subarray(next.value - start))
  }
  const { offset, rate, channels, frames } = next.value
  const first = (window.start - 1) * window.seconds * rate
  if (first >= frames) throw new MediaArgumentError('start_segment 已超出录音范围，未上传录音。')
  // Include one look-ahead window and the boundary sample used by linear interpolation.
  const count = Math.min(frames - first, (SPEECH_BATCH + 1) * window.seconds * rate + 1)
  const samples = await read(offset + 2 * channels * first, count * 2 * channels)
  const after = await files.stat(target, signal)
  signal?.throwIfAborted()
  if (after?.type !== 'file' || after.version !== version || after.size !== size) {
    throw new MediaArgumentError('读取期间录音已变更，请重新打开后再转写。录音未上传。')
  }
  return { ...next.value, first, samples }
}

function header(audio: Buffer): void {
  audio.write('RIFF', 0)
  audio.writeUInt32LE(audio.length - 8, 4)
  audio.write('WAVEfmt ', 8)
  audio.writeUInt32LE(16, 16)
  audio.writeUInt16LE(1, 20)
  audio.writeUInt16LE(1, 22)
  audio.writeUInt32LE(SAMPLE_RATE, 24)
  audio.writeUInt32LE(SAMPLE_RATE * 2, 28)
  audio.writeUInt16LE(2, 32)
  audio.writeUInt16LE(16, 34)
  audio.write('data', 36)
  audio.writeUInt32LE(audio.length - HEADER, 40)
}

/** Prefer a quiet 20 ms interval in the final three seconds, leaving the remainder for the next recording. */
function quietCut(audio: Buffer): number {
  let best = SEGMENT, minimum = Infinity
  for (let end = SEGMENT; end > SEGMENT - 3 * SAMPLE_RATE; end -= 320) {
    let energy = 0
    for (let i = end - 320; i < end; i++) energy += audio.readInt16LE(HEADER + i * 2) ** 2
    if (energy < minimum) { minimum = energy; best = end }
  }
  return best
}

/**
 * Convert on demand. All offsets use the original file clock to avoid drift between successive recordings.
 * @param bytes - a session-authorized WAV file.
 * @param window - optional fixed windows for a resumable file transcription.
 * @returns canonical mono PCM16 chunks in source order.
 */
export function* localRecordings(
  bytes: Uint8Array | Pcm, window?: { seconds: number; start: number },
): Generator<Uint8Array> {
  const { samples, rate, channels, frames, first: base } = bytes instanceof Uint8Array ? readPcm(bytes) : bytes
  const total = Math.ceil(frames * SAMPLE_RATE / rate)
  const sample = (index: number): number => {
    const offset = (index - base) * channels * 2
    const left = samples.readInt16LE(offset)
    return channels === 1 ? left : (left + samples.readInt16LE(offset + 2)) / 2
  }
  const length = window ? window.seconds * SAMPLE_RATE : SEGMENT
  const initial = window ? (window.start - 1) * length : 0
  if (initial >= total) throw new MediaArgumentError('start_segment 已超出录音范围，未上传录音。')
  for (let start = initial; start < total;) {
    const count = Math.min(length, total - start)
    const chunk = Buffer.alloc(HEADER + count * 2)
    if (rate === SAMPLE_RATE && channels === 1) {
      samples.copy(chunk, HEADER, (start - base) * 2, (start + count - base) * 2)
    } else {
      for (let i = 0; i < count; i++) {
        const from = (start + i) * rate / SAMPLE_RATE
        const first = Math.floor(from)
        let value = sample(first)
        if (rate > SAMPLE_RATE) {
          // Area-average each output interval before reducing the sample rate.
          const to = Math.min(frames, (start + i + 1) * rate / SAMPLE_RATE)
          let sum = 0
          for (let j = first; j < to; j++) sum += sample(j) * (Math.min(j + 1, to) - Math.max(j, from))
          value = sum / (to - from)
        } else if (first + 1 < frames) {
          value += (sample(first + 1) - value) * (from - first)
        }
        chunk.writeInt16LE(Math.round(value), HEADER + 2 * i)
      }
    }
    const used = window || start + count === total ? count : quietCut(chunk)
    const audio = chunk.subarray(0, HEADER + used * 2)
    header(audio)
    yield audio
    start += used
  }
}
