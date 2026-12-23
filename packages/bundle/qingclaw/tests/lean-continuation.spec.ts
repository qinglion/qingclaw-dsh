import { Context } from '@deepseek-ai/cordis'
import type { Agent, PreStepDecision } from '@deepseek-ai/dsh-agent'
import { createDetachedSession, mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { AttachmentId } from '@deepseek-ai/dsh-attachment'
import { imageOffloadProjection } from '@deepseek-ai/dsh-compaction-image-offload/projection'
import { createMessage, createToolResultMessage, createUserMessage, ToolCallId, type ContentBlock } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import { describe, expect, it, onTestFinished } from 'vitest'
import { MockAdapter, textResponse, toolCallResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import { pruneForContinuation } from '../src/lean-continuation.ts'

const omission = '\n[Middle of this earlier retrieval omitted locally. Do not infer missing details or repeat paid requests.]\n'
const signal = new AbortController().signal
const input = (text: string) => createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })

async function fixture(adapter = new MockAdapter([]), meter = true) {
  const ctx = new Context()
  onTestFinished(async () => { await ctx.fiber.dispose() })
  await mountAgentLoopTestDependencies(ctx)
  ctx.sessions.registerMessageProjection(imageOffloadProjection)
  if (meter) await ctx.plugin(TokenMeter)
  const harness = await mountAgentLoopTestHarness(ctx)
  ctx.llm.registerAdapter(['mock'], adapter)
  const agent = await harness.create(SessionId('lean'), { provider: 'mock', model: 'mock' })
  return { ctx, agent, session: agent.session }
}

function step(agent: Agent, calls: { name: string; path?: string; content: ContentBlock[]; failed?: true }[]) {
  const { session } = agent
  const turn = session.seq + 1
  const blocks = calls.map(({ name, path }, i) => ({
    type: 'tool-call' as const, name, id: ToolCallId(`${turn}-${i}`), arguments: JSON.stringify({ file_path: path ?? 'notes.txt' }),
  }))
  session.append('turn/start', { turn })
  session.append('step/start', { turn, step: 1 })
  session.append('assistant/message', {
    stream: [], turn, step: 1,
    message: createMessage({ role: 'assistant', source: { kind: 'model', provider: 'mock', model: 'mock' }, content: blocks }),
  }, { surfaceOp: 'append' })
  for (const [i, block] of blocks.entries()) {
    const { content, failed } = calls[i]!
    session.append('tool/call', { turn, step: 1, callId: block.id, name: block.name, arguments: block.arguments })
    session.append('tool/result', {
      turn, step: 1, meta: { path: 'notes.txt' },
      message: createToolResultMessage({ callId: block.id, content, isError: failed ?? false }),
    }, { surfaceOp: 'append' })
  }
  session.append('step/end', { turn, step: 1 })
  session.append('turn/end', { turn, reason: { kind: 'completed' } })
}

