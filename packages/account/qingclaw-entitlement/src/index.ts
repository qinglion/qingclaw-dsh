/**
 * QingClaw licence gate: while the signed-in account does not hold the
 * professional licence, it remembers the workbenches that were enabled, turns
 * them off, and turns that same set back on once the licence returns.
 *
 * The plugin owns no model-facing surface. Disabling a workbench bundle stops
 * its Loader rows, so its tools, prompts, remotes, and timers leave with the
 * fiber; restoring the bundle starts those rows again.
 * @module @qinglion/dsh-qingclaw-entitlement
 */
import { readFile, rm } from 'node:fs/promises'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import { dshPath } from '@deepseek-ai/dsh-home-paths'
import type { BundleInfo as ManagerBundleInfo, PluginEntryId, PluginInfo } from '@deepseek-ai/dsh-plugin-manager/types'
import type {} from '@deepseek-ai/dsh-deepseek-account'
import type {} from './events.ts'

/** One profile bundle as the plugin manager reports it. */
type BundleInfo = Pick<ManagerBundleInfo, 'name' | 'installed' | 'enabled' | 'availability' | 'source'>

interface SelectionResult {
  readonly application: string
  readonly error?: { readonly code?: string }
}

type DirectPlugin = Pick<PluginInfo, 'moduleName' | 'enabled'> & { readonly entryId?: PluginEntryId; readonly patchId: string }

/** The plugin-manager slice this gate drives. */
interface BundleManager {
  listBundles(): Promise<readonly BundleInfo[]>
  listDirectProfilePlugins(): Promise<readonly DirectPlugin[]>
  setBundleEnabled(name: string, enabled: boolean, source: string): Promise<SelectionResult>
  setPluginEnabledWithModule(
    id: PluginEntryId | undefined, enabled: boolean, expectedModule: string, patchId?: string,
  ): Promise<SelectionResult>
  suspendAnonymousProfilePlugins(
    match: (moduleName: string) => boolean, beforeSuspend: (rows: readonly PluginRowIdentity[]) => Promise<void>,
  ): Promise<SelectionResult & { readonly changed: boolean }>
}

/** The professional licence the account holds right now. */
interface Licence {
  readonly active: boolean
  readonly plan: string | null
  readonly endsAt: string | null
  /** When the Host last observed this value; a cached row is usable offline. */
  readonly checkedAt: number
  /** False when no account grant is stored; absent on a cache written before this field existed. */
  readonly signedIn?: boolean
}

/** The market identifies its own installed releases and supplies display titles. */
interface WorkbenchReader {
  marketBundleSource(bundle: BundleInfo): string | undefined
  isReservedPackage(name: string): boolean
  getWorkbenchCatalog(refresh: boolean): Promise<{
    readonly entries: readonly { readonly packageName: string; readonly title: string }[]
  }>
}

/** One account profile response, narrowed to the licence fields. */
interface AccountProfile {
  readonly plan?: string | null
  readonly subscriptionEndsAt?: string | null
  readonly subscriptionActive?: boolean | null
}

/** The account slice used when the product workbench service is absent. */
interface AccountReader {
  getPlatformSession(): Promise<unknown>
  getProfile(client: {
    version: string
    locale: string
    timezoneOffsetSeconds: number
  }): Promise<
    | { readonly status: 'ready'; readonly value: AccountProfile }
    | { readonly status: 'failed' }
    | null
  >
}

/** Address of a direct profile row across Host restarts. */
interface PluginRowIdentity {
  readonly patchId: string
  readonly moduleName: string
}

type EntitlementTarget = { readonly name: string; readonly enabled: boolean } & (
  | { readonly kind: 'bundle'; readonly source: string }
  | { readonly kind: 'plugin'; readonly row: PluginRowIdentity; readonly entryId?: PluginEntryId }
)

