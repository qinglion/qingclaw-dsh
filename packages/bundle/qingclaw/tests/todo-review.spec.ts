import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { SessionId, SessionEvent } from '@deepseek-ai/dsh-session'
import type { Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import * as ToolTodo from '@deepseek-ai/dsh-tool-todo'
import { MockAdapter, maxTokensResponse, textResponse, toolCallResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import { PtcRuntime, type PtcRunRequest, type PtcRunResult, type PtcRunSpec } from '@deepseek-ai/dsh-ptc-runtime'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { ToolStep } from '@deepseek-ai/dsh-tools/pipeline'
import { brandString } from '@deepseek-ai/dsh-brand'
import * as Qingclaw from '../src/index.ts'

let context: Context | undefined

afterEach(async () => {
  await context?.fiber.dispose()
  context = undefined
})

class ChecklistRuntime extends PtcRuntime {
  readonly language = 'typescript'
  readonly isolation = 'fixture'
  resolve(request: PtcRunRequest): PtcRunSpec {
    return { ...request, cwd: request.cwd ?? process.cwd(), timeoutMs: request.timeoutMs ?? 5000 }
  }
  async run(request: PtcRunRequest): Promise<PtcRunResult> {
    const tools = request.bindings[0]!.functions
    if (request.program === 'plan') {
      await tools.todo_write!({ todos: [{ content: 'draft notes', status: 'pending' }] })
    } else {
      await tools.publish_notes!({})
    }
    return { output: [] }
  }
}

async function createAgent(adapter: MockAdapter, mode: 'native' | 'ptc' = 'native'): Promise<Agent> {
  const ctx = new Context()
  context = ctx
  await mountAgentLoopTestDependencies(ctx, { tools: { mode }, workingDirectory: mode === 'ptc' })
  if (mode === 'ptc') await ctx.plugin(ChecklistRuntime)
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(ToolTodo, { allowParallelInProgress: true })
  await ctx.plugin(Qingclaw)
  ctx.llm.registerAdapter(['mock'], adapter)
  return ctx.agentLoop.create(brandString<SessionId>('todo-review'), { provider: 'mock', model: 'mock' })
}

async function runTurn(agent: Agent, prompt: string, reason: 'completed' | 'max-tokens' = 'completed'): Promise<readonly SessionEvent[]> {
  agent.followup(createUserMessage({ content: [{ type: 'text', text: prompt }], source: { kind: 'user' } }))
  await agent.whenIdle()
  const log = agent.session.snapshotEvents()
  expect(log.findLast(event => event.type === 'turn/end')?.data.reason.kind).toBe(reason)
  return log
}

function reviewMessages(log: readonly SessionEvent[]) {
  return log
    .filter(event => event.type === 'user/message')
    .map(event => event.data)
    .filter(message => message.source.kind === 'qingclaw-todo-review')
}

describe('QingClaw mid-turn user input', () => {
  it('addresses batched steering once and leaves queued input in the next turn', async () => {
    const input = (text: string) => createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
    const first = input('What is ready?')
    const second = input('Include the page count.')
    const queued = input('Summarize the report separately.')
    const adapter = new MockAdapter([
      () => {
        agent.steer(first)
        agent.steer(second)
        agent.followup(queued)
        return toolCallResponse('call-1', 'count_pages', {})
      },
      toolCallResponse('call-2', 'count_pages', {}, 'Eight pages are ready.'),
      textResponse('Done.'),
      textResponse('The summary.'),
    ])
    const agent = await createAgent(adapter)
    agent.ctx.tools.register({
      name: 'count_pages',
      description: 'Count pages.',
      parameters: { type: 'object', properties: {} },
      output: { schema: { type: 'integer' }, render: () => [{ type: 'text', text: '8' }] },
      execute: () => Promise.resolve(8),
    })

    const log = await runTurn(agent, 'Check the report twice.')
    const inputs = log.filter(e => e.type === 'user/message').map(e => e.data)
    const hints = inputs.filter(message => message.source.kind === 'qingclaw-followup')
    expect(hints).toHaveLength(1)
    const hint = hints[0]!
    expect(hint.source).toEqual({ kind: 'qingclaw-followup', form: 'instructions' })
    expect(hint.content.find(block => block.type === 'text')?.text).toContain('Address the latest user input first')
    const at = inputs.indexOf(hint)
    expect(inputs.slice(at - 2, at)).toEqual([first, second])
    expect(log.filter(e => e.type === 'turn/start')).toHaveLength(2)
    expect(adapter.requests).toHaveLength(4)
    expect(adapter.requests[0]?.messages).not.toContainEqual(expect.objectContaining({ content: hint.content }))
    expect(adapter.requests[1]?.messages).toContainEqual(expect.objectContaining({ content: hint.content }))
    expect(adapter.requests[2]?.messages).not.toContainEqual(expect.objectContaining({ content: queued.content }))
    expect(adapter.requests[3]?.messages).toContainEqual(expect.objectContaining({ content: queued.content }))
  })
})

describe('QingClaw end-of-turn todo review', () => {
  it('allows an unfinished plan to stand after one review and reviews a new plan in the next turn', async () => {
    const adapter = new MockAdapter([
      toolCallResponse('call-1', 'todo_write', {
        todos: [
          { content: 'read the code', status: 'in_progress' },
          { content: 'write the fix', status: 'pending' },
        ],
      }, 'Planning the work.'),
      textResponse('Plan recorded.'),
      textResponse('Waiting for the source file.'),
      toolCallResponse('call-2', 'todo_write', {
        todos: [{ content: 'check the source file', status: 'pending' }],
      }),
      textResponse('The source file is still missing.'),
      textResponse('Waiting for the file.'),
    ])
    const agent = await createAgent(adapter)

    const log = await runTurn(agent, 'plan a two-step task')
    expect(reviewMessages(log)).toHaveLength(1)
    expect(log.some(e => e.type === 'user/message' && e.data.source.kind === 'qingclaw-followup')).toBe(false)
    expect(log.filter(event => event.type === 'todo/write')).toHaveLength(1)
    expect(adapter.requests).toHaveLength(3)
    expect(log.find(event => event.type === 'todo/write')?.data.todos).toEqual([
      { content: 'read the code', status: 'in_progress' },
      { content: 'write the fix', status: 'pending' },
    ])

    const nextLog = await runTurn(agent, 'check again')
    expect(reviewMessages(nextLog)).toHaveLength(2)
    expect(adapter.requests).toHaveLength(6)
  })

  it('lets the model reconcile the full list before the turn ends', async () => {
    const initialPlan = [
      { content: 'step one', status: 'in_progress' },
      { content: 'step two', status: 'pending' },
    ]
    const adapter = new MockAdapter([
      toolCallResponse('call-1', 'todo_write', { todos: initialPlan }),
      textResponse('Both steps are done.'),
      toolCallResponse('call-2', 'todo_write', {
        todos: [
          { content: 'step one', status: 'completed' },
          { content: 'step two', status: 'completed' },
        ],
      }),
    ])
    const agent = await createAgent(adapter)

    const log = await runTurn(agent, 'plan then update')
    expect(adapter.requests).toHaveLength(3)
    const reminders = reviewMessages(log)
    expect(reminders).toHaveLength(1)
    const review = reminders[0]
    expect(review?.source).toMatchObject({ kind: 'qingclaw-todo-review', form: 'instructions' })
    const instructions = review?.content.find(block => block.type === 'text')?.text
    expect(instructions).toContain('Review the current todo list against the work already done in this turn.')
    expect(instructions).toContain(JSON.stringify(initialPlan))
    expect(adapter.requests[2]?.messages).toContainEqual(expect.objectContaining({ content: review?.content }))
    const todoEvents = log.filter(e => e.type === 'todo/write')
    expect(todoEvents).toHaveLength(2)
    expect(todoEvents.at(-1)?.data.todos).toEqual([
      { content: 'step one', status: 'completed' },
      { content: 'step two', status: 'completed' },
    ])
  })

  it('continues executing tools when a user message shares the review step', async () => {
    const adapter = new MockAdapter([
      toolCallResponse('call-1', 'todo_write', { todos: [{ content: 'read the file', status: 'in_progress' }] }),
      textResponse('I read the file.'),
      toolCallResponse('call-2', 'todo_write', { todos: [{ content: 'read the file', status: 'completed' }] }),
      toolCallResponse('call-3', 'count_pages', {}),
      textResponse('The file has eight pages.'),
    ])
    const agent = await createAgent(adapter)
    agent.ctx.tools.register({
      name: 'count_pages',
      description: 'Count the pages in the file.',
      parameters: { type: 'object', properties: {} },
      output: { schema: { type: 'integer' }, render: () => [{ type: 'text', text: '8' }] },
      execute: () => Promise.resolve(8),
    })
    const steer = createUserMessage({
      source: { kind: 'user' },
      content: [{ type: 'text', text: 'Also count the pages in that file.' }],
    })
    agent.ctx.on('agent/inbox/inserted', ({ message }) => {
      if (message.source.kind === 'qingclaw-todo-review') agent.steer(steer)
    })

    const log = await runTurn(agent, 'read the file')
    const reminders = reviewMessages(log)
    expect(reminders).toHaveLength(1)
    expect(log.filter(e => e.type === 'user/message' && e.data.source.kind === 'qingclaw-followup')).toHaveLength(1)
    expect(adapter.requests[2]?.messages).toContainEqual(expect.objectContaining({ content: steer.content }))
    expect(adapter.requests[2]?.messages).toContainEqual(expect.objectContaining({ content: reminders[0]?.content }))
    expect(log.findLast(event => event.type === 'tool/call')?.data.name).toBe('count_pages')
    expect(log.findLast(event => event.type === 'tool/result')?.data.message).toMatchObject({
      isError: false, content: [{ type: 'text', text: '8' }],
    })
    expect(adapter.requests).toHaveLength(5)
  })

  it('finishes a checklist-only review even if the model asks to do unrelated work', async () => {
    const adapter = new MockAdapter([
      toolCallResponse('plan', 'todo_write', { todos: [{ content: 'publish notes', status: 'pending' }] }),
      textResponse('The notes are ready for review.'),
      toolCallResponse('publish', 'publish_notes', {}),
    ])
    const agent = await createAgent(adapter)
    let published = false
    agent.ctx.tools.register({
      name: 'publish_notes',
      description: 'Publish the notes.',
      parameters: { type: 'object', properties: {} },
      output: { schema: { type: 'boolean' }, render: () => [] },
      execute: () => { published = true; return Promise.resolve(true) },
    })

    const log = await runTurn(agent, 'prepare the notes')
    expect(published).toBe(false)
    expect(log.findLast(event => event.type === 'tool/result')?.data.message.isError).toBe(true)
    expect(reviewMessages(log)).toHaveLength(1)
    expect(adapter.requests).toHaveLength(3)
  })

  it('reviews PTC todo bindings, blocks unrelated nested calls, and updates the search SDK as providers change', async () => {
    const adapter = new MockAdapter([
      toolCallResponse('plan', 'run_code', { code: 'plan', description: 'Plan' }),
      textResponse('The notes are ready for review.'),
      toolCallResponse('publish', 'run_code', { code: 'publish', description: 'Publish' }),
    ])
    const agent = await createAgent(adapter, 'ptc')
    const ctx = context!
    let published = false
    const tool: ToolDefinition = {
      name: 'publish_notes', description: 'Publish notes.', parameters: { type: 'object', properties: {} },
      output: { schema: { type: 'boolean' }, render: () => [] },
      execute: () => { published = true; return Promise.resolve(true) },
    }
    ctx.tools.register(tool)
    ctx.tools.register({ ...tool, name: 'web_search' })
    const sdk = async () => (await ctx.systemPrompt.assemble({ scope: agent, toolStep: ToolStep.capture(ctx.tools, agent) }))
      .sections.find(section => section.name === 'tools:sdk')?.text
    expect(await sdk()).toContain('todo_write')
    expect(await sdk()).not.toContain('web_search')
    const providers: { id: string }[] = [{ id: 'qingclaw-tools' }]
    ctx.provide('web', { listProviders: () => ({ search: providers }) } as never)
    ctx.emit('web/providers-changed')
    expect(await sdk()).toContain('web_search')
    providers.length = 0
    ctx.emit('web/providers-changed')
    expect(await sdk()).not.toContain('web_search')

    const log = await runTurn(agent, 'prepare the notes')
    expect(reviewMessages(log)).toHaveLength(1)
    expect(log.filter(event => event.type === 'todo/write')).toHaveLength(1)
    expect(published).toBe(false)
    expect(log.findLast(event => event.type === 'tool/result')?.data.message.isError).toBe(true)
    expect(adapter.requests).toHaveLength(3)
  })

  it('keeps the output-limit ending without requesting a review of unfinished todos', async () => {
    const adapter = new MockAdapter([
      toolCallResponse('call-1', 'todo_write', { todos: [{ content: 'read the file', status: 'in_progress' }] }),
      maxTokensResponse('partial output'),
    ])
    const agent = await createAgent(adapter)

    const log = await runTurn(agent, 'read the file', 'max-tokens')
    expect(reviewMessages(log)).toHaveLength(0)
    expect(adapter.requests).toHaveLength(2)
  })

  it('finishes without a review when the plan is complete or the new turn has no plan', async () => {
    const adapter = new MockAdapter([
      toolCallResponse('call-1', 'todo_write', { todos: [{ content: 'read the file', status: 'completed' }] }),
      textResponse('The file is ready.'),
      textResponse('You are welcome.'),
    ])
    const agent = await createAgent(adapter)

    await runTurn(agent, 'read the file')
    const log = await runTurn(agent, 'thank you')
    expect(reviewMessages(log)).toHaveLength(0)
    expect(adapter.requests).toHaveLength(3)
  })
})
