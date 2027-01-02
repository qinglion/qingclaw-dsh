/** A skill visible to the user. The invocation name never includes its display alias. */
export interface WorkbenchSkill {
  readonly name: string
  readonly description: string
  readonly path?: string
  readonly source: string
  readonly builtin: boolean
  readonly managed: boolean
  readonly enabled: boolean
}

/** Only Host-discovered personal files are eligible for lifecycle changes. */
export type SkillChange =
  | { readonly action: 'import'; readonly content: string }
  | { readonly action: 'enable' | 'disable' | 'remove'; readonly name: string; readonly path: string; readonly enabled: boolean }

/** Stable results for the personal skill editor. */
export type SkillChangeResult = 'done' | 'invalid' | 'conflict' | 'unavailable'
