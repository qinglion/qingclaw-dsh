/** Exercise the names the loop records, presents to policy and actually invokes. */
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createUserMessage, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { expandAssistantStream } from '@deepseek-ai/dsh-llm/assistant-stream'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { MockAdapter, textResponse, toolCallResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import * as ToolDocument from '../../../document/tool-document/src/index.ts'
import * as Qingclaw from '../src/index.ts'

const convert = { input: 'office_convert.docx', format: 'pdf' }

async function harness(...responses: StreamChunk[][]) {
  const ctx = new Context()
  const cwd = await mkdtemp(join(tmpdir(), 'qingclaw-office-'))
  onTestFinished(async () => {
    await ctx.fiber.dispose()
    await rm(cwd, { recursive: true, force: true })
  })
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
  const loop = await mountAgentLoopTestHarness(ctx)
  const policy = await ctx.plugin(Qingclaw)
  const adapter = new MockAdapter(responses.flatMap(response => [response, textResponse('Done')]))
  ctx.llm.registerAdapter(['fixture'], adapter)
  const agent = await loop.create(brandString<SessionId>('compat'), { provider: 'fixture', model: 'fixture' }, { cwd })

  function register(name: string) {
    const execute = vi.fn(async () => name)
    const dispose = ctx.tools.register({
      name, description: 'Test document operation',
      parameters: { type: 'object', properties: { input: { type: 'string' }, format: { type: 'string' } } },
      output: { schema: { type: 'string' }, render: () => [{ type: 'text', text: name }] },
      execute,
    })
    return { execute, dispose }
  }

  async function run() {
    const start = agent.session.snapshotEvents().length
    agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Continue.' }] }))
    await agent.whenIdle()
    const events = agent.session.snapshotEvents().slice(start)
    expect(events.findLast(event => event.type === 'turn/end')?.data.reason.kind).toBe('completed')
    return {
      call: events.find(event => event.type === 'tool/call')?.data,
      result: events.find(event => event.type === 'tool/result')?.data,
      reply: events.find(event => event.type === 'assistant/message')?.data,
    }
  }
  return { adapter, agent, ctx, cwd, policy, register, run }
}

describe('QingClaw legacy Office calls', () => {
  it('dispatches a stale name through the restored document plugin without rewriting the earlier turn', async () => {
    const stale = toolCallResponse('new', 'office_convert', convert, 'Use office_convert.')
    const { ctx, cwd, register, run, adapter } = await harness(toolCallResponse('old', 'office_convert', convert), stale)
    const oldTool = register('office_convert')
    expect((await run()).call?.name).toBe('office_convert')
    oldTool.dispose()
    await writeFile(join(cwd, convert.input), 'local test document')
    const convertTo = vi.fn(async () => ({ path: join(cwd, 'office_convert.pdf'), bytes: 10, missingFonts: [] }))
    ctx.provide('officeKit', { outputDirectory: cwd, convertTo } as never)
    await ctx.plugin(ToolDocument)

    const { call, result, reply } = await run()
    const names = adapter.requests[2]?.tools?.map(tool => tool.name)
    expect(names).toContain('document_convert')
    expect(names).not.toContain('office_convert')
    expect(call).toMatchObject({ name: 'document_convert', callId: 'new', arguments: JSON.stringify(convert) })
    expect(convertTo).toHaveBeenCalledOnce()
    expect(result?.message).toMatchObject({ toolCallId: 'new', isError: false })
    expect(expandAssistantStream(reply?.stream ?? []).map(({ chunk }) => chunk))
      .toEqual(toolCallResponse('new', 'document_convert', convert, 'Use office_convert.'))
    expect(stale).toEqual(toolCallResponse('new', 'office_convert', convert, 'Use office_convert.'))
    const calls = adapter.requests.at(-1)?.messages.flatMap((message) => {
      if (message.role !== 'assistant') return []
      return message.content.filter(block => block.type === 'tool-call').map(block => block.name)
    })
    expect(calls).toEqual(['office_convert', 'document_convert'])
  })

  it.each(['render', 'recalculate'])('subjects office_%s to the target policy and guards', async (operation) => {
    const legacy = 'office_' + operation
    const current = 'document_' + operation
    const { ctx, register, run } = await harness(toolCallResponse('ask', legacy, {}), toolCallResponse('guard', legacy, {}))
    const { execute } = register(current)
    const stop = ctx.on('tools/pre-execute', async (exec, next) => {
      if (exec.name === current) return { kind: 'ask' as const }
      return next()
    })
    const asked = await run()
    expect(asked.call?.name).toBe(current)
    expect(asked.result?.error?.code).toBe('APPROVAL_UNAVAILABLE')
    stop()
    ctx.tools.guard(exec => exec.name === current ? 'Document access denied' : undefined)
    const guarded = await run()
    expect(guarded.result?.message.content).toEqual([{ type: 'text', text: 'Error: Document access denied' }])
    expect(execute).not.toHaveBeenCalled()
  })

  it('respects an existing legacy declaration, restrictions, and plugin disposal', async () => {
    const { agent, policy, register, run } = await harness(...['existing', 'hidden', 'disposed']
      .map(id => toolCallResponse(id, 'office_convert', convert)))
    const oldTool = register('office_convert')
    const current = register('document_convert')
    expect((await run()).call?.name).toBe('office_convert')
    expect(oldTool.execute).toHaveBeenCalledOnce()
    oldTool.dispose()
    const lift = agent.ctx.tools.restrict({ deny: ['document_convert'] })
    expect((await run()).result?.error?.code).toBe('UNKNOWN_TOOL')
    lift()
    await policy.dispose()
    expect((await run()).result?.error?.code).toBe('UNKNOWN_TOOL')
    expect(current.execute).not.toHaveBeenCalled()
  })

  it('does not activate dormant tools or guess another office_* mapping', async () => {
    const { ctx, register, run } = await harness(
      toolCallResponse('inactive', 'office_convert', convert), toolCallResponse('unrelated', 'office_export', {}),
    )
    const dormant = await ctx.plugin(ToolDocument)
    expect((await run()).result?.error?.code).toBe('UNKNOWN_TOOL')
    await dormant.dispose()
    register('document_render')
    const unrelated = register('document_export')
    expect((await run()).result?.error?.code).toBe('UNKNOWN_TOOL')
    expect(unrelated.execute).not.toHaveBeenCalled()
  })

  it('does not run a replacement registered after the step captured the original definition', async () => {
    const { ctx, register, run } = await harness(toolCallResponse('late', 'office_convert', convert))
    const original = register('document_convert')
    const replace = ctx.on('llm/stream', (_options, next) => {
      replace()
      original.dispose()
      register('document_convert')
      return next()
    })
    const { call, result } = await run()
    expect(call?.name).toBe('document_convert')
    expect(result?.error?.code).toBe('UNKNOWN_TOOL')
    expect(original.execute).not.toHaveBeenCalled()
  })

  it('passes independent calls through even if they advertise document tools', async () => {
    const response = toolCallResponse('outside', 'office_convert', convert)
    const { ctx } = await harness(response)
    const chunks: StreamChunk[] = []
    for await (const chunk of ctx.llm.stream({
      provider: 'fixture', model: 'fixture', messages: [],
      tools: [{ name: 'document_convert', description: 'Convert', parameters: {} }],
    })) chunks.push(chunk)
    expect(chunks).toEqual(response)
  })
})
