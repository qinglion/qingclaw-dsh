// @vitest-environment jsdom
/** Exercise the real settings shell, its shared root store, and the QingClaw header. */
import type { Context } from '@deepseek-ai/cordis'
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterAll, beforeAll, expect, onTestFinished, vi } from 'vitest'
import { usePinnedBrowserLanguages } from '@deepseek-ai/dsh-client-test-runtime'
import { ClientRoster, createClientTest, webApp } from '@deepseek-ai/dsh-client-test-runtime/src/assembly/index.ts'
import * as platform from '@qinglion/dsh-client-ui-qingclaw-platform/client'
import platformManifest from '@qinglion/dsh-client-ui-qingclaw-platform/package.json' with { type: 'json' }
import * as account from '../src/client/index.ts'
import accountManifest from '../package.json' with { type: 'json' }
import { installSettingsLayout } from '../src/client/SettingsLayout.ts'
import { settingsMessages } from '../src/client/SettingsLayoutLocale.ts'
import type { DesktopPreventSleepBridge, DesktopPreventSleepState } from '../src/client/desktop-prevent-sleep-source.ts'

usePinnedBrowserLanguages('zh')

const originalScroll = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollIntoView')
beforeAll(() => {
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() })
})
afterAll(() => {
  if (originalScroll) Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', originalScroll)
  else Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView')
})

const owner = 'qingclaw-settings-test'
const usage = 'qingclaw-usage'
const plan = {
  roster: ClientRoster.of([...webApp.rows, { name: owner, inject: [], immediately: false }]),
  provide: {
    [owner]: {
      inject: ['slots', 'locale'],
      apply(ctx: Context) {
        const open = installSettingsLayout(ctx)
        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section', id: usage, order: 90,
          label: () => ctx.locale.getSnapshot().active === 'zh' ? '使用情况和计费' : 'Usage and billing',
        }, () => <h2>Current usage</h2>))
        ctx.slots.inject('sidebar.footer.action', () => ctx.slots.register({
          name: 'sidebar.footer.action', id: 'usage-test', inject: () => ({ open }),
        }, ({ open }: { open: (id: string) => boolean }) =>
          <button onClick={() => { open(usage) }}>View usage</button>))
      },
    },
  },
}
const it = createClientTest(plan, { mount: true })
const noAccess = createClientTest(plan, { access: action => action !== 'settings/describe' })

it('opens usage directly and restores focus after returning, leaving the native launcher and Escape intact', async ({ start }) => {
  const client = await start()
  await client.unload('@deepseek-ai/dsh-client-ui-settings-models')
  const trigger = screen.getByRole('button', { name: 'View usage' })
  trigger.focus()
  fireEvent.click(trigger)
  const dialog = screen.getByRole('dialog', { name: '设置' })
  const active = within(dialog).getByRole('button', { name: '使用情况和计费' })
  expect(active.getAttribute('aria-current')).toBe('true')
  expect(document.activeElement).toBe(active)
  expect(within(dialog).getByRole('heading', { name: 'Current usage' })).toBeTruthy()
  fireEvent.click(within(dialog).getByRole('button', { name: '返回应用' }))
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(document.activeElement).toBe(trigger)
  fireEvent.click(screen.getByRole('button', { name: '账号菜单' }))
  fireEvent.click(screen.getByRole('menuitem', { name: '设置' }))
  expect(screen.getByRole('searchbox', { name: '搜索设置' })).toBeTruthy()
  expect(screen.queryByRole('switch', { name: settingsMessages.zh['preventSleep.title'] })).toBeNull()
  fireEvent.keyDown(document, { key: 'Escape' })
  expect(screen.queryByRole('dialog')).toBeNull()
}, 240_000)

