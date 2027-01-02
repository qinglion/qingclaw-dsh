import { readFile, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { HarnessError } from '@deepseek-ai/dsh-error'
import { writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import { withPublishedWorkbenchRanges } from './catalog-range-fallback.ts'
import { readBoundedBody } from './feed.ts'
import { WORKBENCH_PACKAGE, WORKBENCH_VERSION } from './market-source.ts'
import type { AccountSession } from './registry-auth.ts'
import type { WorkbenchCatalogEntry, WorkbenchCatalogResult } from './types.ts'

/** The private registry the QingClaw catalog publishes to unless a deployment names another one. */
export const OFFICIAL_REGISTRY = 'https://npm.qingclaw.com/'
const PANEL = /^[a-z][a-z0-9._-]{0,127}$/

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function url(value: unknown, source: URL, sameOrigin: boolean): string | undefined {
  if (typeof value !== 'string' || !value.trim()) return
  const address = URL.parse(value, source)
  if (address?.protocol === 'https:' && !address.username && !address.password
    && (!sameOrigin || address.origin === source.origin)) return address.href
}

interface CatalogRow extends WorkbenchCatalogEntry {
  /** Only the current account may see this release and its signed image URLs. */
  readonly preview?: true
}

interface CatalogListings {
  entries: WorkbenchCatalogEntry[]
  publicEntries: WorkbenchCatalogEntry[]
}

/**
 * Read the official directory of plugins verified against this desktop runtime.
 * @param value - the decoded catalog document.
 * @param source - the URL the catalog was fetched from, for same-origin link checks.
 * @param registry - the private registry every entry must name; defaults to the official one.
 * @returns the validated entries, each carrying the registry.
 */
export function parseWorkbenchCatalog(value: unknown, source: URL, registry = OFFICIAL_REGISTRY): CatalogRow[] {
  if (!record(value) || value.schemaVersion !== 1 || !Array.isArray(value.workbenches)
    || value.workbenches.length > 500) throw new HarnessError('Invalid QingClaw workbench catalog', 'WORKBENCH_INVALID_CATALOG')
  const names = new Set<string>()
  const panels = new Set<string>()
  const expectedRegistry = registry.endsWith('/') ? registry : registry + '/'
  return value.workbenches.map((row: unknown) => {
    if (!record(row)) throw new HarnessError('Invalid workbench entry', 'WORKBENCH_INVALID_CATALOG')
    const { packageName, panelId, version, title, description, author, category } = row
    const dsh = record(row.engines) && typeof row.engines.dsh === 'string' ? row.engines.dsh : undefined
    const entryRegistry = row.registry
    // A listed plugin may open from a surface of its own, so only a declared panel id is checked.
    if ((row.preview !== undefined && typeof row.preview !== 'boolean')
      || typeof packageName !== 'string' || !WORKBENCH_PACKAGE.test(packageName) || packageName.length > 214
      || (panelId !== undefined && (typeof panelId !== 'string' || !PANEL.test(panelId)
        || ['plugins', 'qingclaw-workbench'].includes(panelId)))
      || typeof version !== 'string' || !WORKBENCH_VERSION.test(version) || version.length > 255
      || (entryRegistry !== expectedRegistry && entryRegistry !== expectedRegistry.slice(0, -1))
      || typeof title !== 'string' || !title.trim() || typeof description !== 'string'
      || typeof author !== 'string' || typeof category !== 'string'
      || names.has(packageName) || (panelId !== undefined && panels.has(panelId))) {
      throw new HarnessError('Invalid QingClaw workbench entry', 'WORKBENCH_INVALID_CATALOG')
    }
    names.add(packageName)
    if (panelId !== undefined) panels.add(panelId)
    const previewUrl = url(row.previewUrl, source, true)
    const iconUrl = url(row.iconUrl, source, true)
    const previews = Array.isArray(row.previews)
      ? row.previews.slice(0, 8).map(item => url(item, source, true)).filter((item): item is string => item !== undefined)
      : []
    const links = Array.isArray(row.links)
      ? row.links.slice(0, 8).flatMap((item) => {
        if (!record(item)) return []
        const target = url(item.url, source, false)
        const title = typeof item.title === 'string' && item.title.trim() ? item.title.trim().slice(0, 200) : undefined
        const image = url(item.image, source, false)
        return target && title ? [{ url: target, title, ...(image ? { image } : {}) }] : []
      })
      : []
    const repositoryUrl = url(row.repositoryUrl, source, false)
    return { packageName, version, title, description, author, category, registry: expectedRegistry,
      ...(row.preview === true ? { preview: true as const } : {}),
      ...(dsh === undefined ? {} : { engines: { dsh } }),
      ...(panelId === undefined ? {} : { panelId }),
      ...(previewUrl ? { previewUrl } : {}), ...(iconUrl ? { iconUrl } : {}),
      ...(previews.length ? { previews } : {}), ...(links.length ? { links } : {}),
      ...(repositoryUrl ? { repositoryUrl } : {}) }
  })
}

async function fetchWorkbenchCatalog(
  source: URL, timeout: number, limit: number, lifetime: AbortSignal, registry: string, session: AccountSession | null,
): Promise<CatalogListings> {
  const headers: Record<string, string> = { Accept: 'application/json' }
  if (session) Object.assign(headers, session.requestHeaders, { 'X-DSH-Auth-Token': session.token })
  const response = await fetch(source, { headers, credentials: 'omit', redirect: 'error',
    signal: AbortSignal.any([lifetime, AbortSignal.timeout(timeout)]) })
  if (!response.ok) throw new HarnessError(`Workbench catalog HTTP ${response.status}`, 'WORKBENCH_CATALOG_UNAVAILABLE')
  const bytes = await readBoundedBody(response, limit)
  const rows = parseWorkbenchCatalog(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)), source, registry)
  const previews = new Set<string>()
  const visible: WorkbenchCatalogEntry[] = []
  for (const { preview, ...entry } of rows) {
    if (preview) {
      if (!session) continue
      previews.add(entry.packageName)
    }
    visible.push(entry)
  }
  const entries = await withPublishedWorkbenchRanges(visible, source, timeout, limit, lifetime, headers)
  return { entries, publicEntries: entries.filter(entry => !previews.has(entry.packageName)) }
}

