// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { ComponentProps } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { AdminSection } from '../src/client/AdminSection.tsx'
import { en } from '../src/client/locales.ts'
import type { CollaboratorChange } from '../src/types.ts'

afterEach(() => { cleanup(); vi.unstubAllGlobals() })
const t = ((key: keyof typeof en) => en[key]) as ComponentProps<typeof AdminSection>['t']
const name = '@qinglion/notes'
const people = [
  { id: 8, name: 'Owner', role: 'creator' }, { id: 9, name: 'Writer', role: 'creator' },
  { id: 10, name: 'Reader', role: 'user' }, { id: 12, name: 'Editor', role: 'admin' },
]

function mount(reject = false) {
  let ids = [9]
  const writes: CollaboratorChange[] = []
  vi.stubGlobal('__DSH_TRANSPORT__', { fetch: async (url: URL, init: RequestInit) => {
    const action = url.searchParams.get('action')
    if (action === 'packages') return Response.json({ packages: [
      { package_name: name, owner_id: 8, collaborator_ids: ids, collaborators: people.filter(p => ids.includes(p.id)), versions: [] },
      { package_name: '@qinglion/older', owner_id: 9, versions: [] },
      { package_name: '@qinglion/unassigned', owner_id: null, collaborator_ids: [], versions: [] },
    ] })
    if (action === 'users') return Response.json({ users: people })
    if (action === 'collaborator') {
      const row = JSON.parse(init.body as string) as CollaboratorChange
      writes.push(row)
      if (reject) return Response.json({ error: 'owner_changed' }, { status: 409 })
      ids = row.operation === 'add' ? [...ids, row.user_id] : ids.filter(id => id !== row.user_id)
      return Response.json({ collaborator_ids: ids })
    }
    return Response.json({ publications: [], claims: [] })
  } })
  render(<AdminSection role="admin" userId="7" t={t}/>)
  return writes
}

const button = (text: string) => screen.findByRole('button', { name: text })

it('grants and revokes publishing for an eligible account without changing ownership', async () => {
  const writes = mount()
  fireEvent.click(await button(en.collaborators + ' · 1'))
  expect(screen.getAllByRole('button', { name: /Collaborators/ })).toHaveLength(1)
  expect(screen.getByText('Writer · #9')).toBeTruthy()
  fireEvent.change(screen.getByLabelText(en.testerQuery), { target: { value: 'Editor' } })
  fireEvent.click(await button(en.search))
  expect(await screen.findByText('Editor · #12')).toBeTruthy()
  expect(screen.queryByText('Owner · #8')).toBeNull()
  expect(screen.queryByText('Reader · #10')).toBeNull()
  expect(screen.getAllByText('Writer · #9')).toHaveLength(1)
  fireEvent.click(await button(en.addPublisher))
  fireEvent.click(await button(en.cancel))
  expect(writes).toEqual([])
  fireEvent.click(await button(en.addPublisher))
  fireEvent.click(await button(en.confirmAdd))
  await button(en.collaborators + ' · 2')
  await screen.findByText(en.collaboratorAdded)
  const editor = await screen.findByText('Editor · #12')
  fireEvent.click(editor.parentElement!.querySelector('button')!)
  fireEvent.click(await button(en.confirmRemove))
  await screen.findByText(en.collaboratorRemoved)
  await waitFor(() => { expect(screen.queryByText('Editor · #12')).toBeNull() })
  expect(screen.getByText('Maintainer #8')).toBeTruthy()
  expect(screen.getByText('Writer · #9')).toBeTruthy()
  expect(writes).toEqual(['add', 'remove'].map(operation => ({ package_name: name, owner_id: 8, user_id: 12, operation })))
})

it('preserves the publisher list and reports a stale package owner', async () => {
  mount(true)
  fireEvent.click(await button(en.collaborators + ' · 1'))
  fireEvent.click(await button(en.removePublisher))
  fireEvent.click(await button(en.confirmRemove))
  expect((await screen.findByRole('alert')).textContent).toBe(en.reloadPackage)
  expect(screen.getByText('Writer · #9')).toBeTruthy()
  expect(screen.queryByText(en.collaboratorRemoved)).toBeNull()
})
