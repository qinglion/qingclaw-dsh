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
import type { BundleInfo as ManagerBundleInfo } from '@deepseek-ai/dsh-plugin-manager/types'
import type {} from '@deepseek-ai/dsh-deepseek-account'
import type {} from './events.ts'

/** One profile bundle as the plugin manager reports it. */
type BundleInfo = Pick<ManagerBundleInfo, 'name' | 'installed' | 'enabled' | 'availability' | 'source'>

/** The plugin-manager slice this gate drives. */
interface BundleManager {
  listBundles(): Promise<readonly BundleInfo[]>
  setBundleEnabled(name: string, enabled: boolean, source: string): Promise<{
    readonly application: string
    readonly error?: { readonly code?: string }
  }>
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

/** Workbenches enabled when the licence lapsed, restored when it returns. */
interface LockRecord {
  readonly version: 1
  readonly lockedAt: number
  readonly bundles: readonly string[]
}

/** Settings for the licence poll and its durable records. */
export interface Config {
  /** How often the licence is re-read; 0 disables the timer. */
  readonly pollMs: number
  /** Absolute file remembering the workbenches the lapse disabled. */
  readonly lockedFile?: string
  /** Absolute file caching the last observed licence for offline starts. */
  readonly licenceFile?: string
  /** Kept for compatibility with older profiles. Ownership comes from the profile's installation source. */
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
  const pendingEnables = new Map<string, string>()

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

  const ownedSource = (market: WorkbenchReader, bundle: BundleInfo): string | undefined =>
    bundle.name !== SELF && bundle.availability === 'profile' ? market.marketBundleSource(bundle) : undefined

  /** Run one manager toggle without letting the gate react to its own operation. */
  const setEnabled = async (bundles: BundleManager, name: string, enabled: boolean, source: string): Promise<{
    readonly application: string
    readonly error?: { readonly code?: string }
  }> => {
    selfOperation = true
    try {
      return await bundles.setBundleEnabled(name, enabled, source)
    } finally {
      selfOperation = false
    }
  }

  /** Remember the finished set and disable every enabled workbench. */
  const lock = async (): Promise<void> => {
    const bundles = manager()
    const market = workbench()
    if (bundles === undefined || market === undefined) return
    const enabled = (await bundles.listBundles()).flatMap((bundle) => {
      const source = bundle.enabled ? ownedSource(market, bundle) : undefined
      return source === undefined ? [] : [{ name: bundle.name, source }]
    })
    if (enabled.length === 0) return
    if (await readJson<LockRecord>(lockedFile) === undefined) {
      try {
        await writeJson(lockedFile, { version: 1, lockedAt: Date.now(), bundles: enabled.map(bundle => bundle.name) })
      } catch (error) {
        warn('qingclaw-entitlement: could not record the enabled workbenches; leaving them running', error)
        return
      }
    }
    for (const { name, source } of enabled) {
      try {
        const result = await setEnabled(bundles, name, false, source)
        if (result.application !== 'applied' && result.application !== 'restart-required') {
          warn(`qingclaw-entitlement: could not disable ${name} (${result.error?.code ?? result.application})`)
        }
      } catch (error) {
        warn(`qingclaw-entitlement: could not disable ${name}`, error)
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
    const installed = new Map((await bundles.listBundles()).map(bundle => [bundle.name, bundle]))
    const pending: string[] = []
    for (const name of record.bundles) {
      const bundle = installed.get(name)
      const source = bundle === undefined || bundle.enabled ? undefined : ownedSource(market, bundle)
      if (source === undefined) continue
      try {
        const result = await setEnabled(bundles, name, true, source)
        const code = result.error?.code
        const applied = result.application === 'applied' || result.application === 'restart-required'
        if (!applied && code !== 'not-bundle' && code !== 'unknown-bundle') pending.push(name)
      } catch (error) {
        warn(`qingclaw-entitlement: could not restore ${name}`, error)
        pending.push(name)
      }
    }
    if (pending.length === 0) {
      await rm(lockedFile, { force: true })
      return
    }
    try {
      await writeJson(lockedFile, { ...record, bundles: pending })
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
  const noticeEnable = async (target: string, source: string, observed: Licence): Promise<void> => {
    const licence = effective(observed)
    if (licence.active || licence.signedIn !== true) return
    pendingEnables.set(target, source)
    watchForUpgrade()
    const catalog = latestCatalog ?? await catalogEntries()
    const title = catalog?.get(target)
    ctx.emit('qingclaw-entitlement/upgrade-required', { packageName: target, title: title ?? target })
  }

  /** Retry the requested enable after payment while the original market source still owns that name. */
  const restoreAfterUpgrade = async (): Promise<void> => {
    const requested = [...pendingEnables]
    stopUpgradeWatch()
    await restore()
    const bundles = manager()
    if (bundles !== undefined) {
      for (const [name, source] of requested) await setEnabled(bundles, name, true, source)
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
      const bundle = (await bundles.listBundles()).find(item => item.name === target)
      const source = bundle === undefined ? undefined : ownedSource(market, bundle)
      if (source === undefined) return
      const licence = await currentLicence()
      if (licence?.active === true) await restoreAfterUpgrade()
      else if (licence !== undefined) await noticeEnable(target, source, licence)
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
