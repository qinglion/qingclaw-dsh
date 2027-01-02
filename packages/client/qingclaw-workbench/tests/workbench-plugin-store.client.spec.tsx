// @vitest-environment jsdom
import { Context } from '@deepseek-ai/cordis'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { workbenchArchive } from '../src/market-source.ts'
import { WorkbenchPage } from '../src/client/WorkbenchPage.tsx'
import { NS, zh } from '../src/client/locales.ts'
import { createWorkbenchPluginStore, needsSignIn, WorkbenchCompatibilityError } from '../src/client/workbench-plugin-store.ts'
import type { ProEntitlement, WorkbenchActiveInstall, WorkbenchCatalogEntry, WorkbenchInstallResult } from '../src/types.ts'

/** One Host answer as the Remote boundary delivers it. */
type Answer<T> = { ok: true; value: T } | { ok: false; error: { code: string; message: string } }

it('installs the exact private package and restores favorites and panel launchers on reload', async () => {
  const ctx = new Context()
  await ctx.plugin(SlotRegistry)
  const entry: WorkbenchCatalogEntry = { packageName: '@qinglion/dsh-media-desk', version: '2.7.2', panelId: 'media-desk', title: '自媒体工作台',
    description: '创作', category: '工具', author: 'QingClaw', registry: 'https://npm.qingclaw.com/' }
  let installed = false
  let installedVersion = entry.version
  const installWorkbench = vi.fn(async (_name: string, _version: string, _id: string): Promise<Answer<WorkbenchInstallResult>> => {
    installed = true
    return { ok: true, value: { application: 'applied' } }
  })
  let offline = false
  const getWorkbenchCatalog = vi.fn(async () => ({ ok: true, value: { entries: [entry], stale: offline } }))
  const getWorkbenchReadme = vi.fn(async (): Promise<Answer<string>> => ({ ok: true, value: 'private registry document' }))
  const readBundleDetail = vi.fn(async () => ({ ok: true, value: { status: 'found', path: 'README.md', markdown: 'installed document' } }))
  let receipt: Answer<WorkbenchInstallResult>
  ctx.provide('remote', { $on: () => () => {}, $stream: () => Object.assign([], { dispose() {} }), qingclawWorkbench: { getWorkbenchCatalog, getWorkbenchReadme,
    startWorkbenchInstall: async (name: string, version: string, kind: string, requestId: string) => {
      receipt = await installWorkbench(name, version, requestId)
      return { ok: true, value: { name, version, kind, requestId, phase: 'queued' } }
    },
    getWorkbenchInstallResult: async () => receipt,
    getActiveInstalls: async () => ({ ok: true, value: [] }) }, pluginManager: {
    readBundleDetail,
    listBundles: async () => ({ ok: true, value: installed ? [{ name: entry.packageName, version: installedVersion, installed: true, availability: 'profile' }] : [] }),
  } } as never)
  ctx.provide('accountUi', { getSnapshot: () => ({ view: undefined, failed: false }) } as never)
  const root = ctx.slots.register({ name: 'root', children: { main: { kind: 'keyed', scope: 'root' },
    'sidebar.panellist': { kind: 'list', scope: 'root' } } } as never, () => null)
  window.localStorage.clear()
  let store = createWorkbenchPluginStore(ctx)
  try {
    expect((await store.load())[0]).toMatchObject({ installed: false })
    await expect(store.install('dsh-native-workbench')).rejects.toThrow()
    expect(installWorkbench).not.toHaveBeenCalled()
    expect(await store.readReadme(entry.packageName, entry.version, 'zh')).toEqual({ markdown: 'private registry document' })
    expect(getWorkbenchReadme).toHaveBeenCalledWith(entry.packageName, entry.version, 'zh')
    await expect(store.readReadme(entry.packageName, '0.0.1', 'zh')).rejects.toThrow()
    offline = true
    expect((await store.load())[0]?.installable).toBe(false)
    await expect(store.install(entry.packageName)).rejects.toThrow('请联网')
    expect(installWorkbench).not.toHaveBeenCalled()
    offline = false
    // The Host reports a missing sign-in, and the store keeps the code for the UI to act on.
    installWorkbench.mockResolvedValueOnce({ ok: false, error: { code: 'qingclaw-workbench/sign-in-required', message: 'Sign in' } })
    const refused = await store.install(entry.packageName).catch((error: unknown) => error)
    expect(needsSignIn(refused)).toBe(true)
    expect(needsSignIn(new Error('other'))).toBe(false)
    getWorkbenchReadme.mockResolvedValueOnce({ ok: false, error: { code: 'qingclaw-workbench/sign-in-required', message: 'Sign in' } })
    const unreadable = await store.readReadme(entry.packageName, entry.version, 'zh').catch((error: unknown) => error)
    expect(needsSignIn(unreadable)).toBe(true)
    installWorkbench.mockResolvedValueOnce({ ok: true, value: { application: 'failed', diagnostic: '私服拒绝安装' } })
    await expect(store.install(entry.packageName)).rejects.toThrow('私服拒绝安装')
    const versions = { version: entry.version, runtimeVersion: '0.2.3-alpha.4' }
    installWorkbench.mockResolvedValueOnce({ ok: true, value: { application: 'failed', incompatible: versions } })
    const incompatible = await store.install(entry.packageName).catch((error: unknown) => error)
    expect(incompatible).toBeInstanceOf(WorkbenchCompatibilityError)
    expect(incompatible).toMatchObject({ versions })
    expect(store.snapshot()[0]?.candidateIncompatible).toEqual(versions)
    const attempts = installWorkbench.mock.calls.length
    await expect(store.install(entry.packageName)).rejects.toBeInstanceOf(WorkbenchCompatibilityError)
    expect(installWorkbench).toHaveBeenCalledTimes(attempts)
    getWorkbenchCatalog.mockResolvedValueOnce({ ok: true, value: { entries: [{ ...entry, engines: { dsh: '^0.2.3' } }], stale: false } })
    expect((await store.load(true))[0]?.candidateIncompatible).toBeUndefined()
    await store.install(entry.packageName)
    expect(installWorkbench).toHaveBeenLastCalledWith(entry.packageName, entry.version, expect.any(String))
    expect(await store.readReadme(entry.packageName, entry.version, 'zh')).toMatchObject({ markdown: 'installed document' })
    expect(readBundleDetail).toHaveBeenCalledWith(entry.packageName, 'zh', { npmFileSources: [] })
    installedVersion = '2.6.0'
    await store.load()
    expect(await store.readReadme(entry.packageName, entry.version, 'zh')).toEqual({ markdown: 'private registry document' })
    expect(readBundleDetail).toHaveBeenCalledTimes(1)
    expect(ctx.slots.entriesOfSlot('sidebar.panellist')).toEqual([])
    const panel = ctx.slots.register({ name: 'main', key: entry.panelId } as never, () => null)
    expect((await store.load())[0]).toMatchObject({ installed: true })
    store.setFavorite(entry.packageName, true)
    expect(ctx.slots.entriesOfSlot('sidebar.panellist').map(e => e.options.id)).toEqual([entry.panelId])
    store.dispose()
    offline = true
    store = createWorkbenchPluginStore(ctx)
    expect((await store.load())[0]).toMatchObject({ favorite: true, installed: true })
    expect(ctx.slots.entriesOfSlot('sidebar.panellist').map(e => e.options.id)).toEqual([entry.panelId])
    panel()
  } finally { store.dispose(); root(); window.localStorage.clear(); await ctx.fiber.dispose() }
})

it('lists an installed plugin with its own entry point without adding a launcher', async () => {
  const ctx = new Context()
  await ctx.plugin(SlotRegistry)
  const entry = { packageName: '@qinglion/dsh-clip', version: '1.0.0', title: '底栏工具', description: '只在底栏出现',
    category: '工具', author: 'QingClaw', registry: 'https://npm.qingclaw.com/' }
  ctx.provide('remote', { $on: () => () => {}, $stream: () => Object.assign([], { dispose() {} }), qingclawWorkbench: {
    getWorkbenchCatalog: async () => ({ ok: true, value: { entries: [entry], stale: false } }),
    getActiveInstalls: async () => ({ ok: true, value: [] }),
  }, pluginManager: {
    listBundles: async () => ({ ok: true, value: [{ name: entry.packageName, version: entry.version, installed: true, availability: 'profile' }] }),
  } } as never)
  ctx.provide('accountUi', { getSnapshot: () => ({ view: undefined, failed: false }) } as never)
  const root = ctx.slots.register({ name: 'root', children: { main: { kind: 'keyed', scope: 'root' },
    'sidebar.panellist': { kind: 'list', scope: 'root' } } } as never, () => null)
  const store = createWorkbenchPluginStore(ctx)
  try {
    expect((await store.load())[0]).toMatchObject({ installed: true })
    // The plugin's own surface is where a user opens it, so the directory adds no launcher.
    expect(ctx.slots.entriesOfSlot('sidebar.panellist')).toEqual([])
  } finally { store.dispose(); root(); await ctx.fiber.dispose() }
})

it('offers the upgrade while the account holds no licence and installs once it buys one', async () => {
  let signedIn = false
  let active = false
  const { ctx, store, root, setInstalled } = await mountProgress({
    signedIn: () => signedIn,
    entitlement: () => ({ ok: true, value: { active, plan: active ? 'pro' : null, endsAt: null } }),
  })
  try {
    // Signed out, the market keeps the installation action, which asks for a sign-in first.
    expect((await store.load())[0]?.upgradeRequired).toBe(false)
    signedIn = true
    active = false
    await store.load(true)
    expect(store.snapshot()[0]?.upgradeRequired).toBe(true)
    // An installed copy is refused an update the same way, so it offers the same action.
    setInstalled(true)
    await store.load(true)
    expect(store.snapshot()[0]?.upgradeRequired).toBe(true)
    setInstalled(false)
    // The purchase lands on the account, so the viewer's return re-reads the licence.
    active = true
    await store.refreshEntitlement()
    expect(store.snapshot()[0]?.upgradeRequired).toBe(false)
  } finally { store.dispose(); root(); await ctx.fiber.dispose() }
})

it('re-reads the licence when the account changes elsewhere', async () => {
  let active = false
  const { ctx, store, root } = await mountProgress({
    signedIn: () => true,
    entitlement: () => ({ ok: true, value: { active, plan: active ? 'pro' : null, endsAt: null } }),
  })
  try {
    expect((await store.load())[0]?.upgradeRequired).toBe(true)
    active = true
    ctx.emit('account-ui/change', { view: undefined, failed: false }, true)
    await vi.waitFor(() => { expect(store.snapshot()[0]?.upgradeRequired).toBe(false) })
  } finally { store.dispose(); root(); await ctx.fiber.dispose() }
})

