/** Durable, owner-scoped delivery of paid media to the calling workspace. */
import { Buffer } from 'node:buffer'
import { createHash, randomUUID } from 'node:crypto'
import { isIP } from 'node:net'
import { posix } from 'node:path'
import type { FileSystem, FsTarget, FsVersion } from '@deepseek-ai/dsh-fs'
import type { SandboxPolicyService } from '@deepseek-ai/dsh-sandbox-policy'
import { HarnessError, LlmError } from '@deepseek-ai/dsh-llm'
import { MediaArgumentError, type MediaKind } from './media.ts'
import type { MediaLogin } from './media-login.ts'
import { normalizedMediaOutputDirectory } from './media-output-path.ts'

const labels = { image: '图片', video: '视频', audio: '语音' }
const types: Record<string, string> = {
  'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif', 'image/avif': 'avif',
  'video/mp4': 'mp4', 'video/webm': 'webm', 'video/quicktime': 'mov',
  'audio/mpeg': 'mp3', 'audio/wav': 'wav', 'audio/x-wav': 'wav', 'audio/ogg': 'ogg', 'audio/flac': 'flac',
  'audio/mp4': 'm4a', 'audio/aac': 'aac', 'audio/pcm': 'pcm', 'audio/webm': 'webm',
}
const digest = (value: Uint8Array | string): string => createHash('sha256').update(value).digest('hex')
const record = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const failed = (error: unknown): string => error instanceof Error ? error.message.replace(/https?:\/\/[^\s]+/giu, '远端文件') : '保存素材失败。'
const limit = (kind: MediaKind): number => (kind === 'video' ? 256 : 64) * 1024 * 1024
type WritePolicy = ReturnType<SandboxPolicyService['resolve']>
type Destination = { directory: string; file?: string; title?: string }

/** File provider, writable session root and policy captured for this invocation. */
export interface MediaWorkspace {
  files: FileSystem
  cwd: string
  sessionId: string
  login: MediaLogin
  signal: AbortSignal
  policy?: WritePolicy
  videoContent?: (task: string, signal?: AbortSignal) => Promise<Response>
}

/** Optional per-call output override, relative to the current workspace. */
export interface MediaOutput { output_dir?: string; output_path?: string; title?: string }

/** Common model tool arguments for selecting the workspace destination. */
export const mediaOutputProperties = {
  title: { type: 'string', description: 'Optional short descriptive title for the generated file.' },
  output_dir: { type: 'string', description: 'Optional workspace-relative folder. By default save to the active session workspace under 生成素材, organized by media type.' },
  output_path: { type: 'string', description: 'Optional workspace-relative filename for one result. Use only when explicitly requested, and omit output_dir.' },
} as const

function relativePath(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) throw new MediaArgumentError('请输入工作区内的有效相对路径。')
  const path = normalizedMediaOutputDirectory(value)
  if (path.split('/').some(part => /[. ]$/u.test(part) && part !== '.' || /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/iu.test(part))) {
    throw new MediaArgumentError('文件名或目录名在当前工作区不可用。')
  }
  if (path.toLowerCase() === '.dsh' || path.toLowerCase().startsWith('.dsh/')) throw new MediaArgumentError('请选择工作区内的素材目录。')
  return path
}

function destination(args: MediaOutput, preferred: string, kind: MediaKind): Destination {
  if (args.output_dir !== undefined && args.output_path !== undefined) throw new MediaArgumentError('output_dir 与 output_path 只能选择一项。')
  if (args.output_path !== undefined) {
    const file = relativePath(args.output_path)
    if (file === '.' || /[\\/]$/u.test(args.output_path)) throw new MediaArgumentError('output_path 需要提供文件名。')
    return { directory: posix.dirname(file), file }
  }
  return { directory: args.output_dir === undefined ? posix.join(relativePath(preferred), labels[kind]) : relativePath(args.output_dir) }
}

async function inside(work: MediaWorkspace, path: string): Promise<FsTarget> {
  const { files, cwd, signal } = work
  const root = await files.resolve(cwd, { signal })
  const target = await files.resolve(path, { cwd, signal })
  if (!files.contains(root, target)) throw new MediaArgumentError('保存目标必须位于当前会话工作区内。')
  return target
}

