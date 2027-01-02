import * as appBoot from '@deepseek-ai/dsh-app-boot'
import { Context, symbols } from '@deepseek-ai/cordis'
import { expect, it, vi } from 'vitest'
import type { BundleInfo, PluginInstallCancellation, PluginInstallRequestId } from '@deepseek-ai/dsh-plugin-manager/types'
import { workbenchVersionIssue } from '../src/catalog-installation.ts'
import QingClawWorkbench from '../src/index.ts'
import type { WorkbenchCatalogEntry } from '../src/types.ts'

const requestId = 'host-spec-request' as PluginInstallRequestId

const entry: WorkbenchCatalogEntry = {
  packageName: '@qinglion/desk', version: '1.0.0', registry: 'https://npm.qingclaw.com/',
  panelId: 'desk', title: 'Desk', author: 'QingClaw', category: '', description: '',
}
const reservedEntry: WorkbenchCatalogEntry = { ...entry, packageName: '@qinglion/dsh-smart-review' }

/** The platform's read grant for one signed-in account. */
const grant = {
  username: 'qc-2', password: 'qcn_' + 'c'.repeat(43), registry: 'https://npm.qingclaw.com/',
  expires_at: new Date(Date.now() + 600_000).toISOString(),
}

/** A Host with a listed workbench, one installation implementation, and the account grant it exchanges. */
async function fixture(options: {
  install?: (spec: string, settings: unknown, prior: { name: string; source: string | null; replaceLocal?: true }) => Promise<unknown>
  bundles?: readonly Pick<BundleInfo, 'name' | 'installed' | 'enabled' | 'availability' | 'source'>[]
  remove?: (name: string, source: string) => Promise<unknown>
  cancel?: (id: PluginInstallRequestId) => Promise<PluginInstallCancellation>
  manager?: boolean
  session?: () => { origin: string; token: string } | null
  directoryGate?: Promise<void>
  beforeDirectory?: (signal?: AbortSignal | null) => Promise<void>
  entries?: WorkbenchCatalogEntry[]
  marketIndex?: unknown
  exemptions?: Record<string, string[]>
  plan?: 'pro' | 'free'
  /** Wallet subscription state; a professional plan normally carries one. */
  subscriptionActive?: boolean
} = {}) {
  const ctx = new Context()
  const installBundle = vi.fn(options.install ?? (async () => ({ application: 'applied', changed: true })))
  const cancelInstall = vi.fn(options.cancel ?? (async () => ({ status: 'not-running' as const })))
  const removeBundle = vi.fn(options.remove ?? (async () => ({ application: 'applied' })))
  ctx.provide('deepseekAccount', {
    getPlatformSession: async () => options.session ? options.session() : { origin: 'https://qingclaw.com', token: 'platform-token' },
    getProfile: async () => ({ status: 'ready', value: {
      plan: options.plan ?? 'pro',
      subscriptionEndsAt: null,
      subscriptionActive: options.subscriptionActive ?? (options.plan ?? 'pro') === 'pro',
    } }),
  })
  if (options.manager !== false) ctx.provide('pluginManager', {
    [symbols.tracker]: { property: 'ctx' },
    listBundles: async () => options.bundles?.map(bundle => ({ ...bundle })) ?? [],
    listVersionExemptions: () => ({ exemptions: options.exemptions ?? {} }),
    installBundleWithSource: installBundle,
    cancelInstall,
    removeBundle,
  })
  vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (url, init) => {
    const href = url instanceof Request ? url.url : url.toString()
    if (href.endsWith('/workbenches/index.json')) {
      await options.beforeDirectory?.(init?.signal)
      await options.directoryGate
      return Response.json({ schemaVersion: 1, workbenches: options.entries ?? [entry] })
    }
    if (options.marketIndex && href.endsWith('/auth-api/v0/dsh/plugin-market/index.json')) {
      return Response.json(options.marketIndex)
    }
    if (href.endsWith('/auth-api/v0/dsh/registry/read-grant')) return Response.json(grant)
    if (href.includes('/-/user/org.couchdb.user:')) return Response.json({ token: 'registry-bearer' })
    return new Response(null, { status: 404 })
  }))
  await ctx.plugin(QingClawWorkbench, { feedUrl: 'https://qingclaw.com/api/workbench-feed',
    cacheTtlMs: 300_000, fetchTimeoutMs: 5, maxResponseBytes: 64 * 1024 })
  return { ctx, installBundle, cancelInstall, removeBundle }
}

it('installs one listed version through the native manager with the account registry token', async () => {
  const { ctx, installBundle } = await fixture()
  try {
    expect(await ctx.qingclawWorkbench.installWorkbench(entry.packageName, entry.version, requestId)).toEqual({ application: 'applied' })
    expect(installBundle).toHaveBeenCalledWith('https://npm.qingclaw.com/@qinglion/desk/-/desk-1.0.0.tgz', {
      enabled: true, saveExact: true, registry: entry.registry,
      expected: { name: entry.packageName, version: entry.version }, authToken: 'registry-bearer', requestId,
    }, { name: entry.packageName, source: null })
  } finally { vi.unstubAllGlobals(); await ctx.fiber.dispose() }
})

it('lets a free account browse but refuses to install without the professional licence', async () => {
  const { ctx, installBundle } = await fixture({ plan: 'free' })
  try {
    expect(await ctx.qingclawWorkbench.getWorkbenchCatalog(false)).toMatchObject({
      entries: [expect.objectContaining({ packageName: entry.packageName })],
    })
    await expect(ctx.qingclawWorkbench.installWorkbench(entry.packageName, entry.version, requestId))
      .rejects.toMatchObject({ code: 'qingclaw-workbench/pro-required' })
    expect(installBundle).not.toHaveBeenCalled()
  } finally { vi.unstubAllGlobals(); await ctx.fiber.dispose() }
})

it('refuses a professional plan whose wallet subscription is no longer active', async () => {
  const { ctx, installBundle } = await fixture({ subscriptionActive: false })
  try {
    await expect(ctx.qingclawWorkbench.installWorkbench(entry.packageName, entry.version, requestId))
      .rejects.toMatchObject({ code: 'qingclaw-workbench/pro-required' })
    expect(installBundle).not.toHaveBeenCalled()
  } finally { vi.unstubAllGlobals(); await ctx.fiber.dispose() }
})

