/** QingClaw account settings page: identity, plan and credits for the signed-in website account. */
import { useCallback, useState } from 'react'
import type { HostObservable, InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { formatCredits } from './formatCredits.ts'
import type { QuotaState } from './quota-store.ts'
import css from './AccountSettingsSection.module.css'

/** Plan tier a profile displays; an inactive paid plan reads as the free tier. */
type PlanTier = 'free' | 'pro' | 'team'

/** Operations and facts the account page reads. */
export interface AccountSettingsInjected {
  /** Shared quota facts. */
  readonly hooks: { readonly account: HostObservable<QuotaState> }
  /** Start the website sign-in flow. */
  readonly signIn: () => Promise<void>
  /** Sign the stored grant out. */
  readonly signOut: () => Promise<void>
  /** Read the account again. */
  readonly refresh: () => Promise<void>
  /** Show the deployment's top-up page. */
  readonly openTopUp: () => void
  /** Show the deployment's usage page. */
  readonly openUsage: () => void
  /** Whether signing out would interrupt running account tasks. */
  readonly hasRunningTasks: () => Promise<boolean>
}

type AccountSettingsProps = PropsRuntime<'settings.section'>
  & PropsLocale<'qingclaw.account'>
  & InjectFace<AccountSettingsInjected>

/**
 * Resolve the tier a profile displays.
 * @param plan - plan the deployment reported, when any.
 * @param active - whether a paid subscription is still active.
 * @returns the tier to display, or undefined when the deployment supplies no plan.
 */
export function planTier(plan: string | null | undefined, active: boolean | null | undefined): PlanTier | undefined {
  if (plan !== 'free' && plan !== 'pro' && plan !== 'team') return undefined
  if (plan !== 'free' && active === false) return 'free'
  return plan
}

/**
 * @param props - quota facts, account operations and localized copy.
 * @returns the QingClaw account page.
 */
export function AccountSettingsSection({
  useAccount, signIn, signOut, refresh, openTopUp, openUsage, hasRunningTasks, t,
}: AccountSettingsProps) {
  const [confirming, setConfirming] = useState(false)
  const state = useAccount(value => value)
  const profile = state.profile
  const startSignIn = useCallback(() => { void signIn().catch(() => undefined) }, [signIn])
  const refreshAccount = useCallback(() => { void refresh().catch(() => undefined) }, [refresh])
  const cancelSignOut = useCallback(() => { setConfirming(false) }, [])
  const confirmSignOut = useCallback(() => {
    setConfirming(false)
    void signOut().catch(() => undefined)
  }, [signOut])
  const requestSignOut = useCallback((): void => {
    void hasRunningTasks().then((running) => {
      if (!running) return signOut()
      setConfirming(true)
    }).catch(() => { setConfirming(true) })
  }, [hasRunningTasks, signOut])
  if (!state.signedIn || profile === undefined) {
    return <section className={css.page}>
      <h2 className={css.heading}>{t('signedOutTitle')}</h2>
      <p className={css.hint}>{t('signedOutHint')}</p>
      <div className={css.actions}>
        <Button variant="primary" onClick={startSignIn}>{t('signIn')}</Button>
      </div>
    </section>
  }
  const tier = planTier(profile.plan, profile.subscriptionActive)
  // Only a paid tier that Platform dated can show an end date; the free tier never expires.
  const endsAt = tier !== undefined && tier !== 'free' && profile.subscriptionEndsAt
    ? profile.subscriptionEndsAt.slice(0, 10)
    : undefined
  const unknown = t('quotaUnknown')
  return <section className={css.page}>
    <header className={css.identity}>
      {profile.avatarUrl ? <img className={css.avatar} src={profile.avatarUrl} alt="" /> : null}
      <div className={css.names}>
        <span className={css.name}>{profile.name ?? profile.contact ?? t('nav')}</span>
        {tier === undefined ? null
          : <span className={css.plan} data-tier={tier}>{t(tier === 'pro' ? 'planPro' : tier === 'team' ? 'planTeam' : 'planFree')}</span>}
        {endsAt === undefined ? null : <span className={css.expiry}>{t('planEndsAt', { date: endsAt })}</span>}
      </div>
    </header>
    <dl className={css.metrics}>
      <div><dt>{t('quotaRemaining')}</dt><dd>{profile.quotaRemaining == null ? unknown : formatCredits(profile.quotaRemaining)}</dd></div>
      <div><dt>{t('quotaTotal')}</dt><dd>{profile.quotaTotal == null ? unknown : formatCredits(profile.quotaTotal)}</dd></div>
    </dl>
    {profile.trialTokens || profile.topupTokens
      ? <dl className={css.details}>
        {profile.trialTokens ? <div><dt>{t('quotaTrial')}</dt><dd>{formatCredits(profile.trialTokens)}</dd></div> : null}
        {profile.topupTokens ? <div><dt>{t('quotaPurchased')}</dt><dd>{formatCredits(profile.topupTokens)}</dd></div> : null}
      </dl>
      : null}
    <div className={css.actions}>
      <Button variant="primary" onClick={openTopUp}>{t('topUp')}</Button>
      <Button variant="outline" onClick={openUsage}>{t('quotaManage')}</Button>
      <Button variant="outline" onClick={refreshAccount}>{t('refresh')}</Button>
      {confirming
        ? <>
          <span className={css.confirm}>{t('signOutConfirm')}</span>
          <Button variant="outline" onClick={confirmSignOut}>{t('signOutConfirmAction')}</Button>
          <Button variant="outline" onClick={cancelSignOut}>{t('cancel')}</Button>
        </>
        : <Button variant="outline" onClick={requestSignOut}>{t('signOut')}</Button>}
    </div>
  </section>
}