interface CatalogOptions {
  /** The private registry every entry must name; absent means the official one. */
  readonly registry?: string
  readonly cacheFile?: string
  readonly cacheTtlMs: number
  readonly maxResponseBytes: number
  readonly fetchTimeoutMs: number
}

/** Source-bound last-good directory for reopening installed panels after an offline restart. */
export class WorkbenchDirectory {
  private readonly filename: string | undefined
  private lastGood: (CatalogListings & { fetchedAt: number; token: string | undefined }) | undefined
  private restoration: Promise<void> | undefined
  private request: { token: string | undefined; result: Promise<WorkbenchCatalogResult> } | undefined
  private readonly registry: string

  constructor(private readonly source: URL, private readonly options: CatalogOptions, private readonly lifetime: AbortSignal) {
    this.filename = options.cacheFile ? join(dirname(options.cacheFile), 'workbench-catalog-v1.json') : undefined
    this.registry = options.registry ?? OFFICIAL_REGISTRY
  }

  private account(session: AccountSession | null): AccountSession | null {
    return session?.origin === this.source.origin ? session : null
  }

  /**
   * Read the last-good catalog and refresh it when required.
   * @param refresh - request an update even if the cache is fresh.
   * @param viewer - current platform session, or null for the public directory.
   * @returns catalog entries and whether they are stale.
   */
  async get(refresh: boolean, viewer: AccountSession | null = null): Promise<WorkbenchCatalogResult> {
    await (this.restoration ??= this.restore())
    this.lifetime.throwIfAborted()
    const session = this.account(viewer)
    const token = session?.token
    if (!refresh && this.lastGood && this.lastGood.token === token && Date.now() - this.lastGood.fetchedAt < this.options.cacheTtlMs) {
      return { entries: this.lastGood.entries, stale: false }
    }
    if (!this.request || this.request.token !== token) {
      const result = this.refresh(session).finally(() => {
        if (this.request?.result === result) this.request = undefined
      })
      this.request = { token, result }
    }
    return this.request.result
  }

  /**
   * Fetch the exact current catalog for a mutation. A cancelled preflight must release its own fetch
   * without aborting other catalog readers or tying the next job to the cancelled request.
   * @param signal - lifetime of this install preflight.
   * @param viewer - account that owns this installation.
   * @returns the currently published entries.
   */
  async forInstall(signal: AbortSignal, viewer: AccountSession | null): Promise<WorkbenchCatalogEntry[]> {
    const catalog = await fetchWorkbenchCatalog(this.source, this.options.fetchTimeoutMs, this.options.maxResponseBytes,
      AbortSignal.any([signal, this.lifetime]), this.registry, this.account(viewer))
    return catalog.entries
  }

  private async restore(): Promise<void> {
    if (!this.filename) return
    let value: unknown
    try {
      if ((await stat(this.filename)).size > this.options.maxResponseBytes * 3 + 4096) return
      value = JSON.parse(await readFile(this.filename, 'utf8'))
    } catch (_unreadableCache) {
      return
    }
    if (!record(value) || value.source !== this.source.href) return
    if (typeof value.fetchedAt !== 'number' || !Number.isFinite(value.fetchedAt) || value.fetchedAt > Date.now()) return
    // A previous client cached just the cards. Refresh once to fill in release requirements.
    const fetchedAt = value.compatibility === 1 ? value.fetchedAt : -Infinity
    try {
      const entries = parseWorkbenchCatalog(value, this.source, this.registry).filter(entry => !entry.preview)
      this.lastGood = { entries, publicEntries: entries, fetchedAt, token: undefined }
    } catch (_invalidCachedCatalog) { /* A malformed cached directory must be fetched again. */ }
  }

  private async refresh(session: AccountSession | null): Promise<WorkbenchCatalogResult> {
    let catalog: CatalogListings
    try {
      catalog = await fetchWorkbenchCatalog(this.source, this.options.fetchTimeoutMs, this.options.maxResponseBytes,
        this.lifetime, this.registry, session)
    } catch (cause) {
      this.lifetime.throwIfAborted()
      if (this.lastGood) return { entries: this.lastGood.publicEntries, stale: true }
      throw cause
    }
    this.lifetime.throwIfAborted()
    const { entries, publicEntries } = catalog
    const token = session?.token
    if (!this.request || this.request.token !== token) throw new HarnessError('Workbench account changed', 'WORKBENCH_ACCOUNT_CHANGED')
    const fetchedAt = Date.now()
    this.lastGood = { entries, publicEntries, fetchedAt, token }
    if (this.filename) {
      const data = JSON.stringify({ source: this.source.href, fetchedAt, schemaVersion: 1, compatibility: 1, workbenches: publicEntries })
      try { await writeFileAtomic(this.filename, data, { mode: 0o600, dirMode: 0o700 }) }
      catch (_cacheWriteFailed) { /* Keep fresh online entries when the optional disk cache is unwritable. */ }
    }
    return { entries, stale: false }
  }
}
