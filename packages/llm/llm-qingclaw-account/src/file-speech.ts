/** Pin one recognizer for the whole file, keeping the optional voice bundle out of the account runtime. */
import { join } from 'node:path'
import type {} from '@deepseek-ai/dsh-app-boot'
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

type FileSpeechRoute =
  | { maxBytes: number; recognize?: never }
  | { maxBytes: number; recognize(bytes: Uint8Array, signal: AbortSignal): Promise<string> }

const SENSEVOICE = 'sensevoice-local'
const CLOUD_MAX = 8 * 1024 * 1024
/** Largest PCM16 recording decoded in memory, on either recognition route. */
export const MAX_RECORDING_BYTES = 64 * 1024 * 1024

function unavailable(): never {
  throw new HarnessError('请在“语音输入”中启用并准备本地识别模型。录音未上传。', 'LOCAL_ASR_UNAVAILABLE')
}

/** The Loader omits a disabled bundle's rows, but Settings keeps its profile override for the next activation. */
async function savedLocalOnly(ctx: Context): Promise<boolean> {
  const profile = ctx.get('profileContext')
  if (!profile) return false
  try {
    const { loadOptionalPatches, loadOverlayPatches, PROFILE_PATCH_FILENAME } = await import('@deepseek-ai/dsh-app-boot')
    const patches = [
      ...(loadOptionalPatches('dsh', profile.patchPath) ?? []),
      ...(loadOptionalPatches('dsh', join(profile.home, PROFILE_PATCH_FILENAME)) ?? []),
      ...profile.overlayPaths.flatMap(path => loadOverlayPatches('dsh', path)),
    ]
    // A profile, home or launch override replaces the complete config. Never evaluate a saved expression here.
    const last = patches.findLast(patch => patch.id === 'speech-to-text' && !patch.insert
      && (!patch.name || patch.name === '@deepseek-ai/dsh-experimental-speech-to-text') && Object.hasOwn(patch, 'config'))
    const config: unknown = last?.config
    if (!config || typeof config !== 'object' || !('defaultProvider' in config)) return false
    return config.defaultProvider !== 'auto' && config.defaultProvider !== 'deepseek-asr'
  } catch (_error) {
    // Parse diagnostics can contain other profile settings. Never expose them or infer consent from a read failure.
    throw new HarnessError('无法确认语音识别偏好，请检查“语音输入”设置后重试。录音未上传。', 'ASR_PREFERENCE_UNAVAILABLE')
  }
}

/**
 * Capture the user preference before file I/O. A missing explicitly selected recognizer must never enable upload.
 * @param ctx - current host context, including optional provider registrations.
 * @param source - local requires an installed recognizer even if automatic selection would use the account gateway.
 * @returns file byte limit and, for a prepared local service, the pinned recognition route.
 */
export async function fileSpeech(ctx: Context, source: unknown = 'auto'): Promise<FileSpeechRoute> {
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
    if (required || (!speech && await savedLocalOnly(ctx))) unavailable()
    return { maxBytes: CLOUD_MAX }
  }
  return {
    maxBytes: MAX_RECORDING_BYTES,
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
