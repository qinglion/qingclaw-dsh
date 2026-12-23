import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { buildSessionHeader, type SessionId, type SessionEvent } from '@deepseek-ai/dsh-session'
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

async function createAgent(adapter: MockAdapter, mode: 'native' | 'ptc' = 'native', provider = 'mock'): Promise<Agent> {
  const ctx = new Context()
  context = ctx
  await mountAgentLoopTestDependencies(ctx, { tools: { mode }, workingDirectory: mode === 'ptc' })
  if (mode === 'ptc') await ctx.plugin(ChecklistRuntime)
  await ctx.plugin(AgentLoop, {})
  await ctx.plugin(ToolTodo, { allowParallelInProgress: true })
  await ctx.plugin(Qingclaw)
  ctx.llm.registerAdapter([provider], adapter)
  return ctx.agentLoop.create(brandString<SessionId>('todo-review'), { provider, model: 'mock' })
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

describe('QingClaw output limits', () => {
  it('continues truncated text once and records separate outcomes for both requests', async () => {
    const adapter = new MockAdapter([maxTokensResponse('Step one.'), textResponse('Step two.')])
    const agent = await createAgent(adapter, 'native', 'deepseek-account')
    const events = await runTurn(agent, 'Explain the process.')
    expect(adapter.requests).toHaveLength(2)
    expect(events.flatMap((event): string[] => {
      if (event.type === 'turn/end') return [event.data.reason.kind]
      if (event.type === 'user/message') return [event.data.source.kind]
      if (event.type === 'assistant/message') return event.data.message.content.flatMap(b => b.type === 'text' ? [b.text] : [])
      return []
    })).toMatchInlineSnapshot(`
      [
        "user",
        "Step one.",
        "max-tokens",
        "qingclaw-output-continuation",
        "Step two.",
        "completed",
      ]
    `)
  })

  it('stops at the second limit and grants a new user turn its own continuation', async () => {
    const adapter = new MockAdapter([
      maxTokensResponse('First'), maxTokensResponse('second'), maxTokensResponse('Third'), textResponse('fourth'),
    ])
    const agent = await createAgent(adapter, 'native', 'deepseek-account')
    await runTurn(agent, 'Tell me a story.', 'max-tokens')
    expect(adapter.requests).toHaveLength(2)
    await runTurn(agent, 'Tell another story.')
    expect(adapter.requests).toHaveLength(4)
  })

  it('preserves queued user input instead of adding another request', async () => {
    const adapter = new MockAdapter([() => {
      agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Change topic.' }] }))
      return maxTokensResponse('First')
    }, textResponse('New topic')])
    const agent = await createAgent(adapter, 'native', 'deepseek-account')
    const events = await runTurn(agent, 'Tell a story.')
    expect(events.filter(e => e.type === 'user/message').map(e => e.data.source.kind)).toEqual(['user', 'user'])
    expect(adapter.requests).toHaveLength(2)
  })

  it('recovers a partial tool call with a short answer and never executes the fragment', async () => {
    const adapter = new MockAdapter([[
      ...maxTokensResponse('Saving').slice(0, -2),
      { type: 'block-start', index: 1, blockType: 'tool-call' },
      ...maxTokensResponse('Saving').slice(-2),
    ], textResponse('The notes still need saving.')])
    const agent = await createAgent(adapter, 'native', 'deepseek-account')
    const log = await runTurn(agent, 'Save notes.')
    expect(adapter.requests).toHaveLength(2)
    expect(log.some(e => e.type === 'tool/call')).toBe(false)
    expect(adapter.requests[1]?.messages.at(-1)?.content.find(block => block.type === 'text')?.text)
      .toContain('Never claim an unfinished action ran')
  })

  it('asks for a useful answer when the first response only contains whitespace', async () => {
    const adapter = new MockAdapter([maxTokensResponse('   '), textResponse('Here is what remains.')])
    const agent = await createAgent(adapter, 'native', 'deepseek-account')
    await runTurn(agent, 'Give me a summary.')
    expect(adapter.requests).toHaveLength(2)
  })

  it('removes pending continuation when the user queues a new turn at the limit', async () => {
    const adapter = new MockAdapter([maxTokensResponse('Partial'), textResponse('New topic')])
    const agent = await createAgent(adapter, 'native', 'deepseek-account')
    agent.ctx.on('agent/inbox/inserted', ({ message }) => {
      if (message.source.kind === 'qingclaw-output-continuation') {
        agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Change topic.' }] }))
      }
    })
    const log = await runTurn(agent, 'Tell a story.')
    expect(log.filter(e => e.type === 'user/message').map(e => e.data.source.kind)).toEqual(['user', 'user'])
    expect(adapter.requests).toHaveLength(2)
  })

  it('honors cancellation before the extra request starts', async () => {
    const adapter = new MockAdapter([maxTokensResponse('First')])
    const agent = await createAgent(adapter, 'native', 'deepseek-account')
    agent.ctx.on('agent/inbox/inserted', ({ message }) => {
      if (message.source.kind === 'qingclaw-output-continuation') agent.cancel({ kind: 'user' })
    })
    agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Tell a story.' }] }))
    await agent.whenIdle()
    expect(agent.session.snapshotEvents().findLast(e => e.type === 'turn/end')?.data.reason.kind).toBe('aborted')
    expect(agent.inbox.nextTurn).toEqual([])
    expect(adapter.requests).toHaveLength(1)
  })

  it('drops the extra request if the selected model changes before admission', async () => {
    const adapter = new MockAdapter([maxTokensResponse('First')])
    const agent = await createAgent(adapter, 'native', 'deepseek-account')
    agent.ctx.on('agent/inbox/inserted', ({ message }) => {
      if (message.source.kind === 'qingclaw-output-continuation') agent.model.select({ provider: 'deepseek-account', model: 'other' })
    })
    await runTurn(agent, 'Tell a story.')
    expect(adapter.requests).toHaveLength(1)
  })

  it('never resumes an internal request as user input', async () => {
    const adapter = new MockAdapter([maxTokensResponse('Title')])
    const agent = await createAgent(adapter, 'native', 'deepseek-account')
    agent.followup(createUserMessage({
      source: { kind: 'qingclaw-todo-review', form: 'instructions' }, content: [{ type: 'text', text: 'Review tasks.' }],
    }))
    await agent.whenIdle()
    expect(adapter.requests).toHaveLength(1)
  })

  it('discards a restored continuation without a live request and leaves later user input intact', async () => {
    const adapter = new MockAdapter([textResponse('New response')])
    const agent = await createAgent(adapter, 'native', 'deepseek-account')
    agent.followup(createUserMessage({
      source: { kind: 'qingclaw-output-continuation', form: 'instructions' }, content: [{ type: 'text', text: 'Resume.' }],
    }))
    await agent.whenIdle()
    expect(adapter.requests).toHaveLength(0)
    await runTurn(agent, 'Start again.')
    expect(adapter.requests).toHaveLength(1)
  })

  it('handles the first user turn behind a restored continuation without another wakeup', async () => {
    const adapter = new MockAdapter([textResponse('New response')])
    const agent = await createAgent(adapter, 'native', 'deepseek-account')
    agent.inbox.append('next-turn', createUserMessage({
      source: { kind: 'qingclaw-output-continuation', form: 'instructions' }, content: [{ type: 'text', text: 'Resume.' }],
    }))
    const data = await agent.ctx.sessionData.create(buildSessionHeader(brandString<SessionId>('restored')), {
      seed: agent.session.snapshotEvents(),
    })
    const restored = await agent.ctx.agents.createFromData(data, {
      mode: 'restore', agentOptions: { provider: 'deepseek-account', model: 'mock' },
    })
    try {
      const events = await runTurn(restored.agent, 'Start again.')
      expect(events.flatMap(event => event.type === 'user/message' ? [event.data.source.kind] : [])).toEqual(['user'])
      expect(adapter.requests).toHaveLength(1)
      expect(restored.agent.inbox.nextTurn).toEqual([])
    } finally {
      await restored.dispose()
    }
  })

  it('never executes a tool proposed by a continuation', async () => {
    const adapter = new MockAdapter([maxTokensResponse('The checklist'), toolCallResponse('write', 'todo_write', {
      todos: [{ content: 'send notes', status: 'pending' }],
    })])
    const agent = await createAgent(adapter, 'native', 'deepseek-account')
    const log = await runTurn(agent, 'Summarize the checklist.')
    expect(log.filter(event => event.type === 'todo/write')).toHaveLength(0)
    expect(log.findLast(event => event.type === 'tool/result')?.data.message.isError).toBe(true)
    expect(adapter.requests).toHaveLength(2)
  })
})