it('provides the same account token for private reads and the manager’s scoped package operations', async () => {
  const { ctx } = await fixture()
  try {
    const authorization = await ctx.qingclawWorkbench.registryAuthorization(entry.registry)
    expect(authorization.token).toBe('registry-bearer')
    expect(authorization.expiresAt).toBeGreaterThan(Date.now())
    expect(ctx.pluginRegistryAccess).toMatchObject({ scope: '@qinglion', registry: entry.registry })
    expect(await ctx.pluginRegistryAccess.authorization()).toEqual(authorization)
  } finally { vi.unstubAllGlobals(); await ctx.fiber.dispose() }
})

it('reports the installation outcome the catalog hides, including why it did not apply', async () => {
  const restart = await fixture({ install: async () => ({ application: 'restart-required', changed: true }) })
  try {
    expect(await restart.ctx.qingclawWorkbench.installWorkbench(entry.packageName, entry.version, requestId))
      .toEqual({ application: 'restart-required' })
  } finally { vi.unstubAllGlobals(); await restart.ctx.fiber.dispose() }
  const diagnosed = await fixture({ install: async () => ({ application: 'failed', changed: false,
    error: { code: 'not-bundle', diagnostic: 'package declares no bundle' } }) })
  try {
    expect(await diagnosed.ctx.qingclawWorkbench.installWorkbench(entry.packageName, entry.version, requestId))
      .toEqual({ application: 'failed', diagnostic: 'package declares no bundle' })
  } finally { vi.unstubAllGlobals(); await diagnosed.ctx.fiber.dispose() }
  // A coded failure without a diagnostic reports the code.
  const coded = await fixture({ install: async () => ({ application: 'cancelled', changed: false, error: { code: 'invalid-spec' } }) })
  try {
    expect(await coded.ctx.qingclawWorkbench.installWorkbench(entry.packageName, entry.version, requestId))
      .toEqual({ application: 'cancelled', diagnostic: 'invalid-spec' })
  } finally { vi.unstubAllGlobals(); await coded.ctx.fiber.dispose() }
})

it('passes the rejected plugin and runtime versions to the market client', async () => {
  const { ctx } = await fixture({ install: async () => ({ application: 'failed',
    error: { code: 'incompatible-version', incompatible: [{ name: entry.packageName, version: entry.version,
      runtimeVersion: '0.2.3-alpha.4', requirements: { 'engines.dsh': '0.2.3-alpha.2' } }] },
  }) })
  try {
    expect(await ctx.qingclawWorkbench.updateWorkbench(entry.packageName, entry.version, requestId)).toEqual({
      application: 'failed', diagnostic: 'incompatible-version',
      incompatible: { version: entry.version, runtimeVersion: '0.2.3-alpha.4', requiredRange: '0.2.3-alpha.2' },
    })
  } finally { vi.unstubAllGlobals(); await ctx.fiber.dispose() }
})

it('preserves an installed plugin on an older client and upgrades it once the new client can run the candidate', async () => {
  const previousRuntime = '0.2.3-alpha.5'
  const nextRuntime = '0.2.3-alpha.6'
  const runtime = vi.spyOn(appBoot, 'getDshRuntimeVersion').mockReturnValue(previousRuntime)
  const candidate = { ...entry, engines: { dsh: nextRuntime } }
  const source = 'https://npm.qingclaw.com/@qinglion/desk/-/desk-0.9.0.tgz'
  const oldManifest = { name: entry.packageName, version: '0.9.0', engines: { dsh: previousRuntime } }
  const old: Pick<BundleInfo, 'name' | 'installed' | 'enabled' | 'availability' | 'source' | 'error' | 'version'> = {
    name: entry.packageName, version: oldManifest.version, source, availability: 'profile', enabled: true, installed: true,
  }
  const { ctx, installBundle, removeBundle } = await fixture({ entries: [candidate], bundles: [old] })
  try {
    const incompatible = { version: entry.version, runtimeVersion: previousRuntime, requiredRange: nextRuntime, clientTooOld: true }
    const market = ctx.qingclawWorkbench
    expect(appBoot.evaluatePluginCompatibility(oldManifest, {}, previousRuntime)).toBeUndefined()
    expect((await market.getWorkbenchCatalog(false)).entries[0]?.candidateIncompatible).toEqual(incompatible)
    expect(await market.updateWorkbench(entry.packageName, entry.version, requestId))
      .toEqual({ application: 'failed', diagnostic: 'incompatible-version', incompatible })
    expect(installBundle).not.toHaveBeenCalled()
    expect(removeBundle).not.toHaveBeenCalled()

    runtime.mockReturnValue(nextRuntime)
    const rejected = appBoot.evaluatePluginCompatibility(oldManifest, {}, nextRuntime)
    if (!rejected) throw new Error('Expected an incompatible installed plugin')
    expect(workbenchVersionIssue(rejected)).toEqual({
      version: oldManifest.version, runtimeVersion: nextRuntime, requiredRange: previousRuntime,
    })
    old.error = { code: 'incompatible-version', incompatible: [rejected] }
    expect((await market.getWorkbenchCatalog(false)).entries[0]?.candidateIncompatible).toBeUndefined()
    expect(await market.updateWorkbench(entry.packageName, entry.version, requestId)).toEqual({ application: 'applied' })
    expect(installBundle).toHaveBeenCalledExactlyOnceWith('https://npm.qingclaw.com/@qinglion/desk/-/desk-1.0.0.tgz',
      expect.objectContaining({ enabled: true, expected: { name: entry.packageName, version: entry.version } }),
      { name: entry.packageName, source })
    expect(removeBundle).not.toHaveBeenCalled()
  } finally { runtime.mockRestore(); vi.unstubAllGlobals(); await ctx.fiber.dispose() }
})

