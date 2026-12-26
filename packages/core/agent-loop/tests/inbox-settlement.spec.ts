import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import LlmRuntime, { createUserMessage, HarnessError, LlmError } from '@deepseek-ai/dsh-llm'
import { buildForkSeed, interruptedTurnClosers, SessionLogOffset, SessionSeq, type SessionId } from '@deepseek-ai/dsh-session'
import SessionStore from '@deepseek-ai/dsh-session-store'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { createTestAgent, createDetachedSession } from '@deepseek-ai/dsh-agent-loop-testkit'
import { MockAdapter, textResponse } from './mock-adapter.ts'

function message(text: string) {
  return createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
}

async function harness(adapter = new MockAdapter([textResponse('done')])) {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(PersistedSessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolRegistry)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(AgentLoop, {})
  ctx.llm.registerAdapter(['mock'], adapter)
  const agent = await createTestAgent(ctx, brandString<SessionId>('settlement'), { provider: 'mock', model: 'mock' })
  return { ctx, agent }
}

describe('inbox settlement over the loop', () => {
  it('claims the first batch synchronously and drains later turns in order without a queue guard', async () => {
    const { agent } = await harness(new MockAdapter([textResponse('first'), textResponse('second')]))
    const note = message('note')
    const first = message('first')
    const second = message('second')
    agent.inject(note)
    agent.inbox.append('next-turn', first)
    agent.followup(second)
    expect(agent.inbox.nextStep).toEqual([])
    expect(agent.inbox.nextTurn).toEqual([second])
    await agent.whenIdle()
    const events = await agent.session.readEvents()
    expect(events.flatMap(event => event.type === 'user/message' ? [event.data.id] : [])).toEqual([note.id, first.id, second.id])
    expect(events.filter(event => event.type === 'turn/start')).toHaveLength(2)
  })

  it('returns to idle when a deferred queue check ignores cancellation', async () => {
    const { ctx, agent } = await harness()
    const paused = Promise.withResolvers<ReadonlySet<never>>()
    const stop = ctx.on('agent/inbox/claiming', ({ defer }) => { defer(paused.promise) })
    const pending = message('pending')
    agent.followup(pending)
    try {
      agent.cancel({ kind: 'user' }, { keepInbox: true })
      await vi.waitFor(() => { expect(agent.status).toBe('idle') })
      expect(agent.inbox.nextTurn).toEqual([pending])
      expect((await agent.session.readEvents()).some(event => event.type === 'turn/start')).toBe(false)
    } finally {
      stop()
      paused.resolve(new Set<never>())
      await agent.whenIdle()
    }
    agent.wake()
    await agent.whenIdle()
    expect(agent.inbox.nextTurn).toEqual([])
  })

  it('does not open a turn if the user removes all input during a queue check', async () => {
    const { ctx, agent } = await harness()
    const paused = Promise.withResolvers<ReadonlySet<never>>()
    ctx.on('agent/inbox/claiming', ({ defer }) => { defer(paused.promise) })
    agent.followup(message('remove me'))
    agent.inbox.clear()
    paused.resolve(new Set<never>())
    await agent.whenIdle()
    expect((await agent.session.readEvents()).some(event => event.type === 'turn/start')).toBe(false)
  })

  it('keeps the stop hook usable when older steering cannot be claimed', async () => {
    const { ctx, agent } = await harness(new MockAdapter([textResponse('first'), textResponse('second')]))
    const parked = message('parked')
    const first = message('first')
    const follow = message('follow')
    let stops = 0
    ctx.on('agent/inbox/claiming', ({ defer }) => { defer(Promise.resolve(new Set([parked.id]))) })
    ctx.on('agent/turn-stopping', () => {
      if (++stops === 1) agent.steer(follow)
    })
    agent.inject(parked)
    agent.followup(first)
    await agent.whenIdle()
    const events = await agent.session.readEvents()
    expect(stops).toBe(2)
    expect(events.flatMap(event => event.type === 'user/message' ? [event.data.id] : [])).toEqual([first.id, follow.id])
    expect(events.filter(event => event.type === 'turn/start')).toHaveLength(1)
    expect(agent.inbox.nextStep).toEqual([parked])
  })

  it('rechecks a changed inbox and preserves the order of eligible steering around held IDs', async () => {
    const { ctx, agent } = await harness()
    const pause = Promise.withResolvers<undefined>()
    const [one, held, two, last, late] = [message('one'), message('held'), message('two'), message('last'), message('late')] as const
    ctx.on('agent/inbox/claiming', ({ defer }) => {
      const current = new Set(agent.inbox.nextStep.filter(item => item.id === late.id || item.id === held.id).map(item => item.id))
      defer(pause.promise.then(() => current))
    })
    for (const item of [one, held, two, last]) agent.inject(item)
    agent.wake()
    agent.steer(late)
    pause.resolve(undefined)
    await agent.whenIdle()
    const events = await agent.session.readEvents()
    expect(events.flatMap(event => event.type === 'user/message' ? [event.data.id] : [])).toEqual([one.id, two.id, last.id])
    expect(agent.inbox.nextStep).toEqual([held, late])
  })

  it('keeps a claim recoverable when Stop interrupts pre-step', async () => {
    const { ctx, agent } = await harness()
    const claimed = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    onTestFinished(() => { release.resolve(undefined) })
    ctx.on('agent/pre-step', async (_event, next) => {
      claimed.resolve(undefined)
      await release.promise
      return next()
    })

    const stopped = message('stopped')
    agent.followup(stopped)
    await claimed.promise
    expect(agent.inbox.nextTurn).toEqual([])
    agent.cancel({ kind: 'user' }, { keepInbox: true })
    release.resolve(undefined)
    await agent.whenIdle()
    expect(agent.inbox.nextTurn).toEqual([stopped])
  })

  it('discards the claim when Stop clears the queue during pre-step', async () => {
    const { ctx, agent } = await harness()
    const claimed = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    onTestFinished(() => { release.resolve(undefined) })
    ctx.on('agent/pre-step', async (_event, next) => {
      claimed.resolve(undefined)
      await release.promise
      return next()
    })

    agent.followup(message('stopped'))
    agent.followup(message('queued behind'))
    await claimed.promise
    agent.cancel({ kind: 'user' })
    release.resolve(undefined)
    await agent.whenIdle()
    expect(agent.inbox.nextTurn).toEqual([])
    const events = agent.session.snapshotEvents()
    expect(events.filter(event => event.type === 'agent/inbox/spliced' && event.data.inserted.length > 0)).toHaveLength(2)
  })

  it('forks a crashed parent without restoring the claim its interrupted turn left', async () => {
    const { ctx } = await harness()
    const claimed = message('claimed by the parent')
    const queued = message('still queued in the parent')
    const parent = await createDetachedSession(ctx, { id: brandString<SessionId>('fork-parent') })
    parent.append('agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: [claimed, queued] })
    parent.append('turn/start', { turn: 1 })
    parent.append('agent/inbox/spliced', { target: 'next-turn', start: 0, removedCount: 1, inserted: [] })
    // A cold read of the stored parent closes its open turn as interrupted inside the inherited prefix.
    const stored = parent.snapshotEvents()
    const repaired = [...stored, ...interruptedTurnClosers(stored)]
    const seed = buildForkSeed(repaired, SessionSeq(repaired.length - 1))
    const data = await ctx.sessionData.create(
      brandString<SessionId>('fork-child'), { isSeeded: true },
      { seed, inheritedEventCount: SessionLogOffset(repaired.length) },
    )
    const handle = await ctx.agents.createFromData(data, {
      agentOptions: { provider: 'mock', model: 'mock' },
    })
    onTestFinished(() => handle.dispose())
    expect(handle.agent.inbox.nextTurn).toEqual([queued])
    expect(handle.agent.session.snapshotEvents().filter(event => event.type === 'agent/inbox/spliced')).toHaveLength(2)
  })

  it('creates a fresh Agent without recording an inbox return', async () => {
    const { agent } = await harness()
    expect(agent.session.snapshotEvents().some(event => event.type === 'agent/inbox/spliced')).toBe(false)
  })

  it('returns the entire claim without another wake when pre-step throws after filtering', async () => {
    const { ctx, agent } = await harness()
    const omitted = message('omitted')
    const kept = message('kept')
    agent.inject(omitted)
    ctx.on('agent/pre-step', ({ messages }) => {
      messages.splice(0, 1)
      throw new Error('pre-step failed')
    })

    agent.followup(kept)
    await agent.whenIdle()
    const events = agent.session.snapshotEvents()
    expect(events.filter(event => event.type === 'turn/start')).toHaveLength(1)
    expect(events.some(event => event.type === 'step/start')).toBe(false)
    expect(events.some(event => event.type === 'user/message')).toBe(false)
    expect(agent.inbox.nextTurn).toEqual([omitted, kept])
  })

  it('settles the claim at step start even if request preparation fails', async () => {
    const { ctx, agent } = await harness()
    ctx.on('agent/request', () => { throw new LlmError('route refused', 'AUTH') })
    agent.followup(message('claimed'))
    await agent.whenIdle()

    const events = agent.session.snapshotEvents()
    expect(events.find(event => event.type === 'step/start')?.data).toEqual({ turn: 1, step: 1 })
    expect(events.some(event => event.type === 'user/message')).toBe(false)
    expect(agent.inbox.nextTurn).toEqual([])
  })

  it('records an unavailable workspace and returns the unsent prompt to the queue', async () => {
    const { ctx, agent } = await harness(new MockAdapter([textResponse('resumed'), textResponse('done')]))
    const unlisten = ctx.on('system-prompt/assemble', () => {
      throw new HarnessError('The workspace folder is missing.', 'WORKING_DIRECTORY_UNAVAILABLE')
    })
    const prompt = message('Work in this folder')
    agent.followup(prompt)
    await agent.whenIdle()

    const events = agent.session.snapshotEvents()
    expect(events.some(event => event.type === 'step/start')).toBe(false)
    expect(events.find(event => event.type === 'turn/end')?.data.reason).toEqual({
      kind: 'error',
      error: { message: 'The workspace folder is missing.', code: 'WORKING_DIRECTORY_UNAVAILABLE' },
    })
    expect(agent.inbox.nextTurn).toEqual([prompt])

    unlisten()
    agent.followup(message('The folder is back'))
    await agent.whenIdle()
    const resumed = agent.session.snapshotEvents()
    expect(resumed.filter(event => event.type === 'user/message' && event.data.id === prompt.id)).toHaveLength(1)
    expect(resumed.findLast(event => event.type === 'turn/end')?.data.reason.kind).toBe('completed')
  })

  it('returns a prompt on every failure so it runs once the cause is fixed', async () => {
    const adapter = new MockAdapter([textResponse('first'), textResponse('second'), textResponse('third')])
    const { ctx, agent } = await harness(adapter)
    let broken = true
    ctx.on('agent/pre-step', (_event, next) => {
      if (broken) throw new Error('environment broken')
      return next()
    })
    const stuck = message('stuck')
    const queued = message('while broken')
    const last = message('after fix')
    agent.followup(stuck)
    await agent.whenIdle()
    expect(agent.inbox.nextTurn).toEqual([stuck])

    agent.followup(queued)
    await agent.whenIdle()
    expect(agent.inbox.nextTurn).toEqual([stuck, queued])

    broken = false
    agent.followup(last)
    await agent.whenIdle()
    const admitted = agent.session.snapshotEvents().flatMap(event => event.type === 'user/message' ? [event.data.id] : [])
    expect(admitted).toEqual([stuck.id, queued.id, last.id])
    expect(agent.inbox.nextTurn).toEqual([])
  })

  it('reports a refused return and still closes the turn with the original failure', async () => {
    const { ctx, agent } = await harness()
    const errors: unknown[] = []
    ctx.on('agent/error', ({ error }) => { errors.push(error) })
    ctx.on('agent/pre-step', () => { throw new Error('pre-step failed') })
    const original = agent.session.append.bind(agent.session)
    let armed = false
    vi.spyOn(agent.session, 'append').mockImplementation((type, ...rest) => {
      if (armed && type === 'agent/inbox/spliced' && (rest[0] as { inserted: unknown[] }).inserted.length > 0) {
        throw new Error('append unavailable')
      }
      return (original as (...args: unknown[]) => never)(type, ...rest)
    })

    const unreturnable = message('unreturnable')
    agent.followup(unreturnable)
    armed = true
    await agent.whenIdle()
    expect(agent.inbox.nextTurn).toEqual([])
    expect(errors).toEqual([expect.objectContaining({ message: 'append unavailable' })])
    const ending = agent.session.snapshotEvents().find(event => event.type === 'turn/end')
    expect(ending?.data.reason.kind).toBe('error')
    expect(JSON.stringify(ending?.data.reason)).toContain('pre-step failed')
  })
})
