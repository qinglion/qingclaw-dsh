import { useCallback, useState, type FormEvent } from 'react'
import { Button, Input } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { CollaboratorChange, RegistryPackage } from '../types.ts'
import type { QingClawAdminLocaleKey } from './locales.ts'
import { useList } from './use-list.ts'
import css from './AdminSection.module.css'

interface Props {
  t: PropsLocale<'qingclaw.admin'>['t']
  packageName: string
  owner: number
  users: RegistryPackage['collaborators']
  ids: readonly number[]
  busy: boolean
  mutate: (action: string, params: Record<string, string>, done: QingClawAdminLocaleKey, change: CollaboratorChange) => Promise<boolean>
}

/**
 * Manage the accounts allowed to publish versions of one package.
 * @param props - The current inventory, localized labels and management action.
 * @returns A collapsed publisher list or its editor.
 */
export function Collaborators(props: Props) {
  const [open, setOpen] = useState(false)
  const toggle = useCallback(() => { setOpen(value => !value) }, [])
  return <>
    <Button size="sm" variant="ghost" aria-expanded={open} disabled={props.busy} onClick={toggle}>
      {props.t('collaborators')} · {props.ids.length}
    </Button>
    {open && <Editor {...props}/>}
  </>
}

function Editor({ t, owner, packageName, users, ids, busy, mutate }: Props) {
  const [query, setQuery] = useState<string | null>(null)
  const [revision, refresh] = useState(0)
  const results = useList('users', query, revision)
  const reset = useCallback(() => { setQuery(null) }, [])
  const search = useCallback((event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const value = new FormData(event.currentTarget).get('q')
    if (typeof value !== 'string' || !value.trim()) return
    setQuery(value.trim())
    refresh(current => current + 1)
  }, [])
  const change = useCallback(async (id: number, operation: CollaboratorChange['operation']) => {
    const saved = await mutate('collaborator', {}, operation === 'add' ? 'collaboratorAdded' : 'collaboratorRemoved',
      { package_name: packageName, owner_id: owner, user_id: id, operation })
    if (saved) reset()
  }, [mutate, owner, packageName, reset])
  const names = new Map(users?.map(user => [user.id, user.name]))
  const candidates = results.rows.filter(user => user.id !== owner && !ids.includes(user.id)
    && (user.role === 'creator' || user.role === 'admin'))
  return <section className={css.audience} aria-label={t('collaborators')}>
    <p className={css.feedback}>{t('collaboratorHint')}</p>
    {ids.map(id => <PublisherRow key={id} id={id} name={names.get(id)} operation="remove" t={t} busy={busy} change={change}/>)}
    <form className={css.row} onSubmit={search}>
      <Input name="q" className={css.testerQuery ?? ''} aria-label={t('testerQuery')} placeholder={t('testerQuery')}
        disabled={busy} required onChange={reset}/>
      <Button size="sm" type="submit" variant="outline" disabled={busy}>{t('search')}</Button>
    </form>
    {query && (results.loading ? <p className={css.feedback}>{t('loading')}</p>
      : results.error ? <p role="alert">{t('unavailable')}</p>
        : !candidates.length ? <p className={css.feedback}>{t('noUsers')}</p>
          : <div className={css.testers}>
            {candidates.map(user => <PublisherRow key={user.id} id={user.id} name={user.name || user.email}
              operation="add" t={t} busy={busy} change={change}/>)}
          </div>)}
  </section>
}

function PublisherRow({ id, name, operation, t, busy, change }: Pick<Props, 't' | 'busy'> & {
  id: number
  name: string | null | undefined
  operation: CollaboratorChange['operation']
  change: (id: number, operation: CollaboratorChange['operation']) => Promise<void>
}) {
  const [confirm, setConfirm] = useState(false)
  const ask = useCallback(() => { setConfirm(true) }, [])
  const cancel = useCallback(() => { setConfirm(false) }, [])
  const save = useCallback(() => { void change(id, operation) }, [id, operation, change])
  const add = operation === 'add'
  return <div className={css.rowHeader}>
    <p>{[name, '#' + String(id)].filter(Boolean).join(' · ')}</p>
    {confirm ? <div className={css.actions}>
      <Button size="sm" variant="outline" disabled={busy} onClick={cancel}>{t('cancel')}</Button>
      <Button size="sm" variant="primary" disabled={busy} onClick={save}>{t(add ? 'confirmAdd' : 'confirmRemove')}</Button>
    </div> : <Button size="sm" variant="outline" disabled={busy} onClick={ask}>{t(add ? 'addPublisher' : 'removePublisher')}</Button>}
  </div>
}
