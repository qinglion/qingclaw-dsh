/** QingClaw feedback control in the sidebar footer and the dialog it opens. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings-account/client'
import { createPreview } from './feedback-request.ts'
import { createFeedbackStore } from './feedback-store.ts'
import { FeedbackDialogEntry, type FeedbackDialogInjected } from './FeedbackDialogEntry.tsx'
import { FeedbackAction, type FeedbackActionInjected } from './FeedbackAction.tsx'
import { de, en, es, fr, ja, pt, ru, zh } from './locales.ts'

const NS = 'qingclaw.feedback'
/** Services required by the feedback control and its dialog. */
export const inject = ['slots', 'locale']

/** Occupy a sidebar footer cell and host the dialog above the shell. @param ctx - client plugin context. */
export function apply(ctx: Context): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en, ja, es, fr, de, ru, pt }), 'qingclaw-feedback: dictionaries')
  const dialog = createFeedbackStore()
  ctx.on('account-ui/change', (_, reset) => { if (reset) dialog.hide() })
  createPreview(ctx)
  const desktop = (globalThis as typeof globalThis & {
    dshDesktop?: { protocolVersion: number; exportDiagnostics?: () => Promise<void> }
  }).dshDesktop
  const exportDiagnostics = desktop?.protocolVersion === 1 && typeof desktop.exportDiagnostics === 'function'
    ? desktop.exportDiagnostics : undefined
  ctx.slots.inject('sidebar.footer.action', () => ctx.slots.register({
    name: 'sidebar.footer.action', id: 'qingclaw-feedback', order: 40, locale: NS,
    inject: (): FeedbackActionInjected => ({ showDialog: (restoreFocus) => { dialog.show(restoreFocus) } }),
  }, FeedbackAction))
  // The dialog lives in the frame overlay so navigating away cannot unmount it.
  ctx.slots.inject('shell.overlay', () => ctx.slots.register({
    name: 'shell.overlay', id: 'qingclaw-feedback', locale: NS,
    inject: (): FeedbackDialogInjected => ({
      hooks: { dialog: { getSnapshot: () => dialog.getSnapshot(), subscribe: listener => dialog.subscribe(listener) } },
      close: () => { dialog.hide() },
      ...(exportDiagnostics && { exportDiagnostics }),
    }),
  }, FeedbackDialogEntry))
}