it('rechecks the exact market release before installing from a legacy directory without version ranges', async () => {
  const runtime = appBoot.getDshRuntimeVersion()
  const version = {
    version: entry.version, publishTimestamp: 123, source: { type: 'npm', registry: entry.registry }, engines: { dsh: runtime },
  }
  const marketIndex = { format: 1, title: 'Market', plugins: [{ name: entry.packageName, versions: [
    { ...version, version: '2.0.0', engines: { dsh: '*' } }, version,
  ] }] }
  const { ctx, installBundle } = await fixture({ marketIndex })
  try {
    const market = ctx.qingclawWorkbench
    const listing = (await market.getWorkbenchCatalog(false)).entries[0]
    expect(listing?.engines).toEqual({ dsh: runtime })
    expect(listing?.candidateIncompatible).toBeUndefined()
    version.engines.dsh = '>=99.0.0'
    const incompatible = { version: entry.version, runtimeVersion: runtime, requiredRange: version.engines.dsh, clientTooOld: true }
    expect(await market.installWorkbench(entry.packageName, entry.version, requestId))
      .toEqual({ application: 'failed', diagnostic: 'incompatible-version', incompatible })
    expect((await market.getWorkbenchCatalog(true)).entries[0]?.candidateIncompatible).toEqual(incompatible)
    expect(installBundle).not.toHaveBeenCalled()
  } finally { vi.unstubAllGlobals(); await ctx.fiber.dispose() }
})

it('honors exact profile exemptions for a declared mismatch and rechecks them when starting an install', async () => {
  const runtime = appBoot.getDshRuntimeVersion()
  const candidate = { ...entry, engines: { dsh: '0.1.0' } }
  const key = `${entry.packageName}@${entry.version}`
  const exemptions = { [key]: [runtime] }
  const { ctx, installBundle } = await fixture({ entries: [candidate], exemptions })
  try {
    const market = ctx.qingclawWorkbench
    expect((await market.getWorkbenchCatalog(false)).entries[0]?.candidateIncompatible).toBeUndefined()
    expect(await market.installWorkbench(entry.packageName, entry.version, requestId)).toEqual({ application: 'applied' })
    exemptions[key] = []
    const incompatible = { version: entry.version, runtimeVersion: runtime, requiredRange: candidate.engines.dsh }
    expect(await market.installWorkbench(entry.packageName, entry.version, requestId))
      .toEqual({ application: 'failed', diagnostic: 'incompatible-version', incompatible })
    expect(installBundle).toHaveBeenCalledOnce()
  } finally { vi.unstubAllGlobals(); await ctx.fiber.dispose() }
})

it.each([
  ['>=0.2.3-alpha.6 <0.3', true],
  ['0.2.3-alpha.4 || 0.2.3-alpha.6', false],
  ['<0.2.3-alpha.4', false],
  ['>1.0.0 <0.9.0', false],
  ['unparseable', false],
])('guides to a client upgrade only below the supported range (%s)', (range, older) => {
  const issue = { name: entry.packageName, version: entry.version, runtimeVersion: '0.2.3-alpha.5',
    requirements: { 'engines.dsh': range } }
  expect(workbenchVersionIssue(issue).clientTooOld === true).toBe(older)
})

const second = { ...entry, packageName: '@qinglion/second', panelId: 'second' }
const secondId = 'request-second' as PluginInstallRequestId
const third = { ...entry, packageName: '@qinglion/third', panelId: 'third' }
const thirdId = 'request-third' as PluginInstallRequestId

it('admits more than six requests immediately and removes middle jobs without bypassing the active writer', async () => {
  const gate = Promise.withResolvers<{ application: string }>()
  const entries = Array.from({ length: 9 }, (_, i) => ({ ...entry, packageName: '@qinglion/desk-' + String(i), panelId: 'desk-' + String(i) }))
  const { ctx, installBundle, cancelInstall } = await fixture({
    entries, install: async (_archive, _opts, prior) => prior.name === entries[0]!.packageName ? gate.promise : { application: 'applied' },
  })
  try {
    const market = ctx.qingclawWorkbench
    const admitted = await Promise.all(entries.map((row, i) => market.startWorkbenchInstall(
      row.packageName, row.version, 'install', ('job-' + String(i)) as PluginInstallRequestId,
    )))
    await vi.waitFor(() => { expect(installBundle).toHaveBeenCalledOnce() })
    const middle = admitted[3]!
    const last = admitted.at(-1)!
    const duplicate = await market.startWorkbenchInstall(middle.name, middle.version, 'install', secondId)
    expect(duplicate.requestId).toBe(middle.requestId)
    expect(await market.cancelWorkbenchInstall(middle.requestId)).toEqual({ status: 'cancelled' })
    expect(await market.cancelWorkbenchInstall(last.requestId)).toEqual({ status: 'cancelled' })
    expect(await market.cancelWorkbenchInstall(last.requestId)).toEqual({ status: 'not-running' })
    expect(await market.getWorkbenchInstallResult(middle.requestId)).toEqual({ application: 'cancelled' })
    expect(await market.getWorkbenchInstallResult(admitted[1]!.requestId)).toBeNull()
    const retry = await market.startWorkbenchInstall(middle.name, middle.version, 'install', thirdId)
    const finished = market.waitForWorkbenchInstall(retry.requestId)
    expect(installBundle).toHaveBeenCalledOnce()
    expect(cancelInstall).not.toHaveBeenCalled()
    gate.resolve({ application: 'applied' })
    expect(await finished).toMatchObject({ application: 'applied' })
    const remaining = entries.filter(row => row.packageName !== middle.name && row.packageName !== last.name)
    expect(installBundle.mock.calls.map(([, , prior]) => prior.name)).toEqual([...remaining.map(row => row.packageName), middle.name])
    // A transport retry with the original id recovers its receipt and does not install again.
    expect((await market.startWorkbenchInstall(middle.name, middle.version, 'install', middle.requestId)).requestId).toBe(middle.requestId)
    expect(await market.getActiveInstalls()).toEqual([])
  } finally { gate.resolve({ application: 'applied' }); vi.unstubAllGlobals(); await ctx.fiber.dispose() }
})

