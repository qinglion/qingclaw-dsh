/** Host owner of the QingClaw public learning feed and its last-good cache. */

import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type {} from '@qinglion/dsh-qingclaw-skills'
import type { SkillChange, SkillChangeResult, WorkbenchSkill } from './types.ts'
import { isAbsolute } from 'node:path'
import { readFile } from 'node:fs/promises'
import { HarnessError } from '@deepseek-ai/dsh-error'
import { symbols, type Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { evaluatePluginCompatibility, getDshRuntimeVersion } from '@deepseek-ai/dsh-app-boot'
import { writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import {
  fetchOfficialFeed, parseCacheRecord, serializeCacheRecord, type WorkbenchCacheRecord,
} from './feed.ts'
import type { BundleInfo, ChangeResult, PluginInstallCancellation, PluginInstallRequestId, PluginRegistryAccess } from '@deepseek-ai/dsh-plugin-manager/types'
import type {
  ProEntitlement, WorkbenchActiveInstall, WorkbenchCatalogEntry, WorkbenchCatalogResult, WorkbenchFeedResult, WorkbenchInstallResult,
} from './types.ts'
import { readRegistryReadme } from './readme.ts'
import { OFFICIAL_REGISTRY, WorkbenchDirectory } from './catalog.ts'
import { catalogManagedSource, isReplaceableWorkbench, updateBaseline, workbenchInstallOutcome, workbenchVersionIssue, wouldDowngrade } from './catalog-installation.ts'
import { isReservedWorkbenchPackage, WORKBENCH_PACKAGE, WORKBENCH_VERSION, workbenchArchive } from './market-source.ts'
import { WorkbenchRegistryAccess, type AccountSession, type RegistryAuthorization } from './registry-auth.ts'

export type * from './types.ts'

const DEFAULT_FEED_URL = 'https://qingclaw.com/api/workbench-feed'

/** Minimal native installer the workbench host installs a listed package through. */
interface BundleInstaller {
  readonly [symbols.original]?: BundleInstaller
  cancelInstall(requestId: PluginInstallRequestId): Promise<PluginInstallCancellation>
  listVersionExemptions(): { exemptions: Record<string, string[]> }
  listBundles(options: { names: readonly string[] }): Promise<readonly BundleInfo[]>
  installBundleWithSource(spec: string, options: {
    enabled: boolean
    saveExact: boolean
    registry: string
    expected: { readonly name: string; readonly version: string }
    authToken: string
    requestId: PluginInstallRequestId
  }, prior: {
      readonly name: string
      readonly source: string | null
      readonly replaceLocal?: true
      readonly prefetch?: readonly { name: string; version: string }[]
    }): Promise<Pick<ChangeResult, 'application' | 'error'>>
}

interface InstallJob {
  record: WorkbenchActiveInstall
  readonly completion: PromiseWithResolvers<WorkbenchInstallResult>
  readonly manager: BundleInstaller
  readonly preflight: AbortController
  /** Only explicit bulk updates can share the cache fill. Each job still checks its own release before writing. */
  bulk?: { readonly version: string; prefetched: boolean }
  native: boolean
  cancellation?: Promise<PluginInstallCancellation>
  run(): Promise<WorkbenchInstallResult>
}

/** Keep recent outcomes for short result reads after a completion frame (the catalog holds at most 500 entries). */
const INSTALL_HISTORY_LIMIT = 512

interface FinishedInstall {
  readonly record: WorkbenchActiveInstall
  readonly result: Promise<WorkbenchInstallResult>
}

interface QueuedSelection {
  readonly installed: Pick<BundleInfo, 'source' | 'version' | 'availability' | 'installed' | 'enabled'> | undefined
}

/** Minimal account reader used for the professional entitlement gate. */
interface AccountProfileReader {
  getProfile(client: { version: string; locale: string; timezoneOffsetSeconds: number }): Promise<
    | {
      status: 'ready'
      value: { plan?: string | null; subscriptionEndsAt?: string | null; subscriptionActive?: boolean | null }
    }
    | { status: 'failed' }
    | null
  >
}

/** Host settings for the public feed boundary and optional durable cache. */
export interface Config {
  /** Catalog feed the workbench market installs from; empty disables the market. */
  readonly feedUrl: string
  /** Private registry every catalog entry must name; deployment-specific, defaults to the official one. */
  readonly registry: string
  /** Absolute owner-private cache file; omission keeps only the process-local last good value. */
  readonly cacheFile?: string
  /** How long a durable catalog cache keeps answering before the next read. */
  readonly cacheTtlMs: number
  /** Deadline of one catalog read. */
  readonly fetchTimeoutMs: number
  /** Maximum number of market updates to download together, including the active job. */
  readonly downloadBatchSize: number
  /** Largest catalog response body the cache accepts. */
  readonly maxResponseBytes: number
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** QingClaw public learning feed service. */
    qingclawWorkbench: QingClawWorkbench
  }
}

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface RemoteErrorDetailsMap {
    /** Public content is unavailable and no last-good cache can be shown. */
    'qingclaw-workbench/feed-unavailable': { readonly reason: 'network' | 'shutdown' }
    /** The private registry needs a signed-in QingClaw account for this read or installation. */
    'qingclaw-workbench/sign-in-required': Record<string, never>
    /** Installing a workbench requires an active professional licence; browsing stays open. */
    'qingclaw-workbench/pro-required': Record<string, never>
  }
}

