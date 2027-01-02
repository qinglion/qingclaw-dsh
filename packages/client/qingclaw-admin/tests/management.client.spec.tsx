// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { AdminSection } from '../src/client/AdminSection.tsx'
import { en } from '../src/client/locales.ts'
import type { ComponentProps } from 'react'

afterEach(() => { cleanup(); vi.unstubAllGlobals() })
const t = ((key: keyof typeof en) => en[key]) as ComponentProps<typeof AdminSection>['t']
const publication = { id: 1, title: 'Blender', package_name: '@qinglion/blender', version: '1.0.0', state: 'pending', resource_type: 'plugin' }
const user = { id: 7, name: 'Creator', email: 'creator@example.test', role: 'user' }

const registry = { packages: [
  { package_name: '@qinglion/tools', owner_id: 7, description: 'Editor tools', latest_version: '1.2.0',
    versions: [{ version: '1.2.0', published_at: null }] },
] }
function transport() {
  const fetch = vi.fn(async (url: URL, _init: RequestInit) => {
    const action = url.searchParams.get('action')
    const listed = { ...publication, id: 2, title: 'Media Desk', state: 'published', package_name: '@qinglion/media-desk' }
    const body = action === 'packages' ? registry : action === 'users' ? { users: [user] } : action === 'publications' ? { publications: [publication, listed] } : {}
    return Response.json(body)
  })
  vi.stubGlobal('__DSH_TRANSPORT__', { fetch })
  return fetch
}

it('allows admins to publish, return, and grant creator roles through the Host', async () => {
  const fetch = transport()
  render(<AdminSection role="admin" userId="1" t={t}/>)
  await screen.findByText('Blender')
  expect(await screen.findByText('Media Desk')).toBeTruthy()
  expect(await screen.findByText(en.unsubmitted)).toBeTruthy()
  expect(screen.queryByRole('button', { name: 'Request listing' })).toBeNull()
  expect(screen.queryByLabelText('Private package name')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Listed 1' }))
  await screen.findByText('Media Desk')
  expect(screen.queryByText('Blender')).toBeNull()
  expect(screen.queryByRole('button', { name: 'Approve and list' })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Needs review 1' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Approve and list' }))
  await screen.findByText(en.queued)
  fireEvent.click(await screen.findByRole('button', { name: 'Return' }))
  expect(screen.getByRole('button', { name: 'Confirm return' }).hasAttribute('disabled')).toBe(true)
  fireEvent.change(await screen.findByLabelText('Reason for returning'), { target: { value: 'Missing README' } })
  fireEvent.submit(screen.getByText('Confirm return').closest('form')!)
  await screen.findByRole('status', { name: '' })
  await waitFor(() => { expect(fetch.mock.calls.some(([url]) => url.searchParams.get('reason') === 'Missing README')).toBe(true) })
  fireEvent.click(screen.getByRole('tab', { name: 'User roles' }))
  fireEvent.change(await screen.findByLabelText('Role'), { target: { value: 'creator' } })
  fireEvent.submit(screen.getByText('Save role').closest('form')!)
  await screen.findByText('Role saved')
  expect(fetch.mock.calls.find(([url]) => url.searchParams.get('action') === 'role')?.[0].searchParams.get('role')).toBe('creator')
})

it('shows the newest versions first and collapses the rest behind a toggle', async () => {
  const versions = ['8.0.0', '7.0.0', '6.0.0', '5.0.0', '4.0.0', '3.0.0', '2.0.0', '1.0.0']
    .map(version => ({ version, published_at: null }))
  vi.stubGlobal('__DSH_TRANSPORT__', { fetch: async (url: URL) =>
    url.searchParams.get('action') === 'packages'
      ? Response.json({ packages: [{ package_name: '@qinglion/big', owner_id: 7, description: '',
        latest_version: '8.0.0', versions }] })
      : Response.json({ publications: [] }) })
  render(<AdminSection role="admin" userId="1" t={t}/>)
  await screen.findByRole('heading', { name: '@qinglion/big' })
  expect(screen.getByText('8.0.0')).toBeTruthy()
  expect(screen.getByText('4.0.0')).toBeTruthy()
  expect(screen.queryByText('3.0.0')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: en.showAllVersions + ' · 8' }))
  expect(await screen.findByText('3.0.0')).toBeTruthy()
  expect(screen.getByText('1.0.0')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: en.collapseVersions }))
  expect(screen.queryByText('3.0.0')).toBeNull()
})

