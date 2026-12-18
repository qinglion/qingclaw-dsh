/** QingClaw's Office resources and two independent authoring skills. */
import { hash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join, sep } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { BUNDLED_SKILL_RANK, isModelInvocable, type SkillCandidate } from '@deepseek-ai/dsh-skill'
import * as Office from '@deepseek-ai/dsh-skill-office'
import { catalog } from './catalog.ts'
import type { ResolvedConfig } from './index.ts'

/** Cordis plugin identity. QingClaw mounts the original Office provider once under this plugin. */
export const name = 'qingclaw-skills'

/**
 * Check packaged files as a unit before referring the model to scripts on disk.
 * @param root - Physical resource directory.
 * @param entry - Fixed package-relative paths and expected file hashes.
 * @param signal - Cancels work for an abandoned skill request.
 * @returns Verified instructions without the metadata header.
 */
async function instructions(root: string, entry: typeof catalog[number], signal?: AbortSignal): Promise<string> {
  const files = await Promise.all(Object.entries(entry.files).map(async ([file, expected]) => {
    const data = await readFile(join(root, entry.name, file), { signal })
    if (hash('sha256', data) !== expected) throw /* plain-error: Bundled assets must match the embedded build manifest. */ new Error(`Unexpected content in ${entry.name}/${file}`)
    return file === 'SKILL.md' ? data.toString('utf8') : ''
  }))
  return files.join('').replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/u, '').trim()
}

/**
 * Mount one upstream Office provider and a separate catalog for design and skill creation.
 * @param ctx - Plugin context owning both registrations and their disposal.
 * @param config - Validated options inherited from the host profile.
 * @param root - Physical directory holding the reviewed QingClaw resources.
 */
export async function mountSkills(ctx: Context, config: ResolvedConfig, root: string): Promise<void> {
  const disabled = new Set(config.disabledSkills)
  const [office, ...extras] = catalog
  let assetRoot = config.assetRoot
  if (assetRoot === undefined && !disabled.has(office.name)) {
    try {
      await instructions(root, office)
      assetRoot = root
    } catch (error) {
      ctx.logger.warn(`Using the original Office skill. Check the QingClaw resource files. ${String(error)}`)
    }
  }
  Office.apply(ctx, { pythonEnvironment: config.pythonEnvironment, ...assetRoot !== undefined ? { assetRoot } : {} })
  ctx.skills.registerProvider(control => ({
    name,
    list() {
      const candidates: SkillCandidate[] = extras.filter(entry => !disabled.has(entry.name)).map((entry) => {
        const directory = join(root, entry.name)
        return {
          name: entry.name, description: entry.description, provider: name,
          source: 'bundled', rank: BUNDLED_SKILL_RANK,
          invocation: { modelInvocable: true, userInvocable: true },
          resourceBase: { kind: 'directory', path: directory.split(sep).join('/') },
          locator: join(directory, 'SKILL.md'),
        }
      })
      return Promise.resolve({ candidates, complete: true })
    },
    async get(candidate, options) {
      const entry = extras.find(item => item.name === candidate.name)
      if (!entry || disabled.has(entry.name)) return undefined
      const { rank: _rank, locator: _locator, ...summary } = candidate
      let content: string
      try {
        content = await instructions(root, entry, options.signal)
      } catch (error) {
        if (options.signal?.aborted) throw error
        ctx.logger.warn(`Check the packaged files for ${entry.name}. ${String(error)}`)
        disabled.add(entry.name)
        control.invalidate()
        return undefined
      }
      if (entry.name === 'qingclaw-skill-creator') {
        // A skill's front matter can name it differently from its directory or file.
        const visible = (await ctx.skills.list(options)).filter(isModelInvocable)
        content = content.replace('<已占用名称>', visible.map(skill => skill.name).join(','))
      }
      return { ...summary, content }
    },
  }))
}