it('keeps the installation action when the licence cannot be read', async () => {
  const { ctx, store, root, setEntitlement } = await mountProgress({
    signedIn: () => true,
    entitlement: () => ({ ok: false, error: { code: 'gateway/internal', message: 'offline' } }),
  })
  try {
    expect((await store.load())[0]?.upgradeRequired).toBe(false)
    // A transport failure is not a refusal: the account keeps its installation action.
    const read = vi.fn(async (): Promise<Answer<ProEntitlement>> => { throw new Error('offline') })
    setEntitlement(read)
    await store.refreshEntitlement()
    expect(store.snapshot()[0]?.upgradeRequired).toBe(false)
    // A disposed store settles a late return read without publishing it.
    store.dispose()
    await store.refreshEntitlement()
    expect(read).toHaveBeenCalledTimes(2)
  } finally { store.dispose(); root(); await ctx.fiber.dispose() }
})

it('publishes operation failures for the overlay that shows them', async () => {
  const { ctx, store, root } = await mountProgress()
  try {
    expect(store.notice()).toBeUndefined()
    let notified = 0
    const stop = store.subscribe(() => { notified += 1 })
    store.notifyNotice('installError')
    expect(store.notice()).toEqual({ key: 'installError', seq: 1 })
    expect(notified).toBe(1)
    store.notifyNotice('installError')
    expect(store.notice()).toEqual({ key: 'installError', seq: 1 })
    store.dismissNotice()
    expect(store.notice()).toEqual({ key: 'installError', seq: 2 })
    store.dismissNotice()
    expect(store.notice()).toBeUndefined()
    expect(notified).toBe(4)
    stop()
  } finally { store.dispose(); root(); await ctx.fiber.dispose() }
})

/** A promise whose settlement the test controls. */
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((setter) => { resolve = setter })
  return { promise, resolve }
}

const progressEntry = { packageName: '@qinglion/dsh-desk', version: '1.0.0', panelId: 'desk', title: 'Desk',
  description: '', category: '', author: '', registry: 'https://npm.qingclaw.com/' }

type ActiveInstallFixture = Omit<WorkbenchActiveInstall, 'requestId'> & { readonly requestId: string }

/** A Host whose installation events and active-install recovery the test drives. */
async function mountProgress(options: {
  active?: () => readonly ActiveInstallFixture[]
  start?: (record: ActiveInstallFixture) => Promise<Answer<ActiveInstallFixture>>
  wait?: (requestId: string) => Promise<unknown>
  stale?: () => boolean
  catalog?: () => Promise<unknown>
  bundles?: () => Promise<unknown>
  activeDelay?: Promise<unknown>
  /** Whether the account stream reports a stored credential. */
  signedIn?: () => boolean
  /** The licence the account reads back, or the failure the Remote boundary reports. */
  entitlement?: () => Answer<ProEntitlement> | Promise<Answer<ProEntitlement>>
} = {}) {
  const ctx = new Context()
  await ctx.plugin(SlotRegistry)
  let installed = false
  const queue = new TransformStream<{ value: readonly ActiveInstallFixture[]; accept(): void }>()
  const writer = queue.writable.getWriter()
  let activeRecords: readonly ActiveInstallFixture[] = []
  const receipts = new Map<string, unknown>()
  const publishQueue = (value: readonly ActiveInstallFixture[]) => {
    activeRecords = value
    return writer.write({ value, accept() {} })
  }
  const handlers = new Map<string, (payload: never) => void>()
  const installWorkbench = vi.fn(async (_name: string, _version: string, _requestId: string): Promise<Answer<WorkbenchInstallResult>> =>
    ({ ok: true, value: { application: 'applied' } }))
  type ManagementAnswer = {
    ok: boolean
    value?: { application: string; error?: { code?: string; diagnostic?: string } }
    error?: { code: string; message: string }
  }
  const management = async (): Promise<ManagementAnswer> => ({ ok: true, value: { application: 'applied' } })
  const removeBundle = vi.fn(management)
  const setBundleEnabled = vi.fn(management)
  const updateWorkbench = vi.fn((_name: string, _version: string, _id: string) => management())
  const startWorkbenchInstall = vi.fn(async (name: string, version: string, kind: 'install' | 'update', requestId: string) => {
    const record = { name, version, kind, requestId, phase: 'queued' } as const
    if (options.start) return options.start(record)
    activeRecords = [...activeRecords, record]
    const run = kind === 'install' ? installWorkbench : updateWorkbench
    void run(name, version, requestId).then(async (reply) => {
      receipts.set(requestId, reply)
      await publishQueue(activeRecords.filter(active => active.requestId !== requestId))
    }).catch(() => {})
    return { ok: true, value: record }
  })
  const getWorkbenchInstallResult = vi.fn(async (id: string) => receipts.get(id) ?? { ok: true, value: await options.wait?.(id) ?? null })
  const cancelWorkbenchInstall = vi.fn(async (_id: string): Promise<Answer<{ status: string }>> =>
    ({ ok: true, value: { status: 'cancelled' } }))
  type DetailAnswer = {
    ok: boolean
    value?: { status: string; path?: string; markdown?: string }
    error?: { code: string; message: string }
  }
  const readBundleDetail = vi.fn(async (): Promise<DetailAnswer> =>
    ({ ok: true, value: { status: 'found', path: 'README.md', markdown: 'doc' } }))
  const getWorkbenchReadme = vi.fn(async (): Promise<{ ok: boolean; value: string | null }> => ({ ok: true, value: 'registry doc' }))
  let entitlementRead: () => Answer<ProEntitlement> | Promise<Answer<ProEntitlement>> =
    options.entitlement ?? (() => ({ ok: true, value: { active: false, plan: null, endsAt: null } }))
  ctx.provide('remote', {
    $stream: () => Object.assign(queue.readable, { dispose: () => writer.close() }),
    $on: (event: string, handler: (payload: never) => void) => { handlers.set(event, handler); return () => { handlers.delete(event) } },
    qingclawWorkbench: {
      getWorkbenchCatalog: options.catalog ?? (async () => ({
        ok: true, value: { entries: [progressEntry], stale: options.stale?.() ?? false } })),
      getActiveInstalls: async () => {
        const value = options.active?.() ?? activeRecords
        await options.activeDelay
        return { ok: true, value }
      },
      getWorkbenchReadme,
      startWorkbenchInstall, getWorkbenchInstallResult, cancelWorkbenchInstall,
      getEntitlement: async () => entitlementRead(),
    },
    pluginManager: {
      listBundles: options.bundles ?? (async () => ({ ok: true, value: installed
        ? [{ name: progressEntry.packageName, version: progressEntry.version, installed: true, availability: 'profile',
          source: workbenchArchive(progressEntry.registry, progressEntry.packageName, progressEntry.version) }] : [] })),
      readBundleDetail,
      removeBundle,
      setBundleEnabled,
    },
  } as never)
  ctx.provide('accountUi', {
    getSnapshot: () => ({ view: options.signedIn?.() === true ? { status: 'credential-stored' } : undefined, failed: false }),
  } as never)
  const root = ctx.slots.register({ name: 'root', children: { main: { kind: 'keyed', scope: 'root' },
    'sidebar.panellist': { kind: 'list', scope: 'root' } } } as never, () => null)
  const store = createWorkbenchPluginStore(ctx)
  const emit = (event: string, payload: unknown): void => { handlers.get(event)?.(payload as never) }
  return { ctx, store, root, installWorkbench, updateWorkbench, removeBundle, setBundleEnabled,
    readBundleDetail, getWorkbenchReadme, emit, publishQueue, startWorkbenchInstall, getWorkbenchInstallResult, cancelWorkbenchInstall,
    setInstalled: (value: boolean) => { installed = value },
    setEntitlement: (read: () => Answer<ProEntitlement> | Promise<Answer<ProEntitlement>>) => { entitlementRead = read } }
}

function updateEntry(name: string): WorkbenchCatalogEntry {
  return { ...progressEntry, packageName: '@qinglion/dsh-' + name, panelId: name, title: name }
}

function updateBundle(entry: WorkbenchCatalogEntry, version = '0.9.0') {
  return { name: entry.packageName, version, installed: true, enabled: true, availability: 'profile',
    source: workbenchArchive(entry.registry, entry.packageName, version) }
}

const licensed = {
  signedIn: () => true,
  entitlement: (): Answer<ProEntitlement> => ({ ok: true, value: { active: true, plan: 'pro', endsAt: null } }),
}

it('offers and applies the next release on reopening the market without closing the success banner', async () => {
  let entry = progressEntry
  let installed = '0.9.0'
  const { ctx, store, root, updateWorkbench, startWorkbenchInstall } = await mountProgress({
    ...licensed,
    catalog: async () => ({ ok: true, value: { entries: [entry], stale: false } }),
    bundles: async () => ({ ok: true, value: [updateBundle(entry, installed)] }),
  })
  updateWorkbench.mockImplementation(async (_name, version) => {
    installed = version
    return { ok: true, value: { application: 'applied' } }
  })
  const locale = new LocaleRuntime(ctx)
  locale.setLocale('zh')
  const unregister = locale.register(NS, 'zh', zh)
  const open = () => render(<WorkbenchPage directory={{ list: async () => [], change: async () => 'done' }} pluginStore={store} renderSlot={() => null} openSubscriptionPage={() => {}}
    t={locale.bind(NS)} />)
  const clickUpdate = async () => {
    const button = await screen.findByRole<HTMLButtonElement>('button', { name: zh.updateAll })
    await waitFor(() => { expect(button.disabled).toBe(false) })
    fireEvent.click(button)
    await screen.findByText('已升级 1 个插件')
  }
  let page = open()
  try {
    await clickUpdate()
    page.unmount()
    entry = { ...progressEntry, version: '1.1.0' }
    page = open()
    await screen.findByText('Desk · 1.0.0 → 1.1.0')
    expect(screen.queryByText('已升级 1 个插件')).toBeNull()
    expect(startWorkbenchInstall).toHaveBeenCalledOnce()
    await clickUpdate()
    expect(startWorkbenchInstall).toHaveBeenCalledTimes(2)
    expect(startWorkbenchInstall).toHaveBeenLastCalledWith(entry.packageName, entry.version, 'update', expect.any(String), '1.0.0')
  } finally { page.unmount(); unregister(); store.dispose(); root(); await ctx.fiber.dispose() }
})

