/** `session-persistence/flush` reports for JSONL appends, format migrations, and provider teardown. @module */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { SESSION_FORMAT_VERSION, type SessionId } from '@deepseek-ai/dsh-session'
import { createLiveSession, MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import SessionStore from '@deepseek-ai/dsh-session-store'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { meta, oneTurnLog } from '../../session-persistence/tests/contract.ts'
import { SessionHandleClosedError } from '@deepseek-ai/dsh-session-persistence'
import type { JsonlHandleStorage } from '../src/storage.ts'
import { SessionWriteLease } from '../src/lease.ts'
import { generationLogPath } from '../src/format.ts'

const roots: string[] = []
const contexts: Context[] = []
afterEach(async () => {
  for (const ctx of contexts.splice(0).reverse()) await ctx.fiber.dispose()
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

/** Mount the JSONL plugin with a recording `session-persistence/flush` listener. */
async function mount() {
  const root = await mkdtemp(join(tmpdir(), 'dsh-jsonl-flush-'))
  roots.push(root)
  const ctx = new Context()
  contexts.push(ctx)
  const batches: (readonly SessionId[])[] = []
  ctx.on('session-persistence/flush', (ids) => { batches.push(ids) })
  await ctx.plugin(SessionStore)
  await ctx.plugin(MemorySessionDataService)
  const provider = await ctx.plugin(JsonlSessionPersistence, { root, compression: 'none' })
  return { root, ctx, provider, batches }
}

it('reports an append to an already-materialized Session', async () => {
  const { ctx, batches } = await mount()
  const header = meta('appended', '/work')
  const [first, ...rest] = oneTurnLog()
  const writer = await ctx.sessionPersistence.create(header)
  try {
    await writer.append(first === undefined ? [] : [first])
    ctx.sessionPersistence.drainFlushed()
    batches.length = 0
    await writer.append(rest)
    ctx.sessionPersistence.drainFlushed()
    expect(batches).toEqual([[header.id]])
  } finally {
    await writer.close()
  }
})

it('reports a format migration that a write open publishes', async () => {
  const { root, ctx, batches } = await mount()
  const id = brandString<SessionId>('migrated')
  const path = generationLogPath(root, undefined, id, 3, 'none')
  const rows = [
    { type: 'session', version: 3, id, createdAt: 1, isSeeded: false, delegationDepth: 0 },
    { type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } },
    { type: 'turn/end', seq: 1, time: 2, data: { turn: 1, reason: { kind: 'completed' } } },
  ]
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, rows.map(row => `${JSON.stringify(row)}\n`).join(''))
  const writer = await ctx.sessionPersistence.open(id, 'write')
  try {
    expect(writer.header.version).toBe(SESSION_FORMAT_VERSION)
    ctx.sessionPersistence.drainFlushed()
    expect(batches).toEqual([[id]])
  } finally {
    await writer.close()
  }
})

it('reports the final write of buffered live events when the provider is disposed', async () => {
  const { ctx, provider, batches } = await mount()
  const session = await createLiveSession(ctx, { id: brandString<SessionId>('live') })
  await ctx.sessionPersistence.create(session.header)
  session.append('turn/start', { turn: 1 })
  session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  expect(batches).toEqual([])
  await provider.dispose()
  expect(batches).toEqual([[session.id]])
})

it('waits for the final JSONL write when the session owner unloads during a flush', async () => {
  const { ctx, root } = await mount()
  const id = brandString<SessionId>('flush-during-disposal')
  const owner = await ctx.plugin(Object.assign(async (inner: Context) => {
    await createLiveSession(inner, { id })
  }, { inject: ['sessions'] }))
  const session = ctx.sessions.get(id)!
  const writer = await ctx.sessionPersistence.create(session.header)
  session.append('turn/start', { turn: 1 })
  session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  const [flush, unload] = await Promise.allSettled([ctx.sessions.flush(session), owner.dispose()])
  expect(unload.status).toBe('fulfilled')
  await writer.close()
  const reopened = new Context()
  contexts.push(reopened)
  await reopened.plugin(JsonlSessionPersistence, { root, compression: 'none' })
  const reader = await reopened.sessionPersistence.open(id, 'read')
  try {
    expect((await reader.read()).events.map(event => [event.type, event.seq])).toEqual([['turn/start', 0], ['turn/end', 1]])
  } finally {
    await reader.close()
  }
  expect(flush).toEqual({ status: 'fulfilled', value: true })
  await expect(writer.flush()).rejects.toBeInstanceOf(SessionHandleClosedError)
})

it('preserves a write failure when the writer closes during a live flush', async () => {
  const { ctx } = await mount()
  const session = await createLiveSession(ctx, { id: brandString<SessionId>('flush-drain-error') })
  const writer = await ctx.sessionPersistence.create(session.header)
  const failure = new Error('injected final batch refusal')
  vi.spyOn(ctx.sessionPersistence as unknown as JsonlHandleStorage, 'persistBatch').mockRejectedValueOnce(failure)
  session.append('turn/start', { turn: 1 })
  const [flush, close] = await Promise.allSettled([ctx.sessions.flush(session), writer.close()])
  expect(flush).toEqual({ status: 'rejected', reason: failure })
  expect(close).toEqual({ status: 'rejected', reason: failure })
  expect(await ctx.sessionPersistence.stat(session.id)).toBeUndefined()
})

it('reports a lease release failure through the concurrent session flush', async () => {
  const { ctx } = await mount()
  const session = await createLiveSession(ctx, { id: brandString<SessionId>('flush-release-error') })
  const writer = await ctx.sessionPersistence.create(session.header)
  session.append('turn/start', { turn: 1 })
  const failure = new Error('injected lease release failure')
  const release = SessionWriteLease.prototype.release
  const spy = vi.spyOn(SessionWriteLease.prototype, 'release').mockImplementationOnce(async function (this: SessionWriteLease) {
    await release.call(this)
    throw failure
  })
  try {
    const [flush, close] = await Promise.allSettled([ctx.sessions.flush(session), writer.close()])
    expect(close).toEqual({ status: 'rejected', reason: failure })
    expect(flush).toEqual({ status: 'rejected', reason: failure })
  } finally {
    spy.mockRestore()
  }
})

it('propagates a storage refusal even if its type matches an unrelated handle close', async () => {
  const { ctx } = await mount()
  const session = await createLiveSession(ctx, { id: brandString<SessionId>('flush-header-error') })
  const writer = await ctx.sessionPersistence.create(session.header)
  const failure = new SessionHandleClosedError(session.id, 'append')
  vi.spyOn(ctx.sessionPersistence as unknown as JsonlHandleStorage, 'persistHeader').mockRejectedValueOnce(failure)
  await expect(ctx.sessions.flush(session)).rejects.toBe(failure)
  await writer.close()
})
