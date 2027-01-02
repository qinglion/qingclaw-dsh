import { Collaborators } from './Collaborators.tsx'
import { useList } from './use-list.ts'
import { type ChangeEvent, type MouseEvent, useCallback, useEffect, useId, useRef, useState } from 'react'
import { Button, Checkbox, IconRefreshOutlineRegular, Input, Pill, SegmentedControl, Tag } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { InjectFace, PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { CollaboratorChange, PluginAudience, PluginPublication, PluginTester, RegistryPackage, RegistryPackageClaim, QingClawUserRole } from '../types.ts'
import { MAX_TESTERS } from '../types.ts'
import { marketRequest } from '../market-request.ts'
import type { QingClawAdminLocaleKey } from './locales.ts'
import css from './AdminSection.module.css'

interface AdminSectionInjected { readonly role: 'admin'; readonly userId: string | null }
type AdminSectionProps = PropsLocale<'qingclaw.admin'> & InjectFace<AdminSectionInjected>
type T = AdminSectionProps['t']

function formValue(form: HTMLFormElement, field: string): string {
  const value = new FormData(form).get(field)
  return typeof value === 'string' ? value : ''
}

/**
 * Claims are auxiliary: an unreadable list never hides the package and listing
 * management this page exists for.
 * @param revision - bump to re-read after any decision.
 * @returns the pending claims, or an empty list when the read fails.
 */
function useClaims(revision: number): readonly RegistryPackageClaim[] {
  const [rows, setRows] = useState<readonly RegistryPackageClaim[]>([])
  useEffect(() => {
    const controller = new AbortController()
    marketRequest<{ claims?: RegistryPackageClaim[] }>('claims', controller.signal)
      .then((payload) => {
        if (!controller.signal.aborted && Array.isArray(payload.claims)) setRows(payload.claims)
      })
      .catch((error: unknown) => {
        if (error instanceof Error && error.name === 'AbortError') return
        if (!controller.signal.aborted) setRows([])
      })
    return () => { controller.abort() }
  }, [revision])
  return rows
}

export function AdminSection(props: AdminSectionProps) {
  return <Management key={JSON.stringify([props.userId, props.role])} {...props}/>
}

type MarketMutation = (
  action: string, params: Record<string, string>, done: QingClawAdminLocaleKey, payload?: PluginAudience | CollaboratorChange,
) => Promise<boolean>
type ListingFilter = 'toReview' | 'onShelf' | 'all'
const reviewable = (item: PluginPublication) => item.state === 'pending' || item.state === 'failed'
const stateTone = { superseded: 'neutral', delisted: 'neutral', pending: 'warning', publishing: 'info', published: 'success', failed: 'danger', rejected: 'neutral' } as const

function errorText(message: string, t: T) {
  switch (message) {
    case 'signed_out': case 'unauthorized': return t('signInAgain')
    case 'creator_role_required': case 'admin_role_required': return t('roleDenied')
    case 'artifact_required': return t('listingUpdateRequired')
    case 'audience_unavailable': return t('audienceUnavailable')
    case 'listing_api_unavailable': return t('listingUnavailable')
    case 'registry_reference_required': return t('missingReference')
    case 'registry_unavailable': return t('registryUnavailable')
    case 'publication_conflict': return t('existingListing')
    case 'package_owned_by_another_creator': return t('otherOwner')
    case 'package_claim_pending': return t('claimPending')
    case 'invalid_collaborator': return t('invalidCollaborator')
    case 'owner_changed': case 'package_not_found': return t('reloadPackage')
    case 'claim_conflict': case 'claim_not_found': return t('stateChanged')
    case 'audience_conflict': case 'invalid_publication_state': return t('stateChanged')
    case 'publication_queue_unavailable': case 'website_unreachable': return t('unavailable')
    default: return message
  }
}

function Management({ t }: AdminSectionProps) {
  const id = useId()
  const [filter, setFilter] = useState<ListingFilter>('all')
  const [section, setSection] = useState<'publications' | 'users'>('publications')
  const [revision, refresh] = useState(0)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')
  const active = useRef<AbortController | null>(null)
  const list = useList('publications', '', revision)
  const registry = useList('packages', '', revision)
  const claims = useClaims(revision)
  const refreshList = useCallback(() => { refresh(value => value + 1) }, [])
  const publishing = list.rows.some(row => row.state === 'publishing')
  useEffect(() => {
    if (!publishing || list.loading || section !== 'publications') return
    const timer = globalThis.setTimeout(refreshList, 3000)
    return () => { globalThis.clearTimeout(timer) }
  }, [publishing, list.loading, section, revision, refreshList])
  useEffect(() => () => active.current?.abort(), [])
  const mutate = useCallback<MarketMutation>(async (action, params, done, payload) => {
    if (active.current) return false
    const controller = new AbortController()
    active.current = controller
    setBusy(true); setMessage(''); setError('')
    try {
      await marketRequest(action, controller.signal, { post: true, params, payload })
      if (controller.signal.aborted) return false
      setMessage(t(done)); refreshList()
      return true
    } catch (err) {
      if (!controller.signal.aborted) {
        setError(err instanceof Error ? err.message : String(err))
        if (err instanceof Error && err.cause === 409) refreshList()
      }
      return false
    } finally {
      active.current = null
      if (!controller.signal.aborted) setBusy(false)
    }
  }, [t, refreshList])

  const approveClaim = useCallback((event: MouseEvent<HTMLButtonElement>) => {
    void mutate('claimApprove', { id: event.currentTarget.value }, 'claimApproved')
  }, [mutate])
  const rejectClaim = useCallback((event: MouseEvent<HTMLButtonElement>) => {
    void mutate('claimReject', { id: event.currentTarget.value }, 'claimRejected')
  }, [mutate])
  const chooseFilter = useCallback((event: MouseEvent<HTMLButtonElement>) => {
    const value = event.currentTarget.value
    if (value === 'all' || value === 'toReview' || value === 'onShelf') setFilter(value)
  }, [])
  const saveRole = useCallback((id: number, role: QingClawUserRole) => mutate('role', { id: String(id), role }, 'saved'), [mutate])

  const packages = groupPackages(registry.rows, list.rows)
  const filtered = (choice: ListingFilter) => packages.filter(pkg => choice === 'all' || pkg.versions.some(
    item => item.submission && (choice === 'toReview' ? reviewable(item.submission) : item.submission.state === 'published')))
  const loading = list.loading || registry.loading
  const errors = list.error || registry.error
  const navigate = useCallback((next: 'publications' | 'users') => {
    setSection(next); setMessage(''); setError('')
  }, [])
  const refreshButton = <Button size="sm" variant="ghost" disabled={busy || loading}
    aria-label={t('refresh')} title={t('refresh')} icon={<IconRefreshOutlineRegular size={16}/>} onClick={refreshList}/>

  return <main className={css.section} aria-busy={busy}>
    <div className={css.content}>
      <header className={css.header}><h1>{t('admin')}</h1></header>
      <SegmentedControl id={id} value={section} disabled={busy} onChange={navigate} label={t('admin')}
        options={[{ value: 'publications', label: t('publications') }, { value: 'users', label: t('users') }]}/>
      {error && <p role="alert" className={css.notice}>{errorText(error, t)}</p>}
      {message && <p role="status" className={css.notice}>{message}</p>}
      <section className={css.panel} role="tabpanel" id={id + '-' + section + '-panel'} aria-labelledby={id + '-' + section}>
        {section === 'publications' && <>
          <section className={css.claims} aria-label={t('claims')}>
            <h2>{t('claims')}</h2>
            {claims.length === 0 && <p className={css.metadata}>{t('claimsEmpty')}</p>}
            {claims.map(claim => <div key={claim.id} className={css.package}>
              <p className={css.metadata}>
                <code>{claim.package_name}</code>
                <span>{t('claimedBy')} {claim.requester.name ?? claim.requester.email}</span>
                {claim.latest ? <span>{t('latest')} {claim.latest}</span> : null}
                {claim.maintainers?.length ? <span>{t('claimMaintainers')} {claim.maintainers.join(' · ')}</span> : null}
              </p>
              <div className={css.actions}>
                <Button size="sm" variant="primary" disabled={busy}
                  value={claim.id} onClick={approveClaim}>
                  {t('approveClaim')}</Button>
                <Button size="sm" variant="ghost" disabled={busy}
                  value={claim.id} onClick={rejectClaim}>
                  {t('rejectClaim')}</Button>
              </div>
            </div>)}
          </section>
          <div className={css.toolbar}>
            <div className={css.filters} role="group" aria-label={t('review')}>
              {(['all', 'toReview', 'onShelf'] as const).map(key => <Pill key={key} active={filter === key} aria-pressed={filter === key}
                value={key} onClick={chooseFilter}>{t(key)} <span className={css.count}>{filtered(key).length}</span></Pill>)}
            </div>
            {refreshButton}
          </div>
          {errors ? <p role="alert" className={css.empty}>{errorText(errors, t)}</p>
            : !filtered(filter).length && <p className={css.empty}>{t(loading ? 'loading' : filter === 'all' ? 'empty' : filter === 'toReview' ? 'noReview' : 'noPublished')}</p>}
          {!errors && filtered(filter).map(pkg => <PackageCard key={pkg.package_name} pkg={pkg} t={t}
            busy={busy} loading={loading} revision={revision} mutate={mutate}/>)}
        </>}
        {section === 'users' && <Users t={t} busy={busy} revision={revision} refresh={refreshList}
          save={saveRole}/>}
      </section>
    </div>
  </main>
}


/** Versions one card shows before the rest collapse behind a toggle. */
const VERSIONS_SHOWN = 5

/** One package card: its listing metadata, then the versions it holds. */
function PackageCard({ pkg, t, busy, loading, revision, mutate }: {
  pkg: ReturnType<typeof groupPackages>[number]
  t: T
  busy: boolean
  loading: boolean
  revision: number
  mutate: MarketMutation
}) {
  const [expanded, setExpanded] = useState(false)
  const saveOwner = useCallback((owner: string) =>
    mutate('owner', { package_name: pkg.package_name, owner_id: owner }, 'ownerSaved'), [pkg.package_name, mutate])
  const toggleVersions = useCallback(() => { setExpanded(value => !value) }, [])
  const shown = expanded ? pkg.versions : pkg.versions.filter(({ submission }, index) =>
    index < VERSIONS_SHOWN || submission?.current)
  const hidden = pkg.versions.length > shown.length
  return <section className={css.package}>
    <h2>{pkg.title}</h2>
    <p className={css.metadata}><code>{pkg.package_name}</code>{pkg.latest_version && <span>{t('latest')} {pkg.latest_version}</span>}
      {pkg.currentVersion && <span>{t(pkg.versionAudience ? 'publicVersion' : 'marketVersion')} {pkg.currentVersion}</span>}
      {pkg.previewVersion && <span>{t('previewVersion')} {pkg.previewVersion}</span>}
      {!pkg.currentVersion && !pkg.previewVersion && pkg.highestVersion && <span>{t('highestListed')} {pkg.highestVersion}</span>}
      <span>{pkg.owner_id ? t('owner') + ' #' + String(pkg.owner_id) : t('unowned')}</span></p>
    {pkg.description && <p className={css.metadata}>{pkg.description}</p>}
    {pkg.canAssign && <AssignOwner t={t} revision={revision} busy={busy}
      save={saveOwner}/>}
    {pkg.owner_id && Array.isArray(pkg.collaborator_ids) && <Collaborators key={pkg.owner_id}
      packageName={pkg.package_name} owner={pkg.owner_id} ids={pkg.collaborator_ids} users={pkg.collaborators}
      t={t} busy={busy || loading} mutate={mutate}/>}
    {shown.map(({ version, submission, blocked }) => {
      if (submission) return <PublicationRow key={submission.id} item={submission} t={t} busy={busy || loading}
        blocked={blocked} canReview={reviewable(submission)} mutate={mutate}
        protectedPublic={!!pkg.previewVersion && submission.audience === 'all' && submission.state === 'published'}/>
      return <p key={version} className={css.metadata}><code>{version}</code><Tag tone="neutral">{t(blocked ? 'versionBlocked' : 'unsubmitted')}</Tag></p>
    })}
    {(expanded || hidden) && <Button size="sm" variant="ghost" aria-expanded={expanded}
      onClick={toggleVersions}>
      {expanded ? t('collapseVersions') : t('showAllVersions') + ' · ' + String(pkg.versions.length)}</Button>}
  </section>
}

/** Join immutable registry versions to their newest market application. Keep legacy market records visible. */
function groupPackages(packages: RegistryPackage[], publications: PluginPublication[]) {
  const registry = new Map(packages.map(pkg => [pkg.package_name, pkg]))
  const groups = new Map<string, Map<string, PluginPublication>>()
  for (const row of publications) {
    const versions = groups.get(row.package_name) ?? new Map<string, PluginPublication>()
    if ((versions.get(row.version)?.id ?? 0) < row.id) {
      versions.set(row.version, row.state === 'published' && row.current === false ? { ...row, state: 'superseded' } : row)
    }
    groups.set(row.package_name, versions)
  }
  return [...new Set([...registry.keys(), ...groups.keys()])].sort().map((package_name) => {
    const pkg = registry.get(package_name)
    const applications = groups.get(package_name)
    const active = [...(applications?.values() ?? [])].filter(row => row.current && row.state === 'published')
    const versionAudience = active.some(row => row.version_audience === true)
    const preview = active.find(row => row.version_audience && row.audience === 'selected')
    const current = active.find(row => row !== preview)
    // An inventory can still name the previous publication during a promotion.
    const currentVersion = versionAudience ? current?.version : pkg?.current_market_version ?? current?.version
    const inventory = new Map(pkg?.versions.map(row => [row.version, row]))
    const versions = new Set([...inventory.keys(), ...(applications?.keys() ?? [])])
    return { package_name, latest_version: pkg?.latest_version, owner_id: pkg?.owner_id, canAssign: pkg?.owner_id === null,
      description: pkg?.description, collaborator_ids: pkg?.collaborator_ids, collaborators: pkg?.collaborators,
      versionAudience, currentVersion, previewVersion: preview?.version,
      highestVersion: pkg?.highest_market_version,
      title: current?.title ?? preview?.title ?? applications?.values().next().value?.title ?? package_name,
      versions: [...versions].map((version) => {
        const submission = applications?.get(version)
        const blocked = submission?.state !== 'published' && !!(submission?.listing_blocked_by_version || inventory.get(version)?.listing_blocked_by_version)
        return { version, submission, blocked }
      }) }
  })
}

function AssignOwner({ t, revision, busy, save }: {
  t: T
  revision: number
  busy: boolean
  save: (id: string) => Promise<boolean>
}) {
  const [open, setOpen] = useState(false)
  const closeSearch = useCallback(() => { setOpen(false) }, [])
  const openSearch = useCallback(() => { setOpen(true) }, [])
  return open ? <OwnerSearch t={t} busy={busy} revision={revision} save={save} cancel={closeSearch}/>
    : <Button size="sm" variant="ghost" disabled={busy} onClick={openSearch}>{t('assignOwner')}</Button>
}

function OwnerSearch({ t, revision, busy, save, cancel }: {
  t: T
  revision: number
  busy: boolean
  save: (id: string) => Promise<boolean>
  cancel: () => void
}) {
  const [query, setQuery] = useState('')
  const users = useList('users', query, revision)
  const changeQuery = useCallback((event: ChangeEvent<HTMLInputElement>) => { setQuery(event.target.value) }, [])
  const eligible = users.rows.filter(user => user.role !== 'user')
  return <form className={css.row} onSubmit={(event) => {
    event.preventDefault()
    const id = formValue(event.currentTarget, 'owner')
    if (id) void save(id)
  }}>
    <Input aria-label={t('query')} placeholder={t('query')} value={query} onChange={changeQuery}/>
    <select aria-label={t('owner')} name="owner" required disabled={users.loading || busy}>
      <option value="">{t('owner')}</option>{eligible.map(user => <option key={user.id} value={user.id}>{user.name} {user.email}</option>)}
    </select>
    {users.error && <span role="alert">{errorText(users.error, t)}</span>}
    <Button size="sm" type="submit" disabled={busy || users.loading || !eligible.length}>{t('assignOwner')}</Button>
    <Button size="sm" variant="outline" onClick={cancel}>{t('cancel')}</Button>
  </form>
}

function PublicationRow({ t, item, busy, canReview, blocked, protectedPublic, mutate }: {
  t: T
  item: PluginPublication
  busy: boolean
  canReview: boolean
  blocked: boolean
  protectedPublic: boolean
  mutate: MarketMutation
}) {
  const [editing, setEditing] = useState<PluginAudience['audience'] | null>(null)
  const openPreview = useCallback(() => { setEditing('selected') }, [])
  const openAudience = useCallback(() => { setEditing(item.audience ?? 'selected') }, [item.audience])
  const closeAudience = useCallback(() => { setEditing(null) }, [])
  const [confirmDelist, setConfirmDelist] = useState(false)
  const [returning, setReturning] = useState(false)
  const [reason, setReason] = useState('')
  const id = String(item.id)
  const publish = useCallback(() => {
    if (item.version_audience) setEditing('all')
    else void mutate('list', { id }, 'queued')
  }, [mutate, id, item.version_audience])
  const delist = useCallback(() => {
    void mutate('delist', { id }, 'delisted').then((ok) => { if (ok) setConfirmDelist(false) })
  }, [mutate, id])
  const askToDelist = useCallback(() => { setConfirmDelist(true) }, [])
  const cancelDelist = useCallback(() => { setConfirmDelist(false) }, [])
  const askToReturn = useCallback(() => { setReturning(true) }, [])
  const cancelReturn = useCallback(() => { setReturning(false) }, [])
  const changeReason = useCallback((event: ChangeEvent<HTMLInputElement>) => { setReason(event.target.value) }, [])
  const preview = item.audience === 'selected'
  const editable = (item.state === 'published' && (!item.version_audience || preview)) || (canReview && !blocked)
  const showEditor = editing && editable && item.audience
  const approveKey = item.state === 'failed' ? 'retryPublish' : 'publish'
  return <article className={css.publication}>
    <div className={css.rowHeader}>
      <div className={css.identity}><h3>{item.version}</h3><Tag tone={stateTone[item.state]}>{t(item.state)}</Tag>
        {item.version_audience && item.state === 'published' && !preview && <Tag tone="neutral">{t('everyone')}</Tag>}
        {preview && editable && <Tag tone="info">{t('preview')} · {item.testers?.length ?? 0}</Tag>}
      </div>
      {item.state === 'published' && !protectedPublic && !showEditor && (confirmDelist
        ? <div className={css.actions}>
          <Button size="sm" disabled={busy} onClick={delist}>{t('confirmDelist')}</Button>
          <Button size="sm" variant="outline" onClick={cancelDelist}>{t('cancel')}</Button>
        </div>
        : <div className={css.actions}>
          {editable && item.audience && <Button size="sm" variant="outline" disabled={busy} onClick={openAudience}>{t('audience')}</Button>}
          <Button size="sm" variant="outline" disabled={busy} onClick={askToDelist}>{t('delist')}</Button>
        </div>)}
      {canReview && !returning && !showEditor && <div className={css.actions}>
        <Button size="sm" variant="outline" disabled={busy} onClick={askToReturn}>{t('reject')}</Button>
        {!blocked && item.audience && <Button size="sm" variant={preview || item.version_audience ? 'primary' : 'outline'} disabled={busy} onClick={openPreview}>
          {t('listPreview')}</Button>}
        {!blocked && !preview && <Button size="sm" variant={item.version_audience ? 'outline' : 'primary'} disabled={busy} onClick={publish}>
          {t(item.audience ? 'listAll' : approveKey)}</Button>}
      </div>}
    </div>
    <p className={css.metadata}><span>{t(item.resource_type)}</span>
      {item.submitted_by?.name && <span>{item.submitted_by.name}</span>}</p>
    {blocked && item.state !== 'superseded' && <p className={css.feedback}>{t('versionBlocked')}</p>}
    {item.error && <p className={css.feedback}>{item.error}</p>}
    {showEditor && <AudienceEditor initial={editing} key={JSON.stringify([item.state, item.audience, item.testers?.map(user => user.id)])}
      t={t} item={item} busy={busy} mutate={mutate} cancel={closeAudience}/>}
    {canReview && returning && <form className={css.returnForm} onSubmit={(event) => {
      event.preventDefault()
      if (reason.trim()) void mutate('reject', { id, reason: reason.trim() }, 'returned').then((ok) => { if (ok) { setReason(''); setReturning(false) } })
    }}>
      <label>{t('reason')}<Input autoFocus value={reason} maxLength={1000} required onChange={changeReason}/></label>
      <div className={css.actions}>
        <Button size="sm" variant="outline" disabled={busy} onClick={cancelReturn}>{t('cancel')}</Button>
        <Button size="sm" type="submit" variant="primary" disabled={busy || !reason.trim()}>{t('confirmReturn')}</Button>
      </div>
    </form>}
  </article>
}

function AudienceEditor({ t, item, busy, mutate, cancel, initial }: {
  initial: PluginAudience['audience']
  t: T
  item: PluginPublication
  busy: boolean
  mutate: MarketMutation
  cancel: () => void
}) {
  const id = useId()
  const listed = item.state === 'published'
  const [audience, setAudience] = useState(initial)
  const [testers, setTesters] = useState<readonly PluginTester[]>(item.testers ?? [])
  const [query, setQuery] = useState<string | null>(null)
  const [revision, refresh] = useState(0)
  const users = useList('users', query, revision)
  const searching = query !== null
  const selected = new Set(testers.map(user => user.id))
  const privateListing = audience === 'selected'
  const resetSearch = useCallback(() => { setQuery(null) }, [])
  const toggleTester = useCallback((user: PluginTester, add: boolean) => {
    setTesters(rows => add ? [...rows, user] : rows.filter(row => row.id !== user.id))
  }, [])
  const save = useCallback(() => {
    const payload = { audience, tester_ids: audience === 'selected' ? testers.map(user => user.id) : [] }
    void mutate(listed ? 'audience' : 'list-with-audience', { id: String(item.id) },
      listed ? 'audienceSaved' : 'queued', payload).then((ok) => { if (ok) cancel() })
  }, [audience, testers, listed, mutate, item.id, cancel])
  const saveKey = privateListing ? 'savePreview' : 'openToAll'
  const listKey = privateListing ? 'listPreview' : 'listAll'
  const invalid = privateListing ? !testers.length || testers.length > MAX_TESTERS : listed && item.audience === 'all'
  const previewHint = item.version_audience ? 'versionPreviewHint' : 'previewHint'
  const publicHint = item.version_audience ? 'versionPublicHint' : 'publicHint'
  return <section className={css.audience} aria-label={t('audience')}>
    <div className={css.row}>
      <span>{t('audience')}</span>
      <SegmentedControl id={id} label={t('audience')} value={audience} disabled={busy} onChange={setAudience}
        options={[{ value: 'all', label: t('everyone') }, { value: 'selected', label: t('preview') }]}/>
    </div>
    <div className={css.audienceBody} role="tabpanel" id={id + '-' + audience + '-panel'} aria-labelledby={id + '-' + audience}>
      <p className={css.feedback}>{t(privateListing ? previewHint : publicHint)}</p>
      {privateListing && <>
        <form className={css.row} onReset={resetSearch} onSubmit={(event) => {
          event.preventDefault()
          setQuery(formValue(event.currentTarget, 'q').trim())
          refresh(value => value + 1)
        }}>
          <Input name="q" className={css.testerQuery ?? ''} aria-label={t('testerQuery')} placeholder={t('testerQuery')}
            disabled={busy} onChange={resetSearch}/>
          <Button size="sm" type="submit" variant="outline" disabled={busy}>{t('search')}</Button>
          <Button size="sm" type="reset" disabled={!searching || busy}>{t('selectedUsers')} · {testers.length}/{MAX_TESTERS}</Button>
        </form>
        {searching && users.loading && <p className={css.feedback}>{t('loading')}</p>}
        {searching && users.error && <p role="alert">{errorText(users.error, t)}</p>}
        {searching && !users.loading && !users.error && users.rows.length === 0 && <p className={css.feedback}>{t('noUsers')}</p>}
        {(!searching || !users.loading) && <div className={css.testers}>
          {(searching ? users.rows : testers).map(user => <TesterChoice key={user.id} user={user}
            checked={selected.has(user.id)} busy={busy} full={testers.length >= MAX_TESTERS} toggle={toggleTester}/>)}
        </div>}
      </>}
    </div>
    <div className={css.actions}>
      <Button size="sm" variant="outline" disabled={busy} onClick={cancel}>{t('cancel')}</Button>
      <Button size="sm" variant="primary" disabled={busy || invalid} onClick={save}>{t(listed ? saveKey : listKey)}</Button>
    </div>
  </section>
}

function TesterChoice({ user, checked, busy, full, toggle }: {
  user: PluginTester
  checked: boolean
  busy: boolean
  full: boolean
  toggle: (user: PluginTester, add: boolean) => void
}) {
  const change = useCallback((add: boolean) => { toggle(user, add) }, [user, toggle])
  return <Checkbox className={css.tester} checked={checked} disabled={busy || (!checked && full)} onChange={change}
    label={[user.name, user.email, '#' + String(user.id)].filter(Boolean).join(' · ')}/>
}

function Users({ t, busy, revision, refresh, save }: {
  t: T
  busy: boolean
  revision: number
  refresh: () => void
  save: (id: number, next: QingClawUserRole) => Promise<boolean>
}) {
  const [query, setQuery] = useState('')
  const list = useList('users', query, revision)
  return <section className={css.users}>
    <form className={css.row} onSubmit={(event) => {
      event.preventDefault()
      const value = formValue(event.currentTarget, 'q').trim()
      if (value === query) refresh()
      else setQuery(value)
    }}><Input aria-label={t('query')} name="q" placeholder={t('query')}/><Button type="submit" variant="outline">{t('search')}</Button></form>
    {list.error && <p role="alert">{errorText(list.error, t)}</p>}
    {list.loading ? <p>{t('loading')}</p> : !list.error && !list.rows.length && <p>{t('noUsers')}</p>}
    {!list.loading && list.rows.map(user => <form key={`${user.id}:${user.role}`} className={css.row} onSubmit={(event) => {
      event.preventDefault()
      const next = new FormData(event.currentTarget).get('role') as QingClawUserRole
      if (next !== user.role) void save(user.id, next)
    }}><span>{user.name} {user.email}</span><select aria-label={t('role')} name="role" defaultValue={user.role}>
        <option value="user">{t('userRole')}</option><option value="creator">{t('creatorRole')}</option><option value="admin">{t('adminRole')}</option>
      </select><Button type="submit" size="sm" variant="outline" disabled={busy}>{t('save')}</Button></form>)}
  </section>
}

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap { 'qingclaw.admin': QingClawAdminLocaleKey }
}