it('shows review failures and keeps the submission retryable', async () => {
  vi.stubGlobal('__DSH_TRANSPORT__', { fetch: async (url: URL) =>
    url.searchParams.get('action') === 'packages' ? Response.json(registry) : url.searchParams.get('action') === 'list'
      ? Response.json({ error: 'publication_queue_unavailable' }, { status: 503 })
      : Response.json({ publications: [{ ...publication, state: 'failed', error: 'Registry unavailable' }] }) })
  render(<AdminSection role="admin" userId="1" t={t}/>)
  await screen.findByText('Registry unavailable')
  fireEvent.click(await screen.findByRole('button', { name: 'Retry listing' }))
  expect((await screen.findByRole('alert')).textContent).toBe(en.unavailable)
  expect(screen.queryByText(en.queued)).toBeNull()
  expect(screen.getByRole('button', { name: 'Retry listing' }).hasAttribute('disabled')).toBe(false)
})

it('moves the version out of review and into Listed once the website publishes it', async () => {
  let state = 'pending'
  const fetch = vi.fn(async (url: URL) => {
    if (url.searchParams.get('action') === 'packages') return Response.json(registry)
    if (url.searchParams.get('action') === 'list') {
      state = 'publishing'
      return Response.json({ ...publication, state }, { status: 202 })
    }
    return Response.json({ publications: [{ ...publication, state }] })
  })
  vi.stubGlobal('__DSH_TRANSPORT__', { fetch })
  render(<AdminSection role="admin" userId="1" t={t}/>)
  fireEvent.click(await screen.findByRole('button', { name: 'Approve and list' }))
  await screen.findByRole('button', { name: 'Needs review 0' })
  await screen.findByText(en.publishing)
  state = 'published'
  fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Listed 1' }))
  expect(screen.getByText('Blender')).toBeTruthy()
  expect(screen.queryByRole('button', { name: 'Approve and list' })).toBeNull()
})

it('shows the unavailable listing action on older websites without invoking their publish endpoint', async () => {
  const fetch = vi.fn(async (url: URL) => url.searchParams.get('action') === 'packages' ? Response.json(registry) : url.searchParams.get('action') === 'list'
    ? Response.json({ error: 'unexpected_website_response' }, { status: 404 })
    : Response.json({ publications: [publication] }))
  vi.stubGlobal('__DSH_TRANSPORT__', { fetch })
  render(<AdminSection role="admin" userId="7" t={t}/>)
  fireEvent.click(await screen.findByRole('button', { name: en.publish }))
  expect((await screen.findByRole('alert')).textContent).toBe(en.listingUnavailable)
  expect(fetch.mock.calls.map(([url]) => url.searchParams.get('action'))).toEqual(['publications', 'packages', 'claims', 'list'])
})

it('keeps the claims section visible when nothing is pending', async () => {
  const fetch = vi.fn(async (url: URL) => Response.json(url.searchParams.get('action') === 'packages'
    ? registry : url.searchParams.get('action') === 'claims' ? { claims: [] } : { publications: [] }))
  vi.stubGlobal('__DSH_TRANSPORT__', { fetch })
  render(<AdminSection role="admin" userId="1" t={t}/>)
  expect(await screen.findByText(en.claimsEmpty)).toBeTruthy()
})

