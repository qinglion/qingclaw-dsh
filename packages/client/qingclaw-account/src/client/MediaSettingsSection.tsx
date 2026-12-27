/** Per-kind device preferences populated by the signed-in account's website catalog. */
import { HarnessError } from '@deepseek-ai/dsh-error'
import { useCallback, useEffect, useRef, useState } from 'react'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { AccountSettingsInjected } from './AccountSettingsSection.tsx'
import css from './AccountSettingsSection.module.css'

const kinds = ['image', 'video', 'audio'] as const
type Kind = typeof kinds[number]
type Props = PropsRuntime<'settings.section'> & PropsLocale<'qingclaw.account'>
  & InjectFace<Pick<AccountSettingsInjected, 'hooks'>>
interface Catalog {
  selected: string
  models: { id: string; display_name?: string; provider?: string; default?: boolean }[]
}

async function catalogRequest(kind: Kind, signal: AbortSignal, id?: string): Promise<Catalog> {
  const url = new URL('api/qingclaw-media/models', document.baseURI)
  url.searchParams.set('kind', kind)
  const shell = globalThis as typeof globalThis & { __DSH_TRANSPORT__?: { fetch?: typeof fetch } }
  const send = shell.__DSH_TRANSPORT__?.fetch ?? globalThis.fetch
  const response = await send(url, {
    method: id === undefined ? 'GET' : 'POST', signal,
    ...(id === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id }) }),
  })
  if (!response.ok) {
    const value: unknown = await response.json().catch(() => null)
    const error = value && typeof value === 'object' && 'error' in value ? value.error : undefined
    throw new HarnessError(typeof error === 'string' && error ? error : 'HTTP ' + String(response.status), 'QINGCLAW_MEDIA_SETTINGS_UNAVAILABLE')
  }
  return await response.json() as Catalog
}

function ModelField({ kind, t, revision }: { kind: Kind; t: Props['t']; revision: number }) {
  const [catalog, setCatalog] = useState<Catalog>()
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  const active = useRef<AbortSignal | undefined>(undefined)
  useEffect(() => {
    const controller = new AbortController()
    active.current = controller.signal
    setSaving(false)
    setError('')
    setCatalog(undefined)
    void catalogRequest(kind, controller.signal).then((value) => {
      if (!controller.signal.aborted) setCatalog(value)
    }).catch((e: unknown) => {
      if (!controller.signal.aborted) setError(e instanceof Error ? e.message : String(e))
    })
    return () => {
      active.current = undefined
      controller.abort()
    }
  }, [kind, revision])
  const save = async (id: string) => {
    const signal = active.current
    if (!signal) return
    setSaving(true)
    setError('')
    try {
      const updated = await catalogRequest(kind, signal, id)
      if (!signal.aborted) setCatalog(updated)
    } catch (e) {
      if (!signal.aborted) setError(e instanceof Error ? e.message : String(e))
    } finally {
      if (!signal.aborted) setSaving(false)
    }
  }
  const models = catalog?.models ?? []
  const preferred = models.find(item => item.default) ?? models[0]
  const selected = catalog?.selected ?? ''
  return <div className={css.mediaField}>
    <label htmlFor={'qingclaw-media-' + kind}>{t(kind)}</label>
    <select id={'qingclaw-media-' + kind} disabled={!catalog || saving || (!models.length && !selected)}
      value={selected} onChange={(event) => { void save(event.target.value) }}>
      <option value="">{preferred ? t('mediaDefault') + ' · ' + (preferred.display_name || preferred.id)
        : catalog ? t('mediaEmpty') : t('mediaLoading')}</option>
      {selected && !models.some(item => item.id === selected) && <option disabled value={selected}>{selected} · {t('mediaRemoved')}</option>}
      {models.map(item => <option key={item.id} value={item.id}>
        {item.display_name || item.id}{item.provider ? ' · ' + item.provider : ''}
      </option>)}
    </select>
    {error && <span className={css.hint} role="alert">{error}</span>}
  </div>
}

/** Choose the generation model independently of the current chat model. */
export function MediaSettingsSection({ t, useAccount }: Props) {
  const signedIn = useAccount(value => value.signedIn)
  const generation = useAccount(value => value.generation)
  const [revision, setRevision] = useState(0)
  const refresh = useCallback(() => { setRevision(n => n + 1) }, [])
  return <section className={css.page}>
    <h2 className={css.heading}>{t('mediaNav')}</h2>
    <p className={css.hint}>{t(signedIn ? 'mediaHint' : 'signedOutHint')}</p>
    {signedIn && kinds.map(kind => <ModelField key={String(generation) + '/' + kind} kind={kind} t={t} revision={revision} />)}
    {signedIn && <div className={css.actions}><Button onClick={refresh}>{t('refresh')}</Button></div>}
  </section>
}
