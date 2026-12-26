/**
 * One provider route that dispatches each model to the transport its OpenClacky
 * alias speaks. The Models page names one provider; the gateway still needs
 * three protocols, so the dispatch happens here instead of in the catalog.
 *
 * @module @qinglion/dsh-llm-openclacky/adapter
 */
import type { Context } from '@deepseek-ai/cordis'
import { projectDocumentPreviews } from '@qinglion/dsh-qingclaw-document-previews'
import { LlmAdapter, LlmError } from '@deepseek-ai/dsh-llm'
import type {
  GenerateOptions, LlmModelInfo, LlmProviderInfo, LlmResolvedModelInfo, StreamChunk,
} from '@deepseek-ai/dsh-llm'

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
 * accounting for the GPT and Claude aliases and none at all for the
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
   * List the configured models in preset order.
   * @param provider - registered route name.
   * @returns selector entries stamped with this route.
   */
  override async listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    if (!await this.canAuthenticate()) return []
    return this.catalog.map(model => ({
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
    return new Promise((resolve) => {
      const entry = this.requireModel(model)
      resolve({
        provider,
        id: entry.id,
        name: entry.name,
        inputModalities: [...entry.input],
        context: { contextWindow: entry.contextWindow },
        defaultMaxTokens: entry.maxTokens,
      })
    })
  }

  /**
   * Measure images through the selected protocol using its own nested route.
   * @param _provider - registered OpenClacky provider.
   * @param model - exact model id.
   * @returns the transport estimate, or undefined to use neutral estimates for Converse.
   */
  override imageRequestPricing(_provider: string, model: string) {
    const entry = this.catalog.find(candidate => candidate.id === model)
    if (!entry) return undefined
    const { route, adapter } = this.routes[entry.protocol]
    return adapter.imageRequestPricing(route, model)
  }

  /**
   * Stream one request through the protocol the model speaks.
   * @param options - the assembled request.
   * @returns harness stream chunks from the selected transport.
   */
  override stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const entry = this.requireModel(options.model)
    const { route, adapter } = this.routes[entry.protocol]
    const vision = entry.input.includes('image')
    const tools = !('purpose' in options) && entry.protocol !== 'bedrock-converse' ? options.tools : undefined
    const messages = this.ctx && vision ? projectDocumentPreviews(this.ctx, options.messages, tools) : options.messages
    return completeCacheUsage(adapter.stream({ ...options, provider: route, messages }))
  }

  /** Reject stale session selections before a transport can submit a billable request. */
  private requireModel(model: string): OpenclackyModel {
    const entry = this.catalog.find(candidate => candidate.id === model)
    if (!entry) throw new LlmError('This OpenClacky model is unavailable. Select another model.', 'UNKNOWN_MODEL')
    return entry
  }
}