it('updates an incompatible installed copy but skips unsupported releases, other sources and non-upgrades', async () => {
  const repair = updateEntry('repair')
  const blocked = updateEntry('blocked')
  const current = updateEntry('current')
  const newer = updateEntry('newer')
  const local = updateEntry('smart-review')
  const bundled = updateEntry('bundled')
  const runtimeVersion = '0.3.0-rc.2'
  const entries = [repair, { ...blocked, candidateIncompatible: { version: blocked.version, runtimeVersion, requiredRange: '>=0.4.0' } },
    current, newer, local, bundled, updateEntry('uninstalled')]
  const bundles = [
    { ...updateBundle(repair), error: { incompatible: [{ name: repair.packageName, version: '0.9.0', runtimeVersion,
      requirements: { dsh: '0.2.3' } }] } },
    updateBundle(blocked), updateBundle(current, current.version), updateBundle(newer, '1.1.0'),
    { ...updateBundle(local), source: 'link:./smart-review' },
    { ...updateBundle(bundled), availability: 'installation' },
  ]
  const { ctx, store, root, startWorkbenchInstall, installWorkbench } = await mountProgress({
    ...licensed, catalog: async () => ({ ok: true, value: { entries, stale: false } }),
    bundles: async () => ({ ok: true, value: bundles }),
  })
  try {
    expect((await store.load())[0]?.incompatible).toMatchObject({ version: '0.9.0', runtimeVersion })
    expect(store.availableUpdates().map(item => item.id)).toEqual([repair.packageName])
    await store.updateAll()
    expect(startWorkbenchInstall).toHaveBeenCalledTimes(1)
    expect(startWorkbenchInstall).toHaveBeenCalledWith(repair.packageName, repair.version, 'update', expect.any(String), '0.9.0')
    expect(installWorkbench).not.toHaveBeenCalled()
  } finally { store.dispose(); root(); await ctx.fiber.dispose() }
})

it.each([
  ['offline', 'loadError'], ['signed-out', 'signInRequired'], ['unknown', 'loadError'], ['expired', 'proRequired'],
])('stops a batch if the refreshed market is %s', async (reason, notice) => {
  let changed = false
  const { ctx, store, root, startWorkbenchInstall } = await mountProgress({
    bundles: async () => ({ ok: true, value: [updateBundle(progressEntry)] }),
    signedIn: () => !changed || reason !== 'signed-out',
    stale: () => changed && reason === 'offline',
    entitlement: () => {
      if (changed && reason === 'unknown') return { ok: false, error: { code: 'offline', message: 'unavailable' } }
      if (changed && reason === 'expired') return { ok: true, value: { active: false, plan: null, endsAt: null } }
      return licensed.entitlement()
    },
  })
  try {
    await store.load()
    expect(store.availableUpdates()).toHaveLength(1)
    changed = true
    await store.updateAll()
    expect(store.availableUpdates()).toEqual([])
    expect(store.updateBatch()).toBeUndefined()
    expect(store.notice()?.key).toBe(notice)
    await store.updateAll()
    expect(startWorkbenchInstall).not.toHaveBeenCalled()
  } finally { store.dispose(); root(); await ctx.fiber.dispose() }
})

it('rechecks the selected releases and installed copies after refresh without adding new candidates', async () => {
  const keep = updateEntry('keep')
  const changed = updateEntry('changed')
  const replaced = updateEntry('replaced')
  const switched = updateEntry('switched')
  const removed = updateEntry('removed')
  const added = updateEntry('added')
  let entries = [keep, changed, replaced, switched, removed]
  let bundles = entries.map(entry => updateBundle(entry))
  const { ctx, store, root, updateWorkbench } = await mountProgress({
    ...licensed, catalog: async () => ({ ok: true, value: { entries, stale: false } }),
    bundles: async () => ({ ok: true, value: bundles }),
  })
  try {
    await store.load()
    expect(store.availableUpdates()).toHaveLength(5)
    entries = [keep, { ...changed, version: '1.0.1' }, replaced, switched, removed, added]
    bundles = [updateBundle(keep), updateBundle(changed), updateBundle(replaced, '0.9.1'),
      { ...updateBundle(switched), source: 'link:./local' }, updateBundle(added)]
    await store.updateAll()
    expect(store.updateBatch()).toMatchObject({ targets: [{ id: keep.packageName }], completed: 1 })
    expect(updateWorkbench).toHaveBeenCalledTimes(1)
    expect(updateWorkbench).toHaveBeenCalledWith(keep.packageName, keep.version, expect.any(String))
    store.dismissUpdateBatch()
    bundles = []
    await store.updateAll()
    expect(store.updateBatch()).toBeUndefined()
    expect(store.notice()?.key).toBe('updatesChanged')
    expect(updateWorkbench).toHaveBeenCalledTimes(1)
  } finally { store.dispose(); root(); await ctx.fiber.dispose() }
})

it('clears the batch after a failed refresh so the next click can retry', async () => {
  let fail = false
  const { ctx, store, root, updateWorkbench } = await mountProgress({
    ...licensed, bundles: async () => ({ ok: true, value: [updateBundle(progressEntry)] }),
    catalog: async () => fail ? { ok: false, error: { code: 'network', message: 'catalog unavailable' } }
      : { ok: true, value: { entries: [progressEntry], stale: false } },
  })
  try {
    await store.load()
    fail = true
    await expect(store.updateAll()).rejects.toThrow('catalog unavailable')
    expect(store.updateBatch()).toBeUndefined()
    expect(updateWorkbench).not.toHaveBeenCalled()
    fail = false
    await store.updateAll()
    expect(updateWorkbench).toHaveBeenCalledTimes(1)
    expect(store.updateBatch()).toMatchObject({ completed: 1, failed: [] })
  } finally { store.dispose(); root(); await ctx.fiber.dispose() }
})

it('waits for the account stream to recover before refreshing the catalogue and installed bundles', async () => {
  const catalog = vi.fn(async () => ({ ok: true, value: { entries: [progressEntry], stale: false } }))
  const bundles = vi.fn(async () => ({ ok: true, value: [updateBundle(progressEntry)] }))
  const { ctx, store, root, setEntitlement } = await mountProgress({ ...licensed, catalog, bundles })
  try {
    await store.load()
    expect(store.availableUpdates()).toHaveLength(1)
    catalog.mockClear()
    bundles.mockClear()
    const pending = deferred<Answer<ProEntitlement>>()
    setEntitlement(() => pending.promise)
    const refresh = store.refreshEntitlement()
    ctx.emit('account-ui/change', { view: undefined, failed: true }, true)
    pending.resolve(licensed.entitlement())
    await refresh
    expect(store.availableUpdates()).toHaveLength(0)
    expect(catalog).not.toHaveBeenCalled()
    expect(bundles).not.toHaveBeenCalled()
    setEntitlement(licensed.entitlement)
    ctx.emit('account-ui/change', { view: undefined, failed: false }, true)
    await vi.waitFor(() => { expect(store.availableUpdates()).toHaveLength(1) })
    expect(catalog).toHaveBeenCalledTimes(1)
    expect(bundles).toHaveBeenCalledTimes(1)
  } finally { store.dispose(); root(); await ctx.fiber.dispose() }
})

it('refreshes after an old catalogue read settles across a disconnect and reconnect', async () => {
  const prior = deferred<Answer<ProEntitlement>>()
  const entitlement = vi.fn(async () => licensed.entitlement()).mockImplementationOnce(() => prior.promise)
  const { ctx, store, root } = await mountProgress({
    signedIn: licensed.signedIn, entitlement,
    bundles: async () => ({ ok: true, value: [updateBundle(progressEntry)] }),
  })
  try {
    await vi.waitFor(() => { expect(entitlement).toHaveBeenCalledTimes(1) })
    ctx.emit('account-ui/change', { view: undefined, failed: true }, true)
    ctx.emit('account-ui/change', { view: undefined, failed: false }, true)
    prior.resolve(licensed.entitlement())
    await vi.waitFor(() => { expect(store.availableUpdates()).toHaveLength(1) })
    expect(entitlement).toHaveBeenCalledTimes(2)
  } finally { store.dispose(); root(); await ctx.fiber.dispose() }
})

it('does not submit a selection under different credentials when the account changes during refresh', async () => {
  const { ctx, store, root, updateWorkbench } = await mountProgress({
    ...licensed, bundles: async () => ({ ok: true, value: [updateBundle(progressEntry)] }),
  })
  try {
    await store.load()
    const refreshing = store.updateAll()
    ctx.emit('account-ui/change', { view: undefined, failed: false }, true)
    await refreshing
    expect(store.updateBatch()).toBeUndefined()
    expect(updateWorkbench).not.toHaveBeenCalled()
    expect(store.notice()?.key).toBe('updatesChanged')
    await store.updateAll()
    expect(updateWorkbench).toHaveBeenCalledTimes(1)
  } finally { store.dispose(); root(); await ctx.fiber.dispose() }
})

it('does not start a batch while another package is being installed', async () => {
  const other = updateEntry('other')
  const gate = deferred<Answer<WorkbenchInstallResult>>()
  const { ctx, store, root, installWorkbench, updateWorkbench } = await mountProgress({
    ...licensed, bundles: async () => ({ ok: true, value: [updateBundle(progressEntry)] }),
    catalog: async () => ({ ok: true, value: { entries: [progressEntry, other], stale: false } }),
  })
  installWorkbench.mockImplementationOnce(() => gate.promise)
  try {
    await store.load()
    const installing = store.install(other.packageName)
    await store.updateAll()
    expect(store.updateBatch()).toBeUndefined()
    expect(updateWorkbench).not.toHaveBeenCalled()
    gate.resolve({ ok: true, value: { application: 'applied' } })
    await installing
    await store.updateAll()
    expect(updateWorkbench).toHaveBeenCalledTimes(1)
  } finally { store.dispose(); root(); await ctx.fiber.dispose() }
})

it.each(['stale', 'old source', 'rejected', 'stalled'] as const)('publishes a committed version despite a %s local read', async (fault) => {
  const gate = deferred<undefined>()
  let committed = false
  let reads = 0
  const { ctx, store, root, updateWorkbench } = await mountProgress({
    ...licensed,
    bundles: async () => {
      if (committed && reads++ === 0) {
        if (fault === 'rejected') throw new Error('disconnected')
        if (fault === 'old source') return { ok: true, value: [{ ...updateBundle(progressEntry), version: progressEntry.version }] }
        if (fault === 'stalled') await gate.promise
        return { ok: true, value: [updateBundle(progressEntry)] }
      }
      const version = committed ? progressEntry.version : '0.9.0'
      return { ok: true, value: [updateBundle(progressEntry, version)] }
    },
  })
  updateWorkbench.mockImplementationOnce(async () => {
    committed = true
    return { ok: true, value: { application: 'applied' } }
  })
  vi.useFakeTimers()
  try {
    await store.load()
    const running = store.updateAll()
    await vi.advanceTimersByTimeAsync(0)
    expect(store.updateBatch()).toMatchObject({ completed: 1, failed: [] })
    expect(store.snapshot()[0]).toMatchObject({ installedVersion: progressEntry.version, updateAvailable: false })
    await running
    await vi.advanceTimersByTimeAsync(10_000)
    expect(reads).toBe(2)
    gate.resolve(undefined)
    await vi.advanceTimersByTimeAsync(0)
    expect(store.availableUpdates()).toHaveLength(0)
    expect(updateWorkbench).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
  } finally {
    gate.resolve(undefined)
    store.dispose()
    vi.useRealTimers()
    root()
    await ctx.fiber.dispose()
  }
})