it('grants and declines package claims through the Host', async () => {
  const claim = { id: 9, package_name: '@qinglion/legacy', state: 'pending', created_at: '2026-11-30T00:00:00Z',
    requester: { id: 7, name: 'Creator', email: 'creator@example.test', role: 'creator' },
    latest: '1.2.0', versions: ['1.2.0'], maintainers: ['qingclaw-publisher'] }
  const fetch = vi.fn(async (url: URL) => {
    const action = url.searchParams.get('action')
    if (action === 'claims') return Response.json({ claims: [claim] })
    if (action === 'claimApprove' || action === 'claimReject') {
      return Response.json({ ...claim, state: action === 'claimApprove' ? 'approved' : 'rejected' })
    }
    return Response.json(action === 'packages' ? registry : { publications: [] })
  })
  vi.stubGlobal('__DSH_TRANSPORT__', { fetch })
  render(<AdminSection role="admin" userId="1" t={t}/>)
  expect(await screen.findByText('@qinglion/legacy')).toBeTruthy()
  expect(screen.getByText(new RegExp(en.claimMaintainers))).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: en.approveClaim }))
  await screen.findByText(en.claimApproved)
  expect(fetch.mock.calls.some(([url]) => url.searchParams.get('action') === 'claimApprove'
    && url.searchParams.get('id') === '9')).toBe(true)
  fireEvent.click(await screen.findByRole('button', { name: en.rejectClaim }))
  await screen.findByText(en.claimRejected)
  expect(fetch.mock.calls.some(([url]) => url.searchParams.get('action') === 'claimReject'
    && url.searchParams.get('id') === '9')).toBe(true)
})

it('requires confirmation to delist an existing version without changing the registry', async () => {
  const fetch = transport()
  render(<AdminSection role="admin" userId="1" t={t}/>)
  fireEvent.click(await screen.findByRole('button', { name: en.delist }))
  expect(fetch.mock.calls.some(([url]) => url.searchParams.get('action') === 'delist')).toBe(false)
  fireEvent.click(screen.getByRole('button', { name: en.confirmDelist }))
  expect(await screen.findByRole('status')).toHaveProperty('textContent', en.delisted)
  expect(fetch.mock.calls.find(([url]) => url.searchParams.get('action') === 'delist')?.[0].searchParams.get('id')).toBe('2')
})

it('lets the admin assign a legacy package to a creator', async () => {
  const fetch = vi.fn(async (url: URL) => {
    const action = url.searchParams.get('action')
    if (action === 'packages') return Response.json({ packages: [{ ...registry.packages[0], owner_id: null }] })
    if (action === 'users') return Response.json({ users: [{ ...user, role: 'creator' }] })
    return Response.json({ publications: [] })
  })
  vi.stubGlobal('__DSH_TRANSPORT__', { fetch })
  render(<AdminSection role="admin" userId="1" t={t}/>)
  fireEvent.click(await screen.findByRole('button', { name: en.assignOwner }))
  await screen.findByRole('option', { name: 'Creator creator@example.test' })
  fireEvent.change(screen.getByLabelText(en.owner), { target: { value: '7' } })
  fireEvent.click(screen.getByRole('button', { name: en.assignOwner }))
  await screen.findByText(en.ownerSaved)
  expect(fetch.mock.calls.find(([url]) => url.searchParams.get('action') === 'owner')?.[0].searchParams.get('package_name')).toBe('@qinglion/tools')
})

it('shows one current listing and prevents approving an older version even when npm latest points to it', async () => {
  const current = '3.1.0-alpha.2'
  const older = '3.1.0-alpha.1'
  const pkg = { package_name: publication.package_name, current_market_version: current, highest_market_version: current,
    latest_version: older, owner_id: 7, versions: [{ version: current }, { version: older, listing_blocked_by_version: true }] }
  const rows = [
    { ...publication, version: current, state: 'published', current: true },
    { ...publication, version: older, state: 'pending' },
    { ...publication, version: '3.0.0', state: 'superseded' },
  ]
  const fetch = vi.fn(async (url: URL) => Response.json(url.searchParams.get('action') === 'packages'
    ? { packages: [pkg] } : { publications: rows }))
  vi.stubGlobal('__DSH_TRANSPORT__', { fetch })
  render(<AdminSection role="admin" userId="7" t={t}/>)
  await screen.findByText(en.versionBlocked)
  expect(screen.getAllByRole('button', { name: en.delist })).toHaveLength(1)
  expect(screen.queryByRole('button', { name: en.publish })).toBeNull()
  expect(screen.getByText(en.superseded)).toBeTruthy()
})

