/** Pin one recognizer for the whole file, keeping the optional voice bundle out of the account runtime. */
import type { Context } from '@deepseek-ai/cordis'
import { HarnessError } from '@deepseek-ai/dsh-llm'
import { localRecordings } from './local-wave.ts'
import { MediaArgumentError } from './media.ts'

/** Narrow view of the host's optional speech registry. Files never start model preparation. */
interface VoiceService {
  snapshot(): {
    selection: { mode: 'auto' | 'explicit'; providerId: string }
    providers: readonly { id: string; location: 'host-local' | 'cloud'; preparation: { phase: string } }[]
  }
  resolve(request: { providerId: string; audio: Uint8Array }): {
    provider: { info: { location: 'host-local' | 'cloud' } }
    audio: Uint8Array
    language: string
  }
  transcribe(spec: ReturnType<VoiceService['resolve']>, signal: AbortSignal): Promise<{ text: string }>
}

const SENSEVOICE = 'sensevoice-local'
const CLOUD_MAX = 8 * 1024 * 1024
const LOCAL_MAX = 64 * 1024 * 1024

function unavailable(): never {
  throw new HarnessError('请在“语音输入”中启用并准备本地识别模型。录音未上传。', 'LOCAL_ASR_UNAVAILABLE')
}

/**
 * Capture the user preference before file I/O. A missing explicitly selected recognizer must never enable upload.
 * @param ctx - current host context, including optional provider registrations.
 * @param source - local requires an installed recognizer even if automatic selection would use the account gateway.
 * @returns file byte limit and, for a prepared local service, the pinned recognition route.
 */
export function fileSpeech(ctx: Context, source: unknown = 'auto') {
  if (source !== 'auto' && source !== 'local') throw new MediaArgumentError('source must be auto or local.')
  const speech = ctx.get('speechToText') as VoiceService | undefined
  const catalog = speech?.snapshot()
  const explicit = catalog?.selection.mode === 'explicit'
  const id = explicit ? catalog.selection.providerId : SENSEVOICE
  const selected = catalog?.providers.find(provider => provider.id === id)
  const required = source === 'local' || (explicit && selected?.location !== 'cloud')
  // A disk-cache check may put an installed recognizer back in standby. Do not upload during that check.
  if (selected?.location === 'host-local' && ['checking', 'loading', 'downloading'].includes(selected.preparation.phase)) {
    throw new HarnessError('本地识别模型正在准备，请稍后重试。录音未上传。', 'LOCAL_ASR_PREPARING')
  }
  if (!speech || selected?.location !== 'host-local' || !['ready', 'standby', 'waking'].includes(selected.preparation.phase)) {
    if (required) unavailable()
    return { maxBytes: CLOUD_MAX }
  }
  return {
    maxBytes: LOCAL_MAX,
    async recognize(bytes: Uint8Array, signal: AbortSignal): Promise<string> {
      signal.throwIfAborted()
      const parts: string[] = []
      let spec: ReturnType<VoiceService['resolve']> | undefined
      for (const audio of localRecordings(bytes)) {
        signal.throwIfAborted()
        try {
          spec ??= speech.resolve({ providerId: id, audio })
          if (spec.provider.info.location !== 'host-local') unavailable()
          const part = await speech.transcribe({ ...spec, audio }, signal)
          signal.throwIfAborted()
          if (part.text.trim()) parts.push(part.text.trim())
        } catch (cause) {
          signal.throwIfAborted()
          if (cause instanceof HarnessError) throw cause
          throw new HarnessError('本地语音转写失败，录音未上传。请检查本地模型状态。', 'LOCAL_ASR_FAILED', { cause })
        }
      }
      return parts.join('\n')
    },
  }
}
