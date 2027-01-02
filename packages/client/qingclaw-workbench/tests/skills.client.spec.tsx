// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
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
