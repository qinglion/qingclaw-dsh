/** Configuration of a route that follows a `/models` listing: cache timing and its validation. */
import { LlmError } from '@deepseek-ai/dsh-llm'
import type { Volatile } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { MAX_TIMER_DELAY_MS } from '@deepseek-ai/dsh-timeout'
import { catalogModelFields, deepSeekConfigFields, resolveAdapterOptions } from './config.ts'
import type { ModelOverride } from './listed-catalog.ts'

/** Default deadline of one model-listing request and of a first-use wait. */
export const DEFAULT_MODELS_TIMEOUT_MS = 5_000
/** Default interval between automatic listing refreshes after first use. */
export const DEFAULT_MODELS_MAX_AGE_MS = 600_000

/** Listing fields of a route Config. */
export interface ModelListingConfig {
  /** Deadline of one listing request, which also bounds a first-use wait (default five seconds). */
  modelsTimeoutMs: Volatile<number>
  /**
   * Listing refresh interval after first use; failures retry at the same interval (default ten minutes).
   * Zero refreshes on each access and disables automatic refresh.
   */
  modelsMaxAgeMs: Volatile<number>
}

/** Schemas of the {@link ModelListingConfig} fields. */
export const modelListingConfigFields = {
  modelsTimeoutMs: z.number().min(Number.MIN_VALUE).max(MAX_TIMER_DELAY_MS).default(DEFAULT_MODELS_TIMEOUT_MS).volatile(),
  modelsMaxAgeMs: z.number().step(1).min(0).max(Number.MAX_SAFE_INTEGER).default(DEFAULT_MODELS_MAX_AGE_MS).volatile(),
}

const { models: _protocolCatalog, ...protocolFields } = deepSeekConfigFields
const modelOverride: z<ModelOverride> = z.object({
  ...catalogModelFields,
  // An absent list parses as [], which inherits the listed modalities.
  inputModalities: z.array(z.union(['text', 'image'] as const)),
})

/** Account routes use listed models with field overrides in place of a local catalog. */
export const listedAccountConfigFields = {
  ...protocolFields,
  ...modelListingConfigFields,
  modelOverrides: z.dict(modelOverride).default({}).volatile(),
}

/**
 * Validate each declared override before the account listing is available.
 * @param overrides - parsed fields keyed by model id.
 * @param owner - account plugin name for configuration diagnostics.
 * @returns fields explicitly supplied by the account configuration.
 */
export function resolveModelOverrides(
  overrides: Readonly<Record<string, ModelOverride>>, owner: string,
): Record<string, ModelOverride> {
  return Object.fromEntries(Object.entries(overrides).map(([id, override]) => {
    if (id.length === 0) throw new LlmError(`${owner}: modelOverrides keys must be non-empty model ids`, 'INVALID_CONFIG')
    if (Object.hasOwn(override, 'id')) throw new LlmError(`${owner}: modelOverrides.${id} sets "id", which is its key`, 'INVALID_CONFIG')
    const declared: ModelOverride = {}
    for (const [key, value] of Object.entries<unknown>(override)) {
      if (value === undefined || (Array.isArray(value) && value.length === 0)) continue
      Reflect.set(declared, key, value)
    }
    try {
      // The listing supplies the final modalities, so allow image fields during this check.
      resolveAdapterOptions({ models: [{ inputModalities: ['text', 'image'], ...declared, id }] })
    } catch (error) {
      throw new LlmError(`${owner}: modelOverrides.${id} is invalid: ${String(error)}`, 'INVALID_CONFIG', { cause: error })
    }
    return [id, declared]
  }))
}

/** Plain listing options accepted by {@link resolveListingTiming}. */
export interface ModelListingOptions {
  modelsTimeoutMs?: number
  modelsMaxAgeMs?: number
}

/** Listing cache timing of one configuration generation. */
export interface ListingTiming {
  /** Deadline of one listing request. */
  readonly timeoutMs: number
  /** Listing age after which the next access refreshes it. */
  readonly maxAgeMs: number
}

/** Listing endpoint and cache timing of one configuration generation. */
export interface ListingSettings extends ListingTiming {
  /** Listing endpoint; it always shares the Messages origin. */
  readonly url: string
}

/**
 * Validate listing timing. Settings updates can reach it without schema validation, so every bound is judged here.
 * @param options - plain listing options; absent values take the defaults.
 * @param owner - plugin name that prefixes each failure message.
 * @returns the validated timing.
 * @throws Error when a value is outside its schema bounds.
 */
export function resolveListingTiming(options: ModelListingOptions, owner: string): ListingTiming {
  const { modelsTimeoutMs = DEFAULT_MODELS_TIMEOUT_MS, modelsMaxAgeMs = DEFAULT_MODELS_MAX_AGE_MS } = options
  if (!Number.isFinite(modelsTimeoutMs) || modelsTimeoutMs <= 0 || modelsTimeoutMs > MAX_TIMER_DELAY_MS) {
    throw new Error(`${owner}: modelsTimeoutMs must be a positive finite number no greater than ${MAX_TIMER_DELAY_MS}`)
  }
  if (!Number.isSafeInteger(modelsMaxAgeMs) || modelsMaxAgeMs < 0) {
    throw new Error(`${owner}: modelsMaxAgeMs must be a non-negative safe integer`)
  }
  return { timeoutMs: modelsTimeoutMs, maxAgeMs: modelsMaxAgeMs }
}
