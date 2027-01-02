/** The built-in QingClaw workbench directory. */
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type ChangeEvent, type ReactNode } from 'react'
import {
  Button, IconCheckOutlineRegular, IconChevronDownOutlineRegular, IconCloseOutlineRegular, IconDownloadOutlineRegular,
  IconRightUpOutlineRegular, IconTrashOutlineRegular,
  Modal, PluginArtworkDefault, StateDot, Switch, Tag, IconRefreshOutlineRegular, IconSearchOutlineRegular, Input,
  IconPluginPinwheelOutlineRegular, IconSkillOutlineRegular,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { InjectFace, PropsLocale, PropsRenderSlots, PropsRuntime, TranslateNS, HostObservable } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type { LocaleSnapshot } from '@deepseek-ai/dsh-client-locale/client'
import type { NS, WorkbenchLocaleKey } from './locales.ts'
import type { WorkbenchPendingOperation } from '../types.ts'
import { compatibilityNoticeKey, workbenchFailureNotice, type WorkbenchPluginItem, type WorkbenchPluginStore } from './workbench-plugin-store.ts'
import { WorkbenchTabs } from './WorkbenchTabs.tsx'
import { SkillManager } from './SkillManager.tsx'
import type { SkillDirectory } from './skill-directory.ts'
import css from './WorkbenchPage.module.css'

export interface WorkbenchPageInjected {
  readonly pluginStore: WorkbenchPluginStore
  readonly directory: SkillDirectory
  /** Opens the native update prompt when running in the desktop application. */
  readonly openClientUpdate?: () => Promise<void>
  readonly hooks: { readonly locale: HostObservable<LocaleSnapshot> }
  /** Show the page where the professional licence is bought, for a listing this account cannot install yet. */
  readonly openSubscriptionPage: (onReturned?: () => void) => void
}

export type WorkbenchPageProps = PropsRuntime<'main'>
  & PropsLocale<typeof NS>
  & PropsRenderSlots<'qingclaw.workbench.experimental'>
  & InjectFace<WorkbenchPageInjected>

const tabIds = ['market', 'favorites', 'installed'] as const
type Tab = (typeof tabIds)[number]

interface ItemActions {
  item: WorkbenchPluginItem
  t: TranslateNS<typeof NS>
  installBlocked: boolean
  profileBusy: boolean
  onCancel: () => void
  onInstall: () => void
  onUpgrade: () => void
  onUpdate: () => void
  onClientUpdate?: (() => void) | undefined
  onUninstall: () => void
  onSetEnabled: (enabled: boolean) => void
  onFavorite: () => void
}

const installStages = ['preparing', 'running', 'applying'] as const

const transferNumber = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 })

function transferSize(bytes: number, t: TranslateNS<typeof NS>): string {
  if (bytes < 1024) return t('bytes', { value: bytes })
  if (bytes < 1024 * 1024) return t('kibibytes', { value: transferNumber.format(bytes / 1024) })
  return t('mebibytes', { value: transferNumber.format(bytes / (1024 * 1024)) })
}

function transferStats(download: NonNullable<WorkbenchPendingOperation['download']>, t: TranslateNS<typeof NS>): string {
  const { receivedBytes, totalBytes, bytesPerSecond } = download
  const size = [transferSize(receivedBytes, t)]
  if (totalBytes !== undefined) size.push(transferSize(totalBytes, t))
  const rate = bytesPerSecond ? t('transferRate', { value: transferSize(bytesPerSecond, t) }) : ''
  return [size.join(' / '), rate].filter(Boolean).join(' · ')
}

