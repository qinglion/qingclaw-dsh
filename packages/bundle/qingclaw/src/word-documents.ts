/** A versioned view of authorized Word files shared by attachments, read and legacy Office calls. @module */
import { extname } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { FileSystem, FsInfo, FsTarget } from '@deepseek-ai/dsh-fs'
import type { DocumentReader } from '@deepseek-ai/dsh-tool-fs'
import type { Session } from '@deepseek-ai/dsh-session'
import { ToolArgsError } from '@deepseek-ai/dsh-tools'
import { createWordImages } from './word-images.ts'
import { withLegacyWord, wordSourceFor } from './word-legacy.ts'
import { parseWordPreview, type WordPreview, type WordSource } from './word-preview.ts'
import { installWordNotices, trackWord } from './word-notices.ts'

interface Cached {
  version: string
  view: WordPreview
  weight: number
}

/** Text and picture positions in one version of a Word document. */
export interface WordState {
  gaps?: [number, number][]
  path: string
  count: number
  version: string
  done: Set<number>
  uncertain: Set<number>
}

/** Coverage of a single user request. An absent gap list means no text window was returned. */
export interface WordTask {
  all: boolean
  completed?: boolean
  /** Explicit outputs allowed for a recognized Word request. Embedded images are independent. */
  wordOutputs: { pages: boolean; pdf: boolean } | undefined
  skipPictures: boolean
  files: Map<string, WordState>
}

/** A single Word access in the authorized filesystem. */
export interface WordAccess {
  fs: FileSystem
  target: FsTarget
  info: FsInfo
  agent?: Agent
  signal: AbortSignal
}

function requireCurrent({ signal }: WordAccess, current: FsInfo | undefined, version: string): void {
  signal.throwIfAborted()
  if (current?.version !== version) throw new ToolArgsError(['Word file changed during reading. Read the latest version again.'])
}

function splitLines(lines: readonly string[], width: number): string[] {
  const result: string[] = []
  for (const line of lines) {
    for (const text of line.split(/\r\n?|\n/u)) {
      let offset = 0
      while (text.length - offset > width) {
        let end = offset + width
        if (/[\uD800-\uDBFF]/u.test(text.charAt(end - 1))) end--
        if (end === offset) throw new ToolArgsError(['Document line limit too small for Unicode characters.'])
        result.push(text.slice(offset, end))
        offset = end
      }
      result.push(text.slice(offset))
    }
  }
  return result
}

function retain(cache: Map<string, Cached>, key: string, version: string, view: WordPreview): void {
  const length = (n: number, line: string) => n + line.length * 2 + 64
  const weight = view.lines.reduce(length, 0) + view.paragraphs.reduce(length, 0) + view.images.length * 512
  const budget = 24 * 1024 * 1024
  if (weight > budget) return
  let remaining = budget - weight
  for (const entry of cache.values()) remaining -= entry.weight
  for (const [id, entry] of cache) {
    if (remaining >= 0 && cache.size < 12) break
    cache.delete(id)
    remaining += entry.weight
  }
  cache.set(key, { version, view, weight })
}

function progress(view: WordPreview, state: WordState): string {
  if (!view.images.length) return ''
  const remaining = view.images.filter(({ id }) => !state.done.has(id) && !state.uncertain.has(id))
  const ids = remaining.slice(0, 8).map(i => i.id)
  const warnings = [...state.uncertain].slice(0, 4)
  const report = ['图片共 ' + String(view.images.length) + ' 张，本轮已返回识别文字或原图 ' + String(state.done.size)
    + ' 张，待复核 ' + String(state.uncertain.size) + ' 张，未读 ' + String(remaining.length) + ' 张。']
  if (ids.length) report.push('需要时继续 read 同一原件，images=[' + ids.join(',') + ']。')
  if (warnings.length) report.push('需复核的图片可用 images=[' + warnings.join(',') + '] 和 visual=true 查看。')
  if (ids.length || warnings.length) report.push('文字预览不含图片内容。全面审阅需补读或注明遗漏。')
  return report.join('')
}

/**
 * Mount a single document reader for both native and PTC calls.
 * @param ctx - distribution scope owning caches and listeners.
 * @returns authorized preview access for legacy calls.
 */
