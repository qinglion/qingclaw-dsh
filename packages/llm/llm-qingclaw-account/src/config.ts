/** QingClaw account route configuration and request-local resolution. */
import { LlmError } from '@deepseek-ai/dsh-llm'
import type { LaunchEnvironmentSnapshot } from '@deepseek-ai/dsh-launch-environment'
import type { Volatile } from '@deepseek-ai/cordis'
import { isVolatile } from '@deepseek-ai/cosmokit'
import z from '@deepseek-ai/schemastery'
import {
  listedAccountConfigFields, resolveModelOverrides, resolveAdapterOptions,
  resolveListingTiming,
} from '@deepseek-ai/dsh-llm-deepseek'
import type {
  Config as ProtocolConfig, ListingSettings, ModelListingConfig, ModelListingOptions, ModelOverride,
  Options as ProtocolOptions, ResolvedDeepSeekOptions,
} from '@deepseek-ai/dsh-llm-deepseek'
import { MAX_TIMER_DELAY_MS } from '@deepseek-ai/dsh-timeout'

/** Default OpenAI-compatible API root for QingClaw account inference. */
export const DEFAULT_BASE_URL = 'https://api.qingclaw.com/v1'
/** Default deadline for exchanging the device session for one model JWT. */
export const DEFAULT_MODEL_TOKEN_TIMEOUT_MS = 30_000
const DEFAULT_SUBAGENT_STREAMS = 3
const DEFAULT_IMAGE_CONCURRENCY = 4
const DEFAULT_IMAGE_READ_BATCH_SIZE = 4
const DEFAULT_IMAGE_READ_PREVIEW_BYTES = 128 * 1024

/** QingClaw account route configuration; authentication comes from the account service. */
export interface Config extends Omit<ProtocolConfig, 'models'>, ModelListingConfig {
  /** Field overrides by model id, layered over the website catalog entry. */
  modelOverrides: Volatile<Record<string, ModelOverride>>
  /** Maximum duration of one device-session-to-model-token exchange. */
  modelTokenTimeoutMs: Volatile<number>
  /** Concurrent background chat streams per login, fixed for the lifetime of this plugin instance. */
  maxSubagentStreams: number
  /** Replace older reviewed image reads in batches. Zero keeps normal file reads inline. */
  imageReadBatchSize: number
  /** Per-image byte cap for reviewed file previews on upload recovery or explicit continuation. Zero disables it. */
  imageReadPreviewBytes: number
  /** Concurrent image requests shared by all conversations in this plugin instance. */
  maxConcurrentImages: number
  /** Deadline for a single cloud OCR batch, including credentials and retransmission. */
  ocrCloudTimeoutMs: number
  /** Previously issued OCR declarations used exclusively to recover older PDF orders. */
  ocrPreviousCapabilities?: {
    /** Model identifier used by the earlier OCR declaration. */
    model: string
    /** Exact capability revision paired with that model. */
    version: string
  }[]
  /** Enable content-free OCR counters for cloud-enabled document reads. */
  ocrDiagnostics: Volatile<boolean>
  /** Website-managed model catalog URL; empty derives it from the inference origin. */
  catalogURL: Volatile<string>
  /** Default image-generation model. */
  imageModel: Volatile<string>
  /** Default video-generation model. */
  videoModel: Volatile<string>
  /** Default speech-generation model. */
  audioModel: Volatile<string>
}

export const Config = z.object({
  ...listedAccountConfigFields,
  modelTokenTimeoutMs: z.number().min(Number.MIN_VALUE).max(MAX_TIMER_DELAY_MS)
    .default(DEFAULT_MODEL_TOKEN_TIMEOUT_MS).volatile(),
  maxSubagentStreams: z.number().step(1).min(1).max(Number.MAX_SAFE_INTEGER).default(DEFAULT_SUBAGENT_STREAMS),
  imageReadPreviewBytes: z.number().step(1).min(0).max(Number.MAX_SAFE_INTEGER).default(DEFAULT_IMAGE_READ_PREVIEW_BYTES),
  imageReadBatchSize: z.number().step(1).min(0).max(Number.MAX_SAFE_INTEGER).default(DEFAULT_IMAGE_READ_BATCH_SIZE),
  maxConcurrentImages: z.number().step(1).min(1).max(4).default(DEFAULT_IMAGE_CONCURRENCY),
  ocrCloudTimeoutMs: z.number().step(1).min(1).max(180_000).default(90_000),
  ocrPreviousCapabilities: z.array(z.object({
    model: z.string().min(1).max(256).required(), version: z.string().min(1).max(256).required(),
  })).max(64).default([]),
  ocrDiagnostics: z.boolean().default(false).volatile(),
  catalogURL: z.string().default('').volatile(),
  imageModel: z.string().default('').volatile(),
  videoModel: z.string().default('').volatile(),
  audioModel: z.string().default('').volatile(),
})

/** Plain QingClaw options accepted by {@link resolveOptions}. */
export type Options = Omit<ProtocolOptions, 'models'> & ModelListingOptions & {
  modelOverrides?: Record<string, ModelOverride>
  modelTokenTimeoutMs?: number
  maxSubagentStreams?: number
  imageReadBatchSize?: number
  imageReadPreviewBytes?: number
  maxConcurrentImages?: number
  ocrCloudTimeoutMs?: number
  ocrPreviousCapabilities?: Config['ocrPreviousCapabilities']
  ocrDiagnostics?: boolean
  catalogURL?: string
  imageModel?: string
  videoModel?: string
  audioModel?: string
}

