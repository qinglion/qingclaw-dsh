// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import { WorkbenchPage } from '../src/client/WorkbenchPage.tsx'
import type { WorkbenchPluginItem, WorkbenchPluginStore } from '../src/client/workbench-plugin-store.ts'
import { WorkbenchCompatibilityError } from '../src/client/workbench-plugin-store.ts'
import { NS, zh } from '../src/client/locales.ts'

afterEach(cleanup)

const t: TranslateNS<typeof NS> = (key, values) => {
  const message = (zh as Record<string, string>)[key] ?? key
  return message.replace(/\{(\w+)\}/g, (token, name: string) => values?.[name]?.toString() ?? token)
}
const media: WorkbenchPluginItem = {
  id: 'media', title: '自媒体工作台', description: '制作图文内容', author: '内容团队',
  category: '创作', version: '1.0.0', packageName: '@example/media',
  panelId: 'media', registry: 'https://npm.qingclaw.com/',
  installed: false, marketManaged: false, toggleable: false, installable: true, favorite: false, updateAvailable: false, enabled: true,
  upgradeRequired: false, previewUrl: 'https://example.com/media-preview.png',
}
const notes: WorkbenchPluginItem = {
  ...media, id: 'notes', panelId: 'notes', title: '研究笔记', category: '研究', author: '研究组', packageName: '@example/notes',
  installed: true, installable: false,
}

function setup(initial = [media, notes]) {
  let items = initial
  let notify: () => void = () => {}
  const publish = (next: WorkbenchPluginItem[]) => {
    items = next
    notify()
  }
  const update = (id: string, changes: Partial<WorkbenchPluginItem>) => {
    publish(items.map(item => item.id === id ? { ...item, ...changes } : item))
  }
  const store = {
    load: vi.fn(async (_refresh?: boolean) => items),
    snapshot: vi.fn(() => items),
    subscribe: vi.fn((listener: () => void) => { notify = listener; return () => { notify = () => {} } }),
    setFavorite: vi.fn((id: string, favorite: boolean) => { update(id, { favorite }) }),
    cancel: vi.fn(async (_id: string) => {}),
    install: vi.fn(async (id: string) => { update(id, { installed: true, installable: false }) }),
    update: vi.fn(async (id: string) => { update(id, { installedVersion: '1.0.0', updateAvailable: false }) }),
    availableUpdates: vi.fn<WorkbenchPluginStore['availableUpdates']>(() => items.filter(item =>
      item.updateAvailable && !item.candidateIncompatible && !item.pending && !item.upgradeRequired)),
    updateBatch: vi.fn<WorkbenchPluginStore['updateBatch']>(() => undefined),
    updateAll: vi.fn(async () => {}),
    dismissUpdateBatch: vi.fn(),
    uninstall: vi.fn(async (id: string) => { update(id, { installed: false }) }),
    setEnabled: vi.fn(async (id: string, enabled: boolean) => { update(id, { enabled }) }),
    notifyNotice: vi.fn((_key: Parameters<WorkbenchPluginStore['notifyNotice']>[0]) => {}),
    dismissNotice: vi.fn(),
    notice: vi.fn(() => undefined),
    // The licence lands on the account, so every listing drops the upgrade action at once.
    refreshEntitlement: vi.fn(async () => {
      items = items.map(item => item.upgradeRequired ? { ...item, upgradeRequired: false } : item)
      notify()
    }),
    readReadme: vi.fn(async (_id: string, _version: string, _language: string) => ({ markdown: '## 使用指南\n\n在灵感页新建素材。' })),
    dispose: vi.fn(),
  } satisfies WorkbenchPluginStore
  const openClientUpdate = vi.fn(async () => {})
  const openSubscriptionPage = vi.fn<(onReturned?: () => void) => void>()
  const page = () => render(<WorkbenchPage directory={{ list: async () => [], change: async () => 'done' }} t={t} pluginStore={store} openSubscriptionPage={openSubscriptionPage}
    openClientUpdate={openClientUpdate} renderSlot={() => null} />)
  return { store, page, update, publish, openSubscriptionPage, openClientUpdate }
}

it('keeps project creation out of the market', async () => {
  const { page } = setup([])
  page()
  await screen.findByText(zh.emptyMarket)
  expect(screen.queryByRole('button', { name: '制作工作台' })).toBeNull()
  expect(screen.queryByRole('button', { name: zh.updateAll })).toBeNull()
})

it('keeps elapsed time through clock changes and panel remounts without finishing the update', async () => {
  const target = { ...notes, marketManaged: true, installedVersion: '0.3.4', version: '0.3.13', updateAvailable: true }
  const { store, page, publish } = setup([target])
  vi.useFakeTimers({ toFake: ['performance', 'Date', 'setInterval', 'clearInterval'] })
  try {
    const batch = { targets: [target], startedAt: performance.now(), completed: 0, failed: [], restartRequired: false, cancelled: 0 }
    store.updateBatch.mockReturnValue(batch)
    const first = page()
    expect(screen.getByRole('timer').textContent).toBe('已用时 00:00')
    await act(async () => { await vi.advanceTimersByTimeAsync(59_000) })
    expect(screen.getByRole('timer').textContent).toBe('已用时 00:59')
    vi.setSystemTime(Date.now() + 3_600_000)
    await act(async () => { await vi.advanceTimersByTimeAsync(1000) })
    expect(screen.getByRole('timer').textContent).toBe('已用时 01:00')
    first.unmount()
    expect(vi.getTimerCount()).toBe(0)
    vi.setSystemTime(Date.now() - 7_200_000)
    await vi.advanceTimersByTimeAsync(3_540_000)
    page()
    expect(screen.getByRole('timer').textContent).toBe('已用时 01:00:00')
    expect(screen.queryByText('已升级 1 个插件')).toBeNull()
    store.updateBatch.mockReturnValue({ ...batch, completed: 1 })
    await act(async () => { publish([{ ...target, installedVersion: target.version, updateAvailable: false }]) })
    expect(screen.getByText('已升级 1 个插件')).toBeTruthy()
    expect(screen.queryByRole('timer')).toBeNull()
    expect(vi.getTimerCount()).toBe(0)
  } finally {
    cleanup()
    vi.useRealTimers()
  }
})