it.each([true, false])('reconciles a missing acknowledgement without resending, accepted=%s', async (accepted) => {
  const gate = deferred<undefined>()
  let active: ActiveInstallFixture[] = []
  let committed = false
  const { ctx, store, root, startWorkbenchInstall, publishQueue } = await mountProgress({
    ...licensed,
    start: async (record) => {
      if (accepted) active = [{ ...record, phase: 'running' }]
      await gate.promise
      return { ok: true, value: record }
    },
    active: () => active,
    wait: async () => committed ? { application: 'applied' } : null,
    bundles: async () => ({ ok: true, value: [updateBundle(progressEntry, committed ? progressEntry.version : '0.9.0')] }),
  })
  vi.useFakeTimers()
  try {
    await store.load()
    const running = store.updateAll()
    await vi.advanceTimersByTimeAsync(60_000)
    if (accepted) {
      expect(store.updateBatch()?.completed).toBe(0)
      expect(store.snapshot()[0]?.pending?.phase).toBe('running')
      committed = true
      active = []
      await publishQueue(active)
    }
    await running
    expect(store.updateBatch()).toMatchObject({ completed: 1, unconfirmed: !accepted })
    await store.updateAll()
    expect(startWorkbenchInstall).toHaveBeenCalledOnce()
    gate.resolve(undefined)
    await vi.advanceTimersByTimeAsync(0)
    expect(store.snapshot()[0]?.pending).toBeUndefined()
    expect(vi.getTimerCount()).toBe(0)
  } finally {
    gate.resolve(undefined)
    store.dispose()
    vi.useRealTimers()
    root()
    await ctx.fiber.dispose()
  }
})

it('rechecks a lost receipt by id without resubmitting or accepting its late reply', async () => {
  const gate = deferred<undefined>()
  const installed = deferred<Answer<WorkbenchInstallResult>>()
  const { ctx, store, root, startWorkbenchInstall, updateWorkbench, getWorkbenchInstallResult } = await mountProgress({
    ...licensed, bundles: async () => ({ ok: true, value: [updateBundle(progressEntry)] }),
  })
  updateWorkbench.mockImplementationOnce(() => installed.promise)
  getWorkbenchInstallResult.mockImplementationOnce(async () => {
    await gate.promise
    return { ok: true, value: { application: 'cancelled' } }
  }).mockRejectedValueOnce(new Error('disconnected'))
  vi.useFakeTimers()
  try {
    await store.load()
    const running = store.updateAll()
    await vi.advanceTimersByTimeAsync(0)
    expect(store.snapshot()[0]?.pending).toBeDefined()
    installed.resolve({ ok: true, value: { application: 'applied' } })
    await vi.advanceTimersByTimeAsync(0)
    expect(store.updateBatch()?.completed).toBe(0)
    await vi.advanceTimersByTimeAsync(15_000)
    await running
    gate.resolve(undefined)
    await vi.advanceTimersByTimeAsync(0)
    expect(startWorkbenchInstall).toHaveBeenCalledOnce()
    expect(getWorkbenchInstallResult).toHaveBeenCalledTimes(3)
    const requestId = startWorkbenchInstall.mock.calls[0]?.[3]
    expect(getWorkbenchInstallResult.mock.calls.every(([id]) => id === requestId)).toBe(true)
    expect(store.updateBatch()).toMatchObject({ completed: 1, cancelled: 0, failed: [] })
    expect(vi.getTimerCount()).toBe(0)
  } finally {
    gate.resolve(undefined)
    store.dispose()
    vi.useRealTimers()
    root()
    await ctx.fiber.dispose()
  }
})

it('finishes from the local receipt even when an older directory refresh is still blocked', async () => {
  let version = '0.9.0'
  let hold = false
  const directory = deferred<undefined>()
  const result = deferred<Answer<WorkbenchInstallResult>>()
  const { ctx, store, root, updateWorkbench } = await mountProgress({
    ...licensed,
    catalog: async () => {
      if (hold) await directory.promise
      return { ok: true, value: { entries: [progressEntry], stale: false } }
    },
    bundles: async () => ({ ok: true, value: [updateBundle(progressEntry, version)] }),
  })
  updateWorkbench.mockImplementationOnce(() => result.promise)
  try {
    await store.load()
    const running = store.updateAll()
    await vi.waitFor(() => { expect(updateWorkbench).toHaveBeenCalledOnce() })
    hold = true
    const stale = store.load(true)
    version = progressEntry.version
    result.resolve({ ok: true, value: { application: 'applied' } })
    await vi.waitFor(() => { expect(store.updateBatch()).toMatchObject({ completed: 1, failed: [] }) })
    expect(store.snapshot()[0]?.installedVersion).toBe(version)
    directory.resolve(undefined)
    await Promise.all([stale, running])
    expect(store.snapshot()[0]).toMatchObject({ installedVersion: version, updateAvailable: false })
  } finally {
    directory.resolve(undefined)
    store.dispose()
    root()
    await ctx.fiber.dispose()
  }
})

it('reads the restored version on cancellation after a transient inventory listed the target', async () => {
  let version = '0.9.0'
  const result = deferred<Answer<WorkbenchInstallResult>>()
  const { ctx, store, root, updateWorkbench } = await mountProgress({
    ...licensed, bundles: async () => ({ ok: true, value: [updateBundle(progressEntry, version)] }),
  })
  updateWorkbench.mockImplementationOnce(() => result.promise)
  try {
    await store.load()
    const running = store.updateAll()
    await vi.waitFor(() => { expect(updateWorkbench).toHaveBeenCalledOnce() })
    await store.cancel(progressEntry.packageName)
    version = progressEntry.version
    await store.load(true)
    expect(store.snapshot()[0]?.installedVersion).toBe('0.9.0')
    version = '0.9.0'
    result.resolve({ ok: true, value: { application: 'cancelled' } })
    await running
    expect(store.updateBatch()).toMatchObject({ completed: 1, cancelled: 1, failed: [] })
    expect(store.snapshot()[0]).toMatchObject({ installedVersion: version, updateAvailable: true })
    expect(store.availableUpdates()).toHaveLength(1)
  } finally { store.dispose(); root(); await ctx.fiber.dispose() }
})

it('admits a batch once, counts cancellations separately, reports restarts and retries only failures', async () => {
  const failed = updateEntry('failed')
  const cancelled = updateEntry('cancelled')
  const restart = updateEntry('restart')
  const entries = [failed, cancelled, restart]
  const { ctx, store, root, updateWorkbench, cancelWorkbenchInstall } = await mountProgress({
    ...licensed, catalog: async () => ({ ok: true, value: { entries, stale: false } }),
    bundles: async () => ({ ok: true, value: entries.map(entry => updateBundle(entry)) }),
  })
  const failure = deferred<Answer<WorkbenchInstallResult>>()
  const cancellation = deferred<Answer<WorkbenchInstallResult>>()
  const success = deferred<Answer<WorkbenchInstallResult>>()
  updateWorkbench.mockImplementationOnce(() => failure.promise).mockImplementationOnce(() => cancellation.promise)
    .mockImplementationOnce(() => success.promise)
  try {
    await store.load()
    const running = store.updateAll()
    await store.updateAll()
    await vi.waitFor(() => { expect(updateWorkbench).toHaveBeenCalledTimes(3) })
    await store.updateAll()
    store.dismissUpdateBatch()
    expect(store.updateBatch()?.completed).toBe(0)
    expect(store.availableUpdates()).toEqual([])
    await store.cancel(cancelled.packageName)
    expect(cancelWorkbenchInstall).toHaveBeenCalledWith(updateWorkbench.mock.calls[1]?.[2])
    cancellation.resolve({ ok: true, value: { application: 'cancelled' } })
    await vi.waitFor(() => { expect(store.updateBatch()).toMatchObject({ completed: 1, cancelled: 1, failed: [] }) })
    failure.resolve({ ok: true, value: { application: 'failed', diagnostic: 'download failed' } })
    success.resolve({ ok: true, value: { application: 'restart-required' } })
    await running
    expect(store.updateBatch()).toMatchObject({ completed: 3, failed: [{ id: failed.packageName }], cancelled: 1, restartRequired: true })
    expect(store.snapshot().find(item => item.id === restart.packageName)?.restartRequired).toBe(true)
    expect(updateWorkbench.mock.calls.map(([name]) => name)).toEqual(entries.map(entry => entry.packageName))
    await store.updateAll(store.updateBatch()?.failed)
    expect(updateWorkbench).toHaveBeenCalledTimes(4)
    expect(updateWorkbench).toHaveBeenLastCalledWith(failed.packageName, failed.version, expect.any(String))
    expect(store.updateBatch()).toMatchObject({
      completed: 1, failed: [], cancelled: 0, restartRequired: true, targets: [{ id: failed.packageName }],
    })
    store.dismissUpdateBatch()
    expect(store.updateBatch()).toBeUndefined()
  } finally { store.dispose(); root(); await ctx.fiber.dispose() }
})

it('keeps the running installation in the store across page switches and deduplicates clicks', async () => {
  const gate = deferred<Answer<WorkbenchInstallResult>>()
  const { ctx, store, root, installWorkbench, publishQueue, setInstalled } = await mountProgress()
  installWorkbench.mockImplementation(() => gate.promise)
  try {
    await store.load()
    const installing = store.install(progressEntry.packageName)
    await vi.waitFor(() => { expect(installWorkbench).toHaveBeenCalledTimes(1) })
    expect(store.snapshot()[0]?.pending).toMatchObject({ kind: 'install', phase: 'queued' })
    void store.install(progressEntry.packageName)
    await Promise.resolve()
    expect(installWorkbench).toHaveBeenCalledTimes(1)
    const requestId = installWorkbench.mock.calls[0]?.[2] ?? ''
    const record = { name: progressEntry.packageName, version: progressEntry.version, requestId, kind: 'install' as const }
    for (const phase of ['preparing', 'running', 'applying'] as const) {
      await publishQueue([{ ...record, phase }])
      await vi.waitFor(() => { expect(store.snapshot()[0]?.pending?.phase).toBe(phase) })
    }
    setInstalled(true)
    gate.resolve({ ok: true, value: { application: 'applied' } })
    await installing
    expect(store.snapshot()[0]?.pending).toBeUndefined()
    await vi.waitFor(() => { expect(store.snapshot()[0]?.installed).toBe(true) })
  } finally { store.dispose(); root(); await ctx.fiber.dispose() }
})