/** Host-cached public learning feed exposed through the generated `qingclawWorkbench` Remote. */
export default class QingClawWorkbench extends TypertRemoteService {
  static Config = z.object({
    feedUrl: z.string().default(DEFAULT_FEED_URL),
    registry: z.string().default(OFFICIAL_REGISTRY),
    cacheFile: z.string(),
    cacheTtlMs: z.number().step(1).min(0).max(2_147_483_647).default(5 * 60 * 1000),
    fetchTimeoutMs: z.number().step(1).min(1).max(2_147_483_647).default(8_000),
    downloadBatchSize: z.number().step(1).min(1).max(16).default(4),
    maxResponseBytes: z.number().step(1).min(1).max(16 * 1024 * 1024).default(1024 * 1024),
  })

  private get personalSkills() {
    const service = this.ctx.get('qingclawPersonalSkills')
    if (!service) throw new HarnessError('QingClaw skills unavailable', 'WORKBENCH_SKILLS_UNAVAILABLE')
    return service
  }

  /**
   * Load the user-invocable skills offered by the Host.
   * @param sessionId - selected Session, or null for the default preset.
   * @param manage - include inactive personal files in the manager.
   * @param signal - lifetime of the picker or management view.
   * @returns the visible skill directory.
   */
  @Remote
  async listSkills(sessionId: SessionId | null, manage: boolean, signal: AbortSignal): Promise<WorkbenchSkill[]> {
    this.assertOpen()
    return this.personalSkills.list(sessionId, manage, signal)
  }

  /**
   * Request a validated edit to the personal skill directory.
   * @param sessionId - Session whose skill sources the user is managing.
   * @param change - personal file change requested by the user.
   * @returns the file operation outcome.
   */
  @Remote
  async changeSkill(sessionId: SessionId | null, change: SkillChange): Promise<SkillChangeResult> {
    this.assertOpen()
    return this.personalSkills.change(sessionId, change, this.lifetime.signal)
  }

  private readonly feedUrl: URL
  private readonly lifetime = new AbortController()
  private closing = false
  private cacheRead: Promise<void> | undefined
  private lastGood: WorkbenchCacheRecord | undefined
  private pending: Promise<WorkbenchFeedResult> | undefined
  private readonly directory: WorkbenchDirectory
  private readonly registry: WorkbenchRegistryAccess
  private readonly registryAddress: string
  private readonly activeInstalls = new Map<string, InstallJob>()
  private executing: InstallJob | undefined
  private readonly finishedInstalls = new Map<PluginInstallRequestId, FinishedInstall>()
  private readonly installListeners = new Set<() => void>()

  /**
   * Fetch the directory of desktop-compatible workbenches visible to the current account.
   * @param refresh - bypass the cached catalog when true.
   * @returns the listed workbenches with catalog freshness metadata.
   */
  @Remote
  async getWorkbenchCatalog(refresh: boolean): Promise<WorkbenchCatalogResult> {
    this.assertOpen()
    // The public catalog remains available when the credential store is unreadable.
    const session = await this.registry.session().catch(() => null)
    const result = await this.directory.get(refresh, session)
    if (session) await this.registry.session(session)
    if (!result.entries.some(entry => entry.engines)) return result
    const manager = this.ctx.get('pluginManager') as BundleInstaller | undefined
    const exemptions = manager?.listVersionExemptions().exemptions ?? {}
    const runtime = getDshRuntimeVersion()
    const entries = result.entries.map((entry) => {
      const candidateIncompatible = catalogVersionIssue(entry, exemptions, runtime)
      return candidateIncompatible ? { ...entry, candidateIncompatible } : entry
    })
    return { ...result, entries }
  }

