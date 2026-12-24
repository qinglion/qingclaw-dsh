/** Navigation controls in the settings shell's title slot. */
import { type ChangeEvent, type MouseEvent, useCallback, useLayoutEffect, useRef, useState } from 'react'
import {
  Button, closeTopModal, IconChevronLeftOutlineMedium, IconSearchOutlineRegular, Input, observeComposition,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { HostObservable, InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { TextSearchIndex } from '@deepseek-ai/dsh-util-text-search'
import { WithdrawOcrSample } from './OcrSettings.tsx'
import css from './SettingsLayout.module.css'

/** The sidebar exposes its mounted shell's action only for its own lifetime. */
export function SettingsLink({ attach }: { attach: () => () => void }) {
  useLayoutEffect(attach, [attach])
  return null
}

/** Settings search includes receipt withdrawal only while the desktop owner controls are mounted. */
export interface SettingsDirectory {
  readonly index: TextSearchIndex<{ id: string; label: string }>
  readonly withdrawal?: PropsLocale<'qingclaw.account'>['t']
}

/** Search action for receipts issued by older desktop versions. */
export const withdrawalId = 'qingclaw-withdraw-sample'

/** Localized section directory and the same navigation action as the usage shortcut. */
export interface SettingsHeaderInjected {
  readonly hooks: { readonly sections: HostObservable<SettingsDirectory> }
  readonly openSection: (id: string) => boolean
}

type HeaderProps = PropsRuntime<'settings.header'> & PropsLocale<'qingclaw.settings'> & InjectFace<SettingsHeaderInjected>

function goBack(event: MouseEvent<HTMLButtonElement>) {
  closeTopModal(event.currentTarget.ownerDocument)
}

/**
 * @param props - navigation, search and translated UI labels.
 * @returns controls for going back or finding a settings section by name.
 */
export function SettingsHeader({ openSection, useSections, t }: HeaderProps) {
  const [query, setQuery] = useState('')
  const search = useRef<HTMLInputElement>(null)
  const navigation = useRef<HTMLElement>(null)
  const composition = useRef<ReturnType<typeof observeComposition> | undefined>(undefined)
  useLayoutEffect(() => {
    if (!search.current) return
    const observer = observeComposition(search.current.ownerDocument)
    composition.current = observer
    return () => { observer.dispose() }
  }, [])
  const { index, withdrawal } = useSections(value => value)
  const [withdrawing, setWithdrawing] = useState(false)
  const closeWithdrawal = useCallback(() => { setWithdrawing(false) }, [])
  const results = query.trim() ? index.search(query) : undefined
  const clear = useCallback(() => {
    setQuery('')
    search.current?.focus()
  }, [])
  const select = useCallback((id: string) => {
    if (id === withdrawalId && withdrawal) {
      clear()
      setWithdrawing(true)
    } else if (openSection(id)) clear()
  }, [clear, openSection, withdrawal])
  const onSearch = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    setQuery(event.currentTarget.value)
  }, [])
  const onResult = useCallback((event: MouseEvent<HTMLButtonElement>) => {
    select(event.currentTarget.value)
  }, [select])

  // The upstream dialog references this slot for its accessible name. Keep it
  // constant when a search changes the input and the set of result buttons.
  return <div className={css.layout} role="group" aria-label={t('title')}
    onKeyDown={(event) => {
      if (!results || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey
        || composition.current?.guards(event.nativeEvent)) return
      if (event.key === 'Escape') {
        event.preventDefault()
        clear()
      } else if (event.key === 'Enter' && event.target === search.current && results[0]) {
        event.preventDefault()
        select(results[0].id)
      } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        const buttons = Array.from(navigation.current?.querySelectorAll('button') ?? [])
        const current = buttons.findIndex(button => button === event.target)
        if (current < 0 && event.target !== search.current) return
        event.preventDefault()
        const next = buttons[current + (event.key === 'ArrowDown' ? 1 : -1)] ?? search.current
        next?.focus()
      }
    }}>
    <Button className={css.back} icon={<IconChevronLeftOutlineMedium size={16} />}
      onClick={goBack}>{t('back')}</Button>
    <Input ref={search} className={css.search as string} type="search" icon={<IconSearchOutlineRegular size={16} />}
      aria-label={t('search')} placeholder={t('search')} value={query} onChange={onSearch} />
    {results && <nav ref={navigation} className={css.results} aria-label={t('search')}>
      {results.length === 0 && <span className={css.empty} role="status">{t('empty')}</span>}
      {results.map(row => <Button key={row.id} className={css.result}
        value={row.id} onClick={onResult}><span>{row.label}</span></Button>)}
    </nav>}
    {withdrawing && withdrawal && <WithdrawOcrSample t={withdrawal} close={closeWithdrawal} />}
  </div>
}
