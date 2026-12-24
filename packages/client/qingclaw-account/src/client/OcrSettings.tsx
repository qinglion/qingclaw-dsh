/** Desktop OCR diagnostics, local exports and user-initiated sample transfers. */
import { useCallback, useId, useRef, useState, type CSSProperties, type PointerEvent } from 'react'
import { Button, Checkbox, Switch } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { AccountKey } from './locales.ts'
import css from './OcrSettings.module.css'

type Props = PropsLocale<'qingclaw.account'>
type Crop = { left: number; top: number; width: number; height: number }
type ImagePage = { url: string; width: number; height: number }
type Sample = { png: string; json: string; name: string }
type Action = 'sample' | 'upload' | 'withdraw'
type Submission = { id: string; status: 'unconfirmed' | 'uploaded' | 'withdrawn' }
type Diagnostics = { enabled: boolean; locked: boolean }
const fields = ['left', 'top', 'width', 'height'] as const
const labels = { left: 'ocrLeft', top: 'ocrTop', width: 'ocrWidth', height: 'ocrHeight' } as const
const empty: Crop = { left: 0, top: 0, width: 0, height: 0 }

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u
const failure: Partial<Record<number, AccountKey>> = {
  401: 'ocrSignIn', 403: 'ocrForbidden', 404: 'ocrNotFound', 409: 'ocrConflict',
  413: 'ocrTooLarge', 422: 'ocrInvalid', 429: 'ocrRateLimit', 503: 'ocrUnconfirmed',
}