  /**
   * Read the document of a version currently listed by the product directory.
   * @param name - the workbench package name.
   * @param version - the exact listed version.
   * @param language - the requested README locale.
   * @returns the README contents, or null when a README is unavailable.
   */
  @Remote
  async getWorkbenchReadme(name: string, version: string, language: string): Promise<string | null> {
    this.assertOpen()
    const session = await this.registry.session()
    const { entry } = await this.listedEntry(name, version, session)
    const { token } = await this.registry.authorization(entry.registry, session)
    return readRegistryReadme(entry, language, this.lifetime.signal, token)
  }

  /**
   * Install one listed version from the private registry for the signed-in account.
   * The registry token is obtained here so that it never leaves the Host process.
   * @param name - the catalog package name.
   * @param version - the exact listed version.
   * @param requestId - the caller's id for the manager's install progress and recovery.
   * @returns the installation outcome the product UI reports.
   */
  @Remote
  async installWorkbench(name: string, version: string, requestId: PluginInstallRequestId): Promise<WorkbenchInstallResult> {
    return this.enqueueInstall(name, version, 'install', requestId).completion.promise
  }

  /**
   * Install a newer listed version over the installed copy, with the same registry grant as an installation.
   * @param name - the catalog package name.
   * @param version - the exact listed version to install over the current one.
   * @param requestId - the caller's id for the manager's install progress and recovery.
   * @returns the installation outcome the product UI reports.
   */
  @Remote
  async updateWorkbench(name: string, version: string, requestId: PluginInstallRequestId): Promise<WorkbenchInstallResult> {
    return this.enqueueInstall(name, version, 'update', requestId).completion.promise
  }

  /**
   * Admit one exact release without holding a transport connection while it waits for other installs.
   * @param name - catalog package name.
   * @param version - selected exact version.
   * @param kind - action requested by the card.
   * @param requestId - unique client id; retries with this id receive the same admission.
   * @param managedVersion - for bulk updates, require this exact market-managed installation at execution.
   * @returns the canonical job, also used for cancellation and reading the final outcome.
   */
  @Remote
  startWorkbenchInstall(name: string, version: string, kind: WorkbenchActiveInstall['kind'],
    requestId: PluginInstallRequestId, managedVersion?: string): Promise<WorkbenchActiveInstall> {
    this.assertOpen()
    const previous = this.finishedInstalls.get(requestId)?.record
    if (previous) {
      if (previous.name !== name || previous.version !== version) throw new HarnessError('Conflicting workbench installation request', 'WORKBENCH_INSTALL_CONFLICT')
      return Promise.resolve(previous)
    }
    return Promise.resolve(this.enqueueInstall(name, version, kind, requestId, managedVersion).record)
  }

  /**
   * Read a settled outcome without holding a connection for an active job.
   * @param requestId - canonical id from admission or a queue snapshot.
   * @returns the recent final outcome, or null if still active or no longer retained.
   */
  @Remote
  getWorkbenchInstallResult(requestId: PluginInstallRequestId): Promise<WorkbenchInstallResult | null> {
    this.assertOpen()
    return this.finishedInstalls.get(requestId)?.result ?? Promise.resolve(null)
  }

  /**
   * Remove a queued/preparing request or cancel the native writer and await restoration.
   * @param requestId - canonical install request.
   * @returns whether cancellation completed, activation already started, or the job already ended.
   */
  @Remote
  async cancelWorkbenchInstall(requestId: PluginInstallRequestId): Promise<PluginInstallCancellation> {
    const job = this.installByRequest(requestId)
    if (!job) return { status: 'not-running' }
    if (job.record.phase === 'applying') return { status: 'too-late' }
    if (job.native) {
      job.cancellation ??= this.cancelNativeInstall(job)
      return job.cancellation
    }
    this.cancelPreflight(job)
    return { status: 'cancelled' }
  }

  /**
   * The installations this Host still runs, so a client that reloaded mid-install can show their progress
   * and await their outcome instead of starting a second installation.
   * @returns one record per in-flight workbench installation, empty when none runs.
   */
  @Remote
  async getActiveInstalls(): Promise<readonly WorkbenchActiveInstall[]> {
    this.assertOpen()
    return Promise.resolve(this.installSnapshot())
  }