it('shows one Desktop sleep switch, keeps confirmed values and retries read, save and system failures', async ({ start }) => {
  const initial = Promise.withResolvers<DesktopPreventSleepState>()
  const get = vi.fn<DesktopPreventSleepBridge['get']>().mockReturnValueOnce(initial.promise)
  const set = vi.fn<DesktopPreventSleepBridge['set']>()
  const unsubscribe = vi.fn()
  let emit!: (state: DesktopPreventSleepState) => void
  const preventSleep: DesktopPreventSleepBridge = {
    get, set, onChanged(listener) { emit = listener; return unsubscribe },
  }
  vi.stubGlobal('dshDesktop', { protocolVersion: 1, preventSleep })
  onTestFinished(() => { vi.unstubAllGlobals() })
  const client = await start()
  await client.unload('@deepseek-ai/dsh-client-ui-settings-models')
  fireEvent.click(screen.getByRole('button', { name: '账号菜单' }))
  fireEvent.click(screen.getByRole('menuitem', { name: '设置' }))
  const group = within(screen.getByRole('region', { name: '常规' }))
  const toggle = group.getByRole('switch', { name: '防止系统休眠', description: settingsMessages.zh['preventSleep.description'] })
  const retry = () => fireEvent.click(group.getByRole('button', { name: '重试' }))
  expect(toggle.hasAttribute('disabled')).toBe(true)
  await act(async () => { initial.reject(new Error('unavailable')) })
  expect(group.getByRole('alert').textContent).toBe(settingsMessages.zh['preventSleep.read'])
  get.mockResolvedValueOnce({ revision: 1, enabled: false, error: 'read' })
  await act(async () => { retry() })
  expect(toggle.hasAttribute('disabled')).toBe(true)
  expect(set).not.toHaveBeenCalled()
  get.mockResolvedValueOnce({ revision: 2, enabled: false })
  await act(async () => { retry() })
  expect(toggle.hasAttribute('disabled')).toBe(false)
  expect(toggle.getAttribute('aria-checked')).toBe('false')
  const saving = Promise.withResolvers<DesktopPreventSleepState>()
  set.mockReturnValueOnce(saving.promise)
  fireEvent.click(toggle)
  fireEvent.click(toggle)
  expect(set).toHaveBeenCalledExactlyOnceWith(true)
  expect(toggle.hasAttribute('disabled')).toBe(true)
  await act(async () => { saving.reject(new Error('write failed')) })
  expect(toggle.getAttribute('aria-checked')).toBe('false')
  expect(group.getByRole('alert').textContent).toBe(settingsMessages.zh['preventSleep.save'])
  set.mockResolvedValueOnce({ revision: 3, enabled: true, error: 'apply' })
  await act(async () => { retry() })
  expect(set).toHaveBeenLastCalledWith(true)
  expect(toggle.getAttribute('aria-checked')).toBe('true')
  expect(group.getByRole('alert').textContent).toBe(settingsMessages.zh['preventSleep.apply'])
  set.mockResolvedValueOnce({ revision: 4, enabled: true })
  await act(async () => { retry() })
  expect(set).toHaveBeenLastCalledWith(true)
  expect(group.queryByRole('alert')).toBeNull()
  act(() => { emit({ revision: 5, enabled: true, error: 'apply' }) })
  set.mockResolvedValueOnce({ revision: 6, enabled: false })
  await act(async () => { fireEvent.click(toggle) })
  expect(set).toHaveBeenLastCalledWith(false)
  expect(toggle.getAttribute('aria-checked')).toBe('false')
  expect(group.queryByRole('alert')).toBeNull()
  vi.stubGlobal('dshDesktop', { protocolVersion: 2, preventSleep })
  await client.reload(owner)
  await client.flush()
  expect(unsubscribe).toHaveBeenCalledOnce()
  expect(client.ctx.slots.entries('settings.general.item').some(entry => entry.options.id === 'qingclaw-prevent-sleep')).toBe(false)
}, 60_000)