it('cancels a stuck preparation, starts the next item and ignores a late response after the same name is retried', async () => {
  const firstRead = Promise.withResolvers<AbortSignal | null | undefined>()
  const delayed = Promise.withResolvers<undefined>()
  let calls = 0
  const { ctx, installBundle, cancelInstall } = await fixture({ entries: [entry, second], beforeDirectory: async (signal) => {
    if (calls++ === 0) { firstRead.resolve(signal); await delayed.promise }
  } })
  try {
    const market = ctx.qingclawWorkbench
    await market.startWorkbenchInstall(entry.packageName, entry.version, 'install', requestId)
    await market.startWorkbenchInstall(second.packageName, second.version, 'install', secondId)
    const signal = await firstRead.promise
    const next = market.waitForWorkbenchInstall(secondId)
    expect(await market.cancelWorkbenchInstall(requestId)).toEqual({ status: 'cancelled' })
    expect(signal?.aborted).toBe(true)
    expect(await next).toEqual({ application: 'applied' })
    expect(await market.getWorkbenchInstallResult(requestId)).toEqual({ application: 'cancelled' })
    const retry = await market.startWorkbenchInstall(entry.packageName, entry.version, 'install', thirdId)
    const recovered = market.waitForWorkbenchInstall(retry.requestId)
    delayed.resolve(undefined)
    expect(await recovered).toEqual({ application: 'applied' })
    expect(installBundle.mock.calls.map(([, , prior]) => prior.name)).toEqual([second.packageName, entry.packageName])
    expect(cancelInstall).not.toHaveBeenCalled()
  } finally { delayed.resolve(undefined); vi.unstubAllGlobals(); await ctx.fiber.dispose() }
})

it('holds the writer for native cancellation and rollback, and refuses cancellation after activation starts', async () => {
  const rollback = Promise.withResolvers<{ application: string }>()
  const activate = Promise.withResolvers<{ application: string }>()
  const { ctx, installBundle, cancelInstall } = await fixture({ entries: [entry, second],
    install: async (_archive, _opts, prior) => prior.name === entry.packageName ? rollback.promise : activate.promise,
    cancel: async (id) => {
      ctx.emit('plugin-manager/install-state', { requestId: id, phase: 'cancelling' })
      await rollback.promise
      return { status: 'cancelled' }
    },
  })
  try {
    const market = ctx.qingclawWorkbench
    const first = market.installWorkbench(entry.packageName, entry.version, requestId)
    const next = market.installWorkbench(second.packageName, second.version, secondId)
    await vi.waitFor(() => { expect(installBundle).toHaveBeenCalledOnce() })
    const cancelling = market.cancelWorkbenchInstall(requestId)
    expect(await market.getActiveInstalls()).toMatchObject([{ phase: 'cancelling' }, { phase: 'queued' }])
    expect(await market.getWorkbenchInstallResult(requestId)).toBeNull()
    expect(installBundle).toHaveBeenCalledOnce()
    rollback.resolve({ application: 'cancelled' })
    expect(await cancelling).toEqual({ status: 'cancelled' })
    expect(await first).toEqual({ application: 'cancelled' })
    await vi.waitFor(() => { expect(installBundle).toHaveBeenCalledTimes(2) })
    ctx.emit('plugin-manager/install-state', { requestId: secondId, phase: 'applying' })
    expect(await market.cancelWorkbenchInstall(secondId)).toEqual({ status: 'too-late' })
    expect(cancelInstall).toHaveBeenCalledExactlyOnceWith(requestId)
    activate.resolve({ application: 'applied' })
    await next
    expect(await market.getWorkbenchInstallResult(secondId)).toEqual({ application: 'applied' })
  } finally {
    rollback.resolve({ application: 'cancelled' }); activate.resolve({ application: 'applied' })
    vi.unstubAllGlobals(); await ctx.fiber.dispose()
  }
})

it('cancels an HMR update in the gap between native attempts, before the source-checked replacement starts', async () => {
  const attempt = Promise.withResolvers<{ application: string; error: { code: string } }>()
  const source = 'https://npm.qingclaw.com/@qinglion/desk/-/desk-0.9.0.tgz'
  const { ctx, installBundle } = await fixture({ install: () => attempt.promise,
    bundles: [{ name: entry.packageName, availability: 'profile', installed: true, enabled: true, source }],
    cancel: async () => ({ status: 'not-running' }),
  })
  try {
    const market = ctx.qingclawWorkbench
    const update = market.updateWorkbench(entry.packageName, entry.version, requestId)
    await vi.waitFor(() => { expect(installBundle).toHaveBeenCalledOnce() })
    attempt.resolve({ application: 'failed', error: { code: 'already-installed' } })
    const cancellation = market.cancelWorkbenchInstall(requestId)
    expect(await cancellation).toEqual({ status: 'cancelled' })
    expect(await update).toEqual({ application: 'cancelled' })
    expect(installBundle).toHaveBeenCalledOnce()
  } finally { vi.unstubAllGlobals(); await ctx.fiber.dispose() }
})

it('immediately registers a slow catalog preflight, deduplicates it and recovers its failure', async () => {
  const directory = Promise.withResolvers<undefined>()
  const { ctx, installBundle } = await fixture({ directoryGate: directory.promise, entries: [second] })
  try {
    const market = ctx.qingclawWorkbench
    const first = market.installWorkbench(entry.packageName, entry.version, requestId)
    const duplicate = market.installWorkbench(entry.packageName, entry.version, 'another-window' as PluginInstallRequestId)
    const recovered = market.waitForWorkbenchInstall(requestId)
    const next = market.installWorkbench(second.packageName, second.version, secondId)
    expect(await market.getActiveInstalls()).toMatchObject([
      { requestId, phase: 'preparing' }, { requestId: secondId, phase: 'queued' },
    ])
    expect(installBundle).not.toHaveBeenCalled()
    const rejected = [first, duplicate, recovered].map(p => expect(p).rejects.toThrow('Unknown workbench version'))
    directory.resolve(undefined)
    await Promise.all(rejected)
    expect(await next).toEqual({ application: 'applied' })
    expect(installBundle).toHaveBeenCalledOnce()
  } finally { directory.resolve(undefined); vi.unstubAllGlobals(); await ctx.fiber.dispose() }
})