it('shows a single update by phase and elapsed time, then names the restored version after cancellation', async () => {
  const target = { ...notes, marketManaged: true, installedVersion: '0.3.4', version: '0.3.13', updateAvailable: true }
  const { store, page, publish } = setup([target])
  const batch = { targets: [target], startedAt: performance.now() - 65_000, completed: 0, failed: [], restartRequired: false, cancelled: 0 }
  store.updateBatch.mockReturnValue(batch)
  page()
  await screen.findByText(zh.checkingVersion)
  publish([{ ...target, pending: { kind: 'update', phase: 'running' } }])
  const meter = await screen.findByRole('progressbar', { name: zh.installingUpdate })
  expect(meter.hasAttribute('value')).toBe(false)
  expect(screen.getByRole('timer').textContent).toMatch(/^已用时 \d{2}:[0-5]\d$/)
  expect(screen.queryByText('0 / 1')).toBeNull()
  expect(screen.getByText('研究笔记 · 0.3.4 → 0.3.13')).toBeTruthy()
  expect(screen.getByText('0.3.4 → 0.3.13')).toBeTruthy()
  publish([{ ...target, pending: { kind: 'update', phase: 'cancelling' } }])
  await screen.findByRole('progressbar', { name: zh.cancelling })
  store.updateBatch.mockReturnValue({ ...batch, completed: 1, cancelled: 1 })
  publish([target])
  await screen.findByText(zh.updateStopped)
  expect(screen.getByText('研究笔记 · 已安装 0.3.4')).toBeTruthy()
  expect(screen.getByText('0.3.4')).toBeTruthy()
  expect(screen.queryByText('已升级 0 个插件')).toBeNull()
  expect(screen.queryByRole('timer')).toBeNull()
  expect(screen.queryByRole('progressbar')).toBeNull()
  expect(screen.getByRole<HTMLButtonElement>('button', { name: '更新到 0.3.13' }).disabled).toBe(false)
})

it('shows actual package bytes during a transfer and clears them before activation', async () => {
  const target = { ...notes, marketManaged: true, installedVersion: '0.3.4', updateAvailable: true }
  const { store, page, update } = setup([target])
  store.updateBatch.mockReturnValue({ targets: [target], startedAt: performance.now(), completed: 0, failed: [],
    restartRequired: false, cancelled: 0 })
  page()
  await screen.findByText(zh.checkingVersion)
  const running = { kind: 'update', phase: 'running' } as const
  const download = { receivedBytes: 655360, bytesPerSecond: 41984, totalBytes: 5242880 }
  update(target.id, { pending: { ...running, download } })
  const header = await screen.findByRole<HTMLProgressElement>('progressbar', { name: zh.downloading })
  const card = screen.getByRole<HTMLProgressElement>('progressbar', { name: '研究笔记的安装进度' })
  expect(header.value / header.max).toBe(0.125)
  expect(card.value / card.max).toBe(0.125)
  expect(screen.getAllByText('640 KiB / 5 MiB · 41 KiB/s')).toHaveLength(2)
  update(target.id, { pending: { ...running, download: { ...download, receivedBytes: download.totalBytes } } })
  await waitFor(() => { expect(header.value).toBe(header.max) })
  expect(screen.getByRole('timer').textContent).toContain('已用时')
  expect(screen.queryByText('已升级 1 个插件')).toBeNull()
  update(target.id, { pending: { ...running, download: { receivedBytes: 716800, bytesPerSecond: 0 } } })
  await waitFor(() => { expect(card.hasAttribute('value')).toBe(false) })
  expect(header.hasAttribute('value')).toBe(false)
  expect(screen.getAllByText('700 KiB')).toHaveLength(2)
  update(target.id, { pending: { kind: 'update', phase: 'applying' } })
  await screen.findByRole('progressbar', { name: zh.applying })
  expect(screen.queryByText('700 KiB')).toBeNull()
})

it('updates across filters, shows completed receipts and keeps individual cancellation available', async () => {
  const targets = [media, notes].map(item => ({ ...item, installed: true, marketManaged: true,
    installedVersion: '0.9.0', updateAvailable: true, installable: false }))
  const { store, page, publish } = setup(targets)
  const initial = { targets, startedAt: performance.now(), failed: [], restartRequired: false, cancelled: 0 }
  store.updateAll.mockImplementation(async () => {
    store.updateBatch.mockReturnValue({ ...initial, completed: 1 })
    publish([{ ...targets[0]!, updateAvailable: false }, { ...targets[1]!, pending: { kind: 'update', phase: 'running' } }])
  })
  page()
  const button = screen.getByRole<HTMLButtonElement>('button', { name: zh.updateAll })
  await waitFor(() => { expect(button.disabled).toBe(false) })
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: media.title } })
  expect(screen.queryByRole('article', { name: notes.title })).toBeNull()
  expect(screen.getByText('2 个插件可升级')).toBeTruthy()
  fireEvent.click(button)
  expect(store.updateAll).toHaveBeenCalledTimes(1)
  expect(store.update).not.toHaveBeenCalled()
  expect(screen.queryByRole('button', { name: zh.updateAll })).toBeNull()
  const meter = screen.getByRole<HTMLProgressElement>('progressbar', { name: zh.updateProgress })
  expect([meter.value, meter.max]).toEqual([1, 2])
  expect(screen.getByText(notes.title)).toBeTruthy()
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: '' } })
  fireEvent.click(screen.getByRole('button', { name: t('cancelOperation', { name: notes.title }) }))
  expect(store.cancel).toHaveBeenCalledWith(notes.id)
  store.updateBatch.mockReturnValue({ ...initial, completed: 2, cancelled: 1, restartRequired: true })
  publish([...targets])
  expect(await screen.findByText('已升级 1 个插件')).toBeTruthy()
  expect(screen.getByText(/已取消 1 个.*重启后生效/)).toBeTruthy()
  expect(screen.queryByRole('button', { name: zh.retryFailed })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: zh.close }))
  expect(store.dismissUpdateBatch).toHaveBeenCalledOnce()
})

