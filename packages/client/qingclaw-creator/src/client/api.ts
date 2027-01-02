import { HarnessError } from '@deepseek-ai/dsh-error'
import { CREATOR_PATH, type CreatorPackage } from '../types.ts'

type Transport = { __DSH_TRANSPORT__?: { fetch?(url: URL, init: RequestInit): Promise<Response> } }
/**
 * Use the shell's owner-peer transport when running in Desktop.
 * @param url - Host route to request.
 * @param init - HTTP method, request body and cancellation settings.
 * @returns HTTP response from the Host.
 */
export function creatorFetch(url: URL, init: RequestInit): Promise<Response> {
  const transport = (globalThis as Transport).__DSH_TRANSPORT__
  return transport?.fetch?.(url, init) ?? globalThis.fetch(url, init)
}

async function request<T>(action: string, signal: AbortSignal, post = false, fields: Record<string, string> = {}): Promise<T> {
  const url = new URL(CREATOR_PATH.slice(1), document.baseURI)
  url.search = new URLSearchParams({ action, ...fields }).toString()
  const response = await creatorFetch(url, { method: post ? 'POST' : 'GET', headers: post ? { 'content-type': 'application/json' } : {}, signal })
  if (response.status === 204) return undefined as T
  const data: unknown = await response.json().catch(() => null)
  if (!response.ok || data === null) {
    const detail = data && typeof data === 'object' ? data : {}
    const message = 'message' in detail && typeof detail.message === 'string' ? detail.message : ''
    const error = 'error' in detail && typeof detail.error === 'string' ? detail.error : ''
    throw new HarnessError(message || error || `HTTP ${response.status}`, 'QINGCLAW_CREATOR_REQUEST_FAILED', { cause: response.status })
  }
  return data as T
}

type InventoryRow = Omit<CreatorPackage, 'name' | 'title'> & { package_name: string }
interface Application {
  id: number
  package_name: string
  version: string
  title?: string
  state: string
  current?: boolean
  audience?: 'all' | 'selected'
  version_audience?: boolean
  listing_blocked_by_version?: boolean
  error?: string
}

/** Prefer the listed application's title, then the most recent one, then the package name. */
function packageTitles(publications: Application[]): Map<string, string> {
  const chosen = new Map<string, { title: string; current: boolean; id: number }>()
  for (const item of publications) {
    const title = item.title?.trim()
    if (!title) continue
    const current = item.current === true
    const prior = chosen.get(item.package_name)
    if (!prior || (current && !prior.current) || (current === prior.current && item.id > prior.id)) {
      chosen.set(item.package_name, { title, current, id: item.id })
    }
  }
  return new Map([...chosen].map(([name, item]) => [name, item.title]))
}

/**
 * Join registry history with the most recent application for each immutable package version.
 * @param signal - cancels the inventory and application reads.
 * @returns packages this account can publish with the review state of each published version.
 */
export async function getMyPackages(signal: AbortSignal): Promise<CreatorPackage[]> {
  const [inventory, applications] = await Promise.all([
    request<{ packages: InventoryRow[] }>('packages', signal),
    request<{ publications: Application[] }>('applications', signal),
  ])
  const titles = packageTitles(applications.publications)
  const latest = new Map<string, Application>()
  for (const item of applications.publications) {
    const key = item.package_name + '@' + item.version
    if ((latest.get(key)?.id ?? -1) < item.id) latest.set(key, item)
  }
  return inventory.packages.map(row => ({
    name: row.package_name, title: titles.get(row.package_name) ?? row.package_name,
    description: row.description, latest_version: row.latest_version,
    current_market_version: row.current_market_version ?? null, highest_market_version: row.highest_market_version ?? null,
    versions: row.versions.map((version) => {
      const listing = latest.get(row.package_name + '@' + version.version)
      if (!listing) return version
      return {
        ...version,
        ...(listing.version_audience && listing.current && listing.state === 'published' && listing.audience
          ? { audience: listing.audience } : {}),
        listing_blocked_by_version: listing.state !== 'published' && !!(version.listing_blocked_by_version || listing.listing_blocked_by_version),
        market_state: listing.state === 'published' && listing.current === false ? 'superseded' : listing.state,
        review_note: listing.error ?? null,
      }
    }),
  }))
}

/**
 * Request marketplace review for a version already in the private registry.
 * @param name - scoped registry package name.
 * @param version - exact published version.
 * @param signal - cancels the request.
 * @returns website response for the new listing application.
 */
export function submitListing(name: string, version: string, signal: AbortSignal): Promise<unknown> {
  return request('submit', signal, true, { package_name: name, version })
}
