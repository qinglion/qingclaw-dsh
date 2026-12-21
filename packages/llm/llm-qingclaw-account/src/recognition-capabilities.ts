/** The gateway advertises upload limits. Keep local-only processing independent of its routes. */
import { extname } from 'node:path'
import { z } from 'zod'
import { MediaArgumentError } from './media.ts'

const MIB = 1024 * 1024
const fileLimit = z.number().int().positive()
const identity = z.string().min(1).max(256)
const declaration = z.object({
  version: identity,
  model: identity,
  max_bytes: fileLimit,
  max_seconds: fileLimit.optional(),
  formats: z.array(z.string().regex(/^[a-z0-9]{1,12}$/u)).max(64),
  fields: z.object({ purpose: z.object({ enum: z.array(identity) }).optional() }).optional(),
})

/**
 * Select compatible modes and file limits from this step's account snapshot.
 * @param kind - billed recognition operation.
 * @param value - untrusted declaration, absent for legacy deployments.
 * @returns Effective limits and recognition cache identity.
 */
export function recognitionOptions(kind: 'ocr' | 'asr', value: unknown): {
  maxBytes: number
  maxSeconds: number
  identity: string | undefined
  check(path: string, length: number, purpose?: string): void
} {
  const defaults = kind === 'ocr' ? 20 * MIB : 8 * MIB
  const ceiling = kind === 'ocr' ? 100 * MIB : 8 * MIB
  const advertised = value === undefined ? undefined : declaration.safeParse(value)
  if (advertised && !advertised.success) throw new MediaArgumentError('识别能力信息无效，请刷新模型目录。')
  const config = advertised?.data
  const maxBytes = Math.min(config?.max_bytes ?? defaults, ceiling)
  return {
    maxBytes,
    maxSeconds: Math.min(config?.max_seconds ?? 120, 120),
    identity: config && JSON.stringify([config.model, config.version]),
    check(path: string, length: number, purpose?: string) {
      const extension = extname(path).slice(1).toLowerCase()
      const format = extension === 'tif' ? 'tiff' : extension
      if (config && !config.formats.includes(format)) {
        throw new MediaArgumentError('当前云端识别支持的文件格式为 ' + config.formats.join('、') + '。文件未上传。')
      }
      const modes = config?.fields?.purpose?.enum
      if (purpose && modes && !modes.includes(purpose)) {
        throw new MediaArgumentError('当前 OCR 可用模式为 ' + modes.join('、') + '。文件未上传。')
      }
      if (length > maxBytes) throw new MediaArgumentError('超过云端单次识别上限，请分批处理。文件未上传。')
    },
  }
}
