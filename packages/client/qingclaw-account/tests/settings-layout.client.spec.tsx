// @vitest-environment jsdom
/** Exercise the real settings shell, its shared root store, and the QingClaw header. */
import type { Context } from '@deepseek-ai/cordis'
import { act, fireEvent, screen, within } from '@testing-library/react'
import { afterAll, beforeAll, expect, onTestFinished, vi } from 'vitest'
import { usePinnedBrowserLanguages } from '@deepseek-ai/dsh-client-test-runtime'
import { ClientRoster, createClientTest, webApp } from '@deepseek-ai/dsh-client-test-runtime/src/assembly/index.ts'
import * as platform from '@qinglion/dsh-client-ui-qingclaw-platform/client'
import platformManifest from '@qinglion/dsh-client-ui-qingclaw-platform/package.json' with { type: 'json' }
import * as account from '../src/client/index.ts'
import accountManifest from '../package.json' with { type: 'json' }
import { installSettingsLayout } from '../src/client/SettingsLayout.ts'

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
  fireEvent.keyDown(document, { key: 'Escape' })
  expect(screen.queryByRole('dialog')).toBeNull()
}, 240_000)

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