/** A known archive length measures network transfer only. Installation and activation keep their own stages. */
function WorkbenchProgress({ pending, t, name }: {
  pending: WorkbenchPendingOperation
  t: TranslateNS<typeof NS>
  name: string
}): ReactNode {
  if (pending.phase === 'queued' || pending.phase === 'cancelling') {
    return <span role="status" className={css.stageLabel}>{t(pending.phase)}</span>
  }
  if (pending.phase === 'running' && pending.download) {
    const { receivedBytes, totalBytes } = pending.download
    const stats = transferStats(pending.download, t)
    return <span className={css.progress}>
      <span role="status">{t('downloading')}</span>
      <span className={css.transfer}>{stats}</span>
      <progress aria-label={t('installProgress', { name })} aria-valuetext={stats}
        value={totalBytes === undefined ? undefined : receivedBytes} max={totalBytes} />
    </span>
  }
  const stage = installStages.indexOf(pending.phase)
  const runningKey = pending.kind === 'update' ? 'updating' : 'installing'
  const label = t(pending.phase === 'running' ? runningKey : pending.phase)
  return <span className={css.progress}>
    <span role="status">{label}</span>
    <span className={css.progressTrack} role="progressbar" aria-label={t('installProgress', { name })} aria-valuetext={label}>
      {installStages.map((phase, index) => <span key={phase} className={css.progressStep}
        data-complete={index < stage || undefined} data-current={index === stage || undefined} />)}
    </span>
  </span>
}

/** The one action a listing offers while this account holds no professional licence. */
function UpgradeAction({ t, onUpgrade }: Pick<ItemActions, 't' | 'onUpgrade'>): ReactNode {
  return <Button variant="primary" size="sm" onClick={onUpgrade} icon={<IconRightUpOutlineRegular size={14} />}>
    {t('upgrade')}
  </Button>
}

/** Only present a market requirement when the listing can replace or install a package. */
function acquisitionIssue(item: WorkbenchPluginItem) {
  return item.updateAvailable || item.installable ? item.candidateIncompatible : undefined
}

function WorkbenchCompatibility({ item, t }: Pick<ItemActions, 'item' | 't'>): ReactNode {
  const candidate = acquisitionIssue(item)
  const installed = item.incompatible
  const compatibleUpdate = item.updateAvailable && !candidate && item.engines !== undefined
  let installedNotice: ReactNode
  if (installed && installed.version !== candidate?.version) {
    const key = item.updateAvailable ? 'installedIncompatible' : compatibilityNoticeKey(installed)
    installedNotice = <p className={css.summary}>
      {compatibleUpdate ? t('updateInstalledPlugin', { ...installed, targetVersion: item.version }) : t(key, { ...installed })}
    </p>
  }
  return <>
    {installedNotice}
    {candidate && <p className={css.summary}>
      {t(compatibilityNoticeKey(candidate), { ...candidate })}
    </p>}
  </>
}

function managementProgress(pending: WorkbenchPluginItem['pending']) {
  if (pending?.kind === 'uninstall') return 'uninstalling'
  if (pending?.kind === 'toggle') return pending.targetEnabled ? 'applying' : 'disabling'
  return undefined
}