it('broadcasts FIFO stages and shares one install with duplicate clicks and a reconnect before it starts', async () => {
  const firstGate = Promise.withResolvers<{ application: string }>()
  const secondGate = Promise.withResolvers<{ application: string }>()
  const { ctx, installBundle } = await fixture({
    entries: [entry, second, third],
    install: async (_spec, _opts, prior) => {
      if (prior.name === entry.packageName) return firstGate.promise
      if (prior.name === second.packageName) return secondGate.promise
      return { application: 'applied' }
    },
  })
  const subscription = new AbortController()
  try {
    const market = ctx.qingclawWorkbench
    const stream = market.watchActiveInstalls(subscription.signal)[Symbol.asyncIterator]()
    expect((await stream.next()).value).toEqual([])
    const first = market.installWorkbench(entry.packageName, entry.version, requestId)
    await vi.waitFor(() => { expect(installBundle).toHaveBeenCalledOnce() })
    expect((await stream.next()).value).toEqual([
      { name: entry.packageName, version: entry.version, kind: 'install', phase: 'preparing', requestId },
    ])
    ctx.emit('plugin-manager/install-state', { requestId, phase: 'installing' })
    expect((await stream.next()).value).toMatchObject([{ requestId, phase: 'running' }])
    const download = { receivedBytes: 4096, bytesPerSecond: 2048 }
    ctx.emit('plugin-manager/install-state', { requestId, phase: 'installing', download })
    expect((await stream.next()).value).toMatchObject([{ requestId, phase: 'running', download }])
    expect(await market.getActiveInstalls()).toMatchObject([{ requestId, phase: 'running', download }])
    ctx.emit('plugin-manager/install-state', { requestId, phase: 'installing' })
    expect((await stream.next()).value).toEqual([
      { name: entry.packageName, version: entry.version, kind: 'install', phase: 'running', requestId },
    ])
    const queued = market.installWorkbench(second.packageName, second.version, secondId)
    const duplicate = market.installWorkbench(second.packageName, second.version, 'another-window' as PluginInstallRequestId)
    const last = market.installWorkbench(third.packageName, third.version, thirdId)
    await vi.waitFor(async () => {
      expect(await market.getActiveInstalls()).toMatchObject([
        { requestId, phase: 'running' }, { requestId: secondId, phase: 'queued' }, { requestId: thirdId, phase: 'queued' },
      ])
    })
    const recovered = market.waitForWorkbenchInstall(secondId)
    expect(installBundle).toHaveBeenCalledOnce()
    ctx.emit('plugin-manager/install-state', { requestId, phase: 'applying' })
    expect((await stream.next()).value).toMatchObject([
      { requestId, phase: 'applying' }, { requestId: secondId, phase: 'queued' }, { requestId: thirdId, phase: 'queued' },
    ])
    const failed = expect(first).rejects.toThrow('offline')
    firstGate.reject(new Error('offline'))
    await failed
    await vi.waitFor(() => { expect(installBundle).toHaveBeenCalledTimes(2) })
    expect(installBundle).toHaveBeenNthCalledWith(2, expect.any(String), expect.objectContaining({ requestId: secondId }),
      { name: second.packageName, source: null })
    secondGate.resolve({ application: 'restart-required' })
    for (const result of await Promise.all([queued, duplicate, recovered])) expect(result).toEqual({ application: 'restart-required' })
    expect(await last).toEqual({ application: 'applied' })
    expect(installBundle).toHaveBeenCalledTimes(3)
    expect(await market.getActiveInstalls()).toEqual([])
    expect(await market.waitForWorkbenchInstall(secondId)).toBeNull()
    subscription.abort()
    expect((await stream.next()).done).toBe(true)
  } finally { subscription.abort(); vi.unstubAllGlobals(); await ctx.fiber.dispose() }
})

it('keeps a queued plugin disabled through the update and its source-checked retry', async () => {
  const gate = Promise.withResolvers<{ application: string }>()
  const source = 'https://npm.qingclaw.com/@qinglion/desk/-/desk-0.9.0.tgz'
  const { ctx, installBundle } = await fixture({
    entries: [entry, { ...reservedEntry, panelId: 'review' }],
    bundles: [
      { name: reservedEntry.packageName, installed: true, enabled: true, availability: 'profile', source: reservedEntry.packageName + '@0.9.0' },
      { name: entry.packageName, installed: true, enabled: false, availability: 'profile', source },
    ],
    install: async (_spec, _options, prior) => {
      if (prior.name === reservedEntry.packageName) return gate.promise
      if (!prior.replaceLocal) return { application: 'failed', error: { code: 'already-installed' } }
      return { application: 'applied' }
    },
  })
  try {
    const market = ctx.qingclawWorkbench
    const first = market.updateWorkbench(reservedEntry.packageName, reservedEntry.version, requestId)
    await vi.waitFor(() => { expect(installBundle).toHaveBeenCalledOnce() })
    const second = market.updateWorkbench(entry.packageName, entry.version, secondId)
    await vi.waitFor(async () => { expect(await market.getActiveInstalls()).toHaveLength(2) })
    gate.resolve({ application: 'applied' })
    expect(await Promise.all([first, second])).toEqual([{ application: 'applied' }, { application: 'applied' }])
    const settings = { enabled: false, requestId: secondId }
    expect(installBundle).toHaveBeenNthCalledWith(2, expect.any(String), expect.objectContaining(settings),
      { name: entry.packageName, source })
    expect(installBundle).toHaveBeenNthCalledWith(3, expect.any(String), expect.objectContaining(settings),
      { name: entry.packageName, source, replaceLocal: true })
  } finally { vi.unstubAllGlobals(); await ctx.fiber.dispose() }
})

it.each(['removed', 'replaced', 'disabled', 'appeared'] as const)(
  'preserves the user’s latest choice when a queued reserved installation is %s', async (change) => {
    const gate = Promise.withResolvers<{ application: string }>()
    const old = { name: reservedEntry.packageName, version: '0.9.0', source: reservedEntry.packageName + '@0.9.0',
      availability: 'profile' as const, enabled: true, installed: true }
    const bundles = change === 'appeared' ? [] : [old]
    const { ctx, installBundle } = await fixture({ entries: [entry, { ...reservedEntry, panelId: 'review' }], bundles,
      install: () => gate.promise })
    try {
      const market = ctx.qingclawWorkbench
      const first = market.installWorkbench(entry.packageName, entry.version, requestId)
      await vi.waitFor(() => { expect(installBundle).toHaveBeenCalledOnce() })
      const next = change === 'appeared'
        ? market.installWorkbench(reservedEntry.packageName, reservedEntry.version, secondId)
        : market.updateWorkbench(reservedEntry.packageName, reservedEntry.version, secondId)
      await vi.waitFor(async () => { expect(await market.getActiveInstalls()).toHaveLength(2) })
      if (change === 'removed') bundles.length = 0
      if (change === 'disabled') old.enabled = false
      if (change === 'replaced') old.source = 'link:/user/workbench'
      if (change === 'appeared') bundles.push({ ...old, source: 'link:/user/workbench' })
      gate.resolve({ application: 'applied' })
      await first
      expect(await next).toEqual({ application: 'failed', diagnostic: '排队期间插件安装状态已变化，请刷新后重试。' })
      expect(installBundle).toHaveBeenCalledOnce()
    } finally { vi.unstubAllGlobals(); await ctx.fiber.dispose() }
  },
)

