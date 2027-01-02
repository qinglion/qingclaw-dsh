import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import SkillRegistry, { type SkillSummary } from '@deepseek-ai/dsh-skill'
import * as SkillFilesystem from '@deepseek-ai/dsh-skill-filesystem'
import { expect, it, onTestFinished, vi } from 'vitest'
import { PersonalSkills } from '../src/personal-skills.ts'

const content = '---\nname: check-review\ndescription: Verify terms\ndisable-model-invocation: true\n---\nCheck these terms.'
const signal = new AbortController().signal

async function setup() {
  const home = await mkdtemp(join(tmpdir(), 'qc-skill-files-'))
  const root = join(await realpath(home), 'skills')
  const ctx = new Context()
  onTestFinished(async () => {
    await ctx.fiber.dispose()
    await rm(home, { recursive: true, force: true })
  })
  await ctx.plugin(SkillRegistry)
  await ctx.plugin(SkillFilesystem, { dshHome: home, agentsHome: join(home, 'shared'), watch: false })
  const summaries = vi.fn(() => ctx.skills.list())
  ctx.provide('sessionSkillCatalog', { summaries } as never)
  const manager = new PersonalSkills(ctx, join(home, 'skills'))
  return { ctx, manager, home, root, summaries }
}

it('keeps import, activation, deletion and subsequent invocations consistent without a filesystem watcher', async () => {
  const { ctx, manager, root } = await setup()
  const path = join(root, 'check-review.md')
  const row = { path, name: 'check-review', enabled: true }
  expect(await manager.change(null, { action: 'import', content }, signal)).toBe('done')
  expect(await manager.change(null, { action: 'import', content }, signal)).toBe('conflict')
  expect(await ctx.skills.get(row.name)).toMatchObject({ content: 'Check these terms.', invocation: { modelInvocable: false } })
  expect(await manager.list(null, true, signal)).toContainEqual(expect.objectContaining({ ...row, managed: true, builtin: false }))
  expect(await manager.change(null, { ...row, action: 'disable' }, signal)).toBe('done')
  expect(await ctx.skills.get(row.name)).toBeUndefined()
  expect(await manager.list(null, false, signal)).not.toContainEqual(expect.objectContaining({ name: row.name }))
  expect(await manager.list(null, true, signal)).toContainEqual(expect.objectContaining({ ...row, enabled: false }))
  expect(await manager.change(null, { ...row, action: 'remove' }, signal)).toBe('unavailable')
  expect(await manager.change(null, { ...row, enabled: false, action: 'enable' }, signal)).toBe('done')
  expect(await readFile(path, 'utf8')).toBe(content)
  expect(await manager.change(null, { ...row, action: 'remove' }, signal)).toBe('done')
  expect(await readdir(root)).toEqual([])
  expect(await manager.change(null, { ...row, action: 'remove' }, signal)).toBe('unavailable')
  expect(await ctx.skills.get(row.name)).toBeUndefined()
})

it('deletes only the selected disabled skill', async () => {
  const { manager, root } = await setup()
  const row = { name: 'check-review', path: join(root, 'check-review.md') }
  expect(await manager.change(null, { action: 'import', content }, signal)).toBe('done')
  expect(await manager.change(null, { ...row, enabled: true, action: 'disable' }, signal)).toBe('done')
  await writeFile(row.path, content.replace('check-review', 'new-skill'))
  expect(await manager.change(null, { ...row, enabled: false, action: 'remove' }, signal)).toBe('done')
  expect(await readdir(root)).toEqual(['check-review.md'])
  expect(await readFile(row.path, 'utf8')).toContain('new-skill')
})

it('restores a folder skill over a lower-priority fallback and leaves companion files in place', async () => {
  const { manager, root, home, ctx } = await setup()
  const folder = join(root, 'check-review')
  const fallback = join(home, 'shared', 'skills')
  await mkdir(folder, { recursive: true })
  await mkdir(fallback, { recursive: true })
  const path = join(folder, 'SKILL.md')
  const companion = join(folder, 'reference.md')
  await writeFile(path, content)
  await writeFile(companion, 'reference')
  await writeFile(join(fallback, 'check-review.md'), content.replace('Check these terms.', 'Shared instructions.'))
  const row = { name: 'check-review', path }
  expect(await manager.change(null, { ...row, enabled: true, action: 'disable' }, signal)).toBe('done')
  expect(await ctx.skills.get(row.name)).toMatchObject({ source: 'user-agents', content: 'Shared instructions.' })
  expect(await manager.change(null, { ...row, enabled: false, action: 'enable' }, signal)).toBe('done')
  expect(await ctx.skills.get(row.name)).toMatchObject({ source: 'user-dsh', content: 'Check these terms.' })
  expect(await manager.change(null, { ...row, enabled: true, action: 'remove' }, signal)).toBe('done')
  expect(await readFile(companion, 'utf8')).toBe('reference')
})

it('rejects incomplete, oversized, model-only and unsafe imports before creating files', async () => {
  const { manager, root } = await setup()
  for (const invalid of [
    'missing fields', content.replace('check-review', '../outside'), content.replace('check-review', 'con'),
    content.replace('disable-model-invocation: true', 'user-invocable: false'), content.repeat(20_000),
  ]) {
    expect(await manager.change(null, { action: 'import', content: invalid }, signal)).toBe('invalid')
  }
  await expect(readdir(root)).rejects.toMatchObject({ code: 'ENOENT' })
})

it('does not mutate external, symlinked or non-skill files even when their names collide with bundled skills', async () => {
  const { manager, root, home, summaries } = await setup()
  const shared = join(home, 'outside.md')
  await mkdir(root)
  await writeFile(shared, content)
  const linked = join(root, 'office.md')
  await symlink(shared, linked)
  const protectedFile = join(root, 'other.txt')
  await writeFile(protectedFile, content)
  const entry: SkillSummary = {
    name: 'office', source: 'project-agents', path: shared, provider: 'filesystem',
    invocation: { userInvocable: true, modelInvocable: true }, description: 'A personal override',
  }
  summaries.mockResolvedValue([entry, { ...entry, name: 'linked', source: 'user-dsh', path: linked },
    { ...entry, name: 'other', source: 'user-dsh', path: protectedFile },
    { ...entry, name: 'dsh-doc', source: 'custom', path: '/app/agent-preset/skills/dsh-doc/SKILL.md' }])
  const rows = await manager.list(null, true, signal)
  expect(rows.map(item => item.builtin)).toEqual([false, false, false, true])
  for (const row of rows) {
    expect(row.managed).toBe(false)
    expect(await manager.change(null, { action: 'remove', name: row.name, path: row.path!, enabled: true }, signal)).toBe('unavailable')
  }
  for (const file of [shared, linked, protectedFile]) expect(await readFile(file, 'utf8')).toBe(content)
})
