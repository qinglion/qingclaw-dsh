import { Context } from '@deepseek-ai/cordis'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { createTestAgent, mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import * as ToolTodo from '@deepseek-ai/dsh-tool-todo'
import { afterEach, expect, it, vi } from 'vitest'
import { maxTokensResponse, MockAdapter, textResponse, toolCallResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import * as Qingclaw from '../src/index.ts'

let context: Context | undefined

afterEach(async () => {
  await context?.fiber.dispose()
  context = undefined
})

type Route = { path: string; fetch: (request: Request) => Promise<Response> }
function reduced(chunks: StreamChunk[]): StreamChunk[] {
  return chunks.map(chunk => chunk.type === 'finish'
    ? { ...chunk, requestTiming: { requestedMaxTokens: 256_000, effectiveMaxTokens: 8192 } }
    : chunk)
}
async function setup(script: StreamChunk[][], remaining = 55) {
  const ctx = new Context()
  context = ctx
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(AgentLoop, {})
  await ctx.plugin(ToolTodo, { allowParallelInProgress: true })
  const profile = { quotaRemaining: remaining, quotaHeld: 0, quotaTotal: 100 }
  const getProfile = vi.fn(async (): Promise<{ status: 'ready'; value: typeof profile } | null> => ({ status: 'ready', value: profile }))
  const grant = { token: 'fixture', origin: 'https://qingclaw.com' }
  const getPlatformSession = vi.fn(async () => grant)
  ctx.provide('deepseekAccount', { getProfile, getPlatformSession, refreshUsage: vi.fn(async () => {}) })
  let route: Route | undefined
  ctx.provide('connection', { fetch: { register(value: Route) {
    if (value.path === '/api/qingclaw/continue') route = value
    return () => { route = undefined }
  } } })
  const bundle = await ctx.plugin(Qingclaw)
  const adapter = new MockAdapter(script)
  ctx.llm.registerAdapter(['deepseek-account'], adapter)
  const sessionId = SessionId('paused')
  const agent = await createTestAgent(ctx, sessionId, { provider: 'deepseek-account', model: 'mock' })
  async function send() {
    agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Finish the report.' }] }))
    await agent.whenIdle()
  }
  await send()
  async function post(turn = 1, signal?: AbortSignal) {
    if (!route) throw new Error('Missing resume action')
    const response = await route.fetch(new Request('http://localhost/api/qingclaw/continue', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionId, turn }), signal: signal ?? null,
    }))
    return response.status === 200 ? (await response.json() as { status: string }).status : response.status
  }
  function pauseProfileRead() {
    const read = Promise.withResolvers<Awaited<ReturnType<typeof getProfile>>>()
    const started = Promise.withResolvers<undefined>()
    getProfile.mockImplementationOnce(() => { started.resolve(undefined); return read.promise })
    return { started: started.promise, finish: read.resolve }
  }
  return { bundle, profile, adapter, agent, post, getProfile, getPlatformSession, send, pauseProfileRead }
}

it('asks for concise delivery on the next owed step, then resumes a reduced answer only once on confirmation', async () => {
  const done = { todos: [{ content: 'notes', status: 'completed' }] }
  const { adapter, agent, post } = await setup([
    reduced(toolCallResponse('one', 'todo_write', done)), reduced(toolCallResponse('two', 'todo_write', done)),
    reduced(maxTokensResponse('Confirmed.')), textResponse('Conclusion.'),
  ])
  expect(adapter.requests).toHaveLength(3)
  expect(adapter.requests[1]?.messages.at(-1)?.content.find(block => block.type === 'text')?.text).toContain('useful result first')
  expect(await Promise.all([post(), post()])).toEqual(['accepted', 'stale'])
  await agent.whenIdle()
  expect(adapter.requests).toHaveLength(4)
  expect(adapter.requests[3]?.messages.at(-1)?.content.find(block => block.type === 'text')?.text).toContain('Never repeat completed actions')
  expect(agent.session.snapshotEvents().flatMap((event): string[] => {
    if (event.type === 'turn/end') return [event.data.reason.kind]
    if (event.type === 'user/message') return [event.data.source.kind]
    return []
  })).toMatchInlineSnapshot(`
    [
      "user",
      "qingclaw-brief-delivery",
      "max-tokens",
      "qingclaw-lean-continuation",
      "completed",
    ]
  `)
  expect(await post()).toBe('stale')
})