it('offers another plugin discovered mid-update as soon as the running batch finishes', async () => {
  const target = { ...notes, marketManaged: true, installedVersion: '0.9.0', updateAvailable: true }
  const next = { ...target, id: media.id, title: media.title, packageName: media.packageName }
  const { store, page, publish } = setup([target, next])
  const batch = { targets: [target], startedAt: performance.now(), completed: 0, failed: [], cancelled: 0, restartRequired: false }
  store.updateBatch.mockReturnValue(batch)
  page()
  await screen.findByRole('progressbar', { name: zh.checkingVersion })
  expect(screen.queryByRole('button', { name: zh.updateAll })).toBeNull()
  store.updateBatch.mockReturnValue({ ...batch, completed: 1 })
  publish([{ ...target, installedVersion: target.version, updateAvailable: false }, next])
  const action = await screen.findByRole<HTMLButtonElement>('button', { name: zh.updateAll })
  expect(screen.getByText('自媒体工作台 · 0.9.0 → 1.0.0')).toBeTruthy()
  fireEvent.click(action)
  expect(store.updateAll).toHaveBeenCalledWith([next])
})

it('offers refresh instead of retry when no authoritative receipt arrived', async () => {
  const target = { ...notes, marketManaged: true, installedVersion: '0.8.0', updateAvailable: true }
  const { store, page } = setup([target, { ...target, id: media.id, title: media.title, version: '1.1.0' }])
  store.updateBatch.mockReturnValue({ targets: [target], startedAt: performance.now(), completed: 1,
    failed: [target], unconfirmed: true, cancelled: 0, restartRequired: false })
  page()
  expect(screen.getByText(zh.operationInterrupted)).toBeTruthy()
  expect(screen.queryByRole('button', { name: zh.updateAll })).toBeNull()
  expect(screen.queryByRole('timer')).toBeNull()
  expect(screen.queryByRole('button', { name: zh.retryFailed })).toBeNull()
  expect(screen.getByRole<HTMLButtonElement>('button', { name: '更新到 1.0.0' }).disabled).toBe(true)
  const refresh = screen.getByRole<HTMLButtonElement>('button', { name: zh.refresh })
  await waitFor(() => { expect(refresh.disabled).toBe(false) })
  fireEvent.click(refresh)
  await waitFor(() => { expect(store.dismissUpdateBatch).toHaveBeenCalledOnce() })
  expect(store.updateAll).not.toHaveBeenCalled()
})

it('shows a named failure and offers retry only for a still eligible release', async () => {
  const failed = { ...notes, marketManaged: true, updateAvailable: true, installedVersion: '0.8.0' }
  const { store, page, publish } = setup([failed])
  store.updateBatch.mockReturnValue({ targets: [media, failed], startedAt: performance.now(), completed: 2, failed: [failed],
    cancelled: 0, restartRequired: false })
  page()
  expect(screen.getByText('已升级 1 个插件')).toBeTruthy()
  expect(screen.getByText('研究笔记 升级失败')).toBeTruthy()
  const retry = screen.getByRole<HTMLButtonElement>('button', { name: zh.retryFailed })
  await waitFor(() => { expect(retry.disabled).toBe(false) })
  fireEvent.click(retry)
  expect(store.updateAll).toHaveBeenCalledWith([failed])
  expect(store.availableUpdates).toHaveBeenCalledWith([failed])
  publish([{ ...failed, updateAvailable: false }])
  await waitFor(() => { expect(screen.queryByRole('button', { name: zh.retryFailed })).toBeNull() })
})

it('does not submit a batch over an active single install or on a failed refresh', async () => {
  const { store, page } = setup([{ ...media, pending: { kind: 'install', phase: 'queued' } },
    { ...notes, updateAvailable: true, marketManaged: true }])
  page()
  const action = screen.getByRole<HTMLButtonElement>('button', { name: zh.updateAll })
  const refresh = screen.getByRole<HTMLButtonElement>('button', { name: zh.refresh })
  await waitFor(() => { expect(refresh.disabled).toBe(false) })
  expect(action.disabled).toBe(true)
  store.load.mockRejectedValueOnce(new Error('offline'))
  fireEvent.click(refresh)
  await screen.findByRole('alert')
  expect(action.disabled).toBe(true)
  expect(store.updateAll).not.toHaveBeenCalled()
})

it('filters by author and category, then clears unmatched searches', async () => {
  const { page } = setup()
  page()
  expect(await screen.findByRole('article', { name: media.title })).toBeTruthy()
  const search = screen.getByRole('searchbox', { name: zh.search })
  fireEvent.change(search, { target: { value: '内容团队' } })
  expect(screen.queryByRole('article', { name: notes.title })).toBeNull()
  fireEvent.change(search, { target: { value: '' } })
  fireEvent.change(screen.getByRole('combobox', { name: zh.category }), { target: { value: '研究' } })
  expect(screen.queryByRole('article', { name: media.title })).toBeNull()
  fireEvent.change(search, { target: { value: '无匹配项' } })
  expect(screen.getByText(zh.noMatches)).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: zh.resetFilters }))
  expect(screen.getAllByRole('article')).toHaveLength(2)
})

it('favorites a listing and replaces install with a status once the plugin is installed', async () => {
  const { store, page } = setup()
  page()
  let card = within(await screen.findByRole('article', { name: media.title }))
  fireEvent.click(card.getByRole('button', { name: zh.favorite }))
  await waitFor(() => { expect(card.getByRole('button', { name: zh.unfavorite })).toBeTruthy() })
  fireEvent.click(screen.getByRole('tab', { name: zh.favorites }))
  expect(screen.getAllByRole('article')).toHaveLength(1)
  fireEvent.click(card.getByRole('button', { name: zh.install }))
  expect(await card.findByText(zh.installed)).toBeTruthy()
  expect(card.queryByRole('button', { name: '打开' })).toBeNull()
  fireEvent.click(screen.getByRole('tab', { name: zh.installed }))
  card = within(screen.getByRole('article', { name: media.title }))
  expect(card.getByText(zh.installed)).toBeTruthy()
  expect(store.install).toHaveBeenCalledWith(media.id)
})

it('keeps existing cards on refresh failure and lets the user retry', async () => {
  const { store, page } = setup()
  page()
  await screen.findByRole('article', { name: media.title })
  store.load.mockRejectedValueOnce(new Error('offline'))
  fireEvent.click(screen.getByRole('button', { name: zh.refresh }))
  expect((await screen.findByRole('alert')).textContent).toBe(zh.loadError)
  expect(screen.getAllByRole('article')).toHaveLength(2)
  fireEvent.click(screen.getByRole('button', { name: zh.refresh }))
  await waitFor(() => { expect(screen.queryByRole('alert')).toBeNull() })
  expect(store.load).toHaveBeenLastCalledWith(true)
})

