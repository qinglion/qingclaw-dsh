/** Extend the settings shell without taking ownership of its modal or shortcut. */
import type { Context } from '@deepseek-ai/cordis'
import { resolveSlotLabel } from '@deepseek-ai/dsh-client-ui-slots/client'
import { TextSearchIndex } from '@deepseek-ai/dsh-util-text-search'
import { settingsMessages } from './SettingsLayoutLocale.ts'
import { DesktopPreventSleepSource, type DesktopPreventSleepBridge } from './desktop-prevent-sleep-source.ts'
import { PreventSleepRow, type PreventSleepRowInjected } from './PreventSleepRow.tsx'
import { SettingsHeader, SettingsLink, withdrawalId, type SettingsDirectory, type SettingsHeaderInjected } from './SettingsLayoutHeader.tsx'

const NS = 'qingclaw.settings'

/** Rebuild only when a plugin changes a section or the active language changes. */
function sectionIndex(ctx: Context): SettingsHeaderInjected['hooks']['sections'] {
  const t = ctx.locale.bind(NS)
  let current: SettingsDirectory | undefined
  let version = -1
  let dataVersion = -1
  let revision = -1
  return {
    getSnapshot() {
      const nextVersion = ctx.slots.getVersion('settings.section')
      const nextDataVersion = ctx.slots.getVersion('settings.general.group.data.item')
      const nextRevision = ctx.locale.getSnapshot().revision
      if (current === undefined || version !== nextVersion || dataVersion !== nextDataVersion || revision !== nextRevision) {
        const keywords = new Map([
          ['qingclaw-usage', [t('usageKeywords')]],
          ['account', [t('accountKeywords')]],
        ])
        const rows = ctx.slots.entriesOfSlot('settings.section')
          .map(({ options }) => ({ id: options.id ?? '', label: resolveSlotLabel(options.label) ?? '', order: options.order ?? 0 }))
          .filter(row => row.id && row.label)
          .sort((a, b) => a.order - b.order)
        const owner = ctx.slots.entriesOfSlot('settings.general.group.data.item').some(row => row.options.id === 'qingclaw-ocr')
        const account = owner ? ctx.locale.bind('qingclaw.account') : undefined
        if (account) {
          keywords.set('general', [account('ocrDiagnostics')])
          // Keep old receipts usable without putting sample tools back in General.
          rows.push({ id: withdrawalId, label: account('ocrPrevious'), order: rows.length })
          keywords.set(withdrawalId, [account('ocrWithdraw')])
        }
        const index = new TextSearchIndex(rows, row => ({
          fuzzy: row.id === withdrawalId ? [row.label] : [row.label, row.id],
          substring: keywords.get(row.id) ?? [],
        }))
        current = { index, ...(account && { withdrawal: account }) }
        version = nextVersion
        dataVersion = nextDataVersion
        revision = nextRevision
      }
      return current
    },
    subscribe(listener) {
      const offSections = ctx.slots.subscribe('settings.section', listener)
      const offData = ctx.slots.subscribe('settings.general.group.data.item', listener)
      const offLocale = ctx.locale.subscribe(listener)
      return () => { offSections(); offData(); offLocale() }
    },
  }
}

/**
 * Share the root settings store via the renderer so sidebar and conversation links open
 * the same mounted shell as the native settings shortcut. Never create a separate instance.
 * @param ctx - account plugin context.
 * @returns false when the shell or section is unavailable, allowing the website fallback.
 */
export function installSettingsLayout(ctx: Context): (id: string) => boolean {
  ctx.effect(() => ctx.locale.register(NS, settingsMessages), 'qingclaw-account: settings navigation')
  const desktop = (globalThis as typeof globalThis & {
    dshDesktop?: { protocolVersion: number; preventSleep?: DesktopPreventSleepBridge }
  }).dshDesktop
  if (desktop?.protocolVersion === 1 && desktop.preventSleep !== undefined) {
    const sleep = new DesktopPreventSleepSource(desktop.preventSleep)
    ctx.effect(() => () => { sleep.dispose() }, 'qingclaw-account: desktop sleep preference')
    ctx.slots.inject('settings.general.item', () => ctx.slots.register({
      name: 'settings.general.item', id: 'qingclaw-prevent-sleep', order: 20, locale: NS,
      inject: (): PreventSleepRowInjected => ({
        hooks: { preventSleep: sleep.store },
        request: (enabled) => { void sleep.request(enabled) },
      }),
    }, PreventSleepRow))
  }
  const sections = sectionIndex(ctx)
  let open: ((id: string) => void) | undefined
  const openSection = (id: string): boolean => {
    if (!open || !ctx.slots.entriesOfSlot('settings.section').some(entry => entry.options.id === id)) return false
    open(id)
    return true
  }

  ctx.slots.inject('settings.header', function* () {
    const store = ctx.slots.entriesOfSlot('sidebar.settings')[0]?.store
    if (!store || typeof store === 'function') return
    const commands: unknown = store.spec.actions
    if (!commands || typeof commands !== 'object' || !('openSection' in commands) || typeof commands.openSection !== 'function') return
    // This zero-UI contribution mounts with the launcher in both sidebar widths.
    yield ctx.slots.inject('sidebar.footer.action', () => ctx.slots.register({
      name: 'sidebar.footer.action', id: 'qingclaw-settings-link', store,
      inject: actions => ({
        attach: () => {
          open = actions.openSection
          return () => { if (open === actions.openSection) open = undefined }
        },
      }),
    }, SettingsLink))
    yield ctx.slots.register({
      name: 'settings.header', priority: -10, locale: NS,
      inject: (): SettingsHeaderInjected => ({ hooks: { sections }, openSection }),
    }, SettingsHeader)
  })
  return openSection
}
