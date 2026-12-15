/** Exercise provider-side search previews and the registered recall tool through a native agent loop. */
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createUserMessage, type GenerateOptions, type StreamChunk, type ToolCallId } from '@deepseek-ai/dsh-llm'
import { extractTextContent } from '@deepseek-ai/dsh-llm/message'
import { buildSessionHeader, type SessionId } from '@deepseek-ai/dsh-session'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { MockAdapter, textResponse, toolCallResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import { installSearchRecall, projectSearchHistory } from '../../../llm/llm-qingclaw-account/src/search-history.ts'

const PROVIDER = 'deepseek-account'
const RECALL = 'qingclaw_recall_search'
const marker = 'page-two-only'
const original = 'a'.repeat(7500) + marker + 'b'.repeat(9000)

class SearchAdapter extends MockAdapter {
  override async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    yield* super.stream({ ...options, messages: projectSearchHistory(options.messages, options.tools) })
  }
}

async function harness(originalText = original) {
  const ctx = new Context()
  onTestFinished(async () => { await ctx.fiber.dispose() })
  await mountAgentLoopTestDependencies(ctx)
  const loop = await mountAgentLoopTestHarness(ctx)
  const policy = await ctx.plugin({
    name: 'test-search-policy',
    apply(scope: Context) { installSearchRecall(scope, PROVIDER) },
  })
  const script: StreamChunk[][] = []
  const adapter = new SearchAdapter(script)
  ctx.llm.registerAdapter([PROVIDER, 'other'], adapter)
  const execute = vi.fn(async () => originalText)
  ctx.tools.register({
    name: 'grep', description: 'Search the fixture',
    parameters: { type: 'object', properties: {} },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: typeof value === 'string' ? value : '' }],
    },
    execute,
  })

  async function turn(agent: Agent, call?: StreamChunk[], question = 'Continue.') {
    const start = adapter.requests.length
    if (call) script.push(call)
    script.push(textResponse('Done.'))
    agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: question }] }))
    await agent.whenIdle()
    const events = await agent.session.readEvents()
    expect(events.at(-1)?.type).toBe('turn/end')
    expect(events.findLast(event => event.type === 'turn/end')?.data.reason.kind).toBe('completed')
    const requests = adapter.requests.slice(start)
    expect(requests).toHaveLength(call ? 2 : 1)
    return {
      names: requests[0]?.tools?.map(tool => tool.name) ?? [],
      messages: requests[0]!.messages,
      result: call && events.findLast(event => event.type === 'tool/result')?.data,
      finalRequest: requests.at(-1)!,
    }
  }

  async function seed(session = 'first', provider = PROVIDER) {
    const agent = await loop.create(brandString<SessionId>(session), { provider, model: 'fixture' })
    const first = await turn(agent, toolCallResponse('search', 'grep', {}))
    const id = first.result!.message.id
    const second = await turn(agent)
    for (const request of [first.finalRequest, second.finalRequest]) {
      expect(request.tools?.some(tool => tool.name === RECALL)).toBe(false)
      expect(request.messages.find(message => message.id === id)?.content).toEqual([{ type: 'text', text: originalText }])
    }
    return { agent, id }
  }

  return { ctx, policy, seed, turn, execute }
}