describe('economical continuation', () => {
  it('sends a smaller next request without another model call or tool execution and preserves the full transcript', async () => {
    const adapter = new MockAdapter([
      toolCallResponse('old', 'read', { file_path: 'source.txt' }, 'Checking sources.'),
      toolCallResponse('new', 'read', { file_path: 'progress.txt' }),
      textResponse('Draft ready.'),
      textResponse('Done.'),
    ])
    const { ctx, agent, session } = await fixture(adapter)
    let reads = 0
    const old = '甲😀' + '内容'.repeat(2000) + '👀尾'
    const latest = 'recent progress'.repeat(200)
    agent.ctx.tools.register({
      name: 'read',
      description: 'Read local evidence.',
      parameters: { type: 'object', properties: { file_path: { type: 'string' } } },
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: typeof value === 'string' ? value : '' }] },
      execute: () => Promise.resolve(++reads === 1 ? old : latest),
    })
    agent.followup(input('Review only. Do not publish.'))
    await agent.whenIdle()
    const history = await session.readEvents()
    const before = ctx.tokenMeter.measure(session)
    const original = session.deriveMessages()
    expect(adapter.requests).toHaveLength(3)

    ctx.on('agent/pre-step', async ({ signal }, next): Promise<PreStepDecision> => {
      const decision = await next()
      if (decision.kind === 'reject' || !await pruneForContinuation(agent, signal, 2)) return decision
      return { ...decision, startsRequestSeries: true }
    })
    agent.followup(input('Finish briefly.'))
    await agent.whenIdle()

    expect(adapter.requests).toHaveLength(4)
    expect(reads).toBe(2)
    const sent = adapter.requests[3]!.messages
    const tools = sent.filter(message => message.role === 'tool')
    expect(tools).toHaveLength(2)
    expect(tools[0]).toMatchObject({ toolCallId: 'old', content: [{ type: 'text', text: '甲😀' + omission + '👀尾' }] })
    expect(tools[1]).toMatchObject({ toolCallId: 'new', content: [{ type: 'text', text: latest }] })
    expect(session.deriveMessages().slice(0, original.length)).toEqual(
      original.map(message => message.role === 'tool' && message.toolCallId === 'old' ? { ...message, content: tools[0]!.content } : message),
    )
    const log = await session.readEvents()
    expect(log.slice(0, history.length)).toEqual(history)
    expect(log.filter(e => e.type === 'compaction/prune')).toHaveLength(1)
    expect(log.findLast(e => e.type === 'request/header')?.data.reason).toBe('series')
    expect(ctx.tokenMeter.measure(session).surfaceTokens).toBeLessThan(before.surfaceTokens)
    const replay = await createDetachedSession(ctx, { id: SessionId('replay'), seed: log })
    expect(replay.deriveMessages()).toEqual(session.deriveMessages())
    expect(await pruneForContinuation(agent, signal, 2)).toBe(false)
  })

  it('trims many smaller retrievals and long documents but retains permissions, edits, failures, and parallel progress', async () => {
    const { agent, session, ctx } = await fixture()
    const content: ContentBlock[] = [{ type: 'text', text: '未授权写入'.repeat(500) }]
    session.append('user/message', input('请保留所有限制。'), { surfaceOp: 'append' })
    step(agent, [
      { name: 'write', content }, { name: 'bash', content }, { name: 'ask_user_question', content },
      { name: 'read', path: '/project/AGENTS.md', content }, { name: 'read', content, failed: true },
    ])
    const protectedMessages = session.deriveMessages()
    const count = 24
    step(agent, [
      ...Array.from({ length: count }, () => ({ name: 'read', content })),
      { name: 'office_read', content: [{ type: 'text', text: 'A'.repeat(200_000) }, { type: 'text', text: 'B'.repeat(512) }] },
    ])
    step(agent, [{ name: 'read', content }, { name: 'grep', content }])
    const before = session.deriveMessages()
    const initialTokens = ctx.tokenMeter.measure(session).surfaceTokens
    const offset = session.seq
    expect(await pruneForContinuation(agent, signal, 512)).toBe(true)
    const replacements = await session.readEvents(offset)
    expect(replacements).toHaveLength((count + 1) * 2)
    expect(replacements.at(-1)).toMatchObject({
      type: 'tool/result', data: { meta: { path: 'notes.txt' }, message: { content: [
        { type: 'text', text: 'A'.repeat(512) + omission }, { type: 'text', text: 'B'.repeat(512) },
      ] } },
    })
    const after = session.deriveMessages()
    expect(after.slice(0, protectedMessages.length)).toEqual(protectedMessages)
    expect(after.slice(-3)).toEqual(before.slice(-3))
    expect(after.map(m => m.id)).toEqual(before.map(m => m.id))
    expect(ctx.tokenMeter.measure(session).surfaceTokens).toBeLessThan(initialTokens / 2)
    expect(await pruneForContinuation(agent, signal, 512)).toBe(false)
  })

  it('keeps projected image offloads and handles a prior usage-only assistant event', async () => {
    const { agent, session, ctx } = await fixture()
    session.append('turn/start', { turn: 1 })
    session.append('step/start', { turn: 1, step: 1 })
    session.append('assistant/message', {
      stream: [], turn: 1, step: 1,
      message: createMessage({ role: 'assistant', source: { kind: 'model', provider: 'mock', model: 'mock' }, content: [] }),
    }, { surfaceOp: 'append' })
    session.append('step/end', { turn: 1, step: 1 })
    session.append('turn/end', { turn: 1, reason: { kind: 'max-tokens' } })
    const attachment = { attachmentId: AttachmentId('sha256:' + 'a'.repeat(64)), mediaType: 'image/png' as const, bytes: 1, width: 1, height: 1 }
    step(agent, [{ name: 'read', content: [
      { type: 'text', text: 'a'.repeat(500) },
      { type: 'image', attachment },
      { type: 'text', text: 'z'.repeat(500) },
    ] }])
    const seq = session.surface.nodes.at(-1)!
    session.append('image/offload', { targets: [{ seq, imageIndexes: [0] }] })
    step(agent, [{ name: 'read', content: [{ type: 'text', text: 'done' }] }])
    expect(await pruneForContinuation(agent, signal, 4)).toBe(true)
    expect(session.deriveMessages().find(m => m.role === 'tool')?.content).toEqual([
      { type: 'text', text: 'aaaa' + omission },
      { type: 'image', attachment, offloaded: true },
      { type: 'text', text: 'zzzz' },
    ])
    const restored = await createDetachedSession(ctx, {
      id: SessionId('replay'), projections: [imageOffloadProjection], seed: await session.readEvents(),
    })
    expect(restored.deriveMessages()).toEqual(session.deriveMessages())
  })

  it('leaves no partial rewrite if the user cancels or another event arrives during the read', async () => {
    const { agent, session } = await fixture()
    const read = { name: 'read', content: [{ type: 'text', text: 'x'.repeat(1000) }] } satisfies { name: string; content: ContentBlock[] }
    step(agent, [read, read])
    step(agent, [read])
    const offset = session.seq
    const controller = new AbortController()
    const cancelled = pruneForContinuation(agent, controller.signal, 32)
    controller.abort()
    expect(await cancelled).toBe(false)
    expect(session.seq).toBe(offset)
    const stale = pruneForContinuation(agent, signal, 32)
    session.append('user/message', input('Stop.'), { surfaceOp: 'append' })
    expect(await stale).toBe(false)
    expect(session.seq).toBe(offset + 1)
  })

  it('does not require a meter in alternate profiles', async () => {
    const { agent, session } = await fixture(undefined, false)
    const offset = session.seq
    expect(await pruneForContinuation(agent, signal, 32)).toBe(false)
    expect(session.seq).toBe(offset)
  })
})
