/** In-memory conversion from PCM16 RIFF files to bounded mono recordings for local speech recognition. */
import { Buffer } from 'node:buffer'
import { MediaArgumentError } from './media.ts'

const SAMPLE_RATE = 16_000
const HEADER = 44
// One minute at 16 kHz is well within the local worker's 4 MiB recording limit.
const SEGMENT = SAMPLE_RATE * 60

interface Pcm {
  readonly samples: Buffer
  readonly rate: number
  readonly channels: number
}

function invalidWave(): never {
  throw new MediaArgumentError('本地转写需要单声道或双声道的 16 位 PCM WAV，请转换后重试。录音未上传。')
}

/** Read padded RIFF chunks, including metadata that ordinary recorders add before or after the audio. */
function readPcm(bytes: Uint8Array): Pcm {
  const file = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (file.toString('latin1', 0, 4) === 'OggS') {
    throw new MediaArgumentError('本地识别暂不支持 Ogg。请先转为 16 位 PCM WAV，或在“语音输入”中手动切换至付费云端识别后重试。录音未上传。')
  }
  if (file.length < HEADER || file.toString('latin1', 0, 4) !== 'RIFF' || file.readUInt32LE(4) !== file.length - 8
    || file.toString('latin1', 8, 12) !== 'WAVE') invalidWave()
  let rate = 0, channels = 0, samples: Buffer | undefined
  for (let offset = 12, chunks = 0; offset < file.length; chunks++) {
    if (chunks >= 1024 || offset + 8 > file.length) invalidWave()
    const name = file.toString('latin1', offset, offset + 4)
    const length = file.readUInt32LE(offset + 4)
    const start = offset + 8
    offset = start + length + length % 2
    if (offset > file.length) invalidWave()
    if (name === 'fmt ') {
      if (rate || length < 16 || file.readUInt16LE(start) !== 1 || file.readUInt16LE(start + 14) !== 16) invalidWave()
      channels = file.readUInt16LE(start + 2)
      rate = file.readUInt32LE(start + 4)
      if ((channels !== 1 && channels !== 2) || rate < 8000 || rate > 48000
        || file.readUInt16LE(start + 12) !== 2 * channels || file.readUInt32LE(start + 8) !== rate * 2 * channels) invalidWave()
    } else if (name === 'data') {
      if (!rate || samples || length === 0 || length % (channels * 2) !== 0) invalidWave()
      samples = file.subarray(start, start + length)
    }
  }
  if (!samples) invalidWave()
  return { samples, rate, channels }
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
  bytes: Uint8Array, window?: { seconds: number; start: number },
): Generator<Uint8Array> {
  const { samples, rate, channels } = readPcm(bytes)
  const frames = samples.length / (2 * channels)
  const total = Math.ceil(frames * SAMPLE_RATE / rate)
  const sample = (index: number): number => {
    const offset = index * channels * 2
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
      samples.copy(chunk, HEADER, start * 2, (start + count) * 2)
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