it('shows an incompatible installed version and reports which update the Host rejected', async () => {
  const runtimeVersion = '0.2.3-alpha.4'
  const installedVersion = { version: '0.2.13', runtimeVersion }
  const candidate = { version: '0.3.1', runtimeVersion }
  const { store, page } = setup([{ ...notes, version: candidate.version, updateAvailable: true, incompatible: installedVersion }])
  store.update.mockRejectedValueOnce(new WorkbenchCompatibilityError(candidate))
  page()
  const card = within(await screen.findByRole('article', { name: notes.title }))
  expect(card.getByText(zh.incompatible)).toBeTruthy()
  fireEvent.click(card.getByRole('button', { name: '更新到 0.3.1' }))
  await waitFor(() => { expect(store.notifyNotice).toHaveBeenCalledWith('incompatibleVersion', candidate, notes.title) })
})

it('keeps the working installation and opens the desktop updater before a release requiring a newer runtime', async () => {
  const candidateIncompatible = { version: '2.0.0', runtimeVersion: '0.2.3-alpha.2', requiredRange: '0.2.3-alpha.4', clientTooOld: true as const }
  const { store, page, openClientUpdate } = setup([{ ...notes, candidateIncompatible, installedVersion: '1.0.0',
    updateAvailable: true, version: '2.0.0', marketManaged: true, toggleable: true }])
  page()
  const card = within(await screen.findByRole('article', { name: notes.title }))
  expect(card.getByText('已安装 1.0.0')).toBeTruthy()
  expect(card.queryByText(/alpha\./)).toBeNull()
  expect(card.queryByRole('button', { name: '更新到 2.0.0' })).toBeNull()
  fireEvent.click(card.getByRole('button', { name: zh.clientUpdate }))
  expect(openClientUpdate).toHaveBeenCalledOnce()
  expect(store.update).not.toHaveBeenCalled()
  fireEvent.click(card.getByRole('button', { name: '查看研究笔记详情' }))
  const detail = within(await screen.findByRole('region', { name: notes.title }))
  expect(detail.getByText(t('requiresClientUpdate', candidateIncompatible))).toBeTruthy()
  expect(detail.getByRole('switch').getAttribute('aria-checked')).toBe('true')
  expect(detail.getByRole('button', { name: zh.clientUpdate })).toBeTruthy()
})

it('shows one waiting status on the card and explains both unsupported plugin versions in the details', async () => {
  const issue = { version: '0.3.1', runtimeVersion: '0.2.3-alpha.4', requiredRange: '0.2.3-alpha.2' }
  const { page } = setup([{ ...notes, version: '0.3.1', installedVersion: '0.2.13',
    incompatible: { ...issue, version: '0.2.13' }, candidateIncompatible: issue, updateAvailable: true }])
  page()
  const card = within(await screen.findByRole('article', { name: notes.title }))
  expect(card.getByText('等待插件适配')).toBeTruthy()
  expect(card.queryByText(zh.incompatible)).toBeNull()
  expect(card.queryByText(/alpha\./)).toBeNull()
  expect(card.queryByRole('button', { name: '更新到 0.3.1' })).toBeNull()
  expect(card.queryByRole('button', { name: zh.clientUpdate })).toBeNull()
  fireEvent.click(card.getByRole('button', { name: '查看研究笔记详情' }))
  const detail = within(await screen.findByRole('region', { name: notes.title }))
  expect(detail.getByText(t('installedIncompatible', { ...issue, version: '0.2.13' }))).toBeTruthy()
  expect(detail.getByText(t('unsupportedRange', issue))).toBeTruthy()
})

it('identifies a blocked newer release separately from a compatible installation', async () => {
  const candidateIncompatible = { version: '2.0.0', runtimeVersion: '0.2.3-alpha.6', requiredRange: '0.2.3-alpha.5' }
  const { page } = setup([{ ...notes, candidateIncompatible, installedVersion: '1.0.0',
    updateAvailable: true, version: '2.0.0', marketManaged: true }])
  page()
  const card = within(await screen.findByRole('article', { name: notes.title }))
  expect(card.getByText('新版暂不兼容')).toBeTruthy()
  expect(card.getByText('已安装 1.0.0')).toBeTruthy()
  expect(card.queryByRole('button', { name: '更新到 2.0.0' })).toBeNull()
  expect(card.queryByText(/alpha\./)).toBeNull()
})

it('shows the waiting status when the installed incompatible plugin is the latest release', async () => {
  const incompatible = { version: notes.version, runtimeVersion: '0.2.3-alpha.6', requiredRange: '0.2.3-alpha.5' }
  const { page } = setup([{ ...notes, incompatible, candidateIncompatible: incompatible, installedVersion: notes.version }])
  page()
  const card = within(await screen.findByRole('article', { name: notes.title }))
  expect(card.getByText('等待插件适配')).toBeTruthy()
  expect(card.queryByText(/alpha\./)).toBeNull()
})

it('guides a newer runtime to the compatible plugin update from the card and detail', async () => {
  const issue = { version: '1.0.0', runtimeVersion: '0.2.3-alpha.4' }
  const { store, page } = setup([{ ...notes, version: '2.0.0', updateAvailable: true,
    installedVersion: '1.0.0', engines: { dsh: '0.2.3-alpha.4' }, incompatible: issue }])
  page()
  const card = within(await screen.findByRole('article', { name: notes.title }))
  expect(card.getByRole('button', { name: '更新到 2.0.0' })).toBeTruthy()
  expect(card.queryByText(/alpha\./)).toBeNull()
  expect(card.queryByRole('button', { name: zh.clientUpdate })).toBeNull()
  fireEvent.click(card.getByRole('button', { name: '查看研究笔记详情' }))
  const detail = within(await screen.findByRole('region', { name: notes.title }))
  expect(detail.getByText(/请更新插件到 2.0.0/)).toBeTruthy()
  fireEvent.click(detail.getByRole('button', { name: '更新到 2.0.0' }))
  expect(store.update).toHaveBeenCalledWith(notes.id)
})

it('revalidates the catalog when returning to the panel and shows cached cards while it loads', async () => {
  const { store, page } = setup([media])
  const first = page()
  await waitFor(() => { expect(screen.getByRole('tabpanel', { name: zh.market }).getAttribute('aria-busy')).toBe('false') })
  first.unmount()

  let finish!: (items: WorkbenchPluginItem[]) => void
  const updated = new Promise<WorkbenchPluginItem[]>((resolve) => { finish = resolve })
  store.load.mockImplementationOnce(async refresh => refresh ? updated : [media])
  page()
  expect(screen.getByRole('article', { name: media.title })).toBeTruthy()
  expect(screen.getByRole('tabpanel', { name: zh.market }).getAttribute('aria-busy')).toBe('true')
  finish([notes])
  expect(await screen.findByRole('article', { name: notes.title })).toBeTruthy()
  expect(screen.queryByRole('article', { name: media.title })).toBeNull()
})

