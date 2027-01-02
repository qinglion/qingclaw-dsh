/**
 * OpenClacky model provider: one route (`openclacky`) over the gateway's three
 * wire protocols. The OpenAI-compatible aliases ride the pi-ai adapter; the
 * Claude aliases, which OpenClacky serves only over Bedrock Converse, ride the
 * transport in {@link ./converse.ts}.
 *
 * Every model shares one credential reference, so a single key serves the whole
 * catalog.
 *
 * @module @qinglion/dsh-llm-openclacky
 */
import { readFileSync } from 'node:fs'

import type { Context, Volatile } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/cordis-plugin-loader'
import z from '@deepseek-ai/schemastery'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import type { CredentialRef } from '@deepseek-ai/dsh-credentials'
import { LlmError } from '@deepseek-ai/dsh-llm'
import type { ImageBlock, ModelModality } from '@deepseek-ai/dsh-llm'
import { createPiAiAdapterForProfile } from '@deepseek-ai/dsh-llm-pi-ai'
import type { PiAiProviderProfile } from '@deepseek-ai/dsh-llm-pi-ai'
import { launchEnvironmentOf } from '@deepseek-ai/dsh-launch-environment'

import type {} from '@deepseek-ai/dsh-attachment'
import type {} from '@deepseek-ai/dsh-settings'

import { OpenclackyAdapter } from './adapter.ts'
import { MODELS, modelsFor } from './catalog.ts'
import { ConverseAdapter } from './converse.ts'
import type { ConverseImage } from './types.ts'

export { MODELS, modelsFor, protocolOf } from './catalog.ts'
export type { OpenclackyModel, OpenclackyProtocol } from './catalog.ts'
export { OpenclackyAdapter } from './adapter.ts'

/** Provider route this package owns. */
const ROUTE = 'openclacky'
/** Nested route names the pi-ai transports register their profiles under. */
const CHAT_ROUTE = 'openclacky-chat'
const GPT_ROUTE = 'openclacky-gpt'
/** Nested route name the Converse transport serves. */
const CONVERSE_ROUTE = 'openclacky-claude'
/** Glyph of the OpenClacky API origin. */
const DEFAULT_BASE_URL = 'https://api.openclacky.com'
/** Converse image formats, keyed by attachment media type. */
const IMAGE_FORMATS: Readonly<Record<string, string>> = {
  'image/png': 'png',
  'image/jpeg': 'jpeg',
  'image/gif': 'gif',
  'image/webp': 'webp',
}

/** Deployment configuration for this provider route. */
export interface Config {
  /** Credential reference resolved per request; shared by every model in the catalog. */
  apiKeyEnv: Volatile<string>
  /** Gateway origin. */
  baseURL: Volatile<string>
  /** Total budget for one Converse request, in milliseconds. */
  timeoutMs: Volatile<number>
}

/** Validated deployment configuration. */
export const Config = z.object({
  apiKeyEnv: z.string().role('credential-ref').default('OPENCLACKY_API_KEY').volatile(),
  baseURL: z.string().default(DEFAULT_BASE_URL).volatile(),
  timeoutMs: z.number().default(300_000).volatile(),
}).description('OpenClacky model provider')

export const name = 'llm-openclacky'
export const inject = ['llm']

/** Map one catalog entry onto the model shape both transports configure. */
function toRouteModel(model: (typeof MODELS)[number]): {
  id: string
  name: string
  contextWindow: number
  maxTokens: number
  input: Exclude<ModelModality, 'video'>[]
} {
  return {
    id: model.id,
    name: model.name,
    contextWindow: model.contextWindow,
    maxTokens: model.maxTokens,
    input: model.input.filter(input => input !== 'video'),
  }
}

/**
 * Mount the OpenClacky route.
 * @param ctx - host context; the plugin requires the `llm` service.
 * @param config - validated route configuration.
 */