it('searches the active locale, respects IME composition and clears a query before closing', async ({ start, mock }) => {
  const client = await start()
  await client.unload('@deepseek-ai/dsh-client-ui-settings-models')
  fireEvent.click(screen.getByRole('button', { name: '账号菜单' }))
  fireEvent.click(screen.getByRole('menuitem', { name: '设置' }))
  const search = screen.getByRole<HTMLInputElement>('searchbox', { name: '搜索设置' })
  search.focus()
  fireEvent.change(search, { target: { value: '不存在的设置' } })
  expect(screen.getByText('没有找到相关设置')).toBeTruthy()
  fireEvent.keyDown(search, { key: 'Escape' })
  expect(search.value).toBe('')
  fireEvent.change(search, { target: { value: '额度' } })
  const results = within(screen.getByRole('navigation', { name: '搜索设置' }))
  const match = results.getByRole('button', { name: '使用情况和计费' })
  fireEvent.keyDown(search, { key: 'ArrowDown' })
  expect(document.activeElement).toBe(match)
  fireEvent.keyDown(match, { key: 'ArrowUp' })
  expect(document.activeElement).toBe(search)
  fireEvent.compositionStart(search)
  fireEvent.keyDown(search, { key: 'Enter' })
  fireEvent.compositionEnd(search)
  fireEvent.keyUp(search, { key: 'Enter' })
  expect(screen.queryByRole('heading', { name: 'Current usage' })).toBeNull()
  fireEvent.keyDown(search, { key: 'Enter' })
  expect(screen.getByRole('heading', { name: 'Current usage' })).toBeTruthy()
  expect(search.value).toBe('')
  mock.remote.settings.mutate.mockResolvedValueOnce({
    ok: true, value: { ns: 'locale', schema: {}, value: { preference: 'en' }, autoGenerate: true, applies: 'live', secrets: [], revision: 1 },
  })
  act(() => { client.ctx.locale.setLocale('en') })
  await client.flush()
  fireEvent.change(search, { target: { value: 'ＢＩＬＬ' } })
  const english = within(screen.getByRole('navigation', { name: 'Search settings' }))
  fireEvent.click(english.getByRole('button', { name: 'Usage and billing' }))
  expect(search.value).toBe('')
  expect(screen.getByRole('dialog', { name: 'Settings' })).toBeTruthy()
}, 60_000)

noAccess('defers to the website if settings access is absent', async ({ start }) => {
  const client = await start()
  const link = client.ctx.slots.entriesOfSlot('sidebar.footer.action').find(row => row.options.id === 'usage-test')
  const { open } = link?.inject?.() as { open: (id: string) => boolean }
  expect(open(usage)).toBe(false)
  expect(open('missing')).toBe(false)
}, 60_000)


const product = createClientTest({
  roster: ClientRoster.of([
    ...webApp.rows,
    { name: platformManifest.name, inject: platformManifest.dsh.client.inject, immediately: false },
    { name: accountManifest.name, inject: accountManifest.dsh.client.inject, immediately: false },
  ]),
  provide: { [platformManifest.name]: platform, [accountManifest.name]: account },
}, { mount: true })

product('keeps the QingClaw account and usage sections in one dialog across shortcut and launcher entry', async ({ start }) => {
  // The web settings command has macOS and Windows defaults only.
  const device = vi.spyOn(navigator, 'platform', 'get').mockReturnValue('Win32')
  onTestFinished(() => { device.mockRestore() })
  const client = await start()
  await client.unload('@deepseek-ai/dsh-client-ui-settings-models')
  fireEvent.keyDown(document.body, { key: ',', code: 'Comma', ctrlKey: true, altKey: true })
  const dialog = screen.getByRole('dialog', { name: '设置' })
  const settings = within(dialog)
  expect(settings.getByRole('heading', { name: '登录青狮账号' })).toBeTruthy()
  fireEvent.click(settings.getByRole('button', { name: '使用情况和计费' }))
  expect(settings.getByRole('heading', { name: '使用情况和计费' })).toBeTruthy()
  fireEvent.click(settings.getByRole('button', { name: '登录' }))
  expect(settings.getByRole('heading', { name: '登录青狮账号' })).toBeTruthy()
  expect(screen.getAllByRole('dialog')).toEqual([dialog])
  fireEvent.click(settings.getByRole('button', { name: '关闭' }))
  expect(screen.queryByRole('dialog')).toBeNull()
  await client.unload(accountManifest.name)
  fireEvent.click(screen.getByRole('button', { name: '账号菜单' }))
  fireEvent.click(screen.getByRole('menuitem', { name: '设置' }))
  expect(screen.getByRole('dialog', { name: '设置' })).toBeTruthy()
  expect(screen.queryByRole('searchbox', { name: '搜索设置' })).toBeNull()
}, 60_000)