  /**
   * Follow the current queue and its execution stages; each frame replaces the previous snapshot.
   * @param signal - lifetime of this client's subscription.
   * @returns active requests in submission order, including the first snapshot after reconnect.
   */
  @Remote({ mode: 'stream' })
  async *watchActiveInstalls(signal: AbortSignal): AsyncIterable<readonly WorkbenchActiveInstall[]> {
    const lifetime = AbortSignal.any([signal, this.lifetime.signal])
    let wake = Promise.withResolvers<void>()
    const changed = (): void => { wake.resolve() }
    this.installListeners.add(changed)
    lifetime.addEventListener('abort', changed, { once: true })
    try {
      while (!lifetime.aborted) {
        yield this.installSnapshot()
        await wake.promise
        wake = Promise.withResolvers<void>()
      }
    } finally {
      this.installListeners.delete(changed)
      lifetime.removeEventListener('abort', changed)
    }
  }

  /**
   * Join an operation from its queued preflight through native installation and any source-checked retry.
   * @param requestId - canonical request id from the queue snapshot.
   * @returns the operation outcome, or null if it settled before the caller joined.
   */
  @Remote
  async waitForWorkbenchInstall(requestId: PluginInstallRequestId): Promise<WorkbenchInstallResult | null> {
    this.assertOpen()
    return this.installByRequest(requestId)?.completion.promise ?? null
  }

  private cancelPreflight(job: InstallJob): void {
    job.preflight.abort()
    job.completion.resolve({ application: 'cancelled' })
    this.finishInstall(job)
  }

  private async cancelNativeInstall(job: InstallJob): Promise<PluginInstallCancellation> {
    try {
      const reply = await job.manager.cancelInstall(job.record.requestId)
      if (reply.status === 'too-late') return reply
      // The first HMR attempt can have just ended. Keep its retry cancelled and confirm the final outcome.
      const outcome = await job.completion.promise
      return outcome.application === 'cancelled' ? { status: 'cancelled' } : { status: 'not-running' }
    } finally {
      delete job.cancellation
    }
  }

  private installSnapshot(): WorkbenchActiveInstall[] {
    return Array.from(this.activeInstalls.values(), job => job.record)
  }

  private installByRequest(id: PluginInstallRequestId): InstallJob | undefined {
    for (const job of this.activeInstalls.values()) if (job.record.requestId === id) return job
    return undefined
  }

  private notifyInstalls(): void {
    for (const notify of this.installListeners) notify()
  }

  private installPhase(job: InstallJob, phase: WorkbenchActiveInstall['phase'], download?: WorkbenchActiveInstall['download']): void {
    const { download: previous, ...record } = job.record
    if (record.phase === phase && previous === download) return
    if (phase === 'running' && (record.phase === 'cancelling' || record.phase === 'applying')) return
    job.record = { ...record, phase, ...download === undefined ? {} : { download } }
    this.notifyInstalls()
  }

  private enqueueInstall(name: string, version: string, kind: WorkbenchActiveInstall['kind'],
    requestId: PluginInstallRequestId, managedVersion?: string): InstallJob {
    this.assertOpen()
    if (!['install', 'update'].includes(kind) || typeof name !== 'string' || name.length > 214 || !WORKBENCH_PACKAGE.test(name)
      || typeof version !== 'string' || version.length > 255 || !WORKBENCH_VERSION.test(version)) {
      throw new HarnessError('Unknown workbench version', 'WORKBENCH_UNKNOWN_VERSION')
    }
    const existing = this.activeInstalls.get(name)
    const withId = this.installByRequest(requestId)
    if (withId && withId !== existing) throw new HarnessError('Conflicting workbench installation request', 'WORKBENCH_INSTALL_CONFLICT')
    if (existing?.record.version === version) return existing
    if (existing) throw new HarnessError('Another version of this workbench is being installed.', 'WORKBENCH_INSTALL_IN_PROGRESS')
    const verb = kind === 'install' ? '安装' : '升级'
    const manager = this.ctx.get('pluginManager') as BundleInstaller | undefined
    if (manager === undefined) throw new HarnessError(`当前运行环境不支持${verb}工作台。`, 'WORKBENCH_UNSUPPORTED')
    // Account and source belong to the selection made at admission, even while another writer owns the profile.
    const waiting = this.executing !== undefined
    const selection = Promise.all([this.registry.session(), waiting ? this.captureSelection(manager, name) : undefined])
    // A queued job may fail this read before the writer releases its turn.
    void selection.catch(() => undefined)
    const completion = Promise.withResolvers<WorkbenchInstallResult>()
    // Short admission callers read failures through getWorkbenchInstallResult after the job leaves the queue.
    void completion.promise.catch(() => undefined)
    const preflight = new AbortController()
    const job: InstallJob = { manager, completion, preflight, native: false,
      ...managedVersion === undefined ? {} : { bulk: { version: managedVersion, prefetched: false } },
      record: { name, version, kind, requestId, phase: waiting ? 'queued' : 'preparing' },
      run: async () => {
        const [session, observed] = await selection
        preflight.signal.throwIfAborted()
        if (observed) await this.registry.session(session)
        const { entry, entries } = await this.listedEntry(name, version, session, preflight.signal)
        preflight.signal.throwIfAborted()
        return this.installListed(entry, entries, job, session, observed)
      },
    }
    this.finishedInstalls.delete(requestId)
    this.activeInstalls.set(name, job)
    this.notifyInstalls()
    this.startNextInstall()
    return job
  }

