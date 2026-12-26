/** Exercise script outcome notices through the loop, shell and post-execute policy. */
import { Context } from '@deepseek-ai/cordis'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { createTestAgent, mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage, ToolCallId } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { PostToolDecision } from '@deepseek-ai/dsh-tools'
import { expect, it, onTestFinished } from 'vitest'
import { MockAdapter, textResponse, toolCallResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import LocalBashExecutor from '../../../shell/bash-local/src/index.ts'
import * as ShellEnv from '../../../shell/shell-env/src/index.ts'
import * as ToolBash from '../../../shell/tool-bash/src/index.ts'
import LocalSubprocessRuntime from '../../../subprocess/subprocess-local/src/index.ts'
import { installScriptOutcome } from '../src/script-outcome.ts'

const source = 'qingclaw-script-outcome'

async function harness() {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
  await ctx.plugin(AgentLoop, {})
  const policy = await ctx.plugin(installScriptOutcome)
  return { ctx, policy }
}

it.skipIf(process.platform === 'win32')('notices a masked failure after a real bash pipeline, without changing the result', async () => {
  const { ctx } = await harness()
  await ctx.plugin(LocalSubprocessRuntime)
  await ctx.plugin(ShellEnv)
  await ctx.plugin(LocalBashExecutor, { timeoutMs: 5000 })
  await ctx.plugin(ToolBash)
  const command = 'bash -c "echo HTTP 422 private-response >&2; exit 1" 2>&1 | tail -n 1'
  const adapter = new MockAdapter([
    toolCallResponse('first', 'bash', { command, description: 'Check the response' }),
    textResponse('Unverified.'), textResponse('Done.'),
  ])
  ctx.llm.registerAdapter(['mock'], adapter)
  const run = async (name: string) => {
    const agent = await createTestAgent(ctx, SessionId(name), { provider: 'mock', model: 'mock' })
    agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Explain HTTP 503' }] }))
    await agent.whenIdle()
    return agent.session.snapshotEvents()
  }
  const events = await run('first')
  const result = events.find(event => event.type === 'tool/result')?.data.message
  expect(result).toMatchObject({ isError: false, content: [{ type: 'text', text: 'HTTP 422 private-response\n' }] })
  const notices = events.filter(event => event.type === 'user/message').filter(event => event.data.source.kind === source)
  expect(notices).toHaveLength(1)
  const notice = notices[0]!.data
  expect(notice.source).toMatchObject({ form: 'notice', summary: '脚本执行结果待核实' })
  expect(JSON.stringify(notice)).not.toContain('private-response')
  expect(JSON.stringify(notice)).toContain('业务回执')
  expect(JSON.stringify(notice)).toContain('重复扣费')
  expect(adapter.requests[1]?.messages).toContainEqual(expect.objectContaining({ content: notice.content }))
  const other = await run('second')
  expect(other.some(event => event.type === 'user/message' && event.data.source.kind === source)).toBe(false)
  expect(adapter.requests).toHaveLength(3)
})

function foreground(stdout = '', stderr = '', exitCode = 0) {
  return {
    kind: 'foreground', cwd: '/test', signal: null, exitCode, aborted: false, timedOut: false, timeoutMs: 1000,
    stdout: { text: stdout, truncated: false }, stderr: { text: stderr, truncated: false },
  }
}

async function fixtures() {
  const { ctx, policy } = await harness()
  const agent = await createTestAgent(ctx, SessionId('test'), { provider: 'mock', model: 'mock' })
  let response: object | null
  for (const name of ['bash', 'pwsh', 'read']) {
    ctx.tools.register({
      name, description: 'Fixture', parameters: { type: 'object', properties: {} },
      output: { schema: { type: 'object', additionalProperties: true }, render: () => [{ type: 'text', text: 'raw result' }] },
      execute: async () => {
        if (response === null) throw new Error('fixture failure')
        return response
      },
    })
  }
  const execute = async (command: unknown, result: object | null, name = 'bash', scoped = true) => {
    response = result
    const batch = await ctx.tools.execute({
      ...scoped && { agent }, signal: new AbortController().signal,
      calls: [{ type: 'tool-call', name, id: ToolCallId('call'), arguments: JSON.stringify({ command }) }],
    })
    return batch.results[0]!.result
  }
  return { ctx, execute, policy }
}

it('uses the foreground value, including PowerShell and redirected errors from scripts', async () => {
  const { execute } = await fixtures()
  const cases = [
    ['python3.12 generate.py | tail', foreground("AttributeError: 'tuple' object has no attribute 'get'")],
    ['cd /tmp && env UTF8=1 ruby push.rb | tee report', foreground('', 'push.rb:42:in push: file missing (LoadError)')],
    ["'./env path/bin/python3' -u upload.py", foreground('HTTP/1.1 503 Service Unavailable')],
    ['python -', foreground("partial\n'list' object has no attribute 'get'")],
    ['python -c "run()"', foreground('urllib.error.HTTPError: HTTP Error 422: refused')],
    ['python gen.py', foreground('requests.exceptions.HTTPError: 422 Client Error')],
    ['curl -fS example.invalid', foreground('', 'curl: (22) The requested URL returned error: 503')],
    ['python crop_images.py | tail', foreground('', "python3: can't open file 'crop_images.py': [Errno 2]")],
    ['$env:PYTHONUTF8=1; & "C:\\App\\python.exe" write.py', foreground('', 'PermissionError: denied'), 'pwsh'],
    ["@'\nimport io\n'@ | & 'C:\\App\\python.exe' -", foreground('', 'Traceback (most recent call last):'), 'pwsh'],
    ['./legacy.sh', foreground('', '', 2)],
    ['& "C:\\Program Files\\python.exe" save.py', foreground('', 'FileNotFoundError: [Errno 2] missing'), 'pwsh'],
    ['.\\send.ps1', foreground('Traceback (most recent call last):'), 'pwsh'],
  ] as const
  for (const [command, output, name] of cases) {
    const result = await execute(command, output, name)
    expect(result, command).toMatchObject({ isError: false, value: output, additionalContexts: [{ source: { kind: source } }] })
  }
})

it('ignores log queries, ordinary output, unavailable results and unscoped calls', async () => {
  const { execute } = await fixtures()
  const failed = foreground('HTTP 422 failed')
  for (const command of ['grep "HTTP 422" output.txt', 'cat app.log | tail', 'tail -n 1 push.rb',
    'echo "python bad.py"', 'Select-String python log.txt', '', 7]) {
    expect((await execute(command, failed)).additionalContexts).toBeUndefined()
  }
  const command = 'python gen.py'
  for (const output of [
    foreground('HTTP 200 OK\nGuide to HTTP 503\nHTTP 4220'), foreground('HTTP 422\n' + 'x'.repeat(65536)),
    { ...failed, kind: 'promoted' }, { ...failed, kind: 'background' }, { ...failed, exitCode: null },
    { ...failed, aborted: true }, { ...failed, timedOut: true }, { ...failed, stopped: 'user' },
    { ...failed, sandbox: { denied: true } }, { ...failed, stdout: null }, { ...failed, stdout: { text: 1 } }, null,
  ]) expect((await execute(command, output)).additionalContexts).toBeUndefined()
  expect((await execute(command, failed, 'read')).additionalContexts).toBeUndefined()
  expect((await execute(command, failed, 'pwsh', false)).additionalContexts).toBeUndefined()
})

it('preserves downstream decisions and notices and stops on plugin disposal', async () => {
  const { ctx, policy, execute } = await fixtures()
  const message = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'other policy' }] })
  const command = 'ruby push.rb'
  const output = foreground('HTTP 503')
  let block = false
  ctx.on('tools/post-execute', async (): Promise<PostToolDecision> => block
    ? { kind: 'block', feedback: [{ type: 'text', text: 'blocked' }], additionalContexts: [message] }
    : { kind: 'accept', content: [{ type: 'text', text: 'redacted' }], additionalContexts: [message] })
  expect(await execute(command, output)).toMatchObject({
    isError: false, value: output, content: [{ text: 'redacted' }], additionalContexts: [message, { source: { kind: source } }],
  })
  block = true
  expect(await execute(command, output)).toMatchObject({ isError: true, content: [{ text: 'blocked' }], additionalContexts: [message] })
  block = false
  await policy.dispose()
  expect((await execute(command, output)).additionalContexts).toEqual([message])
})
