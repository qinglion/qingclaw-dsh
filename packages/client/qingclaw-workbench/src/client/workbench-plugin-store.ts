import { HarnessError } from '@deepseek-ai/dsh-error'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings-account/client'
import type { BundleInfo, PluginInstallRequestId } from '@deepseek-ai/dsh-plugin-manager/types'
import { randomUUID } from '@deepseek-ai/dsh-util-crypto'
import type {} from '@qinglion/dsh-qingclaw-workbench/remote'
import { catalogManagedSource, isReplaceableWorkbench, updateBaseline, workbenchInstallOutcome, workbenchVersionIssue } from '../catalog-installation.ts'
import type {
  ProEntitlement, WorkbenchActiveInstall, WorkbenchCatalogEntry, WorkbenchIncompatibleVersion,
  WorkbenchInstallResult, WorkbenchPendingOperation,
} from '../types.ts'
import { workbenchArchive } from '../market-source.ts'
import type { WorkbenchLocaleKey } from './locales.ts'
import { workbenchPanelIcon } from './WorkbenchPanelIcon.tsx'

/** The client keeps the requested switch position while the Host refreshes its inventory. */
interface WorkbenchOperationView extends WorkbenchPendingOperation {
  readonly targetEnabled?: boolean
}

/** One directory entry projected with this client's inventory, favorites, and operation state. */
export interface WorkbenchPluginItem extends WorkbenchCatalogEntry {
  readonly id: string
  readonly iconUrl?: string
  readonly installed: boolean
  /** The profile has the market release whose source this catalog can manage. */
  readonly marketManaged: boolean
  /** An installed source the catalog can safely enable or disable. */
  readonly toggleable: boolean
  /** Version the profile currently has installed, when the Host reports one. */
  readonly installedVersion?: string
  /** Compatibility failure for the saved installation, rather than the version now listed in the catalog. */
  readonly incompatible?: WorkbenchIncompatibleVersion
  /** A newer catalog version replaces the installed one. */
  readonly updateAvailable: boolean
  /** Whether the installed plugin is enabled in the profile. */
  readonly enabled: boolean
  readonly installable: boolean
  readonly favorite: boolean
  /** A registry installation or update needs the professional licence this signed-in account does not have yet. */
  readonly upgradeRequired: boolean
  readonly restartRequired?: boolean
  /** The operation this row is running; it survives page switches and reloads while the Host runs it. */
  readonly pending?: WorkbenchOperationView
}

/** One failure the market reports through the shell's transient notice, identified by its sequence. */
export interface WorkbenchNotice {
  readonly key: WorkbenchLocaleKey
  readonly seq: number
  readonly versions?: WorkbenchIncompatibleVersion
  readonly pluginName?: string
}

/** An installation rejected by the Host's version compatibility check. */
export class WorkbenchCompatibilityError extends HarnessError {
  constructor(readonly versions: WorkbenchIncompatibleVersion, diagnostic?: string) {
    super(diagnostic ?? 'incompatible-version', 'WORKBENCH_INCOMPATIBLE_VERSION')
    this.name = 'WorkbenchCompatibilityError'
  }
}

/** Installed package README with a resolver for its relative image paths. */
export interface WorkbenchReadmeDocument {
  readonly markdown: string
  readonly resolveImage?: (destination: string) => string | undefined
}

type UpdateTarget = Pick<WorkbenchPluginItem, 'id' | 'title' | 'version' | 'installedVersion'>

/** A panel-independent snapshot of a single click, with one receipt per selected package. */
export interface WorkbenchUpdateBatch {
  readonly targets: readonly UpdateTarget[]
  /** Monotonic time in this renderer, shared across panel mounts. */
  readonly startedAt: number
  readonly completed: number
  readonly failed: readonly UpdateTarget[]
  /** At least one installation lacked a definitive Host reply. Refresh before retrying. */
  readonly unconfirmed?: boolean
  readonly cancelled: number
  readonly restartRequired: boolean
}

/** Catalog, installation and favorite state shared by workbench panels. */
export interface WorkbenchPluginStore {
  readReadme(id: string, version: string, language: string): Promise<WorkbenchReadmeDocument | null>
  load(refresh?: boolean): Promise<readonly WorkbenchPluginItem[]>
  /** The current projection without a Host read, for subscribers reacting to progress. */
  snapshot(): readonly WorkbenchPluginItem[]
  install(id: string): Promise<void>
  update(id: string): Promise<void>
  availableUpdates(selection?: readonly UpdateTarget[]): readonly UpdateTarget[]
  /** Recheck the releases shown by the clicked action, or all eligible updates when omitted. */
  updateAll(selection?: readonly UpdateTarget[]): Promise<void>
  updateBatch(): WorkbenchUpdateBatch | undefined
  dismissUpdateBatch(): void
  cancel(id: string): Promise<void>
  /** Re-read the professional licence, for a viewer back from the subscription page. */
  refreshEntitlement(): Promise<void>
  /** The failure a notice surface must show now, clearing it once that surface dismissed it. */
  notice(): WorkbenchNotice | undefined
  /** Report one localized operation failure as a transient notice. */
  notifyNotice(key: WorkbenchLocaleKey, versions?: WorkbenchIncompatibleVersion, pluginName?: string): void
  /** Clear the notice after its toast finished. */
  dismissNotice(): void
  uninstall(id: string): Promise<void>
  setEnabled(id: string, enabled: boolean): Promise<void>
  setFavorite(id: string, favorite: boolean): void
  subscribe(this: void, listener: () => void): () => void
  dispose(): void
}

const FAVORITES = 'qingclaw.workbench.favorites.v1'

