/** Native media controls backed by versioned, seekable workspace requests. */
import type { Context } from '@deepseek-ai/cordis'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import { useCallback, useState } from 'react'
import { mediaExtensions, mediaType, WORKSPACE_MEDIA_PATH } from '../../media.ts'
import type { DocumentContent, DocumentPreviewProps } from '../document/contract.ts'
import { failureLine } from '../failure-line.ts'
import { LoadingIndicator } from '../LoadingIndicator.tsx'
import { hostFileOf } from '../rpc.ts'
import common from '../TextPreview.module.css'
import css from './media.module.css'

/** Registration key for local audio and video. */
export const MEDIA_BODY_ID = '@deepseek-ai/dsh-client-ui-sidebar-documentpreview/media'

type MediaProps = Pick<DocumentPreviewProps, 'content' | 'resourceAddress' | 'useResource'> & PropsLocale<'sidebarDocumentPreview'>

/** @param props - Session file and tab revision. @returns A player once file metadata is available. */
export function MediaBody({ content, resourceAddress, useResource, t }: MediaProps) {
  const { value, failure } = useResource<'file'>(resourceAddress)
  const { sessionId, path, hostId } = hostFileOf(resourceAddress)
  const type = mediaType(path)
  if (content.kind !== 'renderer' || !type) return null
  if (!value) {
    if (failure) return <p className={common.statusLine} role="status">{failureLine(t, failure)}</p>
    return <LoadingIndicator label={t('loading')} />
  }
  // A retry needs a fresh media URL even when the file version has not changed.
  const query = new URLSearchParams({ sessionId, path, v: value.version, revision: String(content.revision) })
  if (hostId !== undefined) query.set('hostId', hostId)
  const source = `${WORKSPACE_MEDIA_PATH.slice(1)}?${query}`
  return <Player key={source} source={source} version={value.version} audio={type.startsWith('audio/')}
    name={path.split(/[\\/]/u).pop() ?? path} content={content} t={t} />
}

function Player({ source, version, audio, name, content, t }: PropsLocale<'sidebarDocumentPreview'> & {
  source: string
  version: string
  audio: boolean
  name: string
  content: Extract<DocumentContent, { kind: 'renderer' }>
}) {
  const [failed, setFailed] = useState(false)
  const bind = useCallback((element: HTMLMediaElement | null) => {
    if (!element) return
    element.src = source
    return () => {
      // A detached media element can keep playing and issuing range requests.
      element.removeAttribute('src')
      element.load()
    }
  }, [source])
  const props = {
    ref: bind, controls: true, preload: 'metadata', 'aria-label': name,
    onLoadedMetadata: () => { content.loaded(version) },
    onError: () => { content.failed(); setFailed(true) },
  }
  return <div className={css.player}>
    {audio ? <audio {...props} /> : <video playsInline {...props} />}
    {failed && <p className={common.statusLine} role="status">
      <span>{t('error.media')}</span>
      <button type="button" className={common.action} onClick={content.reload}>{t('retry')}</button>
    </p>}
  </div>
}

/** @param ctx - Document preview registry and right sidebar slots for this client. */
export function apply(ctx: Context): void {
  const t = ctx.locale.bind('sidebarDocumentPreview')
  ctx.effect(() => ctx.documentPreviews.register({
    id: MEDIA_BODY_ID, extensions: mediaExtensions, binaryExtensions: mediaExtensions, title: () => t('viewer.media'),
    priority: 'builtin', loading: 'renderer', wrap: false,
  }))
  ctx.effect(() => ctx.slots.inject('sidebar.right.tab.document', () => ctx.slots.register(
    { name: 'sidebar.right.tab.document', key: MEDIA_BODY_ID, locale: 'sidebarDocumentPreview' }, MediaBody,
  )))
}
