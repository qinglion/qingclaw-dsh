/** One composer entry for all registered QingClaw plugin actions. */
import { useCallback, useMemo, useState, type KeyboardEvent, type ReactElement } from 'react'
import { Menu, type MenuEntry } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { TextSearchIndex } from '@deepseek-ai/dsh-util-text-search'
import type { ComposedProps } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { PluginHubInjected, PluginHubItem } from './contract.ts'
import { PluginHubIcon } from './icons.tsx'
import { NS } from './locales.ts'
import css from './PluginHubTrigger.module.css'

/** Props of the composer entry: framework shares plus the hub's inject face and locale seat. */
export type PluginHubTriggerProps = ComposedProps<
  'conversation.input.left', string, never, undefined, PluginHubInjected, never, typeof NS
>

/** One screen of actions. Longer lists replace the heading with a pinned search field. */
const VISIBLE_ROWS = 8

/** Disclosure glyph for the chip's trailing seat. */
function Chevron(): ReactElement {
  return (
    <svg width="8" height="8" viewBox="0 0 8 8" fill="none" stroke="currentColor" strokeWidth="1.2"
      strokeLinecap="round" strokeLinejoin="round" aria-hidden focusable="false">
      <path d="M1.5 2.75 4 5.25l2.5-2.5" />
    </svg>
  )
}

/**
 * Render the 插件 trigger and, while open, its menu.
 * @param props - hub inject face (rows hook + dispatcher), standard session
 * share, and the `qingclaw.pluginHub` dictionary seat.
 * @returns the trigger, or null while no platform plugin contributes a row.
 */
export function PluginHubTrigger({ useItems, run, t }: PluginHubTriggerProps): ReactElement | null {
  const items = useItems(rows => rows)
  if (items.length === 0) return null
  return <PluginMenu items={items} run={run} t={t} />
}

/** Unmount with the last registration so a later install starts with a closed menu. */
function PluginMenu({ items, run, t }: Pick<PluginHubTriggerProps, 'run' | 't'> & {
  items: readonly PluginHubItem[]
}): ReactElement {
  const [query, setQuery] = useState<string | null>(null)
  const open = query !== null
  // Keep the field usable if a contributor unloads while the reader is typing.
  const searchable = open && (items.length > VISIBLE_ROWS || query.length > 0)
  const menu = useMemo(() => {
    if (!open) return { rows: [] }
    const rows = items.map(item => ({ id: item.id, label: item.label(), icon: item.icon }))
    if (searchable) return { rows, index: new TextSearchIndex(rows, row => ({ fuzzy: [row.label] })) }
    // Registrations cannot use an empty id.
    const heading: MenuEntry = { type: 'label', id: '', text: t('menu.title') }
    return { rows: [heading, ...rows] }
  }, [items, open, searchable, t])

  const close = useCallback(() => { setQuery(null) }, [])
  const choose = useCallback((id: string) => {
    close()
    run(id)
  }, [close, run])

  const onTriggerKeyDown = (event: KeyboardEvent<HTMLButtonElement>): void => {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
    event.preventDefault()
    setQuery('')
  }

  return (
    <Menu
      className={css.root}
      listClassName={css.menu}
      portal
      side="top"
      selection="fill"
      autoFocus
      open={open}
      onClose={close}
      onSelect={choose}
      items={menu.index?.search(query ?? '') ?? menu.rows}
      maxVisibleRows={searchable ? VISIBLE_ROWS : undefined}
      search={searchable ? {
        label: t('menu.search'),
        clearLabel: t('menu.clear'),
        emptyMessage: t('menu.empty'),
        value: query,
        onChange: setQuery,
        skipAutoFocusOnTouch: true,
      } : undefined}
      anchor={
        <button
          type="button"
          className={css.trigger}
          aria-haspopup="menu"
          aria-expanded={open}
          aria-label={t('trigger.label')}
          title={t('trigger.label')}
          onClick={() => { setQuery(open ? null : '') }}
          onKeyDown={onTriggerKeyDown}
        >
          <span className={css.icon}><PluginHubIcon size={16} /></span>
          <span className={css.label}>{t('trigger.label')}</span>
          <span className={css.chevron}><Chevron /></span>
        </button>
      }
    />
  )
}
