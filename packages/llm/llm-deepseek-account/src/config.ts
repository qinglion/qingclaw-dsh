/** Account route configuration: Messages settings, the model-listing endpoint, and per-model overrides. */
import type { Volatile } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { isVolatile } from '@deepseek-ai/cosmokit'
import type { LaunchEnvironmentSnapshot } from '@deepseek-ai/dsh-launch-environment'
import {
  listedAccountConfigFields, resolveModelOverrides, modelListingURL, resolveAdapterOptions, resolveListingTiming,
} from '@deepseek-ai/dsh-llm-deepseek'
import type {
  Config as ProtocolConfig, ListingSettings, ModelListingConfig, ModelListingOptions, ModelOverride, Options as ProtocolOptions,
  ResolvedDeepSeekOptions,
} from '@deepseek-ai/dsh-llm-deepseek'

/** Account route configuration; authentication comes exclusively from the account service. */
export interface Config extends Omit<ProtocolConfig, 'models'>, ModelListingConfig {
  /** Field overrides by model id, layered over the account listing and the built-in catalog. */
  modelOverrides: Volatile<Record<string, ModelOverride>>
}

export const Config = z.object({
  ...listedAccountConfigFields,
})

/** Plain account options accepted by {@link resolveAccountOptions}. */
export type AccountOptions = Omit<ProtocolOptions, 'models'> & ModelListingOptions & {
  modelOverrides?: Record<string, ModelOverride>
}

/** One validated configuration generation of the account route. */
export interface ResolvedAccountOptions {
  /** Messages settings; request resolution replaces `models` with the resolved account catalog. */
  readonly protocol: ResolvedDeepSeekOptions
  /** Listing endpoint and cache timing. */
  readonly catalog: ListingSettings
  /** Overrides by model id, holding only the fields each one declares. */
  readonly modelOverrides: Readonly<Record<string, ModelOverride>>
}

/**
 * Read the current value behind every reference of a validated Config.
 * @param config - parsed plugin Config.
 * @returns plain options for {@link resolveAccountOptions}.
 */
export function plainAccountOptions(config: Config): AccountOptions {
  return Object.fromEntries(Object.entries(config).map(([key, value]) => [key, isVolatile(value) ? value.get() : value]))
}

/**
 * The one explicit resolve step from raw account settings to validated facts.
 * Settings updates can reach it without schema validation, so every bound is judged here.
 * @param options - plain account options.
 * @param environment - this run's environment layers, or `undefined` outside the product CLI.
 * @returns Messages settings, listing settings, and validated overrides.
 */
export function resolveAccountOptions(options: AccountOptions, environment?: LaunchEnvironmentSnapshot): ResolvedAccountOptions {
  if (Object.hasOwn(options, 'models')) {
    throw new Error('llm-deepseek-account: models is no longer configurable; the account /models listing supplies the catalog. '
      + 'Remove models from this entry and adjust single models with modelOverrides.<model id>')
  }
  const { modelsTimeoutMs: _timeout, modelsMaxAgeMs: _maxAge, modelOverrides = {}, ...protocolOptions } = options
  const timing = resolveListingTiming(options, 'llm-deepseek-account')
  const protocol = resolveAdapterOptions(protocolOptions, environment)
  return {
    protocol,
    catalog: { url: modelListingURL(protocol.baseURL), ...timing },
    modelOverrides: resolveModelOverrides(modelOverrides, 'llm-deepseek-account'),
  }
}
