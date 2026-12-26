import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createUserMessage, type StreamChunk } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { createTestAgent, mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { MockAdapter, textResponse, toolCallResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import * as Qingclaw from '../src/index.ts'

const contexts: Context[] = []
afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
})

function lines(offset: number, count: number, totalLines: number, path = '/fixtures/brief.md') {
  return {
    path, offset, totalLines,
    lines: Array.from({ length: count }, (_, i) => ({ number: offset + i, text: 'private document content' })),
  }
}

type Result = ReturnType<typeof lines> | string | null

async function harness(...turns: Result[][][]) {
  const ctx = new Context()
  contexts.push(ctx)
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(AgentLoop, {})
  const policy = ctx.plugin(Qingclaw)
  await policy
  const results: Result[] = []
  const script: StreamChunk[][] = []
  for (const turn of turns) {
    for (const step of turn) {
      const calls: StreamChunk[] = []
      for (const [index, entry] of step.entries()) {
        const response = toolCallResponse(String(results.push(entry)), 'read', { limit: 2000 })
        for (const chunk of response) {
          if ('index' in chunk) calls.push({ ...chunk, index })
          else if (index === step.length - 1) calls.push(chunk)
        }
      }
      script.push(calls)
    }
    script.push(textResponse('Done.'))
  }
  const adapter = new MockAdapter(script)
  ctx.llm.registerAdapter(['mock'], adapter)
  const agent = await createTestAgent(ctx, brandString<SessionId>('coverage'), { provider: 'mock', model: 'mock' })
  agent.ctx.tools.register({
    name: 'read', description: 'Return a line window',
    parameters: { type: 'object', properties: { limit: { type: 'integer' } } },
    output: {
      schema: { oneOf: [{ type: 'object', additionalProperties: true }, { type: 'string' }] },
      render: () => [{ type: 'text', text: 'read output' }],
    },
    execute: () => {
      const value = results.shift()
      if (!value) throw new Error('read failed')
      return Promise.resolve(value)
    },
  })
  async function run(prompt: string): Promise<string[]> {
    const start = agent.session.snapshotEvents().length
    agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: prompt }] }))
    await agent.whenIdle()
    const log = agent.session.snapshotEvents().slice(start)
    expect(log.findLast(event => event.type === 'turn/end')?.data.reason.kind).toBe('completed')
    return log.flatMap((event) => {
      if (event.type !== 'user/message' || event.data.source.kind !== 'qingclaw-read-coverage') return []
      return event.data.content.flatMap(block => block.type === 'text' ? [block.text] : [])
    })
  }
  return { run, adapter, policy }
}