/**
 * Compare two SemVer versions: build metadata is ignored and a prerelease sorts before its release.
 * @param left - the installed version.
 * @param right - the catalog version.
 * @returns a negative number when left precedes right.
 */
export function compareVersions(left: string, right: string): number {
  const parse = (value: string): { core: number[]; pre: string[] } => {
    const [withoutBuild = ''] = value.split('+')
    const [core = '', pre = ''] = withoutBuild.split('-')
    return { core: core.split('.').map(part => (/^\d+$/.test(part) ? Number(part) : 0)), pre: pre === '' ? [] : pre.split('.') }
  }
  const a = parse(left)
  const b = parse(right)
  for (let index = 0; index < 3; index += 1) {
    const order = (a.core[index] ?? 0) - (b.core[index] ?? 0)
    if (order !== 0) return order
  }
  if (a.pre.length === 0 || b.pre.length === 0) return b.pre.length - a.pre.length
  for (let index = 0; index < Math.max(a.pre.length, b.pre.length); index += 1) {
    const one = a.pre[index]
    const two = b.pre[index]
    if (one === undefined) return -1
    if (two === undefined) return 1
    const oneNumeric = /^\d+$/.test(one)
    const twoNumeric = /^\d+$/.test(two)
    if (oneNumeric && twoNumeric) {
      const order = Number(one) - Number(two)
      if (order !== 0) return order
      continue
    }
    if (oneNumeric !== twoNumeric) return oneNumeric ? -1 : 1
    if (one !== two) return one < two ? -1 : 1
  }
  return 0
}

/** The failure code the Host reports when the private registry needs a signed-in account. */
const SIGN_IN_REQUIRED = 'qingclaw-workbench/sign-in-required'

/** The failure code the Host reports when an installation needs the professional licence. */
const PRO_REQUIRED = 'qingclaw-workbench/pro-required'

/** Keep the Host's failure code on the error so the UI can ask for a sign-in instead of a retry. */
function remoteFailure(error: { readonly code: string; readonly message: string }): Error {
  return new HarnessError(error.message, error.code, { cause: error })
}

/**
 * Whether a failed workbench operation needs a signed-in QingClaw account.
 * @param error - failure returned by a Host workbench operation.
 * @returns true when the Host requires account sign-in.
 */
export function needsSignIn(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === SIGN_IN_REQUIRED
}

/**
 * Whether a refused installation needs the professional licence.
 * @param error - failure returned by a Host installation request.
 * @returns true when the Host requires a professional licence.
 */
export function needsPro(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === PRO_REQUIRED
}

/**
 * Choose the next step for an incompatible release.
 * @param issue - plugin and client version requirements from the Host.
 * @returns the locale key for the compatibility notice.
 */
export function compatibilityNoticeKey(issue: WorkbenchIncompatibleVersion): WorkbenchLocaleKey {
  if (issue.clientTooOld) return 'requiresClientUpdate'
  return issue.requiredRange ? 'unsupportedRange' : 'incompatibleVersion'
}

/**
 * Select a notice for a failed plugin action.
 * @param error - failure returned by the Host or the client compatibility check.
 * @param fallback - notice key for the attempted action.
 * @returns the locale key and any version details to display.
 */
export function workbenchFailureNotice(error: unknown, fallback: WorkbenchLocaleKey): [WorkbenchLocaleKey, WorkbenchIncompatibleVersion?] {
  if (error instanceof Error && 'code' in error) {
    if (error.code === 'cancel-too-late') return ['cancelTooLate']
    if (error.code === 'install-outcome-unknown') return ['operationInterrupted']
  }
  if (error instanceof WorkbenchCompatibilityError) return [compatibilityNoticeKey(error.versions), error.versions]
  if (needsSignIn(error)) return ['signInRequired']
  if (needsPro(error)) return ['proRequired']
  return [fallback]
}