product('keeps only reporting in desktop data management and legacy withdrawal in search', async ({ start }) => {
  const send = vi.fn(async (url: URL) => {
    if (url.pathname === '/api/qingclaw-ocr/diagnostics') return Response.json({ enabled: true, locked: false })
    return Response.json({ selected: '', models: [] })
  })
  vi.stubGlobal('dshDesktop', { protocolVersion: 1 })
  vi.stubGlobal('__DSH_TRANSPORT__', { fetch: send })
  onTestFinished(() => { vi.unstubAllGlobals() })
  const client = await start()
  await client.unload('@deepseek-ai/dsh-client-ui-settings-models')
  fireEvent.click(screen.getByRole('button', { name: '账号菜单' }))
  fireEvent.click(screen.getByRole('menuitem', { name: '设置' }))
  const settings = within(screen.getByRole('dialog', { name: '设置' }))
  fireEvent.click(settings.getByRole('button', { name: '媒体模型' }))
  expect(settings.getByText('用青狮官网账号登录后即可使用内置模型与额度。')).toBeTruthy()
  expect(settings.queryAllByRole('combobox')).toHaveLength(0)
  expect(send.mock.calls.some(([url]) => url.pathname.startsWith('/api/qingclaw-media/'))).toBe(false)
  expect(settings.queryByText('发送 OCR 诊断统计')).toBeNull()
  expect(settings.queryByText('制作 OCR 样本')).toBeNull()
  expect(send.mock.calls.some(([url]) => url.pathname.startsWith('/api/qingclaw-ocr/'))).toBe(false)
  const search = settings.getByRole('searchbox', { name: '搜索设置' })
  fireEvent.change(search, { target: { value: 'OCR' } })
  fireEvent.keyDown(search, { key: 'Enter' })
  const data = within(settings.getByRole('region', { name: '数据管理' }))
  const toggle = data.getByRole('switch', { name: '发送 OCR 诊断统计' })
  await waitFor(() => { expect(toggle.getAttribute('aria-checked')).toBe('true') })
  expect(settings.queryByText('制作 OCR 样本')).toBeNull()
  expect(settings.queryByText('按编号撤回样本')).toBeNull()
  fireEvent.change(search, { target: { value: '制作 OCR 样本' } })
  expect(settings.getByRole('navigation', { name: '搜索设置' }).querySelector('button')).toBeNull()
  fireEvent.change(search, { target: { value: '撤回样本' } })
  fireEvent.click(settings.getByRole('button', { name: '按编号撤回样本' }))
  const dialog = within(await screen.findByRole('dialog', { name: '按编号撤回样本' }))
  expect(dialog.getByLabelText('提交编号')).toBeTruthy()
  expect(dialog.queryByText('选择页面图片')).toBeNull()
  expect(send.mock.calls.filter(([url]) => url.pathname.startsWith('/api/qingclaw-ocr/'))
    .map(([url]) => url.pathname)).toEqual(['/api/qingclaw-ocr/diagnostics'])
  fireEvent.click(dialog.getByRole('button', { name: '关闭' }))
  await client.unload(accountManifest.name)
  expect(settings.queryByText('发送 OCR 诊断统计')).toBeNull()
}, 60_000)
