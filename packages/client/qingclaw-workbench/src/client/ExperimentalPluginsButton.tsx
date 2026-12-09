/** Entry to experimental plugins when the plugin manager is available. */
import type { ReactNode } from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { NS } from './locales.ts'

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface SlotMap {
    /** Opens the experimental plugin list from the QingClaw catalog header. */
    'qingclaw.workbench.experimental': { kind: 'single'; scope: 'root'; owner: Record<never, never> }
  }
}

/** Display the entry to experimental plugins.
 * @param props - localized label and plugin manager navigation.
 * @returns the catalog header action.
 */
export function ExperimentalPluginsButton({ t, openExperimental }: PropsRuntime<'qingclaw.workbench.experimental'>
  & PropsLocale<typeof NS> & { openExperimental: () => void }): ReactNode {
  return <Button variant="outline" size="sm" onClick={openExperimental}>{t('experimentalPlugins')}</Button>
}