it('shows installed plugins offline and explains why new installs are disabled', async () => {
  const { store, page } = setup([{ ...media, installable: false }, notes])
  page()
  const unavailable = within(await screen.findByRole('article', { name: media.title }))
  const install = unavailable.getByRole<HTMLButtonElement>('button', { name: zh.offlineInstall })
  expect(install.disabled).toBe(true)
  fireEvent.click(install)
  expect(store.install).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('tab', { name: zh.installed }))
  const installed = within(screen.getByRole('article', { name: notes.title }))
  expect(installed.getByText(zh.installed)).toBeTruthy()
  expect(installed.queryByRole('button', { name: '打开' })).toBeNull()
})

it('reports a refused operation through the floating notice instead of a banner in the grid', async () => {
  const { store, page } = setup()
  store.install.mockRejectedValueOnce(Object.assign(new Error('Sign in'), { code: 'qingclaw-workbench/sign-in-required' }))
  page()
  const card = within(await screen.findByRole('article', { name: media.title }))
  fireEvent.click(card.getByRole('button', { name: zh.install }))
  await waitFor(() => { expect(store.notifyNotice).toHaveBeenCalledWith('signInRequired', undefined, media.title) })
  // The market keeps its cards and spacing; nothing is pushed into the grid.
  expect(screen.queryByRole('alert')).toBeNull()
  expect(screen.getByRole('article', { name: media.title })).toBeTruthy()
  store.install.mockRejectedValueOnce(Object.assign(new Error('Pro'), { code: 'qingclaw-workbench/pro-required' }))
  fireEvent.click(card.getByRole('button', { name: zh.install }))
  await waitFor(() => { expect(store.notifyNotice).toHaveBeenLastCalledWith('proRequired', undefined, media.title) })
  // A failure the registry did not classify keeps the operation's own message.
  store.install.mockRejectedValueOnce(new Error('disk full'))
  fireEvent.click(card.getByRole('button', { name: zh.install }))
  await waitFor(() => { expect(store.notifyNotice).toHaveBeenLastCalledWith('installError', undefined, media.title) })
})

it('offers the professional upgrade instead of an installation the registry would refuse', async () => {
  const { page, store, openSubscriptionPage } = setup([{ ...media, upgradeRequired: true }, notes])
  page()
  const card = within(await screen.findByRole('article', { name: media.title }))
  expect(card.queryByRole('button', { name: zh.install })).toBeNull()
  fireEvent.click(card.getByRole('button', { name: zh.upgrade }))
  expect(store.install).not.toHaveBeenCalled()
  expect(openSubscriptionPage).toHaveBeenCalledOnce()
  // Coming back from the page re-reads the licence, and the card offers the installation again.
  openSubscriptionPage.mock.calls[0]?.[0]?.()
  await waitFor(() => { expect(store.refreshEntitlement).toHaveBeenCalledOnce() })
  await waitFor(() => { expect(card.getByRole('button', { name: zh.install })).toBeTruthy() })
  // An installed workbench never offers an upgrade, whatever the account holds.
  fireEvent.click(screen.getByRole('tab', { name: zh.installed }))
  expect(within(screen.getByRole('article', { name: notes.title })).queryByRole('button', { name: zh.upgrade })).toBeNull()
})

it('offers the upgrade instead of an update the registry would refuse', async () => {
  const { page, store, openSubscriptionPage, update } = setup([{ ...media, installed: true, installable: false,
    installedVersion: '0.9.0', updateAvailable: true, upgradeRequired: true }])
  page()
  const card = within(await screen.findByRole('article', { name: media.title }))
  expect(card.queryByRole('button', { name: '更新到 1.0.0' })).toBeNull()
  fireEvent.click(card.getByRole('button', { name: zh.upgrade }))
  expect(store.update).not.toHaveBeenCalled()
  expect(openSubscriptionPage).toHaveBeenCalledOnce()
  // An update already running keeps reporting its progress instead of swapping the action.
  update(media.id, { pending: { kind: 'update', phase: 'running' } })
  await waitFor(() => { expect(card.getByRole('progressbar').getAttribute('aria-valuetext')).toBe(zh.updating) })
})

it('shows the workbench details and installs the exact selection from that page', async () => {
  const { page, store } = setup()
  page()
  const card = within(await screen.findByRole('article', { name: media.title }))
  fireEvent.click(card.getByRole('button', { name: '查看自媒体工作台详情' }))

  expect(await screen.findByRole('heading', { name: media.title, level: 1 })).toBeTruthy()
  const detail = within(screen.getByRole('region', { name: media.title }))
  expect(detail.getByText(media.description)).toBeTruthy()
  // The detail page is the description plus screenshots; documentation and source facts are gone.
  expect(detail.queryAllByRole('heading', { level: 2 })).toHaveLength(0)
  expect(detail.queryByText(media.registry)).toBeNull()
  expect(store.install).not.toHaveBeenCalled()

  fireEvent.click(detail.getByRole('button', { name: zh.install }))
  expect(await detail.findByText(zh.installed)).toBeTruthy()
  expect(detail.queryByRole('button', { name: '打开' })).toBeNull()
  expect(store.install).toHaveBeenCalledWith(media.id)
})

it('shows the manifest logo and every preview image the catalog declares', async () => {
  const logo = 'https://beta.qingclaw.com/workbenches/desk-logo.webp'
  const previews = ['https://beta.qingclaw.com/workbenches/one.webp', 'https://beta.qingclaw.com/workbenches/two.webp']
  const { page } = setup([{ ...media, iconUrl: logo, previews }])
  const { container } = page()
  fireEvent.click(within(await screen.findByRole('article', { name: media.title }))
    .getByRole('button', { name: '查看自媒体工作台详情' }))
  const detail = within(await screen.findByRole('region', { name: media.title }))
  expect(container.querySelector(`img[src="${logo}"]`)).toBeTruthy()
  expect(detail.getAllByAltText('自媒体工作台的界面预览').map(image => image.getAttribute('src'))).toEqual(previews)
})

