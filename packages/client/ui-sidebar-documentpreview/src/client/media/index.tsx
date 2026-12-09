import type { Context } from '@deepseek-ai/cordis'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import { useEffect, useState } from 'react'
import type { DocumentPreviewProps } from '../document/contract.ts'
import { hostFileOf } from '../rpc.ts'
import css from './media.module.css'

const formats: Readonly<Record<string, string>> = {
  mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime',
  mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', m4a: 'audio/mp4', aac: 'audio/aac', flac: 'audio/flac',
}

/** Registration key for local audio and video. */
export const MEDIA_BODY_ID = '@deepseek-ai/dsh-client-ui-sidebar-documentpreview/media'

/** @param props - Authorized file contents and resource address. @returns A player for the local document. */
export function MediaBody({ content, resourceAddress, t }: Pick<DocumentPreviewProps, 'content' | 'resourceAddress'> & PropsLocale<'sidebarDocumentPreview'>) {
  const path = hostFileOf(resourceAddress).path
  const name = path.split(/[\\/]/u).pop() ?? path
  const type = formats[name.split('.').pop()?.toLowerCase() ?? '']
  const bytes = content.kind === 'bytes' ? content.data : undefined
  const [loaded, setLoaded] = useState<{ url: string; bytes: Uint8Array<ArrayBuffer>; type: string }>()
  const [failed, setFailed] = useState('')
  useEffect(() => {
    if (!bytes || !type) return
    const url = URL.createObjectURL(new Blob([bytes], { type }))
    setLoaded({ url, bytes, type })
    return () => URL.revokeObjectURL(url)
  }, [bytes, type])
  if (!loaded || loaded.bytes !== bytes || loaded.type !== type || !type) return null
  const source = loaded.url
  const props = { controls: true, src: source, preload: 'metadata', 'aria-label': name, onError: () => setFailed(source) }
  return <div className={css.player}>
    {type.startsWith('audio/') ? <audio key={source} {...props} /> : <video key={source} playsInline {...props} />}
    {failed === source && <p role="status">{t('unsupportedFile')}</p>}
  </div>
}

/** @param ctx - Document preview registry and right sidebar slots for this client. */
export function apply(ctx: Context): void {
  const t = ctx.locale.bind('sidebarDocumentPreview')
  const extensions = Object.keys(formats)
  ctx.effect(() => ctx.documentPreviews.register({
    id: MEDIA_BODY_ID, extensions, binaryExtensions: extensions, title: () => t('viewer.media'),
    priority: 'builtin', loading: 'bytes-complete', wrap: false,
  }))
  ctx.effect(() => ctx.slots.inject('sidebar.right.tab.document', () => ctx.slots.register(
    { name: 'sidebar.right.tab.document', key: MEDIA_BODY_ID, locale: 'sidebarDocumentPreview' }, MediaBody,
  )))
}