it('checks the latest directory before installing a queued release withdrawn from the catalog', async () => {
  const gate = Promise.withResolvers<{ application: string }>()
  const entries = [entry, second]
  const { ctx, installBundle } = await fixture({ entries, install: () => gate.promise })
  try {
    const market = ctx.qingclawWorkbench
    expect((await market.getWorkbenchCatalog(false)).entries).toHaveLength(2)
    const first = market.installWorkbench(entry.packageName, entry.version, requestId)
    await vi.waitFor(() => { expect(installBundle).toHaveBeenCalledOnce() })
    const next = market.installWorkbench(second.packageName, second.version, secondId)
    const failed = expect(next).rejects.toThrow('Unknown workbench version')
    entries.pop()
    gate.resolve({ application: 'applied' })
    await Promise.all([first, failed])
    expect(installBundle).toHaveBeenCalledOnce()
  } finally { vi.unstubAllGlobals(); await ctx.fiber.dispose() }
})

it('refuses a queued install on a different account, then runs the new account’s next request', async () => {
  const gate = Promise.withResolvers<{ application: string }>()
  let token = 'first-account'
  const { ctx, installBundle } = await fixture({ entries: [entry, second, third],
    session: () => ({ origin: 'https://qingclaw.com', token }),
    install: async () => gate.promise,
  })
  try {
    const market = ctx.qingclawWorkbench
    const first = market.installWorkbench(entry.packageName, entry.version, requestId)
    await vi.waitFor(() => { expect(installBundle).toHaveBeenCalledOnce() })
    const next = market.installWorkbench(second.packageName, second.version, secondId)
    await vi.waitFor(async () => { expect(await market.getActiveInstalls()).toHaveLength(2) })
    const rejected = expect(next).rejects.toThrow('青狮账号已切换')
    token = 'new-account'
    const last = market.installWorkbench(third.packageName, third.version, thirdId)
    await vi.waitFor(async () => { expect(await market.getActiveInstalls()).toHaveLength(3) })
    gate.resolve({ application: 'applied' })
    await Promise.all([first, rejected, last])
    expect(installBundle.mock.calls.map(call => call[2].name)).toEqual([entry.packageName, third.packageName])
  } finally { vi.unstubAllGlobals(); await ctx.fiber.dispose() }
})

it.each([
  'file:/profile/desk.tgz',
  'link:/projects/desk',
  '@qinglion/desk@1.0.0',
  'https://npm.example/@qinglion/desk/-/desk-1.0.0.tgz',
  'https://npm.qingclaw.com/@qinglion/other/-/other-1.0.0.tgz',
  'https://npm.qingclaw.com/@qinglion/desk/-/desk-1.0.0.tgz?copy=local',
])('protects a same-name installation from an alternate source (%s)', async (source) => {
  const { ctx, installBundle, removeBundle } = await fixture({
    bundles: [{ name: entry.packageName, installed: true, enabled: true, availability: 'profile', source }],
  })
  try {
    for (const result of [
      await ctx.qingclawWorkbench.installWorkbench(entry.packageName, entry.version, requestId),
      await ctx.qingclawWorkbench.updateWorkbench(entry.packageName, entry.version, requestId),
    ]) expect(result).toEqual({ application: 'failed', diagnostic: '当前配置已有同名插件，插件目录无法覆盖。' })
    expect(installBundle).not.toHaveBeenCalled()
    expect(removeBundle).not.toHaveBeenCalled()
  } finally { vi.unstubAllGlobals(); await ctx.fiber.dispose() }
})

it.each([
  'file:/profile/review.tgz',
  'link:/projects/review',
  'https://npm.example/dsh-smart-review-1.0.0.tgz',
  'git+https://git.example/review#659ebc73c586a3a23f4a40c56763da17d439293f',
])('switches an existing reserved installation to the official archive (%s)', async (source) => {
  const { ctx, installBundle, removeBundle } = await fixture({
    entries: [reservedEntry],
    bundles: [{ name: reservedEntry.packageName, installed: true, enabled: true, availability: 'profile', source }],
  })
  try {
    expect(await ctx.qingclawWorkbench.installWorkbench(reservedEntry.packageName, reservedEntry.version, requestId))
      .toEqual({ application: 'applied' })
    expect(await ctx.qingclawWorkbench.updateWorkbench(reservedEntry.packageName, reservedEntry.version, requestId))
      .toEqual({ application: 'applied' })
    expect(installBundle).toHaveBeenCalledTimes(2)
    expect(installBundle).toHaveBeenCalledWith(
      'https://npm.qingclaw.com/@qinglion/dsh-smart-review/-/dsh-smart-review-1.0.0.tgz',
      expect.objectContaining({ enabled: true, requestId }),
      { name: reservedEntry.packageName, source, replaceLocal: true },
    )
    expect(removeBundle).not.toHaveBeenCalled()
  } finally { vi.unstubAllGlobals(); await ctx.fiber.dispose() }
})

it.each(['listed', 'unlisted'])('lets the locked installer inspect a %s reserved name for a raw local copy', async (inventory) => {
  const bundles = inventory === 'listed'
    ? [{ name: reservedEntry.packageName, installed: false, enabled: true, availability: 'profile' as const }] : []
  const { ctx, installBundle } = await fixture({ entries: [reservedEntry], bundles })
  try {
    expect(await ctx.qingclawWorkbench.installWorkbench(reservedEntry.packageName, reservedEntry.version, requestId))
      .toEqual({ application: 'applied' })
    expect(installBundle).toHaveBeenCalledWith(expect.any(String), expect.any(Object),
      { name: reservedEntry.packageName, source: null, replaceLocal: true })
  } finally { vi.unstubAllGlobals(); await ctx.fiber.dispose() }
})