it('submits distinct clicks immediately while an earlier package runs, even during a slow page refresh', async () => {
  const other = { ...progressEntry, packageName: '@qinglion/dsh-other' }
  const catalog = { ok: true, value: { entries: [progressEntry, other], stale: false } }
  const slowRefresh = deferred<typeof catalog>()
  const readCatalog = vi.fn(async () => catalog)
  const first = deferred<Answer<WorkbenchInstallResult>>()
  const second = deferred<Answer<WorkbenchInstallResult>>()
  const { ctx, store, root, publishQueue, installWorkbench } = await mountProgress({ catalog: readCatalog })
  installWorkbench.mockImplementationOnce(() => first.promise).mockImplementationOnce(() => second.promise)
  try {
    await store.load()
    readCatalog.mockImplementationOnce(() => slowRefresh.promise)
    const refreshing = store.load(true)
    const one = store.install(progressEntry.packageName)
    const two = store.install(other.packageName)
    const repeated = store.install(other.packageName)
    expect(store.snapshot().map(item => item.pending?.phase)).toEqual(['queued', 'queued'])
    await Promise.resolve()
    expect(installWorkbench.mock.calls.map(([name]) => name)).toEqual([progressEntry.packageName, other.packageName])
    const [firstRecord, secondRecord] = installWorkbench.mock.calls.map(([name, version, requestId]) =>
      ({ name, version, requestId, kind: 'install' as const }))
    if (!firstRecord || !secondRecord) throw new Error('Expected both installations')
    await publishQueue([{ ...firstRecord, phase: 'running' }, { ...secondRecord, phase: 'queued' }])
    await vi.waitFor(() => { expect(store.snapshot().map(item => item.pending?.phase)).toEqual(['running', 'queued']) })
    const download = { receivedBytes: 4096, bytesPerSecond: 2048 }
    await publishQueue([{ ...firstRecord, phase: 'running', download }, { ...secondRecord, phase: 'queued' }])
    await vi.waitFor(() => { expect(store.snapshot()[0]?.pending?.download).toEqual(download) })
    await publishQueue([{ ...firstRecord, phase: 'running' }, { ...secondRecord, phase: 'queued' }])
    await vi.waitFor(() => { expect(store.snapshot()[0]?.pending?.download).toBeUndefined() })
    first.resolve({ ok: true, value: { application: 'failed', diagnostic: 'Failed to install first package' } })
    await expect(one).rejects.toThrow('Failed to install first package')
    expect(store.snapshot().map(item => item.pending?.phase)).toEqual([undefined, 'queued'])
    await publishQueue([{ ...secondRecord, phase: 'applying' }])
    await vi.waitFor(() => { expect(store.snapshot()[1]?.pending?.phase).toBe('applying') })
    slowRefresh.resolve(catalog)
    await refreshing
    second.resolve({ ok: true, value: { application: 'applied' } })
    await Promise.all([two, repeated])
    expect(store.snapshot().every(item => !item.pending)).toBe(true)
  } finally { slowRefresh.resolve(catalog); store.dispose(); root(); await ctx.fiber.dispose() }
})

it('keeps live queue progress when a delayed directory read returns an older stage', async () => {
  const baseline = deferred<undefined>()
  const record: ActiveInstallFixture = { name: progressEntry.packageName, version: '1.0.0', kind: 'install', requestId: 'a', phase: 'queued' }
  let active = true
  let requested = false
  const wait = deferred<unknown>()
  const { ctx, store, root, publishQueue } = await mountProgress({
    active: () => { requested = true; return active ? [record] : [] }, activeDelay: baseline.promise, wait: () => wait.promise,
  })
  try {
    await vi.waitFor(() => { expect(requested).toBe(true) })
    await publishQueue([{ ...record, phase: 'applying' }])
    await vi.waitFor(() => { expect(store.snapshot()[0]?.pending?.phase).toBe('applying') })
    baseline.resolve(undefined)
    await store.load()
    expect(store.snapshot()[0]?.pending?.phase).toBe('applying')
    active = false
    await store.load()
    wait.resolve({ application: 'applied' })
    await vi.waitFor(() => { expect(store.snapshot()[0]?.pending).toBeUndefined() })
  } finally { baseline.resolve(undefined); store.dispose(); root(); await ctx.fiber.dispose() }
})

it('serializes catalog and inventory refreshes queued during rapid panel switches', async () => {
  const initial = deferred<undefined>()
  const refresh = deferred<undefined>()
  const catalog = { ok: true, value: { entries: [progressEntry], stale: false } }
  const readCatalog = vi.fn(async () => catalog)
  readCatalog.mockImplementationOnce(async () => {
    await initial.promise
    return catalog
  }).mockImplementationOnce(async () => {
    await refresh.promise
    return catalog
  })
  const { ctx, store, root } = await mountProgress({ catalog: readCatalog })
  const reopening = [store.load(true), store.load(true)]
  try {
    initial.resolve(undefined)
    await vi.waitFor(() => { expect(readCatalog).toHaveBeenCalledTimes(2) })
    refresh.resolve(undefined)
    await Promise.all(reopening)
    expect(readCatalog).toHaveBeenCalledTimes(3)
  } finally {
    refresh.resolve(undefined)
    store.dispose()
    root()
    await ctx.fiber.dispose()
  }
})

it('adopts an installation the Host still runs and reads its receipt after it leaves the Host queue', async () => {
  const wait = deferred<unknown>()
  let active = true
  const { ctx, store, root, setInstalled } = await mountProgress({
    active: () => active ? [{ name: progressEntry.packageName, version: '1.0.0', kind: 'install', phase: 'queued', requestId: 'req-1' }] : [],
    wait: () => wait.promise,
  })
  try {
    await store.load()
    expect(store.snapshot()[0]?.pending).toMatchObject({ kind: 'install', phase: 'queued' })
    setInstalled(true)
    active = false
    await store.load()
    wait.resolve({ application: 'applied', changed: true, stage: 'install', target: progressEntry.packageName })
    await vi.waitFor(() => { expect(store.snapshot()[0]?.pending).toBeUndefined() })
    await vi.waitFor(() => { expect(store.snapshot()[0]?.installed).toBe(true) })
  } finally { store.dispose(); root(); await ctx.fiber.dispose() }
})

it('clears an adopted installation that failed or vanished without a second install', async () => {
  for (const outcome of [{ application: 'failed', error: { diagnostic: 'registry refused' } }, null]) {
    const wait = deferred<unknown>()
    let active = true
    const { ctx, store, root, installWorkbench } = await mountProgress({
      active: () => active ? [{ name: progressEntry.packageName, version: '1.0.0', kind: 'update', phase: 'preparing', requestId: 'req-2' }] : [],
      wait: () => wait.promise,
    })
    try {
      await store.load()
      expect(store.snapshot()[0]?.pending).toMatchObject({ kind: 'update' })
      active = false
      await store.load()
      wait.resolve(outcome)
      await vi.waitFor(() => { expect(store.snapshot()[0]?.pending).toBeUndefined() })
      expect(installWorkbench).not.toHaveBeenCalled()
    } finally { store.dispose(); root(); await ctx.fiber.dispose() }
  }
})

it('leaves the error with the caller when its click joined another window’s request', async () => {
  const failed = deferred<WorkbenchInstallResult>()
  const { ctx, store, root, publishQueue, installWorkbench } = await mountProgress({ wait: () => failed.promise })
  installWorkbench.mockImplementationOnce(async () => ({ ok: true, value: await failed.promise }))
  try {
    await store.load()
    const click = store.install(progressEntry.packageName)
    await publishQueue([{ name: progressEntry.packageName, version: progressEntry.version, kind: 'install', phase: 'running', requestId: 'other' }])
    await vi.waitFor(() => { expect(store.snapshot()[0]?.pending?.phase).toBe('running') })
    await publishQueue([])
    failed.resolve({ application: 'failed', diagnostic: 'archive unavailable' })
    await expect(click).rejects.toThrow('archive unavailable')
    await vi.waitFor(() => { expect(store.snapshot()[0]?.pending).toBeUndefined() })
    expect(store.notice()).toBeUndefined()
  } finally { store.dispose(); root(); await ctx.fiber.dispose() }
})

it('reports the failed plugin after a reload while another queued job continues', async () => {
  const other = { ...progressEntry, packageName: '@qinglion/dsh-other', title: 'Other' }
  const tasks = [progressEntry, other].map(entry => ({ name: entry.packageName, version: entry.version,
    kind: 'install' as const, phase: 'queued' as const, requestId: entry.packageName }))
  let active: readonly ActiveInstallFixture[] = tasks
  const one = deferred<WorkbenchInstallResult>()
  const two = deferred<WorkbenchInstallResult>()
  const { ctx, store, root, publishQueue, installWorkbench } = await mountProgress({
    catalog: async () => ({ ok: true, value: { entries: [progressEntry, other], stale: false } }),
    active: () => active, wait: id => id === progressEntry.packageName ? one.promise : two.promise,
  })
  try {
    await store.load()
    expect(store.snapshot().map(item => item.pending?.phase)).toEqual(['queued', 'queued'])
    active = tasks.slice(1).map(task => ({ ...task, phase: 'running' }))
    await publishQueue(active)
    const incompatible = { version: progressEntry.version, runtimeVersion: '0.2.3-alpha.4', requiredRange: '>=0.3.0', clientTooOld: true } as const
    one.resolve({ application: 'failed', incompatible })
    await vi.waitFor(() => { expect(store.notice()).toEqual({
      key: 'requiresClientUpdate', seq: 1, pluginName: progressEntry.title, versions: incompatible,
    }) })
    expect(store.snapshot().map(item => item.pending?.phase)).toEqual([undefined, 'running'])
    active = []
    await publishQueue([])
    two.resolve({ application: 'applied' })
    await vi.waitFor(() => { expect(store.snapshot()[1]?.pending).toBeUndefined() })
    store.dismissNotice()
    expect(store.notice()).toBeUndefined()
    expect(installWorkbench).not.toHaveBeenCalled()
  } finally { store.dispose(); root(); await ctx.fiber.dispose() }
})