/** Validate the destination and test actual binary creation before charging for a generation.
 * @param work - Session directory and standing write policy.
 * @param args - Optional per-call destination.
 * @param preferred - Default workspace-relative output directory.
 * @param kind - Media kind used to organize the default directory.
 */
export async function checkMediaDestination(work: MediaWorkspace, args: MediaOutput, preferred: string, kind: MediaKind): Promise<void> {
  const plan = destination(args, preferred, kind)
  if (work.policy?.mode === 'read-only') throw new MediaArgumentError('当前会话是只读模式，请在可写工作区生成素材。')
  if (plan.file) {
    const file = await inside(work, plan.file)
    const stat = await work.files.stat(file, work.signal)
    if (stat?.type === 'directory') throw new MediaArgumentError('output_path 指向目录，请提供文件名或使用 output_dir。')
  }
  for (const directory of [plan.directory, '.dsh/qingclaw/media-output']) {
    const probe = await inside(work, posix.join(directory, '.qingclaw-write-' + randomUUID()))
    await work.files.writeBytes(probe, new Uint8Array(), { kind: 'createIfAbsent' }, work.signal, work.policy)
    // Remove only our exclusive, empty probe, even if cancellation arrived after publication.
    const version = (await work.files.stat(probe))?.version
    if (version) await work.files.deleteFile(probe, { version }, undefined, work.policy)
  }
}