describe('QingClaw full-document reading coverage', () => {
  it('merges parallel and overlapping windows before the next request using actual lines', async () => {
    const { run, adapter } = await harness([
      [lines(8, 3, 10), lines(1, 3, 10), lines(2, 3, 10)],
      [lines(1, 4, 10)],
      [lines(4, 5, 10)],
    ])
    const notices = await run('已上传的卷宗请通读并核对全文。')
    expect(notices).toEqual([
      '本轮 read 尚未返回以下行号。若属于通读范围且未通过其他方式核对，请只补读缺口。无法核实的部分请说明。\n"/fixtures/brief.md"  5–7',
    ])
    expect(adapter.requests).toHaveLength(4)
    expect(adapter.requests[1]?.messages).toContainEqual(expect.objectContaining({
      content: [{ type: 'text', text: notices[0] }],
    }))
  })

  it('tracks separate files and restarts only the one whose total changed', async () => {
    const other = 'D:\\docs\\notes.txt'
    const { run } = await harness([
      [lines(1, 2, 6), lines(5, 2, 6, other)],
      [lines(4, 2, 5), lines(1, 4, 6, other)],
      [lines(1, 3, 5)],
    ])
    const notices = await run('Read both documents in full.')
    expect(notices).toHaveLength(2)
    expect(notices[0]).toContain('Lines missing from read this turn.')
    expect(notices[0]).toContain('"/fixtures/brief.md"  3–6')
    expect(notices[0]).toContain('"D:\\\\docs\\\\notes.txt"  1–4')
    expect(notices[1]).toMatch(/"\/fixtures\/brief\.md"  1–3$/)
    expect(notices[1]).not.toContain('notes.txt')
  })

  it('ignores failed, invalid and empty results, instructions, source code and fully covered files', async () => {
    const { run } = await harness([[
      null, 'no structured window', lines(1, 0, 4), lines(0, 2, 10), lines(1, 5, 4),
      { ...lines(1, 2, 7), offset: 2 },
      lines(1, 1, 5, 'C:\\test\\SKILL.md'), lines(1, 1, 2, 'a.ts'),
      lines(1, 2, 4), lines(3, 2, 4),
    ]])
    expect(await run('完整阅读全部材料')).toEqual([])
  })

  it.each([
    '我已经通读了材料，帮我改标题', '不需要通读，先看第一段', '向普通读者解释这份材料', '如何通读全文？', '阅读所有标题',
    'Do not read the entire document.', 'Summarize chapter two.', 'Read all headings.',
  ])(
    'leaves a new request alone: %s', async (prompt) => {
      const step = [[lines(1, 1, 10)]]
      const { run } = await harness(step, step)
      expect(await run('Read the entire document.')).toHaveLength(1)
      expect(await run(prompt)).toEqual([])
    },
  )

  it('preserves unreported parallel reads for the next admitted request', async () => {
    const files = ['one.md', 'two.md', 'three.md', 'four.md']
    const { run } = await harness([
      files.map(path => lines(1, 2, 30, path)),
      files.slice(0, 3).map(path => lines(3, 28, 30, path)),
      [lines(3, 28, 30, 'four.md')],
    ])
    const notices = await run('请看完所有材料后汇总')
    expect(notices).toHaveLength(2)
    expect(notices[0]).not.toContain('four.md')
    expect(notices[1]?.split('\n').slice(1)).toEqual(['"four.md"  3–30'])
  })

  it('bounds noisy tasks without starting extra steps or retaining document text', async () => {
    const step = Array.from({ length: 40 }, (_, i) => lines(2, 1, 100, `${'/'.repeat(140)}${i}.md`))
    const { run, adapter } = await harness([step, ...Array.from({ length: 9 }, (_, i) => [lines(4 + i * 2, 1, 100, step[i]!.path)])])
    const notices = await run('请通读文档')
    expect(notices).toHaveLength(6)
    expect(notices[0]?.split('\n')).toHaveLength(4)
    expect(notices.join('')).not.toContain('private document content')
    expect(notices.at(-1)).toContain('…')
    expect(adapter.requests).toHaveLength(11)
  })

  it('covers multiple disjoint gaps and stops notifying when a file has been read', async () => {
    const { run } = await harness([
      [lines(5, 1, 12), lines(1, 1, 12), lines(7, 1, 12)],
      [lines(2, 3, 12)],
      [lines(6, 7, 12)],
      [lines(2, 3, 12)],
    ])
    const notices = await run('把所有文件读一遍')
    expect(notices).toHaveLength(2)
    expect(notices[0]).toContain('2–4, 6–6, 8–12')
    expect(notices[1]).toContain('6–6, 8–12')
  })

  it('limits displayed gaps and declines to guess when windows are too fragmented', async () => {
    const fragments = Array.from({ length: 64 }, (_, i) => lines(2 + 2 * i, 1, 150))
    const { run } = await harness([fragments.slice(0, 3), fragments.slice(3)])
    const notices = await run('阅读所有材料')
    expect(notices).toHaveLength(1)
    expect(notices[0]).toContain('1–1, 3–3, 5–5, …')
  })

  it('unregisters all hooks with the policy', async () => {
    const { policy, run } = await harness([[lines(1, 1, 10)]])
    await policy.dispose()
    expect(await run('阅读全部材料')).toEqual([])
  })
})