describe('QingClaw reversible search previews', () => {
  it('keeps exact identifiers and Chinese phrases visible without waiting for a lookup', async () => {
    const text = 'x'.repeat(8000) + 'QX 编号 470861' + 'y'.repeat(1200) + '生效变更单号 659202' + 'z'.repeat(8000)
    const { seed, turn } = await harness(text)
    const { agent, id } = await seed()
    const { messages } = await turn(agent, undefined, '生效变更单号和 QX 编号是多少？')
    const preview = extractTextContent(messages.find(m => m.id === id)!.content)
    expect(preview).toContain('470861')
    expect(preview).toContain('659202')
    expect(preview.indexOf('470861')).toBeLessThan(preview.indexOf('659202'))
    expect(preview.length).toBeLessThan(2000)
  })

  it('leaves the result intact if matches are too widely distributed', async () => {
    const text = ('阶段预算 A9 ' + 'x'.repeat(900)).repeat(20)
    const { seed, turn } = await harness(text)
    const { agent, id } = await seed()
    const { messages } = await turn(agent, undefined, '对比各阶段预算。')
    expect(extractTextContent(messages.find(m => m.id === id)!.content)).toBe(text)
    const unrelated = await turn(agent, undefined, '21 + 17？' + 'a'.repeat(81) + '甲乙丙丁戊己庚辛壬癸'.repeat(6) + ' ' + Array.from({ length: 25 }, (_, n) => 'code' + String(n)).join(' '))
    expect(extractTextContent(unrelated.messages.find(m => m.id === id)!.content)).toContain(RECALL)
    expect(projectSearchHistory([], [{ name: RECALL, description: '', parameters: {} }])).toEqual([])
  })

  it.each(['前面那个数字是多少？', 'What was that number?'])('keeps the source for an unresolved reference %s', async (question) => {
    const { seed, turn } = await harness()
    const { agent, id } = await seed()
    const { messages } = await turn(agent, undefined, question)
    expect(extractTextContent(messages.find(m => m.id === id)!.content)).toBe(original)
  })

  it('locates a literal across a page boundary without reopening the original source', async () => {
    const { seed, turn, execute } = await harness('x'.repeat(5999) + 'QX[13] 正确编号' + 'y'.repeat(10500))
    const { agent, id } = await seed()
    const { result } = await turn(agent, toolCallResponse('find', RECALL, { id, query: 'QX[13]' }))
    const excerpt = extractTextContent(result!.message.content)
    expect(excerpt).toContain('[Page 1]')
    expect(excerpt).toContain('QX[13] 正确编号')
    expect(excerpt.length).toBeLessThan(400)
    expect(execute).toHaveBeenCalledOnce()
  })

  it('bounds repeated hits and treats wildcard characters as plain text', async () => {
    const { seed, turn } = await harness()
    const { agent, id } = await seed()
    const matches = await turn(agent, toolCallResponse('common', RECALL, { id, query: 'a' }))
    const text = extractTextContent(matches.result!.message.content)
    expect(text.split('[Page ')).toHaveLength(5)
    expect(text).toContain('More matches')
    const miss = await turn(agent, toolCallResponse('miss', RECALL, { id, query: '.*' }))
    expect(extractTextContent(miss.result!.message.content)).toContain('No exact match')
  })

  it.each([{}, { query: ' ' }, { query: 'x'.repeat(161) }, { page: 1, query: 'x' }])('rejects ambiguous or invalid lookup %#', async (lookup) => {
    const { seed, turn } = await harness()
    const { agent, id } = await seed()
    const { result } = await turn(agent, toolCallResponse('invalid', RECALL, { id, ...lookup }))
    expect(result?.message.isError).toBe(true)
  })

  it('shows output line ranges including split lines and exact page boundaries', async () => {
    const text = ('a'.repeat(39) + '\n').repeat(500)
    const { seed, turn } = await harness(text.slice(0, 6000) + 'x' + text.slice(6000))
    const { agent, id } = await seed()
    const { messages } = await turn(agent)
    const preview = extractTextContent(messages.find(message => message.id === id)!.content)
    expect(preview).toContain('Output lines by page: 1=1-150, 2=151-300, 3=300-450, 4=450-500.')
  })

  it('keeps two recent user turns intact and recalls the second page without executing grep again', async () => {
    const { seed, turn, execute } = await harness()
    const { agent, id } = await seed()
    const { names, messages, result, finalRequest } = await turn(agent, toolCallResponse('recall', RECALL, { id, page: 2 }))
    expect(names).toContain(RECALL)
    const preview = extractTextContent(messages.find(message => message.id === id)!.content)
    expect(preview).toContain(id)
    expect(preview).toContain(RECALL)
    expect(preview).not.toContain(marker)
    expect(preview.length).toBeLessThan(1200)
    const expected = [{ type: 'text', text: original.slice(6000, 12000) }]
    expect(result?.message).toMatchObject({ toolCallId: 'recall', isError: false, content: expected })
    expect(finalRequest.messages.find(message => message.id === result?.message.id)?.content).toEqual(expected)
    expect(agent.session.deriveMessages().find(message => message.id === id)?.content).toEqual([{ type: 'text', text: original }])
    expect(execute).toHaveBeenCalledOnce()
  })

  it('does not allow an id from another session even when that session has an eligible result', async () => {
    const { seed, turn } = await harness()
    const first = await seed()
    const second = await seed('second')
    const { names, result } = await turn(second.agent, toolCallResponse('foreign', RECALL, { id: first.id, page: 2 }))
    expect(names).toContain(RECALL)
    expect(result?.message.isError).toBe(true)
    expect(extractTextContent(result!.message.content)).not.toContain(marker)
  })

  it.each([0, 4])('rejects an out-of-range page %i', async (page) => {
    const { seed, turn } = await harness()
    const { agent, id } = await seed()
    const { result } = await turn(agent, toolCallResponse('past-end', RECALL, { id, page }))
    expect(result?.message.isError).toBe(true)
    expect(extractTextContent(result!.message.content)).toContain('Invalid search result page.')
  })

  it('does not add recall to a short search even after more turns', async () => {
    const { seed, turn } = await harness('a'.repeat(15_999))
    const { agent, id } = await seed()
    const { names, messages } = await turn(agent)
    expect(names).not.toContain(RECALL)
    expect(extractTextContent(messages.find(m => m.id === id)!.content)).toHaveLength(15_999)
  })

  it('returns adjoining pages without splitting surrogate pairs, gaps or overlap', async () => {
    const text = 'a'.repeat(5999) + '🦁' + 'b'.repeat(5998) + '📄' + 'c'.repeat(3999)
    const { seed, turn } = await harness(text)
    const { agent, id } = await seed()
    const pages: string[] = []
    for (const page of [1, 2, 3]) {
      const { result } = await turn(agent, toolCallResponse('read-' + String(page), RECALL, { id, page }))
      expect(result?.message.isError).toBe(false)
      pages.push(extractTextContent(result!.message.content))
    }
    expect(pages[1]?.startsWith('🦁')).toBe(true)
    expect(pages[2]?.startsWith('📄')).toBe(true)
    expect(pages.join('')).toBe(text)
    const { result } = await turn(agent, toolCallResponse('emoji', RECALL, { id, query: '🦁' }))
    expect(extractTextContent(result!.message.content)).toContain('[Page 2]')
  })

  it('finishes the bound account lookup and withdraws recall before the next provider runs', async () => {
    const { ctx, seed, turn } = await harness()
    const { agent, id } = await seed()
    const once = ctx.on('llm/stream', (_options, next) => {
      once()
      agent.model.select({ provider: 'other', model: 'fixture' })
      return next()
    })
    const { result, finalRequest } = await turn(agent, toolCallResponse('pending', RECALL, { id, query: marker }))
    expect(result?.message.isError).toBe(false)
    expect(extractTextContent(result!.message.content)).toContain(marker)
    expect(agent.session.requestContext()?.provider).toBe('other')
    expect(finalRequest.tools?.some(tool => tool.name === RECALL)).toBe(false)
    expect(extractTextContent(finalRequest.messages.find(m => m.id === id)!.content)).toBe(original)
    agent.model.select({ provider: PROVIDER, model: 'fixture' })
    expect((await turn(agent)).names).toContain(RECALL)
  })

  it('honors a recall execution guard even when the tool is declared', async () => {
    const { ctx, seed, turn } = await harness()
    const { agent, id } = await seed()
    ctx.tools.guard(exec => exec.name === RECALL ? 'Recall denied' : undefined)
    const { names, result } = await turn(agent, toolCallResponse('denied', RECALL, { id, page: 2 }))
    expect(names).toContain(RECALL)
    expect(result?.message.isError).toBe(true)
    expect(extractTextContent(result!.message.content)).toContain('Recall denied')
  })

  it.each(['source', 'recall', 'provider', 'dispose'])('keeps the original when recall is unavailable via %s', async (reason) => {
    const { seed, turn, policy } = await harness()
    const { agent, id } = await seed('first', reason === 'provider' ? 'other' : PROVIDER)
    if (reason === 'source') agent.ctx.tools.restrict({ deny: ['grep'] })
    if (reason === 'recall') agent.ctx.tools.restrict({ deny: [RECALL] })
    if (reason === 'dispose') await policy.dispose()
    const { names, result, messages } = await turn(agent, toolCallResponse('blocked', RECALL, { id, page: 2 }))
    expect(names).not.toContain(RECALL)
    expect(result?.error?.code).toBe('UNKNOWN_TOOL')
    expect(messages.find(message => message.id === id)?.content).toEqual([{ type: 'text', text: original }])
  })

  it('ignores session events without a live agent', async () => {
    const { ctx } = await harness()
    const id = brandString<SessionId>('unowned')
    const data = await ctx.sessionData.create(buildSessionHeader(id))
    try {
      const session = ctx.sessions.prepare(data, { mode: 'create' })
      const detach = ctx.sessions.enter(session)
      try {
        ctx.sessions.announce(session)
        session.append('turn/start', { turn: 1 })
        expect(ctx.agents.get(id)).toBeUndefined()
        session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
      } finally {
        detach()
      }
    } finally {
      await data.close()
    }
  })

  it('denies direct execution without a conversation step even for a valid id', async () => {
    const { ctx, seed, turn } = await harness()
    const { id, agent } = await seed()
    expect((await turn(agent)).names).toContain(RECALL)
    const batch = await ctx.tools.execute({
      signal: new AbortController().signal,
      calls: [{ type: 'tool-call', name: RECALL, id: brandString<ToolCallId>('outside'), arguments: JSON.stringify({ id, page: 2 }) }],
    })
    expect(batch.results[0]?.result.isError).toBe(true)
    expect(extractTextContent(batch.results[0]!.result.content)).toContain('Recall requires a direct account conversation step.')
  })

  it('checks the original tool again if access changes after request assembly', async () => {
    const { ctx, seed, turn } = await harness()
    const { agent, id } = await seed()
    const once = ctx.on('llm/stream', (_options, next) => {
      once()
      agent.ctx.tools.restrict({ deny: ['grep'] })
      return next()
    })
    const { names, result } = await turn(agent, toolCallResponse('late', RECALL, { id, page: 2 }))
    expect(names).toContain(RECALL)
    expect(result?.message.isError).toBe(true)
    expect(extractTextContent(result!.message.content)).not.toContain(marker)
  })
})
