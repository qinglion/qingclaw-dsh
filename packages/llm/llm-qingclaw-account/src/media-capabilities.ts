/** Public media fields accepted from the account gateway. Never execute a remote schema as code. */
import { LlmError } from '@deepseek-ai/dsh-llm'
import { z } from 'zod'
import { MediaArgumentError, type MediaKind } from './media.ts'
import { mediaOutputProperties, type MediaOutput } from './media-save.ts'

const scalar = z.union([z.string().max(512), z.number(), z.boolean()])
const field = z.object({
  type: z.enum(['integer', 'number', 'string', 'boolean', 'array']),
  description: z.string().max(2048).optional(),
  enum: z.array(scalar).max(1024).optional(),
  minimum: z.number().optional(), maximum: z.number().optional(),
  minLength: z.number().int().nonnegative().optional(), maxLength: z.number().int().nonnegative().optional(),
  items: z.object({ type: z.literal('string') }).optional(),
  minItems: z.number().int().nonnegative().optional(), maxItems: z.number().int().nonnegative().optional(),
  default: scalar.optional(),
}).refine(value => value.type !== 'array' || value.items !== undefined)

const reserved = new Set(['kind', 'model', 'input', 'prompt', 'text', 'n', 'media', 'resolution', 'capability_version',
  'endpoint', 'provider', 'authorization', 'api_key', 'request_id', 'billing', 'constructor', 'prototype',
  ...Object.keys(mediaOutputProperties)])
const fieldName = z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/u).refine(name => !reserved.has(name))
const rate = z.object({
  per_image: z.number().positive().optional(),
  per_second: z.record(z.string().regex(/^[1-9][0-9]{0,3}[PK]$/u), z.number().positive()).optional(),
  per_10000_characters: z.number().positive().optional(),
  per_call: z.number().positive().optional(),
  per_1000_pages: z.number().positive().optional(),
  per_hour: z.number().positive().optional(),
})
const auxiliary = z.object({
  fields: z.record(fieldName, field),
  modes: z.array(z.string().max(128)).max(128),
  max_bytes: z.number().positive().optional(),
  max_seconds: z.number().positive().optional(),
  formats: z.array(z.string().max(64)).max(128).optional(),
  rate: rate.optional(),
  fallback: z.object({
    max_bytes: z.number().positive(), max_seconds: z.number().positive(), model: z.string().max(256),
  }).optional(),
})
const capability = z.object({
  rate: rate.optional(),
  model: z.string().min(1).max(256),
  kind: z.enum(['image', 'video', 'audio']),
  version: z.string().min(1).max(256),
  fields: z.record(fieldName, field),
  modes: z.array(z.string().max(128)).max(128),
})
const catalog = z.object({
  schema_version: z.literal(1),
  models: z.array(capability).max(512),
  tools: z.record(z.string(), z.unknown()).default({}),
  assets: z.object({ version: z.literal(1), max_bytes: z.number().int().positive() }).optional(),
})

/** Gateway declarations validated before model exposure. */
export type MediaCatalog = z.infer<typeof catalog>
/** Optional model controls bound to one selected route. */
export type MediaCapability = z.infer<typeof capability>
/** Flat tool input after validating the advertised keys and their values. */
export type MediaArgs = MediaOutput & Record<string, unknown> & {
  prompt?: string
  text?: string
  n?: number
  images?: string[]
  size?: string
  files?: string[]
  webpages?: string[]
}

/**
 * Validate the wire format without returning any transport details to the model.
 * @param value - untrusted gateway payload.
 * @returns The supported schema revision and account-visible model fields.
 */
export function parseCapabilities(value: unknown): MediaCatalog {
  const parsed = catalog.safeParse(value)
  if (!parsed.success) throw new LlmError('模型能力声明格式无效或需要更新客户端。', 'INVALID_RESPONSE')
  const names = new Set(parsed.data.models.map(item => item.kind + '/' + item.model))
  if (names.size !== parsed.data.models.length) throw new LlmError('媒体目录存在重复型号。', 'INVALID_RESPONSE')
  return parsed.data
}

type ToolSummary = Record<string, z.infer<typeof auxiliary>>

/**
 * Limit model-visible tool details to the public field and price vocabulary.
 * @param source - gateway tool declarations.
 * @returns Effective cloud capabilities, excluding unknown control fields.
 */
export function toolSummary(source: MediaCatalog['tools']): ToolSummary {
  const result: ToolSummary = {}
  for (const name of ['ocr', 'asr', 'search', 'fetch']) {
    const item = auxiliary.safeParse(source[name])
    if (item.success) result[name] = item.data
  }
  return result
}

type Field = z.infer<typeof field>
type Fields = Record<string, Field>
const legacy: Record<MediaKind, Fields> = {
  image: { size: { type: 'string', description: 'Image dimensions supported by the selected model.' } },
  audio: { voice: { type: 'string', description: 'Optional voice supported by the selected model.' } },
  video: {
    seconds: { type: 'string', description: 'Whole seconds from 2 to 30, or "auto" for the default of 5.' },
    size: { type: 'string', description: 'Resolution tier or dimensions such as 720P or 720x1280.' },
    ratio: { type: 'string', description: 'Frame ratio such as 9:16 or 1:1. Omit when providing dimensions.' },
    sound: { type: 'boolean', description: 'Include audio when the selected model supports it.' },
    firstFrame: { type: 'string', description: 'Start image. Use a workspace file, HTTPS or OSS URL.' },
    lastFrame: { type: 'string', description: 'End image in the same form as firstFrame.' },
    images: { type: 'array', items: { type: 'string' }, description: 'Reference images, as workspace paths or URLs.' },
    videos: { type: 'array', items: { type: 'string' }, description: 'Reference videos, as hosted URLs.' },
    audios: { type: 'array', items: { type: 'string' }, description: 'Reference audio, as hosted URLs.' },
  },
}