  private startNextInstall(): void {
    if (this.closing || this.executing) return
    const job = this.activeInstalls.values().next().value
    if (!job) return
    this.executing = job
    this.installPhase(job, 'preparing')
    void job.run().then(
      (outcome) => { job.completion.resolve(outcome); this.finishInstall(job) },
      (cause: unknown) => { job.completion.reject(cause); this.finishInstall(job) },
    )
  }

  private finishInstall(job: InstallJob): void {
    const { name, requestId } = job.record
    // A cancelled preflight may finish after this name has already been retried.
    if (this.activeInstalls.get(name) !== job) return
    this.finishedInstalls.set(requestId, { record: job.record, result: job.completion.promise })
    if (this.finishedInstalls.size > INSTALL_HISTORY_LIMIT) {
      const oldest = this.finishedInstalls.keys().next()
      if (!oldest.done) this.finishedInstalls.delete(oldest.value)
    }
    this.activeInstalls.delete(name)
    if (this.executing === job) this.executing = undefined
    this.notifyInstalls()
    this.startNextInstall()
  }

  private async captureSelection(manager: BundleInstaller, name: string): Promise<QueuedSelection> {
    const bundles = await manager.listBundles({ names: [name] })
    const selected = bundles.find(bundle => bundle.name === name)
    if (!selected) return { installed: undefined }
    return { installed: { ...selected } }
  }

  /** Prime only queued, compatible market updates from this online directory. A cache hit grants no install rights. */
  private queuedDownloads(entries: readonly WorkbenchCatalogEntry[], job: InstallJob): InstallJob[] {
    if (!job.bulk || job.bulk.prefetched || this.config.downloadBatchSize === 1) return []
    const releases = new Map(entries.map(item => [item.packageName, item]))
    const result: InstallJob[] = []
    const exemptions = job.manager.listVersionExemptions().exemptions
    for (const next of this.activeInstalls.values()) {
      if (next === job || !next.bulk || next.bulk.prefetched || next.record.kind !== 'update') continue
      const release = releases.get(next.record.name)
      if (!release || release.version !== next.record.version) continue
      if (release.engines && catalogVersionIssue(release, exemptions, getDshRuntimeVersion())) continue
      result.push(next)
      if (result.length + 1 >= this.config.downloadBatchSize) break
    }
    return result
  }

