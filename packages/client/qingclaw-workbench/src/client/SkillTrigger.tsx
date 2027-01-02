/** Searchable skill menu beside the QingClaw plugin picker. */
import { useCallback, useMemo, useState, type ReactElement } from 'react'
import { IconChevronDownOutlineRegular, IconSkillOutlineRegular, Menu } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { NS } from './locales.ts'
import { skillIndex, useSkills, type SkillDirectory } from './skill-directory.ts'
import css from './SkillTrigger.module.css'

/**
 * @param props - session-bound skill directory and locale.
 * @returns a composer control that inserts the canonical skill command.
 */
export function SkillTrigger({ directory, t }: PropsLocale<typeof NS> & { directory: SkillDirectory }): ReactElement {
  const [query, setQuery] = useState<string | null>(null)
  const [blocked, setBlocked] = useState(false)
  const open = query !== null
  const { result, refresh } = useSkills(directory, open ? 'picker' : null)
  const index = useMemo(() => result && result !== 'failed' ? skillIndex(result, t) : undefined, [result, t])
  const matches = index?.search(query ?? '') ?? []
  const items = matches.map(skill => ({
    id: skill.name,
    icon: <IconSkillOutlineRegular size={14} />,
    label: <span title={`/${skill.name} · ${skill.summary}`}>{skill.title}</span>,
  }))
  const close = useCallback(() => { setQuery(null); setBlocked(false) }, [])
  const choose = useCallback((name: string) => {
    if (result === 'failed') { refresh(); return }
    const skill = matches.find(row => row.name === name)
    if (skill && directory.insert?.(skill)) close()
    else setBlocked(true)
  }, [close, directory, matches, refresh, result])
  const empty = result === undefined ? t('skillsLoading') : t('skillEmpty')
  return <Menu className={css.root} listClassName={css.menu} portal side="top" selection="fill"
    autoFocus open={open} onClose={close} onSelect={choose} maxVisibleRows={8}
    items={result === 'failed' ? [{ id: 'retry', label: t('skillsFailed') }] : items}
    footer={blocked ? [{ id: 'blocked', type: 'label', text: t('skillBlocked') }] : []}
    search={{ label: t('skillSearch'), clearLabel: t('skillClear'), emptyMessage: empty,
      value: query ?? '', onChange: setQuery, skipAutoFocusOnTouch: true }}
    anchor={<button type="button" className={css.trigger} aria-haspopup="menu" aria-expanded={open}
      aria-label={t('skills')} title={t('skills')} onClick={() => { if (open) close(); else setQuery('') }}
      onKeyDown={(event) => {
        if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
        event.preventDefault()
        setQuery('')
      }}>
      <IconSkillOutlineRegular size={16} />
      <span className={css.label}>{t('skills')}</span>
      <span className={css.chevron}><IconChevronDownOutlineRegular size={10} /></span>
    </button>} />
}