/** One validated configuration generation of the QingClaw account route. */
export interface ResolvedOptions {
  /** Inference settings; request resolution replaces `models` with the resolved catalog. */
  readonly protocol: ResolvedDeepSeekOptions
  /** Listing endpoint and cache timing. */
  readonly catalog: ListingSettings
  /** Overrides by model id, holding only the fields each one declares. */
  readonly modelOverrides: Readonly<Record<string, ModelOverride>>
  /** Deadline for one short-token exchange. */
  readonly modelTokenTimeoutMs: number
  /** Concurrent background chat streams per login across all models. */
  readonly maxSubagentStreams: number
  /** Number of reviewed file reads in each batch retained or replaced together. */
  readonly imageReadBatchSize: number
  /** Encoded bytes per recoverable preview during continuation. */
  readonly imageReadPreviewBytes: number
  /** Concurrent image submissions and downloads across conversations. */
  readonly maxConcurrentImages: number
  /** Default image-generation model. */
  readonly imageModel: string
  /** Default video-generation model. */
  readonly videoModel: string
  /** Default speech-generation model. */
  readonly audioModel: string
}

/**
 * Read the current value behind every reference of a validated Config.
 * @param config - parsed plugin Config.
 * @returns plain options for {@link resolveOptions}.
 */
export function plainOptions(config: Config): Options {
  return Object.fromEntries(Object.entries(config).map(([key, value]) => [key, isVolatile(value) ? value.get() : value]))
}

/**
 * Resolve raw QingClaw settings into validated protocol, listing, and token-exchange facts.
 * @param options - plain QingClaw account options.
 * @param environment - snapshot supplying the deployment gateway when no endpoint is configured.
 * @returns validated settings with the QingClaw endpoint applied when `baseURL` is absent.
 */
export function resolveOptions(options: Options, environment?: LaunchEnvironmentSnapshot): ResolvedOptions {
  if (Object.hasOwn(options, 'models')) {
    throw new LlmError('llm-qingclaw-account: models is not configurable; the website catalog supplies it. '
      + 'Adjust single models with modelOverrides.<model id>', 'INVALID_CONFIG')
  }
  const {
    modelsTimeoutMs: _timeout, modelsMaxAgeMs: _maxAge, modelOverrides = {},
    modelTokenTimeoutMs = DEFAULT_MODEL_TOKEN_TIMEOUT_MS, catalogURL = '',
    ocrCloudTimeoutMs: _ocrDeadline, ocrDiagnostics: _ocrDiagnostics, ocrPreviousCapabilities: _previousOcr,
    imageReadBatchSize = DEFAULT_IMAGE_READ_BATCH_SIZE, imageReadPreviewBytes = DEFAULT_IMAGE_READ_PREVIEW_BYTES,
    maxSubagentStreams = DEFAULT_SUBAGENT_STREAMS, maxConcurrentImages = DEFAULT_IMAGE_CONCURRENCY,
    imageModel = '', videoModel = '', audioModel = '', ...protocolOptions
  } = options
  if (!Number.isFinite(modelTokenTimeoutMs) || modelTokenTimeoutMs <= 0 || modelTokenTimeoutMs > MAX_TIMER_DELAY_MS) {
    throw new LlmError(`llm-qingclaw-account: modelTokenTimeoutMs must be a positive finite number no greater than ${MAX_TIMER_DELAY_MS}`, 'INVALID_CONFIG')
  }
  if (!Number.isSafeInteger(maxSubagentStreams) || maxSubagentStreams < 1) {
    throw /* plain-error: The stream limit must already satisfy the plugin schema. */ new Error('llm-qingclaw-account: maxSubagentStreams must be a positive safe integer')
  }
  if (!Number.isSafeInteger(imageReadBatchSize) || imageReadBatchSize < 0) {
    throw /* plain-error: The batch size must satisfy the plugin schema. */ new Error('llm-qingclaw-account: imageReadBatchSize must be a nonnegative safe integer')
  }
  if (!Number.isSafeInteger(imageReadPreviewBytes) || imageReadPreviewBytes < 0) {
    throw /* plain-error: The preview limit must satisfy the plugin schema. */ new Error('llm-qingclaw-account: imageReadPreviewBytes must be a nonnegative safe integer')
  }
  if (!Number.isInteger(maxConcurrentImages) || maxConcurrentImages < 1 || maxConcurrentImages > 4) {
    throw /* plain-error: The image limit must satisfy the plugin schema. */ new Error('llm-qingclaw-account: maxConcurrentImages must be an integer from 1 to 4')
  }
  const timing = resolveListingTiming(options, 'llm-qingclaw-account')
  const origin = environment?.get('QINGCLAW_INFERENCE_ORIGIN')?.value
  const defaultURL = origin ? origin.replace(/\/+$/u, '') + '/v1' : DEFAULT_BASE_URL
  const protocol = resolveAdapterOptions({ ...protocolOptions, baseURL: protocolOptions.baseURL ?? defaultURL })
  // Older desktop profiles can persist one of the original QingClaw gateway URLs.
  const root = new URL(protocol.baseURL)
  if (root.origin === new URL(DEFAULT_BASE_URL).origin && /^\/anthropic(?:-key)?(?:\/v1)?\/*$/u.test(root.pathname)) {
    protocol.baseURL = DEFAULT_BASE_URL
  }
  return {
    protocol,
    catalog: {
      url: catalogURL.trim().length > 0
        ? catalogURL
        : new URL('/auth-api/v0/dsh/models', new URL(protocol.baseURL).origin).href,
      ...timing,
    },
    modelOverrides: resolveModelOverrides(modelOverrides, 'llm-qingclaw-account'),
    modelTokenTimeoutMs,
    maxSubagentStreams,
    imageReadBatchSize,
    imageReadPreviewBytes,
    maxConcurrentImages,
    imageModel,
    videoModel,
    audioModel,
  }
}