it('refreshes a stale review after the server refuses a listing on version precedence', async () => {
  let blocked = false
  vi.stubGlobal('__DSH_TRANSPORT__', { fetch: async (url: URL) => {
    switch (url.searchParams.get('action')) {
      case 'list':
        blocked = true
        return Response.json({ error: 'version_not_newer', message: 'A higher version is listed.' }, { status: 409 })
      case 'packages': return Response.json({ packages: [] })
      default: return Response.json({ publications: [{ ...publication, listing_blocked_by_version: blocked }] })
    }
  } })
  render(<AdminSection role="admin" userId="7" t={t}/>)
  fireEvent.click(await screen.findByRole('button', { name: en.publish }))
  expect(await screen.findByText(en.versionBlocked)).toBeTruthy()
  expect(screen.getByRole('alert').textContent).toBe('A higher version is listed.')
  expect(screen.queryByRole('button', { name: en.publish })).toBeNull()
})

function audienceTransport(state: string, testers: { id: number; name: string; email: string }[]) {
  const other = { ...user, id: 8, name: 'Alex', email: 'alex@example.test' }
  const fetch = vi.fn(async (url: URL, init: RequestInit) => {
    switch (url.searchParams.get('action')) {
      case 'packages': return Response.json({ packages: [] })
      case 'publications': return Response.json({
        publications: [{ ...publication, state, audience: testers.length ? 'selected' : 'all', testers }],
      })
      case 'users': return Response.json({ users: url.searchParams.get('q') === 'Alex' ? [other] : [user] })
      case 'list-with-audience':
      case 'audience': {
        const payload = JSON.parse(init.body as string) as { tester_ids: number[] }
        testers = [user, other].filter(row => payload.tester_ids.includes(row.id))
        state = 'published'
        return Response.json({ state })
      }
      default: return Response.json({})
    }
  })
  vi.stubGlobal('__DSH_TRANSPORT__', { fetch })
  return fetch
}

it('builds a private listing from multiple searches and edits its tester list after publication', async () => {
  const fetch = audienceTransport('pending', [])
  render(<AdminSection role="admin" userId="1" t={t}/>)
  fireEvent.click(await screen.findByRole('button', { name: en.listPreview }))
  expect(screen.getByRole('button', { name: en.listPreview }).hasAttribute('disabled')).toBe(true)
  for (const name of ['Creator', 'Alex']) {
    fireEvent.change(screen.getByLabelText(en.testerQuery), { target: { value: name } })
    fireEvent.click(screen.getByRole('button', { name: en.search }))
    fireEvent.click(await screen.findByRole('checkbox', { name: new RegExp(name) }))
  }
  fireEvent.click(screen.getByRole('button', { name: en.listPreview }))
  await screen.findByText(en.queued)
  const listing = fetch.mock.calls.find(([url]) => url.searchParams.get('action') === 'list-with-audience')
  expect(JSON.parse(listing?.[1].body as string)).toEqual({ audience: 'selected', tester_ids: [7, 8] })
  fireEvent.click(await screen.findByRole('button', { name: en.audience }))
  expect(screen.getAllByRole('checkbox', { checked: true })).toHaveLength(2)
  fireEvent.click(screen.getByRole('checkbox', { name: /Creator/ }))
  fireEvent.click(screen.getByRole('button', { name: en.savePreview }))
  await screen.findByText(en.audienceSaved)
  const edit = fetch.mock.calls.find(([url]) => url.searchParams.get('action') === 'audience')
  expect(JSON.parse(edit?.[1].body as string)).toEqual({ audience: 'selected', tester_ids: [8] })
})