it('pages through the declared screenshots and opens one full size', async () => {
  const previews = ['https://example.com/one.webp', 'https://example.com/two.webp']
  const { page } = setup([{ ...media, previews }])
  page()
  fireEvent.click(within(await screen.findByRole('article', { name: media.title }))
    .getByRole('button', { name: '查看自媒体工作台详情' }))
  const detail = within(await screen.findByRole('region', { name: media.title }))
  const slides = detail.getAllByRole('button', { name: '放大查看自媒体工作台的截图' })
  expect(slides).toHaveLength(2)

  fireEvent.click(slides[1] as HTMLElement)

  const lightbox = await screen.findByRole('dialog')
  expect(lightbox.querySelector('img')?.getAttribute('src')).toBe(previews[1])
  fireEvent.keyDown(window, { key: 'Escape' })
  expect(screen.queryByRole('dialog')).toBeNull()
})

it('keeps the single preview and default artwork for catalogs that declare only a cover', async () => {
  const { page } = setup([media])
  const { container } = page()
  fireEvent.click(within(await screen.findByRole('article', { name: media.title }))
    .getByRole('button', { name: '查看自媒体工作台详情' }))
  const detail = within(await screen.findByRole('region', { name: media.title }))
  expect(detail.getAllByAltText('自媒体工作台的界面预览').map(image => image.getAttribute('src')))
    .toEqual([media.previewUrl])
  expect(container.querySelector('header img')).toBeNull()
})

it('shows related-resource cards that open the declared links', async () => {
  const link = { url: 'https://weixin.qq.com/sph/AHfxwU7MP7', title: '视频号', image: 'https://cdn.example.com/cover.webp' }
  const { page } = setup([{ ...media, links: [link] }])
  page()
  fireEvent.click(within(await screen.findByRole('article', { name: media.title }))
    .getByRole('button', { name: '查看自媒体工作台详情' }))
  const detail = within(await screen.findByRole('region', { name: media.title }))
  expect(detail.getByRole('heading', { name: zh.relatedLinks })).toBeTruthy()
  const card = detail.getByRole('link', { name: '视频号' })
  expect(card.getAttribute('href')).toBe(link.url)
  expect(card.getAttribute('target')).toBe('_blank')
})

it('offers an update when the catalog version is newer than the installed one', async () => {
  const { store, page } = setup([{ ...media, installed: true, installable: false,
    installedVersion: '0.9.0', updateAvailable: true }])
  page()
  const card = within(await screen.findByRole('article', { name: media.title }))
  fireEvent.click(card.getByRole('button', { name: '更新到 1.0.0' }))
  await waitFor(() => { expect(store.update).toHaveBeenCalledWith(media.id) })
})

it('uninstalls an installed workbench from its detail page after a confirmation', async () => {
  const { store, page } = setup([{ ...media, installed: true, marketManaged: true, installable: false }])
  page()
  fireEvent.click(within(await screen.findByRole('article', { name: media.title }))
    .getByRole('button', { name: '查看自媒体工作台详情' }))
  const detail = within(await screen.findByRole('region', { name: media.title }))
  fireEvent.click(detail.getByRole('button', { name: '卸载自媒体工作台' }))
  expect(store.uninstall).not.toHaveBeenCalled()

  const dialog = within(await screen.findByRole('dialog'))
  expect(dialog.getByText('卸载后它提供的功能会消失。')).toBeTruthy()
  fireEvent.click(dialog.getByRole('button', { name: zh.uninstall }))
  await waitFor(() => { expect(store.uninstall).toHaveBeenCalledWith(media.id) })
})

it('marks a disabled workbench and toggles it from its page', async () => {
  const { store, page } = setup([{ ...media, installed: true, marketManaged: true, toggleable: true, installable: false, enabled: false }])
  page()
  const card = within(await screen.findByRole('article', { name: media.title }))
  expect(card.getByText(zh.disabled)).toBeTruthy()
  expect(card.queryByRole('button', { name: '打开' })).toBeNull()

  fireEvent.click(card.getByRole('button', { name: '查看自媒体工作台详情' }))
  const detail = within(await screen.findByRole('region', { name: media.title }))
  const toggle = detail.getByRole('switch', { name: '启用自媒体工作台' })
  expect(toggle.getAttribute('aria-checked')).toBe('false')
  fireEvent.click(toggle)
  await waitFor(() => { expect(store.setEnabled).toHaveBeenCalledWith(media.id, true) })
})

it('replaces the installed label with the update action', async () => {
  const { page } = setup([{ ...media, installed: true, installable: false,
    installedVersion: '0.9.0', updateAvailable: true }])
  page()
  const card = within(await screen.findByRole('article', { name: media.title }))
  expect(card.getByRole('button', { name: '更新到 1.0.0' })).toBeTruthy()
  expect(card.queryByText(zh.installed)).toBeNull()
})

it('keeps the installed label when the plugin takes effect after restart', async () => {
  const clip: WorkbenchPluginItem = {
    id: 'clip', title: '底栏工具', description: '只在底栏出现', author: '青狮', category: '工具',
    version: '1.0.0', packageName: '@example/clip', registry: 'https://npm.qingclaw.com/',
    installed: true, marketManaged: true, toggleable: true, installable: false, favorite: false, updateAvailable: false,
    enabled: true, upgradeRequired: false, restartRequired: true,
  }
  const { page } = setup([clip])
  page()
  const card = within(await screen.findByRole('article', { name: clip.title }))
  expect(card.getByText(zh.installed).getAttribute('title')).toBe(zh.restartApplies)
  expect(card.queryByRole('button', { name: '打开' })).toBeNull()
})

it('shows installed status and uninstall on the product page', async () => {
  const { page } = setup([{ ...media, installed: true, marketManaged: true, installable: false }])
  page()
  fireEvent.click(within(await screen.findByRole('article', { name: media.title }))
    .getByRole('button', { name: '查看自媒体工作台详情' }))
  const detail = within(await screen.findByRole('region', { name: media.title }))
  expect(detail.getByText(zh.installed)).toBeTruthy()
  expect(detail.getByRole('button', { name: '卸载自媒体工作台' })).toBeTruthy()
})

