import type { SessionHeader } from '@deepseek-ai/dsh-session-persistence'
import { createHash } from 'node:crypto'
import { expect, it, vi } from 'vitest'
import { createUsageHistoryCache, loadUsageHistory } from '../src/usage-history.ts'

type Event = { type: string; data: unknown }
type Stored = {
  id: string
  events: Event[]
  revision?: string
  origin?: NonNullable<SessionHeader['origin']>
  parentSession?: string
  inherited?: number
  damaged?: boolean
}

function fixture(rows: Stored[]) {
  const close = vi.fn()
  const reads: number[] = []
  const open = vi.fn(async (id: string, access: string) => {
    const row = rows.find(item => item.id === id)
    if (!row || access !== 'read') throw new Error('not a stored read')
    return {
      id, header: { id, isSeeded: !!row.inherited }, inheritedEventCount: row.inherited ?? 0, close,
      read: async (offset: number) => {
        reads.push(offset)
        if (row.damaged) throw new Error('damaged')
        return { events: row.events.map((event, seq) => ({ ...event, seq })).slice(offset) }
      },
    }
  })
  const list = vi.fn(async () => rows.map(({ id, origin, parentSession, revision }) => ({
    header: {
      id: id as SessionHeader['id'],
      ...(parentSession && { parentSession: parentSession as SessionHeader['id'] }),
      ...(origin && { origin }),
    },
    revision: revision ?? id,
  })))
  const store = { open, list } satisfies Parameters<typeof loadUsageHistory>[0]
  return { store, open, list, close, reads }
}

function key(...parts: unknown[]) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex')
}

function call(name: string, callId = 'c', turn = 3, args: unknown = '{}'): Event {
  return { type: 'tool/call', data: { name, callId, turn, step: 2, arguments: args } }
}

const mc = 'mc_0123456789abcDEFghI_j-kL'

function content(kind = 'image', id = mc) {
  return [{ type: 'text', text: JSON.stringify({ id, status: 'completed', billing: { kind, status: 'charged' } }) }]
}

function result(callId: string, blocks: unknown, turn = 3): Event {
  return {
    type: 'tool/result',
    data: {
      turn, step: 2,
      message: { source: { kind: 'tool', callId }, content: blocks },
    },
  }
}

function dispatch(type: string, name: string, blocks = content('video')) {
  return {
    type,
    data: { rootCallId: 'root', subCallId: 'root:ptc:1', name, arguments: {}, content: blocks, isError: false },
  }
}

it('reproduces individual image request keys and never joins messages, queries, random-key calls or supplied IDs', async () => {
  const events = [
    call('image_generate', 'img', 3, '{"n":4}'),
    call('image_generate', 'bad', 3, { n: 9999 }),
    call('audio_generate', 'aud', 5), call('video_generate', 'vid', 7),
    call('web_search'), call('web_fetch'), call('media_get', 'lookup'), result('lookup', content()),
    { type: 'assistant/message', data: { requestId: 'untrusted', message: { content: content() } } },
    { type: 'user/message', data: { get message() { throw new Error('must not read messages') } } },
  ]
  const { store, open, close, reads } = fixture([{ id: 'archived', events }])
  const matches = await loadUsageHistory(store)
  expect(matches.size).toBe(6)
  for (let index = 0; index < 4; index++) {
    expect(matches.get(key('archived', 'img', index))).toEqual({ sessionId: 'archived', turn: 3 })
  }
  expect(matches.get(key('archived', 'aud', 0))).toEqual({ sessionId: 'archived', turn: 5 })
  expect(matches.get(key('archived', 'vid', 0))).toEqual({ sessionId: 'archived', turn: 7 })
  expect(open).toHaveBeenCalledWith('archived', 'read', undefined)
  expect(close).toHaveBeenCalledTimes(1)
  expect(reads).toEqual([0])
})

it('takes a gateway-generated media key only from the generating tool and rejects conflicting receipts', async () => {
  const original = key('original-gateway-receipt')
  const receipt = content('image', 'gm_' + original)
  const events = [call('image_generate'), result('c', receipt)]
  const other = { id: 'viewer', events: [call('media_get'), result('c', receipt)] }
  const a = { id: 'first', events }
  const index = await loadUsageHistory(fixture([a, other]).store)
  expect(index.get(original)).toEqual({ sessionId: 'first', turn: 3 })
  expect(index.size).toBe(2)
  const b = { id: 'second', events }
  expect((await loadUsageHistory(fixture([a, b]).store)).has(original)).toBe(false)
})

it('uses the nested call ID once, attaching the legacy receipt only to the generating child’s root', async () => {
  const { store } = fixture([
    { id: 'child', origin: 'subagent', parentSession: 'parent', events: [
      call('run_code', 'root'),
      dispatch('tool/ptc-dispatch-start', 'video_generate'),
      dispatch('tool/ptc-dispatch', 'video_generate'),
    ] },
    { id: 'parent', origin: 'subagent', parentSession: 'main', events: [] },
    { id: 'main', events: [] },
    { id: 'lookup', events: [
      call('run_code', 'root'),
      dispatch('tool/ptc-dispatch', 'video_get'),
      result('root', content('video')),
    ] },
  ])
  const matches = await loadUsageHistory(store)
  expect(matches).toEqual(new Map([
    [key('child', 'root:ptc:1', 0), { sessionId: 'main' }],
    [mc, { sessionId: 'main' }],
  ]))
})