function indexPath(work: MediaWorkspace, id: string, item?: string): string {
  return '.dsh/qingclaw/media-output/' + digest(JSON.stringify([work.login.scope, work.sessionId, id, item ?? 'destination'])) + '.json'
}
async function readIndex(work: MediaWorkspace, path: string): Promise<{ value: Record<string, unknown>; version: FsVersion } | undefined> {
  const target = await inside(work, path)
  const stat = await work.files.stat(target, work.signal)
  if (!stat || stat.type !== 'file' || (stat.size ?? Infinity) > 8192) return
  const stored: unknown = JSON.parse(await work.files.readText(target, work.signal))
  return record(stored) ? { value: stored, version: stat.version } : undefined
}
async function createIndex(work: MediaWorkspace, path: string, value: unknown, observed?: FsVersion): Promise<void> {
  try {
    const target = await inside(work, path)
    await work.login.current()
    await work.files.writeText(target, JSON.stringify(value),
      observed === undefined ? { kind: 'createIfAbsent' } : { kind: 'replaceIfVersion', version: observed }, work.signal, work.policy)
  } catch (error) {
    if (observed !== undefined && record(error) && error.code === 'FS_STALE_VERSION') {
      // A concurrent recovery may already have published this same file.
      if (JSON.stringify((await readIndex(work, path))?.value) === JSON.stringify(value)) return
    }
    if (!record(error) || error.code !== 'FS_NOT_OBSERVED') throw error
  }
}
function urlFor(source: string, base?: URL): URL {
  const url = new URL(source, base)
  const host = url.hostname.replace(/^\[|\]$/gu, '').replace(/\.$/u, '')
  if (url.protocol !== 'https:' || url.username || url.password || !host.includes('.') || isIP(host)
    || /(?:^|\.)(?:localhost|local|internal|localdomain|home\.arpa)$/iu.test(host)) {
    throw new HarnessError('媒体服务未返回有效的 HTTPS 素材地址。', 'MEDIA_INVALID_RESPONSE')
  }
  return url
}
async function download(
  item: Record<string, unknown>,
  kind: MediaKind,
  work: MediaWorkspace,
): Promise<{ bytes: Uint8Array; type: string }> {
  const max = limit(kind)
  let type = typeof item.content_type === 'string' ? item.content_type : ''
  const encoded = item.audio_base64 ?? item.b64_json
  if (typeof encoded === 'string') {
    if (!encoded.length || encoded.length > Math.ceil(max / 3) * 4 || !/^[A-Za-z0-9+/]+={0,2}$/u.test(encoded)) throw new HarnessError('素材的编码或大小无效。', 'MEDIA_INVALID_RESPONSE')
    const bytes = Buffer.from(encoded, 'base64')
    if (!bytes.length || bytes.length > max || bytes.toString('base64').replace(/=+$/u, '') !== encoded.replace(/=+$/u, '')) throw new HarnessError('素材的编码或大小无效。', 'MEDIA_INVALID_RESPONSE')
    return { bytes, type: type || (kind === 'audio' ? 'audio/mpeg' : 'image/png') }
  }
  const { signal } = work
  const task = item.video_task_id
  let url = typeof item.url === 'string' ? urlFor(item.url) : undefined
  for (let hop = 0; hop < 6; hop++) {
    let response: Response
    if (url) {
      response = await fetch(url, { signal, redirect: 'manual', credentials: 'omit', referrerPolicy: 'no-referrer' })
    } else if (kind === 'video' && typeof task === 'string' && work.videoContent) {
      // Only the fixed gateway route receives credentials. Redirects use the public download path.
      response = await work.videoContent(task, signal)
      type = 'video/mp4'
    } else {
      throw new HarnessError('媒体服务未返回素材文件。', 'MEDIA_INVALID_RESPONSE')
    }
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get('location')
      await response.body?.cancel()
      if (!location) throw new HarnessError('素材下载重定向缺少地址。', 'MEDIA_INVALID_RESPONSE')
      url = urlFor(location, url)
      continue
    }
    if (response.status !== 200 || !response.body) {
      await response.body?.cancel()
      throw new HarnessError('素材下载失败（HTTP ' + String(response.status) + '）。', 'MEDIA_DOWNLOAD_FAILED')
    }
    const advertised = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase()
    if (advertised && advertised !== 'application/octet-stream') type = advertised
    if (!type && url) {
      const ext = posix.extname(url.pathname).slice(1).toLowerCase()
      type = Object.keys(types).find(key => key.startsWith(kind + '/') && types[key] === ext) ?? ''
    }
    const declared = response.headers.get('content-length')
    const length = declared === null ? undefined : Number(declared)
    if (!type.startsWith(kind + '/') || !types[type]
      || (length !== undefined && (!Number.isSafeInteger(length) || length <= 0 || length > max))) {
      await response.body.cancel()
      throw new HarnessError('下载响应的文件类型或大小无效。', 'MEDIA_INVALID_RESPONSE')
    }
    const chunks: Uint8Array[] = []
    let size = 0
    const reader = response.body.getReader()
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        size += value.byteLength
        if (size > max) throw new HarnessError('素材超过文件大小限制。', 'MEDIA_SIZE_LIMIT')
        chunks.push(value)
      }
    } finally { await reader.cancel().catch(() => {}) }
    const encoding = response.headers.get('content-encoding')?.toLowerCase()
    if (!size || (length !== undefined && (!encoding || encoding === 'identity') && length !== size)) {
      throw new HarnessError('下载的素材不完整。', 'MEDIA_DOWNLOAD_INCOMPLETE')
    }
    return { bytes: Buffer.concat(chunks, size), type }
  }
  throw new HarnessError('素材下载重定向次数过多。', 'MEDIA_REDIRECT_LIMIT')
}

const pngEnd = Buffer.from('0000000049454e44ae426082', 'hex')

function checkPayload(bytes: Uint8Array, type: string): void {
  const file = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (type !== 'audio/pcm' && /^<(?:!doctype\s+html|html|head|body|title)(?:\s|>)/iu.test(file.toString('utf8', 0, 512).trimStart())) {
    throw new HarnessError('媒体服务返回了网页。', 'MEDIA_INVALID_RESPONSE')
  }
  // HTTP can report success on a short body if the sender also understated Content-Length.
  if (type === 'image/png' && file.length >= 8 && file.readBigUInt64BE() === 0x89504e470d0a1a0an && file.lastIndexOf(pngEnd) < 8) {
    throw new HarnessError('下载的素材不完整。', 'MEDIA_DOWNLOAD_INCOMPLETE')
  }
}

