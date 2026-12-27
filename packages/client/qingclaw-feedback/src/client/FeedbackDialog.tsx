/** The feedback form owns a single draft and the exact local snapshot selected for it. */
import { randomUUID } from '@deepseek-ai/dsh-util-crypto'
import { type MouseEvent, useCallback, useEffect, useRef, useState } from 'react'
import { Button, Checkbox, Modal, useClipboardCopy } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { descriptionLimit, submissionSchema, type Diagnostics, type Submission } from '../feedback-protocol.ts'
import type { FeedbackDialogInjected } from './FeedbackDialogEntry.tsx'
import { ArchivePanel } from './ArchivePanel.tsx'
import type { FeedbackKey } from './locales.ts'
import qrCode from './assets/feedback-qrcode.webp'
import css from './FeedbackDialog.module.css'

type Props = Pick<FeedbackDialogInjected, 'close' | 'preview' | 'submit' | 'archive' | 'currentSession'> & {
  t: (key: FeedbackKey) => string
  exportDiagnostics?: (() => Promise<void>) | undefined
}
type Status = 'idle' | 'sending' | Awaited<ReturnType<Props['submit']>>
type Attachment = 'none' | 'loading' | 'unavailable' | Diagnostics

async function runExport(exportDiagnostics: () => Promise<void>): Promise<'idle' | 'failed'> {
  try {
    await exportDiagnostics()
    return 'idle'
  } catch {
    return 'failed'
  }
}

/**
 * @param props - Localized copy, Host operations and dismissal.
 * @returns The feedback form or a receipt after the website confirms the submission.
 */
export function FeedbackDialog({ close, t, preview, submit, exportDiagnostics, archive, currentSession }: Props) {
  const [exportStatus, setExportStatus] = useState<'idle' | 'pending' | 'failed'>('idle')
  const requestReport = useCallback(() => {
    if (!exportDiagnostics || exportStatus === 'pending') return
    setExportStatus('pending')
    void runExport(exportDiagnostics).then(setExportStatus)
  }, [exportDiagnostics, exportStatus])
  const [category, setCategory] = useState<Submission['category']>('bug')
  const [description, setDescription] = useState('')
  const [logs, setLogs] = useState<Attachment>('none')
  const [status, setStatus] = useState<Status>('idle')
  const [attempt, setAttempt] = useState<Submission>()
  const operation = useRef<AbortController | undefined>(undefined)
  useEffect(() => () => { operation.current?.abort() }, [])
  const sending = status === 'sending'
  const { copied, onCopy } = useClipboardCopy(attempt?.submission_id ?? '')

  const edited = useCallback(() => {
    setAttempt(undefined)
    setStatus('idle')
  }, [])

  const selectCategory = useCallback((event: MouseEvent<HTMLButtonElement>) => {
    const value = submissionSchema.shape.category.parse(event.currentTarget.value)
    if (value === category) return
    setCategory(value)
    edited()
  }, [category, edited])

  const attach = useCallback((checked: boolean) => {
    edited()
    operation.current?.abort()
    if (!checked) {
      setLogs('none')
      return
    }
    const controller = new AbortController()
    operation.current = controller
    setLogs('loading')
    void preview(AbortSignal.any([controller.signal, AbortSignal.timeout(5000)])).then((value) => {
      if (!controller.signal.aborted) setLogs(value ?? 'unavailable')
    })
  }, [edited, preview])

  async function send() {
    if (sending || logs === 'loading' || !description.trim()) return
    const draft = submissionSchema.safeParse(attempt ?? {
      submission_id: randomUUID(), category, description,
      ...(typeof logs === 'object' && { diagnostics: logs }),
    })
    if (!draft.success) { setStatus('invalid'); return }
    setAttempt(draft.data)
    const controller = new AbortController()
    operation.current = controller
    setStatus('sending')
    const result = await submit(draft.data, AbortSignal.any([controller.signal, AbortSignal.timeout(20_000)]))
    if (!controller.signal.aborted) setStatus(result)
  }

  return <Modal open title={t('entry')} closeLabel={t('close')} onClose={close}
    className={css.dialog ?? ''} contentClassName={css.content ?? ''}>
    {status === 'sent' && <div className={css.receipt} role="status">
      <strong>{t('sent')}</strong>
      <span>{t('reference')}</span>
      <code>{attempt?.submission_id}</code>
      <Button variant="outline" onClick={onCopy}>{t(copied ? 'copied' : 'copy')}</Button>
    </div>}
    {status !== 'sent' && <form className={css.form} onSubmit={(event) => { event.preventDefault(); void send() }}>
      <div className={css.categories} role="group" aria-label={t('category')}>
        {submissionSchema.shape.category.options.map(value => (
          <Button key={value} size="sm" variant={category === value ? 'primary' : 'outline'}
            disabled={sending} aria-pressed={value === category}
            value={value} onClick={selectCategory}>{t(value)}</Button>
        ))}
      </div>
      <textarea className={css.note} data-modal-autofocus aria-label={t('detail')} placeholder={t('placeholder')}
        disabled={sending} value={description} maxLength={descriptionLimit}
        onChange={(event) => { setDescription(event.target.value); edited() }} />
      <div className={css.attach}>
        <Checkbox checked={logs === 'loading' || typeof logs === 'object'} label={t('attach')}
          disabled={sending} onChange={attach} />
        <span className={css.count}>{description.length}/{descriptionLimit}</span>
      </div>
      {logs === 'loading' && <span role="status">{t('loading')}</span>}
      {logs === 'unavailable' && <span className={css.error} role="alert">{t('unavailable')}</span>}
      {typeof logs === 'object' && <details className={css.preview}>
        <summary>{t('preview')} ({logs.events.length}) · {logs.version} · {logs.platform} / {logs.arch}</summary>
        {logs.events.length === 0 && <p>{t('noEvents')}</p>}
        <pre>{JSON.stringify(logs, null, 2)}</pre>
      </details>}
      <p className={css.hint}>{t('privacy')}</p>
      {status !== 'idle' && status !== 'sending' && <span className={css.error} role="alert">{t(status)}</span>}
      <Button variant="primary" type="submit" disabled={sending || !description.trim() || logs === 'loading'}
        aria-busy={sending}>{t(sending ? 'sending' : 'submit')}</Button>
    </form>}
    {archive && currentSession && <ArchivePanel t={t} request={archive} currentSession={currentSession} />}
    <div className={css.contact}>
      <img className={css.qrCode} src={qrCode} alt={t('qrAlt')} draggable={false} />
      <div className={css.support}>
        <p className={css.hint}>{t('description')}</p>
        {exportDiagnostics && <>
          <Button variant="outline" className={css.exportButton} disabled={exportStatus === 'pending'}
            aria-busy={exportStatus === 'pending'} onClick={requestReport}>{t('exportDiagnostics')}</Button>
          {exportStatus === 'failed'
            ? <p className={css.error} role="alert">{t('exportFailed')}</p>
            : <p className={css.hint}>{t('exportHint')}</p>}
        </>}
      </div>
    </div>
  </Modal>
}
