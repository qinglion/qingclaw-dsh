/**
 * One provider route that dispatches each model to the transport its OpenClacky
 * alias speaks. The Models page names one provider; the gateway still needs
 * three protocols, so the dispatch happens here instead of in the catalog.
 *
 * @module @qinglion/dsh-llm-openclacky/adapter
 */
import type { Context } from '@deepseek-ai/cordis'
import { projectDocumentPreviews } from '@qinglion/dsh-qingclaw-document-previews'
import { LlmAdapter } from '@deepseek-ai/dsh-llm'
import type {
  GenerateOptions, LlmModelInfo, LlmProviderInfo, LlmResolvedModelInfo, StreamChunk,
} from '@deepseek-ai/dsh-llm'

import { protocolOf } from './catalog.ts'
import type { OpenclackyModel, OpenclackyProtocol } from './catalog.ts'

/** One protocol's transport plus the route name that transport was built for. */
export interface TransportRoute {
  /** Route key the nested adapter registers its own profiles under. */
  readonly route: string
  /** Adapter that speaks this protocol. */
  readonly adapter: LlmAdapter
}

/** Transports by protocol; every protocol the catalog names must be present. */
export type TransportRoutes = Readonly<Record<OpenclackyProtocol, TransportRoute>>

/**
 * Fill in the cache counter a provider left out when it reported the other one.
 *
 * The token meter can only state a cache-hit rate when every attempt reports
 * both counters: one attempt without them turns the whole session's rate into
 * a lower bound and hides it from the status bar. The gateway reports cache
 * accounting for the DeepSeek, GPT and Claude aliases and none at all for the
 * Gemini/OpenRouter aliases, which cache nothing the gateway bills, so an
 * absent counter here means zero rather than unknown.
 * @param chunks - one adapter stream.
 * @returns the stream with both cache counters present together.
 */
async function* completeCacheUsage(chunks: AsyncIterable<StreamChunk>): AsyncIterable<StreamChunk> {
  for await (const chunk of chunks) {
    if (chunk.type !== 'usage') {
      yield chunk
      continue
    }
    const { usage } = chunk
    yield {
      ...chunk,
      usage: {
        ...usage,
        cacheReadTokens: usage.cacheReadTokens ?? 0,
        cacheWriteTokens: usage.cacheWriteTokens ?? 0,
      },
    }
  }
}

/** OpenClacky provider: one route id, three wire protocols behind it. */
export class OpenclackyAdapter extends LlmAdapter {
  /**
   * @param routes - the transport for each protocol.
   * @param catalog - models this provider serves.
   * @param canAuthenticate - whether a credential is currently resolvable; the
   *   selector offers no models without one, matching every other route.
   * @param ctx - optional host for resolving read-only document previews.
   */
  constructor(
    private readonly routes: TransportRoutes,
    private readonly catalog: readonly OpenclackyModel[],
    private readonly canAuthenticate: () => Promise<boolean>,
    private readonly ctx?: Context,
  ) {
    super()
  }

  /**
   * Describe the route the Models page and selector show.
   * @param provider - registered route name.
   * @returns display metadata for that route.
   */
  override providerInfo(provider: string): LlmProviderInfo {
    return { id: provider, name: 'OpenClacky' }
  }

  /**
   * List selectable models in preset order, skipping aliases kept for saved sessions.
   * @param provider - registered route name.
   * @returns selector entries stamped with this route.
   */
  override async listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    if (!await this.canAuthenticate()) return []
    return this.catalog.filter(model => !model.hidden).map(model => ({
      provider,
      id: model.id,
      name: model.name,
      inputModalities: [...model.input],
    }))
  }

  /**
   * Resolve one model through the transport that serves it.
   * @param provider - registered route name.
   * @param model - exact model id.
   * @param signal - cancellation for this lookup.
   * @returns model metadata stamped with this route.
   */
  override resolveModel(provider: string, model: string, _signal?: AbortSignal): Promise<LlmResolvedModelInfo> {
    const entry = this.catalog.find(candidate => candidate.id === model)
    return Promise.resolve({
      provider,
      id: model,
      name: entry?.name ?? model,
      inputModalities: [...entry?.input ?? ['text']],
      context: { contextWindow: entry?.contextWindow ?? 200_000 },
      defaultMaxTokens: entry?.maxTokens ?? 32_000,
    })
  }

  /**
   * Measure images through the selected protocol using its own nested route.
   * @param _provider - registered OpenClacky provider.
   * @param model - exact model id.
   * @returns the transport estimate, or undefined to use neutral estimates for Converse.
   */
  override imageRequestPricing(_provider: string, model: string) {
    const { route, adapter } = this.transportOf(model)
    return adapter.imageRequestPricing(route, model)
  }

  /**
   * Stream one request through the protocol the model speaks.
   * @param options - the assembled request.
   * @returns harness stream chunks from the selected transport.
   */
  override stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const { route, adapter } = this.transportOf(options.model)
    const vision = this.catalog.find(entry => entry.id === options.model)?.input.includes('image')
    const tools = !('purpose' in options) && protocolOf(options.model) !== 'bedrock-converse' ? options.tools : undefined
    const messages = this.ctx && vision ? projectDocumentPreviews(this.ctx, options.messages, tools) : options.messages
    return completeCacheUsage(adapter.stream({ ...options, provider: route, messages }))
  }

  /**
   * Select the transport for one model id.
   * @param model - model id from the request.
   * @returns the transport route serving that id.
   */
  private transportOf(model: string): TransportRoute {
    return this.routes[protocolOf(model)]
  }
}