  /** Install one listed release for the signed-in account and report the outcome. */
  private async installListed(
    entry: WorkbenchCatalogEntry, entries: readonly WorkbenchCatalogEntry[], job: InstallJob,
    session: AccountSession | null, observed?: QueuedSelection,
  ): Promise<WorkbenchInstallResult> {
    const { manager, preflight, record: { kind, requestId } } = job
    if (entry.engines) {
      const incompatible = catalogVersionIssue(entry, manager.listVersionExemptions().exemptions, getDshRuntimeVersion())
      if (incompatible) return { application: 'failed', diagnostic: 'incompatible-version', incompatible }
    }
    const queued = this.queuedDownloads(entries, job)
    const names = [entry.packageName, ...queued.map(next => next.record.name)]
    const inventory = new Map((await manager.listBundles({ names })).map(bundle => [bundle.name, bundle]))
    const installed = inventory.get(entry.packageName)
    const managedVersion = job.bulk?.version
    const baseline = (bundle: QueuedSelection['installed']) => managedVersion === undefined
      ? bundle?.version : updateBaseline(entry.registry, entry.packageName, entry.version, bundle)
    if (observed && (observed.installed?.source !== installed?.source || baseline(observed.installed) !== baseline(installed)
      || observed.installed?.availability !== installed?.availability || observed.installed?.installed !== installed?.installed
      || observed.installed?.enabled !== installed?.enabled || (kind === 'update' && !installed?.installed && !installed?.enabled))) {
      return { application: 'failed', diagnostic: '排队期间插件安装状态已变化，请刷新后重试。' }
    }
    const source = installed === undefined ? undefined : this.marketBundleSource(installed)
    if (managedVersion !== undefined && (kind !== 'update' || source === undefined || baseline(installed) !== managedVersion)) {
      return { application: 'failed', diagnostic: '插件来源或版本已变化，请刷新后重试。' }
    }
    if (source !== undefined && installed && wouldDowngrade(entry, installed)) {
      return { application: 'failed', diagnostic: '已安装的插件版本更高，请刷新插件市场。' }
    }
    const replaceLocal = source === undefined && (installed === undefined
      ? observed === undefined && isReservedWorkbenchPackage(entry.packageName) : isReplaceableWorkbench(installed))
    if (source === undefined && installed !== undefined
      && (installed.installed || installed.enabled || installed.availability !== 'missing') && !replaceLocal) {
      return { application: 'failed', diagnostic: '当前配置已有同名插件，插件目录无法覆盖。' }
    }
    // Sign-in is checked first so a signed-out visitor is asked to sign in
    // rather than told to upgrade; the free plan can browse but cannot install.
    preflight.signal.throwIfAborted()
    const { token } = await this.registry.authorization(entry.registry, session)
    preflight.signal.throwIfAborted()
    const entitlement = await this.getEntitlement()
    if (!entitlement.active) {
      throw new RemoteError('qingclaw-workbench/pro-required', 'Installing a workbench requires the professional licence.', {})
    }
    await this.registry.session(session)
    const archive = workbenchArchive(entry.registry, entry.packageName, entry.version)
    // Managed updates keep the profile selection, even if the old version failed to load.
    const enabled = kind === 'install' || source === undefined || installed?.enabled === true
    // The registry is pinned so a Host fallback registry never becomes the package transport.
    const options = { enabled, saveExact: true, registry: entry.registry,
      expected: { name: entry.packageName, version: entry.version }, authToken: token, requestId }
    this.assertInstallProfile(manager)
    const prefetch: { name: string; version: string }[] = []
    for (const next of queued) {
      const { name, version } = next.record
      const bundle = inventory.get(name)
      if (this.activeInstalls.get(name) !== next || !next.bulk || !bundle || !this.marketBundleSource(bundle)
        || updateBaseline(entry.registry, name, version, bundle) !== next.bulk.version) continue
      next.bulk.prefetched = true
      prefetch.push({ name, version })
    }
    const prefetched = prefetch.length ? { prefetch } : {}
    const prior = replaceLocal
      ? { name: entry.packageName, source: installed?.source ?? null, replaceLocal: true as const }
      : { name: entry.packageName, source: source ?? null, ...prefetched }
    preflight.signal.throwIfAborted()
    job.native = true
    let result = await manager.installBundleWithSource(archive, options, prior)
    // Preserve the running copy through the source-checked replacement if HMR requires one.
    if (!replaceLocal && result.error?.code === 'already-installed' && source !== undefined) {
      if (job.cancellation || job.record.phase === 'cancelling') return { application: 'cancelled' }
      this.assertInstallProfile(manager)
      result = await manager.installBundleWithSource(archive, options, { ...prior, name: entry.packageName, source, replaceLocal: true })
    }
    if (result.application === 'cancelled' && (job.cancellation || job.record.phase === 'cancelling')) return { application: 'cancelled' }
    return workbenchInstallOutcome(result)
  }

  private assertInstallProfile(manager: BundleInstaller): void {
    this.assertOpen()
    // Cordis can wrap the same service in a fresh tracing proxy on every lookup.
    const current = this.ctx.get('pluginManager') as BundleInstaller | undefined
    if ((manager[symbols.original] ?? manager) !== (current?.[symbols.original] ?? current)) {
      throw new HarnessError('安装配置已切换，请在当前配置中重试。', 'WORKBENCH_PROFILE_CHANGED')
    }
  }

  /**
   * Identify an installed bundle managed by the catalog.
   * @param bundle - the installed bundle's profile inventory record.
   * @returns the saved market archive or standard registry dependency for a reserved name.
   */
  marketBundleSource(bundle: Pick<BundleInfo, 'name' | 'installed' | 'availability' | 'source'>): string | undefined {
    return catalogManagedSource(this.registryAddress, bundle)
  }