function WorkbenchActions({
  item, t, installBlocked, profileBusy, onCancel, onInstall, onUpgrade, onUpdate, onClientUpdate, onFavorite,
  inDetail = false,
}: ItemActions & { inDetail?: boolean }): ReactNode {
  const pending = item.pending
  const managing = managementProgress(pending)
  const favoriteLabel = t(item.favorite ? 'unfavorite' : 'favorite')
  const pendingInstall = pending !== undefined && (pending.kind === 'install' || pending.kind === 'update')
  const installed = item.installed && !item.installable && pending?.kind !== 'install'
  const blocked = !pendingInstall && acquisitionIssue(item)
  const needsClient = blocked ? blocked.clientTooOld : !item.updateAvailable && !item.installable && item.incompatible?.clientTooOld
  let action: ReactNode
  if (pendingInstall) {
    action = <div className={css.installActions}>
      <WorkbenchProgress pending={pending} t={t} name={item.title} />
      {pending.phase !== 'applying' && pending.phase !== 'cancelling' &&
        <Button size="sm" variant="ghost" aria-label={t('cancelOperation', { name: item.title })}
          onClick={onCancel}>{t('cancel')}</Button>}
    </div>
  } else if (managing) {
    if (!inDetail) action = <span className={css.installed} role="status"><StateDot state="ongoing" />{t(managing)}</span>
  } else if (needsClient) {
    action = onClientUpdate
      ? <Button variant="outline" size="sm" disabled={profileBusy} onClick={onClientUpdate}>{t('clientUpdate')}</Button>
      : <Tag tone="neutral">{t('clientUpdate')}</Tag>
  } else if (blocked) {
    action = <Tag tone="neutral">{t(installed && !item.incompatible ? 'updateIncompatible' : 'awaitingCompatibleRelease')}</Tag>
  } else if (item.upgradeRequired && (!installed || item.updateAvailable)) {
    action = <UpgradeAction t={t} onUpgrade={onUpgrade} />
  } else if (installed && item.updateAvailable) {
    action = <Button variant="primary" size="sm" disabled={installBlocked} onClick={onUpdate}
      icon={<IconDownloadOutlineRegular size={14} />}>
      {t('update', { version: item.version })}
    </Button>
  } else if (!installed) {
    const installKey = item.installed ? 'installOfficial' : 'install'
    const installLabel = t(item.installable ? installKey : 'offlineInstall')
    action = <Button variant="primary" size="sm" disabled={installBlocked || !item.installable} onClick={onInstall}
      icon={<IconDownloadOutlineRegular size={14} />}>
      {installLabel}
    </Button>
  }
  let status: ReactNode
  if (installed && !pending) {
    if (item.incompatible) {
      if (!needsClient && !blocked) {
        status = <Tag tone="neutral">{t(item.updateAvailable ? 'incompatible' : 'awaitingCompatibleRelease')}</Tag>
      }
    } else if (!item.enabled) {
      status = <Tag tone="neutral">{t('disabled')}</Tag>
    } else if (!item.updateAvailable || blocked) {
      status = <span className={css.installed} title={item.restartRequired ? t('restartApplies') : undefined}>
        <IconCheckOutlineRegular size={14} />
        {blocked && item.installedVersion ? t('installedVersion', { version: item.installedVersion }) : t('installed')}
      </span>
    }
  }
  return <div className={css.actions}>
    <button type="button" className={css.favorite} aria-label={favoriteLabel}
      aria-pressed={item.favorite} title={favoriteLabel} onClick={onFavorite}>
      <span className={css.star} aria-hidden="true">{item.favorite ? '★' : '☆'}</span>
      {t(item.favorite ? 'saved' : 'favorite')}
    </button>
    {action}
    {status}
  </div>
}

function WorkbenchPreview({ url, label, className }: { url: string; label: string; className: string | undefined }): ReactNode {
  const [failed, setFailed] = useState<string>()
  if (failed === url) return null
  return <div className={className}>
    <img src={url} alt={label} loading="lazy" referrerPolicy="no-referrer" onError={() => { setFailed(url) }} />
  </div>
}

function displayedVersion(item: WorkbenchPluginItem, t: TranslateNS<typeof NS>): string {
  if (item.preview) return t('previewVersion', { version: item.version })
  if (!item.installedVersion || !item.marketManaged || item.candidateIncompatible) return item.version
  if (item.pending?.kind === 'update' && item.updateAvailable) return `${item.installedVersion} → ${item.version}`
  return item.installedVersion
}

function WorkbenchCard({ onDetails, ...actions }: ItemActions & {
  onDetails: (id: string, button: HTMLButtonElement) => void
}): ReactNode {
  const { item, t } = actions
  const [failedIcon, setFailedIcon] = useState<string>()
  const cover = item.previewUrl ?? item.previews?.[0]
  return <article className={css.card} aria-label={item.title}>
    {cover && <WorkbenchPreview url={cover} label={t('preview', { name: item.title })} className={css.preview} />}
    <div className={css.cardBody}>
      <div className={css.cardHeading}>
        {item.iconUrl && failedIcon !== item.iconUrl && <img className={css.icon} src={item.iconUrl} alt="" loading="lazy"
          referrerPolicy="no-referrer" onError={() => { setFailedIcon(item.iconUrl) }} />}
        <h2><button type="button" className={css.cardLink} aria-label={t('viewDetails', { name: item.title })}
          onClick={(event) => { onDetails(item.id, event.currentTarget) }}>{item.title}</button></h2>
        {item.version && <span className={css.version}>{displayedVersion(item, t)}</span>}
      </div>
      {item.author && <span className={css.author}>{item.author}</span>}
      {item.description && <p className={css.description}>{item.description}</p>}
      {item.category && <span className={css.category}>{item.category}</span>}
      <WorkbenchActions {...actions} />
    </div>
  </article>
}

