/** Desktop-only sleep preference in General Settings. */
import { useCallback, useId } from 'react'
import { Button, Switch } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { DesktopPreventSleepSource } from './desktop-prevent-sleep-source.ts'
import css from './PreventSleepRow.module.css'

/** Shell observation and user action for the sleep preference. */
export interface PreventSleepRowInjected {
  hooks: { preventSleep: DesktopPreventSleepSource['store'] }
  request(enabled?: boolean): void
}

/**
 * Render the saved preference even when the operating system request fails.
 * @param props - Shell state, action and localized labels.
 * @returns One switch and recovery guidance for failed reads, writes and system requests.
 */
export function PreventSleepRow({ usePreventSleep, request, t }:
  PropsRuntime<'settings.general.item'> & PropsLocale<'qingclaw.settings'> & InjectFace<PreventSleepRowInjected>) {
  const description = useId()
  const { state, pending, unsaved } = usePreventSleep(value => value)
  const unreadable = state === undefined || state.error === 'read'
  let error = state?.error
  if (!pending && state === undefined) error = 'read'
  const failure = unsaved === undefined ? error : 'save'
  const retry = useCallback((): void => {
    if (unsaved !== undefined) request(unsaved)
    else if (state?.error === 'apply') request(state.enabled)
    else request()
  }, [request, state, unsaved])
  return <div className={css.row} aria-busy={pending}>
    <div>
      <div className={css.title}>{t('preventSleep.title')}</div>
      <div className={css.description} id={description}>{t('preventSleep.description')}</div>
      {failure && <div className={css.feedback}>
        <span role="alert">{t(`preventSleep.${failure}`)}</span>
        <Button size="sm" variant="outline" disabled={pending} onClick={retry}>{t('preventSleep.retry')}</Button>
      </div>}
    </div>
    <Switch label={t('preventSleep.title')} describedBy={description} checked={state?.enabled ?? false}
      disabled={pending || unreadable} onChange={request} />
  </div>
}
