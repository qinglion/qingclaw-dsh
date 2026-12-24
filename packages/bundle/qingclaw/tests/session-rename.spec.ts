/** Exercise the profile entries with real title storage, policy and tool dispatch. */
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { loadOverlayPatches } from '@deepseek-ai/dsh-app-boot'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createUserMessage, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { PtcRuntime, type PtcRunRequest, type PtcRunResult, type PtcRunSpec } from '@deepseek-ai/dsh-ptc-runtime'
import type { SessionId, SessionOrigin } from '@deepseek-ai/dsh-session'
import SessionTitle from '@deepseek-ai/dsh-session-title'
import { describe, expect, it, onTestFinished } from 'vitest'
import { MockAdapter, textResponse, toolCallResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import * as QingClaw from '../src/index.ts'

const tool = 'rename_current_session'
const title = '合同审查 · 交付'
const rename = (value: string) => toolCallResponse('rename', tool, { title: value })

class RenameRuntime extends PtcRuntime {
  readonly language = 'typescript'
  readonly isolation = 'fixture'
  resolve(request: PtcRunRequest): PtcRunSpec {
    return { ...request, cwd: request.cwd ?? process.cwd(), timeoutMs: request.timeoutMs ?? 5000 }
  }
  async run(request: PtcRunRequest): Promise<PtcRunResult> {
    await request.bindings[0]!.functions[tool]!({ title })
    return { output: [] }
  }
}

async function setup(mode: 'native' | 'ptc' = 'native', origin?: SessionOrigin) {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx, { tools: { mode }, workingDirectory: mode === 'ptc' })
  if (mode === 'ptc') await ctx.plugin(RenameRuntime)
  const loop = await mountAgentLoopTestHarness(ctx)
  const script: (StreamChunk[] | (() => StreamChunk[]))[] = []
  const adapter = new MockAdapter(script)
  ctx.llm.registerAdapter(['fixture'], adapter)
  const options = { provider: 'fixture', model: 'fixture' }
  const { agent } = await ctx.agents.create({
    sessionId: brandString<SessionId>('current'), agentOptions: options,
    meta: origin ? { origin, parentSession: brandString<SessionId>('other') } : {},
  })
  ctx.baseUrl = 'file:///'
  await ctx.plugin(Loader).await()
  ctx.loader.builtins.qingclaw = QingClaw
  ctx.loader.builtins.title = SessionTitle
  const entry = (bundle: string, id: string, name: string) => {
    const path = fileURLToPath(new URL('../../' + bundle + '/cordis.patch.yml', import.meta.url))
    const row = loadOverlayPatches(bundle, path).flatMap(patch => patch.insert ?? []).find(item => item.id === id)
    if (!row) throw new Error('Missing profile entry ' + id)
    return { ...row, name: 'cordis:' + name }
  }
  const distribution = entry('qingclaw', 'qingclaw-distribution', 'qingclaw')
  await ctx.loader.root.update([entry('base', 'session-title', 'title'), distribution])
  await ctx.loader.await()
  const other = await loop.create(brandString<SessionId>('other'), options)
  ctx.sessionTitle.rename(other.session, 'Other')
  async function turn(...responses: (StreamChunk[] | (() => StreamChunk[]))[]) {
    const start = agent.session.snapshotEvents().length
    script.push(...responses, textResponse('Done'))
    agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '请给本会话改名' }] }))
    await agent.whenIdle()
    const events = agent.session.snapshotEvents().slice(start)
    expect(events.findLast(event => event.type === 'turn/end')?.data.reason.kind).toBe('completed')
    expect(ctx.sessionTitle.get(other.session)?.title).toBe('Other')
    return events
  }
  return { ctx, agent, adapter, turn, distribution }
}

describe('current conversation title', () => {
  it.each(['rewind', 'side', 'subagent'] as const)('limits renaming to the primary conversation (%s)', async (origin) => {
    const { ctx, agent, adapter, turn } = await setup('native', origin)
    const log = await turn(rename(title))
    const primary = origin === 'rewind'
    expect(adapter.requests[0]?.tools?.some(item => item.name === tool) ?? false).toBe(primary)
    expect(log.find(e => e.type === 'tool/result')?.data.message.isError).toBe(!primary)
    expect(ctx.sessionTitle.get(agent.session)?.title === title).toBe(primary)
  })

  it('renames in one call, returns the actual title and keeps it across later messages', async () => {
    const { ctx, agent, adapter, turn, distribution } = await setup()
    const log = await turn(rename('  合同审查\n· 交付  '))
    const schema = adapter.requests[0]?.tools?.find(item => item.name === tool)
    expect(Object.keys(schema?.parameters.properties ?? {})).toEqual(['title'])
    expect(log.filter(e => e.type === 'tool/call').map(e => e.data.name)).toEqual([tool])
    expect(log.find(e => e.type === 'tool/result')?.data.message).toMatchObject({
      isError: false, content: [{ type: 'text', text: title }],
    })
    expect(log.filter(e => e.type === 'session/title' && e.data.source.kind === 'user')).toHaveLength(1)
    await turn()
    expect(ctx.sessionTitle.get(agent.session)?.title).toBe(title)
    await ctx.loader.root.update([distribution])
    await ctx.loader.await()
    expect(ctx.tools.getRegistration(tool, agent)).toBeUndefined()
  })

  it('preserves a manual rename during streaming and honors tool restrictions', async () => {
    const { ctx, agent, turn } = await setup()
    const log = await turn(() => {
      ctx.sessionTitle.rename(agent.session, 'Manual')
      return rename('Late')
    })
    expect(log.find(e => e.type === 'tool/result')?.data.message.isError).toBe(true)
    const invalid = await turn(rename(' \u200B '))
    expect(invalid.find(e => e.type === 'tool/result')?.data.message.isError).toBe(true)
    agent.ctx.tools.restrict({ deny: [tool] })
    const denied = await turn(rename('Denied'))
    expect(denied.find(e => e.type === 'tool/result')?.data.message.isError).toBe(true)
    expect(ctx.sessionTitle.get(agent.session)?.title).toBe('Manual')
  })

  it('uses the same scoped operation through the PTC bridge', async () => {
    const { ctx, agent, turn } = await setup('ptc')
    const log = await turn(toolCallResponse('program', 'run_code', { code: 'rename', description: 'Rename' }))
    expect(log.find(e => e.type === 'tool/result')?.data.message.isError).toBe(false)
    expect(ctx.sessionTitle.get(agent.session)?.title).toBe(title)
  })
})