export function installWordDocuments(ctx: Context): (access: WordAccess) => Promise<WordPreview> {
  const pictures = createWordImages(ctx)
  const caches = new WeakMap<Session, Map<string, Cached>>()
  const tasks = new WeakMap<Session, WordTask>()

  const windows = new WeakMap<WordPreview, { width: number; lines: string[] }>()

  async function withView<T>(access: WordAccess, use: (view: WordPreview, converted?: WordSource) => Promise<T>): Promise<T> {
    const { target, info, agent, signal } = access
    const session = agent?.session
    const cache = (session && caches.get(session)) ?? new Map<string, Cached>()
    if (session) caches.set(session, cache)
    const key = target.targetKey
    const cached = cache.get(key)
    if (cached?.version === info.version) return use(cached.view)
    cache.delete(key)
    const source = await wordSourceFor(access)
    const parse = async (docx: WordSource) => {
      const view = await parseWordPreview(docx, signal)
      requireCurrent(access, await access.fs.stat(target, signal), info.version)
      retain(cache, key, info.version, view)
      return use(view, docx)
    }
    return extname(target.displayPath).toLowerCase() === '.doc'
      ? withLegacyWord(source, signal, parse)
      : parse(source)
  }

  function inspect(access: WordAccess) {
    return withView(access, view => Promise.resolve(view))
  }

  const reader: DocumentReader = {
    description: 'Read .docx and .doc directly as local Markdown, including tables and [P#] body paragraphs. '
      + 'Use the original path for edits and read it after saving. Read text first without converting to PDF or rendering pages. '
      + 'IMG markers are not image contents. For relevant evidence select images by number (8 OCR or 4 visual at a time). '
      + 'Check every relevant image for a complete review. Use visual for photos, seals or unclear OCR.',
    accepts: path => /\.docx?$/iu.test(path),
    async read({ fs, target, info, exec, maxLineLength, offset, images, visual }) {
      const { agent, signal } = exec
      const access = { fs, target, info, signal, ...agent && { agent } }
      return withView(access, async (view, converted) => {
        const task = agent && tasks.get(agent.session)
        const state = trackWord(task, fs.processPath(target), info.version, view.images.length)
        const scan = view.images.length > 0 && view.textLength <= view.images.length * 12
        let selection = images
        if (!selection && offset === 1 && !task?.skipPictures && (scan || task?.all)) {
          selection = view.images.filter(({ id }) => !state.done.has(id) && !state.uncertain.has(id)).slice(0, 8).map(i => i.id)
        }
        let batch
        if (selection?.length) {
          const ids = selection
          const load = (source: WordSource) => pictures(exec, view.images.map(image => ({
            id: image.id, part: image.part, size: image.size, read: () => image.read(source),
          })), ids, visual ? 'visual' : 'ocr')
          if (converted) batch = await load(converted)
          else {
            const source = await wordSourceFor(access)
            batch = extname(target.displayPath).toLowerCase() === '.doc'
              ? await withLegacyWord(source, signal, load)
              : await load(source)
          }
          requireCurrent(access, await fs.stat(target, signal), info.version)
          for (const id of batch.processed) { state.done.add(id); state.uncertain.delete(id) }
          for (const id of batch.uncertain) if (!state.done.has(id)) state.uncertain.add(id)
        }
        const report = progress(view, state)
        if (images && batch) return { lines: splitLines([report, batch.text], maxLineLength), blocks: batch.blocks }
        let window = windows.get(view)
        if (window?.width !== maxLineLength) {
          const label = 'Word 原件的 Markdown 预览 · 正文 ' + String(view.textLength) + ' 字 · ' + String(view.images.length) + ' 张图片'
          window = { width: maxLineLength, lines: splitLines([label, ...view.lines], maxLineLength) }
          windows.set(view, window)
        }
        const { lines } = window
        const notice = [report, batch?.text].filter(Boolean).join('\n')
        return { lines, ...notice && { notice } }
      })
    },
  }
  ctx.on('tool-fs/document-reader', () => reader)
  installWordNotices(ctx, inspect, tasks)
  return inspect
}
