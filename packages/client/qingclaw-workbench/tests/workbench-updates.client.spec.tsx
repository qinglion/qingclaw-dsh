// @vitest-environment jsdom
import { Context } from '@deepseek-ai/cordis'
import { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import { expect, it, vi } from 'vitest'
import { workbenchArchive } from '../src/market-source.ts'
import { compareVersions, createWorkbenchPluginStore } from '../src/client/workbench-plugin-store.ts'

const name = '@qinglion/dsh-desk'
const entry = { packageName: name, version: '2.0.0', panelId: 'desk', title: '工作台',
  description: '制作图文内容', author: '作者', category: '工具', registry: 'https://npm.qingclaw.com/' }
const reserved = { ...entry, packageName: '@qinglion/dsh-smart-review' }

async function mount(installedVersion: () => string | undefined, enabled = () => true,
  sourceOverride?: string | (() => string), catalog = entry) {
  const ctx = new Context()
  await ctx.plugin(SlotRegistry)
  const updateWorkbench = vi.fn(async (_name: string, _version: string, _id: string) => ({ ok: true, value: { application: 'applied' } }))
  const installWorkbench = vi.fn(async (_name: string, _version: string, _id: string) => ({ ok: true, value: { application: 'applied' } }))
  const removeBundle = vi.fn(async () => ({ ok: true, value: { application: 'applied' } }))
  const setBundleEnabled = vi.fn(async (_name: string, _enabled: boolean) => ({ ok: true, value: { application: 'applied' } }))
  ctx.provide('remote', {
    $on: () => () => {},
    $stream: () => Object.assign([], { dispose() {} }),
    qingclawWorkbench: {
      getWorkbenchCatalog: async () => ({ ok: true, value: { entries: [catalog], stale: false } }),
      getActiveInstalls: async () => ({ ok: true, value: [] }),
      startWorkbenchInstall: async (name: string, version: string, kind: 'install' | 'update', requestId: string) => {
        await (kind === 'install' ? installWorkbench : updateWorkbench)(name, version, requestId)
        return { ok: true, value: { name, version, kind, requestId, phase: 'queued' } }
      },
      getWorkbenchInstallResult: async () => ({ ok: true, value: { application: 'applied' } }),
    },
    pluginManager: {
      listBundles: async () => {
        const version = installedVersion()
        if (version === undefined) return { ok: true, value: [] }
        return { ok: true, value: [{ name: catalog.packageName, version, installed: true, enabled: enabled(), availability: 'profile',
          source: (typeof sourceOverride === 'function' ? sourceOverride() : sourceOverride)
            ?? workbenchArchive(catalog.registry, catalog.packageName, version) }] }
      },
      removeBundle,
      setBundleEnabled,
    },
  } as never)
  ctx.provide('accountUi', { getSnapshot: () => ({ view: undefined, failed: false }) } as never)
  const root = ctx.slots.register({ name: 'root', children: { main: { kind: 'keyed', scope: 'root' },
    'sidebar.panellist': { kind: 'list', scope: 'root' } } } as never, () => null)
  const store = createWorkbenchPluginStore(ctx)
  return { ctx, store, root, updateWorkbench, installWorkbench, removeBundle, setBundleEnabled }
}

it('offers an update when the catalog is newer and installs it through the Host', async () => {
  let installedVersion: string | undefined = '1.9.0'
  const { ctx, store, root, updateWorkbench } = await mount(() => installedVersion)
  try {
    expect((await store.load())[0]).toMatchObject({
      installed: true, installedVersion: '1.9.0', updateAvailable: true,
    })

    updateWorkbench.mockImplementation(async () => {
      installedVersion = '2.0.0'
      return { ok: true, value: { application: 'applied' } }
    })
    await store.update(name)

    expect(updateWorkbench).toHaveBeenCalledWith(name, '2.0.0', expect.any(String))
    expect((await store.load())[0]).toMatchObject({
      installed: true, installedVersion: '2.0.0', updateAvailable: false,
    })
  } finally { store.dispose(); root(); await ctx.fiber.dispose() }
})

it('keeps a removed workbench uninstalled while the inventory still lists it', async () => {
  const { ctx, store, root, removeBundle } = await mount(() => '2.0.0')
  try {
    await store.uninstall(name)

    expect(removeBundle).toHaveBeenCalledWith(name, workbenchArchive(entry.registry, name, '2.0.0'))
    expect((await store.load())[0]).toMatchObject({
      installed: false, installable: true, updateAvailable: false,
    })
  } finally { store.dispose(); root(); await ctx.fiber.dispose() }
})

it('does not offer a market update for a same-name local installation', async () => {
  const { ctx, store, root, removeBundle, setBundleEnabled } = await mount(() => '1.9.0', undefined, 'file:/projects/local-desk.tgz')
  try {
    expect((await store.load())[0]).toMatchObject({
      installed: true, installedVersion: '1.9.0', updateAvailable: false, installable: false, marketManaged: false,
    })
    await store.uninstall(name)
    await store.setEnabled(name, false)
    expect(removeBundle).not.toHaveBeenCalled()
    expect(setBundleEnabled).not.toHaveBeenCalled()
  } finally { store.dispose(); root(); await ctx.fiber.dispose() }
})

it('offers the official version and a guarded switch for a same-version reserved local installation', async () => {
  const source = 'link:/projects/review'
  const { ctx, store, root, installWorkbench, removeBundle, setBundleEnabled } = await mount(() => '2.0.0', undefined, source, reserved)
  try {
    expect((await store.load())[0]).toMatchObject({
      installed: true, updateAvailable: false, installable: true, marketManaged: false, toggleable: true,
    })
    await store.setEnabled(reserved.packageName, false)
    expect(setBundleEnabled).toHaveBeenCalledWith(reserved.packageName, false, source)
    await store.uninstall(reserved.packageName)
    expect(removeBundle).not.toHaveBeenCalled()
    await store.install(reserved.packageName)
    expect(installWorkbench).toHaveBeenCalledWith(reserved.packageName, '2.0.0', expect.any(String))
  } finally { store.dispose(); root(); await ctx.fiber.dispose() }
})

it('leaves an enable action alone when another installation took over the reserved name before the refresh', async () => {
  let source = 'link:/projects/review'
  const { ctx, store, root, setBundleEnabled } = await mount(() => '1.9.0', undefined, () => source, reserved)
  try {
    await store.load()
    source = 'link:/projects/different-review'
    await store.setEnabled(reserved.packageName, false)
    expect(setBundleEnabled).not.toHaveBeenCalled()
  } finally { store.dispose(); root(); await ctx.fiber.dispose() }
})

it('offers an official update for a historical reserved dependency recorded as a version range', async () => {
  const source = reserved.packageName + '@^1.9.0'
  const { ctx, store, root, updateWorkbench } = await mount(() => '1.9.0', undefined, source, reserved)
  try {
    expect((await store.load())[0]).toMatchObject({
      installed: true, updateAvailable: true, installable: false, marketManaged: true, toggleable: true,
    })
    await store.update(reserved.packageName)
    expect(updateWorkbench).toHaveBeenCalledWith(reserved.packageName, '2.0.0', expect.any(String))
  } finally { store.dispose(); root(); await ctx.fiber.dispose() }
})

it('shows a historical reserved registry dependency at the catalog version as installed', async () => {
  const source = reserved.packageName + '@2.0.0'
  const { ctx, store, root, setBundleEnabled } = await mount(() => '2.0.0', undefined, source, reserved)
  try {
    expect((await store.load())[0]).toMatchObject({
      installed: true, updateAvailable: false, installable: false, marketManaged: true, toggleable: true,
    })
    await store.setEnabled(reserved.packageName, false)
    expect(setBundleEnabled).toHaveBeenCalledWith(reserved.packageName, false, source)
  } finally { store.dispose(); root(); await ctx.fiber.dispose() }
})

it('reports a disabled workbench and toggles it through the plugin manager', async () => {
  let enabled = false
  const { ctx, store, root, setBundleEnabled } = await mount(() => '2.0.0', () => enabled)
  try {
    expect((await store.load())[0]).toMatchObject({ installed: true, enabled: false })

    setBundleEnabled.mockImplementation(async (_name: string, next: boolean) => {
      enabled = next
      return { ok: true, value: { application: 'applied' } }
    })
    await store.setEnabled(name, true)

    expect(setBundleEnabled).toHaveBeenCalledWith(name, true, workbenchArchive(entry.registry, name, '2.0.0'))
    expect((await store.load())[0]).toMatchObject({ installed: true, enabled: true })
  } finally { store.dispose(); root(); await ctx.fiber.dispose() }
})

it('falls back to installing when an update targets a workbench the profile no longer has', async () => {
  const { ctx, store, root, updateWorkbench, installWorkbench } = await mount(() => undefined)
  try {
    await store.update(name)
    expect(updateWorkbench).not.toHaveBeenCalled()
    expect(installWorkbench).toHaveBeenCalledWith(name, '2.0.0', expect.any(String))
  } finally { store.dispose(); root(); await ctx.fiber.dispose() }
})

it('orders releases and prereleases like SemVer', () => {
  expect(compareVersions('1.9.0', '2.0.0')).toBeLessThan(0)
  expect(compareVersions('2.0.0-rc.1', '2.0.0')).toBeLessThan(0)
  expect(compareVersions('2.0.0-rc.2', '2.0.0-rc.10')).toBeLessThan(0)
  expect(compareVersions('2.0.0+build.1', '2.0.0')).toBe(0)
  expect(compareVersions('2.0.0', '2.0.0')).toBe(0)
  expect(compareVersions('1.0.0-alpha', '1.0.0-alpha.1')).toBeLessThan(0)
  expect(compareVersions('1.0.0-alpha.1', '1.0.0-alpha')).toBeGreaterThan(0)
  expect(compareVersions('1.0.0-rc.1', '1.0.0-rc.1')).toBe(0)
  expect(compareVersions('1.0.0-1', '1.0.0-alpha')).toBeLessThan(0)
  expect(compareVersions('1.0.0-alpha', '1.0.0-1')).toBeGreaterThan(0)
  expect(compareVersions('1.0.0-alpha', '1.0.0-beta')).toBeLessThan(0)
})

it('keeps the previous pin eligible when a newer archive was unpacked but never committed', async () => {
  const previous = workbenchArchive(entry.registry, name, '1.9.0')
  let source = previous
  const { ctx, store, root } = await mount(() => '2.0.0', undefined, () => source)
  try {
    expect((await store.load())[0]).toMatchObject({ installedVersion: '1.9.0', updateAvailable: true })
    source = workbenchArchive(entry.registry, name, entry.version)
    expect((await store.load())[0]).toMatchObject({ installedVersion: '2.0.0', updateAvailable: false })
  } finally { store.dispose(); root(); await ctx.fiber.dispose() }
})

it('never offers a downgrade when the on-disk release is newer than the listing and pin', async () => {
  const { ctx, store, root } = await mount(() => '2.1.0', undefined, workbenchArchive(entry.registry, name, '1.9.0'))
  try {
    expect((await store.load())[0]).toMatchObject({ installedVersion: '2.1.0', updateAvailable: false })
  } finally { store.dispose(); root(); await ctx.fiber.dispose() }
})