it.each(['removed', 'local', 'newer', 'unchanged'])('revalidates a bulk update at execution when the installation is %s', async (state) => {
  const name = reservedEntry.packageName
  const version = state === 'newer' ? '1.1.0' : '0.9.0'
  const source = state === 'local' ? 'link:/projects/review' : name + '@' + version
  const bundles = [{ name, version, source, installed: true, enabled: false, availability: 'profile' as const }]
  const { ctx, installBundle } = await fixture({ entries: [reservedEntry], bundles: state === 'removed' ? [] : bundles })
  try {
    const market = ctx.qingclawWorkbench
    await market.startWorkbenchInstall(name, reservedEntry.version, 'update', requestId, '0.9.0')
    const result = await market.waitForWorkbenchInstall(requestId)
    if (state === 'unchanged') {
      expect(result?.application).toBe('applied')
      expect(installBundle).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ enabled: false }), { name, source })
    } else {
      expect(result?.application).toBe('failed')
      expect(installBundle).not.toHaveBeenCalled()
    }
  } finally { vi.unstubAllGlobals(); await ctx.fiber.dispose() }
})

it('requires a professional licence before replacing a reserved local copy', async () => {
  const { ctx, installBundle } = await fixture({
    entries: [reservedEntry], plan: 'free',
    bundles: [{ name: reservedEntry.packageName, installed: true, enabled: true, availability: 'profile', source: 'link:/projects/review' }],
  })
  try {
    await expect(ctx.qingclawWorkbench.installWorkbench(reservedEntry.packageName, reservedEntry.version, requestId))
      .rejects.toMatchObject({ code: 'qingclaw-workbench/pro-required' })
    expect(installBundle).not.toHaveBeenCalled()
  } finally { vi.unstubAllGlobals(); await ctx.fiber.dispose() }
})

it.each([
  'https://npm.qingclaw.com/@qinglion/dsh-smart-review/-/dsh-smart-review-0.1.0-alpha.1.tgz',
  '@qinglion/dsh-smart-review@^0.1.0',
])('updates a disabled managed reserved installation without enabling it (%s)', async (source) => {
  const { ctx, installBundle, removeBundle } = await fixture({
    entries: [reservedEntry],
    bundles: [{ name: reservedEntry.packageName, installed: true, enabled: false, availability: 'profile', source }],
  })
  try {
    expect(await ctx.qingclawWorkbench.updateWorkbench(reservedEntry.packageName, reservedEntry.version, requestId))
      .toEqual({ application: 'applied' })
    expect(installBundle).toHaveBeenCalledExactlyOnceWith(
      'https://npm.qingclaw.com/@qinglion/dsh-smart-review/-/dsh-smart-review-1.0.0.tgz',
      expect.objectContaining({ enabled: false }), { name: reservedEntry.packageName, source },
    )
    expect(removeBundle).not.toHaveBeenCalled()
  } finally { vi.unstubAllGlobals(); await ctx.fiber.dispose() }
})

it.each(['applied', 'failed'])('rechecks the original official source before retrying with HMR (%s)', async (application) => {
  const source = 'https://npm.qingclaw.com/@qinglion/dsh-smart-review/-/dsh-smart-review-0.1.0-alpha.1.tgz'
  const { ctx, installBundle, removeBundle } = await fixture({
    entries: [reservedEntry],
    bundles: [{ name: reservedEntry.packageName, installed: true, enabled: true, availability: 'profile', source }],
    install: async (_spec, _options, prior) => {
      if (!prior.replaceLocal) return { application: 'failed', error: { code: 'already-installed' } }
      if (application === 'failed') return { application, error: { code: 'operation-error' } }
      return { application }
    },
  })
  try {
    expect(await ctx.qingclawWorkbench.updateWorkbench(reservedEntry.packageName, reservedEntry.version, requestId))
      .toMatchObject({ application })
    expect(installBundle).toHaveBeenNthCalledWith(1, expect.any(String), expect.any(Object), { name: reservedEntry.packageName, source })
    expect(installBundle).toHaveBeenNthCalledWith(2, expect.any(String), expect.any(Object),
      { name: reservedEntry.packageName, source, replaceLocal: true })
    expect(removeBundle).not.toHaveBeenCalled()
  } finally { vi.unstubAllGlobals(); await ctx.fiber.dispose() }
})

it('refuses a registry configuration that carries credentials or a query', async () => {
  const rejected: [string, string][] = [['https://user:pass@npm.example/', 'registry must not contain credentials'],
    ['https://npm.example/?x=1', 'registry must not carry a query']]
  for (const [registry, message] of rejected) {
    const ctx = new Context()
    await expect(ctx.plugin(QingClawWorkbench, { registry, feedUrl: 'https://qingclaw.com/api/workbench-feed',
      cacheTtlMs: 300_000, fetchTimeoutMs: 5, maxResponseBytes: 64 * 1024 }))
      .rejects.toThrow(message)
    await ctx.fiber.dispose()
  }
})

it('installs nothing the directory does not list, and reports a Host that cannot install', async () => {
  const { ctx } = await fixture()
  try {
    await expect(ctx.qingclawWorkbench.installWorkbench(entry.packageName, '9.9.9', requestId)).rejects.toThrow('Unknown workbench version')
    await expect(ctx.qingclawWorkbench.installWorkbench('@qinglion/missing', entry.version, requestId)).rejects.toThrow('Unknown workbench version')
  } finally { vi.unstubAllGlobals(); await ctx.fiber.dispose() }
  const unsupported = await fixture({ manager: false })
  try {
    await expect(unsupported.ctx.qingclawWorkbench.installWorkbench(entry.packageName, entry.version, requestId))
      .rejects.toThrow('当前运行环境不支持安装工作台')
  } finally { vi.unstubAllGlobals(); await unsupported.ctx.fiber.dispose() }
  vi.unstubAllGlobals()
})