/** Horizontal, snap-scrolling screenshots; a click opens the image full size. */
function WorkbenchPreviews({ item, t }: { item: WorkbenchPluginItem; t: TranslateNS<typeof NS> }): ReactNode {
  const urls = item.previews?.length ? item.previews : item.previewUrl ? [item.previewUrl] : []
  const [expanded, setExpanded] = useState<string>()
  useEffect(() => {
    if (expanded === undefined) return
    const close = (event: KeyboardEvent): void => { if (event.key === 'Escape') setExpanded(undefined) }
    window.addEventListener('keydown', close)
    return () => { window.removeEventListener('keydown', close) }
  }, [expanded])
  if (!urls.length) return null
  return <>
    <div className={css.previewCarousel} aria-label={t('previews', { name: item.title })}>
      {urls.map(url => <button key={url} type="button" className={css.previewSlide}
        onClick={() => { setExpanded(url) }} aria-label={t('enlarge', { name: item.title })}>
        <img src={url} alt={t('preview', { name: item.title })} loading="lazy" referrerPolicy="no-referrer" />
      </button>)}
    </div>
    {expanded !== undefined && <div className={css.lightbox} role="dialog" aria-modal="true"
      aria-label={t('preview', { name: item.title })} onClick={() => { setExpanded(undefined) }}>
      <img className={css.lightboxImage} src={expanded} alt="" referrerPolicy="no-referrer"
        onClick={(event) => { event.stopPropagation() }} />
      <button type="button" className={css.lightboxClose} aria-label={t('close')}
        onClick={() => { setExpanded(undefined) }}>×</button>
    </div>}
  </>
}

function WorkbenchDetail({ item, t, actions, onBack }: {
  item: WorkbenchPluginItem
  t: TranslateNS<typeof NS>
  actions: ItemActions
  onBack: () => void
}): ReactNode {
  const heading = useRef<HTMLHeadingElement>(null)
  const titleId = useId()
  const progressId = useId()
  const removing = item.pending?.kind === 'uninstall'
  const toggling = item.pending?.kind === 'toggle'
  const progress = managementProgress(item.pending)
  // Uninstalling removes the workbench from the profile, so it asks for a second click first.
  const [confirming, setConfirming] = useState(false)
  const startUninstall = useCallback(() => { setConfirming(true) }, [])
  const cancelUninstall = useCallback(() => { setConfirming(false) }, [])
  const { onUninstall } = actions
  const confirmUninstall = useCallback(() => {
    setConfirming(false)
    onUninstall()
  }, [onUninstall])
  useLayoutEffect(() => { heading.current?.focus({ preventScroll: true }) }, [item.id])
  return <section className={css.detail} aria-labelledby={titleId}>
    <button type="button" className={css.back} onClick={onBack}>
      <IconChevronDownOutlineRegular size={14} aria-hidden="true" />{t('backToWorkbench')}
    </button>
    <header className={css.detailHeader}>
      <span className={css.detailIcon} aria-hidden="true">
        {item.iconUrl
          ? <img className={css.detailLogo} src={item.iconUrl} alt="" referrerPolicy="no-referrer" />
          : <PluginArtworkDefault size={42} />}
      </span>
      <div className={css.identity}>
        <div className={css.titleLine}>
          <h1 id={titleId} ref={heading} tabIndex={-1}>{item.title}</h1><Tag tone="neutral">{displayedVersion(item, t)}</Tag>
        </div>
        <span className={css.packageName}>{item.packageName}</span>
      </div>
      <WorkbenchActions {...actions} inDetail />
      <span id={progressId} className={css.progressAnnouncement} role="status">{progress && t(progress)}</span>
      {(item.marketManaged || removing) && <Button variant="outline" size="sm" className={css.danger}
        icon={removing ? <StateDot state="ongoing" size={13} /> : <IconTrashOutlineRegular size={13} />}
        disabled={actions.profileBusy} aria-describedby={removing ? progressId : undefined}
        aria-label={t('uninstallLabel', { name: item.title })} onClick={startUninstall}>
        {t('uninstall')}
      </Button>}
      {(item.toggleable || removing || toggling) && <span className={css.toggleControl}>
        <span className={css.toggleProgress}>{toggling && <StateDot state="ongoing" />}</span>
        <Switch checked={item.enabled} label={t('enableToggle', { name: item.title })}
          disabled={actions.profileBusy} describedBy={toggling ? progressId : undefined} onChange={actions.onSetEnabled} />
      </span>}
    </header>
    <WorkbenchCompatibility item={item} t={t} />
    {item.description && <p className={css.summary}>{item.description}</p>}
    <WorkbenchPreviews item={item} t={t} />
    {item.links?.length ? <section className={css.linksSection}>
      <h2>{t('relatedLinks')}</h2>
      <div className={css.links}>
        {item.links.map(link => <a key={link.url} className={css.linkCard} href={link.url}
          target="_blank" rel="noopener noreferrer">
          {link.image && <img className={css.linkImage} src={link.image} alt="" loading="lazy" referrerPolicy="no-referrer" />}
          <span className={css.linkTitle}>{link.title}</span>
        </a>)}
      </div>
    </section> : null}
    {confirming && <Modal open onClose={cancelUninstall}
      title={t('confirmUninstallTitle', { name: item.title })} closeLabel={t('close')}
      description={t('confirmUninstallDescription')}
      footer={<>
        <Button variant="outline" onClick={cancelUninstall}>{t('cancel')}</Button>
        <Button variant="primary" className={css.dangerButton} disabled={actions.profileBusy}
          onClick={confirmUninstall}>{t('uninstall')}</Button>
      </>} />}
  </section>
}

