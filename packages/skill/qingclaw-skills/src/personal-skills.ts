/** Local skill management. Only a directly owned Markdown file changes visibility. */
import { randomUUID } from 'node:crypto'
import { link, lstat, mkdir, readFile, readdir, realpath, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { SkillSummary } from '@deepseek-ai/dsh-skill'
import { parseSkillContent } from '@deepseek-ai/dsh-skill-filesystem'
import { HarnessError } from '@deepseek-ai/dsh-error'
import type { SkillChange, SkillChangeResult, WorkbenchSkill } from './types.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Personal skills available to QingClaw's skill manager. */
    qingclawPersonalSkills: PersonalSkills
  }
}

const disabledSuffix = '.qingclaw-disabled'
const maxImportBytes = 1024 * 1024

function missing(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT'
}

async function regularDirectory(path: string): Promise<boolean> {
  try {
    return (await lstat(path)).isDirectory()
  } catch (error) {
    if (missing(error)) return false
    throw error
  }
}

async function ownedFile(root: string, path: string): Promise<boolean> {
  const folder = dirname(path)
  if (folder === root) {
    if (!basename(path).endsWith('.md')) return false
  } else if (dirname(folder) !== root || basename(folder) === '.system' || basename(path) !== 'SKILL.md'
    || !await regularDirectory(folder)) return false
  try {
    return (await lstat(path)).isFile()
  } catch (error) {
    if (missing(error)) return false
    throw error
  }
}

async function disabledSkills(ctx: Context, root: string): Promise<WorkbenchSkill[]> {
  const result: WorkbenchSkill[] = []
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const file = join(root, entry.name)
    let path: string
    if (entry.isDirectory() && entry.name !== '.system') path = join(file, 'SKILL.md')
    else if (entry.isFile() && entry.name.endsWith('.md' + disabledSuffix)) path = file.slice(0, -disabledSuffix.length)
    else continue
    try {
      const disabled = path + disabledSuffix
      if (!(await lstat(disabled)).isFile()) continue
      const content = await readFile(disabled, 'utf8')
      const skill = parseSkillContent({ content, path }, path, ctx)
      if (skill?.invocation.userInvocable) result.push({
        name: skill.name, description: skill.description, path, source: 'user-dsh', builtin: false, managed: true, enabled: false,
      })
    } catch (error) {
      if (!missing(error)) throw error
    }
  }
  return result
}

function displayEntry(skill: SkillSummary, managed: boolean): WorkbenchSkill {
  const { name, description, path, source } = skill
  const presetGuide = source === 'custom' && (name === 'dsh-doc' || name === 'dsh-upgrade-plugin')
    && /\/(?:dsh-)?agent-preset\/skills\/[^/]+\/SKILL\.md$/u.test(path?.replaceAll('\\', '/') ?? '')
  return {
    name, description, source, ...path && { path }, managed, enabled: true,
    builtin: presetGuide || source === 'bundled' || source === 'runtime' && skill.provider === 'dsh-cua',
  }
}

/** Reads the same preset, workspace and invocation policy as slash completion. */
export class PersonalSkills {
  private changing = false

  /** @param ctx - Workbench Host. @param root - personal skill directory owned by this profile. */
  constructor(private readonly ctx: Context, private readonly root = dshHomePath('skills')) {}

  /**
   * @param sessionId - the active Session, or null before one is selected.
   * @param manage - include disabled rows and file controls only in the management view.
   * @param signal - caller lifetime.
   * @returns user-invocable skills and, for management, disabled local files.
   */
  async list(sessionId: SessionId | null, manage: boolean, signal: AbortSignal): Promise<WorkbenchSkill[]> {
    const catalog = this.ctx.get('sessionSkillCatalog')
    if (!catalog) throw new HarnessError('Skill catalog unavailable', 'WORKBENCH_SKILLS_UNAVAILABLE')
    const skills = await catalog.summaries(sessionId === null ? undefined : { sessionId }, signal)
    if (!manage || !await regularDirectory(this.root)) return skills.map(skill => displayEntry(skill, false))
    const root = await realpath(this.root)
    const rows = await Promise.all(skills.map(async skill => displayEntry(skill,
      skill.source === 'user-dsh' && skill.path !== undefined && await ownedFile(root, skill.path))))
    return [...rows, ...await disabledSkills(this.ctx, root)]
  }

  /**
   * Apply one edit after matching its target against a fresh Host listing. File links use exclusive
   * creation, so a concurrently installed file is never replaced. Deletion targets only the matched instruction file.
   * @param sessionId - active Session used for name collisions and provider ownership.
   * @param change - requested file import or state change.
   * @param signal - Workbench lifetime.
   * @returns the outcome for the manager.
   */
  async change(sessionId: SessionId | null, change: SkillChange, signal: AbortSignal): Promise<SkillChangeResult> {
    const registry = this.ctx.get('skills')
    if (!registry || this.changing) return 'unavailable'
    this.changing = true
    try {
      registry.invalidateCache()
      const rows = await this.list(sessionId, true, signal)
      signal.throwIfAborted()
      if (change.action === 'import') {
        const { content } = change
        if (Buffer.byteLength(content) > maxImportBytes) return 'invalid'
        const skill = parseSkillContent({ content, path: 'SKILL.md' }, 'SKILL.md', this.ctx)
        if (!skill?.invocation.userInvocable || !skill.content || skill.name.length > 128
          || /^(con|prn|aux|nul|com\d|lpt\d)$/i.test(skill.name)) return 'invalid'
        if (rows.some(row => row.name === skill.name)) return 'conflict'
        await mkdir(this.root, { recursive: true, mode: 0o700 })
        if (!await regularDirectory(this.root)) return 'unavailable'
        const temp = join(this.root, '.import-' + randomUUID())
        await writeFile(temp, content, { flag: 'wx', mode: 0o600 })
        try {
          await link(temp, join(this.root, skill.name + '.md'))
        } finally {
          await unlink(temp)
        }
      } else {
        const match = rows.find(row => row.managed && row.name === change.name
          && row.path === change.path && row.enabled === change.enabled)
        if (!match?.path) return 'unavailable'
        const from = match.enabled ? match.path : match.path + disabledSuffix
        if (change.action === 'remove') {
          await unlink(from)
          return 'done'
        }
        let to: string
        if (change.action === 'disable' && match.enabled) to = match.path + disabledSuffix
        else if (change.action === 'enable' && !match.enabled) {
          // Disabling a personal override can reveal a lower-priority fallback with the same name.
          // Restoring the original file must still work. Never overwrite a new same-name personal file.
          if (rows.some(row => row.enabled && row.name === match.name
            && row.source !== 'bundled' && row.source !== 'user-agents')) return 'conflict'
          to = match.path
        } else return 'invalid'
        await link(from, to)
        await unlink(from)
      }
      return 'done'
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'EEXIST') return 'conflict'
      return 'unavailable'
    } finally {
      this.changing = false
      registry.invalidateCache()
    }
  }
}