it('keeps a private plugin restricted on resubmission unless an administrator selects everyone', async () => {
  const fetch = audienceTransport('failed', [user])
  render(<AdminSection role="admin" userId="1" t={t}/>)
  fireEvent.click(await screen.findByRole('button', { name: en.listPreview }))
  expect(screen.queryByRole('button', { name: en.listAll })).toBeNull()
  expect(screen.getByRole('checkbox', { checked: true, name: /Creator/ })).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: en.listPreview }))
  fireEvent.click(await screen.findByRole('button', { name: en.audience }))
  fireEvent.click(screen.getByRole('tab', { name: en.everyone }))
  expect(screen.getByText(en.publicHint)).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: en.openToAll }))
  await screen.findByText(en.audienceSaved)
  const writes = fetch.mock.calls.filter(([, init]) => init.method === 'POST')
  expect(writes.map(([url, init]) => [url.searchParams.get('action'), init.body])).toEqual([
    ['list-with-audience', JSON.stringify({ audience: 'selected', tester_ids: [7] })],
    ['audience', JSON.stringify({ audience: 'all', tester_ids: [] })],
  ])
})

it('keeps quick public approval separate from a canceled private review', async () => {
  const fetch = audienceTransport('pending', [])
  render(<AdminSection role="admin" userId="1" t={t}/>)
  fireEvent.click(await screen.findByRole('button', { name: en.listPreview }))
  fireEvent.click(screen.getByRole('button', { name: en.cancel }))
  fireEvent.click(screen.getByRole('button', { name: en.listAll }))
  await screen.findByText(en.queued)
  const writes = fetch.mock.calls.filter(([, init]) => init.method === 'POST')
  expect(writes.map(([url]) => url.searchParams.get('action'))).toEqual(['list'])
  expect(writes[0]![1].body).toBeNull()
})

it('restricts an existing public plugin and retains selected testers when the website refuses an update', async () => {
  const fetch = audienceTransport('published', [])
  render(<AdminSection role="admin" userId="1" t={t}/>)
  fireEvent.click(await screen.findByRole('button', { name: en.audience }))
  fireEvent.click(screen.getByRole('tab', { name: en.preview }))
  fireEvent.click(screen.getByRole('button', { name: en.search }))
  fireEvent.click(await screen.findByRole('checkbox', { name: /Creator/ }))
  fireEvent.click(screen.getByRole('button', { name: /Selected · 1/ }))
  fetch.mockResolvedValueOnce(Response.json({ error: 'unexpected_website_response' }, { status: 404 }))
  fireEvent.click(screen.getByRole('button', { name: en.savePreview }))
  expect((await screen.findByRole('alert')).textContent).toBe(en.audienceUnavailable)
  expect(screen.getByRole('checkbox', { checked: true, name: /Creator/ })).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: en.savePreview }))
  await screen.findByText(en.audienceSaved)
  expect(fetch.mock.calls.filter(([, init]) => init.method === 'POST').map(([url]) => url.searchParams.get('action')))
    .toEqual(['audience', 'audience'])
})

function versionTransport(state: 'pending' | 'failed' | 'published', audience: 'selected' | 'all') {
  const stable = { ...publication, state: 'published', current: true, version_audience: true, audience: 'all',
    listing_blocked_by_version: true, testers: [] }
  const candidate = { ...publication, id: 2, version: '1.1.0', current: state === 'published', state, audience,
    version_audience: true, testers: audience === 'selected' ? [user] : [] }
  const inventory = { package_name: publication.package_name, latest_version: candidate.version, owner_id: 7,
    current_market_version: candidate.version, versions: [{ version: candidate.version }, ...Array.from({ length: 5 }, (_, i) =>
      ({ version: '1.0.' + String(i + 1) })), { version: stable.version }] }
  let promoted = false
  const fetch = vi.fn(async (url: URL, init: RequestInit) => {
    switch (url.searchParams.get('action')) {
      case 'packages': return Response.json({ packages: [inventory] })
      case 'publications': return Response.json({ publications: promoted ? [
        { ...candidate, current: true, state: 'published', audience: 'all', testers: [] },
        { ...stable, current: false, state: 'superseded' },
      ] : [candidate, stable] })
      case 'users': return Response.json({ users: [user] })
      case 'list-with-audience':
      case 'audience':
        promoted = (JSON.parse(init.body as string) as { audience: string }).audience === 'all'
        return Response.json({})
      default: return Response.json({})
    }
  })
  vi.stubGlobal('__DSH_TRANSPORT__', { fetch })
  return fetch
}