it.each(['ACCOUNT_QUOTA', 'ACCOUNT_QUOTA_HELD'])('allows %s to resume after settlement or top-up', async (code) => {
  const { adapter, agent, profile, post } = await setup([
    [{ type: 'finish', reason: { kind: 'error', failure: { message: code, code } } }], textResponse('Summary.'),
  ], 0)
  expect(await post()).toBe('empty')
  profile.quotaHeld = 5
  expect(await post()).toBe('waiting')
  expect(adapter.requests).toHaveLength(1)
  profile.quotaHeld = 0
  profile.quotaRemaining = 2
  expect(await post()).toBe('accepted')
  await agent.whenIdle()
  expect(adapter.requests).toHaveLength(2)
  expect(agent.session.snapshotEvents().findLast(e => e.type === 'turn/end')?.data.reason.kind).toBe('completed')
})

it('reserves the last five percent for deliberate work and never loops on a second limit', async () => {
  const { adapter, agent, post } = await setup([maxTokensResponse('Start'), maxTokensResponse('More')], 5)
  expect(adapter.requests).toHaveLength(1)
  expect(await post()).toBe('accepted')
  await agent.whenIdle()
  expect(adapter.requests).toHaveLength(2)
  expect(await post()).toBe('stale')
})

it('automatically completes an ordinary partial answer when the account has room', async () => {
  const { adapter, post } = await setup([maxTokensResponse('Start'), textResponse('Finish')])
  expect(adapter.requests).toHaveLength(2)
  expect(await post(2)).toBe('stale')
})

it('does not spend on an invalid turn, aborted request, changed grant or model', async () => {
  const { adapter, agent, post, getProfile, getPlatformSession } = await setup([reduced(maxTokensResponse('Part'))])
  expect(await post(0)).toBe(400)
  expect(await post(2)).toBe('stale')
  expect(await post(1, AbortSignal.abort())).toBe('stale')
  getProfile.mockRejectedValueOnce(new Error('offline'))
  expect(await post()).toBe('unavailable')
  getProfile.mockResolvedValueOnce(null).mockResolvedValueOnce(null)
  expect(await post()).toBe('unavailable')
  getPlatformSession.mockResolvedValueOnce({ origin: 'https://qingclaw.com', token: 'other' })
  expect(await post()).toBe('stale')
  agent.model.select({ provider: 'deepseek-account', model: 'other' })
  expect(await post()).toBe('stale')
  expect(adapter.requests).toHaveLength(1)
})

it('delivers the answer without another paid checklist review under a reduced allowance', async () => {
  const { adapter, agent } = await setup([
    reduced(toolCallResponse('one', 'todo_write', { todos: [{ content: 'verify dates', status: 'pending' }] })),
    textResponse('The remaining dates need confirmation.'),
  ])
  expect(adapter.requests).toHaveLength(2)
  expect(agent.session.snapshotEvents().findLast(event => event.type === 'turn/end')?.data.reason.kind).toBe('completed')
})

it('honors Stop while the account lookup is pending', async () => {
  const { adapter, agent, pauseProfileRead, send } = await setup([textResponse('Ready.'), maxTokensResponse('Part')])
  const read = pauseProfileRead()
  const pending = send()
  await read.started
  agent.cancel({ kind: 'user' })
  await pending
  read.finish(null)
  expect(adapter.requests).toHaveLength(2)
  expect(agent.inbox.nextTurn).toEqual([])
})

it('lets a new task supersede an earlier continue click during the balance check', async () => {
  const { adapter, post, send, pauseProfileRead, profile } = await setup([reduced(maxTokensResponse('Draft')), textResponse('New task')])
  const read = pauseProfileRead()
  const pending = post()
  await read.started
  await send()
  read.finish({ status: 'ready', value: profile })
  expect(await pending).toBe('stale')
  expect(adapter.requests).toHaveLength(2)
})

it('unregisters the local action and abandons pending confirmation on unload', async () => {
  const { bundle, adapter, post, pauseProfileRead, profile } = await setup([reduced(maxTokensResponse('Draft'))])
  const read = pauseProfileRead()
  const pending = post()
  await read.started
  await bundle.dispose()
  read.finish({ status: 'ready', value: profile })
  expect(await pending).toBe('stale')
  await expect(post()).rejects.toThrow('Missing resume action')
  expect(adapter.requests).toHaveLength(1)
})