it('supports wrapped and released flat tool receipts but rejects conflicting and unrelated metadata', async () => {
  const first = { id: 'first', events: [call('image_generate'), result('c', content())] }
  const second = { id: 'second', events: [
    call('image_generate'), result('c', [{ type: 'tool-result', toolCallId: 'c', isError: false, content: content() }]),
  ] }
  for (const row of [first, second]) {
    expect((await loadUsageHistory(fixture([row]).store)).get(mc)).toEqual({ sessionId: row.id, turn: 3 })
  }
  const conflict = await loadUsageHistory(fixture([first, second, { ...first, id: 'third' }]).store)
  expect(conflict.has(mc)).toBe(false)
  const { store } = fixture([{ id: 'bad', events: [
    call('image_generate'), result('c', content('audio')), result('other', content()), result('c', content(), 8),
    result('c', [{ type: 'tool-result', toolCallId: 'c', isError: true, content: content() }]),
    result('c', [{ type: 'text', text: 'not a receipt ' + mc }]),
  ] }])
  expect((await loadUsageHistory(store)).has(mc)).toBe(false)
})

it('retains queued video submission receipts and rejects refunded jobs or receipts from a lookup', async () => {
  const video = (status: string) => [{ type: 'text', text: JSON.stringify({
    id: mc, status: 'queued', billing: { kind: 'video', status },
  }) }]
  const { store } = fixture([
    { id: 'old', events: [call('video_generate'), result('c', video('charged'))] },
    { id: 'other', events: [call('video_get'), result('c', video('charged'))] },
    { id: 'failed', events: [call('video_generate'), result('c', video('refunded'))] },
  ])
  expect((await loadUsageHistory(store)).get(mc)).toEqual({ sessionId: 'old', turn: 3 })
})

it('omits fork prefixes, invalid child chains and cross-turn collisions while preserving independent side sessions', async () => {
  const { store, reads } = fixture([
    { id: 'side', origin: 'side', parentSession: 'old', inherited: 2, events: [
      call('image_generate'), result('c', content()), call('transcribe_audio', 't'), call('parse_document', 'ocr'),
      call('video_generate', 'same', 2), call('video_generate', 'same', 3),
    ] },
    { id: 'a', origin: 'subagent', parentSession: 'b', events: [call('image_generate')] },
    { id: 'b', origin: 'subagent', parentSession: 'a', events: [call('image_generate')] },
    { id: 'orphan', origin: 'subagent', parentSession: 'missing', events: [call('image_generate')] },
  ])
  expect(await loadUsageHistory(store)).toEqual(new Map([
    [key('asr', 'side', null, null, 't'), { sessionId: 'side', turn: 3 }],
    [key('ocr', 'side', null, null, 'ocr'), { sessionId: 'side', turn: 3 }],
    [key('asr', 'side', '3', '2', 't'), { sessionId: 'side', turn: 3 }],
    [key('ocr', 'side', '3', '2', 'ocr'), { sessionId: 'side', turn: 3 }],
  ]))
  expect(reads).toEqual([2])
})

it('reads only changed revisions, drops removed sessions and closes unreadable sessions', async () => {
  const rows = [
    { id: 'bad', damaged: true, events: [call('audio_generate')] },
    { id: 'ok', revision: '1', events: [call('video_generate', 'original')] },
  ]
  const { store, open, close } = fixture(rows)
  const cache = createUsageHistoryCache()
  expect((await loadUsageHistory(store, undefined, cache)).size).toBe(1)
  expect(close).toHaveBeenCalledTimes(2)
  rows.shift()
  expect((await loadUsageHistory(store, undefined, cache)).size).toBe(1)
  expect(open).toHaveBeenCalledTimes(2)
  rows[0] = { id: 'ok', revision: '2', events: [call('video_generate', 'edited')] }
  const refreshed = await loadUsageHistory(store, undefined, cache)
  expect([...refreshed.keys()]).toEqual([key('ok', 'edited', 0)])
  rows.pop()
  expect((await loadUsageHistory(store, undefined, cache)).size).toBe(0)
  expect(cache.size).toBe(0)
  expect(close).toHaveBeenCalledTimes(3)
})

it('does not open storage after cancellation and closes a read cancelled during the query', async () => {
  const abort = new AbortController()
  const { store, list, open, close } = fixture([{ id: 'one', events: [
    { type: 'tool/call', get data() { abort.abort(); return {} } }, call('image_generate'),
  ] }])
  await expect(loadUsageHistory(store, AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' })
  expect(list).not.toHaveBeenCalled()
  await expect(loadUsageHistory(store, abort.signal)).rejects.toMatchObject({ name: 'AbortError' })
  expect(open).toHaveBeenCalledTimes(1)
  expect(close).toHaveBeenCalledTimes(1)
})