it('lists a new version for testers while keeping the public release visible in the collapsed history', async () => {
  const fetch = versionTransport('pending', 'all')
  render(<AdminSection role="admin" userId="1" t={t}/>)
  fireEvent.click(await screen.findByRole('button', { name: en.listPreview }))
  expect(screen.getByText(en.versionPreviewHint)).toBeTruthy()
  expect(screen.getByText(en.publicVersion + ' 1.0.0')).toBeTruthy()
  expect(screen.getByText('1.0.0')).toBeTruthy()
  expect(screen.queryByText(en.versionBlocked)).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: en.search }))
  fireEvent.click(await screen.findByRole('checkbox', { name: /Creator/ }))
  fireEvent.click(screen.getByRole('button', { name: en.listPreview }))
  await screen.findByText(en.queued)
  const writes = fetch.mock.calls.filter(([, init]) => init.method === 'POST')
  expect(writes).toHaveLength(1)
  expect(writes[0]?.[0].searchParams.get('action')).toBe('list-with-audience')
  expect(writes[0]?.[0].searchParams.get('id')).toBe('2')
  expect(JSON.parse(writes[0]?.[1].body as string)).toEqual({ audience: 'selected', tester_ids: [7] })
})

it('protects the public release and promotes only the current preview on confirmation', async () => {
  const fetch = versionTransport('published', 'selected')
  render(<AdminSection role="admin" userId="1" t={t}/>)
  await screen.findByText(en.previewVersion + ' 1.1.0')
  expect(screen.getByText(en.publicVersion + ' 1.0.0')).toBeTruthy()
  expect(screen.getAllByRole('button', { name: en.delist })).toHaveLength(1)
  expect(screen.queryByText(en.versionBlocked)).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: en.audience }))
  fireEvent.click(screen.getByRole('tab', { name: en.everyone }))
  expect(screen.getByText(en.versionPublicHint)).toBeTruthy()
  expect(fetch.mock.calls.filter(([, init]) => init.method === 'POST')).toHaveLength(0)
  fireEvent.click(screen.getByRole('button', { name: en.openToAll }))
  await screen.findByText(en.publicVersion + ' 1.1.0')
  const writes = fetch.mock.calls.filter(([, init]) => init.method === 'POST')
  expect(writes).toHaveLength(1)
  expect(writes[0]?.[0].searchParams.get('action')).toBe('audience')
  expect(writes[0]?.[0].searchParams.get('id')).toBe('2')
  expect(JSON.parse(writes[0]?.[1].body as string)).toEqual({ audience: 'all', tester_ids: [] })
  expect(screen.queryByRole('button', { name: en.audience })).toBeNull()
})

it('requests explicit public listing only after confirmation', async () => {
  const fetch = versionTransport('pending', 'all')
  render(<AdminSection role="admin" userId="1" t={t}/>)
  fireEvent.click(await screen.findByRole('button', { name: en.listAll }))
  expect(screen.getByText(en.versionPublicHint)).toBeTruthy()
  expect(fetch.mock.calls.some(([, init]) => init.method === 'POST')).toBe(false)
  fireEvent.click(screen.getByRole('button', { name: en.listAll }))
  await screen.findByText(en.publicVersion + ' 1.1.0')
  const [write] = fetch.mock.calls.filter(([, init]) => init.method === 'POST')
  expect(write?.[0].searchParams.get('action')).toBe('list-with-audience')
  expect(JSON.parse(write?.[1].body as string)).toEqual({ audience: 'all', tester_ids: [] })
})

it('retains the tester list after a failed private submission', async () => {
  const fetch = versionTransport('failed', 'selected')
  render(<AdminSection role="admin" userId="1" t={t}/>)
  fireEvent.click(await screen.findByRole('button', { name: en.listPreview }))
  expect(screen.getByRole('checkbox', { name: /Creator/ }).hasAttribute('checked')).toBe(true)
  expect(screen.queryByRole('button', { name: en.listAll })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: en.listPreview }))
  await screen.findByText(en.queued)
  const [write] = fetch.mock.calls.filter(([, init]) => init.method === 'POST')
  expect(JSON.parse(write?.[1].body as string)).toEqual({ audience: 'selected', tester_ids: [7] })
})
