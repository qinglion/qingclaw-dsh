import type { SessionHeader } from '@deepseek-ai/dsh-session-persistence'
import { createHash } from 'node:crypto'

// Limit this reader to the metadata and read access required for matching.
type Header = Pick<SessionHeader, 'id' | 'origin' | 'parentSession'>
type Snapshot = { header: Header; revision: string }
type ReadOptions = { signal?: AbortSignal }
type StoredEvent = { seq: number; type: string; data: unknown }
type Store = {
  list(options?: ReadOptions): Promise<readonly Snapshot[]>
  open(id: Header['id'], access: 'read', options?: ReadOptions): Promise<{
    id: string
    header: { id: string; isSeeded: boolean }
    inheritedEventCount: number
    read(offset: number, length?: number, options?: ReadOptions): Promise<{ events: readonly StoredEvent[] }>
    close(): Promise<void>
  }>
}
type Origin = { sessionId: string; turn?: number }
type Evidence = { requestId: string; turn: number }
type Call = { turn: number; step: number; name: string }
type HistoryRecord = { revision: string; evidence: Evidence[] }
type UsageHistoryCache = Map<string, HistoryRecord>

/**
 * Keep only submission identifiers, never event objects, tool arguments or output.
 * @returns A cache owned and discarded by one Host plugin lifetime.
 */
