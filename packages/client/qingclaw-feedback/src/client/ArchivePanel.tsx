/** Complete session exports have a separate disclosure, authorization and stop control. */
import { useCallback, useEffect, useRef, useState } from 'react'
import { Button, Checkbox } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { ArchiveCommand, ArchiveView } from '../feedback-protocol.ts'
import type { archiveRequest } from './feedback-request.ts'
import type { FeedbackKey } from './locales.ts'
import css from './FeedbackDialog.module.css'

type Props = {
  t: (key: FeedbackKey) => string
  request: typeof archiveRequest
  currentSession: () => string | undefined
}

/**
 * @param props - Active session lookup, translated copy and owner-only Host transport.
 * @returns One disclosure panel. Changing the selected session never transfers consent.
 */
export function ArchivePanel({ t, request, currentSession }: Props) {
  const [id] = useState(currentSession)
  const [consent, setConsent] = useState(false)
  const [view, setView] = useState<ArchiveView>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<'signIn' | 'archiveError'>()
  const operation = useRef<AbortController | undefined>(undefined)
  const update = useCallback(async (command: ArchiveCommand) => {
    operation.current?.abort()
    if (command.action === 'start' && currentSession() !== command.session_id) {
      setError('archiveError')
      setConsent(false)
      return
    }
    const controller = new AbortController()
    operation.current = controller
    if (command.action !== 'status') setBusy(true)
    const result = await request(command, controller.signal)
    if (controller.signal.aborted) return
    setBusy(false)
    if (typeof result === 'string') { setError(result); return }
    setError(undefined)
    setConsent(false)
    setView(result)
  }, [currentSession, request])
  useEffect(() => {
    void update({ action: 'status' })
    return () => { operation.current?.abort() }
  }, [update])
  useEffect(() => {
    if (!view || view.state === 'inactive' || busy || error) return
    const timer = setTimeout(() => { void update({ action: 'status' }) }, view.state === 'uploading' ? 1200 : 8000)
    return () => { clearTimeout(timer) }
  }, [busy, error, update, view])

  const active = view && view.state !== 'inactive' ? view : undefined
  const stop = useCallback(() => {
    if (active) void update({ action: 'stop', ref: active.ref })
  }, [active, update])
  const start = useCallback(() => {
    if (id && consent) void update({ action: 'start', session_id: id, consent: 'session-v1' })
  }, [consent, id, update])
  const refresh = useCallback(() => { void update({ action: 'status' }) }, [update])
  if (!id && !active) return null
  const archiveLocation = active?.session_id === id ? 'archiveCurrent' : 'archiveOther'
  return <section className={css.archive} aria-label={t('archiveTitle')}>
    <strong>{t('archiveTitle')}</strong>
    {active ? <>
      <p role="status" className={css.hint}>{t(active.state)} {active.receipt}</p>
      <p className={css.hint}>{t(archiveLocation)}</p>
      <Button variant="outline" disabled={busy} onClick={stop}>{t('archiveStop')}</Button>
    </> : id && <>
      <p className={css.hint}>{t('archiveDisclosure')}</p>
      <Checkbox checked={consent} disabled={busy || !view} label={t('archiveConsent')} onChange={setConsent} />
      <Button variant="outline" disabled={busy || !consent || !view} onClick={start}>{t('archiveStart')}</Button>
    </>}
    {error && <>
      <span role="alert" className={css.error}>{t(error)}</span>
      <Button variant="outline" onClick={refresh}>{t('archiveRefresh')}</Button>
    </>}
  </section>
}
