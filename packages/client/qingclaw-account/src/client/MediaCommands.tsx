import { useEffect, useMemo, useRef, useState } from 'react'
import type { CommandRowProps } from '@deepseek-ai/dsh-client-ui-chat/client'
import type { CommandClaim, SessionInput } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import { mediaApi } from './media-api.ts'
import css from './MediaCommands.module.css'

export const mediaCommands = ['image', 'video', 'speech'] as const
export type MediaCommand = typeof mediaCommands[number]
type Locale = PropsLocale<'qingclaw.account'>
const labelKey = { image: 'image', video: 'video', speech: 'audio' } as const

export interface MediaModeActions {
  choose(command: MediaCommand, signal: AbortSignal): Promise<void>
}

/** Install one leading chip, keeping the existing argument, references and attachments. */
export async function chooseMediaMode(
  input: SessionInput,
  resolve: (token: string, signal: AbortSignal) => Promise<CommandClaim | undefined>,
  command: MediaCommand,
  signal: AbortSignal,
  unavailable: string,
): Promise<void> {
  const before = input.state.getSnapshot()
  try {
    const claim = await resolve('/' + command, signal)
    if (signal.aborted) return
    // The existing leading command chip occupies one detect-coordinate.
    if (claim && input.beginCommand(claim, { start: 0, end: before.claim ? 1 : 0, draftRev: before.draftRev })) {
      input.focus()
      return
    }
  } catch {
    if (signal.aborted) return
  }
  input.notify('error', unavailable)
}

type ModeProps = PropsRuntime<'conversation.input.left'> & Locale & MediaModeActions

/** Session-local media command selector in the composer toolbar. */
export function MediaModeSelect({ useInput, inputActions, choose, t }: ModeProps) {
  const phase = useInput(state => state.phase)
  const claim = useInput(state => state.claim)
  const chipEnd = useInput(state => state.claim && state.draft[state.claim.token.trimEnd().length] === ' ' ? 2 : 1)
  const active = claim && mediaCommands.find(name => name === claim.name)
  const request = useRef<AbortController>()
  useEffect(() => () => { request.current?.abort() }, [])
  const change = (value: string) => {
    request.current?.abort()
    if (value === '') {
      // Remove the chip and its single inserted separator. Later chips stay intact.
      if (active) inputActions.insertText('', { start: 0, end: chipEnd, draftRev: inputActions.captureInsertion().draftRev })
      return
    }
    const command = mediaCommands.find(name => name === value)
    if (command) {
      const controller = new AbortController()
      request.current = controller
      void choose(command, controller.signal)
    }
  }
  return <select className={css.mode} aria-label={t('mediaMode')} title={t('mediaMode')}
    disabled={phase !== 'plain' && phase !== 'claimed'} value={active ?? ''} onChange={event => change(event.currentTarget.value)}>
    <option value="">{t('mediaChat')}</option>
    {mediaCommands.map(name => <option key={name} value={name}>{t(labelKey[name])}</option>)}
  </select>
}

interface Generation {
  id: string
  status: 'queued' | 'in_progress' | 'completed' | 'failed'
  links: string[]
  model?: string
  error?: string
}

function parseGeneration(value: unknown): Generation | undefined {
  if (!value || typeof value !== 'object' || !('id' in value) || typeof value.id !== 'string'
    || !/^mc_[\w-]+$/.test(value.id) || !('status' in value)) return
  const status = value.status
  if (status !== 'queued' && status !== 'in_progress' && status !== 'completed' && status !== 'failed') return
  const links: string[] = []
  if ('data' in value && Array.isArray(value.data)) {
    for (const item of value.data) {
      if (!item || typeof item.url !== 'string') continue
      try {
        const url = new URL(item.url)
        if (url.protocol === 'https:' && !url.username && !url.password) links.push(url.href)
      } catch { /* Skip malformed URLs while preserving the other outputs. */ }
    }
  }
  return { id: value.id, status, links,
    ...('model' in value && typeof value.model === 'string' ? { model: value.model } : {}),
    ...('error' in value && typeof value.error === 'string' ? { error: value.error } : {}) }
}

function MediaOutput({ initial, command, t }: Locale & { initial: Generation; command: MediaCommand }) {
  const [latest, setLatest] = useState(initial)
  const [error, setError] = useState<string>()
  const [retry, setRetry] = useState(0)
  useEffect(() => {
    if (command !== 'video' || (initial.status !== 'queued' && initial.status !== 'in_progress')) return
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout>
    const poll = async () => {
      try {
        const response = await mediaApi('result', { id: initial.id }, { signal: controller.signal })
        if (!response.ok) {
          if (!controller.signal.aborted) setError('HTTP ' + response.status)
          return
        }
        const result = parseGeneration(await response.json())
        if (controller.signal.aborted) return
        if (result?.id !== initial.id) {
          setError('')
          return
        }
        setLatest(result)
        if (result.status === 'queued' || result.status === 'in_progress') timer = setTimeout(() => { void poll() }, 6000)
      } catch {
        if (!controller.signal.aborted) setError('')
      }
    }
    void poll()
    return () => { controller.abort(); clearTimeout(timer) }
  }, [command, initial.id, initial.status, retry])
  if (error !== undefined) return <div role="alert">
    {t('mediaPollError')} {error}
    <button type="button" onClick={() => { setError(undefined); setRetry(n => n + 1) }}>{t('mediaRetry')}</button>
  </div>
  if (latest.status === 'failed') return <p role="alert">{latest.error || t('mediaFailed')}</p>
  if (latest.status !== 'completed') return <p role="status">{t(latest.status === 'queued' ? 'mediaQueued' : 'mediaRunning')}</p>
  if (!latest.links.length) return <p>{t('mediaNoResult')}</p>
  return <>{latest.links.map((url, index) => <div key={url + index} className={css.result}>
    {command === 'image' ? <img src={url} alt={t('image')} loading="lazy" referrerPolicy="no-referrer" />
      : command === 'video' ? <video src={url} controls preload="metadata" aria-label={t('video')} />
        : <audio src={url} controls preload="metadata" aria-label={t('audio')} />}
    <a href={url} target="_blank" rel="noopener noreferrer">{t('mediaOpen')}</a>
  </div>)}</>
}

/** Render media command results from the durable command/run and command/done events. */
export function MediaCommandView({ node, t }: CommandRowProps & Locale) {
  const command = mediaCommands.find(name => name === node.name)
  const text = node.outcome?.text
  const result = useMemo(() => {
    if (!text || node.outcome?.kind !== 'success') return
    try { return parseGeneration(JSON.parse(text)) } catch { return undefined }
  }, [text, node.outcome?.kind])
  if (!command) return null
  return <section className={css.card} aria-label={t(labelKey[command])}>
    <strong>{t(labelKey[command])}{result?.model ? ' · ' + result.model : ''}</strong>
    {node.args?.trim() && <p className={css.prompt}>{node.args.trim()}</p>}
    {node.outcome === null ? <p role="status">{t('mediaRunning')}</p>
      : node.outcome.kind === 'error' ? <p role="alert">{text || t('mediaFailed')}</p>
        : result ? <MediaOutput key={result.id + result.status} initial={result} command={command} t={t} />
          : <p>{t('mediaNoResult')}</p>}
  </section>
}
