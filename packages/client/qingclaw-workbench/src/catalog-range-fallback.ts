/** Read version requirements published separately by older QingClaw catalog servers. */
import { parseMarketIndex } from '@deepseek-ai/dsh-plugin-market-index'
import { readBoundedBody } from './feed.ts'
import type { WorkbenchCatalogEntry } from './types.ts'

/**
 * Fill missing requirements from the same site's plugin index for the exact listed npm release.
 * @param entries - validated workbenches, including any requirements supplied by the directory.
 * @param source - URL of the workbench directory.
 * @param timeout - time limit for the optional index request in milliseconds.
 * @param limit - maximum size of the optional response in bytes.
 * @param lifetime - aborts the catalog operation when the Host stops.
 * @param headers - headers from the same directory request, anonymous by default.
 * @returns the original listings with any matching published requirements.
 */
export async function withPublishedWorkbenchRanges(
  entries: WorkbenchCatalogEntry[], source: URL, timeout: number, limit: number, lifetime: AbortSignal,
  headers: Readonly<Record<string, string>> = { Accept: 'application/json' },
): Promise<WorkbenchCatalogEntry[]> {
  if (entries.every(entry => entry.engines !== undefined)) return entries
  const url = new URL('/auth-api/v0/dsh/plugin-market/index.json', source)
  try {
    const response = await fetch(url, { headers, credentials: 'omit', redirect: 'error',
      signal: AbortSignal.any([lifetime, AbortSignal.timeout(timeout)]) })
    if (!response.ok) return entries
    const document: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(await readBoundedBody(response, limit)))
    const index = parseMarketIndex(document, url.href)
    const versionsByName = new Map(index.plugins.map(plugin => [plugin.name, plugin.versions]))
    return entries.map((entry) => {
      if (entry.engines !== undefined) return entry
      const published = versionsByName.get(entry.packageName)?.find(row => row.version === entry.version)
      if (published?.source.type !== 'npm' || !published.source.registry || published.engines.dsh === undefined) return entry
      if (published.source.registry.replace(/\/?$/, '/') !== entry.registry) return entry
      return { ...entry, engines: { dsh: published.engines.dsh } }
    })
  } catch (_unavailableIndex) {
    lifetime.throwIfAborted()
    // The package manager validates the installed archive even when the optional index is unavailable.
    return entries
  }
}