async function request(route: 'diagnostics' | Action, signal: AbortSignal, body?: object): Promise<Response | undefined> {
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

function inside(page: ImagePage, box: Crop): boolean {
  const { left, top, width, height } = box
  return fields.every(field => Number.isSafeInteger(box[field])) && left >= 0 && top >= 0
    && width > 0 && height > 0 && width <= 4096 && height <= 512 && width * height * 4 <= page.width * page.height
    && left + width <= page.width && top + height <= page.height
}

function position(event: PointerEvent<HTMLDivElement>, image: ImagePage) {
  const box = event.currentTarget.getBoundingClientRect()
  return {
    x: Math.max(0, Math.min(image.width, Math.round((event.clientX - box.left) * image.width / box.width))),
    y: Math.max(0, Math.min(image.height, Math.round((event.clientY - box.top) * image.height / box.height))),
  }
}

function Selection({ image, crop, change, t }: Props & { image: ImagePage; crop: Crop; change: (crop: Crop) => void }) {
  const start = useRef<{ x: number; y: number; id: number } | null>(null)
  const drag = (event: PointerEvent<HTMLDivElement>) => {
    const first = start.current
    if (first?.id !== event.pointerId) return
    const { x, y } = position(event, image)
    change({ left: Math.min(first.x, x), top: Math.min(first.y, y), width: Math.abs(x - first.x), height: Math.abs(y - first.y) })
  }
  const valid = inside(image, crop)
  return <div className={css.group}>
    <p>{t('ocrSelect')}</p>
    <div className={css.canvas} style={{
      '--page-width': String(image.width) + 'px', '--page-ratio': image.width / image.height,
    } as CSSProperties} onPointerDown={(event) => {
      if (event.button !== 0 || start.current) return
      event.currentTarget.setPointerCapture(event.pointerId)
      start.current = { ...position(event, image), id: event.pointerId }
      change(empty)
    }} onPointerMove={drag} onPointerUp={(event) => { drag(event); start.current = null }}
    onLostPointerCapture={() => { start.current = null }}>
      <img src={image.url} alt={t('ocrPageImage')} draggable={false} />
      {crop.width > 0 && crop.height > 0 && <span style={{
        left: String(crop.left * 100 / image.width) + '%', top: String(crop.top * 100 / image.height) + '%',
        width: String(crop.width * 100 / image.width) + '%', height: String(crop.height * 100 / image.height) + '%',
      }} />}
    </div>
    <div className={css.coordinates}>
      {fields.map(field => <label key={field}>{t(labels[field])}
        <input type="number" min={field === 'width' || field === 'height' ? 1 : 0}
          value={Number.isFinite(crop[field]) ? crop[field] : ''}
          onChange={(event) => { change({ ...crop, [field]: event.target.valueAsNumber }) }} />
      </label>)}
    </div>
    {valid ? <div className={css.preview}>
      <svg role="img" aria-label={t('ocrPreview')} viewBox={[crop.left, crop.top, crop.width, crop.height].join(' ')}
        width={crop.width} height={crop.height} preserveAspectRatio="xMinYMin meet">
        <image href={image.url} width={image.width} height={image.height} />
      </svg>
    </div> : <p role="status">{t('ocrBounds')}</p>}
  </div>
}

function Receipt({ t, submission, busy, withdraw }: Props & {
  submission: Submission
  busy: boolean
  withdraw: () => void
}) {
  const [copyStatus, setCopyStatus] = useState<'ocrCopied' | 'ocrManualCopy'>()
  const copy = useCallback(() => {
    void (async () => {
      try {
        await navigator.clipboard.writeText(submission.id)
        setCopyStatus('ocrCopied')
      } catch {
        setCopyStatus('ocrManualCopy')
      }
    })()
  }, [submission.id])
  return <div className={css.receipt}>
    <div role="status">
      {submission.status === 'uploaded' && t('ocrUploaded')}
      {submission.status === 'withdrawn' && t('ocrWithdrawn')}
    </div>
    <div className={css.actions}>
      <span>{t('ocrId')}</span><code>{submission.id}</code>
      <Button size="sm" variant="outline" onClick={copy}>{t('ocrCopy')}</Button>
      {submission.status === 'uploaded' && <Button size="sm" disabled={busy} onClick={withdraw}>{t('ocrWithdraw')}</Button>}
    </div>
    {copyStatus && <p role="status">{t(copyStatus)}</p>}
  </div>
}

function SampleEditor({ t }: Props) {
  const active = useRef<AbortController | null>(null)
  const cooldown = useRef<number | undefined>(undefined)
  const dispose = useCallback((node: HTMLDivElement | null) => {
    if (!node) {
      active.current?.abort()
      window.clearTimeout(cooldown.current)
    }
  }, [])
  const [image, setImage] = useState<ImagePage>()
  const [page, setPage] = useState(1)
  const [crop, setCrop] = useState(empty)
  const [text, setText] = useState('')
  const [approved, setApproved] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<AccountKey>()
  const [sample, setSample] = useState<Sample>()
  const [submission, setSubmission] = useState<Submission>()
  const [prior, setPrior] = useState<string>()
  const [withdrawn, setWithdrawn] = useState<string>()
  const [limited, setLimited] = useState(false)
  const priorId = prior?.trim().toLowerCase()
  const priorPanel = useId()
  const invalidate = useCallback(() => {
    active.current?.abort()
    setApproved(false)
    setBusy(false)
    setError(undefined)
    setSample(undefined)
    setSubmission(undefined)
  }, [])
  const changeCrop = useCallback((value: Crop) => { invalidate(); setCrop(value) }, [invalidate])
  const consent = useCallback((next: boolean) => {
    setApproved(next)
    if (!next) setSample(undefined)
  }, [])
  const togglePrior = useCallback(() => {
    setPrior(value => value === undefined ? '' : undefined)
    setWithdrawn(undefined)
    setError(undefined)
  }, [])
  const clear = useCallback(() => {
    invalidate()
    setImage(undefined)
    setPrior(undefined)
    setWithdrawn(undefined)
    setText('')
    setPage(1)
    setCrop(empty)
  }, [invalidate])
  const choose = (file: File) => {
    clear()
    if (!['image/png', 'image/jpeg'].includes(file.type) || !file.size || file.size > 20 * 1024 * 1024) {
      setError('ocrImageError')
      return
    }
    const reader = new FileReader()
    const controller = new AbortController()
    active.current = controller
    setBusy(true)
    const failed = () => {
      if (!controller.signal.aborted) { setError('ocrImageError'); setBusy(false) }
    }
    reader.onerror = failed
    reader.onload = () => {
      if (controller.signal.aborted) return
      const url = reader.result
      if (typeof url !== 'string') { failed(); return }
      const preview = new Image()
      preview.onerror = failed
      preview.onload = () => {
        if (controller.signal.aborted) return
        const { naturalWidth: width, naturalHeight: height } = preview
        if (!width || !height || width * height > 64_000_000) { failed(); return }
        setImage({ url, width, height })
        setBusy(false)
      }
      preview.src = url
    }
    controller.signal.addEventListener('abort', () => { reader.abort() }, { once: true })
    reader.readAsDataURL(file)
  }
  const valid = image && inside(image, crop) && Number.isSafeInteger(page) && page > 0 && text.trim().length > 0
  const sent = submission && submission.status !== 'unconfirmed'
  const run = useCallback(async (action: Action, withdrawalId?: string) => {
    if (busy || (action !== 'sample' && limited)) return
    if (action === 'withdraw') {
      if (!withdrawalId || !uuid.test(withdrawalId) || withdrawalId === withdrawn) return
    } else if (!image || !valid || !approved || (action === 'upload' && sent)) return
    active.current?.abort()
    const controller = new AbortController()
    active.current = controller
    setBusy(true)
    setError(undefined)
    try {
      let id = withdrawalId
      let body: object
      if (action === 'withdraw') {
        body = { submissionId: id }
      } else {
        if (!image) return
        body = { image: image.url.slice(image.url.indexOf(',') + 1), page, crop, text, userApproved: true }
        if (action === 'upload') {
          // Keep the same ID across uncertain retries. Only a draft change starts a new submission.
          id = submission?.id ?? globalThis.crypto.randomUUID()
          setSubmission({ id, status: 'unconfirmed' })
          body = { ...body, submissionId: id, uploadApproved: true }
        }
      }
      const response = await request(action, controller.signal, body)
      controller.signal.throwIfAborted()
      if (response?.status !== 200) {
        if (response?.status === 429 && action !== 'sample') {
          setLimited(true)
          cooldown.current = window.setTimeout(() => { setLimited(false) }, 30_000)
        }
        setError(action === 'sample' ? 'ocrExportError' : failure[response?.status ?? 0] ?? 'ocrUnconfirmed')
        return
      }
      const result: unknown = await response.json()
      if (controller.signal.aborted) return
      if (action === 'sample') {
        if (result && typeof result === 'object' && 'png' in result && typeof result.png === 'string'
          && /^iVBORw0KGgo[A-Za-z0-9+/]*={0,2}$/u.test(result.png)
          && 'json' in result && typeof result.json === 'string' && result.json.trim() === JSON.stringify({ text })) {
          setSample({ png: result.png, json: result.json, name: 'ocr-' + String(Date.now()) })
        } else setError('ocrExportError')
      } else if (!id || !result || typeof result !== 'object' || !('submissionId' in result) || result.submissionId !== id
        || (action === 'withdraw' && (!('withdrawn' in result) || result.withdrawn !== true))) {
        setError('ocrUnconfirmed')
      } else if (action === 'upload') {
        setSubmission({ id, status: 'uploaded' })
      } else {
        setWithdrawn(id)
        if (submission?.id === id) setSubmission({ id, status: 'withdrawn' })
      }
    } catch {
      if (!controller.signal.aborted) setError(action === 'sample' ? 'ocrExportError' : 'ocrUnconfirmed')
    } finally {
      if (!controller.signal.aborted) setBusy(false)
    }
  }, [image, valid, approved, busy, limited, page, crop, text, submission, sent, withdrawn])
  const prepare = useCallback(() => { void run('sample') }, [run])
  const upload = useCallback(() => { void run('upload') }, [run])
  const withdraw = useCallback(() => { void run('withdraw', submission?.id) }, [run, submission])
  const withdrawPrior = useCallback(() => { void run('withdraw', priorId) }, [run, priorId])
  return <div className={css.editor} ref={dispose} aria-busy={busy}>
    <div className={css.group}>
      <p>{t('ocrLocal')}</p>
      <p>{t('ocrShare')}</p>
      <div className={css.actions}>
        <label className={css.file}>{t('ocrChoose')}
          <input type="file" disabled={busy} accept="image/png,image/jpeg" onChange={(event) => {
            const file = event.target.files?.[0]
            event.target.value = ''
            if (file) choose(file)
          }} />
        </label>
        {(image || prior !== undefined || error) && <Button size="sm" disabled={busy} onClick={clear}>{t('ocrClear')}</Button>}
      </div>
    </div>
    {image && <fieldset disabled={busy} className={css.draft}>
      <Selection t={t} image={image} crop={crop} change={changeCrop} />
      <div className={css.correction}>
        <label>{t('ocrPage')}<input type="number" min={1} value={Number.isFinite(page) ? page : ''}
          onChange={(event) => { invalidate(); setPage(event.target.valueAsNumber) }} /></label>
        <label>{t('ocrText')}<input type="text" maxLength={512} value={text} autoComplete="off" spellCheck={false}
          onChange={(event) => { invalidate(); setText(event.target.value) }} /></label>
      </div>
      <Checkbox label={t('ocrApprove')} checked={approved} disabled={!valid || busy} onChange={consent} />
      <div className={css.actions}>
        {!sent && <Button variant="primary" disabled={!valid || !approved || busy || limited} onClick={upload}>{t('ocrUpload')}</Button>}
        {!sample && <Button variant="outline" disabled={!valid || !approved || busy} onClick={prepare}>{t('ocrPrepare')}</Button>}
        {sample && <>
          <a download={sample.name + '.png'} href={'data:image/png;base64,' + sample.png}>{t('ocrPng')}</a>
          <a download={sample.name + '.json'} href={'data:application/json;charset=utf-8,' + encodeURIComponent(sample.json)}>{t('ocrJson')}</a>
        </>}
      </div>
    </fieldset>}
    {submission && <Receipt t={t} submission={submission} busy={busy || limited} withdraw={withdraw} />}
    <div className={css.prior}>
      <div><Button size="sm" variant="outline" aria-expanded={prior !== undefined} aria-controls={priorPanel}
        disabled={busy} onClick={togglePrior}>{t(prior === undefined ? 'ocrPrevious' : 'cancel')}</Button></div>
      <div id={priorPanel} hidden={prior === undefined}>
        {prior !== undefined && <div className={css.group}>
          <label className={css.group}>{t('ocrId')}
            <input type="text" autoComplete="off" spellCheck={false} disabled={busy} maxLength={64} value={prior}
              onChange={(event) => { setPrior(event.target.value); setError(undefined) }} />
          </label>
          {priorId && !uuid.test(priorId) && <p role="status">{t('ocrInvalidId')}</p>}
          {priorId && priorId === withdrawn ? <p role="status">{t('ocrWithdrawn')}</p> :
            <div><Button variant="outline" disabled={busy || limited || !priorId || !uuid.test(priorId)}
              onClick={withdrawPrior}>{t('ocrWithdraw')}</Button></div>}
        </div>}
      </div>
    </div>
    {busy && <p role="status">{t('mediaLoading')}</p>}
    {limited && <p role="alert">{t('ocrRateLimit')}</p>}
    {error && error !== 'ocrRateLimit' && <p role="alert">{t(error)}</p>}
  </div>
}

/** Device-owned settings. Closing the editor also discards the in-memory preview and consent. */
export function OcrSettings({ t }: Props) {
  const [open, setOpen] = useState(false)
  const id = useId()
  const toggle = useCallback(() => { setOpen(previous => !previous) }, [])
  if ((globalThis as typeof globalThis & { dshDesktop?: unknown }).dshDesktop === undefined) return null
  return <section className={css.panel}>
    <DiagnosticsRow t={t} />
    <div><Button size="sm" variant="outline" aria-expanded={open} aria-controls={id}
      onClick={toggle}>{t(open ? 'ocrClose' : 'ocrOpen')}</Button></div>
    <div id={id} hidden={!open}>{open && <SampleEditor t={t} />}</div>
  </section>
}