it('keeps uninstall pending when the inventory removes the plugin before the Host replies', async () => {
  const gate = deferred<{ ok: true; value: { application: string } }>()
  const { ctx, store, root, removeBundle, setInstalled } = await mountProgress()
  try {
    setInstalled(true)
    await store.load()
    removeBundle.mockImplementation(() => gate.promise)
    const removing = store.uninstall(progressEntry.packageName)
    expect(store.snapshot()[0]?.pending?.kind).toBe('uninstall')
    await vi.waitFor(() => { expect(removeBundle).toHaveBeenCalledOnce() })
    setInstalled(false)
    await store.load()
    expect(store.snapshot()[0]).toMatchObject({ installed: false, marketManaged: false, pending: { kind: 'uninstall' } })
    gate.resolve({ ok: true, value: { application: 'applied' } })
    await removing
    expect(store.snapshot()[0]?.pending).toBeUndefined()
  } finally { store.dispose(); root(); await ctx.fiber.dispose() }
})

it.each([true, false])('keeps the requested toggle direction %s through an early inventory change', async (target) => {
  const gate = deferred<{ ok: true; value: { application: string } }>()
  let enabled = !target
  const { packageName, version, registry } = progressEntry
  const source = workbenchArchive(registry, packageName, version)
  const { ctx, store, root, setBundleEnabled } = await mountProgress({ bundles: async () => ({ ok: true,
    value: [{ name: packageName, version, enabled, installed: true, availability: 'profile', source }] }) })
  try {
    await store.load()
    setBundleEnabled.mockImplementation(() => gate.promise)
    const switching = store.setEnabled(packageName, target)
    const pending = { kind: 'toggle', phase: 'applying', targetEnabled: target }
    expect(store.snapshot()[0]).toMatchObject({ enabled: !target, pending })
    await vi.waitFor(() => { expect(setBundleEnabled).toHaveBeenCalledExactlyOnceWith(packageName, target, source) })
    enabled = target
    await store.load()
    expect(store.snapshot()[0]).toMatchObject({ enabled: target, pending })
    gate.resolve({ ok: true, value: { application: 'applied' } })
    await switching
    expect(store.snapshot()[0]?.pending).toBeUndefined()
  } finally { store.dispose(); root(); await ctx.fiber.dispose() }
})

it('refuses an update while the catalog is offline', async () => {
  let stale = false
  const { ctx, store, root, setInstalled } = await mountProgress({ stale: () => stale })
  try {
    setInstalled(true)
    await store.load(true)
    stale = true
    await store.load(true)
    await expect(store.update(progressEntry.packageName)).rejects.toThrow('请联网刷新工作台目录后更新')
  } finally { store.dispose(); root(); await ctx.fiber.dispose() }
})

it('surfaces catalog and inventory failures and ignores answers after dispose', async () => {
  for (const overrides of [{ catalog: async () => ({ ok: false, error: { message: 'catalog down' } }) },
    { bundles: async () => ({ ok: false, error: { message: 'inventory down' } }) }]) {
    const { ctx, store, root } = await mountProgress(overrides)
    try {
      await expect(store.load(true)).rejects.toThrow(overrides.catalog ? 'catalog down' : 'inventory down')
    } finally { store.dispose(); root(); await ctx.fiber.dispose() }
  }
  const gate = deferred<undefined>()
  let asked = false
  const { ctx, store, root } = await mountProgress({
    activeDelay: gate.promise,
    active: () => { asked = true; return [] },
  })
  try {
    const reading = store.load(true)
    await vi.waitFor(() => { expect(asked).toBe(true) })
    store.dispose()
    gate.resolve(undefined)
    await reading
    expect(await store.load(false)).toEqual([])
  } finally { root(); await ctx.fiber.dispose() }
  const bundlesGate = deferred<unknown>()
  const late = await mountProgress({ bundles: () => bundlesGate.promise })
  try {
    const early = late.store.load()
    late.store.dispose()
    bundlesGate.resolve({ ok: true, value: [] })
    expect(await early).toEqual([])
  } finally { late.root(); await late.ctx.fiber.dispose() }
})

it('reports restart-required installations on the row', async () => {
  const { ctx, store, root, installWorkbench, setInstalled } = await mountProgress()
  try {
    installWorkbench.mockImplementation(async () => {
      setInstalled(true)
      return { ok: true, value: { application: 'restart-required' } }
    })
    await store.install(progressEntry.packageName)
    expect(store.snapshot()[0]).toMatchObject({ installed: true, restartRequired: true })
  } finally { store.dispose(); root(); await ctx.fiber.dispose() }
})

it('adopts an active install discovered during the install refresh', async () => {
  const wait = deferred<unknown>()
  let active = true
  const { ctx, store, root, installWorkbench } = await mountProgress({
    active: () => active ? [{ name: progressEntry.packageName, version: '1.0.0', kind: 'install', phase: 'queued', requestId: 'req-3' }] : [],
    wait: () => wait.promise,
  })
  try {
    const installing = store.install(progressEntry.packageName)
    await vi.waitFor(() => { expect(store.snapshot()[0]?.pending).toMatchObject({ kind: 'install' }) })
    expect(installWorkbench).not.toHaveBeenCalled()
    active = false
    await store.load()
    wait.resolve({ application: 'applied', changed: true, stage: 'install', target: progressEntry.packageName })
    await installing
    expect(store.snapshot()[0]?.pending).toBeUndefined()
  } finally { store.dispose(); root(); await ctx.fiber.dispose() }
})

it('reuses a pending operation for install and update clicks', async () => {
  const wait = deferred<unknown>()
  let active = true
  const { ctx, store, root, installWorkbench, updateWorkbench } = await mountProgress({
    active: () => active ? [{ name: progressEntry.packageName, version: '1.0.0', kind: 'install', phase: 'queued', requestId: 'req-4' }] : [],
    wait: () => wait.promise,
  })
  try {
    await store.load()
    void store.install(progressEntry.packageName)
    void store.update(progressEntry.packageName)
    await Promise.resolve()
    expect(installWorkbench).not.toHaveBeenCalled()
    expect(updateWorkbench).not.toHaveBeenCalled()
    active = false
    await store.load()
    wait.resolve({ application: 'applied', changed: true, stage: 'install', target: progressEntry.packageName })
    await vi.waitFor(() => { expect(store.snapshot()[0]?.pending).toBeUndefined() })
  } finally { store.dispose(); root(); await ctx.fiber.dispose() }
})

it('uses the latest inventory when a workbench was removed before acquisition', async () => {
  const { ctx, store, root, updateWorkbench, setInstalled } = await mountProgress()
  try {
    setInstalled(true)
    await store.load(true)
    setInstalled(false)
    await store.load(true)
    await store.update(progressEntry.packageName)
    expect(updateWorkbench).not.toHaveBeenCalled()
  } finally { store.dispose(); root(); await ctx.fiber.dispose() }
})

it('deduplicates and reports uninstall and toggle failures', async () => {
  const { ctx, store, root, removeBundle, setBundleEnabled, setInstalled } = await mountProgress()
  try {
    setInstalled(true)
    await store.load(true)
    setBundleEnabled.mockResolvedValue({ ok: false, error: { code: 'x', message: 'toggle refused' } })
    await expect(store.setEnabled(progressEntry.packageName, true)).rejects.toThrow('toggle refused')
    expect(store.snapshot()[0]?.pending).toBeUndefined()
    setBundleEnabled.mockResolvedValue({ ok: true, value: { application: 'failed', error: { code: 'operation-error' } } })
    await expect(store.setEnabled(progressEntry.packageName, true)).rejects.toThrow('operation-error')
    setBundleEnabled.mockResolvedValue({ ok: true, value: { application: 'restart-required' } })
    await store.setEnabled(progressEntry.packageName, false)
    expect(store.snapshot()[0]?.restartRequired).toBe(true)
    removeBundle.mockResolvedValue({ ok: false, error: { code: 'x', message: 'remove refused' } })
    await expect(store.uninstall(progressEntry.packageName)).rejects.toThrow('remove refused')
    removeBundle.mockResolvedValue({ ok: true, value: { application: 'failed', error: { diagnostic: 'restore failed' } } })
    await expect(store.uninstall(progressEntry.packageName)).rejects.toThrow('restore failed')
    expect(store.snapshot()[0]?.pending).toBeUndefined()
    const gate = deferred<{ ok: true; value: { application: string } }>()
    removeBundle.mockImplementation(() => gate.promise)
    const first = store.uninstall(progressEntry.packageName)
    await vi.waitFor(() => { expect(removeBundle).toHaveBeenCalledTimes(3) })
    void store.uninstall(progressEntry.packageName)
    void store.setEnabled(progressEntry.packageName, true)
    await Promise.resolve()
    expect(removeBundle).toHaveBeenCalledTimes(3)
    gate.resolve({ ok: true, value: { application: 'applied' } })
    await first
    await store.setEnabled(progressEntry.packageName, true)
    expect(setBundleEnabled).toHaveBeenCalledTimes(3)
  } finally { store.dispose(); root(); await ctx.fiber.dispose() }
})

it('reads installed documents, resolves relative images, and restores favorites safely', async () => {
  const { ctx, store, root, readBundleDetail, getWorkbenchReadme, setInstalled, emit } = await mountProgress()
  try {
    window.localStorage.setItem('qingclaw.workbench.favorites.v1', '{invalid')
    setInstalled(true)
    const overlap = [store.load(), store.load(true)]
    await Promise.all(overlap)
    expect(store.snapshot()[0]?.favorite).toBe(false)
    readBundleDetail.mockResolvedValueOnce({ ok: false, error: { code: 'x', message: 'detail refused' } })
    await expect(store.readReadme(progressEntry.packageName, '1.0.0', 'zh')).rejects.toThrow('detail refused')
    readBundleDetail.mockResolvedValueOnce({ ok: true, value: { status: 'none' } })
    expect(await store.readReadme(progressEntry.packageName, '1.0.0', 'zh')).toBeNull()
    const doc = await store.readReadme(progressEntry.packageName, '1.0.0', 'zh')
    expect(doc?.resolveImage?.('https://example.com/a.png')).toBeUndefined()
    expect(doc?.resolveImage?.('img/a.png')).toContain('api/plugin-manager/detail-file')
    getWorkbenchReadme.mockResolvedValueOnce({ ok: true, value: null })
    setInstalled(false)
    await store.load(true)
    expect(await store.readReadme(progressEntry.packageName, '1.0.0', 'zh')).toBeNull()
    store.setFavorite(progressEntry.packageName, true)
    store.setFavorite(progressEntry.packageName, false)
    expect(store.snapshot()[0]?.favorite).toBe(false)
    let notified = 0
    const unsubscribe = store.subscribe(() => { notified += 1 })
    emit('plugin-manager/changed', { reason: 'install' })
    await vi.waitFor(() => { expect(notified).toBeGreaterThan(0) })
    window.dispatchEvent(new StorageEvent('storage', { key: 'qingclaw.workbench.favorites.v1' }))
    window.dispatchEvent(new StorageEvent('storage', { key: null }))
    window.dispatchEvent(new StorageEvent('storage', { key: 'other' }))
    expect(notified).toBe(3)
    unsubscribe()
    const panel = ctx.slots.register({ name: 'main', key: progressEntry.panelId } as never, () => null)
    setInstalled(true)
    await store.load(true)
    expect(ctx.slots.entriesOfSlot('sidebar.panellist')).toHaveLength(1)
    panel()
    await store.load(true)
    expect(ctx.slots.entriesOfSlot('sidebar.panellist')).toHaveLength(0)
  } finally { store.dispose(); root(); window.localStorage.clear(); await ctx.fiber.dispose() }
})