/** Keep the clock outside the live region so it doesn't announce every second. */
function UpdateElapsed({ startedAt, t }: { startedAt: number; t: TranslateNS<typeof NS> }): ReactNode {
  const [now, setNow] = useState(() => performance.now())
  useEffect(() => {
    const tick = setInterval(() => { setNow(performance.now()) }, 1000)
    return () => { clearInterval(tick) }
  }, [])
  const seconds = Math.max(0, Math.floor((now - startedAt) / 1000))
  const parts = [Math.floor(seconds / 60) % 60, seconds % 60]
  if (seconds >= 3600) parts.unshift(Math.floor(seconds / 3600))
  const time = parts.map(value => String(value).padStart(2, '0')).join(':')
  return <span role="timer">{t('updateElapsed', { time })}</span>
}

/** All installed updates belong to the profile, independent of the current tab and filters. */
function WorkbenchUpdates({ pluginStore, items, busy, t }: {
  pluginStore: WorkbenchPluginStore
  items: readonly WorkbenchPluginItem[]
  busy: boolean
  t: TranslateNS<typeof NS>
}): ReactNode {
  const previous = pluginStore.updateBatch()
  const dismiss = useCallback(() => { pluginStore.dismissUpdateBatch() }, [pluginStore])
  const running = previous && previous.completed < previous.targets.length
  const available = running || previous?.unconfirmed ? [] : pluginStore.availableUpdates()
  // Failed and cancelled releases can still be eligible. Only a different release supersedes their result.
  const superseded = previous && available.some(item =>
    !previous.targets.some(target => target.id === item.id && target.version === item.version))
  const batch = superseded ? undefined : previous
  const updates = batch?.targets ?? available
  const done = batch && !running
  const failed = batch?.failed ?? []
  const retryable = done && !batch.unconfirmed && failed.length > 0
  const selection = retryable ? pluginStore.availableUpdates(failed) : available
  const onUpdate = useCallback(() => {
    void pluginStore.updateAll(selection).catch(() => { pluginStore.notifyNotice('loadError') })
  }, [pluginStore, selection])
  if (!updates.length) return null
  const names = updates.map(item => item.title).join(' · ')
  const single = updates.length === 1 ? updates[0] : undefined
  const current = single && items.find(item => item.id === single.id)
  const active = items.find(item => item.pending?.kind === 'update' && item.pending.phase !== 'queued')
  const transfer = running && active?.pending?.phase === 'running' ? active.pending.download : undefined
  let heading = t('updateCount', { count: updates.length })
  let description = names
  if (single && !done) {
    const versions = [single.installedVersion, single.version].filter(Boolean).join(' → ')
    description = `${single.title} · ${versions}`
    if (running) {
      const phase = current?.pending?.phase
      heading = t(phase === 'running' ? 'installingUpdate' : phase ?? 'checkingVersion')
    }
  } else if (batch?.unconfirmed) {
    heading = t('operationInterrupted')
    description = failed.map(item => item.title).join(' · ')
  } else if (batch && single) {
    heading = t('updateDone', { count: 1 })
    if (batch.cancelled) heading = t('updateStopped')
    if (failed.length) heading = t('updateFailed', { names })
    const details = failed.length ? [] : [single.title]
    if (current?.installedVersion) details.push(t('installedVersion', { version: current.installedVersion }))
    if (batch.restartRequired) details.push(t('restartApplies'))
    description = details.join(' · ')
  } else if (batch && running) {
    heading = t('updateProgress')
    description = active?.title ?? t('preparing')
  } else if (batch) {
    heading = t('updateDone', { count: batch.completed - failed.length - batch.cancelled })
    const details = []
    if (failed.length) details.push(t('updateFailed', { names: failed.map(item => item.title).join(' · ') }))
    if (batch.cancelled) details.push(t('updateCancelled', { count: batch.cancelled }))
    if (batch.restartRequired) details.push(t('restartApplies'))
    description = details.join(' · ') || names
  }
  if (transfer && single) heading = t('downloading')
  const downloaded = transfer?.totalBytes === undefined ? undefined : transfer.receivedBytes
  return <div className={css.updateBar} data-partial={done && (failed.length > 0 || batch.cancelled > 0) || undefined}>
    <span className={css.updateIcon} aria-hidden="true">
      {done && !failed.length && !batch.cancelled ? <IconCheckOutlineRegular size={19} /> : <IconRefreshOutlineRegular size={19} />}
    </span>
    <div className={css.updateText} role="status" aria-atomic="true">
      <strong>{heading}</strong>
      {description && <span title={description} data-single={single ? true : undefined}>{description}</span>}
      {transfer && <span className={css.transfer} aria-live="off">{transferStats(transfer, t)}</span>}
    </div>
    {batch && running && <div className={css.updateMeter}>
      {single ? <>
        <progress aria-label={heading} max={transfer?.totalBytes} value={downloaded} />
        <UpdateElapsed startedAt={batch.startedAt} t={t} />
      </> : <>
        <progress max={updates.length} value={batch.completed} aria-label={heading} />
        <span>{batch.completed} / {updates.length}</span>
      </>}
    </div>}
    {(!batch || retryable) && selection.length > 0 && <Button variant="primary" size="sm" disabled={busy} onClick={onUpdate}
      icon={<IconDownloadOutlineRegular size={14} />}>{t(retryable ? 'retryFailed' : 'updateAll')}</Button>}
    {done && !batch.unconfirmed && <Button variant="ghost" size="sm" aria-label={t('close')} onClick={dismiss}
      icon={<IconCloseOutlineRegular size={15} />} />}
  </div>
}