it('primes the eligible batch once and keeps a repaired queued package eligible without changing selection', async () => {
  const old = (candidate: WorkbenchCatalogEntry) => ({
    name: candidate.packageName, version: '0.9.0', enabled: false, installed: true, availability: 'profile' as const,
    source: candidate.registry + candidate.packageName + '/-/' + candidate.packageName.slice(candidate.packageName.indexOf('/') + 1) + '-0.9.0.tgz',
  })
  const drift = { ...old(second), version: second.version }
  const local = { ...old(third), source: 'link:/local-copy' }
  const { ctx, installBundle } = await fixture({
    entries: [entry, second, third], bundles: [old(entry), drift, local],
    install: async () => {
      drift.version = '0.9.0'
      return { application: 'applied' }
    },
  })
  try {
    const market = ctx.qingclawWorkbench
    const jobs = await Promise.all([entry, second, third].map(candidate => market.startWorkbenchInstall(
      candidate.packageName, candidate.version, 'update', candidate.packageName as PluginInstallRequestId, '0.9.0')))
    const results = await Promise.all(jobs.map(job => market.waitForWorkbenchInstall(job.requestId)))
    expect(results.map(result => result?.application)).toEqual(['applied', 'applied', 'failed'])
    expect(installBundle).toHaveBeenCalledTimes(2)
    expect(installBundle.mock.calls[0]?.[2]).toMatchObject({
      prefetch: [{ name: second.packageName, version: second.version }],
    })
    expect(installBundle.mock.calls[1]?.[2]).not.toHaveProperty('prefetch')
    expect(installBundle.mock.calls[1]?.[1]).toMatchObject({ enabled: false })
  } finally { vi.unstubAllGlobals(); await ctx.fiber.dispose() }
})

it('sends the account to both catalog endpoints and rechecks visibility before installing or updating a preview', async () => {
  const preview = { ...entry, preview: true as const }
  const entries = [preview]
  const { ctx, installBundle } = await fixture({ entries })
  try {
    const market = ctx.qingclawWorkbench
    expect((await market.getWorkbenchCatalog(false)).entries).toEqual([preview])
    await expect(market.installWorkbench(entry.packageName, entry.version, requestId)).resolves.toEqual({ application: 'applied' })
    entries.pop()
    await expect(market.updateWorkbench(entry.packageName, entry.version, secondId)).rejects.toThrow('Unknown workbench version')
    await expect(market.installWorkbench(entry.packageName, entry.version, thirdId)).rejects.toThrow('Unknown workbench version')
    const requests = vi.mocked(fetch).mock.calls.filter(([url]) => url instanceof URL && url.pathname.endsWith('/index.json'))
    expect(requests.filter(([url]) => url instanceof URL && url.pathname.endsWith('/workbenches/index.json'))).toHaveLength(4)
    expect(requests.filter(([url]) => url instanceof URL && url.pathname.endsWith('/plugin-market/index.json'))).toHaveLength(2)
    for (const [, init] of requests) expect(init?.headers).toMatchObject({ 'X-DSH-Auth-Token': 'platform-token' })
    expect(installBundle).toHaveBeenCalledOnce()
  } finally { vi.unstubAllGlobals(); await ctx.fiber.dispose() }
})

it('rejects an account change during the initial catalog check before a private download', async () => {
  let token = 'invited'
  const { ctx, installBundle } = await fixture({
    session: () => ({ origin: 'https://qingclaw.com', token }),
    beforeDirectory: async () => { token = 'other' },
  })
  try {
    await expect(ctx.qingclawWorkbench.installWorkbench(entry.packageName, entry.version, requestId)).rejects.toThrow('青狮账号已切换')
    expect(installBundle).not.toHaveBeenCalled()
    expect(vi.mocked(fetch).mock.calls.every(([url]) => url instanceof URL && url.pathname.endsWith('/index.json'))).toBe(true)
  } finally { vi.unstubAllGlobals(); await ctx.fiber.dispose() }
})

it.each([
  ['1.1.0', '1.1.0'],
  ['1.1.0', '0.9.0'],
  ['0.9.0', '1.1.0'],
])('keeps installed %s with pin %s when an invitation ends and the public release is older', async (version, pinned) => {
  const source = entry.registry + entry.packageName + '/-/desk-' + pinned + '.tgz'
  const bundles = [{ name: entry.packageName, version, source, installed: true, enabled: true, availability: 'profile' as const }]
  const { ctx, installBundle } = await fixture({ bundles })
  try {
    const market = ctx.qingclawWorkbench
    await expect(market.updateWorkbench(entry.packageName, entry.version, requestId)).resolves.toMatchObject({ application: 'failed' })
    await expect(market.installWorkbench(entry.packageName, entry.version, 'next' as PluginInstallRequestId)).resolves.toMatchObject({ application: 'failed' })
    expect(installBundle).not.toHaveBeenCalled()
  } finally { vi.unstubAllGlobals(); await ctx.fiber.dispose() }
})

it('rechecks the exact preview version before writing and only installs its pinned tarball', async () => {
  const preview = { ...entry, preview: true as const, version: '1.1.0' }
  const entries: WorkbenchCatalogEntry[] = [preview]
  const source = entry.registry + entry.packageName + '/-/desk-1.0.0.tgz'
  const bundles = [{ name: entry.packageName, version: entry.version, source, installed: true, enabled: true, availability: 'profile' as const }]
  const { ctx, installBundle } = await fixture({ bundles, entries })
  try {
    const market = ctx.qingclawWorkbench
    expect((await market.getWorkbenchCatalog(true)).entries[0]).toMatchObject(preview)
    entries[0] = entry
    await expect(market.updateWorkbench(entry.packageName, preview.version, requestId)).rejects.toThrow('Unknown workbench version')
    expect(installBundle).not.toHaveBeenCalled()
    entries[0] = preview
    await expect(market.updateWorkbench(entry.packageName, preview.version, 'again' as PluginInstallRequestId))
      .resolves.toEqual({ application: 'applied' })
    expect(installBundle).toHaveBeenCalledWith(entry.registry + entry.packageName + '/-/desk-1.1.0.tgz',
      expect.objectContaining({ expected: { name: entry.packageName, version: preview.version } }), expect.objectContaining({ source }))
  } finally { vi.unstubAllGlobals(); await ctx.fiber.dispose() }
})