it('shows installed status without market management controls for a same-name local copy', async () => {
  const { page } = setup([{ ...media, installed: true, installable: false }])
  page()
  fireEvent.click(within(await screen.findByRole('article', { name: media.title }))
    .getByRole('button', { name: '查看自媒体工作台详情' }))
  const detail = within(await screen.findByRole('region', { name: media.title }))
  expect(detail.getByText(zh.installed)).toBeTruthy()
  expect(detail.queryByRole('button', { name: '卸载自媒体工作台' })).toBeNull()
  expect(detail.queryByRole('switch', { name: '启用自媒体工作台' })).toBeNull()
})

it('offers the official version and a switch for an identified reserved local copy', async () => {
  const { store, page } = setup([{ ...media, installed: true, installable: true, toggleable: true }])
  page()
  const card = within(await screen.findByRole('article', { name: media.title }))
  expect(card.getByRole('button', { name: zh.installOfficial })).toBeTruthy()
  fireEvent.click(card.getByRole('button', { name: '查看自媒体工作台详情' }))
  const detail = within(await screen.findByRole('region', { name: media.title }))
  expect(detail.getByRole('switch', { name: '启用自媒体工作台' })).toBeTruthy()
  expect(detail.queryByRole('button', { name: '卸载自媒体工作台' })).toBeNull()
  fireEvent.click(detail.getByRole('button', { name: zh.installOfficial }))
  await waitFor(() => { expect(store.install).toHaveBeenCalledWith(media.id) })
})

it('preserves the tab, search, and category when returning from a workbench detail', async () => {
  const { page } = setup([{ ...media, favorite: true }, { ...notes, favorite: true }])
  page()
  await screen.findByRole('article', { name: media.title })
  fireEvent.click(screen.getByRole('tab', { name: zh.favorites }))
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: media.author } })
  fireEvent.change(screen.getByRole('combobox'), { target: { value: media.category } })

  const card = within(screen.getByRole('article', { name: media.title }))
  fireEvent.click(card.getByRole('button', { name: '查看自媒体工作台详情' }))
  fireEvent.click(await screen.findByRole('button', { name: zh.backToWorkbench }))

  expect(screen.getByRole('tab', { name: zh.favorites, selected: true })).toBeTruthy()
  expect(screen.getByRole<HTMLInputElement>('searchbox').value).toBe(media.author)
  expect(screen.getByRole<HTMLSelectElement>('combobox').value).toBe(media.category)
  expect(screen.getAllByRole('article')).toHaveLength(1)
  expect(screen.getByRole('article', { name: media.title })).toBeTruthy()
})

it('keeps other installations and updates available while the active plugin reports progress', async () => {
  const other = { ...media, id: 'other', packageName: '@example/other', title: '其他工作台' }
  const { page, update, store } = setup([{ ...media, pending: { kind: 'install', phase: 'preparing' } },
    other, { ...notes, updateAvailable: true }])
  const view = page()
  const card = within(await screen.findByRole('article', { name: media.title }))
  expect(card.getByRole('progressbar', { name: '自媒体工作台的安装进度' }).getAttribute('aria-valuetext')).toBe(zh.preparing)
  expect(card.getAllByText(zh.preparing)).toHaveLength(1)
  expect(card.queryByRole('button', { name: zh.install })).toBeNull()

  const next = within(screen.getByRole('article', { name: other.title }))
  const install = next.getByRole<HTMLButtonElement>('button', { name: zh.install })
  expect(install.disabled).toBe(false)
  fireEvent.click(install)
  expect(store.install).toHaveBeenCalledWith(other.id)
  const installed = within(screen.getByRole('article', { name: notes.title }))
  fireEvent.click(installed.getByRole('button', { name: '更新到 1.0.0' }))
  expect(store.update).toHaveBeenCalledWith(notes.id)

  update(other.id, { pending: { kind: 'install', phase: 'queued' } })
  update(media.id, { pending: { kind: 'install', phase: 'running' } })
  expect(await next.findByText(zh.queued)).toBeTruthy()
  expect(next.queryByRole('progressbar')).toBeNull()
  expect(next.queryByRole('button', { name: zh.install })).toBeNull()
  view.unmount()
  page()
  const returned = within(await screen.findByRole('article', { name: media.title }))
  const bar = returned.getByRole('progressbar')
  expect(bar.getAttribute('aria-valuetext')).toBe(zh.installing)
  expect(bar.hasAttribute('aria-valuenow')).toBe(false)
  expect(bar.querySelectorAll('[data-complete]')).toHaveLength(1)
  expect(returned.queryByText(/\d+%/u)).toBeNull()
  update(media.id, { pending: { kind: 'install', phase: 'applying' } })
  await waitFor(() => { expect(bar.getAttribute('aria-valuetext')).toBe(zh.applying) })
  expect(bar.querySelectorAll('[data-complete]')).toHaveLength(2)
  expect(bar.querySelectorAll('[data-current]')).toHaveLength(1)
})

it('shows one stage on the product page and protects other profile changes until the queue finishes', async () => {
  const { page, update } = setup([{ ...media, pending: { kind: 'install', phase: 'running' } },
    { ...notes, marketManaged: true, toggleable: true, updateAvailable: true, version: '2.0.0' }])
  page()
  fireEvent.click(within(await screen.findByRole('article', { name: notes.title }))
    .getByRole('button', { name: '查看研究笔记详情' }))
  const detail = within(await screen.findByRole('region', { name: notes.title }))
  expect(detail.getByRole<HTMLButtonElement>('button', { name: '更新到 2.0.0' }).disabled).toBe(false)
  expect(detail.getByRole<HTMLButtonElement>('button', { name: '卸载研究笔记' }).disabled).toBe(true)
  expect(detail.getByRole<HTMLButtonElement>('switch').disabled).toBe(true)
  expect(detail.getByRole('status').textContent).toBe('')
  expect(detail.getByRole('switch').parentElement?.querySelector('[data-state="ongoing"]')).toBeNull()
  update(notes.id, { pending: { kind: 'update', phase: 'queued' } })
  expect(await detail.findByText(zh.queued)).toBeTruthy()
  expect(detail.queryByRole('button', { name: '更新到 2.0.0' })).toBeNull()
  update(notes.id, { pending: { kind: 'update', phase: 'running' } })
  const bar = await detail.findByRole('progressbar', { name: '研究笔记的安装进度' })
  expect(bar.getAttribute('aria-valuetext')).toBe(zh.updating)
  expect(detail.getAllByText(zh.updating)).toHaveLength(1)
})