  /**
   * Check whether QingClaw reserves a complete package name for an official workbench.
   * @param name - the package name as recorded by the Host.
   * @returns whether the official licence applies regardless of its installation source.
   */
  isReservedPackage(name: string): boolean {
    return isReservedWorkbenchPackage(name)
  }

  /**
   * The registry token that authorizes private reads for the signed-in account.
   * Host-only support for the product's other plugins; it has no Remote surface,
   * so the token never reaches the browser.
   * @param registry - the registry URL the caller reads.
   * @returns the bearer token and its expiry.
   */
  registryAuthorization(registry: string): Promise<RegistryAuthorization> {
    return this.registry.authorization(registry)
  }

  /** The catalog entry that names one exact listed version. */
  private async listedEntry(name: string, version: string, session: AccountSession | null, preflight?: AbortSignal) {
    const entries = preflight
      ? await this.directory.forInstall(preflight, session).catch((cause: unknown) => { throw unavailable('network', cause) })
      : (await this.directory.get(false, session)).entries
    const entry = entries.find(item => item.packageName === name && item.version === version)
    if (!entry) throw new HarnessError('Unknown workbench version', 'WORKBENCH_UNKNOWN_VERSION')
    return { entry, entries }
  }

  /** @param ctx - Host context supplying logging and effect ownership. @param config - validated plugin settings. */
  constructor(ctx: Context, private readonly config: Config) {
    super(ctx, 'qingclawWorkbench')
    this.feedUrl = publicHttpUrl(config.feedUrl)
    const origin = publicHttpUrl(process.env.QINGCLAW_PLATFORM_ORIGIN || 'https://qingclaw.com')
    const registry = registryUrl(config.registry)
    this.registryAddress = registry
    this.directory = new WorkbenchDirectory(new URL('/workbenches/index.json', origin),
      { ...config, registry }, this.lifetime.signal)
    this.registry = new WorkbenchRegistryAccess(ctx, this.lifetime.signal)
    ctx.on('plugin-manager/install-state', (progress) => {
      const job = this.installByRequest(progress.requestId)
      if (job?.native) this.installPhase(job, progress.phase === 'installing' ? 'running' : progress.phase, progress.download)
    })
    if (config.cacheFile !== undefined && !isAbsolute(config.cacheFile)) {
      throw new HarnessError('qingclaw-workbench: cacheFile must be absolute', 'WORKBENCH_INVALID_CONFIG')
    }
    const registryAccess: PluginRegistryAccess = {
      scope: '@qinglion',
      registry,
      authorization: () => this.registry.authorization(registry),
    }
    ctx.effect(() => ctx.reflect.provide('pluginRegistryAccess', registryAccess), 'qingclaw-workbench: plugin registry access')
    ctx.effect(() => async () => {
      this.closing = true
      this.lifetime.abort()
      for (const job of this.activeInstalls.values()) {
        if (job.native) continue
        this.cancelPreflight(job)
      }
      await this.pending?.catch(() => undefined)
    }, 'qingclaw-workbench: stop feed refresh')
  }

  /**
   * Read the current public Feed v1 view, refreshing stale content or on explicit request.
   * A failed refresh returns the last good value as stale; without one it fails for the UI to retry.
   * @param refresh - bypass a fresh cache when true.
   * @returns validated content and its freshness source.
   */
  @Remote
  async getFeed(refresh: boolean): Promise<WorkbenchFeedResult> {
    this.assertOpen()
    await (this.cacheRead ??= this.readCache())
    this.assertOpen()
    const cached = this.lastGood
    if (!refresh && cached !== undefined && Date.now() - cached.fetchedAt <= this.config.cacheTtlMs) {
      return { feed: cached.feed, source: 'cache', stale: false }
    }
    if (this.pending !== undefined) return this.pending
    const pending = this.refreshFeed()
    this.pending = pending
    try {
      return await pending
    } finally {
      if (this.pending === pending) this.pending = undefined
    }
  }

