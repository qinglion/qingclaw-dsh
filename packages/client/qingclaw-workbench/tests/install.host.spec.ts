import { Context } from '@deepseek-ai/cordis'
import { expect, it, vi } from 'vitest'
import type { BundleInfo, PluginInstallRequestId } from '@deepseek-ai/dsh-plugin-manager/types'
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
  manager?: boolean
  entries?: WorkbenchCatalogEntry[]
  plan?: 'pro' | 'free'
  /** Wallet subscription state; a professional plan normally carries one. */
  subscriptionActive?: boolean
} = {}) {
  const ctx = new Context()
  const installBundle = vi.fn(options.install ?? (async () => ({ application: 'applied', changed: true })))
  const removeBundle = vi.fn(options.remove ?? (async () => ({ application: 'applied' })))
  ctx.provide('deepseekAccount', {
    getPlatformSession: async () => ({ origin: 'https://qingclaw.com', token: 'platform-token' }),
    getProfile: async () => ({ status: 'ready', value: {
      plan: options.plan ?? 'pro',
      subscriptionEndsAt: null,
      subscriptionActive: options.subscriptionActive ?? (options.plan ?? 'pro') === 'pro',
    } }),
  })
  if (options.manager !== false) ctx.provide('pluginManager', {
    listBundles: async () => options.bundles ?? [],
    installBundleWithSource: installBundle,
    removeBundle,
  })
  vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (url) => {
    if (String(url).endsWith('/workbenches/index.json')) {
      return Response.json({ schemaVersion: 1, workbenches: options.entries ?? [entry] })
    }
    if (String(url).endsWith('/auth-api/v0/dsh/registry/read-grant')) return Response.json(grant)
    if (String(url).includes('/-/user/org.couchdb.user:')) return Response.json({ token: 'registry-bearer' })
    return new Response(null, { status: 404 })
  }))
  await ctx.plugin(QingClawWorkbench, { feedUrl: 'https://qingclaw.com/api/workbench-feed',
    cacheTtlMs: 300_000, fetchTimeoutMs: 5, maxResponseBytes: 64 * 1024 })
  return { ctx, installBundle, removeBundle }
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
      incompatible: { version: entry.version, runtimeVersion: '0.2.3-alpha.4' },
    })
  } finally { vi.unstubAllGlobals(); await ctx.fiber.dispose() }
})

it('exposes an in-flight installation so a reloaded client can recover it', async () => {
  let release!: (value: { application: string }) => void
  const gate = new Promise<{ application: string }>((resolve) => { release = resolve })
  const { ctx, installBundle } = await fixture({ install: () => gate })
  try {
    const pending = ctx.qingclawWorkbench.installWorkbench(entry.packageName, entry.version, requestId)
    await vi.waitFor(async () => {
      expect(await ctx.qingclawWorkbench.getActiveInstalls()).toEqual([
        { name: entry.packageName, version: entry.version, kind: 'install', requestId },
      ])
    })
    expect(installBundle).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ requestId }),
      { name: entry.packageName, source: null })
    release({ application: 'applied' })
    expect(await pending).toEqual({ application: 'applied' })
    expect(await ctx.qingclawWorkbench.getActiveInstalls()).toEqual([])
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
      expect.objectContaining({ requestId }),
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
])('uses the ordinary update path for a managed reserved installation (%s)', async (source) => {
  const { ctx, installBundle, removeBundle } = await fixture({
    entries: [reservedEntry],
    bundles: [{ name: reservedEntry.packageName, installed: true, enabled: true, availability: 'profile', source }],
  })
  try {
    expect(await ctx.qingclawWorkbench.updateWorkbench(reservedEntry.packageName, reservedEntry.version, requestId))
      .toEqual({ application: 'applied' })
    expect(installBundle).toHaveBeenCalledExactlyOnceWith(
      'https://npm.qingclaw.com/@qinglion/dsh-smart-review/-/dsh-smart-review-1.0.0.tgz',
      expect.any(Object), { name: reservedEntry.packageName, source },
    )
    expect(removeBundle).not.toHaveBeenCalled()
  } finally { vi.unstubAllGlobals(); await ctx.fiber.dispose() }
})

it.each(['applied', 'failed'])('rechecks the original official source before retrying with HMR (%s)', async (application) => {
  const source = 'https://npm.qingclaw.com/@qinglion/dsh-smart-review/-/dsh-smart-review-0.1.0-alpha.1.tgz'
  const { ctx, installBundle, removeBundle } = await fixture({
    entries: [reservedEntry],
    bundles: [{ name: reservedEntry.packageName, installed: true, enabled: true, availability: 'profile', source }],
    install: async (_spec, _options, prior) => prior.source === null
      ? { application: 'applied' }
      : { application: 'failed', error: { code: 'already-installed' } },
    remove: async () => ({ application, ...application === 'failed' ? { error: { code: 'operation-error' } } : {} }),
  })
  try {
    expect(await ctx.qingclawWorkbench.updateWorkbench(reservedEntry.packageName, reservedEntry.version, requestId))
      .toMatchObject({ application })
    expect(installBundle).toHaveBeenNthCalledWith(1, expect.any(String), expect.any(Object), { name: reservedEntry.packageName, source })
    expect(removeBundle).toHaveBeenCalledWith(reservedEntry.packageName, source)
    if (application === 'applied') {
      expect(installBundle).toHaveBeenNthCalledWith(2, expect.any(String), expect.any(Object),
        { name: reservedEntry.packageName, source: null })
    } else expect(installBundle).toHaveBeenCalledTimes(1)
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
