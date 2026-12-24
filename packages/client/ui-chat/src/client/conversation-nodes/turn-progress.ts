import type { ConversationMatch } from '@deepseek-ai/dsh-client-ui-conversation/client'
import { assembleAssistantStream, lastAssistantStreamChunk } from '@deepseek-ai/dsh-llm/assistant-stream'
import type { SessionEvent } from '@deepseek-ai/dsh-session/types'

/** Display-only facts from a stopped turn. Nothing here becomes model history. */
export interface TurnProgress {
  readonly files: readonly string[]
  readonly olderFiles?: readonly string[]
  readonly fileCount: number
  readonly tools: number
  readonly failed?: number
  readonly notStarted?: number
  readonly unknown?: number
  readonly readCount: number
  readonly latestSources?: number
  readonly hasReply: boolean
  /** Public text from the last failed attempt, absent from the transcript's assistant rows. */
  readonly partialText?: string
  readonly completed: number
  readonly total: number
  readonly lastDone?: string
  readonly next?: string
  readonly remaining?: readonly string[]
}

function checkedTasks(raw: string) {
  if (raw.length > 65536) return
  let parsed: unknown
  try { parsed = JSON.parse(raw) } catch { return }
  if (!parsed || typeof parsed !== 'object' || !('todos' in parsed) || !Array.isArray(parsed.todos)) return
  let completed = 0
  let lastDone: string | undefined
  const pending: string[] = []
  const active: string[] = []
  const todos: readonly unknown[] = parsed.todos
  for (const item of todos) {
    if (!item || typeof item !== 'object' || !('content' in item) || !('status' in item)
      || typeof item.content !== 'string') return
    const label = item.content.trim().replace(/\s+/g, ' ')
    if (!label) return
    if (item.status === 'completed') {
      completed++
      lastDone = label
    } else if (item.status === 'in_progress') active.push(label)
    else if (item.status === 'pending') pending.push(label)
    else return
  }
  const [next, ...remaining] = [...active, ...pending]
  return {
    completed, total: parsed.todos.length,
    ...lastDone ? { lastDone } : {},
    ...next ? { next } : {},
    ...remaining.length ? { remaining } : {},
  }
}

type Stream = SessionEvent<'assistant/attempt'>['data']['stream']

// Truncation and failed attempts never dispatch tools. The message assembler drops
// such calls, but the stream can contain a complete request or just its first delta.
function toolFragments(stream: Stream): number {
  const indexes = new Set<number>()
  for (const record of stream) {
    if (record.type === 'tool-call-chunks') indexes.add(record.index)
    if (record.type !== 'chunk') continue
    const chunk = record.chunk
    if (chunk.type === 'tool-call-delta'
      || (chunk.type === 'block-start' && chunk.blockType === 'tool-call')
      || (chunk.type === 'block-end' && chunk.block.type === 'tool-call')) indexes.add(chunk.index)
  }
  return indexes.size
}

/**
 * @param event - a settled assistant message, whose tool blocks may have been discarded.
 * @returns how many tool requests the output limit prevented from running.
 */
function truncatedToolCount(event: SessionEvent<'assistant/message'>): number {
  const stream = event.data.stream
  if (!Array.isArray(stream) || stream.length === 0 || lastAssistantStreamChunk(stream, 'finish')?.reason.kind !== 'max-tokens') return 0
  return toolFragments(stream)
}

function localPath(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 4096 && value.trim() !== ''
    && !/\p{Cc}/u.test(value) && !/^[\\/]{2}|[\\/]$/u.test(value)
    && (!/^[a-z][\w+.-]*:/iu.test(value) || /^[a-z]:[\\/]/iu.test(value))
}

const exportTools = new Set(['parse_document', 'image_generate', 'audio_generate', 'video_generate', 'media_get', 'video_get'])

interface PendingCall {
  readonly name: string
  readonly started: boolean
  readonly plan?: string
}

/**
 * Run once per terminal pause, linear in this turn's loaded events. A tool request
 * alone is never proof that a file exists. Only a matched, successful result can
 * publish an artifact, a read count, search evidence or a replacement task list.
 * @param matches - events associated with this turn, in log order.
 * @param hasReply - whether the turn already shows public assistant text.
 * @returns progress without reasoning, tool arguments, file bodies or private error messages.
 */
