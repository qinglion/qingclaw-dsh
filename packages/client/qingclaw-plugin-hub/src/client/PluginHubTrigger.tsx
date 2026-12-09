/**
 * PluginHubTrigger: the composer tool row's single 插件 entry. It collects the
 * rows registered through `ctx.qingclawPluginHub` into one anchored menu, so
 * installed platform plugins add entries here instead of one more icon beside
 * the permission chip.
 *
 * The entry renders nothing while no row is registered, which keeps a clean
 * install free of an empty collection. It reads as a chip with its glyph and
 * label while the composer row has room, and collapses to the glyph alone at
 * the row width where the neighbouring permission chip drops its own text.
 * Opening moves focus to the first row; Arrow keys, Home/End and Escape work
 * within the menu, a pointer press outside or a window resize closes it, and
 * the trigger keeps its own focus ring. The menu portals to the document body
 * because the docked composer clips overflow. Picking a row closes the menu
 * before the action runs, so an action that opens a panel or dialog owns the
 * next focus.
 */
import { useCallback, useEffect, useId, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactElement } from 'react'
import { createPortal } from 'react-dom'
import { MenuSurface } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { ComposedProps } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { PluginHubInjected } from './contract.ts'
import { PluginHubIcon } from './icons.tsx'
import { NS } from './locales.ts'
import css from './PluginHubTrigger.module.css'

/** Props of the composer entry: framework shares plus the hub's inject face and locale seat. */
export type PluginHubTriggerProps = ComposedProps<
  'conversation.input.left', string, never, undefined, PluginHubInjected, never, typeof NS
>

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
  const [open, setOpen] = useState(false)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const menuRef = useRef<HTMLDivElement | null>(null)
  const id = useId()
  const anchorStyle: CSSProperties & Record<'--dsh-plughub-anchor', string> = {
    '--dsh-plughub-anchor': `--dsh-plughub-${id.replaceAll(':', '')}`,
  }

  // A press anywhere else, or a viewport change that would unpin the card,
  // dismisses the menu without stealing focus from what the reader touched.
  useEffect(() => {
    if (!open) return
    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target as Node | null
      if (target !== null && (menuRef.current?.contains(target) === true || triggerRef.current?.contains(target) === true)) return
      setOpen(false)
    }
    const dismiss = (): void => { setOpen(false) }
    document.addEventListener('pointerdown', onPointerDown, true)
    window.addEventListener('resize', dismiss)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true)
      window.removeEventListener('resize', dismiss)
    }
  }, [open])

  // Opening places focus on the first row, so the menu is usable from the
  // keyboard without a second Tab.
  useEffect(() => {
    if (!open) return
    menuRef.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus()
  }, [open])

  const choose = (itemId: string): void => {
    setOpen(false)
    run(itemId)
  }

  const onTriggerKeyDown = (event: KeyboardEvent<HTMLButtonElement>): void => {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
    event.preventDefault()
    setOpen(true)
  }

  const onMenuKeyDown = useCallback((event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.key === 'Escape') {
      event.preventDefault()
      setOpen(false)
      triggerRef.current?.focus()
      return
    }
    if (event.key === 'Tab') {
      setOpen(false)
      return
    }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp' && event.key !== 'Home' && event.key !== 'End') return
    event.preventDefault()
    const rows = [...menuRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? []]
    if (rows.length === 0) return
    const current = rows.indexOf(document.activeElement as HTMLElement)
    const next = event.key === 'Home'
      ? 0
      : event.key === 'End'
        ? rows.length - 1
        : event.key === 'ArrowDown'
          ? (current + 1) % rows.length
          : (current - 1 + rows.length) % rows.length
    rows[next]?.focus()
  }, [])

  if (items.length === 0) return null

  return (
    <span className={css.root} style={anchorStyle}>
      <button
        ref={triggerRef}
        type="button"
        className={css.trigger}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={t('trigger.label')}
        title={t('trigger.label')}
        onClick={() => { setOpen(value => !value) }}
        onKeyDown={onTriggerKeyDown}
      >
        <span className={css.icon}><PluginHubIcon size={16} /></span>
        <span className={css.label}>{t('trigger.label')}</span>
        <span className={css.chevron}><Chevron /></span>
      </button>
      {open && items.length > 0 && createPortal(
        <MenuSurface ref={menuRef} className={css.menu} role="menu" aria-label={t('menu.title')} style={anchorStyle}
          onKeyDown={onMenuKeyDown}>
          <div className={css.header} aria-hidden="true">{t('menu.title')}</div>
          {items.map(item => (
            <button
              key={item.id}
              type="button"
              className={css.item}
              role="menuitem"
              tabIndex={-1}
              onClick={() => { choose(item.id) }}
            >
              {item.icon === undefined ? null : <span className={css.itemIcon}>{item.icon}</span>}
              <span className={css.itemText}>
                <span className={css.itemLabel}>{item.label()}</span>
                {item.description === undefined
                  ? null
                  : <span className={css.itemDescription}>{item.description()}</span>}
              </span>
            </button>
          ))}
        </MenuSurface>,
        document.body,
      )}
    </span>
  )
}
