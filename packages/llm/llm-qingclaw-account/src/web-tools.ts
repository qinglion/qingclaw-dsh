/** QingClaw web retrieval providers backed by the inference gateway. */
import type { BillingContext } from './billing-context.ts'
import { gatewayTool, type ToolKeys, type ToolTokens } from './gateway-tools.ts'
import { LlmError } from '@deepseek-ai/dsh-llm'
import { randomUUID } from 'node:crypto'
import { WebError } from '@deepseek-ai/dsh-web'
import type {
  WebFetchProvider, WebFetchRequest, WebFetchResult, WebSearchProvider, WebSearchRequest, WebSearchResult,
} from '@deepseek-ai/dsh-web'
import { z } from 'zod'

/** Registry key and picker id of the QingClaw retrieval provider. */
export const QINGCLAW_WEB_PROVIDER_ID = 'qingclaw-tools'

const DEFAULT_COUNT = 10
const MAX_COUNT = 50

const searchResultItem = z.object({
  url: z.string(),
  title: z.string().nullish(),
  snippet: z.string().nullish(),
  summary: z.string().nullish(),
  content: z.string().nullish(),
  date: z.string().nullish(),
})
const searchPayload = z.object({ results: z.array(searchResultItem) })
const fetchPayload = z.object({ content: z.string() })

/** Replaceable effects of one provider instance; the defaults use the global transport and a random id. */
export interface QingclawWebToolsDependencies {
  /** Optional billing scope of this provider's initiating Agent. */
  readonly billing?: BillingContext
  /** Configured inference endpoint. */
  readonly baseURL: () => string
  /** Shared account gateway credentials. */
  readonly keys: ToolKeys
  /** Signed-in website credentials for legacy tool routes. */
  readonly tokens: ToolTokens
  /** HTTP transport; defaults to the global `fetch`. */
  readonly request?: typeof fetch
  /** Idempotency id sent with one call; defaults to a random UUID. */
  readonly requestId?: () => string
}

/**
 * One provider registered for both `ctx.web` capabilities.
 *
 * Search and fetch use the same gateway credential and billing attribution as inference.
 */
export class QingclawWebTools implements WebSearchProvider, WebFetchProvider {
  readonly id = QINGCLAW_WEB_PROVIDER_ID
  readonly title = 'QingClaw'
  readonly extendedSearch = true
  private readonly deps: QingclawWebToolsDependencies

  /** @param deps - gateway credentials, inference endpoint, and replaceable transport. */
  constructor(deps: QingclawWebToolsDependencies) {
    this.deps = deps
  }

  /** The account route is mounted, so the provider is always selectable. */
  available(): boolean {
    return true
  }

  /**
   * Search the web through the inference gateway.
   * @param request - one query and the seam's result bound.
   * @param signal - cancellation forwarded to the request.
   * @returns provider-neutral sources in provider order.
   */
  async search(request: WebSearchRequest, signal?: AbortSignal): Promise<WebSearchResult> {
    const parsed = searchPayload.safeParse(await this.post('search', {
      query: request.query,
      count: Math.min(request.maxResults ?? DEFAULT_COUNT, MAX_COUNT),
      need_content: request.includeContent ?? false,
      ...request.originalQuestion === undefined ? {} : { ori_question: request.originalQuestion },
      ...request.localization === undefined ? {} : { localization: request.localization },
    }, signal))
    if (!parsed.success) {
      throw new WebError('QingClaw web retrieval returned an unexpected search payload.', 'WEB_PROVIDER_ERROR', { cause: parsed.error })
    }
    const sources = parsed.data.results.flatMap(item => item.url.length === 0 ? [] : [ {
      url: item.url,
      ...item.title == null ? {} : { title: item.title },
      ...item.snippet == null ? {} : { snippet: item.snippet },
      ...item.summary == null ? {} : { summary: item.summary },
      ...request.includeContent && item.content?.trim() ? { summary: item.content } : {},
      ...item.date == null ? {} : { publishedAt: item.date },
    } ])
    return { sources, truncated: false }
  }

  /**
   * Read one page through the inference gateway.
   * @param request - the URL to read.
   * @param signal - cancellation forwarded to the request.
   * @returns the page as text, marked successful.
   */
  async fetch(request: WebFetchRequest, signal?: AbortSignal): Promise<WebFetchResult> {
    const parsed = fetchPayload.safeParse(await this.post('fetch', { url: request.url }, signal))
    if (!parsed.success) {
      throw new WebError('QingClaw web retrieval returned an unexpected page payload.', 'WEB_PROVIDER_ERROR', { cause: parsed.error })
    }
    return { url: request.url, statusCode: 200, body: { kind: 'text', content: parsed.data.content }, truncated: false }
  }

  private async post(path: 'search' | 'fetch', body: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    const attribution = this.deps.billing?.tool('tool', undefined, path)
    let text: string
    try {
      const tool = await gatewayTool(this.deps.keys, this.deps.tokens, this.deps.baseURL(), path, signal)
      if (!tool) throw new WebError('Sign in to QingClaw to use web retrieval.', 'WEB_PROVIDER_CREDENTIAL_MISSING')
      const check = (binding: string) => this.deps.billing?.checkTurnLogin(undefined, binding)
      await tool.checkOwner(check)
      const response = await tool.post(this.deps.request ?? fetch, JSON.stringify(body), {
        ...attribution,
        'content-type': 'application/json',
        accept: 'application/json',
        'x-qingclaw-request-id': this.deps.requestId?.() ?? randomUUID(),
      }, signal)
      if (!response.ok) throw await tool.failure(response.status, await response.text().catch(() => ''))
      text = await response.text()
      await tool.checkOwner(check, 'login')
    } catch (error) {
      if (signal?.aborted === true || (error instanceof LlmError && error.code === 'ABORTED')) {
        throw new WebError('QingClaw web retrieval was cancelled.', 'WEB_ABORTED', { cause: error })
      }
      if (error instanceof WebError) throw error
      if (error instanceof LlmError) {
        throw new WebError(error.message, error.code === 'ACCOUNT_QUOTA' ? 'WEB_PROVIDER_QUOTA' : 'WEB_PROVIDER_ERROR', { cause: error })
      }
      throw new WebError('Could not reach QingClaw web retrieval.', 'WEB_PROVIDER_ERROR', { cause: error })
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch (error) {
      throw new WebError('QingClaw web retrieval returned invalid JSON.', 'WEB_PROVIDER_ERROR', { cause: error })
    }
    return parsed
  }
}
