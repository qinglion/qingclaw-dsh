/** Shell-overlay projection of the shared feedback dialog. */
import type { HostObservable, InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { archiveRequest, createPreview, sendFeedback } from './feedback-request.ts'
import { FeedbackDialog } from './FeedbackDialog.tsx'

/** Visibility source and the dialog's close command, supplied by the plugin's apply closure. */
export interface FeedbackDialogInjected {
  hooks: { dialog: HostObservable<{ open: boolean }> }
  close: () => void
  /** Start a main-process export on supported desktop builds. */
  exportDiagnostics?: () => Promise<void>
  preview: ReturnType<typeof createPreview>
  submit: typeof sendFeedback
  archive?: typeof archiveRequest | undefined
  currentSession?: (() => string | undefined) | undefined
}

/** Composed props of the feedback dialog overlay. */
export type FeedbackDialogEntryProps = PropsRuntime<'shell.overlay'> & PropsLocale<'qingclaw.feedback'> & InjectFace<FeedbackDialogInjected>

/**
 * @param props - dialog visibility, the close command, and localized copy.
 * @returns the dialog while open; the overlay renders nothing otherwise.
 */
export function FeedbackDialogEntry({
  useDialog, close, t, preview, submit, exportDiagnostics, archive, currentSession,
}: FeedbackDialogEntryProps) {
  const { open } = useDialog(value => value)
  if (!open) return null
  return <FeedbackDialog close={close} t={t} preview={preview} submit={submit}
    archive={archive} currentSession={currentSession} exportDiagnostics={exportDiagnostics} />
}
