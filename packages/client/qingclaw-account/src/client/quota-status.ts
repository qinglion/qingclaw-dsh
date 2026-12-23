/** Only the Host can resolve the account credential and query the gateway. */
type Carrier = { __DSH_TRANSPORT__?: { fetch?: (url: URL, init: RequestInit) => Promise<Response> } }

/** A verified credit state or an unavailable read. */
export type QuotaStatus = 'ready' | 'waiting' | 'empty' | 'unavailable'

/**
 * Query credit through the owner transport without submitting a task.
 * @param signal - Cancel when the pause card or current account goes away.
 * @returns A read-only snapshot. An older Host or gateway leaves the result unconfirmed.
 */
export async function checkQuota(signal: AbortSignal): Promise<QuotaStatus> {
  const url = new URL('api/qingclaw/quota-status', document.baseURI)
  const carrier = (globalThis as Carrier).__DSH_TRANSPORT__?.fetch ?? globalThis.fetch
  const response = await carrier(url, { method: 'GET', cache: 'no-store', redirect: 'error', signal })
  if (!response.ok) return 'unavailable'
  const data: unknown = await response.json()
  if (!data || typeof data !== 'object' || !('status' in data)) return 'unavailable'
  const { status } = data
  if (status === 'ready' || status === 'waiting' || status === 'empty') return status
  return 'unavailable'
}
