/** Sidebar glyphs for the QingClaw plugin catalog and installed plugins. */

import { useState, type ReactNode } from 'react'
import { IconPluginPinwheelOutlineRegular, IconSparkleRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import css from './WorkbenchPanelIcon.module.css'

type PanelIconProps = PropsRuntime<'sidebar.panellist'> & { readonly iconUrl?: string }

/** Render the shared Plugins glyph for the catalog entry.
 * @param props - the sidebar's requested icon size.
 * @returns the catalog icon element.
 */
export function WorkbenchCatalogIcon({ size }: PropsRuntime<'sidebar.panellist'>): ReactNode {
  return <IconPluginPinwheelOutlineRegular size={size} />
}

/** Render the workbench logo declared by the catalog, or the Workbench sparkle when it has none. */
export function WorkbenchPanelIcon({ size, iconUrl }: PanelIconProps): ReactNode {
  const [failed, setFailed] = useState<string>()
  if (!iconUrl || failed === iconUrl) return <IconSparkleRegular size={size} />
  return <span className={css.frame} style={{ width: size, height: size }}>
    <img src={iconUrl} alt="" referrerPolicy="no-referrer" onError={() => { setFailed(iconUrl) }} />
  </span>
}

/** Bind one installed workbench's logo to the sidebar launcher registered for it. */
export function workbenchPanelIcon(iconUrl?: string): (props: PanelIconProps) => ReactNode {
  return props => <WorkbenchPanelIcon {...props} {...(iconUrl ? { iconUrl } : {})} />
}
