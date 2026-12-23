import type { ConversationMatch } from '@deepseek-ai/dsh-client-ui-conversation/client'

/** Display-only facts from a stopped turn. Nothing here becomes model history. */
export interface TurnProgress {
  readonly files: readonly string[]
  readonly fileCount: number
  readonly tools: number
  readonly readCount: number
  readonly latestSources?: number
  readonly hasReply: boolean
  readonly completed: number
  readonly total: number
  readonly lastDone?: string
  readonly next?: string
}

function localPath(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 4096 && value.trim() !== ''
    && !/\p{Cc}/u.test(value) && !/^[\\/]{2}|[\\/]$/u.test(value)
    && (!/^[a-z][\w+.-]*:/iu.test(value) || /^[a-z]:[\\/]/iu.test(value))
}

const exportTools = new Set(['parse_document', 'image_generate', 'audio_generate', 'video_generate', 'media_get', 'video_get'])

function checkedTasks(raw: string) {
  if (raw.length > 65536) return
  let parsed: unknown
  try { parsed = JSON.parse(raw) } catch { return }
  if (!parsed || typeof parsed !== 'object' || !('todos' in parsed) || !Array.isArray(parsed.todos)) return
  let completed = 0
  let lastDone: string | undefined
  let pending: string | undefined
  let active: string | undefined
  const todos: readonly unknown[] = parsed.todos
  for (const item of todos) {
    if (!item || typeof item !== 'object' || !('content' in item) || !('status' in item)
      || typeof item.content !== 'string') return
    const label = item.content.trim().replace(/\s+/g, ' ').slice(0, 160)
    if (item.status === 'completed') {
      completed++
      lastDone = label
    } else if (item.status === 'in_progress') active ??= label
    else if (item.status === 'pending') pending ??= label
    else return
  }
  const next = active ?? pending
  return {
    completed, total: parsed.todos.length,
    ...lastDone ? { lastDone } : {},
    ...next ? { next } : {},
  }
}

/**
 * Run once on the terminal quota event, linear in the loaded turn. Use
 * successful receipts only, including for the last accepted task list.
 * @param matches - events associated with this turn, in log order.
 * @param hasReply - whether the turn already shows public assistant text.
 * @returns bounded progress, without tool output, document bodies or reasoning.
 */
export function turnProgress(matches: readonly ConversationMatch[], hasReply: boolean): TurnProgress {
  const calls = new Map<string, { step: number; name: string; plan?: string }>()
  const files = new Set<string>()
  function save(path: unknown) {
    if (!localPath(path)) return
    files.delete(path)
    files.add(path)
  }
  const reads = new Set<string>()
  let latestSources: number | undefined
  let tools = 0
  let tasks: ReturnType<typeof checkedTasks>
  for (const { event } of matches) {
    if (event.type === 'tool/call') {
      const { callId, step, name } = event.data
      calls.set(callId, { step, name, ...name === 'todo_write' ? { plan: event.data.arguments } : {} })
      continue
    }
    if (event.type !== 'tool/result' || event.surfaceOp !== 'append') continue
    const { message, step, meta } = event.data
    const call = calls.get(message.toolCallId)
    if (!call || call.step !== step) continue
    calls.delete(message.toolCallId)
    if (message.isError !== false) continue
    tools++
    if (call.plan !== undefined) tasks = checkedTasks(call.plan)
    if (!meta || typeof meta !== 'object' || Array.isArray(meta)) continue
    if (call.name === 'web_search' && Array.isArray(meta.sources)) latestSources = meta.sources.length
    if (exportTools.has(call.name) && Array.isArray(meta.savedFiles)) {
      for (const path of meta.savedFiles) save(path)
      if (meta.incomplete === true) tools--
    }
    if (!localPath(meta.path)) continue
    if (call.name === 'read' && Array.isArray(meta.lines) && meta.lines.length > 0) reads.add(meta.path)
    const written = call.name === 'write' && (meta.operation === 'create' || meta.operation === 'update')
    const edited = call.name === 'edit' && Array.isArray(meta.diffs) && meta.diffs.length > 0
    if (written || edited) save(meta.path)
  }
  return {
    files: [...files].slice(-3).reverse(), fileCount: files.size, tools, readCount: reads.size, hasReply,
    ...latestSources === undefined ? {} : { latestSources },
    ...tasks ?? { completed: 0, total: 0 },
  }
}
