/** Explicit, resumable transcription windows. Each cloud upload is a separate billed operation. */
import { LlmError } from '@deepseek-ai/dsh-llm'
import { localRecordings, SPEECH_BATCH } from './local-wave.ts'
import { MediaArgumentError } from './media.ts'

/** A positive segment length opts into independent windows on the selected route. */
export interface SpeechFileArgs {
  path: string
  source?: 'auto' | 'local'
  segment_seconds?: number
  start_segment?: number
}

/**
 * Validate a continuation before reading or submitting any audio.
 * @param args - requested file and segmentation controls.
 * @param maxSeconds - current provider's duration ceiling.
 * @param maxBytes - upload limit for a canonical 16 kHz mono PCM16 WAV.
 * @returns Fixed source positions or undefined for the original whole-file behavior.
 */
export function speechWindow(
  args: SpeechFileArgs, maxSeconds: number, maxBytes: number,
): { seconds: number; start: number } | undefined {
  const seconds = args.segment_seconds
  if (seconds === undefined && args.start_segment === undefined) return
  const max = Math.min(maxSeconds, Math.floor((maxBytes - 44) / 32_000))
  if (!seconds || !Number.isSafeInteger(seconds) || seconds < 1 || seconds > max) {
    throw new MediaArgumentError(`segment_seconds 必须是 1 至 ${max} 之间的整数。`)
  }
  const start = args.start_segment === undefined ? 1 : args.start_segment
  if (!Number.isSafeInteger(start) || start < 1) throw new MediaArgumentError('start_segment 必须是正整数。')
  return { seconds, start }
}

/**
 * Process consecutive windows until the result needs a new tool message. Never replay a failed segment.
 * @param bytes - original, authorized PCM16 WAV.
 * @param window - validated duration and first requested segment.
 * @param route - selected before file access and fixed across the entire request.
 * @param recognize - single-window recognizer, with one stable request key per segment.
 * @param signal - cancels further processing.
 * @returns JSON with completed transcripts, a continuation or an explicit unresolved segment.
 */
export async function segmentedSpeech(
  bytes: Parameters<typeof localRecordings>[0], window: { seconds: number; start: number }, route: 'local' | 'cloud',
  recognize: (audio: Uint8Array, index: number) => Promise<string>, signal?: AbortSignal,
): Promise<string> {
  const completed: { segment: number; text: string }[] = []
  const progress = { route, segment_seconds: window.seconds, completed }
  let length = 0
  for (const audio of localRecordings(bytes, window)) {
    signal?.throwIfAborted()
    const segment = window.start + completed.length
    if (length >= 6000 || completed.length >= SPEECH_BATCH) return JSON.stringify({ ...progress, next_segment: segment })
    try {
      const text = await recognize(audio, segment)
      signal?.throwIfAborted()
      completed.push({ segment, text })
      length += text.length
    } catch (error) {
      signal?.throwIfAborted()
      if (!completed.length || (error instanceof LlmError && error.code === 'ABORTED')) throw error
      const reason = error instanceof LlmError ? error.code : 'RECOGNITION_FAILED'
      const note = route === 'cloud' ? '请先核对失败段的扣费状态，不要自动重传。保留已完成段。' : '本地转写已停止，录音未上传。'
      return JSON.stringify({ ...progress, failed_segment: segment, reason, note })
    }
  }
  return JSON.stringify({ ...progress, next_segment: null })
}