/**
 * Construct the full argument list used for both declarations and validation.
 * @param kind - media generation tool.
 * @param model - active gateway declaration or the original desktop protocol.
 * @returns Per-model controls plus client-owned text and workspace fields.
 */
export function argumentFields(kind: MediaKind, model?: MediaCapability): Fields {
  const fields: Fields = { ...mediaOutputProperties, ...model?.fields ?? legacy[kind] }
  if (kind === 'audio') fields.text = { type: 'string', description: 'Text to synthesize.' }
  else fields.prompt = { type: 'string', description: 'Visual description. Refer to supplied materials in input order.' }
  if (kind === 'image') fields.n = { type: 'integer', description: '1–4 independent generations. Use 1 for grouping or layers.' }
  for (const name of ['images', 'firstFrame', 'lastFrame']) {
    const item = fields[name]
    if (item) fields[name] = { ...item, description: (item.description ?? '') + ' Use attachment:1 for image 1 of the latest image-bearing user message, an authorized workspace path or HTTPS URL. No inline bytes.' }
  }
  return fields
}

/** Convert numeric limits into descriptions for tool roots with a narrower JSON schema vocabulary.
 * @param fields - validated controls.
 * @returns Schema fields shared by native and program tools.
 */
export function toolProperties(fields: Fields): Record<string, unknown> {
  return Object.fromEntries(Object.entries(fields).map(([name, item]) => {
    const { minimum, maximum, minLength, maxLength, minItems, maxItems, ...schema } = item
    const lower = minimum ?? minLength ?? minItems
    const upper = maximum ?? maxLength ?? maxItems
    if (lower !== undefined || upper !== undefined) {
      schema.description = [schema.description, lower === undefined ? '' : 'Min ' + String(lower),
        upper === undefined ? '' : 'Max ' + String(upper)].filter(Boolean).join(' ')
    }
    return [name, schema]
  }))
}

function valid(item: Field, value: unknown): boolean {
  if (item.enum && !item.enum.some(choice => choice === value)) return false
  switch (item.type) {
    case 'boolean': return typeof value === 'boolean'
    case 'integer':
    case 'number': return typeof value === 'number' && Number.isFinite(value)
      && (item.type !== 'integer' || Number.isSafeInteger(value))
      && value >= (item.minimum ?? -Infinity) && value <= (item.maximum ?? Infinity)
    case 'string': {
      if (typeof value !== 'string' || !value.trim()) return false
      if (item.minLength === undefined && item.maxLength === undefined) return true
      const length = Array.from(value).length
      return length >= (item.minLength ?? 0) && length <= (item.maxLength ?? Infinity)
    }
    case 'array': return Array.isArray(value) && value.length >= (item.minItems ?? 1)
      && value.length <= (item.maxItems ?? Infinity) && value.every((v: unknown) => typeof v === 'string' && !!v.trim())
  }
}

/**
 * Refuse undeclared or invalid inputs before reading references or placing orders.
 * @param kind - chosen tool.
 * @param fields - currently declared arguments, including client-owned fields.
 * @param input - raw tool arguments.
 * @returns Arguments verified against that same declaration.
 */
export function readMediaArgs(kind: MediaKind, fields: Fields, input: unknown): MediaArgs {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new MediaArgumentError('请提供媒体参数。')
  const required = kind === 'audio' ? 'text' : 'prompt'
  if (!Object.hasOwn(input, required)) throw new MediaArgumentError(required + ' is required')
  for (const [name, value] of Object.entries(input)) {
    const item = Object.hasOwn(fields, name) && fields[name]
    if (!item) throw new MediaArgumentError('当前模型未声明参数 ' + name + '，请用 media_capabilities 查询可用选项。')
    // Accept integer seconds sent by older program callers even with the string schema.
    const seconds = kind === 'video' && name === 'seconds' && item.type === 'string' && Number.isInteger(value)
    if (!valid(item, seconds ? String(value) : value)) {
      const constraints = item.enum?.join('、') ?? item.description ?? item.type
      throw new MediaArgumentError('请核对参数 ' + name + '。' + constraints)
    }
  }
  return input as MediaArgs
}

/**
 * Project only declared model fields. Converted inputs and authority fields are never copied.
 * @param args - checked tool arguments.
 * @param model - current model declaration.
 * @returns Additional gateway parameters, including explicit zero or false.
 */
export function controls(args: MediaArgs, model?: MediaCapability): Record<string, unknown> {
  if (!model) return {}
  const converted = model.kind === 'video' ? ['images', 'firstFrame', 'lastFrame', 'videos', 'audios', 'files', 'webpages', 'size', 'seconds', 'ratio', 'sound'] : []
  if (model.kind === 'image') converted.push('images', 'size')
  const names = Object.keys(model.fields).filter(name => !converted.includes(name) && Object.hasOwn(args, name))
  return { capability_version: model.version, ...Object.fromEntries(names.map(name => [name, args[name]])) }
}