it('holds new installations while a removal changes the profile', async () => {
  const { page } = setup([media, { ...notes, pending: { kind: 'uninstall', phase: 'applying' } }])
  page()
  const card = within(await screen.findByRole('article', { name: media.title }))
  expect(card.getByRole<HTMLButtonElement>('button', { name: zh.install }).disabled).toBe(true)
})

it('cancels a queued installation and a running update from the corresponding card or detail', async () => {
  const { store, page, update } = setup([{ ...media, pending: { kind: 'install', phase: 'queued' } },
    { ...notes, pending: { kind: 'update', phase: 'running' } }])
  page()
  const card = within(await screen.findByRole('article', { name: media.title }))
  fireEvent.click(card.getByRole('button', { name: t('cancelOperation', { name: media.title }) }))
  expect(store.cancel).toHaveBeenCalledWith(media.id)

  fireEvent.click(screen.getByRole('button', { name: t('viewDetails', { name: notes.title }) }))
  const detail = within(screen.getByRole('region', { name: notes.title }))
  const cancelName = t('cancelOperation', { name: notes.title })
  fireEvent.click(detail.getByRole('button', { name: cancelName }))
  expect(store.cancel).toHaveBeenCalledWith(notes.id)
  update(notes.id, { pending: { kind: 'update', phase: 'cancelling' } })
  expect(await detail.findByText(zh.cancelling)).toBeTruthy()
  expect(detail.queryByRole('button', { name: cancelName })).toBeNull()
  expect(detail.queryByRole('progressbar')).toBeNull()
  update(notes.id, { pending: { kind: 'update', phase: 'applying' } })
  expect(await detail.findByText(zh.applying)).toBeTruthy()
  expect(detail.queryByRole('button', { name: cancelName })).toBeNull()
})

it.each([true, false])('keeps the requested switch operation visible through an early inventory update (target %s)', async (enabled) => {
  const installed = { ...notes, enabled: !enabled, marketManaged: true, toggleable: true }
  const { store, publish, update, page } = setup([installed])
  const completion = Promise.withResolvers<undefined>()
  store.setEnabled.mockImplementationOnce(async (id, targetEnabled) => {
    update(id, { pending: { kind: 'toggle', phase: 'applying', targetEnabled } })
    await completion.promise
    publish([{ ...installed, enabled: targetEnabled }])
  })
  page()
  fireEvent.click(await screen.findByRole('button', { name: t('viewDetails', { name: installed.title }) }))
  const section = await screen.findByRole('region', { name: installed.title })
  const detail = within(section)
  const toggle = detail.getByRole<HTMLButtonElement>('switch')
  const uninstall = detail.getByRole<HTMLButtonElement>('button', { name: t('uninstallLabel', { name: installed.title }) })
  fireEvent.click(toggle)
  const busy = await detail.findByRole('status')
  const label = enabled ? '启用中…' : '停用中…'
  expect(busy.textContent || busy.getAttribute('aria-label')).toBe(label)
  expect(toggle.parentElement?.querySelector('[data-state="ongoing"]')).toBeTruthy()
  expect(uninstall.querySelector('[data-state="ongoing"]')).toBeNull()
  expect(toggle.disabled && uninstall.disabled).toBe(true)
  update(installed.id, { enabled })
  await waitFor(() => { expect(toggle.getAttribute('aria-checked')).toBe(String(enabled)) })
  expect(busy.textContent || busy.getAttribute('aria-label')).toBe(label)
  completion.resolve(undefined)
  await waitFor(() => { expect(section.querySelector('[data-state="ongoing"]')).toBeNull() })
  expect(toggle.disabled || uninstall.disabled).toBe(false)
})

it('keeps a removal spinner on its button until a rejected removal settles, then restores the controls', async () => {
  const installed = { ...notes, marketManaged: true, toggleable: true }
  const { store, publish, update, page } = setup([installed])
  const completion = Promise.withResolvers<undefined>()
  store.uninstall.mockImplementationOnce(async (id) => {
    update(id, { pending: { kind: 'uninstall', phase: 'applying' } })
    try { await completion.promise } finally { publish([installed]) }
  })
  page()
  fireEvent.click(screen.getByRole('tab', { name: zh.installed }))
  fireEvent.click(await screen.findByRole('button', { name: t('viewDetails', { name: installed.title }) }))
  const detail = within(await screen.findByRole('region', { name: installed.title }))
  const buttonName = t('uninstallLabel', { name: installed.title })
  fireEvent.click(detail.getByRole('button', { name: buttonName }))
  fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: zh.uninstall }))
  const busy = await detail.findByRole('status')
  expect(busy.textContent || busy.getAttribute('aria-label')).toBe('卸载中…')
  const button = detail.getByRole<HTMLButtonElement>('button', { name: buttonName })
  expect(button.querySelector('[data-state="ongoing"]')).toBeTruthy()
  expect(button.disabled).toBe(true)
  expect(detail.getByRole<HTMLButtonElement>('switch').disabled).toBe(true)
  update(installed.id, { installed: false, marketManaged: false, toggleable: false })
  fireEvent.click(detail.getByRole('button', { name: zh.backToWorkbench }))
  const card = within(await screen.findByRole('article', { name: installed.title }))
  expect(card.getByRole('status').textContent || card.getByRole('status').getAttribute('aria-label')).toBe('卸载中…')
  completion.reject(new Error('removal failed'))
  await waitFor(() => { expect(store.notifyNotice).toHaveBeenCalledWith('uninstallError', undefined, undefined) })
  fireEvent.click(card.getByRole('button', { name: t('viewDetails', { name: installed.title }) }))
  const restored = within(await screen.findByRole('region', { name: installed.title }))
  expect(restored.getByRole('status').textContent).toBe('')
  expect(restored.getByRole<HTMLButtonElement>('button', { name: buttonName }).disabled).toBe(false)
  expect(restored.getByRole<HTMLButtonElement>('switch').disabled).toBe(false)
})

it('labels the invited candidate version on the card and in details when an older release is installed', async () => {
  const target = { ...notes, preview: true as const, marketManaged: true, installedVersion: '0.3.4', version: '0.3.13', updateAvailable: true }
  const { page } = setup([target])
  page()
  const label = t('previewVersion', { version: target.version })
  expect(await screen.findByText(label)).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: t('viewDetails', { name: target.title }) }))
  expect(await screen.findByRole('heading', { level: 1, name: target.title })).toBeTruthy()
  expect(within(screen.getByRole('region', { name: target.title })).getByText(label)).toBeTruthy()
})
