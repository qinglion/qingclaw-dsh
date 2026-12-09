/** Entry to experimental plugins when the plugin manager is available. */
import type { ReactNode } from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { NS } from './locales.ts'
import css from './WorkbenchPage.module.css'

/** Display the entry to experimental plugins.
 * @param props - localized label and plugin manager navigation.
 * @returns the catalog header action.
 */
export function ExperimentalPluginsButton({ t, openExperimental }: PropsRuntime<'qingclaw.workbench.experimental'>
  & PropsLocale<typeof NS> & { openExperimental: () => void }): ReactNode {
  return <Button className={css.experimentalButton} variant="outline" size="sm" onClick={openExperimental}>
    {t('experimentalPlugins')}
  </Button>
}