  /**
   * Read the signed-in account's QingClaw professional entitlement.
   *
   * A licence counts only while the plan is professional, its period has not
   * ended, and the account's wallet still carries that subscription: an
   * entitlement edited on its own never grants access. The platform answers the
   * same question for registry reads, so both ends agree.
   * @returns the account's Professional plan and current eligibility.
   */
  @Remote
  async getEntitlement(): Promise<ProEntitlement> {
    try {
      const account = this.ctx.get('deepseekAccount') as AccountProfileReader | undefined
      if (account === undefined) return { active: false, plan: null, endsAt: null }
      const result = await account.getProfile({
        version: process.env.DSH_CLIENT_VERSION ?? '0.0.0',
        locale: 'zh-CN',
        timezoneOffsetSeconds: -new Date().getTimezoneOffset() * 60,
      })
      if (result === null || result.status !== 'ready') return { active: false, plan: null, endsAt: null }
      const plan = result.value.plan ?? null
      const endsAt = result.value.subscriptionEndsAt ?? null
      const active = plan === 'pro' && (endsAt === null || Date.parse(endsAt) > Date.now())
        && result.value.subscriptionActive === true
      return { active, plan, endsAt }
    } catch {
      return { active: false, plan: null, endsAt: null }
    }
  }

  private async refreshFeed(): Promise<WorkbenchFeedResult> {
    try {
      const feed = await fetchOfficialFeed({
        url: this.feedUrl,
        timeoutMs: this.config.fetchTimeoutMs,
        maxResponseBytes: this.config.maxResponseBytes,
        signal: this.lifetime.signal,
      })
      this.assertOpen()
      const record: WorkbenchCacheRecord = { version: 1, fetchedAt: Date.now(), feed }
      this.lastGood = record
      await this.writeCache(record)
      this.assertOpen()
      return { feed, source: 'network', stale: false }
    } catch (cause) {
      if (this.closing) throw unavailable('shutdown', cause)
      const fallback = this.lastGood
      if (fallback !== undefined) {
        this.ctx.logger.warn('QingClaw Workbench feed refresh failed; using last-good cache', cause)
        return { feed: fallback.feed, source: 'last-good', stale: true }
      }
      this.ctx.logger.warn('QingClaw Workbench feed is unavailable', cause)
      throw unavailable('network', cause)
    }
  }

  private assertOpen(): void {
    if (this.closing) throw unavailable('shutdown')
  }

  private async readCache(): Promise<void> {
    const filename = this.config.cacheFile
    if (filename === undefined) return
    try {
      this.lastGood = parseCacheRecord(JSON.parse(await readFile(filename, 'utf8')))
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException | null)?.code === 'ENOENT') return
      this.ctx.logger.warn('QingClaw Workbench ignored an invalid feed cache', cause)
    }
  }

  private async writeCache(record: WorkbenchCacheRecord): Promise<void> {
    const filename = this.config.cacheFile
    if (filename === undefined) return
    try {
      await writeFileAtomic(filename, serializeCacheRecord(record), { mode: 0o600, dirMode: 0o700 })
    } catch (cause) {
      // A public network result remains useful when the local optimization cannot be updated.
      this.ctx.logger.warn('QingClaw Workbench could not update its feed cache', cause)
    }
  }
}

/** Compare catalog metadata for one release with the same profile exemptions used at activation. */
function catalogVersionIssue(entry: WorkbenchCatalogEntry, exemptions: Record<string, string[]>, runtime: string) {
  if (entry.engines === undefined) return
  const manifest = { name: entry.packageName, version: entry.version, engines: entry.engines }
  const issue = evaluatePluginCompatibility(manifest, exemptions, runtime)
  return issue && !issue.exempted ? workbenchVersionIssue(issue) : undefined
}

function publicHttpUrl(value: string, name = 'feedUrl'): URL {
  const url = new URL(value)
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.hostname === '') {
    throw new HarnessError(`qingclaw-workbench: ${name} must be an HTTP(S) URL`, 'WORKBENCH_INVALID_CONFIG')
  }
  if (url.username !== '' || url.password !== '') {
    throw new HarnessError(`qingclaw-workbench: ${name} must not contain credentials`, 'WORKBENCH_INVALID_CONFIG')
  }
  return url
}

/** Read one deployment's private registry URL, which catalog entries and reads must share. */
function registryUrl(value: string): string {
  const address = publicHttpUrl(value, 'registry')
  if (address.search !== '' || address.hash !== '') {
    throw new HarnessError('qingclaw-workbench: registry must not carry a query or a fragment', 'WORKBENCH_INVALID_CONFIG')
  }
  return address.pathname.endsWith('/') ? address.href : address.href + '/'
}

function unavailable(reason: 'network' | 'shutdown', cause?: unknown): RemoteError {
  return new RemoteError(
    'qingclaw-workbench/feed-unavailable',
    'QingClaw Workbench content is temporarily unavailable.',
    { reason },
    cause === undefined ? undefined : { cause },
  )
}