/** Workbenches enabled when the licence lapsed, restored when it returns. */
interface LockRecord {
  readonly version: 1
  readonly lockedAt: number
  readonly bundles: readonly string[]
  /** Directly configured workbenches have no bundle dependency. */
  readonly plugins?: readonly PluginRowIdentity[]
}

/** Settings for the licence poll and its durable records. */
export interface Config {
  /** How often the licence is re-read; 0 disables the timer. */
  readonly pollMs: number
  /** Absolute file remembering the workbenches the lapse disabled. */
  readonly lockedFile?: string
  /** Absolute file caching the last observed licence for offline starts. */
  readonly licenceFile?: string
  /** Kept for compatibility with older profiles. Authorization checks reserved package names and the saved installation source. */
  readonly fallbackPrefix: string
}

/** Validated config; paths default under the Harness home. */
export const Config = z.object({
  pollMs: z.number().step(1).min(0).max(2_147_483_647).default(10 * 60 * 1000),
  lockedFile: z.string(),
  licenceFile: z.string(),
  fallbackPrefix: z.string().default('@qinglion/'),
})

const SELF = '@qinglion/dsh-qingclaw-entitlement'

/** Read a bare module's complete package name, excluding an optional module subpath. */
function packageOfModule(module: string): string {
  return module.split('/').slice(0, module.startsWith('@') ? 2 : 1).join('/')
}

function isReservedModule(market: WorkbenchReader, module: string): boolean {
  const name = packageOfModule(module)
  return name !== SELF && market.isReservedPackage(name)
}

function targetKey(target: EntitlementTarget): string {
  return target.kind === 'bundle' ? target.name : JSON.stringify([target.row.patchId, target.row.moduleName])
}

function selections(targets: readonly EntitlementTarget[]): Pick<LockRecord, 'bundles' | 'plugins'> {
  const bundles = targets.flatMap(target => target.kind === 'bundle' ? [target.name] : [])
  const plugins = targets.flatMap(target => target.kind === 'plugin' ? [target.row] : [])
  return { bundles, ...plugins.length === 0 ? {} : { plugins } }
}

/** Loader row name this plugin registers under. */
export const name = 'qingclaw-entitlement'

/**
 * Watch the signed-in licence and suspend or restore the workbenches it governs.
 * @param ctx - Host context supplying the plugin manager and account services.
 * @param config - licence poll cadence and durable files.
 */
