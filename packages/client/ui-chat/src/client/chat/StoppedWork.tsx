import type { ChatNodeOwnerProps, ChatViewSlotProps } from '../contract/slots.ts'
import type { TurnProgress } from '../conversation-nodes/turn-progress.ts'
import css from './StoppedWork.module.css'

/**
 * @param props - Public work from the stopped turn and its original session's file opener.
 * @returns Results that remain in the transcript even after the credit controls disappear.
 */
export function StoppedWork({ progress, openFile, t }: {
  progress: TurnProgress
  openFile: ChatNodeOwnerProps['openFile']
  t: ChatViewSlotProps['t']
}) {
  const { partialText, files, fileCount, olderFiles, lastDone, next, remaining, notStarted, unknown, failed } = progress
  if (!partialText && !fileCount && !lastDone && !next && !notStarted && !unknown && !failed) return null
  const file = (path: string) => (
    <button key={path} className={css.file} type="button" title={path} onClick={() => { openFile(path) }}>
      {path.split(/[\\/]/).at(-1)}
    </button>
  )
  return (
    <div className={css.work} data-stopped-work>
      {partialText && <div>
        <div className={css.label}>{t('message.work.partial')}</div>
        <div className={css.text}>{partialText}</div>
      </div>}
      {fileCount > 0 && <div>
        <div className={css.label}>{t('message.work.files', { count: fileCount })}</div>
        <div className={css.files}>{files.map(file)}</div>
        {olderFiles && <details>
          <summary className={css.more}>{t('message.work.moreFiles', { count: olderFiles.length })}</summary>
          <div className={css.files}>{olderFiles.map(file)}</div>
        </details>}
      </div>}
      {lastDone && <div><span className={css.label}>{t('message.work.done')}</span> {lastDone}</div>}
      {next && <div><span className={css.label}>{t('message.work.next')}</span> {next}</div>}
      {remaining && <details>
        <summary className={css.more}>{t('message.work.remaining', { count: remaining.length })}</summary>
        <ul>{remaining.map((item, index) => <li key={index}>{item}</li>)}</ul>
      </details>}
      {failed && <div>{t('message.work.failed', { count: failed })}</div>}
      {notStarted && <div>{t('message.work.notStarted', { count: notStarted })}</div>}
      {unknown && <div>{t('message.work.unknown', { count: unknown })}</div>}
    </div>
  )
}
