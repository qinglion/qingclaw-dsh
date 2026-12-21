/** Feedback QR code and optional native report export. */
import { useCallback, useState } from 'react'
import { Button, Modal } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { FeedbackKey } from './locales.ts'
import qrCode from './assets/feedback-qrcode.webp'
import css from './FeedbackDialog.module.css'

interface FeedbackDialogProps {
  close: () => void
  t: (key: FeedbackKey) => string
  exportDiagnostics: (() => Promise<void>) | undefined
}

async function runExport(exportDiagnostics: () => Promise<void>): Promise<'idle' | 'failed'> {
  try {
    await exportDiagnostics()
    return 'idle'
  } catch {
    return 'failed'
  }
}

/**
 * @param props - Localized feedback content, dismissal and the optional Desktop export command.
 * @returns The QR dialog. Desktop owns report selection, saving and result notifications.
 */
export function FeedbackDialog({ close, t, exportDiagnostics }: FeedbackDialogProps) {
  const [status, setStatus] = useState<'idle' | 'pending' | 'failed'>('idle')
  const requestReport = useCallback(() => {
    if (!exportDiagnostics || status === 'pending') return
    setStatus('pending')
    void runExport(exportDiagnostics).then(setStatus)
  }, [exportDiagnostics, status])

  return <Modal open title={t('entry')} closeLabel={t('close')} onClose={close}
    className={css.dialog ?? ''} contentClassName={css.content ?? ''}>
    <div className={css.body}>
      <img className={css.qrCode} src={qrCode} alt={t('qrAlt')} draggable={false} />
      <p className={css.hint}>{t('description')}</p>
      {exportDiagnostics && <div className={css.diagnostics}>
        <Button variant="outline" className={css.exportButton} disabled={status === 'pending'} aria-busy={status === 'pending'}
          onClick={requestReport}>{t('exportDiagnostics')}</Button>
        {status === 'failed'
          ? <p className={css.failure} role="alert">{t('exportFailed')}</p>
          : <p className={css.privacy}>{t('exportHint')}</p>}
      </div>}
    </div>
  </Modal>
}
