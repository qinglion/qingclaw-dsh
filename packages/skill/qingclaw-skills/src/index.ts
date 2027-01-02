/** Mount the bundled QingClaw skills through Cordis. */
import { sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'
import * as Office from '@deepseek-ai/dsh-skill-office'
import z from '@deepseek-ai/schemastery'
import { PersonalSkills } from './personal-skills.ts'
import { mountSkills } from './provider.ts'

export { name } from './provider.ts'

/** Shared registry used by the Office and QingClaw providers. */
export const inject = ['skills']

/** Options in addition to the original Office provider configuration. */
export interface Config extends Office.Config {
  /** Use the original Office assets for office and omit other listed skills. */
  disabledSkills?: string[]
}

/** Resolved options retain the upstream provider's Python selection. */
export interface ResolvedConfig extends Config {
  /** Interpreter guidance appended when office loads. */
  pythonEnvironment: Office.PythonEnvironment
}

/** Preserve the profile's Python policy and any explicit Office resource override. */
export const Config: z<Config, ResolvedConfig> = z.intersect([
  Office.Config, z.object({ disabledSkills: z.array(z.string()) }),
])

/** Return the physical directory that both Electron and external Python can read. */
function packagedRoot(): string {
  return fileURLToPath(new URL('../assets/', import.meta.url))
    .replace(`${sep}app.asar${sep}`, `${sep}app.asar.unpacked${sep}`)
}

/**
 * Load local skills without writing to project or user skill directories.
 * @param ctx - Cordis scope with the host skill registry.
 * @param config - Office settings and optional disabled skill names.
 */
export async function apply(ctx: Context, config: ResolvedConfig): Promise<void> {
  await mountSkills(ctx, config, packagedRoot())
  ctx.effect(() => ctx.reflect.provide('qingclawPersonalSkills', new PersonalSkills(ctx)), 'qingclaw-skills: personal files')
}
