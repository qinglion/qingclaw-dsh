/** Personal skill management and the read-only built-in directory. */
import { useCallback, useId, useMemo, useState, type ChangeEvent, type KeyboardEvent, type ReactNode } from 'react'
import {
  Button, IconRefreshOutlineRegular, IconSearchOutlineRegular, IconSkillOutlineRegular,
  IconCodeOutlineRegular, IconListPenOutlineRegular, IconPackageAddOutlineRegular, IconSparkleRegular,
  IconPlusOutlineRegular, IconTrashOutlineRegular, Input, Modal, Switch,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { SkillChange } from '../types.ts'
import type { NS, WorkbenchLocaleKey } from './locales.ts'
import { aliasKey, saveAlias, skillIndex, useSkills, type SkillDirectory, type SkillRow } from './skill-directory.ts'
import { WorkbenchTabs } from './WorkbenchTabs.tsx'
import css from './WorkbenchPage.module.css'

type Props = PropsLocale<typeof NS> & { directory: SkillDirectory }
type Dialog = { kind: 'import' } | { kind: 'details' | 'remove'; skill: SkillRow }
const categories = ['builtin', 'mine'] as const

function SkillIcon({ skill }: { skill: SkillRow }) {
  if (skill.builtin) {
    switch (skill.name) {
      case 'office': return <IconListPenOutlineRegular size={20} />
      case 'dsh-upgrade-plugin': return <IconPackageAddOutlineRegular size={20} />
      case 'qingclaw-frontend-design': return <IconCodeOutlineRegular size={20} />
      case 'qingclaw-skill-creator': return <IconSparkleRegular size={20} />
    }
  }
  return <IconSkillOutlineRegular size={20} />
}

type FileAction = Exclude<SkillChange['action'], 'import'>

function SkillCard({ row, t, busy, edit, askDelete, changeFile, invoke }: PropsLocale<typeof NS> & {
  row: SkillRow
  busy: boolean
  edit: (skill: SkillRow) => void
  askDelete: (skill: SkillRow) => void
  changeFile: (skill: SkillRow, action: FileAction) => void
  invoke: ((skill: SkillRow) => void) | undefined
}) {
  const open = useCallback(() => { edit(row) }, [edit, row])
  const requestDelete = useCallback(() => { askDelete(row) }, [askDelete, row])
  const toggle = useCallback((enabled: boolean) => {
    changeFile(row, enabled ? 'enable' : 'disable')
  }, [changeFile, row])
  const choose = useCallback(() => { invoke?.(row) }, [invoke, row])
  return <article className={css.skillCard} aria-label={row.title}>
    <div className={css.skillHeader}>
      <span className={css.skillIcon} data-skill={row.builtin ? row.name : undefined}><SkillIcon skill={row} /></span>
      <button type="button" className={css.skillName} title={row.title} disabled={busy} onClick={open}>
        <strong>{row.title}</strong>
      </button>
      {row.managed && <Switch checked={row.enabled} label={t('enableToggle', { name: row.title })}
        disabled={busy} onChange={toggle} />}
    </div>
    <p className={css.skillSummary}>{row.summary}</p>
    <div className={css.skillFooter}>
      <div className={css.cardTools}>
        <Button size="sm" variant="ghost" disabled={busy} onClick={open}>
          {row.builtin ? t('skillDetails') : t('aliasAction')}
        </Button>
        {row.managed && <Button size="sm" variant="ghost" disabled={busy} onClick={requestDelete}
          className={css.deleteSkill} title={t('skillRemove')} aria-label={t('skillRemove')}
          icon={<IconTrashOutlineRegular size={15} />} />}
      </div>
      {!row.enabled && <span>{t('disabled')}</span>}
      {row.enabled && invoke && <Button size="sm" variant="outline" disabled={busy} onClick={choose}>
        {t('skillUse')}</Button>}
    </div>
  </article>
}

/** @param props - workbench locale and skill operations. @returns the two local skill groups. */
export function SkillManager({ directory, t }: Props): ReactNode {
  const tabs = useId()
  const [category, select] = useState<typeof categories[number]>('builtin')
  const [query, search] = useState('')
  const [dialog, show] = useState<Dialog>()
  const [error, report] = useState<WorkbenchLocaleKey>()
  const [busy, setBusy] = useState(false)
  const [alias, setAlias] = useState('')
  const [content, setContent] = useState('')
  const [version, rename] = useState(0)
  const { result, refresh } = useSkills(directory, 'manager')
  const index = useMemo(() => {
    if (!result || result === 'failed') return
    return skillIndex(result, t)
  }, [result, t, version])
  const filtering = query.trim() !== ''
  const rows = index?.search(query).filter(row => filtering || row.builtin === (category === 'builtin')) ?? []
  const close = useCallback(() => { show(undefined); report(undefined) }, [])
  const edit = useCallback((skill: SkillRow) => {
    report(undefined)
    setAlias(skill.alias)
    show({ kind: 'details', skill })
  }, [])
  const save = useCallback(() => {
    if (dialog?.kind !== 'details') return
    try {
      saveAlias(dialog.skill, alias)
      rename(n => n + 1)
      close()
    } catch {
      report('preferenceError')
    }
  }, [alias, close, dialog])
  const apply = useCallback(async (change: SkillChange) => {
    setBusy(true)
    report(undefined)
    try {
      const outcome = await directory.change(change)
      if (outcome === 'invalid') return report('skillInvalid')
      if (outcome === 'conflict') return report('skillConflict')
      if (outcome !== 'done') return report('skillFailed')
      if (change.action === 'import') { search(''); select('mine') }
      if (change.action === 'remove' && dialog?.kind === 'remove') {
        try { saveAlias(dialog.skill, '') } catch {
          // The file has already been deleted. Only local preferences need attention.
          close()
          refresh()
          report('preferenceError')
          return
        }
      }
      close()
      refresh()
    } catch {
      report('skillFailed')
    } finally {
      setBusy(false)
    }
  }, [directory, dialog, close, refresh])
  const changeFile = useCallback((row: SkillRow, action: FileAction) => {
    if (row.managed && row.path) void apply({ action, name: row.name, path: row.path, enabled: row.enabled })
  }, [apply])
  const load = async (file: File) => {
    report(undefined)
    setContent('')
    if (file.size > 1024 * 1024) { report('skillInvalid'); return }
    setBusy(true)
    try { setContent(await file.text()) } catch { report('skillInvalid') }
    finally { setBusy(false) }
  }
  const invoke = useCallback((skill: SkillRow) => {
    if (!directory.insert?.(skill.name)) report('skillBlocked')
  }, [directory])
  const changeCategory = useCallback((value: typeof categories[number]) => {
    select(value)
    search('')
    report(undefined)
  }, [])
  const changeQuery = useCallback((event: ChangeEvent<HTMLInputElement>) => { search(event.currentTarget.value) }, [])
  const clear = useCallback(() => { search('') }, [])
  const reload = useCallback(() => { report(undefined); refresh() }, [refresh])
  const openImport = useCallback(() => { setContent(''); report(undefined); show({ kind: 'import' }) }, [])
  const submit = useCallback(() => { void apply({ action: 'import', content }) }, [apply, content])
  const changeAlias = useCallback((event: ChangeEvent<HTMLInputElement>) => { setAlias(event.currentTarget.value) }, [])
  const aliasKeyDown = useCallback((event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter' && !event.nativeEvent.isComposing) save()
  }, [save])
  const askDelete = useCallback((skill: SkillRow) => {
    if (!skill.managed) return
    report(undefined)
    show({ kind: 'remove', skill })
  }, [])
  const confirm = useCallback(() => {
    if (dialog?.kind === 'details') askDelete(dialog.skill)
  }, [dialog, askDelete])
  const remove = useCallback(() => {
    if (!busy && dialog?.kind === 'remove') changeFile(dialog.skill, 'remove')
  }, [busy, dialog, changeFile])
  const failure = error && <p role="alert" className={css.error}>{t(error)}</p>
  const cancel = <Button variant="outline" disabled={busy} onClick={close}>{t('cancel')}</Button>
  const dismiss = useCallback(() => { if (!busy) close() }, [busy, close])
  const empty = category === 'mine' ? t('noPersonal') : t('noBuiltin')
  return <>
    <div className={css.toolbar}>
      <p>{t('skillHint')}</p>
      <div className={css.skillActions}>
        <Input type="search" icon={<IconSearchOutlineRegular size={16} />} className={css.skillSearch as string}
          value={query} onChange={changeQuery}
          aria-label={t('skillSearch')} placeholder={t('skillSearch')} />
        <Button variant="primary" disabled={busy} icon={<IconPlusOutlineRegular size={16} />}
          onClick={openImport}>{t('skillImport')}</Button>
        <Button size="sm" variant="ghost" icon={<IconRefreshOutlineRegular size={15} />} disabled={busy || !result}
          aria-label={t('skillRefresh')} title={t('skillRefresh')} onClick={reload} />
      </div>
    </div>
    <WorkbenchTabs id={tabs} value={category} label={t('skills')} disabled={busy}
      options={categories.map(value => ({
        value, label: t(value),
        count: result && result !== 'failed' ? result.filter(row => row.builtin === (value === 'builtin')).length : 0,
      }))}
      onChange={changeCategory} />
    <section role="tabpanel" id={`${tabs}-${category}-panel`} aria-labelledby={`${tabs}-${category}`}
      aria-busy={busy || !result}>
      {!dialog && failure}
      {!result && <p className={css.empty} role="status">{t('skillsLoading')}</p>}
      {result === 'failed' && <p className={css.error} role="alert">{t('skillsFailed')}</p>}
      {index && !rows.length && <div className={css.empty}><p>{filtering ? t('skillEmpty') : empty}</p>
        {filtering && <Button size="sm" variant="outline" onClick={clear}>{t('resetFilters')}</Button>}
        {!filtering && category === 'mine' && <p>{t('skillGuide')}</p>}
      </div>}
      <div className={css.grid}>
        {rows.map(row => <SkillCard key={aliasKey(row) + row.enabled} row={row} t={t} busy={busy}
          edit={edit} askDelete={askDelete} changeFile={changeFile} invoke={directory.insert ? invoke : undefined} />)}
      </div>
    </section>
    {dialog?.kind === 'details' && <Modal open className={css.skillModal as string} title={dialog.skill.title} closeLabel={t('close')} onClose={dismiss}
      footer={<>
        {dialog.skill.managed && <Button variant="ghost" size="sm" className={css.danger} disabled={busy}
          onClick={confirm}>{t('skillRemove')}</Button>}
        {cancel}
        {!dialog.skill.builtin && <Button variant="primary" disabled={busy} onClick={save}>
          {t('saveAlias')}</Button>}
      </>}>
      <div className={css.skillDetails}>
        <code>/{dialog.skill.name}</code>
        <p>{dialog.skill.summary}</p>
        {!dialog.skill.builtin && <>
          <label>{t('skillAlias')}
            <Input data-modal-autofocus maxLength={40} placeholder={dialog.skill.name} value={alias}
              aria-label={t('skillAlias')} onChange={changeAlias}
              onKeyDown={aliasKeyDown} />
          </label>
          <small>{t('aliasHint')}</small>
          {!dialog.skill.managed && <small>{t('skillExternal')}</small>}
          {dialog.skill.path && <code>{dialog.skill.path}</code>}
        </>}
        {failure}
      </div>
    </Modal>}
    {dialog?.kind === 'remove' && <Modal open tone="warning" className={css.skillModal as string}
      title={t('skillRemove')} closeLabel={t('close')} onClose={dismiss}
      description={t('removeMessage', { name: dialog.skill.alias ? `${dialog.skill.alias} (/${dialog.skill.name})` : `/${dialog.skill.name}` })}
      footer={<>
        <Button data-modal-autofocus variant="outline" disabled={busy} onClick={close}>{t('cancel')}</Button>
        <Button variant="primary" className={css.dangerButton} disabled={busy}
          onClick={remove}>{t('confirmDelete')}</Button>
      </>}>{failure}</Modal>}
    {dialog?.kind === 'import' && <Modal open className={css.skillModal as string} title={t('skillImport')} closeLabel={t('close')} onClose={dismiss}
      description={t('skillGuide')} footer={<>{cancel}<Button variant="primary" disabled={busy || !content.trim()}
        onClick={submit}>{t('skillImport')}</Button></>}>
      <div className={css.skillDetails}>
        <input type="file" accept=".md,text/markdown" disabled={busy} aria-label={t('chooseFile')}
          onChange={(event) => { const file = event.currentTarget.files?.[0]; if (file) void load(file) }} />
        <textarea rows={9} disabled={busy} value={content} aria-label={t('skillPaste')} placeholder={t('skillPaste')}
          onChange={(event) => { setContent(event.currentTarget.value) }} />
        {failure}
      </div>
    </Modal>}
  </>
}