/** Finalize known streaming WAV size markers only after receiving the complete PCM16 payload. */
function finalizeSpeechWave(bytes: Uint8Array): void {
  const file = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (file.length < 44 || file.toString('latin1', 0, 4) !== 'RIFF' || file.toString('latin1', 8, 12) !== 'WAVE') return
  const riff = file.readUInt32LE(4)
  if (riff !== 0xffff_ffff && riff !== 0x7fff_ffbf) return
  let alignment = 0
  for (let offset = 12, count = 0; offset + 8 <= file.length && count < 1024; count++) {
    const tag = file.toString('latin1', offset, offset + 4)
    const size = file.readUInt32LE(offset + 4)
    const start = offset + 8
    if (tag === 'data') {
      const length = file.length - start
      if (!alignment || !length || length % alignment !== 0) return
      if (size !== (riff === 0xffff_ffff ? 0xffff_ffff : 0x7fff_ff9b)) return
      file.writeUInt32LE(file.length - 8, 4)
      file.writeUInt32LE(length, offset + 4)
      return
    }
    if (start + size > file.length) return
    if (tag === 'fmt ') {
      if (alignment || size < 16 || file.readUInt16LE(start) !== 1 || file.readUInt16LE(start + 14) !== 16) return
      alignment = file.readUInt16LE(start + 12)
      if (!alignment || alignment !== 2 * file.readUInt16LE(start + 2)) return
    }
    offset = start + size + size % 2
  }
}

async function saveItem(
  work: MediaWorkspace,
  id: string,
  kind: MediaKind,
  plan: Destination,
  item: Record<string, unknown>,
  index: number,
) {
  const key = indexPath(work, id, JSON.stringify([plan, index]))
  const entry = await readIndex(work, key)
  const cached = entry?.value
  let stale: FsVersion | undefined
  const published = (path: string, local: FsTarget, contentType: string) => ({
    path: local.displayPath, workspace_path: path, content_type: contentType,
    markdown: (kind === 'image' ? '!' : '') + '[' + labels[kind] + '](<./' + path.replaceAll('%', '%25').replaceAll('#', '%23') + '>)',
  })
  if (cached && typeof cached.path === 'string' && typeof cached.type === 'string') {
    const path = relativePath(cached.path)
    if (posix.dirname(path) === plan.directory && typeof cached.version === 'string' && cached.type.startsWith(kind + '/') && types[cached.type]) {
      const file = await inside(work, path)
      const stat = await work.files.stat(file, work.signal)
      if (stat?.type === 'file' && stat.version === cached.version) return published(path, file, cached.type)
      stale = entry.version
    }
  }
  const { bytes, type } = await download(item, kind, work)
  if (!type.startsWith(kind + '/') || !types[type]) throw new HarnessError('返回的素材类型与生成任务不匹配。', 'MEDIA_INVALID_RESPONSE')
  checkPayload(bytes, type)
  if (kind === 'audio' && types[type] === 'wav') finalizeSpeechWave(bytes)
  const ext = '.' + types[type]
  const title = plan.title ?? labels[kind]
  let basename = plan.file ? posix.basename(plan.file) : title + '-' + id
  // Leave bytes for the local provider's temporary directory, extension and collision suffix.
  if (!plan.file && Buffer.byteLength(basename) > 170) basename = title + '-' + digest(id)
  const inputExt = plan.file ? posix.extname(basename) : ''
  const stem = inputExt ? basename.slice(0, -inputExt.length) : basename
  const name = stem + (index === 0 ? '' : '-' + String(index + 1))
  const sha = digest(bytes)
  for (const filename of [name + ext, name + '-' + sha.slice(0, 12) + ext]) {
    const path = posix.join(plan.directory, filename)
    const target = await inside(work, path)
    await work.login.current()
    let version: FsVersion
    try {
      version = (await work.files.writeBytes(target, bytes, { kind: 'createIfAbsent' }, work.signal, work.policy)).version
    } catch (error) {
      if (!record(error) || error.code !== 'FS_NOT_OBSERVED') throw error
      const stat = await work.files.stat(target, work.signal)
      if (stat?.size !== bytes.length || digest(await work.files.readBytes(target, work.signal, limit(kind))) !== sha) continue
      version = stat.version
    }
    const stat = await work.files.stat(target, work.signal)
    if (!stat || stat.type !== 'file') throw new HarnessError('已保存的素材无法读取。', 'MEDIA_FILE_UNAVAILABLE')
    if (stat.version !== version) throw new HarnessError('保存期间素材文件已变更。', 'MEDIA_FILE_UNAVAILABLE')
    await createIndex(work, key, { path, type, version }, stale)
    if ((await work.files.stat(target, work.signal))?.version !== version) {
      throw new HarnessError('保存期间素材文件已变更。', 'MEDIA_FILE_UNAVAILABLE')
    }
    return published(path, target, type)
  }
  throw new HarnessError('同名文件已存在，请指定另一个保存位置。', 'MEDIA_FILE_CONFLICT')
}

