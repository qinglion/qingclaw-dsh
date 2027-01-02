// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import { NS, zh } from '../src/client/locales.ts'
import { SkillManager } from '../src/client/SkillManager.tsx'
import { aliasKey, saveAlias, skillIndex, type SkillDirectory } from '../src/client/skill-directory.ts'
import type { WorkbenchSkill } from '../src/types.ts'

const t: TranslateNS<typeof NS> = (key, values) => {
  const message = (zh as Record<string, string>)[key] ?? key
  return message.replace(/\{(\w+)\}/g, (token, name: string) => values?.[name]?.toString() ?? token)
}
const personal: WorkbenchSkill = {
  name: 'review', description: '检查条款', path: '/skills/review.md',
  source: 'user-dsh', managed: true, builtin: false, enabled: true,
}
const builtin: WorkbenchSkill = {
  name: 'office', description: 'Office tools', source: 'bundled', managed: false, builtin: true, enabled: true,
}

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  window.localStorage.clear()
})

it('uses the same local alias for search and display, scoped to a single source, and keeps the command', () => {
  const alias = '合同'.repeat(20)
  saveAlias(personal, ' ' + alias + ' ')
  saveAlias(builtin, '替代')
  const entries = [personal, builtin, { ...personal, path: '/shared/review.md' }]
  const index = skillIndex(entries, t)
  expect(index.search(alias).map(row => row.name)).toEqual(['review'])
  expect(index.search('检查条款').map(row => row.title)).toEqual([alias, 'review'])
  expect(index.search('/office')[0]?.title).toBe('办公文档')
  expect(index.search('替代')).toEqual([])
  expect(index.search('/review').map(row => row.name)).toEqual(['review', 'review'])
  saveAlias(personal, '  ')
  expect(skillIndex(entries, t).search(alias)).toEqual([])
  expect(localStorage.getItem(aliasKey(personal))).toBeNull()
})

it('retries a failed listing and cancels the active request when leaving the skill manager', async () => {
  const list = vi.fn<SkillDirectory['list']>().mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce([builtin])
  const view = render(<SkillManager t={t} directory={{ list, change: async () => 'unavailable' }} />)
  expect((await screen.findByRole('alert')).textContent).toBe(zh.skillsFailed)
  fireEvent.click(screen.getByRole('button', { name: zh.skillRefresh }))
  await screen.findByRole('article', { name: '办公文档' })
  expect(list.mock.calls[0]?.[1].aborted).toBe(true)
  expect(screen.queryByRole('switch')).toBeNull()
  expect(screen.queryByText(zh.aliasAction)).toBeNull()
  view.unmount()
  expect(list.mock.calls[1]?.[1].aborted).toBe(true)
})

it('allows an alias on a shared skill without granting file operations and reports denied storage', async () => {
  const shared = { ...personal, managed: false, source: 'project-dsh' }
  const change = vi.fn<SkillDirectory['change']>()
  render(<SkillManager t={t} directory={{ list: async () => [shared], change }} />)
  fireEvent.click(screen.getByRole('tab', { name: zh.mine }))
  fireEvent.click(await screen.findByRole('button', { name: zh.aliasAction }))
  expect(screen.queryByRole('switch')).toBeNull()
  expect(screen.queryByText(zh.skillRemove)).toBeNull()
  const input = screen.getByRole('textbox', { name: zh.skillAlias })
  fireEvent.change(input, { target: { value: '核对合同' } })
  vi.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => { throw new Error('storage unavailable') })
  fireEvent.click(screen.getByRole('button', { name: zh.saveAlias }))
  expect(screen.getByRole('alert').textContent).toBe(zh.preferenceError)
  fireEvent.keyDown(input, { key: 'Enter' })
  await screen.findByRole('article', { name: '核对合同' })
  expect(change).not.toHaveBeenCalled()
})

it('uses the built-in creator from either category without opening a file dialog or changing any file', async () => {
  const creator = { ...builtin, name: 'qingclaw-skill-creator' }
  const insert = vi.fn().mockReturnValueOnce(false).mockReturnValue(true)
  const change = vi.fn<SkillDirectory['change']>()
  render(<SkillManager t={t} directory={{ list: async () => [creator], change, insert }} />)
  await screen.findByRole('article', { name: '技能创建助手' })
  const create = screen.getByRole('button', { name: zh.createSkill })
  fireEvent.click(create)
  expect(screen.getByRole('alert').textContent).toBe(zh.skillBlocked)
  fireEvent.click(screen.getByRole('tab', { name: zh.mine }))
  expect(screen.getByText(zh.skillGuide)).toBeTruthy()
  fireEvent.click(create)
  expect(insert).toHaveBeenCalledTimes(2)
  expect(insert).toHaveBeenCalledWith({ name: creator.name, title: '技能创建助手' }, zh.createSkillPrompt)
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(change).not.toHaveBeenCalled()
})

it('never substitutes a personal skill with the same name for the built-in creator', async () => {
  const insert = vi.fn()
  const shadow = { ...personal, name: 'qingclaw-skill-creator' }
  render(<SkillManager t={t} directory={{ list: async () => [shadow], change: async () => 'unavailable', insert }} />)
  await screen.findByText(zh.noBuiltin)
  fireEvent.click(screen.getByRole('button', { name: zh.createSkill }))
  expect(screen.getByRole('alert').textContent).toBe(zh.creatorUnavailable)
  expect(insert).not.toHaveBeenCalled()
})

it('explains how to start creating a skill without an active conversation', async () => {
  const creator = { ...builtin, name: 'qingclaw-skill-creator' }
  render(<SkillManager t={t} directory={{ list: async () => [creator], change: async () => 'unavailable' }} />)
  await screen.findByRole('article', { name: '技能创建助手' })
  fireEvent.click(screen.getByRole('button', { name: zh.createSkill }))
  expect(screen.getByRole('alert').textContent).toBe(zh.createNeedsChat)
})

it('requires confirmation to delete, keeps the alias on cancellation or failure and clears it on success', async () => {
  saveAlias(personal, '核对条款')
  const list = vi.fn<SkillDirectory['list']>().mockResolvedValueOnce([personal]).mockResolvedValue([])
  const change = vi.fn<SkillDirectory['change']>().mockResolvedValueOnce('unavailable').mockResolvedValueOnce('done')
  render(<SkillManager t={t} directory={{ list, change }} />)
  fireEvent.click(screen.getByRole('tab', { name: zh.mine }))
  const trash = await screen.findByRole('button', { name: zh.skillRemove })
  fireEvent.click(trash)
  expect(screen.getByRole('dialog').textContent).toContain('核对条款 (/review)')
  expect(document.activeElement).toBe(screen.getByRole('button', { name: zh.cancel }))
  fireEvent.click(screen.getByRole('button', { name: zh.cancel }))
  expect(change).not.toHaveBeenCalled()
  expect(localStorage.getItem(aliasKey(personal))).toBe('核对条款')

  fireEvent.click(screen.getByRole('button', { name: zh.aliasAction }))
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: zh.skillRemove }))
  expect(change).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: zh.confirmDelete }))
  expect((await screen.findByRole('alert')).textContent).toBe(zh.skillFailed)
  expect(localStorage.getItem(aliasKey(personal))).toBe('核对条款')
  fireEvent.click(screen.getByRole('button', { name: zh.confirmDelete }))
  await screen.findByText(zh.noPersonal)
  expect(change).toHaveBeenCalledTimes(2)
  expect(change).toHaveBeenLastCalledWith({ action: 'remove', name: 'review', path: personal.path, enabled: true })
  expect(localStorage.getItem(aliasKey(personal))).toBeNull()
})
