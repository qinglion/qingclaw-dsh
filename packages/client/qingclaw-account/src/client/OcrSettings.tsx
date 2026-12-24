/** Desktop OCR diagnostics and withdrawal of earlier submissions. */
import { useCallback, useId, useRef, useState } from 'react'
import { Button, Modal, Switch } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { AccountKey } from './locales.ts'
import css from './OcrSettings.module.css'

type Props = PropsLocale<'qingclaw.account'>
type Diagnostics = { enabled: boolean; locked: boolean }

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u
const failure: Partial<Record<number, AccountKey>> = {
  401: 'ocrSignIn', 403: 'ocrForbidden', 404: 'ocrNotFound', 422: 'ocrInvalidId', 429: 'ocrRateLimit',
}

async function request(route: 'diagnostics' | 'withdraw', signal: AbortSignal, body?: object): Promise<Response | undefined> {
  const shell = globalThis as typeof globalThis & { dshDesktop?: unknown; __DSH_TRANSPORT__?: { fetch?: typeof fetch } }
  const url = new URL('api/qingclaw-ocr/' + route, document.baseURI)
  const local = url.protocol === 'dsh-app:' && url.host === 'app'
  const loopback = ['http:', 'https:'].includes(url.protocol) && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  if (shell.dshDesktop === undefined || !(local || loopback)) return
  const send = shell.__DSH_TRANSPORT__?.fetch ?? globalThis.fetch
  return send(url, {
    signal, redirect: 'error', cache: 'no-store', method: body ? 'POST' : 'GET',
    ...(body && { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  })
}

function DiagnosticsRow({ t }: Props) {
  const hint = useId()
  const current = useRef<AbortController | null>(null)
  const [status, setStatus] = useState<Diagnostics>()
  const [busy, setBusy] = useState(true)
  const [failed, setFailed] = useState(false)
  const read = useCallback(async (enabled?: boolean) => {
    current.current?.abort()
    const controller = new AbortController()
    current.current = controller
    setBusy(true)
    setFailed(false)
    try {
      const response = await request('diagnostics', controller.signal, enabled === undefined ? undefined : { enabled })
      const data: unknown = response?.ok ? await response.json() : undefined
      if (controller.signal.aborted) return
      if (data && typeof data === 'object' && 'enabled' in data && typeof data.enabled === 'boolean'
        && 'locked' in data && typeof data.locked === 'boolean') {
        setStatus({ enabled: data.enabled, locked: data.locked })
      } else setFailed(true)
    } catch {
      if (!controller.signal.aborted) setFailed(true)
    } finally {
      if (!controller.signal.aborted) setBusy(false)
    }
  }, [])
  const mount = useCallback((node: HTMLDivElement | null) => {
    if (node) void read()
    else current.current?.abort()
  }, [read])
  const setEnabled = useCallback((next: boolean) => { void read(next) }, [read])
  const refresh = useCallback(() => { void read() }, [read])
  return <div ref={mount} className={css.row} aria-busy={busy}>
    <div>
      <div>{t('ocrDiagnostics')}</div>
      <p className={css.hint} id={hint}>{t('ocrDiagnosticsHint')} {status?.locked && t('ocrLocked')}</p>
      {failed && <div className={css.actions}><span role="alert">{t('ocrDiagnosticsError')}</span>
        <Button size="sm" onClick={refresh}>{t('refresh')}</Button>
      </div>}
    </div>
    <Switch label={t('ocrDiagnostics')} checked={status?.enabled ?? false} disabled={!status || busy || status.locked || failed}
      describedBy={hint} onChange={setEnabled} />
  </div>
}

/** Only the owner can change the diagnostic preference. */
export function OcrSettings({ t }: Props) {
  if ((globalThis as typeof globalThis & { dshDesktop?: unknown }).dshDesktop === undefined) return null
  return <section className={css.panel}><DiagnosticsRow t={t} /></section>
}

/** Older clients issued receipts. Withdrawing one requires just its ID and the original login. */
export function WithdrawOcrSample({ t, close }: Props & { close: () => void }) {
  const [value, setValue] = useState('')
  const [busy, setBusy] = useState(false)
  const [withdrawn, setWithdrawn] = useState(false)
  const [error, setError] = useState<AccountKey>()
  const active = useRef<AbortController | null>(null)
  const cooldown = useRef<number | undefined>(undefined)
  const dispose = useCallback((node: HTMLDivElement | null) => {
    if (!node) {
      active.current?.abort()
      window.clearTimeout(cooldown.current)
    }
  }, [])
  const id = value.trim().toLowerCase()
  const valid = uuid.test(id)
  const limited = error === 'ocrRateLimit'
  const withdraw = useCallback(async () => {
    if (!valid || active.current || limited || withdrawn) return
    const controller = new AbortController()
    active.current = controller
    setBusy(true)
    setError(undefined)
    try {
      const response = await request('withdraw', controller.signal, { submissionId: id })
      controller.signal.throwIfAborted()
      if (response?.status !== 200) {
        if (response?.status === 429) cooldown.current = window.setTimeout(() => { setError(undefined) }, 30_000)
        setError(failure[response?.status ?? 0] ?? 'ocrUnconfirmed')
        return
      }
      const result: unknown = await response.json()
      if (controller.signal.aborted) return
      if (result && typeof result === 'object' && 'submissionId' in result && result.submissionId === id
        && 'withdrawn' in result && result.withdrawn === true) setWithdrawn(true)
      else setError('ocrUnconfirmed')
    } catch {
      if (!controller.signal.aborted) setError('ocrUnconfirmed')
    } finally {
      active.current = null
      if (!controller.signal.aborted) setBusy(false)
    }
  }, [id, valid, limited, withdrawn])
  const confirmWithdrawal = useCallback(() => { void withdraw() }, [withdraw])
  return <Modal open title={t('ocrPrevious')} closeLabel={t('ledgerClose')} onClose={close}
    footer={withdrawn ? <Button onClick={close}>{t('ledgerClose')}</Button> :
      <Button variant="primary" disabled={!valid || busy || limited} onClick={confirmWithdrawal}>{t('ocrWithdraw')}</Button>}>
    <div ref={dispose} className={css.panel} aria-busy={busy}>
      {withdrawn ? <p role="status">{t('ocrWithdrawn')}</p> : <>
        <label>{t('ocrId')}
          <input type="text" autoComplete="off" spellCheck={false} disabled={busy || limited} maxLength={64} value={value}
            onChange={(event) => { setValue(event.target.value); setError(undefined) }} />
        </label>
        {id && !valid && <p role="status">{t('ocrInvalidId')}</p>}
        {busy && <p role="status">{t('mediaLoading')}</p>}
        {error && <p role="alert">{t(error)}</p>}
      </>}
    </div>
  </Modal>
}
