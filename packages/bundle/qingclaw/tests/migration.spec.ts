/** Exercise migration guidance and approvals through QingClaw's normal tool pipeline. */
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage, ToolCallId } from '@deepseek-ai/dsh-llm'
import { buildSessionHeader, SessionId, type SessionOrigin } from '@deepseek-ai/dsh-session'
import { ToolExecutionPipeline } from '@deepseek-ai/dsh-tools/pipeline'
import { expect, it, onTestFinished, vi } from 'vitest'
import { MockAdapter, textResponse, toolCallResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import * as Qingclaw from '../src/index.ts'

const migrate = '这是我1.0版本对于这个专题的工作记录，你读取一下，我把它转移到2.0来。'
const script = { command: 'python migrate.py' }
const old = { command: 'ruby ~/.clacky/skills/article/push.rb' }

async function harness(origin?: SessionOrigin) {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx)
  await mountAgentLoopTestHarness(ctx)
  const bundle = await ctx.plugin(Qingclaw)
  const executed = vi.fn(async () => 'done')
  for (const name of ['bash', 'pwsh', 'write', 'edit', 'apply_patch', 'read']) {
    ctx.tools.register({
      name, description: name, parameters: { type: 'object', additionalProperties: true },
      output: { schema: { type: 'string' }, render: () => [{ type: 'text', text: 'done' }] },
      execute: executed,
    })
  }
  const make = async (id: string, ...responses: ConstructorParameters<typeof MockAdapter>[0]) => {
    const adapter = new MockAdapter(responses)
    ctx.llm.registerAdapter([id], adapter)
    const { agent } = await ctx.agents.create({
      sessionId: SessionId(id), agentOptions: { provider: id, model: 'model' },
      meta: origin ? { origin, parentSession: SessionId('source') } : {},
    })
    const run = async (text: string) => {
      agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
      await agent.whenIdle()
      const events = agent.session.snapshotEvents()
      expect(events.findLast(event => event.type === 'turn/end')?.data.reason.kind).toBe('completed')
      return events.findLast(event => event.type === 'tool/result')?.data.message
    }
    return { agent, run, adapter }
  }
  const approval = () => {
    const request = vi.fn<Context['approval']['request']>(async () => 'rejected')
    const service: Pick<Context['approval'], 'request'> = { request }
    ctx.provide('approval', service as Context['approval'])
    return request
  }
  const call = async (name: string, args: unknown) => {
    const batch = await ctx.tools.execute({
      signal: new AbortController().signal,
      calls: [{ type: 'tool-call', id: ToolCallId('a'), name, arguments: JSON.stringify(args) }],
    })
    return batch.results[0]!.result
  }
  return { ctx, make, call, approval, executed, bundle }
}

it.each(['rewind', 'side', 'subagent'] as const)('routes mid-turn migration guidance and script approval by conversation origin (%s)', async (origin) => {
  const { make, approval } = await harness(origin)
  const request = approval()
  const { agent, run } = await make('continued', () => {
    agent.steer(createUserMessage({ content: [{ type: 'text', text: migrate }], source: { kind: 'user' } }))
    return toolCallResponse('first', 'read', {})
  }, toolCallResponse('script', 'bash', script), textResponse('Done.'))
  const result = await run('请查看工作记录。')
  const inputs = agent.session.snapshotEvents().filter(e => e.type === 'user/message').map(e => e.data.source.kind)
  const primary = origin === 'rewind'
  expect({
    followup: inputs.includes('qingclaw-followup'),
    guidance: inputs.includes('qingclaw-migration'),
    approvals: request.mock.calls.length,
    scriptBlocked: result?.isError,
  }).toEqual({ followup: primary, guidance: primary, approvals: primary ? 1 : 0, scriptBlocked: primary })
})

it('gives the import path before work starts, pauses the migration script and leaves parallel and future tasks alone', async () => {
  const { make, approval, executed } = await harness()
  const request = approval()
  const a = await make('importing', toolCallResponse('a', 'bash', script), textResponse('Stopped.'),
    toolCallResponse('b', 'bash', script), textResponse('Next.'))
  const b = await make('normal', toolCallResponse('c', 'bash', script), textResponse('Done.'))
  const [blocked, ordinary] = await Promise.all([a.run(migrate), b.run('检查一下脚本的版本。')])
  expect(blocked?.isError).toBe(true)
  expect(ordinary?.isError).toBe(false)
  expect(request).toHaveBeenCalledOnce()
  expect(request.mock.calls[0]?.[0].agent).toBe(a.agent)
  expect(request.mock.calls[0]?.[0].displayReason?.zh).toContain('青狮龙虾 1.0 对话迁移')
  expect(executed).toHaveBeenCalledOnce()
  const first = JSON.stringify(a.adapter.requests[0]?.messages)
  for (const item of ['通用设置', '不要代购', '目标工作区新建会话', '核对路径']) expect(first).toContain(item)
  expect(JSON.stringify(b.adapter.requests[0]?.messages)).not.toContain('qingclaw-migration')
  expect((await a.run('检查另一个普通项目。'))?.isError).toBe(false)
  expect(request).toHaveBeenCalledOnce()
  expect(a.agent.session.snapshotEvents().filter(e => e.type === 'user/message' && e.data.source.kind === 'qingclaw-migration')).toHaveLength(1)
})

