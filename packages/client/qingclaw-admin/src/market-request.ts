import { HarnessError } from '@deepseek-ai/dsh-error'
import { CONTROL_PATH, type PluginAudience } from './types.ts'

/** Maximum number of accounts the website accepts per private listing. */
export const MAX_TESTERS = 500

type ShellTransport = { __DSH_TRANSPORT__?: { fetch?: (url: URL, init: RequestInit) => Promise<Response> } }

/**
 * The Host attaches the signed-in account to marketplace requests.
 * @param action - operation dispatched by the Host administration route.
 * @param signal - cancels the HTTP request.
 * @param options - query parameters, write mode and optional package audience for the JSON body.
 * @returns JSON payload from the website.
 */
export async function marketRequest<T>(action: string, signal: AbortSignal, options: {
  post?: boolean
  params?: Record<string, string>
  audience?: PluginAudience | undefined
} = {}): Promise<T> {
  const url = new URL(CONTROL_PATH.slice(1), document.baseURI)
  url.search = new URLSearchParams({ action, ...options.params }).toString()
  const carrier = (globalThis as ShellTransport).__DSH_TRANSPORT__?.fetch ?? globalThis.fetch
  const response = await carrier(url, {
    method: options.post ? 'POST' : 'GET', signal,
    body: options.audience ? JSON.stringify(options.audience) : null,
    headers: options.post ? { 'content-type': 'application/json' } : {},
  })
  const payload: unknown = await response.json().catch(() => undefined)
  if (!response.ok || payload === undefined) {
    if (action === 'list' && response.status === 404) throw new HarnessError('listing_api_unavailable', 'QINGCLAW_MARKET_LISTING_UNAVAILABLE')
    if ((action === 'list-with-audience' || action === 'audience') && response.status === 404) {
      throw new HarnessError('audience_unavailable', 'QINGCLAW_MARKET_AUDIENCE_UNAVAILABLE')
    }
    const details = payload && typeof payload === 'object' ? payload as Record<string, unknown> : {}
    const message = typeof details.message === 'string' ? details.message : details.error
    throw new HarnessError(typeof message === 'string' ? message : `HTTP ${response.status}`, 'QINGCLAW_MARKET_REQUEST_FAILED', { cause: response.status })
  }
  return payload as T
}