it('releases a disappeared install even while the terminal reply is delayed', async () => {
  const terminal = deferred<WorkbenchInstallResult>()
  const { ctx, store, root, publishQueue } = await mountProgress({ wait: () => terminal.promise })
  try {
    await store.load()
    await publishQueue([{ name: progressEntry.packageName, version: progressEntry.version,
      requestId: 'gone', kind: 'install', phase: 'running' }])
    await vi.waitFor(() => { expect(store.snapshot()[0]?.pending?.phase).toBe('running') })
    await publishQueue([])
    await vi.waitFor(() => { expect(store.snapshot()[0]?.pending).toBeUndefined() })
  } finally { terminal.resolve({ application: 'failed' }); store.dispose(); root(); await ctx.fiber.dispose() }
})

it('recovers eight active jobs without holding one result request per job and cancels the last by id', async () => {
  const entries = Array.from({ length: 8 }, (_, index) => ({ ...progressEntry, packageName: '@qinglion/dsh-test-' + String(index) }))
  const tasks: ActiveInstallFixture[] = entries.map(entry => ({ name: entry.packageName, version: entry.version,
    kind: 'install', phase: 'queued', requestId: entry.packageName }))
  const { ctx, root, store, publishQueue, getWorkbenchInstallResult, cancelWorkbenchInstall } = await mountProgress({
    catalog: async () => ({ ok: true, value: { entries, stale: false } }),
    active: () => tasks, wait: async () => ({ application: 'cancelled' }),
  })
  try {
    await store.load()
    expect(store.snapshot().filter(item => item.pending)).toHaveLength(8)
    expect(getWorkbenchInstallResult).not.toHaveBeenCalled()
    const last = tasks.at(-1)
    if (!last) throw new Error('Expected queued jobs')
    const completion = store.install(last.name)
    await store.cancel(last.name)
    expect(cancelWorkbenchInstall).toHaveBeenCalledExactlyOnceWith(last.requestId)
    await publishQueue(tasks.slice(0, -1))
    await completion
    expect(getWorkbenchInstallResult).toHaveBeenCalledExactlyOnceWith(last.requestId)
    expect(store.snapshot().filter(item => item.pending)).toHaveLength(7)
    expect(store.notice()).toBeUndefined()
  } finally { store.dispose(); root(); await ctx.fiber.dispose() }
})

it('ignores a late admission response after failure, including while a retry is already running', async () => {
  const admission = deferred<Answer<ActiveInstallFixture>>()
  const { ctx, root, store, publishQueue, startWorkbenchInstall } = await mountProgress({
    start: () => admission.promise,
    wait: async () => ({ application: 'failed', diagnostic: 'download refused' }),
  })
  try {
    await store.load()
    const first = store.install(progressEntry.packageName)
    const firstId = startWorkbenchInstall.mock.calls[0]?.[3]
    if (!firstId) throw new Error('Expected first submission')
    const old = { name: progressEntry.packageName, version: progressEntry.version,
      kind: 'install', phase: 'running', requestId: firstId } as const
    await publishQueue([old])
    await publishQueue([])
    await expect(first).rejects.toThrow('download refused')
    expect(store.snapshot()[0]?.pending).toBeUndefined()
    const retry = store.install(progressEntry.packageName)
    const nextId = startWorkbenchInstall.mock.calls[1]?.[3]
    if (!nextId) throw new Error('Expected retry submission')
    await publishQueue([{ ...old, requestId: nextId }])
    await vi.waitFor(() => { expect(store.snapshot()[0]?.pending?.phase).toBe('running') })
    admission.resolve({ ok: true, value: old })
    await publishQueue([old])
    expect(store.snapshot()[0]?.pending?.phase).toBe('running')
    await publishQueue([])
    await expect(retry).rejects.toThrow('download refused')
  } finally { store.dispose(); root(); await ctx.fiber.dispose() }
})

it('recovers an accepted submission after its HTTP acknowledgement disconnects and cancels without an install error', async () => {
  const active: ActiveInstallFixture[] = []
  const { ctx, root, store, publishQueue, cancelWorkbenchInstall } = await mountProgress({
    active: () => active, start: async (record) => {
      active.push({ ...record, phase: 'preparing' })
      return { ok: false, error: { code: 'gateway/internal', message: 'client api: startWorkbenchInstall failed: disconnected' } }
    }, wait: async () => ({ application: 'cancelled' }),
  })
  try {
    await store.load()
    const click = store.install(progressEntry.packageName)
    const cancel = store.cancel(progressEntry.packageName)
    await vi.waitFor(() => { expect(store.snapshot()[0]?.pending?.phase).toBe('preparing') })
    await cancel
    expect(cancelWorkbenchInstall).toHaveBeenCalledExactlyOnceWith(active[0]?.requestId)
    await publishQueue(active.map(record => ({ ...record, phase: 'cancelling' })))
    await store.cancel(progressEntry.packageName)
    expect(cancelWorkbenchInstall).toHaveBeenCalledTimes(1)
    await publishQueue([])
    await click
    expect(store.snapshot()[0]?.pending).toBeUndefined()
    expect(store.notice()).toBeUndefined()
  } finally { store.dispose(); root(); await ctx.fiber.dispose() }
})

it('adopts the original request after both admission and its reconciliation lose the connection', async () => {
  let online = true
  const { ctx, store, root, publishQueue, startWorkbenchInstall, cancelWorkbenchInstall } = await mountProgress({
    start: async () => {
      online = false
      return { ok: false, error: { code: 'gateway/internal', message: 'client api: disconnected' } }
    },
    active: () => { if (!online) throw new Error('offline'); return [] },
    wait: async () => ({ application: 'cancelled' }),
  })
  try {
    await store.load()
    await expect(store.install(progressEntry.packageName)).rejects.toMatchObject({ code: 'install-outcome-unknown' })
    const id = startWorkbenchInstall.mock.calls[0]?.[3]
    if (!id) throw new Error('Expected original request id')
    expect(store.snapshot()[0]?.pending).toBeUndefined()
    online = true
    await publishQueue([{ name: progressEntry.packageName, version: progressEntry.version,
      kind: 'install', requestId: id, phase: 'running' }])
    await vi.waitFor(() => { expect(store.snapshot()[0]?.pending?.phase).toBe('running') })
    await store.cancel(progressEntry.packageName)
    expect(cancelWorkbenchInstall).toHaveBeenCalledExactlyOnceWith(id)
    await publishQueue([])
    await vi.waitFor(() => { expect(store.snapshot()[0]?.pending).toBeUndefined() })
    expect(store.notice()).toBeUndefined()
  } finally { store.dispose(); root(); await ctx.fiber.dispose() }
})

it('settles a fast preflight failure before admission replies even when active frames were coalesced away', async () => {
  const ack = deferred<Answer<ActiveInstallFixture>>()
  const { ctx, root, store, publishQueue, startWorkbenchInstall } = await mountProgress({
    start: () => ack.promise, wait: async () => ({ application: 'failed', diagnostic: 'rejected in preflight' }),
  })
  try {
    await store.load()
    const click = store.install(progressEntry.packageName)
    const id = startWorkbenchInstall.mock.calls[0]?.[3]
    if (!id) throw new Error('Expected submission')
    const rejection = expect(click).rejects.toThrow('rejected in preflight')
    await publishQueue([])
    await rejection
    expect(store.snapshot()[0]?.pending).toBeUndefined()
    ack.resolve({ ok: true, value: { name: progressEntry.packageName, version: progressEntry.version,
      kind: 'install', phase: 'queued', requestId: id } })
    await Promise.resolve()
    expect(store.snapshot()[0]?.pending).toBeUndefined()
  } finally { store.dispose(); root(); await ctx.fiber.dispose() }
})

it('recovers a live job when an older empty stream frame arrives after the active snapshot read', async () => {
  const record = { name: progressEntry.packageName, version: progressEntry.version,
    kind: 'install', phase: 'running', requestId: 'live' } as const
  let active = true
  const { ctx, root, store, publishQueue, cancelWorkbenchInstall, getWorkbenchInstallResult } = await mountProgress({
    active: () => active ? [record] : [], wait: async () => active ? null : { application: 'cancelled' },
  })
  try {
    await store.load()
    await publishQueue([])
    await vi.waitFor(() => {
      expect(getWorkbenchInstallResult).toHaveBeenCalledWith(record.requestId)
      expect(store.snapshot()[0]?.pending?.phase).toBe('running')
    })
    await store.cancel(progressEntry.packageName)
    expect(cancelWorkbenchInstall).toHaveBeenCalledExactlyOnceWith(record.requestId)
    active = false
    await publishQueue([])
    await vi.waitFor(() => { expect(store.snapshot()[0]?.pending).toBeUndefined() })
    expect(store.notice()).toBeUndefined()
  } finally { store.dispose(); root(); await ctx.fiber.dispose() }
})

it('submits eight clicks as short admissions and can cancel while all eight are still pending', async () => {
  const entries = Array.from({ length: 8 }, (_, index) => ({ ...progressEntry, packageName: '@qinglion/dsh-test-' + String(index) }))
  const tasks: ActiveInstallFixture[] = []
  const { ctx, root, store, publishQueue, startWorkbenchInstall, cancelWorkbenchInstall, getWorkbenchInstallResult } = await mountProgress({
    catalog: async () => ({ ok: true, value: { entries, stale: false } }), active: () => tasks,
    start: async (record) => { tasks.push(record); return { ok: true, value: record } },
    wait: async () => ({ application: 'cancelled' }),
  })
  try {
    await store.load()
    const clicks = entries.map(entry => store.install(entry.packageName))
    await vi.waitFor(() => { expect(startWorkbenchInstall).toHaveBeenCalledTimes(8) })
    await publishQueue(tasks)
    expect(getWorkbenchInstallResult).not.toHaveBeenCalled()
    const last = tasks.at(-1)
    if (!last) throw new Error('Expected eight admissions')
    await store.cancel(last.name)
    expect(cancelWorkbenchInstall).toHaveBeenCalledExactlyOnceWith(last.requestId)
    await publishQueue([])
    await Promise.all(clicks)
    expect(store.snapshot().every(item => !item.pending)).toBe(true)
    expect(store.notice()).toBeUndefined()
  } finally { store.dispose(); root(); await ctx.fiber.dispose() }
})