/**
 * Check the identifier before using it as a file name or a request path segment.
 * @param id - Receipt or historical provider task ID.
 * @returns Whether this is a single path component suitable for polling and saving.
 */
export function validMediaId(id: unknown): id is string {
  if (typeof id !== 'string' || id === '.' || id === '..') return false
  if (id.startsWith('gm_') || id.startsWith('mc_')) return /^[a-zA-Z0-9_-]{1,200}$/u.test(id)
  return /^[a-zA-Z0-9_.-]{1,200}$/u.test(id)
}

/** Deliver one website receipt, saving terminal assets and retaining the first output location across restarts.
 * @param work - Calling session's live filesystem and permissions.
 * @param result - Existing generation receipt from the authenticated website.
 * @param kind - Website billing kind.
 * @param args - Optional explicit save destination.
 * @param preferred - Current default for tasks without an existing location.
 * @param hint - Original visual prompt or speech text supplying a short default file title.
 * @returns JSON for the model with local paths and accounting information.
 */
export async function mediaReceipt(
  work: MediaWorkspace,
  result: Record<string, unknown>,
  kind: MediaKind,
  args: MediaOutput,
  preferred: string,
  hint?: unknown,
): Promise<string> {
  const id = result.id
  if (!validMediaId(id)) throw new HarnessError('媒体服务未返回有效的素材任务编号。', 'MEDIA_INVALID_RESPONSE')
  if (result.status === 'failed') throw new LlmError(id + '：' + (typeof result.error === 'string' ? result.error : '媒体生成失败。'), 'UNKNOWN')
  if (!['queued', 'in_progress', 'completed'].includes(String(result.status))) throw new HarnessError('媒体服务返回未识别的素材任务状态。', 'MEDIA_INVALID_RESPONSE')
  const saved = []
  try {
    const planPath = indexPath(work, id)
    const old = (await readIndex(work, planPath))?.value
    const plan = !args.output_dir && !args.output_path && old
      ? destination(typeof old.file === 'string' ? { output_path: old.file } : { output_dir: String(old.directory) }, preferred, kind)
      : destination(args, preferred, kind)
    const title = args.title ?? old?.title ?? hint
    if (typeof title === 'string' && title.trim()) {
      const plain = title.normalize('NFC').replace(/[^\p{L}\p{M}\p{N}_-]+/gu, ' ').trim()
      plan.title = Array.from(plain).slice(0, 24).join('').trim() || labels[kind]
    }
    await createIndex(work, planPath, plan)
    const receipt = { id, model: result.model, status: result.status, billing: result.billing }
    if (result.status !== 'completed') return JSON.stringify(receipt)
    if (!Array.isArray(result.data) || !result.data.length) throw new HarnessError('媒体服务未返回生成文件。', 'MEDIA_INVALID_RESPONSE')
    for (const [index, item] of result.data.entries()) {
      if (!record(item)) throw new HarnessError('媒体服务返回了无效的素材文件。', 'MEDIA_INVALID_RESPONSE')
      const file = await saveItem(work, id, kind, plan, item, index)
      if (kind === 'image' && typeof item.z_index === 'number') {
        saved.push({ ...file, z_index: item.z_index, name: item.name, bounding_box: item.bounding_box })
      } else saved.push(file)
    }
    return JSON.stringify({ ...receipt, data: saved })
  } catch (error) {
    const partial = saved.length ? ' 已保存：' + saved.map(file => file.path).join('、') + '。' : ''
    const tool = id.startsWith('gm_') || id.startsWith('mc_') ? 'media_get' : 'video_get'
    throw new HarnessError(
      '媒体任务 ' + id + ' 的素材尚未全部保存。' + failed(error) + partial + ' 请使用 ' + tool + ' 查询同一编号并重试保存，无需重新生成。',
      'MEDIA_SAVE_INCOMPLETE', { cause: error },
    )
  }
}
