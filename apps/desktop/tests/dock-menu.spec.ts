import type { DesktopDockSession } from '@deepseek-ai/dsh-client-ui-session-status/types'
import type { MenuItem, MenuItemConstructorOptions } from 'electron'
import { expect, it, vi } from 'vitest'
import { dockMenuTemplate } from '../src/dock-menu.ts'
import { en, zh } from '../src/locale.ts'

function row(group: DesktopDockSession['group'], label: string): DesktopDockSession {
  return { group, label, id: `${group}-${label}` as DesktopDockSession['id'] }
}

function click(item: MenuItemConstructorOptions): void {
  item.click!({} as MenuItem, undefined, {})
}

it('separates unread Sessions from recent shortcuts and leaves checkmarks to the system window list', () => {
  const open = vi.fn()
  const menu = dockMenuTemplate([
    row('recent', '周报'), row('unread', '项目计划'),
    row('recent', '发布说明'), row('recent', '文件预览'), row('recent', '安装测试'),
  ], zh, open)
  expect(menu.map(item => item.label ?? item.type)).toMatchInlineSnapshot(`
    [
      "未读",
      "项目计划",
      "separator",
      "最近",
      "周报",
      "发布说明",
      "文件预览",
      "更多",
    ]
  `)
  expect(menu.filter(item => item.enabled === false).map(item => item.label)).toEqual(['未读', '最近'])
  expect(menu.some(item => item.type === 'checkbox')).toBe(false)
  click(menu[1]!)
  expect(open).toHaveBeenCalledExactlyOnceWith('unread-项目计划')
  click(menu[4]!)
  expect(open).toHaveBeenLastCalledWith('recent-周报')
})

it('lists pending requests between unread and recent Sessions', () => {
  const menu = dockMenuTemplate([row('pending', '查看计划'), row('recent', '历史'), row('unread', '报告')], zh, vi.fn())
  expect(menu.map(item => item.label ?? item.type)).toEqual(['未读', '报告', 'separator', '待处理', '查看计划', 'separator', '最近', '历史'])
})

it.each(['unread', 'pending', 'recent'] as const)('keeps three %s shortcuts visible and opens overflow by identity', (group) => {
  const open = vi.fn()
  const rows = ['A', 'B', 'C', 'D', 'E'].map(label => row(group, label))
  const menu = dockMenuTemplate(rows, en, open)
  const title = { unread: 'Unread', pending: 'Pending', recent: 'Recent' }
  expect(menu.map(item => item.label)).toEqual([title[group], 'A', 'B', 'C', 'More'])
  const more = menu[4]!.submenu as MenuItemConstructorOptions[]
  expect(more.map(item => item.label)).toEqual(['D', 'E'])
  click(more[1]!)
  expect(open).toHaveBeenCalledExactlyOnceWith(rows[4]!.id)
})

it('omits empty groups and empty submenus', () => {
  expect(dockMenuTemplate([], en, vi.fn())).toEqual([])
  const menu = dockMenuTemplate(['A', 'B', 'C'].map(label => row('recent', label)), en, vi.fn())
  expect(menu.map(item => item.label)).toEqual(['Recent', 'A', 'B', 'C'])
})