it('keeps the activation visible when cancellation arrives too late', async () => {
  const record = { name: progressEntry.packageName, version: progressEntry.version,
    kind: 'install', phase: 'applying', requestId: 'late' } as const
  const { ctx, root, store, publishQueue, cancelWorkbenchInstall } = await mountProgress({
    active: () => [record], wait: async () => ({ application: 'applied' }),
  })
  cancelWorkbenchInstall.mockResolvedValue({ ok: true, value: { status: 'too-late' } })
  try {
    await store.load()
    await expect(store.cancel(record.name)).rejects.toMatchObject({ code: 'cancel-too-late' })
    expect(store.snapshot()[0]?.pending?.phase).toBe('applying')
    await publishQueue([])
    await vi.waitFor(() => { expect(store.snapshot()[0]?.pending).toBeUndefined() })
  } finally { store.dispose(); root(); await ctx.fiber.dispose() }
})

it.each(['late active snapshot', 'late null receipt', 'missing terminal frame'] as const)(
  'settles a one-plugin update batch without a manual refresh after a %s', async (scenario) => {
    let active: ActiveInstallFixture[] = []
    let receipt: WorkbenchInstallResult | null = null
    const blocked = deferred<undefined>()
    let delaySnapshot = false
    const readActive = vi.fn(() => active)
    const { ctx, root, store, publishQueue, startWorkbenchInstall, getWorkbenchInstallResult } = await mountProgress({
      ...licensed,
      bundles: async () => ({ ok: true, value: [updateBundle(progressEntry, receipt ? progressEntry.version : '0.9.0')] }),
      start: async (record) => {
        const running = { ...record, phase: 'running' as const }
        active = [running]
        return { ok: true, value: running }
      },
      active: readActive,
      get activeDelay() { return delaySnapshot ? blocked.promise : Promise.resolve() },
      wait: async () => {
        const value = receipt
        if (!value && scenario === 'late null receipt') await blocked.promise
        return value
      },
    })
    vi.useFakeTimers()
    try {
      await store.load()
      const updating = store.updateAll()
      await vi.advanceTimersByTimeAsync(0)
      expect(store.snapshot()[0]?.pending?.phase).toBe('running')
      readActive.mockClear()
      if (scenario !== 'missing terminal frame') {
        // A delayed empty frame predating admission starts a receipt check while the job still runs.
        delaySnapshot = scenario === 'late active snapshot'
        await publishQueue([])
        await vi.advanceTimersByTimeAsync(0)
        expect(getWorkbenchInstallResult).toHaveBeenCalled()
        if (delaySnapshot) expect(readActive).toHaveReturnedWith(active)
      }
      active = []
      receipt = { application: 'restart-required' }
      if (scenario === 'missing terminal frame') {
        await vi.advanceTimersByTimeAsync(10_000)
        expect(readActive).toHaveBeenCalled()
      } else {
        // Deliver the real completion before releasing the earlier RPC's now-stale response.
        await publishQueue([])
        await vi.advanceTimersByTimeAsync(0)
        blocked.resolve(undefined)
        await vi.advanceTimersByTimeAsync(0)
      }
      expect(store.snapshot()[0]?.pending).toBeUndefined()
      expect(store.updateBatch()).toMatchObject({ completed: 1, failed: [], cancelled: 0, restartRequired: true })
      expect(startWorkbenchInstall).toHaveBeenCalledTimes(1)
      await updating
      readActive.mockClear()
      await vi.advanceTimersByTimeAsync(15_000)
      expect(readActive).not.toHaveBeenCalled()
    } finally {
      blocked.resolve(undefined)
      store.dispose()
      vi.useRealTimers()
      root()
      await ctx.fiber.dispose()
    }
  },
)

it.each(['catalog', 'inventory', 'entitlement', 'queue'] as const)(
  'abandons a stalled %s preflight and submits only the retry, even if the original read returns later', async (stage) => {
    const blocked = deferred<undefined>()
    let stalled = false
    let version = '0.9.0'
    const delay = (read: typeof stage) => stalled && stage === read ? blocked.promise : Promise.resolve()
    const { ctx, root, store, setEntitlement, startWorkbenchInstall, updateWorkbench } = await mountProgress({
      ...licensed,
      catalog: async () => {
        await delay('catalog')
        return { ok: true, value: { entries: [progressEntry], stale: false } }
      },
      bundles: async () => {
        const saved = updateBundle(progressEntry, version)
        await delay('inventory')
        return { ok: true, value: [saved] }
      },
      get activeDelay() { return delay('queue') },
    })
    try {
      await store.load()
      vi.useFakeTimers()
      setEntitlement(async () => { await delay('entitlement'); return licensed.entitlement() })
      stalled = true
      const timeout = expect(store.updateAll()).rejects.toMatchObject({ code: 'install-outcome-unknown' })
      await vi.advanceTimersByTimeAsync(30_000)
      expect(store.updateBatch()).toBeUndefined()
      await timeout
      expect(startWorkbenchInstall).not.toHaveBeenCalled()

      stalled = false
      updateWorkbench.mockImplementationOnce(async () => {
        version = progressEntry.version
        return { ok: true, value: { application: 'applied' } }
      })
      await store.updateAll()
      blocked.resolve(undefined)
      await vi.advanceTimersByTimeAsync(0)
      expect(startWorkbenchInstall).toHaveBeenCalledOnce()
      expect(store.updateBatch()).toMatchObject({ completed: 1, failed: [] })
      expect(store.snapshot()[0]).toMatchObject({ installedVersion: progressEntry.version, updateAvailable: false })
    } finally {
      blocked.resolve(undefined)
      store.dispose()
      vi.useRealTimers()
      root()
      await ctx.fiber.dispose()
    }
  },
)

it.each(['admission', 'older empty frame'] as const)(
  'keeps an acknowledged update running through an eight-second queue delay after %s', async (stage) => {
    const blocked = deferred<undefined>()
    let stalled = false
    let active: ActiveInstallFixture[] = []
    let applied = false
    const { ctx, root, store, startWorkbenchInstall, publishQueue } = await mountProgress({
      ...licensed,
      bundles: async () => ({ ok: true, value: [updateBundle(progressEntry, applied ? progressEntry.version : '0.9.0')] }),
      start: async (record) => {
        stalled = stage === 'admission'
        const running = { ...record, phase: 'running' as const }
        active = [running]
        return { ok: true, value: running }
      },
      active: () => active,
      get activeDelay() { return stalled ? blocked.promise : Promise.resolve() },
      wait: async () => applied ? { application: 'applied' } : null,
    })
    try {
      await store.load()
      vi.useFakeTimers()
      const updating = store.updateAll()
      await vi.advanceTimersByTimeAsync(0)
      if (stage === 'older empty frame') {
        expect(store.snapshot()[0]?.pending?.phase).toBe('running')
        stalled = true
        await publishQueue([])
      }
      await vi.advanceTimersByTimeAsync(8000)
      expect(store.updateBatch()).toMatchObject({ completed: 0, failed: [] })
      expect(store.snapshot()[0]?.pending?.phase).toBe('running')
      expect(store.notice()).toBeUndefined()

      stalled = false
      blocked.resolve(undefined)
      await publishQueue(active)
      applied = true
      active = []
      await publishQueue(active)
      await updating
      expect(store.updateBatch()).toMatchObject({ completed: 1, failed: [] })
      expect(store.snapshot()[0]?.installedVersion).toBe(progressEntry.version)
      expect(startWorkbenchInstall).toHaveBeenCalledOnce()
    } finally {
      blocked.resolve(undefined)
      store.dispose()
      vi.useRealTimers()
      root()
      await ctx.fiber.dispose()
    }
  },
)

it('drops the previous account’s market cards immediately and ignores its slow refresh', async () => {
  const preview = updateEntry('preview')
  const old = { ok: true, value: { entries: [preview], stale: false } }
  const next = { ok: true, value: { entries: [progressEntry], stale: false } }
  const pending = Promise.withResolvers<typeof old>()
  const catalog = vi.fn().mockResolvedValueOnce(old).mockReturnValueOnce(pending.promise).mockResolvedValue(next)
  const { ctx, store, root } = await mountProgress({ catalog })
  try {
    expect((await store.load())[0]?.packageName).toBe(preview.packageName)
    const previous = store.load(true)
    ctx.emit('account-ui/change', { view: undefined, failed: false }, true)
    expect(store.snapshot()).toEqual([])
    expect((await store.load())[0]?.packageName).toBe(progressEntry.packageName)
    pending.resolve(old)
    expect((await previous)[0]?.packageName).toBe(progressEntry.packageName)
    await expect(store.install(preview.packageName)).rejects.toThrow('工作台目录中找不到')
  } finally { pending.resolve(old); store.dispose(); root(); await ctx.fiber.dispose() }
})

it('does not offer or start a downgrade after switching from a tester to a public account', async () => {
  const stable = updateEntry('desk')
  const latest = { ...stable, preview: true as const, version: '1.1.0' }
  let candidate: WorkbenchCatalogEntry = latest
  let installed = stable.version
  const { ctx, store, root, startWorkbenchInstall } = await mountProgress({
    ...licensed,
    catalog: async () => ({ ok: true, value: { entries: [candidate], stale: false } }),
    bundles: async () => ({ ok: true, value: [updateBundle(stable, installed)] }),
  })
  try {
    expect((await store.load())[0]).toMatchObject({ updateAvailable: true, preview: true, version: latest.version })
    candidate = stable
    installed = latest.version
    ctx.emit('account-ui/change', { view: undefined, failed: false }, true)
    expect(store.snapshot()).toEqual([])
    const [item] = await store.load()
    expect(item).toMatchObject({ version: stable.version, updateAvailable: false, installedVersion: latest.version })
    expect(item?.preview).toBeUndefined()
    expect(store.availableUpdates()).toEqual([])
    await store.update(stable.packageName)
    expect(startWorkbenchInstall).not.toHaveBeenCalled()
  } finally { store.dispose(); root(); await ctx.fiber.dispose() }
})
