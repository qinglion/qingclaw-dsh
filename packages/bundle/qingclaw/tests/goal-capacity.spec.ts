/** Model calls through the real goal tool and token meter, with a scripted model. */
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import { loadOverlayPatches } from '@deepseek-ai/dsh-app-boot'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import GoalService from '@deepseek-ai/dsh-goal'
import * as GoalDriver from '@deepseek-ai/dsh-goal-round-driver'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import * as ToolGoal from '@deepseek-ai/dsh-tool-goal'
import { expect, it, onTestFinished, vi } from 'vitest'
import { MockAdapter, textResponse, toolCallResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import * as Qingclaw from '../src/index.ts'

const claim = '排版验证失败，无法在剩余执行容量内保证交付质量。'

async function setup(reason: string, { limit = 40, window = 1_048_576, meter = true, auto = false } = {}) {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx)
  if (meter) await ctx.plugin(TokenMeter)
  await ctx.plugin(GoalService)
  if (auto) await ctx.plugin(GoalDriver)
  const loop = await mountAgentLoopTestHarness(ctx)
  await ctx.plugin(ToolGoal)
  const path = fileURLToPath(new URL('../cordis.patch.yml', import.meta.url))
  const row = loadOverlayPatches('qingclaw', path).flatMap(patch => patch.insert ?? [])
    .find(entry => entry.id === 'qingclaw-distribution')
  if (!row) throw new Error('Missing QingClaw distribution')
  ctx.baseUrl = 'file:///'
  await ctx.plugin(Loader).await()
  ctx.loader.builtins.qingclaw = Qingclaw
  await ctx.loader.root.update([{ ...row, name: 'cordis:qingclaw' }])
  await ctx.loader.await()
  const script = [textResponse('Step one'), textResponse('Step two')]
  const adapter = new class extends MockAdapter {
    override async resolveModel(provider: string, model: string) {
      return { ...await super.resolveModel(provider, model), context: { contextWindow: model === 'small' ? 229_240 : window } }
    }
  }(script)
  ctx.llm.registerAdapter(['mock'], adapter)
  const agent = await loop.create(SessionId('capacity'), { provider: 'mock', model: 'mock' })
  const goal = ctx.goals.create(agent, { objective: 'Prepare a report', maxGoalRounds: limit })
  const call = toolCallResponse('block', 'update_goal', {
    goal_id: goal.id, revision: goal.revision, action: 'blocked', blocked_reason: reason,
  })
  const requestBlock = () => script.push(call.map(chunk => chunk.type === 'usage'
    ? { ...chunk, usage: { inputTokens: 240, cacheReadTokens: 229_000, outputTokens: 20 } }
    : chunk), textResponse('Noted.'))
  requestBlock()
  if (auto) script.push(textResponse('Step four'))
  async function step(round: number) {
    agent.followup(createUserMessage({
      source: { kind: 'goal', goalId: goal.id, revision: goal.revision, round },
      content: [{ type: 'text', text: 'Continue.' }],
    }))
    await agent.whenIdle()
  }
  return { ctx, agent, adapter, step, requestBlock }
}

async function run(reason: string, options?: Parameters<typeof setup>[1]) {
  const { ctx, agent, adapter, step, requestBlock } = await setup(reason, options)
  for (let round = 1; round <= 3; round++) await step(round)
  const result = agent.session.snapshotEvents().find(event => event.type === 'tool/result')?.data
  async function nextRound() {
    requestBlock()
    await step(4)
    return ctx.goals.get(agent)
  }
  return { goal: ctx.goals.get(agent), result, adapter, agent, ctx, nextRound }
}

it.each([
  claim, '所需工作量超过剩余执行容量', '上下文窗口已满', '执行轮数已达上限',
  'Insufficient remaining execution capacity', 'The context window is full',
])('rejects unsupported exhaustion: %s', async (reason) => {
  const { goal, result, adapter } = await run(reason)
  expect(goal).toMatchObject({ phase: 'active', activation: 'armed', revision: 1, roundsStarted: 3 })
  expect(result?.error).toMatchObject({ name: 'GoalCapacityError', code: 'QINGCLAW_GOAL_CAPACITY' })
  expect(result?.message.isError).toBe(true)
  expect(JSON.stringify(adapter.requests.at(-1)?.messages)).toContain(
    '目标仍在进行。已启动 3/40 轮，最近一次输入占用 229240/1048576 tokens。'
    + '请继续推进可验证的下一步。若确有持续阻塞，请仅报告已验证的具体障碍，不要用工作量推断容量耗尽。',
  )
})

it.each([
  ['No access to the source file', {}],
  ['账户额度不足', {}],
  ['磁盘容量不足，写入失败', {}],
  [claim, { limit: 3 }],
  [claim, { window: 229_240 }],
  [claim, { window: 229_260 }],
  [claim, { meter: false }],
] as const)('leaves upstream blocking intact for %s %j', async (reason, options) => {
  const { goal, result } = await run(reason, options)
  expect(result?.message.isError).toBe(false)
  expect(goal).toMatchObject({ phase: 'blocked', blockedReason: { code: 'model-reported', message: reason } })
})

it('lets the real driver start another round and enforce its own limit', async () => {
  const { ctx, agent, adapter } = await setup(claim, { auto: true, limit: 4 })
  await vi.waitFor(() => {
    expect(ctx.goals.get(agent)).toMatchObject({
      phase: 'blocked', roundsStarted: 4, blockedReason: { code: 'round-limit' },
    })
  })
  expect(adapter.requests).toHaveLength(5)
  expect(JSON.stringify(adapter.requests.at(-1)?.messages)).toContain('Round: 4/4')
})

it('rechecks the remaining rounds on the next call', async () => {
  const { goal, nextRound } = await run(claim, { limit: 4 })
  expect(goal?.phase).toBe('active')
  expect(await nextRound()).toMatchObject({ phase: 'blocked', roundsStarted: 4 })
})

it('checks the new context window after switching models', async () => {
  const { goal, agent, nextRound } = await run(claim)
  expect(goal?.phase).toBe('active')
  agent.model.select({ provider: 'mock', model: 'small' })
  expect(await nextRound()).toMatchObject({ phase: 'blocked', roundsStarted: 4 })
})

it('removes the policy when the QingClaw distribution unloads', async () => {
  const { goal, ctx, nextRound } = await run(claim)
  expect(goal?.phase).toBe('active')
  await ctx.loader.root.update([])
  await ctx.loader.await()
  expect(await nextRound()).toMatchObject({ phase: 'blocked', roundsStarted: 4 })
})
