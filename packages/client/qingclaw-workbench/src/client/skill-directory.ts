/** Shared names, search and Session-bound operations for the manager and the composer. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-api-session-controller/client'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { TextSearchIndex } from '@deepseek-ai/dsh-util-text-search'
import { useCallback, useEffect, useState } from 'react'
import type { SkillChange, SkillChangeResult, WorkbenchSkill } from '../types.ts'
import { NS, zh, type WorkbenchLocaleKey } from './locales.ts'

/** A directory binds to one conversation, even when navigation changes during a read. */
export interface SkillDirectory {
  list(manage: boolean, signal: AbortSignal): Promise<readonly WorkbenchSkill[]>
  change(change: SkillChange): Promise<SkillChangeResult>
  insert?: (name: string, prompt?: string) => boolean
}

/**
 * Bind both the file manager and draft actions to the selected conversation.
 * @param ctx - client context owning the workbench Remote.
 * @param sessionId - composer Session, or the main Session when the panel opens.
 * @returns narrow directory operations that never submit a message.
 */
export function skillDirectory(ctx: Context, sessionId?: SessionId): SkillDirectory {
  const selected = sessionId ?? Object.values(ctx.get('sessions')?.list.getSnapshot().byId ?? {})
    .find(row => (row.retainedBy.mainView ?? 0) > 0)?.id
  return {
    async list(manage, signal) {
      const result = await ctx.remote.qingclawWorkbench.listSkills(selected ?? null, manage, signal)
      if (!result.ok) throw result.error
      return result.value
    },
    async change(change) {
      const result = await ctx.remote.qingclawWorkbench.changeSkill(selected ?? null, change)
      return result.ok ? result.value : 'unavailable'
    },
    ...selected && {
      insert(name: string, prompt = '') {
        const binding = ctx.get('sessions')?.binding(selected)
        const input = binding?.ctx.get('conversation')?.input.for(binding.ctx)
        if (!input?.canInsertReferences() || !input.stageDraft(`/${name} ${prompt}`, [])) return false
        if (!sessionId) ctx.layout.selectPanel(null)
        input.focus()
        return true
      },
    },
  }
}

/** Alias identity includes the winning source so an override never inherits another skill's name.
 * @param skill - Host directory entry.
 * @returns stable preference key.
 */
export function aliasKey(skill: WorkbenchSkill): string {
  return 'qingclaw.skill.alias.v1.' + JSON.stringify([skill.source, skill.path, skill.name])
}

/**
 * Store a display-only label without editing the skill file.
 * @param skill - personal skill to rename.
 * @param alias - empty to restore its name.
 */
export function saveAlias(skill: WorkbenchSkill, alias: string): void {
  if (skill.builtin) return
  const label = alias.trim()
  if (label) window.localStorage.setItem(aliasKey(skill), label)
  else window.localStorage.removeItem(aliasKey(skill))
}

function aliasOf(skill: WorkbenchSkill): string {
  try {
    return window.localStorage.getItem(aliasKey(skill))?.trim() ?? ''
  } catch {
    // Browsing and invocation remain available when the browser denies preference reads.
    return ''
  }
}

/** A display name and its searchable backing row. */
export interface SkillRow extends WorkbenchSkill {
  readonly title: string
  readonly alias: string
  readonly summary: string
}

/**
 * Index visible labels alongside their original slash commands.
 * @param rows - registry winners or manager rows.
 * @param t - active workbench translator.
 * @returns a ranked index matching aliases, canonical names, descriptions and paths.
 */
export function skillIndex(rows: readonly WorkbenchSkill[], t: TranslateNS<typeof NS>): TextSearchIndex<SkillRow> {
  const items = rows.map((skill) => {
    const key = `builtin.${skill.name}` as WorkbenchLocaleKey
    const alias = skill.builtin ? '' : aliasOf(skill)
    const summaryKey = `summary.${skill.name}` as WorkbenchLocaleKey
    const title = skill.builtin && Object.hasOwn(zh, key) ? t(key) : alias || skill.name
    const summary = skill.builtin && Object.hasOwn(zh, summaryKey) ? t(summaryKey) : skill.description
    return { ...skill, title, alias, summary }
  })
  return new TextSearchIndex(items, row => ({
    fuzzy: [row.name, '/' + row.name, row.title], substring: [row.summary, row.description, row.path],
  }))
}

/**
 * Cancel superseded reads on dismissal, unmount, refresh or conversation change.
 * @param directory - bound skill commands.
 * @param view - requesting view, or null when closed.
 * @returns visible catalog state and a refresh action.
 */
export function useSkills(directory: SkillDirectory, view: 'manager' | 'picker' | null): {
  result: readonly WorkbenchSkill[] | 'failed' | undefined
  refresh: () => void
} {
  const [revision, refresh] = useState(0)
  const [result, setResult] = useState<readonly WorkbenchSkill[] | 'failed' | undefined>()
  useEffect(() => {
    setResult(undefined)
    if (!view) return
    const controller = new AbortController()
    void directory.list(view === 'manager', controller.signal).then((rows) => {
      if (!controller.signal.aborted) setResult(rows)
    }, () => {
      if (!controller.signal.aborted) setResult('failed')
    })
    return () => { controller.abort() }
  }, [directory, view, revision])
  const reload = useCallback(() => { refresh(value => value + 1) }, [])
  return { result, refresh: reload }
}