export function apply(ctx: Context, config: Config): void {
  // Publish this route's settings section: the Models page renders a provider
  // card only for a namespace the settings service describes.
  ctx.inject(['settings'], (child) => { child.effect(() => child.settings.configure({ auto: false }, ctx.fiber)) })
  const settingsNs = ctx.fiber.entry?.options.id ?? name
  const keyRef: CredentialRef = credentialRef(config.apiKeyEnv.get())
  const baseURL = config.baseURL.get().replace(/\/+$/, '')

  /**
   * Resolve the shared key through the credentials seam, then the launch environment.
   * @returns the raw key.
   * @throws LlmError when no key is stored or exported.
   */
  const resolveApiKey = async (): Promise<string> => {
    const credentials = ctx.get('credentials')
    const hit = credentials === undefined
      ? launchEnvironmentOf(ctx).get(keyRef)?.value
      : (await credentials.resolve(keyRef))?.value
    if (typeof hit === 'string' && hit.trim().length > 0) return hit.trim()
    throw new LlmError(
      `llm-openclacky: no credential for provider route "${ROUTE}"; store ${keyRef} through the credentials`
      + ' service or export it in the launching environment',
      'MISSING_CREDENTIAL',
    )
  }

  /**
   * Inline one attachment as Converse image bytes.
   * @param block - harness image block.
   * @returns the Converse image payload, or undefined when the bytes are unavailable.
   */
  const resolveImage = (block: ImageBlock): ConverseImage | undefined => {
    if (block.offloaded === true) return undefined
    const attachments = ctx.get('attachments')
    if (attachments === undefined) return undefined
    const format = IMAGE_FORMATS[block.attachment.mediaType]
    if (format === undefined) return undefined
    const path = attachments.imageHostPath(block.attachment)
    if (path === undefined || path.length === 0) return undefined
    return { format, bytes: readFileSync(path).toString('base64') }
  }

  const profileOf = (displayName: string, api: 'openai-completions' | 'openai-responses'): PiAiProviderProfile => ({
    displayName,
    apiKeyEnv: keyRef,
    api,
    baseURL,
    defaultContextWindow: 200_000,
    defaultMaxTokens: 32_000,
    models: modelsFor(api).map(toRouteModel),
  })

  const chat = createPiAiAdapterForProfile(ctx, CHAT_ROUTE, profileOf('OpenClacky', 'openai-completions'), {
    resolveApiKey: () => resolveApiKey(),
  })
  const gpt = createPiAiAdapterForProfile(ctx, GPT_ROUTE, profileOf('OpenClacky GPT', 'openai-responses'), {
    resolveApiKey: () => resolveApiKey(),
  })
  const converse = new ConverseAdapter({
    options: () => ({
      provider: CONVERSE_ROUTE,
      baseURL,
      models: modelsFor('bedrock-converse').map(toRouteModel),
      timeoutMs: config.timeoutMs.get(),
      images: resolveImage,
    }),
    resolveApiKey,
  })

  const adapter = new OpenclackyAdapter({
    'openai-completions': { route: CHAT_ROUTE, adapter: chat },
    'openai-responses': { route: GPT_ROUTE, adapter: gpt },
    'bedrock-converse': { route: CONVERSE_ROUTE, adapter: converse },
  }, MODELS, async () => {
    try {
      await resolveApiKey()
      return true
    } catch (_missing) {
      return false
    }
  }, ctx)

  // A hand-added provider may already hold this route id — a user who added
  // OpenClacky as a custom provider before this package shipped. Registering
  // twice throws, so the attempt is retried whenever the profile changes: the
  // moment that custom provider is removed, this route takes the id over
  // without a restart.
  let registered = false
  const registerRoute = (): void => {
    if (registered) return
    try {
      ctx.llm.registerAdapter([ROUTE], adapter)
      ctx.llm.registerConfigurableProviders([{
        provider: ROUTE,
        displayName: 'OpenClacky',
        settingsNs,
        settingsPath: [],
        declared: false,
        defaultBaseURL: baseURL,
      }])
      registered = true
    } catch (error) {
      ctx.logger.warn('llm-openclacky: route "openclacky" is already registered by another provider;'
        + ' remove that provider and this route takes over without a restart')
      ctx.logger.warn(error)
    }
  }
  registerRoute()
  ctx.on('loader/volatile-update', registerRoute)
}
