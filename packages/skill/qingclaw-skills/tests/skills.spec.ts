import { hash } from 'node:crypto'
import { cp, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import SkillRegistry from '@deepseek-ai/dsh-skill'
import { describe, expect, it, onTestFinished } from 'vitest'
import { parse } from 'yaml'
import { catalog } from '../src/catalog.ts'
import * as Skills from '../src/index.ts'
import { mountSkills } from '../src/provider.ts'

const root = fileURLToPath(new URL('../assets/', import.meta.url))

async function registry() {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(SkillRegistry)
  return ctx
}

describe('QingClaw skills', () => {
  it('ships only reviewed resources with descriptions matching the catalog', async () => {
    for (const entry of catalog) {
      const directory = join(root, entry.name)
      expect((await readdir(directory)).sort()).toEqual(Object.keys(entry.files).sort())
      for (const [file, digest] of Object.entries(entry.files)) {
        const bytes = await readFile(join(directory, file))
        expect(hash('sha256', bytes), file).toBe(digest)
        if (file !== 'SKILL.md') continue
        expect(parse(bytes.toString().split('---')[1]!)).toEqual({ name: entry.name, description: entry.description })
      }
    }
  })

  it.each(['user', 'workspace-dependencies'] as const)('mounts a single office skill for %s and unloads both providers', async (pythonEnvironment) => {
    const ctx = await registry()
    const fiber = await ctx.plugin(Skills, { pythonEnvironment })
    const list = await ctx.skills.list()
    expect(list.map(item => item.name)).toEqual(['office', 'qingclaw-frontend-design', 'qingclaw-skill-creator'])
    for (const item of list) {
      expect(item).toMatchObject({
        source: 'bundled', invocation: { modelInvocable: true, userInvocable: true },
        resourceBase: { kind: 'directory', path: join(root, item.name).split(sep).join('/') },
      })
      const definition = await ctx.skills.get(item.name)
      expect(definition?.content).toMatch(/^# /u)
      expect(definition?.content).not.toContain('description:')
    }
    const office = await ctx.skills.get('office')
    expect(office?.provider).toBe('dsh-office')
    expect(office?.content.includes('load_workspace_dependencies')).toBe(pythonEnvironment === 'workspace-dependencies')
    for (const file of ['docx.md', 'xlsx.md', 'pptx.md', 'pdf.md']) {
      expect(office?.content).toContain(file)
      const guide = await readFile(join(root, 'office', file), 'utf8')
      expect(office?.content).not.toContain(guide.split('\n')[0])
      expect(guide).not.toContain('load_workspace_dependencies')
    }
    expect(office?.content).toContain('`read` 读取 Word 原件和成稿')
    expect(office?.content).toContain('不为核验转 PDF、截图或渲染页面')
    expect(office?.content.length).toBeLessThan(1400)
    expect((await ctx.skills.get('qingclaw-skill-creator'))?.content).toContain('create_skill.py')
    expect((await ctx.skills.get('qingclaw-frontend-design'))?.content).toContain('键盘焦点')
    await fiber.dispose()
    expect(await ctx.skills.list()).toEqual([])
  })

  it('reserves visible names for creation using the current catalog without exposing hidden skills', async () => {
    const ctx = await registry()
    await ctx.plugin(Skills)
    const dispose = ctx.skills.register({ name: 'meeting-log', source: 'runtime', description: 'Existing', content: 'Local' })
    ctx.skills.register({
      name: 'manual-only', source: 'runtime', description: 'Manual', content: 'Hidden',
      invocation: { modelInvocable: false, userInvocable: true },
    })
    const creator = await ctx.skills.get('qingclaw-skill-creator')
    expect(creator?.content).toContain('--reserved "meeting-log,office,qingclaw-frontend-design,qingclaw-skill-creator"')
    expect(creator?.content).not.toContain('manual-only')
    dispose()
    expect((await ctx.skills.get('qingclaw-skill-creator'))?.content).not.toContain('meeting-log')
  })

  it('preserves a higher priority author skill and supports opting out of specific additions', async () => {
    const ctx = await registry()
    const dispose = ctx.skills.register({ name: 'qingclaw-skill-creator', source: 'runtime', description: 'Local', content: 'Existing' })
    await ctx.plugin(Skills, { disabledSkills: ['office', 'qingclaw-frontend-design'] })
    expect((await ctx.skills.get('office'))?.content).not.toContain('xlsx.md')
    expect(await ctx.skills.get('qingclaw-frontend-design')).toBeUndefined()
    expect((await ctx.skills.get('qingclaw-skill-creator'))?.content).toBe('Existing')
    dispose()
    expect((await ctx.skills.get('qingclaw-skill-creator'))?.provider).toBe(Skills.name)
  })

  it('falls back to the original office assets and isolates a broken extra skill', async () => {
    const ctx = await registry()
    const temp = await mkdtemp(join(tmpdir(), 'qingclaw-assets-'))
    onTestFinished(() => rm(temp, { recursive: true, force: true }))
    await cp(root, temp, { recursive: true })
    await writeFile(join(temp, 'office/verify.py'), 'unreviewed')
    await rm(join(temp, 'qingclaw-skill-creator/create_skill.py'))
    await mountSkills(ctx, { pythonEnvironment: 'user' }, temp)
    expect((await ctx.skills.get('office'))?.content).toContain('document_recalculate')
    expect((await ctx.skills.get('office'))?.content).not.toContain('xlsx.md')
    expect(await ctx.skills.get('qingclaw-skill-creator')).toBeUndefined()
    expect((await ctx.skills.list()).map(item => item.name)).toEqual(['office', 'qingclaw-frontend-design'])
    expect((await ctx.skills.get('qingclaw-frontend-design'))?.content).toContain('键盘焦点')
  })
})