function readIds(storage: Storage, key: string): Set<string> {
  try {
    const value: unknown = JSON.parse(storage.getItem(key) ?? '[]')
    return new Set(Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string') : [])
  } catch { return new Set() }
}

function updateId(storage: Storage, key: string, id: string, included: boolean): void {
  const values = readIds(storage, key)
  if (included) values.add(id)
  else values.delete(id)
  storage.setItem(key, JSON.stringify([...values]))
}

/** One running operation, the stage it reached, and the promise that settles it. */
interface PendingOperation {
  readonly view: WorkbenchOperationView
  readonly task?: InstallTask
  readonly promise: Promise<void>
}

interface InstallTask {
  record: WorkbenchActiveInstall
  outcome?: WorkbenchInstallResult['application']
  readonly completion: PromiseWithResolvers<void>
  observed: boolean
  readonly identified: PromiseWithResolvers<void>
  finished: boolean
  probing?: boolean
  cancellation?: Promise<void>
}

/** A disconnected HTTP carrier cannot tell the client whether the Host committed a request. */
function transportFault(error: { readonly code: string; readonly message: string }): boolean {
  return error.code === 'gateway/cancelled' || (error.code === 'gateway/internal' && error.message.startsWith('client api:'))
}

function unknownOutcome(): Error {
  return new HarnessError('Installation outcome unavailable', 'install-outcome-unknown')
}

/**
 * Project the official directory, actual Host inventory and registered main panels.
 * @param ctx - client providing workbench and plugin management remotes.
 * @param storage - browser storage for persisted workbench preferences.
 * @returns shared catalog and installation store.
 */
export function createWorkbenchPluginStore(ctx: Context, storage: Storage = window.localStorage): WorkbenchPluginStore {
  const listeners = new Set<() => void>()
  const sidebars = new Map<string, () => void>()
  const pending = new Map<string, PendingOperation>()
  // Interactive callers report their own errors. Recovered tasks have no caller after a reload.
  const interactive = new WeakSet<Promise<void>>()
  const restartRequired = new Set<string>()
  /** Removals the Host applied to the profile that the installed inventory may still list until a restart. */
  const removed = new Set<string>()
  let entries: readonly WorkbenchCatalogEntry[] = []
  let inventory: readonly BundleInfo[] = []
  let inventoryRevision = 0
  let offline = false
  let installed = new Map<string, string | undefined>()
  /** The catalog releases that can be updated from the profile's saved acquisition source. */
  let managed = new Map<string, string>()
  /** Reserved names with other installations the user can switch to the market release. */
  let replaceable = new Map<string, string | undefined>()
  /** Installed bundles the profile has selected; a disabled one stays installed but inert. */
  let enabledBundles = new Set<string>()
  // Older catalogs omit engine requirements. Remember a rejection for that exact release until the profile or Host changes.
  const rejectedCandidates = new Map<string, WorkbenchIncompatibleVersion>()
  let incompatibleBundles = new Map<string, WorkbenchIncompatibleVersion>()
  /** The signed-in account's professional licence; absent while signed out or when the account cannot answer. */
  let licence: ProEntitlement | undefined
  let batch: WorkbenchUpdateBatch | undefined
  let accountRevision = 0
  const notices: WorkbenchNotice[] = []
  let noticeSeq = 0
  const completed = new Set<PluginInstallRequestId>()
  let queueRevision = 0
  let queueCheck: ReturnType<typeof setTimeout> | undefined
  const stopWaiting = new Set<() => void>()
  let reading: Promise<void> | undefined
  let disposed = false
  const isDisposed = (): boolean => disposed
  const notify = (): void => { if (!disposed) for (const listener of listeners) listener() }
  function showNotice(key: WorkbenchLocaleKey, versions?: WorkbenchIncompatibleVersion, pluginName?: string): void {
    notices.push({ key, seq: ++noticeSeq,
      ...versions === undefined ? {} : { versions }, ...pluginName === undefined ? {} : { pluginName } })
    notify()
  }
  const hasMain = (id: string | undefined): boolean =>
    id !== undefined && ctx.slots.entriesOfSlot('main').some(entry => entry.options.key === id)
  const hasSidebar = (id: string): boolean => ctx.slots.entriesOfSlot('sidebar.panellist').some(entry => entry.options.id === id)

  function syncSidebars(): void {
    // A listed plugin without a panel id opens from a surface it registers itself, so it
    // gets no launcher; the directory still lists it.
    const shown = entries.filter(entry => present(entry.packageName) && hasMain(entry.panelId))
    const keep = new Set(shown.flatMap(entry => entry.panelId === undefined ? [] : [entry.panelId]))
    for (const [id, remove] of sidebars) {
      if (!keep.has(id)) { sidebars.delete(id); remove() }
    }
    for (const entry of shown) {
      const panelId = entry.panelId
      if (panelId === undefined) continue
      // Existing plugins retain ownership of any launcher they registered.
      if (!ctx.slots.spec('sidebar.panellist') || hasSidebar(panelId)) continue
      sidebars.set(panelId, ctx.slots.register({ name: 'sidebar.panellist', id: panelId,
        label: entry.title }, workbenchPanelIcon(entry.iconUrl)))
    }
  }

  /** Whether the profile has this workbench, ignoring a removal the inventory has not caught up with. */
  function present(id: string): boolean {
    return installed.has(id) && !removed.has(id)
  }

  function find(id: string): WorkbenchCatalogEntry {
    const entry = entries.find(item => item.packageName === id)
    if (!entry) throw new HarnessError('工作台目录中找不到该应用', 'WORKBENCH_NOT_FOUND')
    return entry
  }

  function track(id: string, view: WorkbenchOperationView, task: InstallTask | undefined, promise: Promise<void>): void {
    pending.set(id, { view, ...task === undefined ? {} : { task }, promise })
    if (task) scheduleQueueCheck()
    notify()
  }

  function forget(id: string, promise: Promise<void>): void {
    if (pending.get(id)?.promise !== promise) return
    pending.delete(id)
    if (!pending.size) {
      clearTimeout(queueCheck)
      queueCheck = undefined
    }
    notify()
  }

  // A lost RPC must not block the next check. Only bound the wait for a reply.
  // Never time out, cancel or resend an installation based on elapsed time.
  async function localReply<T>(request: Promise<T>, timeoutMs = 5000): Promise<T | undefined> {
    const deadline = Promise.withResolvers<undefined>()
    const stop = (): void => { deadline.resolve(undefined) }
    const timer = setTimeout(stop, timeoutMs)
    stopWaiting.add(stop)
    try {
      return await Promise.race([request, deadline.promise])
    } catch {
      return undefined
    } finally {
      clearTimeout(timer)
      stopWaiting.delete(stop)
    }
  }

  // A stream can lose its last frame without disconnecting. Recheck only the local
  // Host queue while a job is pending, with at most one outstanding check.
  function scheduleQueueCheck(): void {
    if (disposed || queueCheck !== undefined || ![...pending.values()].some(operation => operation.task)) return
    const check = setTimeout(async () => {
      const revision = queueRevision
      const active = await localReply(ctx.remote.qingclawWorkbench.getActiveInstalls())
      if (check !== queueCheck || disposed) return
      queueCheck = undefined
      if (revision === queueRevision && active?.ok) observeQueue(active.value)
      scheduleQueueCheck()
    }, 5000)
    queueCheck = check
  }

  // Managed batch updates pin the exact archive and keep the enabled selection.
  // Publish that commit immediately. Reconcile metadata separately so a slow
  // inventory cannot keep the progress bar open or offer the same update twice.
  async function reconcileUpdate(id: string, version: string | undefined): Promise<void> {
    const revision = ++inventoryRevision
    const entry = entries.find(item => item.packageName === id)
    if (version && entry && managed.has(id)) {
      const source = workbenchArchive(entry.registry, id, version)
      applyInventory(inventory.map((bundle) => {
        if (bundle.name !== id) return bundle
        const updated = { ...bundle, version, source }
        delete updated.error
        return updated
      }))
    }
    for (let attempt = 0; attempt < 2; attempt++) {
      const bundles = await localReply(ctx.remote.pluginManager.listBundles({ names: [id] }))
      if (disposed || revision !== inventoryRevision || pending.has(id)) return
      if (!bundles?.ok) continue
      const current = bundles.value.find(bundle => bundle.name === id)
      const observed = entry && current ? updateBaseline(entry.registry, id, entry.version, current) : current?.version
      if (version && (!observed || compareVersions(observed, version) < 0)) continue
      const next = inventory.filter(bundle => bundle.name !== id)
      if (current) next.push(current)
      inventoryRevision++
      applyInventory(next)
      notify()
      return
    }
  }

  /** Apply one settled installation outcome and reconcile the corresponding inventory. */
  async function settle(id: string, result: WorkbenchInstallResult, candidateVersion?: string): Promise<void> {
    if (disposed) return
    const updating = batch && batch.completed < batch.targets.length && batch.targets.some(target =>
      target.id === id && target.version === candidateVersion)
    const cancelledInstall = candidateVersion !== undefined && result.application === 'cancelled'
    if (updating || cancelledInstall) {
      const committed = !result.incompatible && (result.application === 'applied' || result.application === 'restart-required')
      void reconcileUpdate(id, committed ? candidateVersion : undefined)
      if (cancelledInstall) return
    }
    if (result.incompatible !== undefined) {
      if (candidateVersion === result.incompatible.version) rejectedCandidates.set(id, result.incompatible)
      throw new WorkbenchCompatibilityError(result.incompatible, result.diagnostic)
    }
    if (result.application === 'failed' || result.application === 'cancelled' || result.application === 'overridden') {
      throw new HarnessError(result.diagnostic ?? result.application, 'WORKBENCH_INSTALL_FAILED')
    }
    if (result.application === 'restart-required') restartRequired.add(id)
    if (updating) return
    // Wait out inventory reads started before the Host committed the change, then read the new inventory.
    if (reading) await reading.catch(() => undefined)
    // A transient inventory read error does not change an already confirmed installation.
    await load().catch(() => undefined)
    notify()
  }

  /** The licence the account currently holds, or undefined when it is signed out or cannot answer. */
  async function readEntitlement(): Promise<ProEntitlement | undefined> {
    if (ctx.accountUi.getSnapshot().view?.status !== 'credential-stored') return undefined
    try {
      const answer = await ctx.remote.qingclawWorkbench.getEntitlement()
      return answer.ok ? answer.value : undefined
    } catch {
      // An unanswered read leaves the licence unknown, which keeps the plain installation action.
      return undefined
    }
  }

  async function read(refresh: boolean): Promise<void> {
    const before = inventoryRevision
    const account = accountRevision
    // Bound the whole directory read, including the entitlement check. Abandon
    // its snapshot on timeout so a later retry cannot inherit a stuck read.
    const snapshot = await localReply(Promise.all([
      ctx.remote.qingclawWorkbench.getWorkbenchCatalog(refresh), ctx.remote.pluginManager.listBundles(), readEntitlement(),
    ]), 30_000)
    if (disposed) return
    if (!snapshot) throw unknownOutcome()
    const [catalog, bundles, entitlement] = snapshot
    if (!catalog.ok) throw remoteFailure(catalog.error)
    if (!bundles.ok) throw remoteFailure(bundles.error)
    if (account === accountRevision) licence = entitlement
    entries = catalog.value.entries
    for (const entry of entries) {
      if (entry.engines) rejectedCandidates.delete(entry.packageName)
    }
    offline = catalog.value.stale
    // A slow directory response may carry an inventory from before the receipt.
    const fresh = before === inventoryRevision
    if (fresh) inventoryRevision++
    applyInventory(fresh ? bundles.value : inventory)
    const revision = queueRevision
    const active = await localReply(ctx.remote.qingclawWorkbench.getActiveInstalls())
    if (isDisposed() || revision !== queueRevision) return
    if (!active?.ok) throw unknownOutcome()
    observeQueue(active.value)
  }

  function applyInventory(next: readonly BundleInfo[]): void {
    // pnpm may expose the new manifest before it commits or rolls back. Keep the
    // last confirmed copy for each pending update, even if the file disappears.
    const writing = new Set(batch?.targets.filter(target => pending.get(target.id)?.view.kind === 'update').map(target => target.id))
    inventory = writing.size
      ? [...inventory.filter(bundle => writing.has(bundle.name)), ...next.filter(bundle => !writing.has(bundle.name))]
      : next
    const catalog = new Map(entries.map(entry => [entry.packageName, entry]))
    managed = new Map(inventory.flatMap((bundle) => {
      const registry = catalog.get(bundle.name)?.registry
      const source = registry === undefined ? undefined : catalogManagedSource(registry, bundle)
      return source === undefined ? [] : [[bundle.name, source]]
    }))
    replaceable = new Map(inventory.filter(bundle => !managed.has(bundle.name) && isReplaceableWorkbench(bundle))
      .map(bundle => [bundle.name, bundle.source]))
    installed = new Map(inventory.filter(bundle => bundle.availability !== 'missing'
      && (bundle.installed || bundle.availability === 'installation' || replaceable.has(bundle.name)))
      .map((bundle) => {
        const entry = catalog.get(bundle.name)
        const version = entry && managed.has(bundle.name)
          ? updateBaseline(entry.registry, bundle.name, entry.version, bundle) : bundle.version
        return [bundle.name, version]
      }))
    enabledBundles = new Set(inventory.filter(bundle => bundle.enabled).map(bundle => bundle.name))
    incompatibleBundles = new Map(inventory.flatMap((bundle) => {
      const issue = bundle.error?.incompatible?.[0]
      return issue === undefined ? [] : [[bundle.name, workbenchVersionIssue(issue)]]
    }))
    for (const name of removed) {
      if (!installed.has(name)) removed.delete(name)
    }
    syncSidebars()
  }

  function installView({ kind, phase, download }: WorkbenchActiveInstall): WorkbenchOperationView {
    return { kind, phase, ...download === undefined ? {} : { download } }
  }

  function createTask(record: WorkbenchActiveInstall, fromClick: boolean): InstallTask {
    const completion = Promise.withResolvers<void>()
    const task: InstallTask = { record, completion, observed: !fromClick, identified: Promise.withResolvers<void>(), finished: false }
    if (fromClick) interactive.add(completion.promise)
    else task.identified.resolve()
    void completion.promise.catch((error: unknown) => {
      if (disposed || interactive.has(completion.promise)) return
      const [key, versions] = workbenchFailureNotice(error, record.kind === 'install' ? 'installError' : 'updateError')
      showNotice(key, versions, entries.find(entry => entry.packageName === record.name)?.title ?? record.name)
    })
    track(record.name, installView(record), task, completion.promise)
    return task
  }

  function observeRecord(task: InstallTask, record: WorkbenchActiveInstall): void {
    const current = pending.get(record.name)
    const changed = current?.view.phase !== record.phase || current.view.kind !== record.kind
      || current.view.download?.receivedBytes !== record.download?.receivedBytes
      || current.view.download?.totalBytes !== record.download?.totalBytes
      || current.view.download?.bytesPerSecond !== record.download?.bytesPerSecond
    task.record = record
    task.observed = true
    task.identified.resolve()
    if (changed) track(record.name, installView(record), task, task.completion.promise)
  }

  // Drop the busy state on authoritative removal, independently of the receipt or inventory RPC.
  function release(task: InstallTask): void {
    task.finished = true
    task.identified.resolve()
    forget(task.record.name, task.completion.promise)
    queueRevision++
  }

  function rememberCompletion(id: PluginInstallRequestId): void {
    completed.add(id)
    if (completed.size > 256) {
      const oldest = completed.values().next().value
      if (oldest !== undefined) completed.delete(oldest)
    }
  }

  type Receipt = Awaited<ReturnType<typeof ctx.remote.qingclawWorkbench.getWorkbenchInstallResult>>
  async function readReceipt(id: PluginInstallRequestId, known?: Receipt): Promise<WorkbenchInstallResult | null> {
    for (let attempt = 0; attempt < 3 && !isDisposed(); attempt++) {
      const reply = attempt === 0 && known ? known : await localReply(ctx.remote.qingclawWorkbench.getWorkbenchInstallResult(id))
      if (reply?.ok) return reply.value
      if (reply && !transportFault(reply.error)) throw remoteFailure(reply.error)
    }
    completed.delete(id)
    throw unknownOutcome()
  }

  async function finish(task: InstallTask, confirmed = true, known?: Receipt): Promise<void> {
    if (task.finished) return
    const { requestId, name, version } = task.record
    if (confirmed) rememberCompletion(requestId)
    release(task)
    try {
      let result = await readReceipt(requestId, known)
      if (result === null) {
        // A stream frame captured before a successful admission read can arrive afterwards.
        // Only the Host can distinguish a still-active job from a receipt lost on restart.
        while (!isDisposed()) {
          const revision = queueRevision
          const active = await localReply(ctx.remote.qingclawWorkbench.getActiveInstalls())
          // A missed read is not an empty queue. Keep an acknowledged job
          // observable until a fresh snapshot or receipt says it ended.
          const record = active?.ok ? active.value.find(item => item.requestId === requestId) : task.record
          if (!active?.ok && !confirmed) break
          if (!record || pending.has(name) || isDisposed()) break
          if (revision !== queueRevision) continue
          completed.delete(requestId)
          task.finished = false
          observeRecord(task, record)
          return
        }
        // The first receipt may have been captured just before the job finished.
        if (disposed) throw unknownOutcome()
        result = await readReceipt(requestId)
        if (!result) {
          completed.delete(requestId)
          throw unknownOutcome()
        }
      }
      if (!confirmed) rememberCompletion(requestId)
      task.outcome = result.application
      await settle(name, result, version)
      task.completion.resolve()
    } catch (error) { task.completion.reject(error) }
  }

  // Fast preflight failures may never appear in an active frame. A missing optimistic job only
  // leaves the queue when we can read its receipt; an empty snapshot before admission is normal.
  async function probeUnseen(task: InstallTask): Promise<void> {
    if (task.probing) return
    task.probing = true
    const revision = queueRevision
    const id = task.record.requestId
    try {
      const answer = await localReply(ctx.remote.qingclawWorkbench.getWorkbenchInstallResult(id))
      if (!answer || task.record.requestId !== id) return
      if (answer.ok ? answer.value !== null : !transportFault(answer.error)) await finish(task, true, answer)
    } finally {
      delete task.probing
      if (!disposed && !task.observed && !task.finished && revision !== queueRevision) void probeUnseen(task)
    }
  }

  function observeQueue(records: readonly WorkbenchActiveInstall[]): void {
    if (disposed) return
    queueRevision++
    const names = new Map(records.map(record => [record.name, record]))
    for (const operation of [...pending.values()]) {
      const task = operation.task
      if (!task) continue
      const next = names.get(task.record.name)
      if (!task.observed) {
        if (!next) void probeUnseen(task)
        continue
      }
      if (next && completed.has(next.requestId)) continue
      if (next?.requestId !== task.record.requestId) void finish(task)
    }
    for (const record of records) {
      if (completed.has(record.requestId)) continue
      const current = pending.get(record.name)?.task
      if (current && (current.record.requestId === record.requestId || (!current.observed && current.record.version === record.version))) {
        observeRecord(current, record)
      } else if (!current) {
        createTask(record, false)
      }
    }
  }

  // Admission and the queue stream use separate transports. A short read closes the gap when both
  // the active and terminal frames reached this client before the admission acknowledgement.
  async function reconcileAdmission(task: InstallTask, canonical: boolean): Promise<void> {
    const revision = queueRevision
    const active = await localReply(ctx.remote.qingclawWorkbench.getActiveInstalls())
    if (task.finished || task.observed) return
    if (!active?.ok) {
      if (!canonical) throw unknownOutcome()
      observeRecord(task, task.record)
      return
    }
    const found = active.value.find(record => canonical ? record.requestId === task.record.requestId
      : record.name === task.record.name && record.version === task.record.version)
    if (found) {
      if (revision === queueRevision) observeRecord(task, found)
      else await reconcileAdmission(task, canonical)
    } else { await finish(task, canonical) }
  }

  async function submit(task: InstallTask, managedVersion?: string): Promise<void> {
    const { name, version, kind, requestId } = task.record
    try {
      const guard: [] | [string] = managedVersion === undefined ? [] : [managedVersion]
      // Admission is a short acknowledgement. A missing reply goes through the
      // same read-only reconciliation as a disconnected transport.
      const admission = ctx.remote.qingclawWorkbench.startWorkbenchInstall(name, version, kind, requestId, ...guard)
      const ack = await localReply(admission, 30_000)
      if (task.finished) return
      if (ack && !ack.ok && !transportFault(ack.error)) throw remoteFailure(ack.error)
      if (ack?.ok) {
        if (!task.observed) { queueRevision++; task.record = ack.value }
        task.identified.resolve()
      }
      if (!task.observed) await reconcileAdmission(task, ack?.ok === true)
    } catch (error) {
      if (task.finished || task.observed) return
      release(task)
      task.completion.reject(error)
    }
  }

  async function cancel(id: string): Promise<void> {
    const task = pending.get(id)?.task
    if (!task || task.finished || task.record.phase === 'cancelling') return
    if (task.cancellation) return task.cancellation
    const cancelling = (async () => {
      // An immediate click can predate the acknowledgement, especially when two windows join
      // the same release. Cancel the canonical id confirmed by either the stream or admission.
      await task.identified.promise
      if (task.finished) return
      const reply = await ctx.remote.qingclawWorkbench.cancelWorkbenchInstall(task.record.requestId)
      if (!reply.ok) throw transportFault(reply.error) ? unknownOutcome() : remoteFailure(reply.error)
      if (reply.value.status === 'not-running') { await finish(task); return }
      if (reply.value.status === 'too-late') throw new HarnessError('Activation already started', 'cancel-too-late')
    })()
    task.cancellation = cancelling
    try { await cancelling } finally { delete task.cancellation }
  }

  function candidateIssue(entry: WorkbenchCatalogEntry): WorkbenchIncompatibleVersion | undefined {
    if (entry.engines) return entry.candidateIncompatible
    const rejected = rejectedCandidates.get(entry.packageName)
    return entry.candidateIncompatible ?? (rejected?.version === entry.version ? rejected : undefined)
  }

  function project(): readonly WorkbenchPluginItem[] {
    const favorites = readIds(storage, FAVORITES)
    return entries.map((entry) => {
      const candidateIncompatible = candidateIssue(entry)
      const has = present(entry.packageName)
      const installedVersion = has ? installed.get(entry.packageName) : undefined
      const incompatible = has ? incompatibleBundles.get(entry.packageName) : undefined
      const operation = pending.get(entry.packageName)
      const marketManaged = has && managed.has(entry.packageName)
      const otherSource = has && replaceable.has(entry.packageName)
      return { ...entry, id: entry.packageName, installed: has, installable: (!has || otherSource) && !offline,
        ...candidateIncompatible === undefined ? {} : { candidateIncompatible },
        ...incompatible === undefined ? {} : { incompatible },
        upgradeRequired: !offline && licence?.active === false,
        enabled: !has || enabledBundles.has(entry.packageName),
        favorite: favorites.has(entry.packageName),
        marketManaged,
        toggleable: marketManaged || (otherSource && replaceable.get(entry.packageName) !== undefined),
        updateAvailable: marketManaged && installedVersion !== undefined
          && compareVersions(installedVersion, entry.version) < 0,
        ...(installedVersion === undefined ? {} : { installedVersion }),
        restartRequired: has && restartRequired.has(entry.packageName) && !hasMain(entry.panelId),
        ...operation === undefined ? {} : { pending: operation.view } }
    })
  }

  async function load(refresh = false): Promise<readonly WorkbenchPluginItem[]> {
    if (isDisposed()) return []
    if (!reading || refresh) {
      // Rapid panel switches can queue more than one refresh while the current read finishes.
      while (reading) await reading.catch(() => undefined)
      if (isDisposed()) return []
      const promise = read(refresh)
      reading = promise
      try { await promise } finally { if (reading === promise) reading = undefined }
    } else await reading
    return project()
  }

  async function run(id: string, kind: 'install' | 'update'): Promise<void> {
    const existing = pending.get(id)
    if (existing !== undefined) { interactive.add(existing.promise); return existing.promise }
    // A rendered card already knows its exact release. The Host validates it again at the front of the queue.
    if (entries.length === 0 || offline) {
      await load(offline)
      const adopted = pending.get(id)
      if (adopted !== undefined) { interactive.add(adopted.promise); return adopted.promise }
    }
    const entry = find(id)
    const has = present(id)
    if (kind === 'install' && has && !replaceable.has(id)) return
    if (kind === 'update' && !(has && (managed.has(id) || replaceable.has(id)))) return
    if (offline) throw new HarnessError(kind === 'install' ? '请联网刷新工作台目录后安装' : '请联网刷新工作台目录后更新', 'WORKBENCH_OFFLINE')
    const incompatible = candidateIssue(entry)
    if (incompatible) throw new WorkbenchCompatibilityError(incompatible)
    dismissUpdateBatch()
    return startTask(id, entry.version, kind).completion.promise
  }

  function startTask(name: string, version: string, kind: 'install' | 'update', managedVersion?: string): InstallTask {
    const requestId = randomUUID() as PluginInstallRequestId
    const task = createTask({ name, version, kind, requestId, phase: 'queued' }, true)
    void submit(task, managedVersion)
    return task
  }

  function availableUpdates(selection?: readonly UpdateTarget[]): readonly UpdateTarget[] {
    if (disposed || offline || !licence?.active) return []
    const updates = project().filter(item => item.updateAvailable && !item.candidateIncompatible && !item.pending)
    if (!selection) return updates
    const eligible = new Map(updates.map(item => [item.id, item]))
    return selection.filter((item) => {
      const current = eligible.get(item.id)
      return current?.version === item.version && current.installedVersion === item.installedVersion
    })
  }

  function dismissUpdateBatch(): void {
    if (!batch || batch.completed !== batch.targets.length) return
    batch = undefined
    notify()
  }

  async function updateAll(selection?: readonly UpdateTarget[]): Promise<void> {
    if (pending.size || batch?.unconfirmed || (batch && batch.completed < batch.targets.length)) return
    // A retry covers only failures from the previous click. Neither attempt may
    // switch a local source or reinstall something removed during the refresh.
    const selected = availableUpdates(selection)
    if (!selected.length) return
    const revision = accountRevision
    const initial = { targets: selected, startedAt: performance.now(), completed: 0, failed: [], cancelled: 0,
      restartRequired: batch?.restartRequired ?? false }
    batch = initial
    notify()
    try {
      await load(true)
    } catch (error) {
      batch = undefined
      notify()
      throw error
    }
    const targets = availableUpdates(selected)
    if (!targets.length || pending.size || revision !== accountRevision) {
      batch = undefined
      if (revision !== accountRevision) {
        showNotice('updatesChanged')
        // Let the new account's read finish before offering another attempt.
        await reading?.catch(() => undefined)
      } else if (offline) showNotice('loadError')
      else if (licence?.active === false) showNotice('proRequired')
      else if (!licence) showNotice(ctx.accountUi.getSnapshot().view?.status === 'credential-stored' ? 'loadError' : 'signInRequired')
      else showNotice('updatesChanged')
      return
    }
    batch = { ...initial, targets }
    // Admit the whole selection now. The Host owns serialization and individual
    // cancellation, even if the user switches panels while the queue is running.
    await Promise.all(targets.map(async (target) => {
      const task = startTask(target.id, target.version, 'update', target.installedVersion)
      let failed = false
      let unconfirmed = false
      try {
        await task.completion.promise
      } catch (error) {
        failed = true
        const [key, versions] = workbenchFailureNotice(error, 'updateError')
        unconfirmed = key === 'operationInterrupted'
        if (key !== 'updateError') showNotice(key, versions, target.title)
      }
      if (disposed || !batch) return
      batch = {
        targets,
        startedAt: initial.startedAt,
        completed: batch.completed + 1,
        unconfirmed: batch.unconfirmed || unconfirmed,
        failed: failed ? [...batch.failed, target] : batch.failed,
        cancelled: batch.cancelled + Number(task.outcome === 'cancelled'),
        restartRequired: batch.restartRequired || task.outcome === 'restart-required',
      }
      notify()
    }))
  }

  async function install(id: string): Promise<void> {
    return run(id, 'install')
  }

  async function update(id: string): Promise<void> {
    if (!present(id)) return install(id)
    return run(id, 'update')
  }

  /** Re-read the licence without reloading the directory, for a viewer back from the subscription page. */
  async function refreshEntitlement(): Promise<void> {
    const account = accountRevision
    const next = await readEntitlement()
    if (disposed || account !== accountRevision) return
    licence = next
    notify()
  }

  async function uninstall(id: string): Promise<void> {
    const existing = pending.get(id)
    if (existing !== undefined) return existing.promise
    const promise = (async () => {
      await load(true)
      const entry = find(id)
      const source = managed.get(id)
      if (!present(id) || source === undefined) return
      const result = await ctx.remote.pluginManager.removeBundle(entry.packageName, source)
      if (!result.ok) throw remoteFailure(result.error)
      const { application, error } = result.value
      if (application === 'failed' || application === 'cancelled') {
        throw new HarnessError(error?.diagnostic ?? error?.code ?? application, 'WORKBENCH_REMOVE_FAILED')
      }
      // The profile no longer owns it; the installed inventory may still list it until a restart.
      removed.add(id)
      restartRequired.delete(id)
      await load(true)
      notify()
    })()
    track(id, { kind: 'uninstall', phase: 'applying' }, undefined, promise)
    try { await promise } finally { forget(id, promise) }
  }

  async function setEnabled(id: string, enabled: boolean): Promise<void> {
    const existing = pending.get(id)
    if (existing !== undefined) return existing.promise
    const observed = managed.get(id) ?? replaceable.get(id)
    const promise = (async () => {
      await load(true)
      const entry = find(id)
      const source = managed.get(id) ?? replaceable.get(id)
      if (!present(id) || source === undefined || (observed !== undefined && source !== observed)) return
      const result = await ctx.remote.pluginManager.setBundleEnabled(entry.packageName, enabled, source)
      if (!result.ok) throw remoteFailure(result.error)
      if (result.value.application !== 'overridden') {
        await settle(id, workbenchInstallOutcome(result.value))
        return
      }
      await load(true)
      notify()
    })()
    track(id, { kind: 'toggle', phase: 'applying', targetEnabled: enabled }, undefined, promise)
    try { await promise } finally { forget(id, promise) }
  }

  const changed = (): void => { void load().then(notify, notify) }
  const profileChanged = (): void => { rejectedCandidates.clear(); changed() }
  function clearSidebars(): void {
    for (const remove of sidebars.values()) remove()
    sidebars.clear()
  }
  const disposers = [
    ctx.remote.$on('plugin-manager/changed', profileChanged),
    ctx.on('connection/reset', profileChanged),
    // A licence that starts or lapses elsewhere changes which action the market offers.
    ctx.on('account-ui/change', (state, reset) => {
      if (reset || state.failed) {
        accountRevision++
        licence = undefined
        dismissUpdateBatch()
      }
      // A broken account stream also signals Host shutdown. The next live
      // account frame refreshes the directory once the connection returns.
      if (state.failed) {
        notify()
        return
      }
      if (reset && reading) {
        // A read already in flight belongs to the previous account.
        const current = accountRevision
        const afterRead = (): void => { if (!disposed && accountRevision === current) changed() }
        void reading.then(afterRead, afterRead)
        return
      }
      changed()
    }),
    ctx.slots.subscribe('main', () => { syncSidebars(); notify() }),
    ctx.slots.inject('sidebar.panellist', () => { syncSidebars(); return clearSidebars }),
  ]
  const queueStream = ctx.remote.$stream<readonly WorkbenchActiveInstall[]>({
    name: 'workbench installation queue',
    open: signal => ctx.remote.qingclawWorkbench.watchActiveInstalls(signal),
    ended: () => new HarnessError('Workbench installation queue stream ended', 'WORKBENCH_QUEUE_ENDED'),
  })
  void (async () => {
    for await (const frame of queueStream) {
      observeQueue(frame.value)
      frame.accept()
    }
  })().catch(() => { if (!disposed) changed() })
  const storageChanged = (event: StorageEvent): void => {
    if (event.key === null || event.key === FAVORITES) notify()
  }
  window.addEventListener('storage', storageChanged)
  // Restore already-installed launchers and in-flight installations before the user opens the directory.
  void load().catch(() => undefined)
  return {
    load, snapshot: project, install, update, cancel, uninstall, setEnabled, refreshEntitlement,
    availableUpdates, updateAll, updateBatch: () => batch, dismissUpdateBatch,
    notice: () => notices[0],
    notifyNotice: showNotice,
    dismissNotice() { notices.shift(); notify() },
    async readReadme(id, version, language) {
      const entry = find(id)
      if (entry.version !== version) throw new HarnessError('工作台版本已变更', 'WORKBENCH_VERSION_CHANGED')
      if (installed.get(id) === version) {
        const answer = await ctx.remote.pluginManager.readBundleDetail(id, language, { npmFileSources: [] })
        if (!answer.ok) throw remoteFailure(answer.error)
        if (answer.value.status !== 'found') return null
        const { markdown, path } = answer.value
        return { markdown, resolveImage(destination) {
          if (/^(?:[a-z][a-z\d+.-]*:|\/\/|#)/iu.test(destination)) return undefined
          const query = new URLSearchParams({ bundle: id, document: path, path: destination })
          return new URL('api/plugin-manager/detail-file?' + query.toString(), document.baseURI).href
        } }
      }
      const answer = await ctx.remote.qingclawWorkbench.getWorkbenchReadme(id, version, language)
      if (!answer.ok) throw remoteFailure(answer.error)
      return answer.value === null ? null : { markdown: answer.value }
    },
    setFavorite(id, favorite) { find(id); updateId(storage, FAVORITES, id, favorite); notify() },
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener) } },
    dispose() {
      if (disposed) return
      disposed = true
      clearTimeout(queueCheck)
      for (const stop of stopWaiting) stop()
      for (const { task } of pending.values()) {
        if (!task) continue
        task.finished = true
        task.identified.resolve()
        task.completion.reject(unknownOutcome())
      }
      pending.clear()
      void queueStream.dispose()
      disposers.forEach((dispose) => { dispose() })
      window.removeEventListener('storage', storageChanged)
      listeners.clear()
      clearSidebars()
    },
  }
}
