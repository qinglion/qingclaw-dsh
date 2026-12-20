/** QingClaw web retrieval providers backed by the website's paid tool routes. */
import type { BillingContext } from './billing-context.ts'
import { waitForRequest } from './network-recovery.ts'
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
  date: z.string().nullish(),
})
const searchPayload = z.object({ results: z.array(searchResultItem) })
const fetchPayload = z.object({ content: z.string() })
const errorPayload = z.object({ error: z.object({ message: z.string() }) })

/** Replaceable effects of one provider instance; the defaults use the global transport and a random id. */
export interface QingclawWebToolsDependencies {
  /** Optional billing scope of this provider's initiating Agent. */
  readonly billing?: BillingContext
  /** Absolute base of the website's tool routes, without a trailing slash. */
  readonly baseURL: () => string
  /** Current short model JWT, or undefined while signed out. */
  readonly token: () => Promise<string | undefined>
  /** HTTP transport; defaults to the global `fetch`. */
  readonly request?: typeof fetch
  /** Idempotency id sent with one call; defaults to a random UUID. */
  readonly requestId?: () => string
}

/**
 * One provider registered for both `ctx.web` capabilities.
 *
 * A search or fetch is sent with the caller's short model JWT, so the website
 * can bill it to the same account and never receive the long-lived device
 * grant. Sources and page Markdown are mapped to the provider-neutral seam, so
 * every model route renders the same tool cards.
 */
export class QingclawWebTools implements WebSearchProvider, WebFetchProvider {
  readonly id = QINGCLAW_WEB_PROVIDER_ID
  readonly title = 'QingClaw'
  private readonly deps: QingclawWebToolsDependencies

  /** @param deps - token source, tool-route base, and replaceable transport. */
  constructor(deps: QingclawWebToolsDependencies) {
    this.deps = deps
  }

  /** The account route is mounted, so the provider is always selectable. */
  available(): boolean {
    return true
  }

  /**
   * Search the web through the website's paid route.
   * @param request - one query and the seam's result bound.
   * @param signal - cancellation forwarded to the request.
   * @returns provider-neutral sources in provider order.
   */
  async search(request: WebSearchRequest, signal?: AbortSignal): Promise<WebSearchResult> {
    const parsed = searchPayload.safeParse(await this.post('search', {
      query: request.query,
      count: Math.min(request.maxResults ?? DEFAULT_COUNT, MAX_COUNT),
      need_content: false,
    }, signal))
    if (!parsed.success) {
      throw new WebError('QingClaw web retrieval returned an unexpected search payload.', 'WEB_PROVIDER_ERROR', { cause: parsed.error })
    }
    const sources = parsed.data.results.flatMap(item => item.url.length === 0 ? [] : [ {
      url: item.url,
      ...item.title == null ? {} : { title: item.title },
      ...item.snippet == null ? {} : { snippet: item.snippet },
      ...item.summary == null ? {} : { summary: item.summary },
      ...item.date == null ? {} : { publishedAt: item.date },
    } ])
    return { sources, truncated: false }
  }

  /**
   * Read one page through the website's paid route.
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
    const token = await waitForRequest(this.deps.token(), signal)
    if (token === undefined) {
      throw new WebError('Sign in to QingClaw to use web retrieval.', 'WEB_PROVIDER_CREDENTIAL_MISSING')
    }
    const request = this.deps.request ?? fetch
    let response: Response
    try {
      response = await request(`${this.deps.baseURL().replace(/\/+$/u, '')}/${path}`, {
        method: 'POST',
        headers: {
          ...attribution,
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
          accept: 'application/json',
          'x-qingclaw-request-id': this.deps.requestId?.() ?? randomUUID(),
        },
        body: JSON.stringify(body),
        redirect: 'error',
        ...signal === undefined ? {} : { signal },
      })
    } catch (error) {
      if (signal?.aborted === true) {
        throw new WebError('QingClaw web retrieval was cancelled.', 'WEB_ABORTED', { cause: error })
      }
      throw new WebError('Could not reach QingClaw web retrieval.', 'WEB_PROVIDER_ERROR', { cause: error })
    }
    const text = await response.text()
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch (error) {
      throw new WebError(`QingClaw web retrieval returned invalid JSON (HTTP ${response.status}).`, 'WEB_PROVIDER_ERROR', { cause: error })
    }
    if (!response.ok) {
      const declared = errorPayload.safeParse(parsed)
      const message = declared.success ? declared.data.error.message : `QingClaw web retrieval answered HTTP ${response.status}.`
      throw new WebError(message, response.status === 402 ? 'WEB_PROVIDER_QUOTA' : 'WEB_PROVIDER_ERROR')
    }
    return parsed
  }
}
