import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { expect, it, vi } from 'vitest'
import type { PluginEntryId, PluginOperationId } from '@deepseek-ai/dsh-plugin-manager/types'
import type {} from '@deepseek-ai/dsh-plugin-manager/types'
import { marketSource, workbenchArchive } from '@qinglion/dsh-qingclaw-workbench/src/market-source.ts'
import * as gate from '../src/index.ts'

const registry = 'https://npm.qingclaw.com/'

interface Row {
  name: string
  installed: boolean
  enabled: boolean
  availability: 'installation' | 'profile' | 'missing'
  source?: string
}

interface RawPlugin {
  entryId?: PluginEntryId
  moduleName: string
  patchId: string
  enabled: boolean
}

interface FixtureOptions {
  readonly plan?: 'pro' | 'free'
  readonly subscriptionActive?: boolean
  readonly rows?: readonly Row[]
  readonly plugins?: readonly RawPlugin[]
  readonly anonymous?: readonly Pick<RawPlugin, 'moduleName' | 'enabled'>[]
  readonly refuseAnonymousSuspension?: boolean
  readonly reserved?: readonly string[]
  readonly accountFails?: boolean
  readonly signedOut?: boolean
  readonly catalog?: readonly { readonly packageName: string; readonly title: string }[]
  readonly locked?: readonly string[]
  readonly cached?: { active: boolean; plan: string | null; endsAt: string | null; checkedAt: number }
}

function row(name: string, enabled: boolean, availability: Row['availability'] = 'profile'): Row {
  const source = name.startsWith('@qinglion/') && availability === 'profile' ? workbenchArchive(registry, name, '1.0.0') : undefined
  return { name, installed: true, enabled, availability, ...source === undefined ? {} : { source } }
}

async function fixture(options: FixtureOptions = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'qingclaw-entitlement-'))
  const lockedFile = join(dir, 'locked.json')
  const licenceFile = join(dir, 'licence.json')
  const rows = (options.rows ?? [row('@qinglion/desk-a', true)]).map(item => ({ ...item }))
  const plugins = (options.plugins ?? []).map(item => ({ ...item }))
  const anonymous = (options.anonymous ?? []).map(item => ({ ...item }))
  let plan = options.plan ?? 'pro'
  let subscriptionActive = options.subscriptionActive ?? plan === 'pro'
  const setBundleEnabled = vi.fn(async (name: string, enabled: boolean, source: string) => {
    const bundle = rows.find(item => item.name === name)
    if (bundle === undefined) return { application: 'failed', error: { code: 'unknown-bundle' } }
    if (bundle.source !== source) return { application: 'failed', error: { code: 'operation-error' } }
    bundle.enabled = enabled
    return { application: 'applied' }
  })
  const setPluginEnabledWithModule = vi.fn(async (
    entryId: PluginEntryId | undefined, enabled: boolean, moduleName: string, patchId?: string,
  ) => {
    const plugin = plugins.find(item => item.moduleName === moduleName
      && (entryId === undefined ? item.patchId === patchId : item.entryId === entryId))
    if (plugin === undefined) return { application: 'failed', error: { code: 'unknown-plugin' } }
    plugin.enabled = enabled
    return { application: 'applied' }
  })
  const suspendAnonymousProfilePlugins = vi.fn(async (
    match: (moduleName: string) => boolean, beforeSuspend: (rows: readonly Pick<RawPlugin, 'patchId' | 'moduleName'>[]) => Promise<void>,
  ) => {
    const selected = anonymous.filter(plugin => plugin.enabled && match(plugin.moduleName))
    if (selected.length === 0) return { application: 'applied', changed: false }
    const rows = selected.map((plugin, index) => ({ patchId: `persisted-${index}`, moduleName: plugin.moduleName }))
    await beforeSuspend(rows)
    if (options.refuseAnonymousSuspension === true) return { application: 'failed', changed: false }
    for (const plugin of selected) plugin.enabled = false
    plugins.push(...rows.map(row => ({ ...row, enabled: false })))
    return { application: 'restart-required', changed: true }
  })
  const ctx = new Context()
  ctx.provide('pluginManager', {
    listBundles: async () => rows.map(item => ({ ...item })),
    listDirectProfilePlugins: async () => plugins.map(item => ({ ...item, fiberPhase: null })),
    setBundleEnabled,
    setPluginEnabledWithModule,
    suspendAnonymousProfilePlugins,
  })
  ctx.provide('deepseekAccount', {
    getPlatformSession: async () => options.signedOut === true ? null : { token: 'platform-token' },
    getProfile: async () => {
      if (options.accountFails === true) throw new Error('offline')
      return { status: 'ready' as const, value: { plan, subscriptionEndsAt: null, subscriptionActive } }
    },
  })
  const getWorkbenchCatalog = vi.fn(async () => ({ entries: options.catalog ?? [] }))
  ctx.provide('qingclawWorkbench', {
    getWorkbenchCatalog,
    isReservedPackage: (name: string) => options.reserved?.includes(name) === true,
    marketBundleSource: (bundle: Row) => marketSource(registry, bundle.name, bundle.source),
  })
  if (options.locked !== undefined) {
    await writeFile(lockedFile, JSON.stringify({ version: 1, lockedAt: 1, bundles: options.locked }))
  }
  if (options.cached !== undefined) await writeFile(licenceFile, JSON.stringify(options.cached))
  await ctx.plugin(gate, { pollMs: 0, lockedFile, licenceFile, fallbackPrefix: '@qinglion/' })
  return {
    ctx, rows, plugins, anonymous, setBundleEnabled, setPluginEnabledWithModule, suspendAnonymousProfilePlugins,
    getWorkbenchCatalog, lockedFile, licenceFile,
    lapsed(): void { plan = 'free'; subscriptionActive = false; ctx.emit('plugin-manager/changed', { reason: 'plugin' }) },
    renewed(): void { plan = 'pro'; subscriptionActive = true; ctx.emit('plugin-manager/changed', { reason: 'plugin' }) },
    async dispose(): Promise<void> { await ctx.fiber.dispose(); await rm(dir, { recursive: true, force: true }) },
  }
}