export function createUsageHistoryCache(): UsageHistoryCache {
  return new Map()
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function id(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 512
}

function positive(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

function digest(parts: unknown[]): string {
  // Same wire key as llm-qingclaw-account. A candidate alone is never a charge.
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex')
}

function parse(value: unknown): unknown {
  if (typeof value !== 'string') return value
  if (value.length > 1024 * 1024) return
  try {
    return JSON.parse(value)
  } catch {
    return
  }
}

function mediaKind(name: string) {
  switch (name) {
    case 'image_generate': return 'image'
    case 'video_generate': return 'video'
    case 'audio_generate': return 'audio'
  }
}

// Only the provider-generated JSON receipt from the originating tool may
// link a gateway or legacy website ID. Do not scrape text, asset paths or a media_get.
function mediaReceipts(content: unknown, call: Call, evidence: Evidence[]) {
  const kind = mediaKind(call.name)
  if (!kind || !Array.isArray(content) || content.length !== 1) return
  const block: unknown = content[0]
  if (!object(block) || block.type !== 'text' || typeof block.text !== 'string') return
  const receipt = parse(block.text)
  if (!object(receipt)) return
  const items: unknown[] = Array.isArray(receipt.results) ? receipt.results : [receipt]
  if (items.length > (kind === 'image' ? 4 : 1)) return
  for (const item of items) {
    if (!object(item) || typeof item.id !== 'string' || !object(item.billing) || item.billing.kind !== kind) continue
    const requestId = /^gm_[a-f0-9]{64}$/u.test(item.id) ? item.id.slice(3) : item.id
    if (requestId === item.id && !/^mc_[\w-]{24}$/u.test(item.id)) continue
    // Older website video submissions were charged on queue admission.
    // Only intersection with the settled gateway order decides whether they count.
    const submitted = item.status === 'queued' || item.status === 'in_progress'
    if (item.status === 'completed' && item.billing.status === 'charged'
      || submitted && (item.billing.status === 'charged' || item.billing.status === 'authorized' || item.billing.status === 'pending')) {
      evidence.push({ requestId, turn: call.turn })
    }
  }
}

function submission(sessionId: string, callId: string, call: Call, args: unknown, evidence: Evidence[]) {
  const { name, turn, step } = call
  if (name === 'parse_document' || name === 'transcribe_audio') {
    const path = name === 'parse_document' ? 'ocr' : 'asr'
    evidence.push({ requestId: digest([path, sessionId, String(turn), String(step), callId]), turn })
    // Older uploads outside a live billing step serialized both absent array entries as null.
    evidence.push({ requestId: digest([path, sessionId, null, null, callId]), turn })
    return
  }
  const kind = mediaKind(name)
  if (!kind) return
  const options = kind === 'image' ? parse(args) : undefined
  const count = object(options) ? options.n ?? 1 : 1
  if (!positive(count) || count > 4) return
  for (let index = 0; index < count; index++) {
    evidence.push({ requestId: digest([sessionId, callId, index]), turn })
  }
}

// A nested PTC invocation uses subCallId, never its run_code wrapper's ID.
// The finished dispatch repeats its start metadata and includes the receipt.
function observe(sessionId: string, calls: Map<string, Call>, evidence: Evidence[], type: string, data: unknown) {
  if (!object(data)) return
  if (type === 'tool/call') {
    if (!id(data.callId) || !id(data.name) || !positive(data.turn) || !positive(data.step)) return
    const call = { turn: data.turn, step: data.step, name: data.name }
    calls.set(data.callId, call)
    submission(sessionId, data.callId, call, data.arguments, evidence)
    return
  }
  if (type === 'tool/result') {
    const message = data.message
    if (!object(message) || message.isError || data.error || !object(message.source)
      || message.source.kind !== 'tool' || !id(message.source.callId)) return
    const call = calls.get(message.source.callId)
    if (!call || call.turn !== data.turn || call.step !== data.step || !mediaKind(call.name)) return
    const content = message.content
    if (!Array.isArray(content) || content.length !== 1) return
    const result: unknown = content[0]
    if (object(result) && result.type === 'tool-result') {
      if (result.toolCallId === message.source.callId && !result.isError) mediaReceipts(result.content, call, evidence)
    } else {
      mediaReceipts(content, call, evidence)
    }
    return
  }
  if (type !== 'tool/ptc-dispatch-start' && type !== 'tool/ptc-dispatch'
    && type !== 'tool/code-dispatch-start' && type !== 'tool/code-dispatch') return
  if (!id(data.rootCallId) || !id(data.subCallId) || !id(data.name)) return
  const root = calls.get(data.rootCallId)
  if (!root || root.name !== 'run_code') return
  const call = { turn: root.turn, step: root.step, name: data.name }
  submission(sessionId, data.subCallId, call, data.arguments, evidence)
  if (!data.isError && type.endsWith('-dispatch')) mediaReceipts(data.content, call, evidence)
}

async function readSession(store: Store, snapshot: Snapshot, signal?: AbortSignal) {
  const options = signal ? { signal } : undefined
  const { id: sessionId } = snapshot.header
  const handle = await store.open(sessionId, 'read', options)
  try {
    signal?.throwIfAborted()
    if (handle.id !== sessionId || handle.header.id !== sessionId) return
    const offset = handle.inheritedEventCount
    if (!Number.isSafeInteger(offset) || offset < 0 || (handle.header.isSeeded && !offset)) return
    // The JSONL backend decodes the complete file on every read. Read its own
    // suffix once, then release all events before opening another cold session.
    const { events } = await handle.read(offset, undefined, options)
    const calls = new Map<string, Call>()
    const evidence: Evidence[] = []
    for (const event of events) {
      signal?.throwIfAborted()
      if (event.seq < offset) continue
      if (event.type === 'step/end' || event.type === 'turn/end') calls.clear()
      if (event.type.startsWith('tool/')) observe(sessionId, calls, evidence, event.type, event.data)
    }
    return { revision: snapshot.revision, evidence }
  } finally {
    await handle.close()
  }
}

function rootSession(header: Header, headers: Map<string, Header>) {
  let current = header
  const seen = new Set<string>()
  while (current.origin === 'subagent') {
    if (seen.has(current.id) || !current.parentSession) return
    seen.add(current.id)
    const parent = headers.get(current.parentSession)
    if (!parent) return
    current = parent
  }
  if (/^[A-Za-z0-9_.:-]{1,128}$/u.test(current.id)) return current.id
}

/**
 * Find exact local submission keys, including archived sessions and child tools.
 * Values are candidates for an account-scoped receipt intersection only. Session
 * titles, messages, timestamps, usage estimates and amounts are not join keys.
 * @param store - Host's optional read-only session persistence capability.
 * @param signal - lifetime of the account query.
 * @param cache - per-Host revision cache, if available.
 * @returns Unambiguous request IDs (without gm_ prefix) and legacy mc_ receipt IDs.
 */
export async function loadUsageHistory(
  store: Store, signal?: AbortSignal, cache = createUsageHistoryCache(),
): Promise<Map<string, Origin>> {
  signal?.throwIfAborted()
  const snapshots = await store.list(signal ? { signal } : undefined)
  const headers = new Map<string, Header>(snapshots.map(({ header }) => [header.id, header]))
  const matches = new Map<string, Origin>()
  const conflicts = new Set<string>()
  for (const key of cache.keys()) if (!headers.has(key)) cache.delete(key)
  for (const snapshot of snapshots) {
    signal?.throwIfAborted()
    const { header, revision } = snapshot
    const sessionId = rootSession(header, headers)
    if (!sessionId) continue
    let record = cache.get(header.id)
    if (!record || record.revision !== revision) {
      try {
        record = await readSession(store, snapshot, signal)
      } catch {
        // A deleted or damaged cold session cannot invalidate the account bill.
        signal?.throwIfAborted()
        continue
      }
      if (!record) continue
      cache.set(header.id, record)
    }
    for (const { requestId, turn } of record.evidence) {
      if (conflicts.has(requestId)) continue
      // A child's turn number is local to that child, never the parent's turn.
      const origin: Origin = header.id === sessionId ? { sessionId, turn } : { sessionId }
      const previous = matches.get(requestId)
      if (previous && (previous.sessionId !== sessionId || previous.turn !== origin.turn)) {
        matches.delete(requestId)
        conflicts.add(requestId)
      } else {
        matches.set(requestId, origin)
      }
    }
  }
  signal?.throwIfAborted()
  return matches
}