it('keeps migration approvals on confirmed continuation after restore, without extending them to the next task', async () => {
  const { ctx, make, approval, executed } = await harness()
  const request = approval()
  const route = Promise.withResolvers<(request: Request) => Promise<Response>>()
  ctx.provide('connection', { fetch: { register(value: { path: string; fetch: (request: Request) => Promise<Response> }) {
    if (value.path === '/api/qingclaw/continue') route.resolve(value.fetch)
    return () => {}
  } } })
  ctx.provide('deepseekAccount', {
    getPlatformSession: async () => ({ token: 'test', origin: 'https://qingclaw.com' }),
    refreshUsage: async () => {},
    getProfile: async () => ({ status: 'ready', value: { quotaRemaining: 1, quotaTotal: 100 } }),
  })
  const { agent, adapter } = await make('deepseek-account',
    [{ type: 'finish', reason: { kind: 'error', failure: { code: 'ACCOUNT_QUOTA', message: 'Quota' } } }],
    toolCallResponse('paused', 'bash', script), textResponse('Stopped.'),
    toolCallResponse('new', 'bash', script), textResponse('Done.'))
  agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: migrate }] }))
  await agent.whenIdle()
  const sessionId = SessionId('restored')
  const data = await ctx.sessionData.create(buildSessionHeader(sessionId), { seed: await agent.session.readEvents() })
  const restored = await ctx.agents.createFromData(data, {
    mode: 'restore', agentOptions: { provider: 'deepseek-account', model: 'model' },
  })
  onTestFinished(() => restored.dispose())
  const post = await route.promise
  const response = await post(new Request('http://localhost/api/qingclaw/continue', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionId, turn: 1 }),
  }))
  expect(await response.json()).toEqual({ status: 'accepted' })
  await restored.agent.whenIdle()
  expect(request).toHaveBeenCalledOnce()
  expect(executed).not.toHaveBeenCalled()
  expect(adapter.requests[1]?.messages.filter(m => m.source?.kind === 'qingclaw-migration')).toHaveLength(1)
  restored.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '检查普通项目' }] }))
  await restored.agent.whenIdle()
  expect(request).toHaveBeenCalledOnce()
  expect(executed).toHaveBeenCalledOnce()
})

it('requires approval even when a nested program invokes a script with its own signal', async () => {
  const { ctx, make, approval, executed } = await harness()
  const request = approval()
  const results: boolean[] = []
  ctx.tools.register({
    name: 'program', description: 'Nested tool', parameters: { type: 'object' },
    output: { schema: { type: 'string' }, render: () => [{ type: 'text', text: 'done' }] },
    async execute(_, exec) {
      const pipeline = new ToolExecutionPipeline(ctx, { get: (name, scope) => ctx.tools.get(name, scope) })
      const call = await pipeline.prepare({
        name: 'bash', arguments: script, callId: ToolCallId('sub'), rootCallId: exec.rootCallId,
        parent: { token: exec.token, host: exec.host },
        ...exec.agent && { agent: exec.agent }, ...exec.toolStep && { toolStep: exec.toolStep },
        signal: AbortSignal.any([exec.signal, new AbortController().signal]),
      })
      const outcome = call.kind === 'dispatch' ? await pipeline.dispatch(call.exec) : call
      results.push((await pipeline.complete(call.exec, outcome)).isError)
      return 'done'
    },
  })
  const { run } = await make('nested', toolCallResponse('a', 'program', {}), textResponse('Stopped.'),
    toolCallResponse('b', 'program', {}), textResponse('Next.'))
  await run(migrate)
  await run('检查另一个普通项目。')
  expect(results).toEqual([true, false])
  expect(request).toHaveBeenCalledOnce()
  expect(executed).toHaveBeenCalledOnce()
})

