/** Exercise discovery in the model request, with the real catalog and step tool registry. */
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import SkillRegistry from '@deepseek-ai/dsh-skill'
import * as ToolSkill from '@deepseek-ai/dsh-tool-skill'
import { expect, it, onTestFinished } from 'vitest'
import { MockAdapter, textResponse, toolCallResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import * as ToolDocument from '../../../document/tool-document/src/index.ts'
import LocalBashExecutor from '../../../shell/bash-local/src/index.ts'
import * as ShellEnv from '../../../shell/shell-env/src/index.ts'
import * as ToolBash from '../../../shell/tool-bash/src/index.ts'
import LocalSubprocessRuntime from '../../../subprocess/subprocess-local/src/index.ts'
import * as Qingclaw from '../src/index.ts'

const done = textResponse('Done.')
const loadOffice = toolCallResponse('load', 'skill', { name: 'office' })
const guidance = '工具名、参数和调用方式以本步声明为准。'
const activate = '若当前目录列有 office 且尚未加载，先用 skill 加载 office，再检查下一步声明。'

async function harness(...responses: StreamChunk[][]) {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
  const loop = await mountAgentLoopTestHarness(ctx)
  const policy = await ctx.plugin(Qingclaw)
  await ctx.plugin(SkillRegistry)
  ctx.skills.register({ name: 'office', source: 'runtime', description: 'Office', content: 'Office instructions' })
  await ctx.plugin(ToolSkill)
  await ctx.plugin(ToolDocument)
  const adapter = new MockAdapter(responses)
  ctx.llm.registerAdapter(['mock'], adapter)
  const agent = await loop.create(SessionId('discovery'), { provider: 'mock', model: 'mock' }, { cwd: process.cwd() })
  async function run() {
    const offset = agent.session.snapshotEvents().length
    agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Continue.' }] }))
    await agent.whenIdle()
    const events = agent.session.snapshotEvents().slice(offset)
    expect(events.findLast(event => event.type === 'turn/end')?.data.reason.kind).toBe('completed')
    const hints = events.filter(event => event.type === 'user/message')
      .filter(event => event.data.source.kind === 'qingclaw-tool-discovery').map(event => event.data)
    return { hints, results: events.filter(event => event.type === 'tool/result').map(event => event.data) }
  }
  return { ctx, policy, adapter, agent, run }
}

it.skipIf(process.platform === 'win32')('recovers after a masked Bash lookup even with a custom persona and suppressed optional context', async () => {
  const command = 'which office_convert office_render 2>&1; printf "unrelated output"'
  const { ctx, agent, run, adapter } = await harness(toolCallResponse('probe', 'bash', { command, description: 'Locate tools' }), loadOffice, done)
  await ctx.plugin(LocalSubprocessRuntime)
  await ctx.plugin(ShellEnv)
  await ctx.plugin(LocalBashExecutor, { timeoutMs: 5000 })
  await ctx.plugin(ToolBash)
  agent.ctx.systemPrompt.section({ name: 'custom', order: 1, text: 'My custom role.', complete: true })
  agent.ctx.systemPrompt.suppressRuntimeContext()
  const { hints, results } = await run()
  expect(adapter.requests).toHaveLength(3)
  expect(JSON.stringify(adapter.requests[0]?.messages.filter(message => message.role === 'system'))).toContain('My custom role.')
  expect(JSON.stringify(adapter.requests[0]?.messages)).toContain(guidance)
  expect(adapter.requests[0]?.tools?.map(tool => tool.name)).not.toContain('document_convert')
  expect(results[0]?.message).toMatchObject({ isError: false, content: [{ type: 'text', text: 'unrelated output' }] })
  expect(hints).toHaveLength(1)
  expect(JSON.stringify(hints)).toContain(activate)
  expect(JSON.stringify(hints)).not.toContain('unrelated output')
  expect(adapter.requests[1]?.messages).toContainEqual(expect.objectContaining({ content: hints[0]?.content }))
  expect(adapter.requests[2]?.tools?.map(tool => tool.name)).toContain('document_convert')
})

it('keeps the original failure, then applies the existing mapping and guard only after skill activation', async () => {
  const { ctx, run, adapter } = await harness(toolCallResponse('early', 'office_render', {}), loadOffice,
    toolCallResponse('later', 'office_render', { input: 'sample.docx' }), done)
  ctx.tools.guard(exec => exec.name === 'document_render' ? 'Denied' : undefined)
  const { hints, results } = await run()
  expect(results[0]?.error?.code).toBe('UNKNOWN_TOOL')
  expect(results[1]?.message.isError).toBe(false)
  expect(results[2]?.message.isError).toBe(true)
  expect(results[2]?.error?.code).not.toBe('UNKNOWN_TOOL')
  expect(JSON.stringify(results[2]?.message)).toContain('Denied')
  expect(hints).toHaveLength(1)
  expect(JSON.stringify(hints)).toContain(activate)
  expect(adapter.requests).toHaveLength(4)
})

function foreground(exitCode: number, stdout = '', stderr = '') {
  return { kind: 'foreground', exitCode, stdout: { text: stdout }, stderr: { text: stderr } }
}

function shell(ctx: Context, name: string, value: object) {
  ctx.tools.register({
    name, description: 'Fixture', parameters: { type: 'object', properties: { command: { type: 'string' } } },
    output: { schema: { type: 'object', additionalProperties: true }, render: () => [{ type: 'text', text: 'Original' }] },
    execute: async () => value,
  })
}

it('suggests the current visible name for a failed PowerShell lookup after activation', async () => {
  const { ctx, run } = await harness(loadOffice, toolCallResponse('probe', 'pwsh', { command: 'Get-Command office_convert' }), done)
  shell(ctx, 'pwsh', foreground(1))
  const { hints } = await run()
  expect(hints).toHaveLength(1)
  expect(JSON.stringify(hints)).toContain('按本步声明使用已开放的 document_convert。')
  expect(JSON.stringify(hints)).not.toContain(activate)
})

it.each([
  ['bash', 'office_convert private.docx', foreground(127, '', 'bash: office_convert: command not found')],
  ['pwsh', '& "office_render" private.docx', foreground(1, '', 'office_render: CommandNotFoundException')],
  ['pwsh', 'where.exe office_render', foreground(1)],
  ['bash', 'command -v "office_recalculate"', foreground(1)],
  ['bash', 'type -a word_format', foreground(1)],
  ['bash', 'which office_render 2>&1; ls', foreground(0, 'office_render not found\nfile.pdf')],
  ['bash', 'which office_convert office_render; ls', foreground(0, '/usr/local/bin/office_convert\nfile.docx')],
] as const)('recognizes missing Office commands in %s (%s) without copying arguments', async (name, command, value) => {
  const { ctx, run } = await harness(toolCallResponse('call', name, { command }), done)
  shell(ctx, name, value)
  const { hints } = await run()
  expect(hints).toHaveLength(1)
  expect(JSON.stringify(hints)).toContain(activate)
  expect(JSON.stringify(hints)).not.toContain('private.docx')
})

it('does not repeat a general hint after an Office hint and rechecks the new turn independently', async () => {
  const { run, adapter } = await harness(toolCallResponse('foreign', 'external_tool', {}),
    toolCallResponse('first', 'office_render', {}), toolCallResponse('again', 'office_render', {}),
    toolCallResponse('other', 'another_tool', {}), done, done)
  const { hints } = await run()
  expect(hints).toHaveLength(2)
  expect(JSON.stringify(hints[0])).not.toContain(activate)
  expect(JSON.stringify(hints[1])).toContain(activate)
  expect((await run()).hints).toHaveLength(0)
  expect(adapter.requests).toHaveLength(6)
})

it('avoids suggesting a restricted skill or target', async () => {
  const { agent, run, adapter } = await harness(toolCallResponse('early', 'office_render', {}), done)
  agent.ctx.tools.restrict({ deny: ['skill', 'document_render'] })
  const { hints } = await run()
  expect(JSON.stringify(adapter.requests[0]?.messages)).not.toContain(guidance)
  expect(JSON.stringify(hints)).toContain('重新核对本步工具声明')
  expect(JSON.stringify(hints)).not.toMatch(/skill|document_render/)
})

it('deduplicates unknown names per turn without guessing a mapping or quoting private arguments', async () => {
  const missing = toolCallResponse('other', 'foreign_tool', { text: 'private-args' })
  const { ctx, run, policy, adapter } = await harness(missing, toolCallResponse('again', 'bash', { command: 'foreign_tool' }),
    done, toolCallResponse('next', 'bash', { command: 'foreign_tool' }), done, missing, done)
  shell(ctx, 'bash', foreground(127, '', 'bash: foreign_tool: command not found'))
  const { hints } = await run()
  expect(hints).toHaveLength(1)
  expect(JSON.stringify(hints)).toContain('查当前技能目录，按需加载匹配的技能')
  expect(JSON.stringify(hints)).not.toMatch(/office|private-args|foreign_tool/i)
  expect((await run()).hints).toHaveLength(1)
  await policy.dispose()
  expect((await run()).hints).toHaveLength(0)
  expect(adapter.requests).toHaveLength(7)
})

it.each([
  ['office_convert file.docx', foreground(0, 'converted')],
  ['which office_convert 2>&1; ls', foreground(0, '/usr/local/bin/office_convert\nfile.docx')],
  ['command -v office_render', foreground(0)],
  ['where.exe office_render; echo ok', foreground(0, 'C:\\Tools\\office_render.exe\nok')],
  ['which unrelated_cli', foreground(1)],
  ['which office_convert_v2', foreground(1)],
  ['echo "which office_convert"; ls', foreground(0)],
  ['cat log.txt', foreground(127, 'bash: office_render: command not found')],
  ['office_render', foreground(1, '', 'private failure')],
  ['which office_render', { ...foreground(1), timedOut: true }],
  ['which office_render', { ...foreground(1), sandbox: { denied: true } }],
] as const)('leaves successful commands, unrelated errors and interruptions alone (%s)', async (command, value) => {
  const name = command.startsWith('where.exe') ? 'pwsh' : 'bash'
  const { ctx, run, adapter } = await harness(toolCallResponse('call', name, { command }), done)
  shell(ctx, name, value)
  const { hints, results } = await run()
  expect(results[0]?.message).toMatchObject({ isError: false, content: [{ type: 'text', text: 'Original' }] })
  expect(hints).toEqual([])
  expect(adapter.requests).toHaveLength(2)
})
