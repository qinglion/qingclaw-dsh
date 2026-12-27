/** QingClaw account surfaces composed from upstream slots: settings page, plan chip, composer notices and sidebar controls. */
import { HarnessError } from '@deepseek-ai/dsh-error'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-chat/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings-account/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type {} from '@qinglion/dsh-client-ui-qingclaw-platform/client'
import { AccountQuotaAction, type AccountQuotaActionInjected } from './AccountQuotaAction.tsx'
import { AccountQuotaBanner, AccountQuotaNotice, type AccountQuotaBannerInjected } from './AccountQuotaBanner.tsx'
import { AccountOnboardingPrompt, type AccountOnboardingPromptInjected } from './AccountOnboardingPrompt.tsx'
import { AccountSettingsSection, type AccountSettingsInjected } from './AccountSettingsSection.tsx'
import { AccountUsageAction, type AccountUsageActionInjected } from './AccountUsageAction.tsx'
import { MediaSettingsSection } from './MediaSettingsSection.tsx'
import { OcrSettings } from './OcrSettings.tsx'
import { PlanChip, type PlanChipInjected } from './PlanChip.tsx'
import { PlanExpiryBanner, type PlanExpiryBannerInjected } from './PlanExpiryBanner.tsx'
import { chatCreditMessages, de, en, es, fr, ja, pt, ru, zh, type AccountKey } from './locales.ts'
import { WorkPause, type WorkPauseInjected } from './WorkPause.tsx'
import { ConversationLedger, TurnLedger, type LedgerInjected } from './ConversationLedger.tsx'
import { getUsageHistory, getUsageSummary, USAGE_PAGE_SIZE } from '../usage.ts'
import { installSettingsLayout } from './SettingsLayout.ts'
import { UsageIcon, UsageSettings, type UsageInjected } from './UsageSettings.tsx'
import { createUsageSessions } from './usage-sessions.ts'
import { createLedgerStore } from './ledger-store.ts'
import { checkQuota } from './quota-status.ts'
import { continueWork } from './continue-work.ts'
import { createPauseVisibility, createQuotaStore } from './quota-store.ts'

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap { 'qingclaw.account': AccountKey }
}

const NS = 'qingclaw.account'
/** Services required by the account surfaces and their dictionary. */
export const inject = ['slots', 'locale', 'accountUi', 'remote', 'remote:account', 'qingclawPlatform', 'remoteAccess']

/**
 * Register the QingClaw account page and its credit surfaces.
 * @param ctx - client plugin context reading the account service.
 */