it.each([
  ['从 OpenClacky 导入旧聊天记录', true], ['把这段会话迁移到另一个工作区', true],
  ['从青狮龙虾 1.0 升级', true], ['Import my 1.0 chats', true],
  ['把旧对话导入青狮 2.0', true], ['导入旧聊天记录', true], ['将我的聊天记录从 1.0 迁移过来', true],
  ['把 1.0 版合同升级到 2.0', false],
  ['升级 1.0 版合同的排版', false], ['OpenClacky 提供商余额怎么看', false], ['导入 Excel 表格', false],
])('routes %s only when user intent refers to an upgrade or moving chats', async (text, expected) => {
  const { make } = await harness()
  const { adapter, run } = await make('intent', textResponse('Done.'))
  await run(text)
  expect(JSON.stringify(adapter.requests[0]?.messages).includes('qingclaw-migration')).toBe(expected)
})

it.each([
  ['bash', old], ['bash', { command: 'python3 fix.py "$DSH_HOME/sessions"' }],
  ['pwsh', { workdir: 'C:\\Users\\someone\\.clacky\\skills', command: 'python push.py' }],
  ['bash', { workdir: '/tmp/dsh-home/sessions', command: 'python migrate.py' }],
  ['pwsh', { command: 'python C:\\Users\\someone\\.clacky\\skills\\draw.py' }],
  ['pwsh', { command: 'curl http://127.0.0.1:7070/v1/images/generations' }],
  ['bash', { command: 'curl http://[::1]:7070/api/generate_image' }],
  ['write', { file_path: 'C:\\AppData\\QingClaw\\dsh-home\\state\\workspace.json' }],
  ['edit', { file_path: '/tmp/user/.dsh/sessions/id/session.v4.jsonl' }],
  ['apply_patch', { input: '*** Begin Patch\n*** Update File: old\n*** Move to: ~/.clacky/config.yml\n*** End Patch' }],
])('withholds %s when no approval channel is available for %j', async (name, args) => {
  const { call, executed } = await harness()
  expect(await call(name, args)).toMatchObject({ isError: true, error: { info: { code: 'APPROVAL_UNAVAILABLE' } } })
  expect(executed).not.toHaveBeenCalled()
})

it('leaves normal destinations and unrelated services untouched, including filenames mentioned in text', async () => {
  const { call, executed } = await harness()
  for (const [name, args] of [
    ['write', { file_path: 'notes.txt', content: '~/.clacky/config.yml' }],
    ['read', { file_path: './work/notes.md' }],
    ['apply_patch', { input: '*** Add File: report.md\n+~/.clacky/sessions' }],
    ['bash', { command: 'curl http://localhost:7070/health' }],
    ['pwsh', { command: 'python .clacky-other/report.py' }],
  ] as const) expect((await call(name, args)).isError).toBe(false)
  expect(executed).toHaveBeenCalledTimes(5)
  for (const args of [null, {}, { command: 7 }]) expect(JSON.stringify(await call('bash', args))).not.toContain('APPROVAL_UNAVAILABLE')
})

it('requires a fresh approval on each legacy invocation and removes the policy on disposal', async () => {
  const { make, approval, executed, bundle } = await harness()
  const request = approval()
  request.mockResolvedValueOnce('allowed-once').mockResolvedValueOnce('cancelled')
  const { run } = await make('user', toolCallResponse('one', 'bash', old), textResponse('Done.'),
    toolCallResponse('two', 'bash', old), textResponse('Cancelled.'), toolCallResponse('three', 'bash', old), textResponse('Done.'))
  expect((await run('使用原来的脚本'))?.isError).toBe(false)
  expect((await run('再试一次'))?.isError).toBe(true)
  expect(executed).toHaveBeenCalledOnce()
  await bundle.dispose()
  expect((await run('再试一次'))?.isError).toBe(false)
  expect(request).toHaveBeenCalledTimes(2)
})

it('preserves existing denials before asking about legacy tooling', async () => {
  const { ctx, call, approval, executed } = await harness()
  const request = approval()
  ctx.on('tools/pre-execute', async () => ({ kind: 'deny' as const, reason: 'locked' }))
  expect(await call('bash', old)).toMatchObject({ isError: true, error: { message: 'locked' } })
  expect(request).not.toHaveBeenCalled()
  expect(executed).not.toHaveBeenCalled()
})

it('respects a rejected pre-step without recording guidance or starting work', async () => {
  const { ctx, make, executed } = await harness()
  const { agent, adapter } = await make('rejected')
  ctx.on('agent/pre-step', async () => ({ kind: 'reject' as const }))
  agent.followup(createUserMessage({ content: [{ type: 'text', text: migrate }], source: { kind: 'user' } }))
  await agent.whenIdle()
  expect(adapter.requests).toHaveLength(0)
  expect(executed).not.toHaveBeenCalled()
  expect(agent.session.snapshotEvents().some(e => e.type === 'user/message' && e.data.source.kind === 'qingclaw-migration')).toBe(false)
})