it('leaves workbenches enabled while the licence is professional', async () => {
  const f = await fixture()
  try {
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(f.setBundleEnabled).not.toHaveBeenCalled()
    expect(f.rows[0]?.enabled).toBe(true)
  } finally { await f.dispose() }
})

it('records the enabled workbenches and disables only those when the licence lapses', async () => {
  const f = await fixture({
    plan: 'free',
    rows: [
      row('@qinglion/desk-a', true),
      row('@qinglion/desk-b', false),
      row('@deepseek-ai/dsh-other', true),
    ],
  })
  try {
    await vi.waitFor(() => { expect(f.rows[0]?.enabled).toBe(false) })
    expect(f.rows[1]?.enabled).toBe(false)
    expect(f.rows[2]?.enabled).toBe(true)
    expect(JSON.parse(await readFile(f.lockedFile, 'utf8'))).toMatchObject({
      version: 1,
      bundles: ['@qinglion/desk-a'],
    })
  } finally { await f.dispose() }
})

it('restores only the recorded workbenches after renewal', async () => {
  const f = await fixture({
    plan: 'pro',
    locked: ['@qinglion/desk-a'],
    rows: [row('@qinglion/desk-a', false), row('@qinglion/desk-b', false)],
  })
  try {
    await vi.waitFor(() => { expect(f.rows[0]?.enabled).toBe(true) })
    expect(f.rows[1]?.enabled).toBe(false)
    await vi.waitFor(async () => {
      await expect(readFile(f.lockedFile, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
    })
  } finally { await f.dispose() }
})

it('disables a workbench enabled while the licence is lapsed without adding it to the record', async () => {
  const f = await fixture({ plan: 'free', rows: [row('@qinglion/desk-a', true)] })
  try {
    await vi.waitFor(() => { expect(f.rows[0]?.enabled).toBe(false) })
    const first = JSON.parse(await readFile(f.lockedFile, 'utf8')) as { bundles: string[] }
    expect(first.bundles).toEqual(['@qinglion/desk-a'])
    const bundleRow = f.rows[0]
    if (bundleRow === undefined) throw new Error('missing row')
    bundleRow.enabled = true
    f.ctx.emit('plugin-manager/changed', { reason: 'plugin' })
    await vi.waitFor(() => { expect(bundleRow.enabled).toBe(false) })
    expect(JSON.parse(await readFile(f.lockedFile, 'utf8'))).toMatchObject({ bundles: ['@qinglion/desk-a'] })
  } finally { await f.dispose() }
})

it('locks the workbenches when nobody is signed in', async () => {
  const f = await fixture({ signedOut: true, rows: [row('@qinglion/desk-a', true)] })
  try {
    await vi.waitFor(() => { expect(f.rows[0]?.enabled).toBe(false) })
  } finally { await f.dispose() }
})

it('raises the upgrade prompt when a lapsed user enables a workbench', async () => {
  const f = await fixture({
    plan: 'free',
    rows: [row('@qinglion/desk-a', false)],
    catalog: [{ packageName: '@qinglion/desk-a', title: '自媒体工作台' }],
  })
  const seen: unknown[] = []
  f.ctx.on('qingclaw-entitlement/upgrade-required', (request) => { seen.push(request) })
  try {
    f.ctx.emit('plugin-manager/operation', {
      id: 'operation' as PluginOperationId,
      time: new Date().toISOString(),
      reason: 'bundle',
      target: '@qinglion/desk-a',
      stage: 'enable',
      enabled: true,
      phase: 'started',
    })
    await vi.waitFor(() => {
      expect(seen).toEqual([{ packageName: '@qinglion/desk-a', title: '自媒体工作台' }])
    })
  } finally { await f.dispose() }
})

it('keeps quiet when a professional account enables a workbench', async () => {
  const f = await fixture({ plan: 'pro', rows: [row('@qinglion/desk-a', false)] })
  const seen: unknown[] = []
  f.ctx.on('qingclaw-entitlement/upgrade-required', (request) => { seen.push(request) })
  try {
    f.ctx.emit('plugin-manager/operation', {
      id: 'operation' as PluginOperationId,
      time: new Date().toISOString(),
      reason: 'bundle',
      target: '@qinglion/desk-a',
      stage: 'enable',
      enabled: true,
      phase: 'started',
    })
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(seen).toEqual([])
  } finally { await f.dispose() }
})

it('keeps quiet when a signed-out user enables a workbench', async () => {
  const f = await fixture({ signedOut: true, rows: [row('@qinglion/desk-a', false)] })
  const seen: unknown[] = []
  f.ctx.on('qingclaw-entitlement/upgrade-required', (request) => { seen.push(request) })
  try {
    f.ctx.emit('plugin-manager/operation', {
      id: 'operation' as PluginOperationId,
      time: new Date().toISOString(),
      reason: 'bundle',
      target: '@qinglion/desk-a',
      stage: 'enable',
      enabled: true,
      phase: 'started',
    })
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(seen).toEqual([])
  } finally { await f.dispose() }
})

it('uses the cached licence when the account cannot answer', async () => {
  const f = await fixture({
    accountFails: true,
    cached: { active: true, plan: 'pro', endsAt: new Date(Date.now() + 86_400_000).toISOString(), checkedAt: 1 },
    rows: [row('@qinglion/desk-a', true)],
  })
  try {
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(f.setBundleEnabled).not.toHaveBeenCalled()
  } finally { await f.dispose() }
})

it('locks from a cached licence whose period has ended', async () => {
  const f = await fixture({
    accountFails: true,
    cached: { active: true, plan: 'pro', endsAt: new Date(Date.now() - 1000).toISOString(), checkedAt: 1 },
    rows: [row('@qinglion/desk-a', true)],
  })
  try {
    await vi.waitFor(() => { expect(f.rows[0]?.enabled).toBe(false) })
  } finally { await f.dispose() }
})

it('leaves local and unverified bundles selected even when the catalog lists their package names', async () => {
  const local = [
    { ...row('@qinglion/desk-local', true), source: 'file:/profile/desk-local.tgz' },
    { ...row('@qinglion/desk-linked', true), source: 'link:/projects/desk-linked' },
    { ...row('@qinglion/desk-unverified', true), source: '@qinglion/desk-unverified@1.0.0' },
    row('@qinglion/desk-shipped', true, 'installation'),
  ]
  const f = await fixture({
    plan: 'free',
    rows: [row('@qinglion/desk-market', true), ...local],
    catalog: local.map(bundle => ({ packageName: bundle.name, title: bundle.name })),
  })
  try {
    await vi.waitFor(() => { expect(f.rows[0]?.enabled).toBe(false) })
    expect(f.rows.slice(1)).toEqual(local)
    expect(f.setBundleEnabled).toHaveBeenCalledExactlyOnceWith('@qinglion/desk-market', false,
      workbenchArchive(registry, '@qinglion/desk-market', '1.0.0'))
    expect(f.getWorkbenchCatalog).not.toHaveBeenCalled()
  } finally { await f.dispose() }
})

it('discards legacy lock names whose previous release was replaced by a local copy', async () => {
  const owned = row('@qinglion/desk-market', false)
  const local = { ...row('@qinglion/desk-replaced', false), source: 'file:/profile/desk-replaced.tgz' }
  const f = await fixture({ locked: [owned.name, local.name], rows: [owned, local] })
  try {
    await vi.waitFor(async () => {
      await expect(readFile(f.lockedFile, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
    })
    expect(f.rows.map(bundle => bundle.enabled)).toEqual([true, false])
    expect(f.setBundleEnabled).toHaveBeenCalledExactlyOnceWith(owned.name, true, owned.source)
  } finally { await f.dispose() }
})

it('uses the prompt source for a paid enable and leaves a later same-name local copy disabled', async () => {
  const market = row('@qinglion/desk-a', false)
  const f = await fixture({ plan: 'free', rows: [market] })
  const seen: unknown[] = []
  f.ctx.on('qingclaw-entitlement/upgrade-required', (request) => { seen.push(request) })
  try {
    f.ctx.emit('plugin-manager/operation', {
      id: 'operation' as PluginOperationId,
      time: new Date().toISOString(),
      reason: 'bundle',
      target: market.name,
      stage: 'enable',
      enabled: true,
      phase: 'started',
    })
    await vi.waitFor(() => { expect(seen).toHaveLength(1) })
    if (f.rows[0] === undefined) throw new Error('missing row')
    f.rows[0].source = 'file:/profile/new-desk-a.tgz'
    f.renewed()
    await vi.waitFor(() => { expect(f.setBundleEnabled).toHaveBeenCalledWith(market.name, true, market.source) })
    expect(f.rows[0].enabled).toBe(false)
  } finally { await f.dispose() }
})

it('suspends and restores a reserved-name local bundle while its renamed counterpart remains selected', async () => {
  const name = '@qinglion/desk-reserved'
  const source = 'file:/profile/local-desk.tgz'
  const f = await fixture({
    reserved: [name],
    rows: [
      { ...row(name, true), source },
      { ...row('@qinglion/desk-reserved-renamed', true), source: 'file:/profile/renamed-desk.tgz' },
    ],
  })
  try {
    await vi.waitFor(async () => {
      expect(JSON.parse(await readFile(f.licenceFile, 'utf8'))).toMatchObject({ active: true })
    })
    f.lapsed()
    await vi.waitFor(() => { expect(f.rows.map(bundle => bundle.enabled)).toEqual([false, true]) })
    expect(f.rows[0]?.source).toBe(source)
    expect(JSON.parse(await readFile(f.lockedFile, 'utf8'))).toMatchObject({ bundles: [name] })
    f.renewed()
    await vi.waitFor(() => { expect(f.rows.map(bundle => bundle.enabled)).toEqual([true, true]) })
    expect(f.setBundleEnabled.mock.calls).toEqual([[name, false, source], [name, true, source]])
  } finally { await f.dispose() }
})

it('suspends only reserved direct profile rows and restores the exact row after renewal', async () => {
  const name = '@qinglion/desk-reserved'
  const moduleName = name + '/desktop'
  const patchId = 'direct-desk'
  const entryId = 'initial-desk' as PluginEntryId
  const f = await fixture({
    plan: 'free',
    reserved: [name],
    rows: [],
    plugins: [
      { entryId, patchId, moduleName, enabled: true },
      { entryId: 'other' as PluginEntryId, patchId: 'other', moduleName: name + '-personal/desktop', enabled: true },
      { entryId: 'already-off' as PluginEntryId, patchId: 'already-off', moduleName: name, enabled: false },
    ],
  })
  try {
    await vi.waitFor(() => { expect(f.plugins.map(plugin => plugin.enabled)).toEqual([false, true, false]) })
    expect(JSON.parse(await readFile(f.lockedFile, 'utf8'))).toMatchObject({
      bundles: [], plugins: [{ patchId, moduleName }],
    })
    const replacementId = 'reloaded-desk' as PluginEntryId
    if (f.plugins[0] === undefined) throw new Error('missing direct plugin')
    f.plugins[0].entryId = replacementId
    f.renewed()
    await vi.waitFor(() => { expect(f.plugins.map(plugin => plugin.enabled)).toEqual([true, true, false]) })
    expect(f.setPluginEnabledWithModule.mock.calls).toEqual([[entryId, false, moduleName], [replacementId, true, moduleName]])
    expect(f.setBundleEnabled).not.toHaveBeenCalled()
  } finally { await f.dispose() }
})

it('uses bundle selection for a reserved row contributed by a registered local bundle', async () => {
  const name = '@qinglion/desk-reserved'
  const source = 'link:/work/desk'
  const f = await fixture({
    plan: 'free',
    reserved: [name],
    rows: [{ ...row(name, true), source }],
  })
  try {
    await vi.waitFor(() => { expect(f.setBundleEnabled).toHaveBeenCalledExactlyOnceWith(name, false, source) })
    expect(f.setPluginEnabledWithModule).not.toHaveBeenCalled()
    const record: unknown = JSON.parse(await readFile(f.lockedFile, 'utf8'))
    expect(record).toMatchObject({ version: 1, bundles: [name] })
    expect(record).not.toHaveProperty('plugins')
  } finally { await f.dispose() }
})

it('suspends and restores a reserved bundle and a separate direct row loading the same module', async () => {
  const name = '@qinglion/desk-reserved'
  const entryId = 'same-desk-row' as PluginEntryId
  const f = await fixture({
    plan: 'free',
    reserved: [name],
    rows: [{ ...row(name, true), source: 'link:/work/desk' }],
    plugins: [{ entryId, patchId: 'desk', moduleName: name, enabled: true }],
  })
  try {
    await vi.waitFor(() => {
      expect(f.rows[0]?.enabled).toBe(false)
      expect(f.plugins[0]?.enabled).toBe(false)
    })
    expect(JSON.parse(await readFile(f.lockedFile, 'utf8'))).toMatchObject({
      bundles: [name], plugins: [{ patchId: 'desk', moduleName: name }],
    })
    f.renewed()
    await vi.waitFor(() => {
      expect(f.rows[0]?.enabled).toBe(true)
      expect(f.plugins[0]?.enabled).toBe(true)
    })
  } finally { await f.dispose() }
})

it('re-applies the licence policy after a lapsed user manually enables a reserved direct row', async () => {
  const name = '@qinglion/desk-reserved'
  const entryId = 'local-desk' as PluginEntryId
  const f = await fixture({
    plan: 'free', reserved: [name], rows: [],
    plugins: [{ entryId, patchId: 'local-desk', moduleName: name, enabled: false }],
  })
  const seen: unknown[] = []
  f.ctx.on('qingclaw-entitlement/upgrade-required', (request) => { seen.push(request) })
  try {
    f.ctx.emit('plugin-manager/operation', {
      id: 'operation' as PluginOperationId,
      time: new Date().toISOString(),
      reason: 'plugin',
      target: entryId,
      stage: 'enable',
      enabled: true,
      phase: 'started',
    })
    await vi.waitFor(() => { expect(seen).toEqual([{ packageName: name, title: name }]) })
    if (f.plugins[0] === undefined) throw new Error('missing direct plugin')
    f.plugins[0].enabled = true
    f.ctx.emit('plugin-manager/changed', { reason: 'plugin' })
    await vi.waitFor(() => { expect(f.setPluginEnabledWithModule).toHaveBeenCalledWith(entryId, false, name) })
    expect(f.plugins[0].enabled).toBe(false)
  } finally { await f.dispose() }
})

it('records only enabled anonymous reserved rows and restores them by saved ID before restart', async () => {
  const name = '@qinglion/desk-reserved'
  const moduleName = name + '/desktop'
  const f = await fixture({
    plan: 'free', reserved: [name], rows: [],
    anonymous: [
      { moduleName, enabled: true },
      { moduleName: name, enabled: false },
      { moduleName: name + '-personal', enabled: true },
    ],
  })
  try {
    await vi.waitFor(() => { expect(f.anonymous.map(row => row.enabled)).toEqual([false, false, true]) })
    expect(JSON.parse(await readFile(f.lockedFile, 'utf8'))).toMatchObject({
      bundles: [], plugins: [{ patchId: 'persisted-0', moduleName }],
    })
    f.renewed()
    await vi.waitFor(() => { expect(f.plugins[0]?.enabled).toBe(true) })
    expect(f.setPluginEnabledWithModule).toHaveBeenCalledExactlyOnceWith(undefined, true, moduleName, 'persisted-0')
  } finally { await f.dispose() }
})

it('removes the provisional licence record when anonymous suspension fails before writing', async () => {
  const name = '@qinglion/desk-reserved'
  const f = await fixture({
    plan: 'free', reserved: [name], rows: [],
    anonymous: [{ moduleName: name, enabled: true }], refuseAnonymousSuspension: true,
  })
  try {
    await vi.waitFor(() => { expect(f.suspendAnonymousProfilePlugins).toHaveBeenCalled() })
    await f.suspendAnonymousProfilePlugins.mock.results[0]?.value
    await vi.waitFor(async () => {
      await expect(readFile(f.lockedFile, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
    })
    expect(f.anonymous[0]?.enabled).toBe(true)
  } finally { await f.dispose() }
})