export function turnProgress(matches: readonly ConversationMatch[], hasReply: boolean): TurnProgress {
  const calls = new Map<string, PendingCall>()
  const files = new Set<string>()
  const reads = new Set<string>()
  let latestSources: number | undefined
  let tools = 0
  let failed = 0
  let notStarted = 0
  let unknown = 0
  let tasks: ReturnType<typeof checkedTasks>
  let attempt: Stream | undefined
  const save = (path: unknown) => {
    if (!localPath(path)) return
    files.delete(path)
    files.add(path)
  }
  for (const { event } of matches) {
    if (event.type === 'assistant/attempt') {
      attempt = event.data.stream
      continue
    }
    if (event.type === 'llm/retry' || event.type === 'llm/retry-started' || event.type === 'step/start') attempt = undefined
    if (event.type === 'assistant/message' && event.surfaceOp === 'append') {
      attempt = undefined
      const skipped = truncatedToolCount(event)
      if (skipped > 0) {
        notStarted += skipped
        continue
      }
      for (const block of event.data.message.content) {
        if (block.type !== 'tool-call') continue
        calls.set(String(event.data.step) + ':' + block.id, { name: block.name, started: false })
      }
      continue
    }
    if (event.type === 'tool/call') {
      const { callId, step, name } = event.data
      calls.set(String(step) + ':' + callId, { started: true, name, ...name === 'todo_write' ? { plan: event.data.arguments } : {} })
      continue
    }
    if (event.type !== 'tool/result' || event.surfaceOp !== 'append') continue
    const { message, step, meta, error } = event.data
    const key = String(step) + ':' + message.toolCallId
    const call = calls.get(key)
    if (!call) continue
    calls.delete(key)
    if (message.isError !== false || error !== undefined) {
      if (error?.code === 'TOOL_NOT_STARTED' || error?.code === 'ABORTED_BEFORE_DISPATCH') notStarted++
      else if (!call.started || message.isError === undefined || error?.code === 'TOOL_OUTCOME_UNKNOWN' || error?.code === 'ABORTED'
        || error?.code === 'TOOL_TIMEOUT' || error?.code === 'ACCOUNT_ORDER_CHECK') unknown++
      else failed++
      continue
    }
    if (!call.started) { unknown++; continue }
    tools++
    if (call.plan !== undefined) tasks = checkedTasks(call.plan)
    if (!meta || typeof meta !== 'object' || Array.isArray(meta)) continue
    if (call.name === 'web_search' && Array.isArray(meta.sources)) latestSources = meta.sources.length
    if (exportTools.has(call.name)) {
      if (Array.isArray(meta.savedFiles)) for (const path of meta.savedFiles) save(path)
      if (meta.incomplete === true) { tools--; unknown++ }
    }
    if (!localPath(meta.path)) continue
    if (call.name === 'read' && Array.isArray(meta.lines) && meta.lines.length > 0) reads.add(meta.path)
    const written = call.name === 'write' && (meta.operation === 'create' || meta.operation === 'update')
    const edited = call.name === 'edit' && Array.isArray(meta.diffs) && meta.diffs.length > 0
    if (written || edited) save(meta.path)
  }
  for (const call of calls.values()) {
    if (call.started) unknown++
    else notStarted++
  }
  if (attempt) notStarted += toolFragments(attempt)
  const partialText = attempt && assembleAssistantStream(attempt).interruptedBlocks()
    .flatMap(block => block.type === 'text' ? [block.text] : []).join('\n')
  const recent = [...files].reverse()
  return {
    files: recent.slice(0, 3), fileCount: files.size, tools, readCount: reads.size, hasReply,
    ...recent.length > 3 ? { olderFiles: recent.slice(3) } : {},
    ...partialText?.trim() ? { partialText } : {},
    ...failed ? { failed } : {},
    ...notStarted ? { notStarted } : {},
    ...unknown ? { unknown } : {},
    ...latestSources === undefined ? {} : { latestSources },
    ...tasks ?? { completed: 0, total: 0 },
  }
}