export function apply(ctx: Context): void {
  ctx.effect(() => ctx.locale.register(NS, { en, zh, ja, es, fr, de, ru, pt }), 'qingclaw-account: dictionaries')
  ctx.effect(() => ctx.locale.override('chat', chatCreditMessages), 'qingclaw-account: chat credit messages')
  const t = ctx.locale.bind(NS)
  const quota = createQuotaStore(ctx)
  const hooks = {
    account: { getSnapshot: () => quota.getSnapshot(), subscribe: (listener: () => void) => quota.subscribe(listener) },
  }
  void quota.refresh()
  const clientMetadata = () => ctx.accountUi.clientMetadata(ctx.locale.getSnapshot().active)
  const openTopUp = () => { ctx.qingclawPlatform.open('top-up', () => { void quota.refresh() }) }
  const openWebsite = () => { ctx.qingclawPlatform.open('usage', () => { void quota.refresh() }) }
  const openSettingsSection = installSettingsLayout(ctx)
  const openUsage = () => { if (!openSettingsSection('qingclaw-usage')) openWebsite() }
  const usageSessions = createUsageSessions({
    sessions: () => ctx.get('sessions')?.list,
    workspaces: () => ctx.get('workspaces')?.list,
    navigation: () => ctx.get('uiWorkspace'),
    refresh: id => ctx.get('sessions')?.refreshProjections(id),
    defaultWorkspace: () => t('workspace.defaultName'),
    watch(listener) {
      const locale = ctx.locale.subscribe(listener)
      const services = ctx.on('internal/service', (name) => {
        if (name === 'sessions' || name === 'workspaces' || name === 'uiWorkspace') listener()
      })
      return () => { locale(); services() }
    },
  })
  const withTitles = (load: typeof getUsageSummary): typeof getUsageSummary => async (query, signal) => {
    const report = await load(query, signal)
    if (!signal || signal.aborted) return report
    const ids = [
      query.sessionId ?? '',
      ...report.sessions.map(row => row.sessionId),
      ...report.orders.map(row => row.sessionId),
    ]
    usageSessions.prepare(ids, USAGE_PAGE_SIZE, signal)
    return report
  }
  const read = withTitles(getUsageSummary)
  const matchHistory: UsageInjected['matchHistory'] = async (period, signal) => {
    const view = await getUsageHistory(period, signal)
    return { ...view, read: withTitles(view.read) }
  }
  const receipts = createLedgerStore(async (session, turn) => {
    const result = await ctx.remote.account.getUsageLedger(session, turn, clientMetadata())
    return result.ok ? result.value : null
  })
  ctx.effect(() => ctx.on('account-ui/change', (_, reset) => {
    if (reset) {
      quota.reset()
      receipts.clear()
    }
    void quota.refresh()
  }), 'qingclaw-account: account stream')
  const ledger = (): LedgerInjected => ({
    hooks: { ...hooks, receipts }, watch: receipts.watch, refreshLedger: receipts.refresh, openUsage,
  })
  ctx.remoteAccess.whenAccess('account/getUsageLedger', function* () {
    yield receipts.clear
    yield ctx.slots.inject('conversation.session.header.actions', () => ctx.slots.register({
      name: 'conversation.session.header.actions', id: 'qingclaw-session-ledger', order: -20, locale: NS,
      inject: ledger,
    }, ConversationLedger))
    yield ctx.slots.inject('conversation.chat.turnTail', () => ctx.slots.register({
      name: 'conversation.chat.turnTail', id: 'qingclaw-turn-ledger', order: 100, locale: NS,
      inject: ledger,
    }, TurnLedger))
  })
  const openPricing = () => { ctx.qingclawPlatform.open('pricing', () => { void quota.refresh() }) }
  // The Desktop host shows the authorization page itself; a browser opens its own tab first,
  // so a popup blocker lets the tab through while the request is still in flight.
  const signIn = async (): Promise<void> => {
    const global = globalThis as typeof globalThis & {
      dshDesktop?: unknown
      __DSH_TRANSPORT__?: { streamBaseUrl?: string }
    }
    const onDesktop = global.dshDesktop !== undefined
    const transport = global.__DSH_TRANSPORT__
    const popup = onDesktop ? undefined : window.open('about:blank', '_blank', 'noopener,noreferrer')
    const result = await ctx.remote.account.startSignIn(
      clientMetadata(),
      onDesktop && transport?.streamBaseUrl !== undefined ? new URL(transport.streamBaseUrl).origin : window.location.origin,
      onDesktop ? 'desktop' : 'web',
    )
    if (!result.ok) { popup?.close(); throw new HarnessError('QingClaw sign-in did not start', 'QINGCLAW_SIGN_IN_FAILED') }
    const url = result.value.attempt?.authorizeUrl
    if (popup !== null && popup !== undefined && url !== undefined) popup.location.href = url
  }
  const signOut = async (): Promise<void> => {
    const result = await ctx.remote.account.signOut(clientMetadata())
    if (!result.ok) throw new HarnessError('QingClaw sign-out failed', 'QINGCLAW_SIGN_OUT_FAILED')
    await quota.refresh()
  }
  ctx.remoteAccess.whenAccess('account/watch', () => ctx.slots.inject('settings.section', () => ctx.slots.register({
    // The shipped account page owns this cell; this distribution renders its own page there.
    name: 'settings.section', id: 'account', order: -10, priority: -10, label: () => t('nav'), locale: NS,
    inject: (): AccountSettingsInjected => ({
      hooks, signIn, signOut, refresh: () => quota.refresh(), openTopUp, openUsage,
      // An unreadable answer asks before dropping the grant rather than interrupting silently.
      hasRunningTasks: async () => {
        const result = await ctx.remote.account.hasRunningAccountTasks()
        return result.ok ? result.value : true
      },
    }),
  }, AccountSettingsSection)))
  ctx.remoteAccess.whenAccess('account/watch', () => ctx.slots.inject('settings.section', () => ctx.slots.register({
    name: 'settings.section', id: 'qingclaw-media', order: 60, label: () => t('mediaNav'), locale: NS,
    inject: () => ({ hooks }),
  }, MediaSettingsSection)))
  ctx.remoteAccess.whenAccess('account/watch', () => ctx.slots.inject('settings.section', () => ctx.slots.register({
    name: 'settings.section', id: 'qingclaw-usage', order: -9, label: () => t('usageTitle'), locale: NS,
    inject: (): UsageInjected => ({
      hooks: { ...hooks, usageSessions }, openTopUp, openWebsite, refresh: quota.refresh, read, matchHistory,
      openAccount: () => { openSettingsSection('account') },
      openSession: usageSessions.openSession,
    }),
  }, UsageSettings)))
  ctx.slots.inject('settings.section.icon', () => ctx.slots.register({
    name: 'settings.section.icon', id: 'qingclaw-usage',
  }, UsageIcon))
  if ((globalThis as typeof globalThis & { dshDesktop?: unknown }).dshDesktop !== undefined) {
    ctx.remoteAccess.whenAccess('account/watch', () => ctx.slots.inject('settings.general.group.data.item', () => ctx.slots.register({
      name: 'settings.general.group.data.item', id: 'qingclaw-ocr', order: 90, locale: NS,
    }, OcrSettings)))
    // The first-run prompt completes when the desktop account grant is stored.
    ctx.slots.inject('settings.onboarding', () => ctx.slots.register({
      name: 'settings.onboarding', id: 'qingclaw-account-sign-in', order: -10, locale: NS,
      inject: (): AccountOnboardingPromptInjected => ({ hooks, signIn }),
    }, AccountOnboardingPrompt))
  }
  ctx.slots.inject('conversation.hero.options', () => ctx.slots.register({
    name: 'conversation.hero.options', id: 'qingclaw-account-plan', order: 10, locale: NS,
    inject: (): PlanChipInjected => ({ hooks, openPricing }),
  }, PlanChip))
  const pauses = createPauseVisibility()
  ctx.slots.inject('conversation.input.dock', () => ctx.slots.register({
    name: 'conversation.input.dock', id: 'qingclaw-account-quota', locale: NS,
    inject: (): AccountQuotaBannerInjected => ({ hooks: { ...hooks, pauses }, openTopUp }),
  }, AccountQuotaBanner))
  const controls = {
    showPause: pauses.showPause,
    openTopUp,
    refresh: async () => { await quota.refresh(); return quota.getSnapshot() },
    checkQuota,
    resume: continueWork,
  }
  for (const name of ['conversation.chat.turn-pause', 'conversation.chat.output-pause'] as const) {
    ctx.slots.inject(name, () => ctx.slots.register({
      name, priority: -10, locale: NS,
      select: owner => owner,
      inject: (): WorkPauseInjected => ({ hooks, controls }),
    }, WorkPause))
  }
  ctx.slots.inject('shell.quota-notice', () => ctx.slots.register({
    name: 'shell.quota-notice', priority: -10,
    select: owner => owner.code === 'ACCOUNT_QUOTA' ? owner.dismiss : null,
    inject: () => ({ refresh: quota.refresh }),
  }, AccountQuotaNotice))
  // The credit warning owns the composer bar; this notice yields while it shows.
  ctx.slots.inject('conversation.input.dock', () => ctx.slots.register({
    name: 'conversation.input.dock', id: 'qingclaw-account-plan-expiry', order: 30, locale: NS,
    inject: (): PlanExpiryBannerInjected => ({ hooks, openPricing }),
  }, PlanExpiryBanner))
  ctx.slots.inject('sidebar.footer.action', () => ctx.slots.register({
    name: 'sidebar.footer.action', id: 'qingclaw-account-quota', order: 10, locale: NS,
    inject: (): AccountQuotaActionInjected => ({ hooks, refresh: () => quota.refresh(), openUsage }),
  }, AccountQuotaAction))
  // The gift shortcut keeps the direct website offers and checkout path.
  ctx.slots.inject('sidebar.footer.action', () => ctx.slots.register({
    name: 'sidebar.footer.action', id: 'qingclaw-account-usage', order: 41, locale: NS,
    inject: (): AccountUsageActionInjected => ({ hooks, openUsage: openWebsite }),
  }, AccountUsageAction))
}
