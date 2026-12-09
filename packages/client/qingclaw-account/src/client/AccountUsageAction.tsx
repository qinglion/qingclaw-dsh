/** Sidebar footer shortcut opening the deployment's usage page without the credits menu. */
import { QINGCLAW_MARK_INK, Tooltip } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { HostObservable, InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { QuotaState } from './quota-store.ts'
import css from './AccountUsageAction.module.css'

/** Account facts and the usage command the shortcut reads. */
export interface AccountUsageActionInjected {
  /** Shared account facts; the shortcut shows only for a stored grant. */
  readonly hooks: { readonly account: HostObservable<QuotaState> }
  /** Show the deployment's usage page. */
  readonly openUsage: () => void
}

type AccountUsageActionProps = PropsRuntime<'sidebar.footer.action'>
  & PropsLocale<'qingclaw.account'>
  & InjectFace<AccountUsageActionInjected>

/**
 * Open the usage page in one click, next to the feedback control.
 * The gray box follows the footer icon color, so hover darkens it with its neighbors.
 * Its teal bow, stem and lid bar read like the renminbi sign while staying a gift box;
 * that teal group dims with the hover color instead of turning gray.
 * @param props - sidebar width, account facts, the usage command and localized copy.
 * @returns the offer shortcut, or null while signed out.
 */
export function AccountUsageAction({ wide, t, useAccount, openUsage }: AccountUsageActionProps) {
  const signedIn = useAccount(value => value.signedIn)
  if (!signedIn) return null
  const label = t('offerEntry')
  return <Tooltip label={label} side={wide ? 'top' : 'right'} portal>
    <button type="button" className={css.button} aria-label={label} onClick={() => { openUsage() }}>
      <svg width="17" height="17" viewBox="0 0 16 16" fill="none" strokeWidth="1.3"
        strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
        <g stroke="currentColor">
          <rect x="1.9" y="4.7" width="12.2" height="2.7" rx="1" />
          <path d="M2.7 7.4h10.6v5.5a1.3 1.3 0 0 1-1.3 1.3H4a1.3 1.3 0 0 1-1.3-1.3Z" />
        </g>
        <g className={css.accent} stroke={QINGCLAW_MARK_INK.teal}>
          <path d="M8 4.7C7.9 3.4 7.3 2.1 6.3 2.1c-.8 0-1.4.55-1.4 1.25 0 .9 1.15 1.35 3.1 1.35Zm0 0c.1-1.3.7-2.6 1.7-2.6.8 0 1.4.55 1.4 1.25 0 .9-1.15 1.35-3.1 1.35Z" />
          <path d="M8 4.7v9.5" />
          <path d="M4.5 7.4h7" />
        </g>
      </svg>
    </button>
  </Tooltip>
}