/** Keep the current catalog visible during refresh and discard out-of-order responses. */
export function WorkbenchPage({ pluginStore, directory, openSubscriptionPage, openClientUpdate, renderSlot, t }: Pick<WorkbenchPageProps,
  'pluginStore' | 'directory' | 'openSubscriptionPage' | 'openClientUpdate' | 'renderSlot' | 't'>): ReactNode {
  const [items, setItems] = useState<readonly WorkbenchPluginItem[] | undefined>(() => {
    const cached = pluginStore.snapshot()
    return cached.length > 0 ? cached : undefined
  })
  const [loading, setLoading] = useState(true)
  /** The directory read failed; the market keeps its rows and offers a retry. */
  const [loadFailed, setLoadFailed] = useState(false)
  const [section, setSection] = useState<'plugins' | 'skills'>('plugins')
  const sections = useId()
  const [tab, setTab] = useState<Tab>('market')
  const [query, setQuery] = useState('')
  const [category, setCategory] = useState('')
  const [detailId, setDetailId] = useState<string>()
  const page = useRef<HTMLElement>(null)
  const changeSection = useCallback((next: 'plugins' | 'skills') => {
    if (page.current) page.current.scrollTop = 0
    setSection(next)
  }, [])
  const returnTo = useRef<{ button: HTMLButtonElement; scroll: number } | undefined>(undefined)
  const generation = useRef(0)
  const tabsId = useId()
  const reload = useCallback(async (manual = false) => {
    const request = ++generation.current
    const previous = manual && pluginStore.updateBatch()
    setLoading(true)
    setLoadFailed(false)
    try {
      const result = await pluginStore.load(true)
      if (request === generation.current) {
        setItems(result)
        if (previous && pluginStore.updateBatch() === previous) pluginStore.dismissUpdateBatch()
      }
    } catch {
      if (request === generation.current) setLoadFailed(true)
    } finally {
      if (request === generation.current) setLoading(false)
    }
  }, [pluginStore])

  const refresh = useCallback(() => { void reload() }, [reload])
  const manualRefresh = useCallback(() => { void reload(true) }, [reload])
  useEffect(() => {
    // Progress and settlement notifications re-project the store without another Host read.
    const unsubscribe = pluginStore.subscribe(() => { setItems(pluginStore.snapshot()) })
    // Switching back to this main panel remounts it. Revalidate the Host catalog on entry.
    refresh()
    return () => { generation.current++; unsubscribe() }
  }, [pluginStore, refresh])

  // An operation the registry refused reports through the floating notice, so the
  // cards keep their layout instead of pushing a banner into the grid.
  const act = async (action: () => void | Promise<void>, failure: WorkbenchLocaleKey, pluginName?: string) => {
    try {
      await action()
    } catch (error) {
      const [key, versions] = workbenchFailureNotice(error, failure)
      pluginStore.notifyNotice(key, versions, pluginName)
    }
  }

  const all = items ?? []
  const batch = pluginStore.updateBatch()
  const updating = batch !== undefined && batch.completed < batch.targets.length
  const profileBusy = updating || all.some(item => item.pending !== undefined)
  const installBlocked = updating || all.some(item => item.pending?.kind === 'uninstall' || item.pending?.kind === 'toggle')
  const detail = detailId ? all.find(item => item.id === detailId) : undefined
  useLayoutEffect(() => {
    if (detail) {
      if (page.current) page.current.scrollTop = 0
    } else if (returnTo.current) {
      const { button, scroll } = returnTo.current
      if (page.current) page.current.scrollTop = scroll
      const target = button.isConnected ? button : page.current?.querySelector<HTMLButtonElement>('[role="tab"][aria-selected="true"]')
      target?.focus({ preventScroll: true })
      returnTo.current = undefined
      setDetailId(undefined)
    }
  }, [detail?.id])

  function actions(item: WorkbenchPluginItem): ItemActions {
    const uncertain = batch?.unconfirmed && batch.failed.some(target => target.id === item.id)
    return { item, t, profileBusy, installBlocked: installBlocked || uncertain === true,
      onCancel: () => { void act(() => pluginStore.cancel(item.id), 'cancelError', item.title) },
      onInstall: () => { void act(() => pluginStore.install(item.id), 'installError', item.title) },
      // The licence lands on the account, so coming back from its page re-reads it
      // and lets the same card offer the installation.
      onUpgrade: () => { openSubscriptionPage(() => { void pluginStore.refreshEntitlement() }) },
      onClientUpdate: openClientUpdate && (() => { void act(openClientUpdate, 'clientUpdateFailed') }),
      onUpdate: () => { void act(() => pluginStore.update(item.id), 'updateError', item.title) },
      onUninstall: () => { void act(() => pluginStore.uninstall(item.id), 'uninstallError') },
      onSetEnabled: (enabled) => { void act(() => pluginStore.setEnabled(item.id, enabled), 'toggleError') },
      onFavorite: () => { void act(() => { pluginStore.setFavorite(item.id, !item.favorite) }, 'preferenceError') },
    }
  }
  const backToList = useCallback(() => { setDetailId(undefined) }, [])
  const changeQuery = useCallback((event: ChangeEvent<HTMLInputElement>) => { setQuery(event.currentTarget.value) }, [])
  const clearFilters = useCallback(() => { setQuery(''); setCategory('') }, [])
  const showDetails = useCallback((id: string, button: HTMLButtonElement) => {
    returnTo.current = { button, scroll: page.current?.scrollTop ?? 0 }
    setDetailId(id)
  }, [])
  const categories = [...new Set(all.map(item => item.category).filter(Boolean))].sort()
  const selectedCategory = categories.includes(category) ? category : ''
  const needle = query.trim().toLocaleLowerCase()
  const matches = (value: unknown): boolean => typeof value === 'string' && value.toLocaleLowerCase().includes(needle)
  const inTab = (item: WorkbenchPluginItem, key: Tab) => (key !== 'favorites' || item.favorite)
    && (key !== 'installed' || item.installed || item.pending?.kind === 'uninstall')
  const visible = all.filter(item =>
    inTab(item, tab)
    && (!selectedCategory || item.category === selectedCategory)
    && (!needle || [item.title, item.author, item.category, item.packageName].some(matches)),
  )
  const filtered = Boolean(needle || selectedCategory)
  const emptyKey = filtered ? 'noMatches'
    : tab === 'favorites' ? 'emptyFavorites' : tab === 'installed' ? 'emptyInstalled' : 'emptyMarket'
  return <main className={css.page} ref={page}>
    {detail && <div className={css.content}><WorkbenchDetail item={detail} t={t} actions={actions(detail)}
      onBack={backToList} /></div>}
    <div hidden={Boolean(detail)}>
      <header className={css.header} data-window-drag>
        <WorkbenchTabs primary id={sections} value={section} onChange={changeSection} label={t('title')}
          options={[
            { value: 'plugins', label: t('plugins'), icon: <IconPluginPinwheelOutlineRegular size={17} aria-hidden="true" /> },
            { value: 'skills', label: t('skills'), icon: <IconSkillOutlineRegular size={17} aria-hidden="true" /> },
          ]} />
      </header>
      <section className={css.content} role="tabpanel" id={`${sections}-${section}-panel`} aria-labelledby={`${sections}-${section}`}>
        {section === 'skills' ? <SkillManager directory={directory} t={t} /> : <>
          <div className={css.toolbar}>
            <p>{t('pluginHint')}</p>
            <div className={css.filters}>
              <div className={css.headerActions}>
                <Input type="search" className={css.search as string} icon={<IconSearchOutlineRegular size={16} />}
                  value={query} onChange={changeQuery} aria-label={t('search')} placeholder={t('search')} />
                {renderSlot('qingclaw.workbench.experimental', {})}
              </div>
              {categories.length > 0 && <select value={selectedCategory} aria-label={t('category')}
                onChange={(event) => { setCategory(event.target.value) }}>
                <option value="">{t('allCategories')}</option>
                {categories.map(name => <option key={name}>{name}</option>)}
              </select>}
              <Button variant="ghost" size="sm" aria-label={t('refresh')} title={t('refresh')}
                disabled={loading || updating} onClick={manualRefresh}
                icon={<IconRefreshOutlineRegular size={15} />} />
            </div>
          </div>
          <WorkbenchTabs id={tabsId} value={tab} onChange={setTab} label={t('plugins')}
            options={tabIds.map(value => ({ value, label: t(value), count: all.filter(item => inTab(item, value)).length }))} />
          <WorkbenchUpdates pluginStore={pluginStore} items={all} busy={loading || loadFailed || profileBusy} t={t} />
          {loadFailed && <p className={css.error} role="alert">{t('loadError')}</p>}
          <section className={css.results} id={`${tabsId}-${tab}-panel`} role="tabpanel"
            aria-labelledby={`${tabsId}-${tab}`} aria-busy={loading}>
            {loading && items === undefined && <p className={css.empty} role="status">{t('loading')}</p>}
            {items !== undefined && !visible.length && <div className={css.empty}>
              <p>{t(emptyKey)}</p>
              {filtered && <Button size="sm" variant="outline" onClick={clearFilters}>{t('resetFilters')}</Button>}
            </div>}
            <div className={css.grid}>
              {visible.map(item => <WorkbenchCard key={item.id} {...actions(item)} onDetails={showDetails} />)}
            </div>
          </section>
        </>}
      </section>
    </div>
  </main>
}