export function apply(ctx: Context, config: Config): void {
  const lockedFile = config.lockedFile ?? dshPath('state', 'qingclaw-entitlement', 'locked.json')
  const licenceFile = config.licenceFile ?? dshPath('state', 'qingclaw-entitlement', 'licence.json')
  const manager = (): BundleManager | undefined => ctx.get('pluginManager') as BundleManager | undefined
  const workbench = (): WorkbenchReader | undefined => ctx.get('qingclawWorkbench') as WorkbenchReader | undefined
  let running: Promise<void> | undefined
  let closed = false
  let latestCatalog: ReadonlyMap<string, string> | undefined
  let upgradeWatch: ReturnType<typeof setInterval> | undefined
  let selfOperation = false
  const pendingEnables = new Map<string, EntitlementTarget>()

  const warn = (message: string, error?: unknown): void => {
    if (error === undefined) ctx.logger.warn(message)
    else ctx.logger.warn(message, error)
  }

  const readJson = async <T>(file: string): Promise<T | undefined> => {
    try {
      return JSON.parse(await readFile(file, 'utf8')) as T
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      warn(`qingclaw-entitlement: ignored unreadable ${file}`, error)
      return undefined
    }
  }

  const writeJson = async (file: string, value: unknown): Promise<void> => {
    await writeFileAtomic(file, JSON.stringify(value, null, 2) + '\n', { mode: 0o600, dirMode: 0o700 })
  }

  /** Read the live licence from the account profile; an unanswered read stays unknown. */
  const readLicence = async (): Promise<Licence | undefined> => {
    const account = ctx.get('deepseekAccount') as AccountReader | undefined
    if (account === undefined) return undefined
    try {
      if (await account.getPlatformSession() === null) {
        return { active: false, plan: null, endsAt: null, checkedAt: Date.now(), signedIn: false }
      }
      const result = await account.getProfile({
        version: process.env.DSH_CLIENT_VERSION ?? '0.0.0',
        locale: 'zh-CN',
        timezoneOffsetSeconds: -new Date().getTimezoneOffset() * 60,
      })
      if (result === null || result.status !== 'ready') return undefined
      const plan = result.value.plan ?? null
      const endsAt = result.value.subscriptionEndsAt ?? null
      const active = plan === 'pro'
        && (endsAt === null || Date.parse(endsAt) > Date.now())
        && result.value.subscriptionActive === true
      return { active, plan, endsAt, checkedAt: Date.now(), signedIn: true }
    } catch (error) {
      warn('qingclaw-entitlement: the account service could not answer the licence read', error)
      return undefined
    }
  }

  /** Use the live value when present, otherwise the cached row while its date still runs. */
  const currentLicence = async (): Promise<Licence | undefined> => {
    const cached = await readJson<Licence>(licenceFile)
    const observed = await readLicence()
    if (observed !== undefined) {
      try {
        await writeJson(licenceFile, observed)
      } catch (error) {
        warn('qingclaw-entitlement: could not cache the observed licence', error)
      }
      return observed
    }
    if (cached === undefined) return undefined
    const endsAt = cached.endsAt === null ? undefined : Date.parse(cached.endsAt)
    return { ...cached, active: cached.active && (endsAt === undefined || endsAt > Date.now()) }
  }

  /** Catalog titles by package name, or undefined when the catalog cannot answer. */
  const catalogEntries = async (): Promise<ReadonlyMap<string, string> | undefined> => {
    const market = workbench()
    if (market === undefined) return undefined
    try {
      const catalog = await market.getWorkbenchCatalog(false)
      latestCatalog = new Map(catalog.entries.map(entry => [entry.packageName, entry.title]))
      return latestCatalog
    } catch (error) {
      warn('qingclaw-entitlement: the workbench catalog is unavailable', error)
      return undefined
    }
  }

  /** Inventory both selected bundles and reserved workbenches referenced directly in the profile patch. */
  const eligibleTargets = async (manager: BundleManager, market: WorkbenchReader): Promise<EntitlementTarget[]> => {
    const targets: EntitlementTarget[] = []
    for (const bundle of await manager.listBundles()) {
      if (bundle.name === SELF || !bundle.installed || bundle.availability !== 'profile') continue
      const source = market.isReservedPackage(bundle.name) ? bundle.source : market.marketBundleSource(bundle)
      if (source === undefined) continue
      targets.push({ kind: 'bundle', name: bundle.name, enabled: bundle.enabled, source })
    }
    for (const plugin of await manager.listDirectProfilePlugins()) {
      if (!isReservedModule(market, plugin.moduleName)) continue
      targets.push({ kind: 'plugin', name: packageOfModule(plugin.moduleName), enabled: plugin.enabled,
        ...plugin.entryId === undefined ? {} : { entryId: plugin.entryId },
        row: { patchId: plugin.patchId, moduleName: plugin.moduleName } })
    }
    return targets
  }

  /** Run one manager toggle without letting the gate react to its own operation. */
  const setEnabled = async (bundles: BundleManager, target: EntitlementTarget, enabled: boolean): Promise<SelectionResult> => {
    selfOperation = true
    try {
      if (target.kind === 'bundle') return await bundles.setBundleEnabled(target.name, enabled, target.source)
      if (target.entryId !== undefined) return await bundles.setPluginEnabledWithModule(target.entryId, enabled, target.row.moduleName)
      return await bundles.setPluginEnabledWithModule(undefined, enabled, target.row.moduleName, target.row.patchId)
    } finally {
      selfOperation = false
    }
  }

  /** Remember the finished set and disable every enabled workbench. */
  const lock = async (): Promise<void> => {
    const bundles = manager()
    const market = workbench()
    if (bundles === undefined || market === undefined) return
    const enabled = (await eligibleTargets(bundles, market)).filter(target => target.enabled)
    const existing = await readJson<LockRecord>(lockedFile)
    let recorded = existing !== undefined
    const record = async (anonymous: readonly PluginRowIdentity[] = []): Promise<void> => {
      if (recorded) return
      const selection = selections(enabled)
      const plugins = [...selection.plugins ?? [], ...anonymous]
      await writeJson(lockedFile, { version: 1, lockedAt: Date.now(), bundles: selection.bundles,
        ...plugins.length === 0 ? {} : { plugins } })
      recorded = true
    }
    try {
      const result = await bundles.suspendAnonymousProfilePlugins(module => isReservedModule(market, module), record)
      if (result.application !== 'applied' && result.application !== 'restart-required') {
        warn(`qingclaw-entitlement: could not suspend anonymous workbenches (${result.error?.code ?? result.application})`)
        if (existing === undefined && recorded && !result.changed) {
          await rm(lockedFile, { force: true })
          recorded = false
        }
      }
    } catch (error) {
      warn('qingclaw-entitlement: could not suspend anonymous workbenches', error)
    }
    if (enabled.length === 0) return
    if (!recorded) {
      try {
        await record()
      } catch (error) {
        warn('qingclaw-entitlement: could not record the enabled workbenches; leaving them running', error)
        return
      }
    }
    for (const target of enabled) {
      try {
        const result = await setEnabled(bundles, target, false)
        if (result.application !== 'applied' && result.application !== 'restart-required') {
          warn(`qingclaw-entitlement: could not disable ${target.name} (${result.error?.code ?? result.application})`)
        }
      } catch (error) {
        warn(`qingclaw-entitlement: could not disable ${target.name}`, error)
      }
    }
  }

  /** Re-enable the recorded workbenches, dropping names that no longer exist. */
  const restore = async (): Promise<void> => {
    const bundles = manager()
    const market = workbench()
    if (bundles === undefined || market === undefined) return
    const record = await readJson<LockRecord>(lockedFile)
    if (record === undefined) return
    const recordedBundles = new Set(record.bundles)
    const recordedPlugins = record.plugins ?? []
    const pending: EntitlementTarget[] = []
    const targets = await eligibleTargets(bundles, market)
    // A direct row sharing a bundle's row ID is editable before the bundle is selected again.
    const restoreOrder = [...targets.filter(target => target.kind === 'plugin'), ...targets.filter(target => target.kind === 'bundle')]
    for (const target of restoreOrder) {
      const recorded = target.kind === 'bundle' ? recordedBundles.has(target.name)
        : recordedPlugins.some(row => row.patchId === target.row.patchId && row.moduleName === target.row.moduleName)
      if (!recorded || target.enabled) continue
      try {
        const result = await setEnabled(bundles, target, true)
        const code = result.error?.code
        const applied = result.application === 'applied' || result.application === 'restart-required'
        if (!applied && code !== 'not-bundle' && code !== 'unknown-bundle' && code !== 'unknown-plugin') pending.push(target)
      } catch (error) {
        warn(`qingclaw-entitlement: could not restore ${target.name}`, error)
        pending.push(target)
      }
    }
    if (pending.length === 0) {
      await rm(lockedFile, { force: true })
      return
    }
    try {
      await writeJson(lockedFile, { version: record.version, lockedAt: record.lockedAt, ...selections(pending) })
    } catch (error) {
      warn('qingclaw-entitlement: could not keep the remaining restores', error)
    }
  }

  const stopUpgradeWatch = (): void => {
    pendingEnables.clear()
    if (upgradeWatch !== undefined) clearInterval(upgradeWatch)
    upgradeWatch = undefined
  }

  /** Re-read the licence every few seconds after a prompt, so a completed payment restores the workbenches promptly. */
  const watchForUpgrade = (): void => {
    if (upgradeWatch !== undefined) return
    let remaining = 60
    upgradeWatch = setInterval(() => {
      remaining -= 1
      if (closed || remaining <= 0) { stopUpgradeWatch(); return }
      void reconcile()
    }, 5_000)
    upgradeWatch.unref()
  }

  /** Apply the period rule to a value that may predate its own end date. */
  const effective = (licence: Licence): Licence => {
    if (licence.endsAt === null) return licence
    return { ...licence, active: licence.active && Date.parse(licence.endsAt) > Date.now() }
  }

  /** Ask the browser for the upgrade prompt when a signed-in free user enables a workbench. */
  const noticeEnable = async (target: EntitlementTarget, observed: Licence): Promise<void> => {
    const licence = effective(observed)
    if (licence.active || licence.signedIn !== true) return
    pendingEnables.set(targetKey(target), target)
    watchForUpgrade()
    const catalog = latestCatalog ?? await catalogEntries()
    const title = catalog?.get(target.name)
    ctx.emit('qingclaw-entitlement/upgrade-required', { packageName: target.name, title: title ?? target.name })
  }

  /** Retry the requested enable after payment while the original bundle source or direct row still matches. */
  const restoreAfterUpgrade = async (): Promise<void> => {
    const requested = [...pendingEnables.values()]
    stopUpgradeWatch()
    await restore()
    const bundles = manager()
    if (bundles !== undefined) {
      for (const target of requested) await setEnabled(bundles, target, true)
    }
  }

  const run = async (): Promise<void> => {
    const licence = await currentLicence()
    if (licence === undefined || closed) return
    if (licence.active) await restoreAfterUpgrade()
    else await lock()
  }

  const reconcile = (): Promise<void> => {
    if (closed) return Promise.resolve()
    running ??= run()
      .catch((error: unknown) => { warn('qingclaw-entitlement: a licence reconciliation failed', error) })
      .finally(() => { running = undefined })
    return running
  }

  ctx.on('plugin-manager/operation', (operation) => {
    if (selfOperation) return
    if (operation.phase !== 'started' || operation.stage !== 'enable' || operation.enabled !== true) return
    if (operation.target === null) return
    const target = operation.target
    void (async () => {
      const bundles = manager()
      const market = workbench()
      if (bundles === undefined || market === undefined) return
      const selection = (await eligibleTargets(bundles, market)).find(item =>
        item.kind === 'bundle' ? operation.reason === 'bundle' && item.name === target
          : operation.reason === 'plugin' && item.entryId === target)
      if (selection === undefined) return
      const licence = await currentLicence()
      if (licence?.active === true) await restoreAfterUpgrade()
      else if (licence !== undefined) await noticeEnable(selection, licence)
    })().catch((error: unknown) => { warn('qingclaw-entitlement: could not check the plugin enable', error) })
  })
  ctx.on('plugin-manager/changed', () => { void reconcile() })
  ctx.on('deepseek-account/signed-out', () => { void reconcile() })
  ctx.on('deepseek-account/session-expired', () => { void reconcile() })

  if (config.pollMs > 0) {
    ctx.effect(() => {
      const timer = setInterval(() => { void reconcile() }, config.pollMs)
      timer.unref()
      return () => { clearInterval(timer) }
    }, 'qingclaw-entitlement: licence poll')
  }

  // Account and workbench services may mount after this row; retry early reads before the first poll.
  const retries = [2_000, 15_000].map(delay => setTimeout(() => { void reconcile() }, delay))
  for (const timer of retries) timer.unref()
  ctx.effect(() => () => { for (const timer of retries) clearTimeout(timer) }, 'qingclaw-entitlement: startup retries')

  ctx.effect(() => () => { closed = true; stopUpgradeWatch() }, 'qingclaw-entitlement: lifetime')
  void reconcile()
}
