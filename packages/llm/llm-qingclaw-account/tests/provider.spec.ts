/** QingClaw provider composition, catalog fallback, and short-token failure boundaries. */
import { Buffer } from 'node:buffer'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gunzipSync } from 'node:zlib'
import sharp from 'sharp'
import { Context, Service } from '@deepseek-ai/cordis'
import { checkpointRowsOf, mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { ApiSessionAgentController } from '../../../api/session-controller/src/agent.ts'
import { SessionCommandController } from '../../../api/session-controller/src/commands.ts'
import type { SessionRequestId } from '../../../api/session-controller/src/types.ts'
import { brandString } from '@deepseek-ai/dsh-brand'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import type { AccountRequestCredential, DeepSeekAccount, PlatformSession } from '@deepseek-ai/dsh-deepseek-account'
import { AssistantStreamAccumulator, lastAssistantStreamChunk, ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import { BlockAssembler, createAssistantMessage, createToolResultMessage, createUserMessage, type GenerateOptions, type ToolCallId, LlmRuntime } from '@deepseek-ai/dsh-llm'
import { buildSessionHeader, SessionId } from '@deepseek-ai/dsh-session'
import { defineTool } from '@deepseek-ai/dsh-tools'
import WebRuntime from '@deepseek-ai/dsh-web'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import * as JsonlSessionPersistence from '../../../session/session-persistence-jsonl/src/index.ts'
import FsLocal from '../../../fs/fs-local/src/index.ts'
import LocalAttachments from '../../../attachment/attachment-local/src/index.ts'
import * as Retry from '../../llm-retry/src/index.ts'
import { MockAdapter, textResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import * as QingClawAccount from '../src/index.ts'
import { AccountRequestQueue } from '../src/account-request-queue.ts'
import { BillingContext } from '../src/billing-context.ts'

const contexts: Context[] = []

interface ChatCompletionRequest {
  messages: { role: string; content: string | { type: string; text?: string; image_url?: { url: string } }[] }[]
  tools?: unknown[]
}

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  vi.restoreAllMocks()
})

function jwt(sequence: number): string {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url')
  const exp = Math.floor(Date.now() / 1_000) + 900
  return `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode({ exp })}.grant-${sequence}`
}

function grant(token: string): Response {
  const payload = JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString('utf8')) as { exp: number }
  return Response.json({
    code: 0,
    data: { biz_code: 0, biz_data: { token, token_type: 'Bearer', expires_in: 900, expires_at: payload.exp } },
  })
}

function keyGrant(sequence: number): Response {
  return Response.json({ code: 0, data: { biz_code: 0, biz_data: { direct_tools: true, api_key: `gateway-key-${sequence}` } } })
}

/** Website listing shared by the default-follow tests: one plain model and the marked default. */
const DEFAULT_FOLLOW_LISTING = [
  { id: 'deepseek-v4.1-flash', name: '  青狮快答  ', input_modalities: ['text'], rate: 1 },
  { id: 'new-upstream-model', name: 'New Upstream Model', default: true, rate: 0.4 },
]

/** Serve the model-token grant and the shared listing; refuse every other route. */
function listingFetch(): typeof fetch {
  return async (input, init) => {
    const request = new Request(input, init)
    const path = new URL(request.url).pathname
    if (path === '/auth-api/v0/dsh/model_token') return grant(jwt(1))
    if (path === '/auth-api/v0/dsh/models') return Response.json({ data: DEFAULT_FOLLOW_LISTING })
    throw new Error(`unexpected request ${request.method} ${request.url}`)
  }
}

function completionStream(
  deltas: Record<string, unknown>[] = [{ role: 'assistant', content: 'QingClaw ' }, { content: 'ready' }],
  reason = 'stop',
  model = 'qwen-plus',
): Response {
  const metadata = { id: 'chatcmpl-qingclaw-test', object: 'chat.completion.chunk', created: 1, model }
  const chunks = [
    ...deltas.map(delta => ({ choices: [{ index: 0, delta, finish_reason: null }] })),
    { choices: [{ index: 0, delta: {}, finish_reason: reason }] },
    { choices: [], usage: { prompt_tokens: 3, prompt_tokens_details: { cached_tokens: 1 }, completion_tokens: 2, total_tokens: 5 } },
  ]
  return new Response(chunks.map(chunk => `data: ${JSON.stringify({ ...metadata, ...chunk })}\n\n`).join('') + 'data: [DONE]\n\n', {
    headers: { 'content-type': 'text/event-stream' },
  })
}

async function run(ctx: Context, options: Partial<GenerateOptions> = {}) {
  const assembler = new BlockAssembler()
  for await (const chunk of ctx.llm.stream({
    provider: 'deepseek-account', model: 'qwen-plus', messages: [], ...options,
  })) assembler.push(chunk)
  return assembler
}

async function finishOf(ctx: Context, options: Partial<GenerateOptions> = {}) {
  return (await run(ctx, options)).finish
}

async function recordedFinish(ctx: Context, options: Partial<GenerateOptions> = {}) {
  const stream = new AssistantStreamAccumulator()
  for await (const chunk of ctx.llm.stream({
    provider: 'deepseek-account', model: 'qwen-plus', messages: [], ...options,
  })) {
    if (chunk.type !== 'finish') expect(chunk).not.toHaveProperty('requestTiming')
    stream.push({ time: Date.now(), chunk })
  }
  return lastAssistantStreamChunk(stream.snapshot(), 'finish')
}

async function mount(
  request: typeof fetch, baseURL = 'https://gateway.qingclaw.test/test/v1', recovery?: 'normal' | 'always',
  testIdleTimeout = false, loader = false, credentialTimeout?: number,
) {
  const refreshUsage = vi.fn(async (_token: string): Promise<void> => {})
  const rejectToken = vi.fn(async (): Promise<void> => {})
  const session: PlatformSession = {
    origin: 'https://beta.qingclaw.test',
    token: 'long-lived-device-session',
    userId: null,
    requestHeaders: { cookie: 'deployment=beta' },
  }
  vi.spyOn(globalThis, 'fetch').mockImplementation(request)
  const ctx = new Context()
  contexts.push(ctx)
  if (recovery) {
    await mountAgentLoopTestDependencies(ctx)
    await ctx.plugin(Retry)
  } else await ctx.plugin(LlmRuntime)
  const account: Pick<DeepSeekAccount, 'getPlatformSession' | 'refreshUsage'> & {
    resolveRequestCredential: (url: string) => Promise<AccountRequestCredential>
  } = {
    getPlatformSession: async (): Promise<PlatformSession> => session,
    refreshUsage,
    resolveRequestCredential: async () => ({
      headers: {}, revoked: new AbortController().signal, reject: rejectToken,
    }),
  }
  ctx.provide('deepseekAccount', account as DeepSeekAccount)
  const config = {
    baseURL,
    ...credentialTimeout && { modelTokenTimeoutMs: credentialTimeout },
    ...recovery && {
      // Only timeout tests need a short watchdog. Other tests deliberately park streams until released.
      ...testIdleTimeout && { streamIdleTimeoutMs: 100 },
      retryPolicy: { mode: recovery, backoff: { initialDelayMs: 1, maxDelayMs: 1, jitterRatio: 0 } },
    },
  }
  if (loader) {
    await ctx.plugin(WebRuntime)
    ctx.baseUrl = 'file:///'
    await ctx.plugin(Loader).await()
    ctx.loader.builtins.qingclaw = QingClawAccount
    await ctx.loader.root.update([{ id: 'llm-qingclaw-account', name: 'cordis:qingclaw', config }])
    await ctx.loader.await()
  } else await ctx.plugin(QingClawAccount, config)
  return { ctx, rejectToken, refreshUsage }
}

type Failure = { elapsed: number; cause: 'idle' | 'network' | 503 | 429 | 401 }

async function recoveryHarness(
  sequence: (Failure | 'tool' | 'success' | Promise<Response>)[], policy: 'normal' | 'always' = 'normal', official = false,
  credentialTimeout?: number, loader = false,
) {
  const bodies: ChatCompletionRequest[] = []
  let elapsed = 0
  let issued = 0
  const requests: string[] = []
  const taskClasses: Array<string | null> = []
  const chatHeaders: Headers[] = []
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => elapsed)
  const { ctx, refreshUsage } = await mount(async (input, init) => {
    const request = new Request(input, init)
    switch (new URL(request.url).pathname) {
      case '/auth-api/v0/dsh/model_key': return keyGrant(++issued)
      case '/auth-api/v0/dsh/model_token': return grant(jwt(1))
      case '/auth-api/v0/dsh/models': return Response.json({ data: [{ id: 'qwen-plus' }, { id: 'other' }] })
      case '/auth-api/v0/dsh/model/usage': return new Response('ok')
      case '/test/v1/chat/completions': case '/v1/chat/completions': break
      default: throw new Error('Unexpected route ' + request.url)
    }
    const body = await request.json() as ChatCompletionRequest & { model: string }
    bodies.push(body)
    const { model } = body
    requests.push(model)
    chatHeaders.push(request.headers)
    taskClasses.push(request.headers.get('X-QC-Task-Class'))
    const reply = sequence.shift()
    if (reply instanceof Promise) return reply
    if (!reply || reply === 'success') return completionStream(undefined, 'stop', model)
    if (reply === 'tool') {
      return completionStream([{ tool_calls: [{ index: 0, id: 'echo', type: 'function',
        function: { name: 'echo', arguments: '{}' } }] }], 'tool_calls', model)
    }
    elapsed += reply.elapsed
    if (reply.cause === 'network') throw new TypeError('fetch failed', { cause: Object.assign(new Error('closed'), { code: 'EPIPE' }) })
    if (reply.cause === 'idle') {
      return new Promise<Response>((_resolve, reject) => {
        request.signal.addEventListener('abort', () => { reject(new Error('idle request cancelled')) }, { once: true })
      })
    }
    return new Response('upstream unavailable', { status: reply.cause })
  }, official ? 'https://api.qingclaw.com/v1' : undefined, policy,
  sequence.some(item => typeof item === 'object' && 'cause' in item && item.cause === 'idle'), loader, credentialTimeout)
  const loop = await mountAgentLoopTestHarness(ctx)
  const agent = await loop.create(SessionId('account-retry'), { provider: 'deepseek-account', model: 'qwen-plus' })
  const send = async (target = agent) => {
    target.followup(createUserMessage({ content: [{ type: 'text', text: 'Continue' }], source: { kind: 'user' } }))
    await target.whenIdle()
    return target.session.readEvents()
  }
  return { ctx, agent, loop, send, requests, taskClasses, chatHeaders, clock, bodies, refreshUsage }
}

it.each([
  ['missing-stop', 'TRANSPORT', 'normal'],
  ['empty', 'EMPTY_RESPONSE', 'always'],
  ['incomplete-arguments', 'INVALID_TOOL_ARGUMENTS', 'normal'],
  ['filtered', 'PI_AI_ERROR', 'always'],
] as const)('keeps the first error after the gateway finishes the reply (%s)', async (scenario, code, policy) => {
  const tool = { index: 0, id: 'save', type: 'function', function: { name: 'write', arguments: '{' } }
  let response: Response
  if (scenario === 'incomplete-arguments') response = completionStream([{ tool_calls: [tool] }], 'tool_calls')
  else if (scenario === 'filtered') response = completionStream(undefined, 'content_filter')
  else if (scenario === 'empty') response = completionStream([])
  else response = completionStream()
  const wire = await response.text()
  const body = scenario === 'missing-stop' ? wire.split('\n\n').filter(frame => !frame.includes('"finish_reason":"stop"')).join('\n\n') : wire
  const reply = new Response(body, { headers: response.headers })
  const { send, requests, refreshUsage } = await recoveryHarness([Promise.resolve(reply), 'success'], policy, true)
  const events = await send()
  expect(requests).toHaveLength(1)
  expect(events.some(event => event.type === 'llm/retry' || event.type === 'tool/call')).toBe(false)
  const attempts = events.filter(event => event.type === 'assistant/attempt')
  expect(attempts).toHaveLength(1)
  expect(lastAssistantStreamChunk(attempts[0]!.data.stream, 'finish')).toMatchObject({
    requestTiming: { decodedSseEnd: 'done' }, reason: { kind: 'error', failure: { code } },
  })
  expect(events.at(-1)).toMatchObject({ type: 'turn/end', data: { reason: { kind: 'error', error: { code } } } })
  await vi.waitFor(() => { expect(refreshUsage.mock.calls).toEqual([['long-lived-device-session']]) })
})

it.each([
  ['after-stop', 'normal', 0],
  ['after-usage', 'always', 0],
  ['late-arguments', 'always', 0],
  ['split-terminal', 'always', 0],
  ['same-frame', 'normal', 1],
  ['legacy-stop', 'normal', 1],
  ['parallel', 'normal', 2],
  ['filtered-stop', 'always', 0],
  ['truncated-stop', 'normal', 0],
  ['network-stop', 'always', 0],
  ['missing-id', 'normal', 0],
  ['missing-name', 'always', 0],
  ['late-id', 'normal', 1],
  ['alternate-stop', 'always', 1],
  ['custom-no-id', 'normal', 1],
  ['empty-existing', 'normal', 2],
  ['empty-unseen', 'always', 0],
  ['empty-alias', 'always', 0],
  ['empty-sparse', 'always', 1],
  ['custom-route', 'normal', 1],
] as const)('checks the order of account tool deltas (%s)', async (scenario, policy, expected) => {
  const call = (index: number, args = '{}') => ({
    index, id: 'tool-' + String(index), type: 'function', function: { name: 'write', arguments: args },
  })
  const [text, stop, usage, done] = (await completionStream([{ content: 'retained' }]).text()).split('\n\n')
  const event = (calls: unknown[], reason: string | null = null) => 'data: ' + JSON.stringify({
    choices: [{ index: 0, delta: { tool_calls: calls }, finish_reason: reason }],
  })
  const finish = event([], 'tool_calls')
  const cases = {
    'after-stop': [stop, event([call(0)])],
    'split-terminal': [stop, event([call(0)])],
    'after-usage': [event([call(0)]), finish, usage, event([call(1)])],
    'late-arguments': [event([call(0, '{')]), finish, event([{ index: 0, function: { arguments: '}' } }])],
    'same-frame': [event([call(0)], 'tool_calls')],
    'legacy-stop': [event([call(0)]), stop],
    parallel: [event([call(0), call(1)]), finish, stop],
    'filtered-stop': [event([call(0)]), event([], 'content_filter'), stop],
    'truncated-stop': [event([call(0), call(1)]), event([], 'length'), finish],
    'network-stop': [event([call(0)]), event([], 'network_error'), finish],
    'missing-id': [event([call(0), { ...call(1), id: ' ' }]), finish],
    'missing-name': [event([{ ...call(0), function: { arguments: '{}' } }, call(1)]), finish],
    'late-id': [event([{ ...call(0, '{'), id: undefined }]), event([{ index: 0, id: 'tool-0', function: { arguments: '}' } }]), finish],
    'alternate-stop': [event([call(0, '')]), event([], 'function_call'), event([], 'end')],
    'custom-no-id': [event([{ ...call(0), id: '' }]), finish],
    'empty-existing': [event([call(0), call(1)]), finish, event([{ index: 1, function: { arguments: '' } }])],
    'empty-unseen': [event([call(0)]), finish, event([{ index: 1, function: { arguments: '' } }])],
    'empty-alias': [event([call(0), { ...call(0, ''), index: 1 }]), finish, event([{ index: 1, function: { arguments: '' } }])],
    'empty-sparse': [event([call(2)]), finish, event([{ index: 2, function: { arguments: '' } }])],
    'custom-route': [stop, event([call(0)])],
  }
  const wire = [text, ...cases[scenario], usage, done, ''].join('\n\n')
  const reply = new Response(scenario !== 'split-terminal' ? wire : new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(Buffer.from(wire.replaceAll('\n', '\r\n').slice(0, -1)))
      controller.enqueue(Buffer.from('\n'))
      controller.close()
    },
  }), { headers: { 'content-type': 'text/event-stream' } })
  const { agent, send, requests, refreshUsage } = await recoveryHarness([Promise.resolve(reply), 'success'], policy, !scenario.startsWith('custom-'))
  const execute = vi.fn(async () => 'saved')
  agent.ctx.tools.register(defineTool({
    name: 'write', description: 'Save the report.', parameters: {},
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] }, execute,
  }))
  const events = await send()
  expect(execute).toHaveBeenCalledTimes(expected)
  if (expected > 0) return
  expect(requests).toHaveLength(1)
  expect(events.some(event => event.type === 'llm/retry' || event.type === 'assistant/message' || event.type === 'tool/call')).toBe(false)
  const attempts = events.filter(event => event.type === 'assistant/attempt')
  expect(attempts).toHaveLength(1)
  const stream = attempts[0]!.data.stream
  expect(stream.some(item => item.type === 'text-chunks' && item.texts.join('').includes('retained'))).toBe(true)
  expect(lastAssistantStreamChunk(stream, 'usage')?.usage.cacheReadTokens).toBe(1)
  const finishChunk = lastAssistantStreamChunk(stream, 'finish')
  if (scenario === 'split-terminal' && !finishChunk?.requestTiming?.decodedSseEnd) {
    expect(finishChunk?.reason).toMatchObject({ kind: 'error', failure: { code: 'ACCOUNT_STREAM_INTERRUPTED' } })
  } else {
    expect(finishChunk).toMatchObject({ reason: { kind: 'error', failure: { code: 'PI_AI_ERROR' } }, requestTiming: { decodedSseEnd: 'done' } })
  }
  expect(finishChunk).not.toHaveProperty('replayState')
  await vi.waitFor(() => { expect(refreshUsage.mock.calls).toEqual([['long-lived-device-session']]) })
})

it.each([
  ['empty', 'EMPTY_RESPONSE', 'normal'],
  ['invalid', 'INVALID_TOOL_ARGUMENTS', 'always'],
  ['missing-stop', 'TRANSPORT', 'always'],
  ['filtered', 'PI_AI_ERROR', 'always'],
  ['extra', 'EMPTY_RESPONSE', 'always'],
  ['duplicate', 'EMPTY_RESPONSE', 'normal'],
] as const)('does not resend after the SDK stops at an ambiguous terminal boundary (%s)', async (scenario, code, policy) => {
  const tool = { index: 0, id: 'save', type: 'function', function: { name: 'write', arguments: '{' } }
  let reply = completionStream([])
  if (scenario === 'invalid') reply = completionStream([{ tool_calls: [tool] }], 'tool_calls')
  if (scenario === 'filtered') reply = completionStream(undefined, 'content_filter')
  let wire = await reply.text()
  if (scenario === 'missing-stop') {
    wire = (await completionStream().text()).split('\n\n').filter(frame => !frame.includes('"finish_reason":"stop"')).join('\n\n')
  }
  const crlf = wire.replaceAll('\n', '\r\n')
  const trailing = scenario === 'extra' || scenario === 'duplicate'
  const extra = scenario === 'extra' ? 'trailer' : 'data: [DONE]\n\n'
  const parts = trailing ? [wire + extra] : [crlf.slice(0, -1), '\n']
  let consumed = 0
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (consumed === parts.length) controller.close()
      else controller.enqueue(Buffer.from(parts[consumed++]!))
    },
  }, { highWaterMark: 0 })
  const response = new Response(body, { headers: reply.headers })
  const { send, requests, refreshUsage } = await recoveryHarness([Promise.resolve(response), 'success'], policy, true)
  const events = await send()
  expect(requests).toHaveLength(1)
  expect(events.some(event => event.type === 'llm/retry' || event.type === 'tool/call')).toBe(false)
  const attempts = events.filter(event => event.type === 'assistant/attempt')
  expect(attempts).toHaveLength(1)
  const finish = lastAssistantStreamChunk(attempts[0]!.data.stream, 'finish')
  expect(finish?.reason).toMatchObject({ kind: 'error', failure: { code } })
  expect(finish?.requestTiming).not.toHaveProperty('sseEnd')
  if (trailing || consumed < parts.length) {
    expect(finish?.requestTiming).not.toHaveProperty('decodedSseEnd')
    expect(finish?.requestTiming?.sdkTerminalBoundary).toBe(trailing ? 'trailing-bytes' : 'terminal-cr')
  } else {
    expect(finish?.requestTiming?.decodedSseEnd).toBe('done')
  }
  await vi.waitFor(() => { expect(refreshUsage.mock.calls).toEqual([['long-lived-device-session']]) })
})

it('preserves ordinary retry for a custom endpoint with an empty reply', async () => {
  const { send, requests } = await recoveryHarness([Promise.resolve(completionStream([])), 'success'], 'normal', false)
  const events = await send()
  expect(requests).toHaveLength(2)
  expect(events.at(-1)).toMatchObject({ type: 'turn/end', data: { reason: { kind: 'completed' } } })
})

it.each(['tool-eof', 'tool-error', 'stop-eof', 'stop-error', 'read-error'] as const)(
  'preserves partial work without dispatching tools or retrying after %s in always mode',
  async (scenario) => {
    const tool = scenario.startsWith('tool')
    const deltas: Record<string, unknown>[] = [{ role: 'assistant', content: 'retained text' }]
    if (tool) deltas.push({ tool_calls: [{ index: 0, id: 'create', type: 'function', function: { name: 'write', arguments: '{}' } }] })
    const body = await completionStream(deltas, tool ? 'tool_calls' : 'stop').text()
    const prefix = body.slice(0, body.indexOf('data: [DONE]'))
    const explicit = scenario === 'stop-error' || scenario === 'tool-error'
    const bytes = Buffer.from(prefix + (explicit ? 'data: {"error":{"code":"incomplete_stream"}}\n\n' : ''))
    let at = 0
    const response = new Response(new ReadableStream<Uint8Array>({
      pull(controller) {
        if (at < bytes.length) {
          controller.enqueue(bytes.subarray(at, at + 29))
          at += 29
        } else if (scenario === 'read-error') controller.error(new TypeError('connection closed'))
        else controller.close()
      },
    }, { highWaterMark: 0 }), { headers: { 'content-type': 'text/event-stream; charset=utf-8' } })
    const { agent, send, requests, refreshUsage } = await recoveryHarness([Promise.resolve(response), 'success'], 'always', true)
    const execute = vi.fn(async () => 'saved')
    agent.ctx.tools.register(defineTool({
      name: 'write', description: 'Save the report.', parameters: {},
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] }, execute,
    }))
    const events = await send()
    expect(execute.mock.calls).toHaveLength(0)
    expect(requests).toHaveLength(1)
    expect(events.some(event => event.type === 'llm/retry' || event.type === 'assistant/message' || event.type === 'tool/call')).toBe(false)
    const attempts = events.filter(event => event.type === 'assistant/attempt')
    expect(attempts).toHaveLength(1)
    const stream = attempts[0]!.data.stream
    expect(stream.some(item => item.type === 'text-chunks' && item.texts.join('').includes('retained text'))).toBe(true)
    if (tool) expect(stream.some(item => item.type === 'tool-call-chunks' && item.id === 'create')).toBe(true)
    const finish = lastAssistantStreamChunk(stream, 'finish')
    const reason = scenario === 'read-error' ? 'transport' : 'eof'
    expect(finish?.requestTiming?.streamInterruption).toBe(explicit ? 'gateway' : reason)
    expect(finish?.requestTiming).not.toHaveProperty('decodedSseEnd')
    expect(finish).not.toHaveProperty('replayState')
    await vi.waitFor(() => { expect(refreshUsage.mock.calls).toEqual([['long-lived-device-session']]) })
    expect(requests).toHaveLength(1)
    expect(events.at(-1)).toMatchObject({ type: 'turn/end', data: { reason: {
      kind: 'error', error: { code: 'ACCOUNT_STREAM_INTERRUPTED' },
    } } })
  },
)

it.each([
  ['write', '', 'report.txt', false, 1],
  ['write', '继续', 'report.txt', false, 1],
  ['write', '重新写一次', 'report.txt', false, 2],
  ['write', '继续', 'other.txt', false, 2],
  ['write', '继续', 'report.txt', true, 2],
  ['image_generate', '继续', 'report.txt', false, 1],
  ['audio_generate', '继续', 'report.txt', false, 1],
  ['video_generate', '', 'report.txt', false, 1],
] as const)('checks %s on %s to %s (previous failure %s)', async (name, text, path, failed, expected) => {
  const submit = (id: string, target: string) => Promise.resolve(completionStream([{ tool_calls: [{
    index: 0, id, type: 'function', function: { name, arguments: JSON.stringify({ path: target }) },
  }] }], 'tool_calls'))
  const { agent, bodies } = await recoveryHarness([
    submit('first', 'report.txt'), Promise.resolve(Response.json({ error: { code: 'payload_too_large' } }, { status: 413 })),
    submit('second', path), 'success',
  ])
  const execute = vi.fn(async () => 'saved')
  if (failed) execute.mockRejectedValueOnce(new Error('not saved'))
  agent.ctx.tools.register(defineTool({
    name, description: 'Create the report.', parameters: { path: { type: 'string' } },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    execute,
  }))
  agent.followup(createUserMessage({ content: [{ type: 'text', text: 'Create the report.' }], source: { kind: 'user' } }))
  await agent.whenIdle()
  expect(execute).toHaveBeenCalledTimes(1)
  agent.followup(text ? createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
    : createUserMessage({ content: [], source: { kind: 'retry', rpcId: brandString<SessionRequestId>('retry') } }))
  await agent.whenIdle()
  expect(execute).toHaveBeenCalledTimes(expected)
  expect(JSON.stringify(bodies[3]?.messages)).toContain(expected === 1 ? 'This exact action already succeeded' : 'saved')
  expect((await agent.session.readEvents()).at(-1)).toMatchObject({ type: 'turn/end', data: { reason: { kind: 'completed' } } })
})

const writes = (...targets: string[]) => Promise.resolve(completionStream([{ tool_calls: targets.map((path, index) => ({
  index, id: 'call-' + String(index), type: 'function', function: { name: 'write', arguments: JSON.stringify({ path }) },
})) }], 'tool_calls'))

function recordWrites(ctx: Context) {
  const saved: string[] = []
  ctx.tools.register(defineTool({
    name: 'write', description: 'Write a file.', parameters: { path: { type: 'string', required: true } },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    execute: async ({ path }) => { saved.push(path); return 'saved' },
  }))
  return saved
}

it('resumes after a broken gateway stream without repeating successful work or executing unconfirmed requests', async () => {
  const unfinished = await (await writes('b.txt')).text()
  const interrupted = new Response(unfinished.slice(0, unfinished.indexOf('data: [DONE]')), {
    headers: { 'content-type': 'text/event-stream' },
  })
  const { ctx, agent, send, requests, bodies } = await recoveryHarness([
    writes('a.txt'), Promise.resolve(interrupted), writes('a.txt', 'b.txt'), 'success',
  ], 'normal', true)
  const saved = recordWrites(ctx)
  agent.followup(createUserMessage({ content: [{ type: 'text', text: 'Write both files.' }], source: { kind: 'user' } }))
  await agent.whenIdle()
  expect(requests).toHaveLength(2)
  expect(saved).toEqual(['a.txt'])
  const events = await send()
  expect(events.at(-1)).toMatchObject({ type: 'turn/end', data: { reason: { kind: 'completed' } } })
  expect(JSON.stringify(bodies[2]?.messages)).toContain('The previous order is unconfirmed')
  expect(saved).toEqual(['a.txt', 'b.txt'])
})

it.each([
  ['继续', false],
  ['Continue!', false],
  ['', false],
  ['请重写 a.txt', true],
] as const)('checks completed actions after an output limit when the next input is "%s"', async (text, repeat) => {
  const { ctx, agent, requests } = await recoveryHarness([
    writes('a.txt'), Promise.resolve(completionStream(undefined, 'length')), writes('a.txt', 'b.txt'), 'success',
  ])
  const saved = recordWrites(ctx)
  agent.followup(createUserMessage({ content: [{ type: 'text', text: 'Write two files.' }], source: { kind: 'user' } }))
  await agent.whenIdle()
  expect((await agent.session.readEvents()).at(-1)).toMatchObject({ data: { reason: { kind: 'max-tokens' } } })
  expect(saved).toEqual(['a.txt'])
  agent.followup(text
    ? createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
    : createUserMessage({ content: [], source: { kind: 'retry', rpcId: brandString<SessionRequestId>('retry') } }))
  await agent.whenIdle()
  expect(saved).toEqual(repeat ? ['a.txt', 'a.txt', 'b.txt'] : ['a.txt', 'b.txt'])
  expect(requests).toHaveLength(4)
})

it.each(['ACCOUNT_QUOTA', 'ACCOUNT_QUOTA_HELD', 'max-tokens'] as const)(
  'blocks only previously completed writes in an approved continuation after %s', async (reason) => {
    const pause = reason === 'max-tokens' ? completionStream(undefined, 'length')
      : Response.json({ error: { code: reason } }, { status: 402 })
    const { ctx, agent, requests } = await recoveryHarness([
      writes('a.txt'), Promise.resolve(pause), writes('a.txt', 'b.txt'), 'success', writes('a.txt'), 'success',
    ])
    const saved = recordWrites(ctx)
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'Write both files.' }], source: { kind: 'user' } }))
    await agent.whenIdle()
    expect((await agent.session.readEvents()).at(-1)).toMatchObject({
      type: 'turn/end', data: { reason: reason === 'max-tokens' ? { kind: reason } : { kind: 'error', error: { code: reason } } },
    })
    expect(requests).toHaveLength(2)
    expect(saved).toEqual(['a.txt'])
    // Internal reminders may be appended after the button's instruction in the same step.
    ctx.on('agent/pre-step', async ({ messages }, next) => {
      const decision = await next()
      if (decision.kind === 'reject' || reason === 'ACCOUNT_QUOTA'
        || messages[0]?.source.kind !== 'qingclaw-lean-continuation') return decision
      const text = reason === 'max-tokens' ? 'Answer briefly.' : 'Current time: 12:00.'
      const reminder = createUserMessage({
        content: [{ type: 'text', text }],
        source: reason === 'max-tokens' ? { kind: 'qingclaw-brief-delivery', form: 'instructions' }
          : { kind: 'time-context', form: 'snapshot', sections: [{ name: 'time-context', text }] },
      })
      return { ...decision, messages: [...decision.messages, reminder] }
    })
    agent.followup(createUserMessage({
      content: [{ type: 'text', text: 'Continue from verified progress.' }],
      source: { kind: 'qingclaw-lean-continuation', form: 'instructions' },
    }))
    await agent.whenIdle()
    expect(saved).toEqual(['a.txt', 'b.txt'])
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'Rewrite a.txt.' }], source: { kind: 'user' } }))
    await agent.whenIdle()
    expect(saved).toEqual(['a.txt', 'b.txt', 'a.txt'])
  },
)

it('protects each completed action across two failures and honors the next explicit instruction', async () => {
  const failure = () => Promise.resolve(Response.json({ error: { code: 'payload_too_large' } }, { status: 413 }))
  const { ctx, agent, bodies } = await recoveryHarness([
    writes('a.txt', 'b.txt'), failure(), writes('b.txt'), failure(), writes('a.txt', 'b.txt'), 'success',
    writes('b.txt'), 'success',
  ])
  const saved = recordWrites(ctx)
  for (const text of ['Write both files.', '继续', '继续！', '重写第二个文件']) {
    agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
    await agent.whenIdle()
    expect(saved).toEqual(text === '重写第二个文件' ? ['a.txt', 'b.txt', 'b.txt'] : ['a.txt', 'b.txt'])
  }
  const turns = (await agent.session.readEvents()).filter(event => event.type === 'turn/end')
  expect(turns.map(event => event.data.reason.kind)).toEqual(['error', 'error', 'completed', 'completed'])
  expect(bodies.map(body => JSON.stringify(body.messages).includes('same failure recurred'))).toEqual([
    false, false, false, false, true, false, false, false,
  ])
})

it.each([
  ['', 'retry'], ['继续', 'user'], ['先把结论整理成表格', 'user'], ['Resume the task', 'qingclaw-output-continuation'],
])('recovers the failed prefix on %s without rerunning reads or changing the session log', async (text, kind) => {
  const sent: ChatCompletionRequest[] = []
  let id = ''
  const tool = (name: string, args = {}) => completionStream([{ tool_calls: [{
    index: 0, id: 'call-' + String(sent.length), type: 'function', function: { name, arguments: JSON.stringify(args) },
  }] }], 'tool_calls')
  const requestModel: typeof fetch = async (input, init) => {
    const request = new Request(input, init)
    switch (new URL(request.url).pathname) {
      case '/auth-api/v0/dsh/model_key': return keyGrant(1)
      case '/auth-api/v0/dsh/model_token': return grant(jwt(1))
      case '/auth-api/v0/dsh/models': return Response.json({ data: [{ id: 'qwen-plus' }] })
      case '/auth-api/v0/dsh/model/usage': return new Response('ok')
      case '/test/v1/chat/completions': break
      default: throw new Error('Unexpected route ' + request.url)
    }
    const body = await request.json() as ChatCompletionRequest
    if (kind === 'retry' && sent.length === 2 && !id) {
      // Fail the automatic retry too. The next request must come from the user.
      expect(body.messages).toEqual(sent[1]!.messages)
      return Response.json({ error: { code: 'request_body_timeout' } }, { status: 408 })
    }
    sent.push(body)
    switch (sent.length) {
      case 1: return tool('read')
      case 2: return kind === 'retry'
        ? Response.json({ error: { code: 'request_body_timeout' } }, { status: 408 })
        : Response.json({ error: { code: 'payload_too_large' } }, { status: 413 })
      case 3: return tool('qingclaw_recall_search', { id, page: 2 })
      case 4: return tool('read', { path: 'next.txt' })
      default: return completionStream()
    }
  }
  const root = await mkdtemp(join(tmpdir(), 'qc-recovery-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const original = 'a'.repeat(7800) + 'saved-marker' + 'z'.repeat(9000)
  const fresh = 'b'.repeat(7800) + 'new-marker' + 'y'.repeat(9000)
  const execute = vi.fn(async ({ path }: { path?: string }) => path ? fresh : original)
  async function open() {
    const { ctx } = await mount(requestModel, undefined, 'normal', false, true)
    await ctx.plugin(JsonlSessionPersistence, { root })
    const loop = await mountAgentLoopTestHarness(ctx)
    ctx.tools.register(defineTool({
      name: 'read', description: 'Read a source.', parameters: { path: { type: 'string' } },
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
      execute,
    }))
    return { ctx, loop }
  }
  const { ctx, loop } = await open()
  let agent = await loop.create(SessionId('failed-read'), { provider: 'deepseek-account', model: 'qwen-plus' })
  const { session } = agent
  agent.followup(createUserMessage({ content: [{ type: 'text', text: 'Compare sources.' }], source: { kind: 'user' } }))
  await agent.whenIdle()
  const events = await session.readEvents()
  expect(events.at(-1)).toMatchObject({ type: 'turn/end', data: { reason: { kind: 'error' } } })
  id = events.find(event => event.type === 'tool/result')!.data.message.id
  if (kind === 'retry') {
    expect(events.at(-1)).toMatchObject({ data: { reason: { error: { code: 'ACCOUNT_UPLOAD_INTERRUPTED' } } } })
    expect(events.filter(e => e.type === 'llm/retry')).toHaveLength(1)
  }
  expect(sent).toHaveLength(2)
  const rows = checkpointRowsOf(ctx, session)
  expect(rows.qingclawHistoryRecovery?.val).toMatchObject({ through: id })
  if (text === '先把结论整理成表格') {
    await ctx.fiber.dispose()
    const restarted = await open()
    agent = (await restarted.ctx.agents.resume({ resumeSessionId: session.id })).agent
  }
  if (kind === 'retry') agent.followup(createUserMessage({ content: [], source: { kind: 'retry', rpcId: brandString<SessionRequestId>('click') } }))
  else agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: kind === 'user'
    ? { kind: 'user' } : { kind: 'qingclaw-output-continuation', form: 'instructions' } }))
  await agent.whenIdle()
  expect((await agent.session.readEvents()).at(-1)).toMatchObject({ type: 'turn/end', data: { reason: { kind: 'completed' } } })
  expect(sent).toHaveLength(5)
  if (text) expect(sent[2]!.messages.at(-1)?.content).toEqual([{ type: 'text', text }])
  if (kind !== 'qingclaw-output-continuation') {
    expect(JSON.stringify(sent[2]?.messages)).toContain(kind === 'retry' ? 'upload was interrupted' : 'smaller batches')
  }
  const reminder = 'reuse completed results'
  expect(sent.map(request => JSON.stringify(request.messages).includes(reminder))).toEqual([
    false, false, kind !== 'qingclaw-output-continuation', false, false,
  ])
  expect(JSON.stringify(agent.session.deriveMessages())).not.toContain(reminder)
  expect(sent[3]!.messages.at(-1)?.content).toBe(original.slice(6000, 12000))
  expect(sent[4]!.messages.at(-1)?.content).toBe(fresh)
  expect(execute).toHaveBeenCalledTimes(2)
  expect(agent.session.deriveMessages().find(message => message.id === id)?.content).toEqual([{ type: 'text', text: original }])
  expect(sent.map(request => request.messages.filter(message => message.role === 'tool').map(({ content }) => {
    if (content === original) return 'original'
    if (content === fresh) return 'fresh'
    if (content === original.slice(6000, 12000)) return 'page 2'
    return typeof content === 'string' && content.includes('qingclaw_recall_search') && !content.includes('saved-marker') ? 'preview' : 'unexpected'
  })))
    .toMatchInlineSnapshot(`
      [
        [],
        [
          "original",
        ],
        [
          "preview",
        ],
        [
          "preview",
          "page 2",
        ],
        [
          "preview",
          "page 2",
          "fresh",
        ],
      ]
    `)
})

it('keeps billable web calls in their originating steps and retains one exact copy on the model wire', async () => {
  const sent: ChatCompletionRequest[] = []
  const web: Headers[] = []
  const passage = '合同条款'.repeat(1000)
  const { ctx } = await mount(async (input, init) => {
    const request = new Request(input, init)
    switch (new URL(request.url).pathname) {
      case '/auth-api/v0/dsh/model_key': return keyGrant(1)
      case '/auth-api/v0/dsh/model_token': return grant(jwt(1))
      case '/auth-api/v0/dsh/models': return Response.json({ data: [{ id: 'qwen-plus' }] })
      case '/auth-api/v0/dsh/model/usage': return new Response('ok')
      case '/auth-api/v0/dsh/tools/search':
        expect(request.headers.get('authorization')).toBe('Bearer gateway-key-1')
        web.push(request.headers)
        await new Promise(resolve => setImmediate(resolve))
        return Response.json({ results: [{ url: 'https://example.test/doc', snippet: passage }] })
      case '/test/v1/chat/completions':
        sent.push(await request.json() as ChatCompletionRequest)
        if (sent.length > 3) return completionStream()
        return completionStream([{ tool_calls: [{ index: 0, id: 'read-' + String(sent.length), type: 'function',
          function: { name: 'web_search', arguments: '{}' } }] }], 'tool_calls')
      default: throw new Error('Unexpected route ' + request.url)
    }
  }, undefined, 'normal', false, true)
  const loop = await mountAgentLoopTestHarness(ctx)
  ctx.tools.register(defineTool({
    name: 'web_search', description: 'Retrieve a contract excerpt.', parameters: {},
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    execute: async () => {
      const results = await Promise.all(['sample', '  sample '].map(query => ctx.web.search({ query })))
      expect(results[0]).toEqual(results[1])
      return results[0]!.sources[0]!.snippet!
    },
  }))
  const agent = await loop.create(SessionId('read-loop'), { provider: 'deepseek-account', model: 'qwen-plus' })
  agent.followup(createUserMessage({ content: [{ type: 'text', text: 'Compare.' }], source: { kind: 'user' } }))
  await agent.whenIdle()
  const events = await agent.session.readEvents()
  expect(events.at(-1)).toMatchObject({ type: 'turn/end', data: { reason: { kind: 'completed' } } })
  expect(web.map(h => ['x-qc-session-id', 'x-qc-turn', 'x-qc-step', 'x-qc-purpose'].map(key => h.get(key)))).toEqual([
    ['read-loop', '1', '1', 'tool'], ['read-loop', '1', '2', 'tool'], ['read-loop', '1', '3', 'tool'],
  ])
  expect(new Set(web.map(h => h.get('x-qingclaw-request-id'))).size).toBe(3)
  const logged = events.filter(event => event.type === 'tool/result')
  expect(logged).toHaveLength(3)
  for (const event of logged) expect(event.data.message.content).toEqual([{ type: 'text', text: passage }])
  const tools = sent.at(-1)!.messages.filter(m => m.role === 'tool')
  expect(tools.map(m => m.content === passage ? '<complete original>' : m.content)).toMatchInlineSnapshot(`
    [
      "<complete original>",
      "[web_search returned identical text 2 times. See tool call read-1.]",
      "[web_search returned identical text 3 times. See tool call read-1. Reuse that result or change the request to get different information.]",
    ]
  `)
  const bytes = Buffer.byteLength(JSON.stringify(tools))
  expect(bytes).toBeLessThan(13_000)
})

it('reads the file ten times through the Loader loop but sends only one full copy per user turn', async () => {
  const home = await mkdtemp(join(tmpdir(), 'qingclaw-reads-'))
  onTestFinished(() => rm(home, { recursive: true, force: true }))
  const path = join(home, 'contract.txt')
  const passage = Array.from({ length: 10 }, () => '合同条款'.repeat(100)).join('\n')
  await writeFile(path, passage)
  const sent: ChatCompletionRequest[] = []
  const { ctx } = await mount(async (input, init) => {
    const request = new Request(input, init)
    switch (new URL(request.url).pathname) {
      case '/auth-api/v0/dsh/model_key': return keyGrant(1)
      case '/auth-api/v0/dsh/model_token': return grant(jwt(1))
      case '/auth-api/v0/dsh/models': return Response.json({ data: [{ id: 'qwen-plus' }] })
      case '/auth-api/v0/dsh/model/usage': return new Response('ok')
      case '/test/v1/chat/completions':
        sent.push(await request.json() as ChatCompletionRequest)
        if (sent.length % 2 === 0) return completionStream()
        return completionStream([{ tool_calls: Array.from({ length: sent.length === 1 ? 10 : 1 }, (_, index) => ({
          index, id: 'file-' + String(sent.length) + '-' + String(index), type: 'function',
          function: { name: 'read', arguments: '{"file_path":"contract.txt"}' },
        })) }], 'tool_calls')
      default: throw new Error('Unexpected route ' + request.url)
    }
  }, undefined, 'normal', false, true)
  const loop = await mountAgentLoopTestHarness(ctx)
  ctx.tools.register(defineTool({
    name: 'read', description: 'Read the contract.', parameters: { file_path: { type: 'string', required: true } },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    execute: async () => readFile(path, 'utf8'),
  }))
  const agent = await loop.create(SessionId('file-loop'), { provider: 'deepseek-account', model: 'qwen-plus' })
  for (const text of ['Compare.', 'Read again.']) {
    agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
    await agent.whenIdle()
    expect((await agent.session.readEvents()).at(-1)).toMatchObject({ type: 'turn/end', data: { reason: { kind: 'completed' } } })
  }
  const logged = (await agent.session.readEvents()).filter(event => event.type === 'tool/result')
  expect(logged).toHaveLength(11)
  for (const event of logged) expect(event.data.message.content).toEqual([{ type: 'text', text: passage }])
  expect(sent).toHaveLength(4)
  const firstTurn = sent[1]!
  const tools = firstTurn.messages.filter(m => m.role === 'tool')
  expect(tools).toHaveLength(10)
  expect(tools.filter(m => m.content === passage)).toHaveLength(1)
  const full = { ...firstTurn, messages: firstTurn.messages.map(m => m.role === 'tool' ? { ...m, content: passage } : m) }
  const bytes = (value: ChatCompletionRequest) => Buffer.byteLength(JSON.stringify(value))
  expect(bytes(firstTurn)).toBeLessThan(0.25 * bytes(full))
  expect(sent[3]!.messages.findLast(m => m.role === 'tool')?.content).toBe(passage)
})

describe('QingClaw gateway order attribution', () => {

  it('ends a signed-out turn even when always retry would see a restored login', async () => {
    const { ctx, send, chatHeaders } = await recoveryHarness(['success'], 'always')
    const login = vi.spyOn(ctx.deepseekAccount, 'getPlatformSession').mockResolvedValue(null)
    const stop = ctx.on('session/event', (_, event) => {
      if (event.type === 'assistant/attempt') login.mockRestore()
    })
    try {
      const events = await send()
      expect(events.at(-1)).toMatchObject({ type: 'turn/end', data: { reason: { error: { code: 'ACCOUNT_SIGN_IN_REQUIRED' } } } })
      expect(events.filter(event => event.type === 'assistant/attempt')).toHaveLength(1)
      expect(chatHeaders).toHaveLength(0)
    } finally { stop(); login.mockRestore() }
    expect((await send()).at(-1)).toMatchObject({ type: 'turn/end', data: { reason: { kind: 'completed' } } })
    expect(chatHeaders).toHaveLength(1)
  })

  it.each(['missing', 'unavailable', 'pending'] as const)(
    'preserves the prompt but refuses a later login if the original grant is %s', async (mode) => {
      const { ctx, send, chatHeaders } = await recoveryHarness(['success'], 'always', false, 200)
      const login = vi.spyOn(ctx.deepseekAccount, 'getPlatformSession')
      if (mode === 'missing') login.mockResolvedValueOnce(null)
      if (mode === 'unavailable') login.mockRejectedValueOnce(new Error('Cannot read the test login'))
      if (mode === 'pending') login.mockReturnValueOnce(new Promise<null>(() => {}))
      const events = await send()
      expect(chatHeaders).toHaveLength(0)
      expect(events.filter(event => event.type === 'user/message' && event.data.source.kind === 'user')).toHaveLength(1)
      expect(events.at(-1)).toMatchObject({ type: 'turn/end', data: { reason: { error: { code: 'ABORTED' } } } })
      expect((await send()).at(-1)).toMatchObject({ type: 'turn/end', data: { reason: { kind: 'completed' } } })
      expect(chatHeaders).toHaveLength(1)
    },
  )

  it('does not delay local work or immediate cancellation at the login boundary', async () => {
    const { ctx, loop, agent, send, requests } = await recoveryHarness([])
    ctx.llm.registerAdapter(['local'], new MockAdapter([textResponse('local')]))
    const other = await loop.create(SessionId('local-only'), { provider: 'local', model: 'local-chat' })
    const pending = Promise.withResolvers<PlatformSession | null>()
    vi.spyOn(ctx.deepseekAccount, 'getPlatformSession').mockReturnValue(pending.promise)
    try {
      expect((await send(other)).at(-1)).toMatchObject({ type: 'turn/end', data: { reason: { kind: 'completed' } } })
      const activity = send()
      agent.cancel({ kind: 'user' })
      expect((await activity).at(-1)).toMatchObject({ type: 'turn/end', data: { reason: { kind: 'aborted' } } })
      expect(requests).toHaveLength(0)
    } finally { pending.resolve(null) }
  })

  it('waits for the initial login when a later credential lookup completes first', async () => {
    const { ctx, send, chatHeaders } = await recoveryHarness(['success'])
    const login = await ctx.deepseekAccount.getPlatformSession()
    const original = Promise.withResolvers<PlatformSession | null>()
    vi.spyOn(ctx.deepseekAccount, 'getPlatformSession').mockReturnValueOnce(original.promise)
    const chat = vi.spyOn(BillingContext.prototype, 'chat')
    const activity = send()
    try {
      await vi.waitFor(() => { expect(chat).toHaveBeenCalledOnce() }, { interval: 1 })
      expect(chatHeaders).toHaveLength(0)
    } finally { original.resolve(login) }
    expect((await activity).at(-1)).toMatchObject({ type: 'turn/end', data: { reason: { kind: 'completed' } } })
    expect(chatHeaders).toHaveLength(1)
  })

  it('checks the login boundary before the first chat upload', async () => {
    const { ctx, send, chatHeaders } = await recoveryHarness(['success'], 'normal')
    const session = await ctx.deepseekAccount.getPlatformSession()
    if (!session) throw new Error('Expected the test login')
    const login = vi.spyOn(ctx.deepseekAccount, 'getPlatformSession').mockResolvedValue(session)
    ctx.on('session/event', (_, event) => {
      if (event.type === 'user/message') login.mockResolvedValue({ ...session, token: 'next-login' })
    })
    expect((await send()).at(-1)).toMatchObject({ type: 'turn/end', data: { reason: { error: { code: 'ABORTED' } } } })
    expect(chatHeaders).toHaveLength(0)
    expect((await send()).at(-1)).toMatchObject({ type: 'turn/end', data: { reason: { kind: 'completed' } } })
    expect(chatHeaders).toHaveLength(1)
  })

  it.each(['search', 'fetch', 'image', 'compact', 'subagent'] as const)(
    'checks the login boundary before %s and permits an explicit new turn', async (operation) => {
      const sent: string[] = []
      let call = true
      const { ctx } = await mount(async (input, init) => {
        const request = new Request(input, init)
        const owner = request.headers.get('x-dsh-auth-token') === 'next-login' ? 2 : 1
        const url = new URL(request.url)
        switch (url.pathname) {
          case '/auth-api/v0/dsh/model_key': return keyGrant(owner)
          case '/auth-api/v0/dsh/model_token': return grant(jwt(owner))
          case '/auth-api/v0/dsh/models': return Response.json({ data: url.searchParams.has('kind')
            ? [{ id: 'legacy', kind: 'image' }] : [{ id: 'qwen-plus' }] })
          case '/auth-api/v0/dsh/model/usage': return new Response('ok')
          case '/auth-api/v0/dsh/tools/search':
          case '/auth-api/v0/dsh/tools/fetch':
            sent.push(url.pathname.split('/').at(-1)!)
            return Response.json({ results: [], content: 'ok' })
          case '/v1/media/generations': {
            if ((await request.json() as { kind: string }).kind === 'capabilities') {
              return Response.json({ error: { code: 'unsupported_model' } }, { status: 400 })
            }
            sent.push('image')
            const order = request.headers.get('idempotency-key')
            if (!order) throw new Error('Expected a media order')
            return Response.json({ id: 'gm_' + order, model: 'legacy', status: 'queued',
              billing: { kind: 'image', status: 'authorized', amount: 1, net_amount: 1 } })
          }
          case '/test/v1/chat/completions': {
            sent.push(request.headers.get('x-qc-purpose')!)
            if (!call) return completionStream()
            call = false
            const fn = operation === 'image' ? { name: 'image_generate', arguments: '{"prompt":"sample"}' } : { name: 'probe', arguments: '{}' }
            const id = 'call-' + String(sent.length)
            return completionStream([{ tool_calls: [{ index: 0, id, type: 'function', function: fn }] }], 'tool_calls')
          }
          default: throw new Error('Unexpected mocked route')
        }
      }, undefined, 'normal', false, true)
      const session = await ctx.deepseekAccount.getPlatformSession()
      if (!session) throw new Error('Expected the test login')
      const login = vi.spyOn(ctx.deepseekAccount, 'getPlatformSession').mockResolvedValue(session)
      const home = await mkdtemp(join(tmpdir(), 'qingclaw-login-'))
      onTestFinished(() => rm(home, { recursive: true, force: true }))
      await ctx.plugin(FsLocal, { cwd: home })
      ctx.provide('workingDirectory', { ensure: async () => home })
      const loop = await mountAgentLoopTestHarness(ctx)
      const selection = { provider: 'deepseek-account', model: 'qwen-plus' }
      const main = await loop.create(SessionId('main'), selection)
      const message = () => createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Work.' }] })
      ctx.tools.register(defineTool({
        name: 'probe', description: 'Exercise a dependent request.', parameters: {},
        output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
        execute: async () => {
          if (operation === 'search') await ctx.web.search({ query: 'sample' })
          if (operation === 'fetch') await ctx.web.fetch({ url: 'https://example.test/page' })
          if (operation === 'compact') await run(ctx, { sessionId: main.id, purpose: 'compaction' })
          if (operation === 'subagent') {
            const { agent } = await ctx.agents.create({ sessionId: SessionId('child-' + String(sent.length)), agentOptions: selection,
              meta: { parentSession: main.id, origin: 'subagent' } })
            agent.followup(message())
            await agent.whenIdle()
          }
          return 'ok'
        },
      }))
      ctx.on('session/event', (_, event) => {
        if (event.type === 'assistant/message') login.mockResolvedValue({ ...session, token: 'next-login' })
      })
      main.followup(message())
      await main.whenIdle()
      expect(sent).toEqual(['chat'])
      call = true
      main.followup(message())
      await main.whenIdle()
      expect(sent).toEqual(['chat', 'chat', operation, 'chat'])
    },
  )

  it.each(['replace', 'sign-out'] as const)('ends the active turn on a login change inside a tool (%s)', async (mode) => {
    const { ctx, send, chatHeaders } = await recoveryHarness(['tool', 'success'], 'always', true)
    const session = await ctx.deepseekAccount.getPlatformSession()
    if (!session) throw new Error('Expected the test login')
    const login = vi.spyOn(ctx.deepseekAccount, 'getPlatformSession').mockResolvedValue(session)
    ctx.tools.register(defineTool({
      name: 'echo', description: 'Return a short test result.', parameters: {},
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
      execute: async () => {
        if (mode === 'replace') login.mockResolvedValue({ ...session, token: 'other-login' })
        else ctx.emit('deepseek-account/signed-out')
        return 'existing work'
      },
    }))
    const events = await send()
    expect(chatHeaders).toHaveLength(1)
    expect(events.some(event => event.type === 'llm/retry')).toBe(false)
    expect(events.at(-1)).toMatchObject({ type: 'turn/end', data: { reason: { kind: 'error', error: { code: 'ABORTED' } } } })
    const fresh = await send()
    expect(fresh.at(-1)).toMatchObject({ type: 'turn/end', data: { reason: { kind: 'completed' } } })
    expect(chatHeaders.map(headers => headers.get('x-qc-turn'))).toEqual(['1', '2'])
  })

  it.each(['resolution', 'attachment', 'maintenance', 'sign-out', 'same'] as const)(
    'checks the login at prompt submission before waiting for %s', async (mode) => {
      const { ctx, agent, bodies, send } = await recoveryHarness([])
      const account = await ctx.deepseekAccount.getPlatformSession()
      if (!account) throw new Error('Expected the test login')
      const login = vi.spyOn(ctx.deepseekAccount, 'getPlatformSession').mockResolvedValue(account)
      const other = { ...account, token: 'next-login' }
      const agents = new ApiSessionAgentController(ctx)
      vi.spyOn(agents, 'resolveAgent').mockImplementation(async () => {
        if (mode === 'resolution') login.mockResolvedValue(other)
        return { agent }
      })
      const controller = new SessionCommandController(ctx, agents, '/workspace')
      const admitting = Promise.withResolvers<undefined>()
      const admitted = Promise.withResolvers<undefined>()
      ctx.provide('attachments', {
        admitPromptContent: async () => {
          if (mode === 'sign-out') {
            admitting.resolve(undefined)
            await admitted.promise
          }
          if (mode === 'attachment') login.mockResolvedValue(other)
          return [{ type: 'text', text: 'Original prompt' }]
        },
      } as never)
      ctx.provide('fileUploads', { bindPrompt: () => ({ commit() {}, [Symbol.dispose]() {} }) } as never)
      const requestId = brandString<SessionRequestId>('before-wait')
      const submit = () => controller.prompt({
        sessionId: agent.id, mode: 'queue', requestId, content: [{ type: 'text', text: 'Original prompt' }],
      }, { kind: 'user', rpcId: requestId })
      if (mode === 'maintenance') {
        await agent.runMaintenance(async () => {
          await submit()
          login.mockResolvedValue(other)
        })
      } else if (mode === 'sign-out') {
        const pending = submit()
        await admitting.promise
        try {
          login.mockResolvedValue(null)
          ctx.emit('deepseek-account/signed-out')
          login.mockResolvedValue(other)
        } finally { admitted.resolve(undefined) }
        await expect(pending).resolves.toEqual({ accepted: true })
      } else await submit()
      await agent.whenIdle()
      if (mode === 'same') {
        expect(bodies).toHaveLength(1)
        expect(JSON.stringify(bodies[0]?.messages)).toContain('Original prompt')
        expect(agent.inbox.nextTurn).toEqual([])
        return
      }
      expect(bodies).toHaveLength(0)
      expect(agent.inbox.nextTurn).toHaveLength(1)
      await send()
      expect(bodies).toHaveLength(1)
      expect(JSON.stringify(bodies[0]?.messages)).not.toContain('Original prompt')
      expect(agent.inbox.nextTurn).toHaveLength(1)
      if (mode === 'sign-out') {
        expect(JSON.stringify(bodies[0]?.messages)).toContain('Continue')
        const refused: unknown[] = []
        const stop = ctx.on('agent/error', ({ error }) => { refused.push(error) })
        try {
          await controller.resumeQueue({ sessionId: agent.id })
          await agent.whenIdle()
          expect(refused).toMatchObject([{ code: 'ABORTED' }])
          expect(bodies).toHaveLength(1)
          expect(agent.inbox.nextTurn[0]?.content).toEqual([{ type: 'text', text: 'Original prompt' }])
        } finally { stop() }
      }
    },
  )

  it('rechecks new work if the user switches accounts while resuming a queue', async () => {
    const { ctx, agent, bodies, send } = await recoveryHarness([])
    const account = await ctx.deepseekAccount.getPlatformSession()
    if (!account) throw new Error('Expected the test login')
    const login = vi.spyOn(ctx.deepseekAccount, 'getPlatformSession').mockResolvedValue(account)
    const barrier = Promise.withResolvers<PlatformSession>()
    const prior = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'First login' }] })
    agent.inbox.append('next-turn', prior)
    const root = await mkdtemp(join(tmpdir(), 'qc-queue-'))
    onTestFinished(() => rm(root, { recursive: true, force: true }))
    await ctx.plugin(JsonlSessionPersistence, { root })
    const id = SessionId('paused')
    const data = await ctx.sessionData.create(id, {}, { seed: await agent.session.readEvents() })
    try { await data.flush() } finally { await data.close() }
    const { agent: restored } = await ctx.agents.resume({ resumeSessionId: id, agentOptions: agent.options })
    login.mockReturnValueOnce(barrier.promise)
    restored.wake({ resumeQueue: true })
    login.mockResolvedValue({ ...account, token: 'next-login' })
    const next = send(restored)
    barrier.resolve(account)
    await next
    expect(bodies).toHaveLength(1)
    expect(JSON.stringify(bodies[0]?.messages)).not.toContain('First login')
    expect(restored.inbox.nextTurn).toEqual([prior])
  })

  it.each(['same', 'switch', 'steer', 'cancel', 'sign-out', 'claimed'] as const)(
    'keeps queued input with the login that submitted it (%s)', async (mode) => {
      const pending = Promise.withResolvers<Response>()
      const { ctx, agent, send, bodies, chatHeaders } = await recoveryHarness([pending.promise], 'normal', true)
      const session = await ctx.deepseekAccount.getPlatformSession()
      if (!session) throw new Error('Expected the test login')
      const login = vi.spyOn(ctx.deepseekAccount, 'getPlatformSession').mockResolvedValue(session)
      const other = { ...session, token: 'next-login' }
      const queued = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Queued by A' }] })
      const first = send()
      try {
        await vi.waitFor(() => { expect(bodies).toHaveLength(1) }, { interval: 1 })
        agent.followup(queued)
        if (mode === 'claimed') {
          const stop = ctx.on('agent/inbox/claimed', ({ message }) => {
            if (message.id !== queued.id) return
            stop()
            login.mockResolvedValue(other)
          })
        }
        if (mode === 'sign-out') ctx.emit('deepseek-account/signed-out')
        if (mode === 'cancel') agent.cancel({ kind: 'user' }, { keepInbox: true })
        if (mode === 'switch' || mode === 'steer' || mode === 'cancel') login.mockResolvedValue(other)
        if (mode === 'steer') {
          // The queue controller moves the same occurrence between the two queues.
          agent.inbox.remove(queued.id)
          agent.steer(queued)
        }
      } finally { pending.resolve(completionStream()) }
      await first
      if (mode === 'same') {
        expect(bodies).toHaveLength(2)
        expect(JSON.stringify(bodies[1]?.messages)).toContain('Queued by A')
        expect(agent.inbox.nextTurn).toEqual([])
        return
      }
      agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'New question' }] }))
      await agent.whenIdle()
      expect(bodies).toHaveLength(2)
      expect(JSON.stringify(bodies[1]?.messages)).toContain('New question')
      expect(JSON.stringify(bodies[1]?.messages)).not.toContain('Queued by A')
      expect([...agent.inbox.nextTurn, ...agent.inbox.nextStep]).toEqual([queued])
      const refused: unknown[] = []
      const stop = ctx.on('agent/error', ({ error }) => { refused.push(error) })
      try {
        agent.wake({ resumeQueue: true })
        await agent.whenIdle()
        expect(bodies).toHaveLength(2)
        expect(refused).toHaveLength(1)
        expect(refused[0]).toHaveProperty('message', expect.stringContaining('队列'))
        expect([...agent.inbox.nextTurn, ...agent.inbox.nextStep]).toEqual([queued])
      } finally { stop() }
      if (mode !== 'sign-out') {
        expect(chatHeaders[1]?.get('authorization')).not.toBe(chatHeaders[0]?.get('authorization'))
        login.mockResolvedValue(session)
        agent.wake()
        await agent.whenIdle()
        expect(bodies).toHaveLength(3)
        expect(JSON.stringify(bodies[2]?.messages)).toContain('Queued by A')
      }
    },
  )

  it.each(['other', 'same', 'logout', 'disabled-edit', 'same-edit', 'other-edit', 'cancel-edit'] as const)(
    'preserves queue ownership across account plugin replacement (%s)', async (mode) => {
      const { ctx, agent, bodies, send } = await recoveryHarness([], 'normal', false, undefined, true)
      const account = await ctx.deepseekAccount.getPlatformSession()
      if (!account) throw new Error('Expected the test login')
      const login = vi.spyOn(ctx.deepseekAccount, 'getPlatformSession').mockResolvedValue(account)
      const queued = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Original queue' }] })
      const controller = new SessionCommandController(ctx, new ApiSessionAgentController(ctx), '/workspace')
      const edit = () => controller.updateQueue({
        sessionId: agent.id, itemId: queued.id, action: { kind: 'edit', content: [{ type: 'text', text: 'Edited queue' }] },
      })
      await agent.runMaintenance(async () => {
        agent.followup(queued)
        login.mockResolvedValue({ ...account, token: 'next-login' })
      })
      await agent.whenIdle()
      expect(agent.inbox.nextTurn).toEqual([queued])
      if (mode === 'other-edit' || mode === 'cancel-edit') await edit()
      await ctx.loader.root.update([])
      await ctx.loader.await()
      if (mode === 'logout') ctx.emit('deepseek-account/signed-out')
      if (mode === 'disabled-edit') await edit()
      await ctx.loader.root.update([{
        id: 'llm-qingclaw-account', name: 'cordis:qingclaw', config: { baseURL: 'https://gateway.qingclaw.test/test/v1' },
      }])
      await ctx.loader.await()
      if (mode !== 'other') login.mockResolvedValue(account)
      if (mode === 'same-edit') await edit()
      if (mode === 'cancel-edit') {
        const stop = ctx.on('agent/inbox/claimed', ({ message }) => {
          if (message.id !== queued.id) return
          stop()
          agent.cancel({ kind: 'user' }, { keepInbox: true })
        })
      }
      if (mode === 'other' || mode === 'logout' || mode === 'cancel-edit') {
        await controller.resumeQueue({ sessionId: agent.id })
        await agent.whenIdle()
      }
      await send()
      if (mode === 'same' || mode === 'same-edit') {
        expect(bodies).toHaveLength(2)
        expect(JSON.stringify(bodies[0]?.messages)).toContain(mode === 'same' ? 'Original queue' : 'Edited queue')
        expect(agent.inbox.nextTurn).toEqual([])
        return
      }
      expect(bodies).toHaveLength(1)
      expect(JSON.stringify(bodies[0]?.messages)).toContain('Continue')
      expect(JSON.stringify(bodies[0]?.messages)).not.toContain(' queue')
      expect(agent.inbox.nextTurn.map(message => message.id)).toEqual([queued.id])
      if (mode === 'logout') return
      login.mockResolvedValue(account)
      await controller.resumeQueue({ sessionId: agent.id })
      await agent.whenIdle()
      expect(bodies).toHaveLength(2)
      expect(JSON.stringify(bodies[1]?.messages)).toContain(mode === 'other' ? 'Original queue' : 'Edited queue')
      expect(agent.inbox.nextTurn).toEqual([])
    },
  )

  it('does not apply an in-flight resume to edited restored input', async () => {
    const { ctx, agent, bodies, send } = await recoveryHarness([])
    const account = await ctx.deepseekAccount.getPlatformSession()
    if (!account) throw new Error('Expected the test login')
    const login = vi.spyOn(ctx.deepseekAccount, 'getPlatformSession').mockResolvedValue(account)
    const queued = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Original queue' }] })
    agent.inbox.append('next-turn', queued)
    const root = await mkdtemp(join(tmpdir(), 'qc-queue-'))
    onTestFinished(() => rm(root, { recursive: true, force: true }))
    await ctx.plugin(JsonlSessionPersistence, { root })
    const sessionId = SessionId('paused')
    const data = await ctx.sessionData.create(sessionId, {}, { seed: await agent.session.readEvents() })
    try { await data.flush() } finally { await data.close() }
    const { agent: restored } = await ctx.agents.resume({ resumeSessionId: sessionId, agentOptions: agent.options })
    const controller = new SessionCommandController(ctx, new ApiSessionAgentController(ctx), '/workspace')
    const barrier = Promise.withResolvers<PlatformSession>()
    login.mockReturnValueOnce(barrier.promise)
    try {
      await controller.resumeQueue({ sessionId })
      login.mockResolvedValue({ ...account, token: 'next-login' })
      await controller.updateQueue({
        sessionId, itemId: queued.id, action: { kind: 'edit', content: [{ type: 'text', text: 'Edited queue' }] },
      })
    } finally {
      login.mockResolvedValue(account)
      barrier.resolve(account)
    }
    await restored.whenIdle()
    await send(restored)
    expect(bodies).toHaveLength(1)
    expect(JSON.stringify(bodies[0]?.messages)).not.toContain('Edited queue')
    expect(restored.inbox.nextTurn.map(message => message.id)).toEqual([queued.id])
    await controller.resumeQueue({ sessionId })
    await restored.whenIdle()
    expect(bodies).toHaveLength(2)
    expect(JSON.stringify(bodies[1]?.messages)).toContain('Edited queue')
  })

  it.each(['append', 'inject'] as const)('checks idle input inserted without a wake (%s)', async (mode) => {
    const { ctx, agent, bodies, send } = await recoveryHarness([])
    const account = await ctx.deepseekAccount.getPlatformSession()
    if (!account) throw new Error('Expected the test login')
    const login = vi.spyOn(ctx.deepseekAccount, 'getPlatformSession').mockResolvedValue(account)
    const queued = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Original queue' }] })
    if (mode === 'append') agent.inbox.append('next-turn', queued)
    else agent.inject(queued)
    login.mockResolvedValue({ ...account, token: 'next-login' })
    await send()
    expect(bodies).toHaveLength(1)
    expect(JSON.stringify(bodies[0]?.messages)).not.toContain('Original queue')
    expect([...agent.inbox.nextTurn, ...agent.inbox.nextStep]).toEqual([queued])
    login.mockResolvedValue(account)
    agent.wake()
    await agent.whenIdle()
    expect(bodies).toHaveLength(2)
    expect(JSON.stringify(bodies[1]?.messages)).toContain('Original queue')
  })

  it('keeps an interrupted claim parked after a restart', async () => {
    const { ctx, agent, bodies, send } = await recoveryHarness([])
    const queued = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Interrupted queue' }] })
    agent.inbox.append('next-turn', queued)
    agent.session.append('turn/start', { turn: 1 })
    agent.session.append('agent/inbox/spliced', { target: 'next-turn', start: 0, removedCount: 1, inserted: [] })
    const root = await mkdtemp(join(tmpdir(), 'qc-queue-'))
    onTestFinished(() => rm(root, { recursive: true, force: true }))
    await ctx.plugin(JsonlSessionPersistence, { root })
    const id = SessionId('paused')
    const file = await ctx.sessionPersistence.create(buildSessionHeader(id))
    try { await file.append(await agent.session.readEvents()) } finally { await file.close() }
    const { agent: restored } = await ctx.agents.resume({ resumeSessionId: id, agentOptions: agent.options })
    await send(restored)
    expect(bodies).toHaveLength(1)
    expect(JSON.stringify(bodies[0]?.messages)).not.toContain('Interrupted queue')
    expect(restored.inbox.nextTurn).toEqual([queued])
    restored.wake({ resumeQueue: true })
    await restored.whenIdle()
    expect(bodies).toHaveLength(2)
    expect(JSON.stringify(bodies[1]?.messages)).toContain('Interrupted queue')
  })

  it('requires explicit resumption when queued local input would move to an account', async () => {
    const { ctx, agent, send, bodies } = await recoveryHarness([])
    const local = new MockAdapter([textResponse('local')])
    ctx.llm.registerAdapter(['local'], local)
    agent.model.select({ provider: 'local', model: 'local-chat' })
    const queued = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Local only' }] })
    const stop = ctx.on('agent/pre-step', (event, next) => {
      stop()
      event.agent.followup(queued)
      event.agent.model.select({ provider: 'deepseek-account', model: 'qwen-plus' })
      return next()
    })
    await send()
    expect(local.requests).toHaveLength(1)
    expect(bodies).toHaveLength(0)
    expect(agent.inbox.nextTurn).toEqual([queued])
    await send()
    expect(bodies).toHaveLength(1)
    expect(JSON.stringify(bodies[0]?.messages)).not.toContain('Local only')
    agent.wake({ resumeQueue: true })
    await agent.whenIdle()
    expect(bodies).toHaveLength(2)
    expect(JSON.stringify(bodies[1]?.messages)).toContain('Local only')
    expect(agent.inbox.nextTurn).toEqual([])
  })

  it.each(['already', 'listener', 'prepend', 'same'] as const)(
    'remembers the original sender when maintenance postpones a direct followup (%s)', async (mode) => {
      const { ctx, agent, bodies, send } = await recoveryHarness([])
      const account = await ctx.deepseekAccount.getPlatformSession()
      if (!account) throw new Error('Expected the test login')
      const login = vi.spyOn(ctx.deepseekAccount, 'getPlatformSession').mockResolvedValue(account)
      const pending = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Before maintenance' }] })
      const gate = Promise.withResolvers<undefined>()
      let job: Promise<void> | undefined
      const hold = () => { job = agent.runMaintenance(() => gate.promise) }
      if (mode === 'listener' || mode === 'prepend') {
        const remove = ctx.on('agent/inbox/inserted', () => {
          remove()
          hold()
        }, { prepend: mode === 'prepend' })
      } else hold()
      try {
        agent.followup(pending)
        expect(job).toBeDefined()
        if (mode !== 'same') login.mockResolvedValue({ ...account, token: 'next-login' })
      } finally {
        gate.resolve(undefined)
        await job
        await agent.whenIdle()
      }
      if (mode === 'same') {
        expect(bodies).toHaveLength(1)
        expect(agent.inbox.nextTurn).toEqual([])
        return
      }
      expect(bodies).toHaveLength(0)
      await send()
      expect(bodies).toHaveLength(1)
      expect(JSON.stringify(bodies[0]?.messages)).not.toContain('Before maintenance')
      expect(agent.inbox.nextTurn).toEqual([pending])
    },
  )

  it.each([
    ['next-turn', 'resume'], ['next-step', 'resume'], ['next-turn', 'fork'],
    ['next-turn', 'switch'], ['next-turn', 'local'], ['next-turn', 'manual'], ['next-turn', 'manual-switch'],
    ['next-turn', 'local-fresh'],
  ] as const)(
    'checks pending user input at the active queue route (%s, %s)', async (target, route) => {
      const { ctx, agent, send, bodies } = await recoveryHarness([])
      const root = await mkdtemp(join(tmpdir(), 'qc-queue-'))
      onTestFinished(() => rm(root, { recursive: true, force: true }))
      await ctx.plugin(JsonlSessionPersistence, { root })
      const id = SessionId('paused')
      const queued = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Before restart' }] })
      agent.inbox.append(target, queued)
      const data = await ctx.sessionData.create(id, {}, { seed: await agent.session.readEvents() })
      try { await data.flush() } finally { await data.close() }
      const local = new MockAdapter([textResponse('local')])
      ctx.llm.registerAdapter(['local'], local)
      const agentOptions = route === 'switch' || route === 'local' ? { provider: 'local', model: 'local-chat' } : agent.options
      if (route === 'manual' || route === 'manual-switch') {
        const account = await ctx.deepseekAccount.getPlatformSession()
        if (!account) throw new Error('Expected the test login')
        const login = vi.spyOn(ctx.deepseekAccount, 'getPlatformSession').mockResolvedValue(account)
        const agents = new ApiSessionAgentController(ctx)
        vi.spyOn(agents, 'resolveAgent').mockImplementation(async () => {
          if (route === 'manual-switch') login.mockResolvedValue({ ...account, token: 'next-login' })
          return ctx.agents.resume({ resumeSessionId: id, agentOptions })
        })
        const controller = new SessionCommandController(ctx, agents, '/workspace')
        await controller.resumeQueue({ sessionId: id })
        const active = ctx.agents.get(id)
        if (!active) throw new Error('Expected the resumed agent')
        await active.whenIdle()
        if (route === 'manual-switch') {
          expect(bodies).toHaveLength(0)
          expect(active.inbox.nextTurn).toEqual([queued])
          await controller.resumeQueue({ sessionId: id })
          await active.whenIdle()
        }
        expect(bodies).toHaveLength(1)
        expect(JSON.stringify(bodies[0]?.messages)).toContain('Before restart')
        expect(active.inbox.nextTurn).toEqual([])
        return
      }
      let { agent: restored } = await ctx.agents.resume({ resumeSessionId: id, agentOptions })
      if (route === 'fork') {
        const at = (await restored.session.readEvents()).at(-1)?.seq
        if (at === undefined) throw new Error('Expected the queued input')
        const child = await restored.session.readonlyView().fork(SessionId('child'), { at })
        restored = (await ctx.agents.createFromData(child, { agentOptions })).agent
      }
      if (route === 'local-fresh') {
        restored.model.select({ provider: 'local', model: 'local-chat' })
        await send(restored)
        expect(local.requests).toHaveLength(1)
        expect(bodies).toHaveLength(0)
        expect(restored.inbox.nextTurn).toEqual([queued])
        return
      }
      if (route === 'switch') restored.model.select({ provider: 'deepseek-account', model: 'qwen-plus' })
      restored.wake()
      await restored.whenIdle()
      expect(bodies).toHaveLength(0)
      if (route === 'local') {
        expect(local.requests).toHaveLength(1)
        expect(restored.inbox.nextTurn).toEqual([])
        return
      }
      await send(restored)
      expect(bodies).toHaveLength(1)
      expect(JSON.stringify(bodies[0]?.messages)).not.toContain('Before restart')
      expect([...restored.inbox.nextTurn, ...restored.inbox.nextStep]).toEqual([queued])
      restored.wake({ resumeQueue: true })
      await restored.whenIdle()
      expect(bodies).toHaveLength(2)
      expect(JSON.stringify(bodies[1]?.messages)).toContain('Before restart')
      expect([...restored.inbox.nextTurn, ...restored.inbox.nextStep]).toEqual([])
    },
  )

  it('checks the original login for a queued automatic continuation after the output limit', async () => {
    const { ctx, agent, send, chatHeaders } = await recoveryHarness([
      Promise.resolve(completionStream(undefined, 'length')), 'success',
    ], 'always', true)
    const session = await ctx.deepseekAccount.getPlatformSession()
    if (!session) throw new Error('Expected the test login')
    const login = vi.spyOn(ctx.deepseekAccount, 'getPlatformSession').mockResolvedValue(session)
    let queued = false
    ctx.on('agent/turn-stopping', async () => {
      if (queued) return
      queued = true
      agent.followup(createUserMessage({
        source: { kind: 'qingclaw-output-continuation', form: 'instructions' },
        content: [{ type: 'text', text: 'Complete just the missing text.' }],
      }))
      login.mockResolvedValue({ ...session, token: 'other-login' })
    })
    const events = await send()
    expect(events.filter(event => event.type === 'turn/end').map(event => event.data.reason.kind)).toEqual(['max-tokens', 'error'])
    expect(events.at(-1)).toMatchObject({ type: 'turn/end', data: { reason: { error: { code: 'ABORTED' } } } })
    expect(chatHeaders).toHaveLength(1)
    const fresh = await send()
    expect(fresh.at(-1)).toMatchObject({ type: 'turn/end', data: { reason: { kind: 'completed' } } })
    expect(chatHeaders.map(headers => headers.get('x-qc-turn'))).toEqual(['1', '3'])
  })

  it('keeps a key for ambiguous retries and separates subsequent model steps and turns', async () => {
    const { ctx, send, chatHeaders } = await recoveryHarness([
      { cause: 'network', elapsed: 1 }, 'tool', { cause: 503, elapsed: 2 }, 'success', 'success',
    ])
    ctx.tools.register(defineTool({
      name: 'echo', description: 'Return a short test result.', parameters: {},
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
      execute: async () => 'ok',
    }))
    await send()
    await send()
    expect(chatHeaders.map(h => [h.get('x-qc-turn'), h.get('x-qc-step')])).toEqual([
      ['1', '1'], ['1', '1'], ['1', '2'], ['1', '2'], ['2', '1'],
    ])
    const keys = chatHeaders.map(h => h.get('idempotency-key'))
    expect(new Set(keys).size).toBe(3)
    expect(keys[0]).toBe(keys[1])
    expect(keys[2]).toBe(keys[3])
    for (const h of chatHeaders) {
      expect(h.get('x-qc-session-id')).toBe('account-retry')
      expect(h.get('x-qc-purpose')).toBe('chat')
      expect(h.has('x-qc-root-session-id')).toBe(false)
      expect(h.get('idempotency-key')).toMatch(/^[0-9a-f-]{36}$/u)
    }
  })

  it.each([
    { status: 502, code: 'billing_pending' },
    { status: 409, code: 'idempotency_conflict' },
    { status: 409, code: 'duplicate_request', state: 'held' },
    { status: 409, code: 'duplicate_request', state: 'settled' },
    { status: 409, code: 'duplicate_request', state: 'unknown' },
    { status: 402, code: 'insufficient_balance' },
  ])('stops even an always retry after $code $state', async ({ status, code, state }) => {
    const { send, chatHeaders } = await recoveryHarness([
      Promise.resolve(Response.json({ error: { code }, state }, { status })),
    ], 'always')
    const events = await send()
    expect(chatHeaders).toHaveLength(1)
    expect(events.at(-1)).toMatchObject({
      type: 'turn/end',
      data: { reason: { kind: 'error', error: { code: status === 402 ? 'ACCOUNT_QUOTA' : 'ACCOUNT_ORDER_CHECK' } } },
    })
  })

  it.each([
    { status: 502, code: 'provider_unreachable' },
    { status: 503, code: 'provider_rejected' },
    { status: 409, code: 'duplicate_request', state: 'released' },
  ])('opens a fresh order after a confirmed zero charge ($code)', async ({ status, code, state }) => {
    const { send, chatHeaders } = await recoveryHarness([
      Promise.resolve(Response.json({ error: { code }, state }, { status })), 'success',
    ])
    expect((await send()).at(-1)).toMatchObject({ type: 'turn/end', data: { reason: { kind: 'completed' } } })
    expect(chatHeaders).toHaveLength(2)
    expect(chatHeaders[0]!.get('idempotency-key')).not.toBe(chatHeaders[1]!.get('idempotency-key'))
  })

  it.each(['renew-key', 'replace-login', 'sign-out'] as const)(
    'checks the login when an in-flight reply arrives after %s', async (mode) => {
      const pending = Promise.withResolvers<Response>()
      const { ctx, send, chatHeaders } = await recoveryHarness([pending.promise, { cause: 401, elapsed: 10 }, 'success'], 'always')
      const session = await ctx.deepseekAccount.getPlatformSession()
      if (!session) throw new Error('Expected the test login')
      const first = send()
      try {
        await vi.waitFor(() => { expect(chatHeaders).toHaveLength(1) }, { interval: 1 })
        if (mode === 'renew-key') {
          await expect(finishOf(ctx)).resolves.toMatchObject({ kind: 'error', failure: { code: 'ACCOUNT_TOKEN_INVALID' } })
          await expect(finishOf(ctx)).resolves.toMatchObject({ kind: 'stop' })
          expect(chatHeaders[0]!.get('authorization')).not.toBe(chatHeaders[2]!.get('authorization'))
        } else if (mode === 'replace-login') {
          vi.spyOn(ctx.deepseekAccount, 'getPlatformSession').mockResolvedValue({ ...session, token: 'other-login' })
        } else {
          ctx.emit('deepseek-account/signed-out')
        }
      } finally {
        pending.resolve(completionStream())
      }
      const events = await first
      const valid = mode === 'renew-key'
      expect(events.filter(event => event.type === 'assistant/message')).toHaveLength(valid ? 1 : 0)
      expect(events.some(event => event.type === 'llm/retry')).toBe(false)
      expect(events.at(-1)).toMatchObject({
        type: 'turn/end', data: { reason: valid ? { kind: 'completed' } : { kind: 'error', error: { code: 'ABORTED' } } },
      })
    },
  )

  it('anchors a child to its launch turn and keeps subsequent activations and side conversations distinct', async () => {
    const pending = Promise.withResolvers<Response>()
    const { ctx, send, agent, chatHeaders } = await recoveryHarness([pending.promise])
    const main = send()
    await vi.waitFor(() => { expect(chatHeaders).toHaveLength(1) }, { interval: 1 })
    const child = await ctx.agents.withInitiator(agent, () => ctx.agents.create({
      sessionId: SessionId('child'),
      agentOptions: { provider: 'deepseek-account', model: 'qwen-plus' },
      meta: { parentSession: agent.id, origin: 'subagent' },
    }))
    try {
      await send(child.agent)
      await send(child.agent)
      const side = await ctx.agents.create({
        sessionId: SessionId('side'),
        agentOptions: { provider: 'deepseek-account', model: 'qwen-plus' },
        meta: { parentSession: agent.id, origin: 'side' },
      })
      await send(side.agent)
    } finally {
      pending.resolve(completionStream())
      await main
    }
    expect(chatHeaders.map(h => [
      h.get('x-qc-session-id'), h.get('x-qc-turn'), h.get('x-qc-root-session-id'),
      h.get('x-qc-root-turn'), h.get('x-qc-purpose'),
    ])).toEqual([
      ['account-retry', '1', null, null, 'chat'],
      ['child', '1', 'account-retry', '1', 'subagent'],
      ['child', '2', 'account-retry', null, 'subagent'],
      ['side', '1', null, null, 'chat'],
    ])
    expect(new Set(chatHeaders.map(h => h.get('idempotency-key'))).size).toBe(4)
  })

  it('keeps auxiliary calls separate from a concurrent turn and excludes malformed session hints', async () => {
    const pending = Promise.withResolvers<Response>()
    const { ctx, send, agent, chatHeaders } = await recoveryHarness([pending.promise])
    const main = send()
    await vi.waitFor(() => { expect(chatHeaders).toHaveLength(1) }, { interval: 1 })
    try {
      await run(ctx, { sessionId: agent.id, purpose: 'compaction' })
      await run(ctx, { sessionId: SessionId('invalid private id') })
      await run(ctx, { sessionId: SessionId('x'.repeat(129)) })
    } finally {
      pending.resolve(completionStream())
      await main
    }
    expect(chatHeaders[1]!.get('x-qc-purpose')).toBe('compact')
    expect(chatHeaders[1]!.get('x-qc-turn')).toBe('1')
    expect(chatHeaders[1]!.has('x-qc-step')).toBe(false)
    expect(new Set(chatHeaders.map(h => h.get('idempotency-key'))).size).toBe(4)
    for (const h of chatHeaders.slice(2)) {
      expect(h.has('x-qc-session-id')).toBe(false)
      expect(h.has('x-deepseek-harness-session-id')).toBe(false)
      expect(h.has('x-qc-turn')).toBe(false)
    }
  })
})

describe('QingClaw order attribution', () => {
  const request = { provider: 'deepseek-account', model: 'qwen-plus', messages: [] }

  it('inherits only the exact asynchronous caller, preserving separate orders and explicit identities', async () => {
    const pending = Promise.withResolvers<Response>()
    const { ctx, agent, send, chatHeaders, loop } = await recoveryHarness([pending.promise])
    const second = await loop.create(SessionId('second-chat'), { provider: request.provider, model: request.model })
    const billing = new BillingContext(ctx)
    const running = send()
    try {
      await vi.waitFor(() => { expect(chatHeaders).toHaveLength(1) }, { interval: 1 })
      await ctx.agents.withInitiator(agent, () => run(ctx))
      expect(chatHeaders[1]?.get('x-qc-session-id')).toBe(agent.id)
      expect(chatHeaders[1]?.get('x-qc-turn')).toBe('1')
      expect(chatHeaders[1]?.get('idempotency-key')).not.toBe(chatHeaders[0]?.get('idempotency-key'))
      const memory = async () => (await billing.chat({ ...request, purpose: 'memory' }, 'account')).headers
      const [a, b, standalone] = await Promise.all([
        ctx.agents.withInitiator(agent, async () => { await Promise.resolve(); return memory() }),
        ctx.agents.withInitiator(second, async () => { await Promise.resolve(); return memory() }),
        Promise.resolve().then(memory),
      ])
      expect(a).toMatchObject({ 'X-QC-Session-ID': agent.id, 'X-QC-Turn': '1', 'X-QC-Purpose': 'memory' })
      expect(a).not.toHaveProperty('X-QC-Step')
      expect(b['X-QC-Session-ID']).toBe(second.id)
      expect(b).not.toHaveProperty('X-QC-Turn')
      expect(standalone['X-QC-Task-Source']).toBe('memory')
      expect(standalone).not.toHaveProperty('X-QC-Session-ID')
      await ctx.agents.withInitiator(agent, async () => {
        const explicit = await billing.chat({ ...request, sessionId: second.id, purpose: 'session-title' }, 'account')
        expect(explicit.headers).toMatchObject({ 'X-QC-Session-ID': second.id, 'X-QC-Purpose': 'title' })
        expect(explicit.headers).not.toHaveProperty('X-QC-Turn')
        const malformed = await billing.chat({ ...request, sessionId: SessionId('private id') }, 'account')
        expect(malformed.headers).not.toHaveProperty('X-QC-Session-ID')
        expect(billing.tool('media', undefined, 'image')).toMatchObject({
          'X-QC-Session-ID': agent.id, 'X-QC-Turn': '1', 'X-QC-Step': '1',
        })
      })
    } finally {
      pending.resolve(completionStream())
      await running
    }
    const after = ctx.agents.withInitiator(agent, () => billing.tool('tool', undefined, 'search'))
    expect(after).not.toHaveProperty('X-QC-Turn')
  })

  it('attributes restored subagents without fabricating a parent turn or mistaking an intermediate parent for the root', async () => {
    const { ctx, agent } = await recoveryHarness([])
    const create = (name: string, parent: string, depth: number) => ctx.agents.create({
      sessionId: SessionId(name),
      agentOptions: { provider: request.provider, model: request.model },
      meta: { parentSession: SessionId(parent), origin: 'subagent', delegationDepth: depth },
    })
    await create('nested-parent', agent.id, 1)
    const child = await create('restored', 'nested-parent', 2)
    const detached = await create('direct', 'offline-root', 1)
    const orphan = await create('orphan', 'offline-parent', 2)
    // This BillingContext never observed the original creation events.
    const billing = new BillingContext(ctx)
    const nested = await billing.chat({ ...request, sessionId: child.agent.id }, 'account')
    expect(nested.headers).toMatchObject({ 'X-QC-Session-ID': child.agent.id, 'X-QC-Root-Session-ID': agent.id })
    expect(nested.headers).not.toHaveProperty('X-QC-Root-Turn')
    expect(billing.tool('media', detached.agent.session, 'video')['X-QC-Root-Session-ID']).toBe('offline-root')
    const unknown = await billing.chat({ ...request, sessionId: orphan.agent.id }, 'account')
    expect(unknown.headers).not.toHaveProperty('X-QC-Root-Session-ID')
    expect(unknown.headers['X-QC-Task-Source']).toBe('subagent')
  })

  it('limits unbound task headers to public codes and never forwards an extension name', async () => {
    const { ctx } = await recoveryHarness([])
    const billing = new BillingContext(ctx)
    for (const [purpose, source] of [
      ['memory', 'memory'], ['session-title', 'title'], ['compaction', 'compact'], ['private file', 'other'], [undefined, 'chat'],
    ] as const) {
      const call = await billing.chat({ ...request, ...(purpose === undefined ? {} : { purpose }) }, 'account')
      expect(call.headers).toEqual({
        'X-QC-Purpose': source, 'X-QC-Task-Source': source, 'Idempotency-Key': call.key,
      })
    }
    for (const name of ['search', 'fetch', 'asr', 'ocr'] as const) {
      expect(billing.tool('tool', undefined, name)).toEqual({
        'X-QC-Purpose': 'tool', 'X-QC-Task-Source': 'tool', 'X-QC-Task-Name': name,
      })
    }
    for (const name of ['image', 'video', 'audio'] as const) {
      expect(billing.tool('media', undefined, name)).toEqual({
        'X-QC-Purpose': 'media', 'X-QC-Task-Source': 'media', 'X-QC-Task-Name': name,
      })
    }
    expect(billing.tool('media', undefined, 'ocr')).not.toHaveProperty('X-QC-Task-Name')
  })
})

describe('QingClaw account recovery', () => {
  it.each(['release', 'switch', 'cancel', 'sign-out'])('queues children across models and lets main chat through on %s', async (mode) => {
    const pending = Array.from({ length: 3 }, () => Promise.withResolvers<Response>())
    const { ctx, agent, taskClasses, clock } = await recoveryHarness(pending.map(item => item.promise))
    const acquire = vi.spyOn(AccountRequestQueue.prototype, 'acquire')
    const children = await Promise.all([1, 2, 3, 4].map(index => ctx.agents.create({
      sessionId: SessionId('waiting-child-' + String(index)),
      agentOptions: { provider: 'deepseek-account', model: 'qwen-plus' },
      meta: { parentSession: agent.id, origin: 'subagent' },
    })))
    const running = children.slice(0, 3).map(child => recordedFinish(ctx, { sessionId: child.agent.id }))
    await vi.waitFor(() => { expect(taskClasses).toHaveLength(3) }, { interval: 1 })
    const stop = new AbortController()
    const waiting = recordedFinish(ctx, { sessionId: children[3]!.agent.id, model: 'other', signal: stop.signal })
    await vi.waitFor(() => { expect(acquire).toHaveBeenCalledTimes(4) }, { interval: 1 })
    clock.mockReturnValue(41)
    const main = await recordedFinish(ctx, { sessionId: agent.id })
    expect(main?.reason.kind).toBe('stop')
    expect(main?.requestTiming).not.toHaveProperty('subagentAdmittedMs')
    expect(taskClasses).toEqual(['background', 'background', 'background', null])
    if (mode === 'switch') {
      vi.spyOn(ctx.deepseekAccount, 'getPlatformSession').mockResolvedValue({
        origin: 'https://beta.qingclaw.test', token: 'second-login', userId: null,
      })
    } else if (mode === 'cancel' || mode === 'sign-out') {
      if (mode === 'cancel') stop.abort()
      else ctx.emit('deepseek-account/signed-out')
      await expect(waiting).resolves.toMatchObject({ reason: { kind: 'aborted' } })
    }
    pending[0]!.resolve(Response.json({ error: { code: 'ACCOUNT_QUOTA_HELD' } }, { status: 402 }))
    const queued = await waiting
    expect(queued?.reason.kind).toBe(mode === 'release' ? 'stop' : 'aborted')
    if (mode === 'release' || mode === 'switch') {
      expect(queued?.requestTiming).toMatchObject({ credentialReadyMs: 0, subagentAdmittedMs: 41 })
    } else expect(queued?.requestTiming).not.toHaveProperty('subagentAdmittedMs')
    for (const item of pending.slice(1)) item.resolve(completionStream())
    const outcomes = await Promise.all(running)
    for (const outcome of outcomes) expect(outcome?.requestTiming).not.toHaveProperty('subagentAdmittedMs')
    expect(outcomes.find(outcome => outcome?.reason.kind === 'error')?.reason).toMatchObject({
      kind: 'error', failure: { code: 'ACCOUNT_QUOTA_HELD' },
    })
    expect(taskClasses).toHaveLength(mode === 'release' ? 5 : 4)
  })

  it('keeps empty retry controls local when the user resumes without any tool history', async () => {
    const { agent, send, bodies } = await recoveryHarness([
      { cause: 'network', elapsed: 300_001 }, { cause: 503, elapsed: 300_001 }, 'success', 'success',
    ])
    expect((await send()).at(-1)).toMatchObject({ data: { reason: { kind: 'error' } } })
    for (const number of [1, 2]) {
      agent.followup(createUserMessage({ content: [], source: { kind: 'retry', rpcId: brandString<SessionRequestId>('manual-' + String(number)) } }))
      await agent.whenIdle()
    }
    expect((await agent.session.readEvents()).at(-1)).toMatchObject({ data: { reason: { kind: 'completed' } } })
    await send()
    const controls = agent.session.snapshotEvents().filter(event => event.type === 'user/message' && event.data.source.kind === 'retry')
    expect(controls).toHaveLength(2)
    const users = bodies.map(body => body.messages.filter(message => message.role === 'user').map(message => message.content))
    expect(users[0]).toEqual([[{ type: 'text', text: 'Continue' }]])
    // One transient recovery instruction, no persisted or empty user control.
    expect(users.map(inputs => inputs.length)).toEqual([1, 2, 2, 2])
    for (const attempt of users.slice(1, 3)) {
      expect(attempt[0]).toEqual(users[0]?.[0])
      const content = attempt[1]
      if (!Array.isArray(content)) throw new Error('Missing recovery content')
      expect(content).toHaveLength(1)
      expect(content[0]?.type).toBe('text')
      expect(content[0]?.text).toContain('response was interrupted')
    }
    expect(users[3]).toEqual([...users[0]!, ...users[0]!])
  })

  it.each([
    [413, 'payload_too_large', 'smaller batches'],
    [400, 'invalid_request', 'check the input format'],
    [409, 'billing_pending', 'verify its status'],
  ] as const)('guides a follow-up after HTTP %i before any tool without replaying error details', async (status, code, advice) => {
    const message = 'private diagnostic: never include this in history'
    const { agent, bodies } = await recoveryHarness([
      Promise.resolve(Response.json({ error: { code, message } }, { status })), 'success', 'success',
    ])
    for (const text of ['Prepare a report.', '继续', '另一个任务']) {
      agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
      await agent.whenIdle()
    }
    expect(bodies.map(body => JSON.stringify(body.messages).includes(advice))).toEqual([false, true, false])
    expect(JSON.stringify(bodies)).not.toContain(message)
    expect(JSON.stringify(agent.session.deriveMessages())).not.toContain(advice)
    expect(bodies[1]?.messages.at(-1)?.content).toEqual([{ type: 'text', text: '继续' }])
  })

  it.each(['normal', 'always'] as const)('renews a stale chat key once with the same payment identity in %s mode', async (policy) => {
    const { chatHeaders, send } = await recoveryHarness([{ cause: 401, elapsed: 8 }, 'success'], policy)
    expect((await send()).at(-1)).toMatchObject({ data: { reason: { kind: 'completed' } } })
    expect(chatHeaders.map(h => h.get('authorization'))).toEqual(['Bearer gateway-key-1', 'Bearer gateway-key-2'])
    expect(chatHeaders[1]!.get('idempotency-key')).toBe(chatHeaders[0]!.get('idempotency-key'))
  })

  it.each(['normal', 'always'] as const)('does not loop on repeated chat authorization failures in %s mode', async (policy) => {
    const { requests, send } = await recoveryHarness([{ cause: 401, elapsed: 1 }, { cause: 401, elapsed: 1 }], policy)
    expect((await send()).at(-1)).toMatchObject({ data: { reason: { kind: 'error', error: { code: 'ACCOUNT_TOKEN_INVALID' } } } })
    expect(requests).toHaveLength(2)
  })

  it('honors a bounded credit wait once without refreshing a valid key or duplicating the order', async () => {
    const held = () => Promise.resolve(Response.json({ error: { code: 'ACCOUNT_QUOTA_HELD' } },
      { status: 429, headers: { 'Retry-After': '0.001' } }))
    const { send, chatHeaders } = await recoveryHarness([held(), 'success', held(), held(), 'success'])
    expect((await send()).at(-1)).toMatchObject({ data: { reason: { kind: 'completed' } } })
    expect((await send()).at(-1)).toMatchObject({ data: { reason: { kind: 'error', error: { code: 'ACCOUNT_QUOTA_HELD' } } } })
    expect(chatHeaders).toHaveLength(4)
    const ids = chatHeaders.map(h => h.get('idempotency-key'))
    expect(ids).toEqual([ids[0], ids[0], ids[2], ids[2]])
    expect(ids[0]).not.toBe(ids[2])
    expect(new Set(chatHeaders.map(h => h.get('authorization')))).toEqual(new Set(['Bearer gateway-key-1']))
  })

  it.each([401, 429])('does not retry HTTP %s with a pending order', async (status) => {
    const response = Response.json({ state: 'pending', error: { code: status === 401 ? 'unauthorized' : 'ACCOUNT_QUOTA_HELD' } },
      { status, headers: { 'Retry-After': '0.001' } })
    const { requests, send } = await recoveryHarness([Promise.resolve(response), 'success'], 'always')
    expect((await send()).at(-1)).toMatchObject({ data: { reason: { kind: 'error', error: { code: 'ACCOUNT_ORDER_CHECK' } } } })
    expect(requests).toHaveLength(1)
  })

  it.each(['normal', 'always'] as const)('does not resend a reserved-credit refusal under %s policy', async (policy) => {
    const { requests, send } = await recoveryHarness([
      Promise.resolve(Response.json({ error: { code: 'ACCOUNT_QUOTA_HELD' } }, { status: 402 })),
    ], policy)
    const events = await send()
    expect(requests).toHaveLength(1)
    expect(events.some(event => event.type === 'llm/retry')).toBe(false)
  })

  it('marks only requests from live subagent sessions as background work', async () => {
    const { ctx, agent, send, taskClasses } = await recoveryHarness([])
    await send()
    for (const origin of ['subagent', 'side', 'rewind'] as const) {
      const child = await ctx.agents.create({
        sessionId: SessionId('test-' + origin),
        agentOptions: { provider: 'deepseek-account', model: 'qwen-plus' },
        meta: { parentSession: agent.id, origin },
      })
      await send(child.agent)
    }
    await send()
    await finishOf(ctx, { sessionId: SessionId('unknown') })
    expect(taskClasses).toEqual([null, 'background', null, null, null, null])
  })

  it.each([
    { delays: [300_000] },
    { delays: [120_000, 180_000] },
  ])('stops before another idle attempt after $delays, and allows a fresh manual turn', async ({ delays }) => {
    const { requests, send } = await recoveryHarness([
      ...delays.map(elapsed => ({ cause: 'idle' as const, elapsed })),
      { cause: 503, elapsed: 10 },
    ])
    const events = await send()
    const attempts = events.filter(event => event.type === 'assistant/attempt')
    expect(attempts.map(event => lastAssistantStreamChunk(event.data.stream, 'finish')?.requestTiming?.totalMs)).toEqual(delays)
    expect(requests).toHaveLength(delays.length)
    expect(events.filter(event => event.type === 'llm/retry')).toHaveLength(delays.length - 1)
    expect(events.at(-1)).toMatchObject({ type: 'turn/end', data: { reason: { kind: 'error', error: { code: 'TIMEOUT' } } } })
    expect((await send()).at(-1)).toMatchObject({ type: 'turn/end', data: { reason: { kind: 'completed' } } })
    expect(requests).toHaveLength(delays.length + 2)
  })

  it('keeps the transport retry budget after waiting more than five minutes for a slot', async () => {
    const pending = Array.from({ length: 3 }, () => Promise.withResolvers<Response>())
    const { ctx, agent, taskClasses, send } = await recoveryHarness([
      ...pending.map(item => item.promise), { cause: 503, elapsed: 301_000 }, { cause: 503, elapsed: 25 }, 'success',
    ])
    const children = await Promise.all([1, 2, 3, 4].map(index => ctx.agents.create({
      sessionId: SessionId('retry-child-' + String(index)),
      agentOptions: { provider: 'deepseek-account', model: 'qwen-plus' },
      meta: { parentSession: agent.id, origin: 'subagent' },
    })))
    const acquire = vi.spyOn(AccountRequestQueue.prototype, 'acquire')
    const running = children.slice(0, 3).map(child => finishOf(ctx, { sessionId: child.agent.id }))
    await vi.waitFor(() => { expect(taskClasses).toHaveLength(3) }, { interval: 1 })
    const queued = send(children[3]!.agent)
    await vi.waitFor(() => { expect(acquire).toHaveBeenCalledTimes(4) }, { interval: 1 })
    // Advance the shared clock with a foreground call while all three slots are held.
    await finishOf(ctx, { sessionId: agent.id })
    for (const item of pending) item.resolve(completionStream())
    await Promise.all(running)
    const events = await queued
    const attempt = events.find(event => event.type === 'assistant/attempt')
    expect(attempt && lastAssistantStreamChunk(attempt.data.stream, 'finish')?.requestTiming).toMatchObject({
      credentialReadyMs: 0, subagentAdmittedMs: 301_000, totalMs: 301_025,
    })
    expect(events.filter(event => event.type === 'llm/retry')).toHaveLength(1)
    expect(events.at(-1)).toMatchObject({ type: 'turn/end', data: { reason: { kind: 'completed' } } })
  })

  it.each([[408, 'request_body_timeout'], [400, 'invalid_request_body']] as const)(
    'recovers an interrupted %i upload in the same paid step without rerunning a completed tool',
    async (status, code) => {
      const interrupted = () => Promise.resolve(Response.json({ error: { code, message: code } }, { status }))
      const { ctx, send, requests, chatHeaders } = await recoveryHarness([interrupted(), 'tool', interrupted(), 'success'])
      const execute = vi.fn(async () => 'ok')
      ctx.tools.register(defineTool({
        name: 'echo', description: 'Return a short test result.', parameters: {},
        output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
        execute,
      }))
      const events = await send()
      expect(events.filter(event => event.type === 'llm/retry').map(event => event.data.step)).toEqual([1, 2])
      expect(events.at(-1)).toMatchObject({ type: 'turn/end', data: { reason: { kind: 'completed' } } })
      expect(requests).toHaveLength(4)
      expect(execute).toHaveBeenCalledTimes(1)
      const ids = chatHeaders.map(h => h.get('Idempotency-Key'))
      expect(ids.every(Boolean)).toBe(true)
      expect(ids[0]).not.toBe(ids[2])
      expect(ids).toEqual([ids[0], ids[0], ids[2], ids[2]])
    },
  )

  it.each(['normal', 'always'] as const)('limits interrupted uploads to one automatic retry under %s', async (policy) => {
    const interrupted = () => Promise.resolve(Response.json({ error: { code: 'request_body_timeout' } }, { status: 408 }))
    const { send, requests, chatHeaders } = await recoveryHarness([interrupted(), interrupted(), 'success'], policy)
    const events = await send()
    expect(requests).toHaveLength(2)
    expect(events.filter(event => event.type === 'llm/retry-started')).toHaveLength(1)
    expect(events.at(-1)).toMatchObject({ type: 'turn/end', data: { reason: {
      kind: 'error', error: { code: 'ACCOUNT_UPLOAD_INTERRUPTED' },
    } } })
    expect((await send()).at(-1)).toMatchObject({ type: 'turn/end', data: { reason: { kind: 'completed' } } })
    expect(chatHeaders[0]?.get('Idempotency-Key')).toBe(chatHeaders[1]?.get('Idempotency-Key'))
    expect(chatHeaders[1]?.get('Idempotency-Key')).not.toBe(chatHeaders[2]?.get('Idempotency-Key'))
  })

  it.each([
    [400, 'invalid_request'], [400, 'invalid_compressed_chat'], [400, 'request_body_timeout'], [408, 'upstream_timeout'], [413, 'invalid_request_body'],
  ] as const)('does not treat %i %s as a confirmed interrupted upload', async (status, code) => {
    const { send, requests } = await recoveryHarness([Promise.resolve(Response.json({ error: { code } }, { status }))])
    expect((await send()).at(-1)).toMatchObject({ type: 'turn/end', data: { reason: { kind: 'error' } } })
    expect(requests).toHaveLength(1)
  })

  it.each(['header', 'state'])('stops even in always mode if an interrupted upload has an order %s', async (source) => {
    const response = Response.json({
      error: { code: 'request_body_timeout' },
      ...(source === 'state' ? { state: 'pending' } : {}),
    }, { status: 408, ...(source === 'header' ? { headers: { 'X-QC-Request-ID': 'existing-order' } } : {}) })
    const { send, requests } = await recoveryHarness([Promise.resolve(response)], 'always')
    expect((await send()).at(-1)).toMatchObject({ type: 'turn/end', data: { reason: {
      kind: 'error', error: { code: 'ACCOUNT_ORDER_CHECK' },
    } } })
    expect(requests).toHaveLength(1)
  })

  it('retries short failures through the configured count, even after two failed attempts', async () => {
    const { send, requests } = await recoveryHarness([
      { cause: 503, elapsed: 100 }, { cause: 'network', elapsed: 50 }, { cause: 503, elapsed: 299_849 },
    ])
    const events = await send()
    expect(events.filter(event => event.type === 'llm/retry-started')).toHaveLength(3)
    expect(requests).toHaveLength(4)
    expect(events.at(-1)).toMatchObject({ type: 'turn/end', data: { reason: { kind: 'completed' } } })
  })

  it('combines mixed transport failures and retains the terminal gateway status on exhaustion', async () => {
    const { send, requests } = await recoveryHarness([
      { cause: 429, elapsed: 110_000 }, { cause: 'network', elapsed: 90_000 }, { cause: 503, elapsed: 100_010 },
    ])
    const events = await send()
    expect(requests).toHaveLength(3)
    expect(events.filter(event => event.type === 'llm/retry')).toHaveLength(2)
    const last = events.findLast(event => event.type === 'assistant/attempt')
    expect(last && lastAssistantStreamChunk(last.data.stream, 'finish')).toMatchObject({
      requestTiming: { httpStatus: 503, totalMs: 100_010 }, reason: { kind: 'error', failure: { code: 'SERVER' } },
    })
    expect(events.at(-1)).toMatchObject({ type: 'turn/end', data: { reason: { kind: 'error', error: { code: 'SERVER' } } } })
  })

  it('starts a separate allowance for the next model step of the same turn', async () => {
    const { ctx, send, requests } = await recoveryHarness([
      { cause: 503, elapsed: 160_000 }, 'tool', { cause: 503, elapsed: 160_000 },
    ])
    ctx.tools.register(defineTool({
      name: 'echo', description: 'Return a short test result.', parameters: {},
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
      execute: async () => 'ok',
    }))
    const events = await send()
    expect(events.filter(event => event.type === 'llm/retry').map(event => event.data.step)).toEqual([1, 2])
    expect(events.filter(event => event.type === 'tool/result')).toMatchObject([{ data: { message: { isError: false } } }])
    expect(requests).toHaveLength(4)
    expect(events.at(-1)).toMatchObject({ type: 'turn/end', data: { reason: { kind: 'completed' } } })
  })

  it('does not automatically resend the old model request after a model switch', async () => {
    const { ctx, agent, send, requests } = await recoveryHarness([{ cause: 503, elapsed: 1 }, { cause: 503, elapsed: 299_999 }])
    ctx.on('agent/assistant-stream', ({ agent: current, frame }) => {
      if (current === agent && frame.type === 'start' && frame.turn === 1) {
        agent.model.select({ provider: 'deepseek-account', model: 'other' })
      }
    })
    const events = await send()
    expect(events.at(-1)).toMatchObject({ type: 'turn/end', data: { reason: { kind: 'error' } } })
    expect(requests).toEqual(['qwen-plus'])
    expect((await send()).at(-1)).toMatchObject({ type: 'turn/end', data: { reason: { kind: 'completed' } } })
    expect(requests).toEqual(['qwen-plus', 'other', 'other'])
  })

  it('honors cancellation during backoff, leaving the next manual request independent', async () => {
    const { ctx, agent, send, requests } = await recoveryHarness([{ cause: 503, elapsed: 299_999 }, { cause: 503, elapsed: 5 }])
    const dispose = ctx.on('session/event', (session, event) => {
      if (session === agent.session && event.type === 'llm/retry') agent.cancel({ kind: 'user' })
    })
    const events = await send()
    expect(events.at(-1)).toMatchObject({ type: 'turn/end', data: { reason: { kind: 'aborted' } } })
    expect(events.some(event => event.type === 'llm/retry-started')).toBe(false)
    expect(requests).toHaveLength(1)
    dispose()
    expect((await send()).at(-1)).toMatchObject({ type: 'turn/end', data: { reason: { kind: 'completed' } } })
    expect(requests).toHaveLength(3)
  })

  it('keeps another provider on its own retry policy', async () => {
    const { ctx, loop, send, requests } = await recoveryHarness([])
    const adapter = new MockAdapter([[{
      type: 'finish', reason: { kind: 'error', failure: { code: 'TIMEOUT', message: 'slow' } },
      requestTiming: { totalMs: 300_000 },
    }], textResponse('recovered')])
    ctx.llm.registerAdapter(['local'], adapter)
    const other = await loop.create(SessionId('other-retry'), { provider: 'local', model: 'local-chat' })
    expect((await send(other)).at(-1)).toMatchObject({ type: 'turn/end', data: { reason: { kind: 'completed' } } })
    expect(adapter.requests).toHaveLength(2)
    expect(requests).toHaveLength(0)
  })

  it('preserves explicit always mode and reports non-transport failures unchanged', async () => {
    const { send, requests } = await recoveryHarness([{ cause: 503, elapsed: 300_000 }, { cause: 401, elapsed: 500 }], 'always')
    const events = await send()
    expect(events.filter(event => event.type === 'llm/retry')).toHaveLength(2)
    expect(requests).toHaveLength(3)
    expect(events.at(-1)).toMatchObject({ type: 'turn/end', data: { reason: { kind: 'completed' } } })
  })
})

async function savedImage(ctx: Context, provider: string, model: string, data?: Buffer) {
  const home = await mkdtemp(join(tmpdir(), 'qingclaw-vision-'))
  vi.stubEnv('DSH_HOME', home)
  onTestFinished(async () => {
    vi.unstubAllEnvs()
    await rm(home, { recursive: true, force: true })
  })
  await ctx.plugin(LocalAttachments, { dshHome: home })
  const attachment = await ctx.attachments.saveImage({
    data: data ?? await readFile(new URL('../../llm-deepseek/tests/fixtures/red.png', import.meta.url)), mediaType: 'image/png',
  })
  const image = await ctx.attachments.readImageRequest(attachment, ctx.llm.imageRequestTarget(provider, model, attachment))
  return { attachment, dataURL: `data:${image.mediaType};base64,${Buffer.from(image.data).toString('base64')}` }
}

describe('QingClaw account provider', () => {
  it('delivers a selected video through the account route but never upgrades historical handles', async () => {
    const provider = 'deepseek-account'
    const model = 'kimi-k3.2-flash'
    const wires: string[] = []
    const { ctx } = await mount(async (input, init) => {
      const request = new Request(input, init)
      switch (new URL(request.url).pathname) {
        case '/auth-api/v0/dsh/model_token': return grant(jwt(1))
        case '/auth-api/v0/dsh/model_key': return keyGrant(1)
        case '/auth-api/v0/dsh/models': return Response.json({ data: [
          { id: model, input_modalities: ['text', 'image', 'video'] },
          { id: 'photo', input_modalities: ['text', 'image'] },
        ] })
        case '/v1/chat/completions':
          wires.push(await request.text())
          return completionStream(undefined, 'stop', model)
        default: throw new Error('unexpected route')
      }
    }, 'https://api.qingclaw.com/v1', undefined, false, true)
    await ctx.plugin(FsLocal)
    await savedImage(ctx, provider, model)
    const data = Buffer.from('000000146674797069736f6d0000000069736f6d', 'hex')
    const attachment = await ctx.attachments.saveFile({ name: 'scene.mp4', data })
    const video = createUserMessage({ source: { kind: 'user' }, content: [
      { type: 'file', attachment }, { type: 'text', text: 'Read the scene' },
    ] })
    expect((await ctx.llm.listModels(provider))[0]?.inputModalities).toEqual(['text', 'image', 'video'])
    expect((await ctx.llm.resolveModelInfo(provider, model)).inputModalities).toContain('video')
    const result = await finishOf(ctx, { model, messages: [video] })
    expect(result).toMatchObject({ kind: 'stop' })
    expect(JSON.parse(wires[0]!).messages.at(-1).content).toEqual([
      { type: 'video_url', video_url: { url: 'data:video/mp4;base64,' + data.toString('base64') } },
      { type: 'text', text: 'Read the scene' },
    ])
    expect(wires[0]).not.toContain('scene.mp4')
    const next = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Next task' }] })
    await finishOf(ctx, { model, messages: [video, next] })
    await finishOf(ctx, { model: 'photo', messages: [video] })
    expect(wires).toHaveLength(3)
    for (const wire of wires.slice(1)) {
      expect(wire).toContain('scene.mp4')
      expect(wire).toContain('video_frames with clip=' + attachment.attachmentId)
      expect(wire).not.toContain('video_url')
    }
  })

  it.each([true, false])('enforces stream completion only on the official gateway (%s)', async (official) => {
    const send = globalThis.fetch
    const body = await completionStream().text()
    let includeEnd = true
    const attempts: (string | undefined)[] = []
    const server = createServer((req, res) => {
      req.resume()
      attempts.push(req.headers['x-qc-upload-attempt']?.toString())
      res.writeHead(200, {
        'Content-Type': 'text/event-stream', 'X-QC-Admission-Wait-Ms': '0', 'X-QC-Quota-Wait-Ms': '83',
      })
      res.end(includeEnd ? body : body.slice(0, body.indexOf('data: [DONE]')))
    })
    try {
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('no test port')
      const { ctx } = await mount(async (input, init) => {
        const path = new URL(new Request(input, init).url).pathname
        if (path === '/auth-api/v0/dsh/model_key') return keyGrant(1)
        if (path === '/auth-api/v0/dsh/model_token') return grant(jwt(1))
        if (path === '/auth-api/v0/dsh/models') return new Response(null, { status: 404 })
        if (path !== (official ? '/v1/chat/completions' : '/test/v1/chat/completions')) throw new Error('unexpected path')
        // Only a synthetic JSON body and random attempt marker reach the isolated test server.
        const marker = new Headers(init?.headers).get('x-qc-upload-attempt')
        return send('http://127.0.0.1:' + String(address.port), {
          method: 'POST', body: '{}', headers: marker ? { 'x-qc-upload-attempt': marker } : {},
        })
      }, official ? 'https://api.qingclaw.com/v1' : undefined, undefined, false, true)
      const first = await recordedFinish(ctx)
      expect(first?.reason.kind).toBe('stop')
      expect(first?.requestTiming).toMatchObject({ gatewayAdmissionWaitMs: 0, gatewayQuotaWaitMs: 83, sseEnd: 'done' })
      expect(first?.requestTiming?.decodedSseEnd).toBe(official ? 'done' : undefined)
      includeEnd = false
      const next = await recordedFinish(ctx)
      expect(next?.requestTiming).not.toHaveProperty('decodedSseEnd')
      expect(next?.requestTiming?.responseBodyEndMs).toBeGreaterThanOrEqual(0)
      expect(next?.requestTiming).not.toHaveProperty('sseEnd')
      expect(next?.requestTiming?.deliveryOperationId).not.toBe(first?.requestTiming?.deliveryOperationId)
      expect(next?.requestTiming?.bodySentMs).toBeGreaterThanOrEqual(Number(next?.requestTiming?.sendHeadersMs))
      if (official) {
        expect(attempts).toEqual([first?.requestTiming?.deliveryOperationId, next?.requestTiming?.deliveryOperationId])
        expect(next?.reason).toMatchObject({ kind: 'error', failure: { code: 'ACCOUNT_STREAM_INTERRUPTED' } })
        expect(next?.requestTiming?.streamInterruption).toBe('eof')
      } else {
        expect(attempts).toEqual([undefined, undefined])
        expect(next?.reason.kind).toBe('stop')
        expect(next?.requestTiming).not.toHaveProperty('streamInterruption')
      }
    } finally {
      server.closeAllConnections()
      server.close()
    }
  })

  it.each(['gzip', 'unsupported', 'switch', 'provider', 'disconnect'] as const)(
    'negotiates the large serialized chat with the loaded account provider (%s)',
    async (scenario) => {
      const seen: { compressed: boolean; key: string | null; body: string; bytes: number }[] = []
      let probes = 0
      const { ctx } = await mount(async (input, init) => {
        const request = new Request(input, init)
        switch (new URL(request.url).pathname) {
          case '/auth-api/v0/dsh/model_key':
            return Response.json({ code: 0, data: { biz_code: 0, biz_data: { api_key: 'qcg_test_key' } } })
          case '/auth-api/v0/dsh/model_token': return grant(jwt(1))
          case '/auth-api/v0/dsh/models': return Response.json({ data: [{ id: 'qwen-plus' }] })
          case '/v1/chat/upload':
            probes++
            expect(request.method).toBe('GET')
            expect(request.headers.get('authorization')).toBe('Bearer qcg_test_key')
            expect(request.headers.has('idempotency-key')).toBe(false)
            if (scenario === 'unsupported') return new Response(null, { status: 404 })
            return new Response(null, { status: 204, headers: { 'X-QC-Chat-Upload': 'gzip-v1' } })
          case '/v1/chat/completions': break
          default: throw new Error('Unexpected chat route')
        }
        const compressed = request.headers.get('content-encoding') === 'gzip'
        const data = Buffer.from(await request.arrayBuffer())
        const body = (compressed ? gunzipSync(data) : data).toString('utf8')
        seen.push({ compressed, key: request.headers.get('idempotency-key'), body, bytes: data.length })
        if (scenario === 'disconnect') throw new TypeError('network lost')
        if (compressed && (scenario === 'switch' || scenario === 'provider')) {
          const headers = new Headers({ 'cache-control': 'no-store' })
          if (scenario === 'provider') headers.set('x-qc-request-id', seen[0]!.key!)
          return Response.json({ error: { code: 'gateway_rejected', message: 'Request rejected by gateway' } }, { status: 415, headers })
        }
        return completionStream()
      }, 'https://api.qingclaw.com/v1', undefined, false, true)
      const content = '我的文本🗃'.repeat(90_000)
      const finish = await recordedFinish(ctx, {
        messages: [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: content }] })],
      })
      expect(probes).toBe(1)
      expect(seen).toHaveLength(scenario === 'switch' ? 2 : 1)
      expect(seen[0]!.compressed).toBe(scenario !== 'unsupported')
      expect(seen[0]!.key).toBeTruthy()
      expect(seen[0]!.body.includes(content)).toBe(true)
      expect(new Set(seen.map(request => request.key)).size).toBe(1)
      if (scenario === 'disconnect') {
        expect(finish?.reason).toMatchObject({ kind: 'error', failure: { code: 'ACCOUNT_ORDER_CHECK' } })
        return
      }
      expect(finish?.reason.kind).toBe(scenario === 'provider' ? 'error' : 'stop')
      expect(finish?.requestTiming?.requestBytes).toBe(seen.at(-1)!.bytes)
      if (scenario === 'switch') {
        expect(seen[1]!.compressed).toBe(false)
        expect(seen[1]!.body === seen[0]!.body).toBe(true)
        expect(finish?.requestTiming?.uploadFallback).toBe('identity')
      } else if (scenario === 'gzip') {
        expect(finish?.requestTiming?.gzipSourceBytes).toBe(Buffer.byteLength(seen[0]!.body))
      }
    },
  )

  it('keeps per-attempt milestones in the recorded finish and out of the payload and replay state', async () => {
    const id = '76b30c3d-7ad1-423d-ae41-47949fdfaf86'
    let bytes = 0
    const { ctx } = await mount(async (input, init) => {
      const request = new Request(input, init)
      const path = new URL(request.url).pathname
      if (path === '/auth-api/v0/dsh/model_key') return keyGrant(1)
      if (path === '/auth-api/v0/dsh/model_token') return grant(jwt(1))
      if (path === '/auth-api/v0/dsh/models') return new Response(null, { status: 404 })
      const body = await request.text()
      bytes = Buffer.byteLength(body)
      expect(body).not.toContain('requestTiming')
      expect(JSON.parse(body)).toMatchObject({ stop: ['END'] })
      const response = completionStream([{ reasoning_content: 'private reasoning' }, { content: 'answer' }])
      response.headers.set('x-request-id', id)
      response.headers.set('x-acs-request-id', 'private header')
      response.headers.set('x-qc-request-id', 'private header')
      response.headers.set('X-QC-Requested-Max-Tokens', '8192')
      response.headers.set('X-QC-Effective-Max-Tokens', '4096')
      response.headers.set('req-cost-time', '45')
      response.headers.set('x-envoy-upstream-service-time', '123junk')
      return response
    })
    const finish = await recordedFinish(ctx, {
      messages: [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '私有文本' }] })],
      stop: ['END'],
    })
    expect(finish?.reason.kind).toBe('stop')
    const timing = finish?.requestTiming
    const phases = ['credentialReadyMs', 'historyReadyMs', 'payloadReadyMs', 'fetchStartMs', 'responseHeadersMs',
      'firstBlockMs', 'firstTextMs', 'totalMs']
    expect(timing).toMatchObject({
      firstBlockType: 'reasoning', requestId: id, requestBytes: bytes, httpStatus: 200, imageCount: 0, gatewayCostMs: 45,
      requestedMaxTokens: 8192, effectiveMaxTokens: 4096,
    })
    expect(Object.keys(timing ?? {}).sort()).toEqual([
      ...phases, 'startedAt', 'deliveryOperationId', 'firstBlockType', 'requestId', 'requestBytes', 'httpStatus', 'imageCount', 'gatewayCostMs',
      'requestedMaxTokens', 'effectiveMaxTokens',
    ].sort())
    expect(timing?.startedAt).toBeGreaterThan(0)
    const offsets = phases.map(key => timing?.[key])
    for (const offset of offsets) expect(offset).toBeGreaterThanOrEqual(0)
    expect(offsets).toEqual([...offsets].sort((a, b) => Number(a) - Number(b)))
    expect(JSON.stringify(finish?.replayState ?? {})).not.toContain('requestTiming')
  })

  it.each([503, 0])('records a failed attempt without inventing missing response phases (status %s)', async (status) => {
    const { ctx } = await mount(async (input, init) => {
      const path = new URL(new Request(input, init).url).pathname
      if (path === '/auth-api/v0/dsh/model_key') return keyGrant(1)
      if (path === '/auth-api/v0/dsh/model_token') return grant(jwt(1))
      if (path === '/auth-api/v0/dsh/models') return new Response(null, { status: 404 })
      if (!status) throw new TypeError('fetch failed', { cause: Object.assign(new Error('closed'), { code: 'EPIPE' }) })
      return new Response('unavailable', { status })
    })
    const finish = await recordedFinish(ctx)
    expect(finish?.reason).toMatchObject({ kind: 'error', failure: { code: status ? 'SERVER' : 'TRANSPORT' } })
    expect(finish?.requestTiming?.fetchStartMs).toBeGreaterThanOrEqual(0)
    expect(finish?.requestTiming?.totalMs).toBeGreaterThanOrEqual(Number(finish?.requestTiming?.fetchStartMs))
    expect(finish?.requestTiming?.httpStatus).toBe(status || undefined)
    expect(finish?.requestTiming).not.toHaveProperty('firstBlockMs')
    expect(finish?.requestTiming).not.toHaveProperty('firstTextMs')
    if (!status) expect(finish?.requestTiming).not.toHaveProperty('responseHeadersMs')
  })

  it('offers no models until the website catalog answers and authenticates Chat Completions with the exchanged gateway key', async () => {
    const observed: Request[] = []
    const issued: string[] = []
    const apiKeys: string[] = []
    let exchanges = 0
    let keyExchanges = 0
    const request: typeof fetch = async (input, init) => {
      const request = new Request(input, init)
      observed.push(request.clone())
      const url = new URL(request.url)
      if (url.pathname === '/auth-api/v0/dsh/model_token') {
        const token = jwt(++exchanges)
        issued.push(token)
        return grant(token)
      }
      if (url.pathname === '/auth-api/v0/dsh/model_key') {
        const apiKey = `gateway-key-${++keyExchanges}`
        apiKeys.push(apiKey)
        return keyGrant(keyExchanges)
      }
      if (url.pathname === '/auth-api/v0/dsh/models') return new Response(null, { status: 404 })
      if (url.pathname === '/test/v1/chat/completions') return completionStream()
      throw new Error(`unexpected request ${request.method} ${request.url}`)
    }
    const { ctx, rejectToken } = await mount(request)

    await expect(ctx.llm.listModels('deepseek-account')).resolves.toEqual([])
    const result = await run(ctx)
    expect(result.finish.kind).toBe('stop')
    expect(result.blocks()).toContainEqual({ type: 'text', text: 'QingClaw ready' })
    expect(result.usage).toMatchObject({ inputTokens: 2, cacheReadTokens: 1, outputTokens: 2, totalTokens: 5 })

    const platform = observed.find(item => new URL(item.url).pathname === '/auth-api/v0/dsh/model_token')
    const modelKey = observed.find(item => new URL(item.url).pathname === '/auth-api/v0/dsh/model_key')
    const listing = observed.find(item => new URL(item.url).pathname === '/auth-api/v0/dsh/models')
    const messages = observed.find(item => new URL(item.url).pathname === '/test/v1/chat/completions')
    expect(platform?.headers.get('x-dsh-auth-token')).toBe('long-lived-device-session')
    expect(platform?.headers.get('authorization')).toBeNull()
    expect(platform?.headers.get('cookie')).toBe('deployment=beta')
    const issuedToken = issued[0]
    if (issuedToken === undefined) throw new Error('model-token exchange did not issue a token')
    expect(modelKey?.headers.get('x-dsh-auth-token')).toBe('long-lived-device-session')
    expect(listing?.headers.get('authorization')).toBeNull()
    expect(listing?.headers.get('x-dsh-auth-token')).toBe('Bearer ' + issuedToken)
    expect(messages?.headers.get('authorization')).toBe('Bearer ' + apiKeys[0]!)
    expect(messages?.headers.get('x-dsh-auth-token')).toBeNull()
    expect(exchanges).toBe(1)
    expect(keyExchanges).toBe(1)
    expect(rejectToken).not.toHaveBeenCalled()
  })

  it.each([
    { model: 'deepseek-flash', endpoint: 'https://api.qingclaw.com/v1', optimized: true },
    { model: 'deepseek-flash', endpoint: 'https://gateway.qingclaw.test/v1', optimized: false },
    { model: 'qwen4-max', endpoint: 'https://api.qingclaw.com/v1', optimized: false },
  ])('sends lossless WebP only to QingClaw Flash ($model, $endpoint)', async ({ model, endpoint, optimized }) => {
    const sent: string[] = []
    const { ctx } = await mount(async (input, init) => {
      const request = new Request(input, init)
      switch (new URL(request.url).pathname) {
        case '/auth-api/v0/dsh/model_token': return grant(jwt(1))
        case '/auth-api/v0/dsh/model_key': return keyGrant(1)
        case '/auth-api/v0/dsh/models':
          return Response.json({ data: [{ id: model, name: 'Vision', input_modalities: ['text', 'image'] }] })
        case '/v1/chat/completions': {
          const body = await request.json() as ChatCompletionRequest
          const parts = body.messages[0]!.content
          if (typeof parts === 'string') throw new Error('no image in request')
          sent.push(parts.find(part => part.type === 'image_url')!.image_url!.url)
          return completionStream(undefined, 'stop', model)
        }
        default: throw new Error('unexpected request ' + request.url)
      }
    }, endpoint)
    const data = await sharp({ create: { width: 256, height: 128, channels: 3, background: '#ff8000' } })
      .png({ compressionLevel: 0 }).toBuffer()
    const provider = 'deepseek-account'
    const { attachment, dataURL } = await savedImage(ctx, provider, model, data)
    const messages = [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'image', attachment }] })]
    for (let n = 0; n < 2; n++) {
      const finish = await recordedFinish(ctx, { provider, model, messages })
      expect(finish?.reason.kind).toBe('stop')
      if (optimized) {
        expect(sent[n]).toMatch(/^data:image\/webp;base64,/)
        expect(finish?.requestTiming).toMatchObject({ imageCount: 1, pngConverted: 1, pngBytesSaved: dataURL.length - sent[n]!.length })
      } else {
        expect(sent[n] === dataURL).toBe(true)
        expect(finish?.requestTiming).not.toHaveProperty('pngConverted')
      }
    }
    expect(sent[0] === sent[1]).toBe(true)
    const file = await ctx.attachments.readImageRequest(attachment, ctx.llm.imageRequestTarget(provider, model, attachment))
    expect(Buffer.from(file.data).equals(data)).toBe(true)
  })

  it.each(['deepseek-v4.1-flash', 'qwen4-max'])('sends retained image bytes on a %s follow-up from a saved Messages conversation', async (model) => {
    const messagesRequests: Request[] = []
    const { ctx } = await mount(async (input, init) => {
      const request = new Request(input, init)
      const path = new URL(request.url).pathname
      switch (path) {
        case '/auth-api/v0/dsh/model_token': return grant(jwt(1))
        case '/auth-api/v0/dsh/model_key': return keyGrant(1)
        case '/auth-api/v0/dsh/models':
          return Response.json({ data: [{ id: model, name: '视觉模型', input_modalities: ['text', 'image'] }] })
        case '/test/v1/chat/completions':
          messagesRequests.push(request)
          return completionStream(undefined, 'stop', model)
        default: throw new Error('unexpected request ' + request.url)
      }
    })
    const provider = 'deepseek-account'
    const { attachment, dataURL } = await savedImage(ctx, provider, model)
    const followUp = { type: 'text', text: 'What color was the image?' } as const
    const messages = [
      createUserMessage({ source: { kind: 'user' }, content: [{ type: 'image', attachment }] }),
      createAssistantMessage({ source: { provider, model, replayState: {
        response: { kind: 'deepseek-messages', version: 1, model }, blocks: [{ type: 'text' }],
      } }, content: [{ type: 'text', text: 'I see it.' }] }),
      createUserMessage({ source: { kind: 'user' }, content: [followUp] }),
    ]
    await expect(recordedFinish(ctx, { model, messages })).resolves.toMatchObject({
      reason: { kind: 'stop' }, requestTiming: { imageCount: 1 },
    })
    expect(messagesRequests).toHaveLength(1)
    const requestBody = await messagesRequests[0]!.json() as ChatCompletionRequest
    expect(requestBody).toMatchObject({ model })
    const sent = requestBody.messages
    expect(sent).toMatchObject([{ role: 'user' }, { role: 'assistant', content: 'I see it.' }, { role: 'user' }])
    const original = sent[0]!.content
    const imagePart = Array.isArray(original) && original.find(part => part.type === 'image_url')
    expect(imagePart).toMatchObject({ image_url: { url: dataURL } })
    expect(JSON.stringify(sent[2]!.content)).toContain(followUp.text)
  })

  it('displays website aliases while keeping catalog IDs for selection', async () => {
    const { ctx } = await mount(listingFetch())
    const saveSelection = vi.fn(async (_selection: { provider: string; model: string }) => {})
    ctx.provide('agentDefaultModel', {
      currentSelection: () => ({ provider: 'deepseek-account', model: 'deepseek-v4.1-flash' }),
      isUserSelected: () => false,
      saveSelection,
    } as never)

    const models = await ctx.llm.listModels('deepseek-account')
    expect(saveSelection).toHaveBeenCalledWith({ provider: 'deepseek-account', model: 'new-upstream-model' })
    expect(models.map(model => model.id)).toEqual(['deepseek-v4.1-flash', 'new-upstream-model'])
    expect(models.map(model => model.name)).toEqual(['青狮快答', 'New Upstream Model'])
    expect(models[0]?.inputModalities).toEqual(['text'])
    expect(models.map(model => model.rate)).toEqual([1, 0.4])
  })

  it('uses website pricing without applying a second discount and drops inconsistent time-limited rates', async () => {
    const pricing = {
      schedule: 'deepseek_cn_v1', period: 'off_peak',
      server_time: '2026-12-20T20:00:00+08:00', next_change_at: '2026-12-21T09:00:00+08:00',
      peak_rate: 1, off_peak_rate: 0.5,
      peak: { input: 2000, cache: 40, output: 8000 },
      off_peak: { input: 1000, cache: 20, output: 4000 },
    }
    const { ctx } = await mount(async (input, init) => {
      const path = new URL(new Request(input, init).url).pathname
      if (path === '/auth-api/v0/dsh/model_token') return grant(jwt(1))
      if (path === '/auth-api/v0/dsh/models') return Response.json({ data: [
        { id: 'deepseek-flash', rate: 0.5, pricing },
        { id: 'deepseek-v4-pro', rate: 4.5, pricing: {
          ...pricing, period: 'peak', peak_rate: 4.5, off_peak_rate: 2.25,
          peak: { input: 9000, cache: 300, output: 27000 }, off_peak: { input: 4500, cache: 150, output: 13500 },
          server_time: '2026-12-21T09:00:00+08:00', next_change_at: '2026-12-21T12:00:00+08:00',
        } },
        { id: 'missing', rate: 1 },
        { id: 'mismatch', rate: 1, pricing },
        { id: 'stale', rate: 0.5, pricing: { ...pricing, next_change_at: pricing.server_time } },
        { id: 'unknown', rate: 0.5, pricing: { ...pricing, schedule: 'unknown' } },
        { id: 'malformed', rate: 0.5, pricing: { ...pricing, off_peak: { ...pricing.off_peak, cache: -1 } } },
      ] })
      throw new Error('unexpected inference request')
    })
    const start = Date.now()
    const models = await ctx.llm.listModels('deepseek-account')
    expect(models.map(model => model.rate)).toEqual([0.5, 4.5, 1, undefined, undefined, undefined, undefined])
    expect(models[0]?.pricing).toMatchObject({ ...pricing.off_peak, period: 'off_peak' })
    expect(models[0]?.pricing?.validUntil).toBeGreaterThanOrEqual(start + 13 * 3600_000)
    expect(models[0]?.pricing?.validUntil).toBeLessThanOrEqual(Date.now() + 13 * 3600_000)
    expect(models[1]?.pricing).toMatchObject({ input: 9000, cache: 300, output: 27000, period: 'peak' })
    expect(models.slice(2).every(model => model.pricing === undefined)).toBe(true)
  })

  it('accepts per-model schedules with independent rates and hides malformed calendars without hiding models', async () => {
    const pricing = {
      schedule: 'time_of_use_v1', period: 'off_peak',
      server_time: '2026-12-20T20:00:00.123456789+08:00', next_change_at: '2026-12-20T21:15:00+08:00',
      peak_days: [1, 3, 7], peak_windows: ['07:30-10:00', '21:15-24:00'], exclude_holidays: false,
      peak_rate: 2, off_peak_rate: 1.5,
      peak: { input: 4000, cache: 40, output: 8000 },
      off_peak: { input: 3000, cache: 20, output: 7000 },
    }
    const invalid = [
      { peak_days: [] }, { peak_days: [1, 1] }, { peak_days: [5, 2] }, { peak_days: [8] },
      { peak_windows: [] }, { peak_windows: ['09:00-15:00', '14:00-19:00'] }, { peak_windows: ['19:90-20:05'] },
      { peak_windows: ['24:00-01:00'] }, { peak_windows: ['15:00-14:00'] }, { peak_windows: Array(9).fill('01:00-02:00') },
      { peak_days: [1, 2, 3, 4, 5, 6, 7], peak_windows: ['00:00-12:00', '12:00-24:00'] },
      { off_peak: { ...pricing.off_peak, cache: null } }, { off_peak: { ...pricing.off_peak, cache: 41 } },
      { off_peak: { ...pricing.off_peak, output: 9000 } }, { peak_rate: 1.5, peak: pricing.off_peak },
      { off_peak_rate: 1.55 }, { schedule: 'deepseek_cn_v1' }, { exclude_holidays: 'false' },
    ]
    const { ctx } = await mount(async (input, init) => {
      const path = new URL(new Request(input, init).url).pathname
      if (path === '/auth-api/v0/dsh/model_token') return grant(jwt(1))
      if (path === '/auth-api/v0/dsh/models') return Response.json({ data: [
        { id: 'independent', rate: 1.5, pricing },
        { id: 'no-cache', rate: 1.5, pricing: {
          ...pricing, peak: { ...pricing.peak, cache: null }, off_peak: { ...pricing.off_peak, cache: null },
        } },
        { id: 'half', rate: 1, pricing: {
          ...pricing, off_peak_rate: 1, off_peak: { input: 2000, cache: 20, output: 4000 },
        } },
        { id: 'not-half', rate: 1, pricing: {
          ...pricing, off_peak_rate: 1, off_peak: { input: 2000, cache: 30, output: 4000 },
        } },
        { id: 'output-only', rate: 2, pricing: {
          ...pricing, off_peak_rate: 2, off_peak: { ...pricing.peak, output: 4500 },
        } },
        { id: 'cache-only', rate: 2, pricing: {
          ...pricing, off_peak_rate: 2, off_peak: { ...pricing.peak, cache: 20 },
        } },
        ...invalid.map((fields, i) => ({ id: `error-${i}`, rate: 1.5, pricing: { ...pricing, ...fields } })),
      ] })
      throw new Error('unexpected inference request')
    })
    const models = await ctx.llm.listModels('deepseek-account')
    expect(models).toHaveLength(6 + invalid.length)
    expect(models[0]).toMatchObject({ rate: 1.5, pricing: {
      ...pricing.off_peak, period: 'off_peak', peakDays: [1, 3, 7], peakWindows: pricing.peak_windows,
      excludeHolidays: false, halfPrice: false,
    } })
    expect(models[1]).toMatchObject({ rate: 1.5, pricing: { cache: null, halfPrice: false } })
    expect(models[2]).toMatchObject({ rate: 1, pricing: { halfPrice: true } })
    expect(models[3]).toMatchObject({ rate: 1, pricing: { halfPrice: false } })
    expect(models[4]).toMatchObject({ rate: 2, pricing: { output: 4500, halfPrice: false } })
    expect(models[5]).toMatchObject({ rate: 2, pricing: { cache: 20, halfPrice: false } })
    expect(models.slice(6).every(model => model.rate === undefined && model.pricing === undefined)).toBe(true)
  })

  it('reloads the website catalog on an explicit refresh, so models synced upstream appear without signing in again', async () => {
    let listed = 0
    const { ctx } = await mount(async (input, init) => {
      const request = new Request(input, init)
      const path = new URL(request.url).pathname
      if (path === '/auth-api/v0/dsh/model_token') return grant(jwt(1))
      if (path === '/auth-api/v0/dsh/models') {
        listed += 1
        return Response.json({ data: listed === 1 ? [] : [
          { id: 'synced-model' }, { id: 'blank-alias', name: '  ' }, { id: 'invalid-alias', name: false },
        ] })
      }
      throw new Error(`unexpected request ${request.method} ${request.url}`)
    })

    await expect(ctx.llm.listModels('deepseek-account')).resolves.toEqual([])
    // The cache answers a second read with the listing it already has.
    await expect(ctx.llm.listModels('deepseek-account')).resolves.toEqual([])
    expect(listed).toBe(1)

    await ctx.llm.refreshModels('deepseek-account')
    await expect(ctx.llm.listModels('deepseek-account')).resolves.toEqual([
      expect.objectContaining({ id: 'synced-model', name: 'synced-model' }),
      expect.objectContaining({ id: 'blank-alias', name: 'blank-alias' }),
      expect.objectContaining({ id: 'invalid-alias', name: 'invalid-alias' }),
    ])
    expect(listed).toBe(2)
  })

  it('prices the active catalog without signing in, writing defaults or confusing text and image routes', async () => {
    const provider = 'deepseek-account'
    const fetchListing = vi.fn<typeof fetch>(async (input, init) => {
      const path = new URL(new Request(input, init).url).pathname
      if (path === '/auth-api/v0/dsh/model_token') return grant(jwt(1))
      if (path === '/auth-api/v0/dsh/models') return Response.json({ data: [
        { id: 'vision', input_modalities: ['text', 'image'], default: true },
        { id: 'plain', input_modalities: ['text'] },
      ] })
      throw new Error('unexpected model request')
    })
    const { ctx } = await mount(fetchListing)
    expect(ctx.llm.imageRequestPricing(provider, 'vision')).toBeUndefined()
    expect(fetchListing).not.toHaveBeenCalled()
    await ctx.llm.listModels(provider)
    const { attachment } = await savedImage(ctx, provider, 'vision')
    const saveSelection = vi.fn()
    ctx.provide('agentDefaultModel', {
      currentSelection: () => ({ provider, model: 'plain' }), isUserSelected: () => false, saveSelection,
    } as never)
    fetchListing.mockClear()
    const image = { type: 'image' as const, attachment }
    const inputs = [image, { ...image, offloaded: true as const }, image]
    const price = (model: string) => ctx.llm.imageRequestPricing(provider, model)?.priceImages(inputs).map(p => p.visualTokens)
    expect(price('vision')).toEqual([1372, 0, 1372])
    expect(price('plain')).toEqual([0, 0, 0])
    expect(price('missing')).toBeUndefined()
    expect(fetchListing).not.toHaveBeenCalled()
    expect(saveSelection).not.toHaveBeenCalled()
  })

  it('sizes each request from the capacity the website catalog declares', async () => {
    const { ctx } = await mount(async (input, init) => {
      const request = new Request(input, init)
      const path = new URL(request.url).pathname
      if (path === '/auth-api/v0/dsh/model_token') return grant(jwt(1))
      if (path === '/auth-api/v0/dsh/models') {
        return Response.json({ data: [
          { id: 'small-model', max_output_tokens: 4_096, context_window: 262_144 },
          { id: 'wide-model', max_output_tokens: 393_216, context_window: 1_000_000 },
          { id: 'zero-model', max_output_tokens: 0 },
          { id: 'fractional-model', max_output_tokens: 8_192.5, context_window: 1_000.5 },
        ] })
      }
      throw new Error(`unexpected request ${request.method} ${request.url}`)
    })

    // A declared output cap below the route default wins; one above it still answers at the route default.
    await expect(ctx.llm.resolveModelInfo('deepseek-account', 'small-model'))
      .resolves.toMatchObject({ context: { contextWindow: 262_144 }, defaultMaxTokens: 4_096 })
    await expect(ctx.llm.resolveModelInfo('deepseek-account', 'wide-model'))
      .resolves.toMatchObject({ context: { contextWindow: 1_000_000 }, defaultMaxTokens: 256_000 })
    // A value the catalog cannot read as a whole positive count declares nothing, so the route budget stays.
    for (const id of ['zero-model', 'fractional-model']) {
      await expect(ctx.llm.resolveModelInfo('deepseek-account', id))
        .resolves.toMatchObject({ context: { contextWindow: 1_000_000 }, defaultMaxTokens: 256_000 })
    }
  })
  it('reports a rejected default save without failing the model list or exposing the editor error', async () => {
    const { ctx } = await mount(listingFetch())
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    onTestFinished(() => { warn.mockRestore() })
    const saveSelection = vi.fn(async () => {}).mockRejectedValueOnce(new Error('private editor path'))
    ctx.provide('agentDefaultModel', {
      currentSelection: () => ({ provider: 'deepseek-account', model: 'deepseek-v4.1-flash' }),
      isUserSelected: () => false,
      saveSelection,
    } as never)
    expect(await ctx.llm.listModels('deepseek-account')).toHaveLength(2)
    expect(warn).toHaveBeenCalledWith('[llm-qingclaw-account]', 'Could not save the website default model.')
    expect(JSON.stringify(warn.mock.calls)).not.toContain('private editor path')
    await ctx.llm.listModels('deepseek-account')
    expect(saveSelection).toHaveBeenCalledTimes(2)
  })

  it('uses the latest website default if a refresh reverses a pending change', async () => {
    const current = 'deepseek-v4.1-flash'
    const provider = 'deepseek-account'
    let preferred = 'new-upstream-model'
    const { ctx } = await mount(async (input, init) => {
      if (new URL(new Request(input, init).url).pathname !== '/auth-api/v0/dsh/models') return listingFetch()(input, init)
      return Response.json({ data: DEFAULT_FOLLOW_LISTING.map(row => ({ ...row, default: row.id === preferred })) })
    })
    const pending = Promise.withResolvers<undefined>()
    onTestFinished(() => { pending.resolve(undefined) })
    const saveSelection = vi.fn(async (_next: { provider: string; model: string }) => { await pending.promise })
    class Defaults extends Service {
      constructor(context: Context) { super(context, 'agentDefaultModel') }
      currentSelection() { return { provider, model: current } }
      isUserSelected() { return false }
      readonly saveSelection = saveSelection
    }
    await ctx.plugin(Defaults)
    await ctx.llm.listModels(provider)
    await ctx.llm.listModels(provider)
    preferred = current
    await ctx.llm.refreshModels(provider)
    await ctx.llm.listModels(provider)
    expect(saveSelection.mock.calls).toEqual([
      [{ provider, model: 'new-upstream-model' }],
      [{ provider, model: current }],
    ])
  })

  it('keeps a user-saved model while the website default differs', async () => {
    const { ctx } = await mount(listingFetch())
    const saveSelection = vi.fn(async (_selection: { provider: string; model: string }) => {})
    ctx.provide('agentDefaultModel', {
      currentSelection: () => ({ provider: 'deepseek-account', model: 'deepseek-v4.1-flash' }),
      isUserSelected: () => true,
      saveSelection,
    } as never)
    await ctx.llm.listModels('deepseek-account')
    expect(saveSelection).not.toHaveBeenCalled()
  })

  it('returns a remembered model to the website default once it leaves the catalog', async () => {
    const { ctx } = await mount(listingFetch())
    const saveSelection = vi.fn(async (_selection: { provider: string; model: string }) => {})
    ctx.provide('agentDefaultModel', {
      currentSelection: () => ({ provider: 'deepseek-account', model: 'retired-model' }),
      isUserSelected: () => true,
      saveSelection,
    } as never)
    await ctx.llm.listModels('deepseek-account')
    expect(saveSelection).toHaveBeenCalledWith({ provider: 'deepseek-account', model: 'new-upstream-model' })
  })

  it('times the final Flash payload after search and PDF history reduction and current-page encoding', async () => {
    const provider = 'deepseek-account'
    const model = 'deepseek-flash'
    const source = { provider, model }
    let wire = ''
    const { ctx } = await mount(async (input, init) => {
      const request = new Request(input, init)
      switch (new URL(request.url).pathname) {
        case '/auth-api/v0/dsh/model_token': return grant(jwt(1))
        case '/auth-api/v0/dsh/model_key': return keyGrant(1)
        case '/auth-api/v0/dsh/models': return Response.json({ data: [{ id: model, input_modalities: ['text', 'image'] }] })
        case '/v1/chat/completions':
          wire = await request.text()
          return completionStream(undefined, 'stop', model)
        default: throw new Error('unexpected request ' + request.url)
      }
    }, 'https://api.qingclaw.com/v1')
    await ctx.plugin(FsLocal)
    const data = await sharp({ create: { width: 256, height: 128, channels: 3, background: '#ffa500' } })
      .png({ compressionLevel: 0 }).toBuffer()
    const { attachment } = await savedImage(ctx, provider, model, data)
    const user = (text: string) => createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
    const render = (input: string) => {
      const id = brandString<ToolCallId>(input)
      return [
        createAssistantMessage({ source, content: [{ type: 'tool-call', id, name: 'document_render', arguments: JSON.stringify({ input }) }] }),
        createToolResultMessage({ callId: id, isError: false, content: [{ type: 'text', text: input }, { type: 'image', attachment }] }),
      ]
    }
    const search = brandString<ToolCallId>('query')
    const text = 'a'.repeat(8_100) + 'hidden-middle' + 'b'.repeat(8_100)
    const messages = [
      user('Search the archive.'),
      createAssistantMessage({ source, content: [{ type: 'tool-call', id: search, name: 'grep', arguments: '{}' }] }),
      createToolResultMessage({ callId: search, isError: false, content: [{ type: 'text', text }] }),
      createAssistantMessage({ source, content: [{ type: 'text', text: 'Found a file.' }] }),
      user('Inspect the PDF.'),
      ...render('old.pdf'),
      createAssistantMessage({ source, content: [{ type: 'text', text: 'Read it.' }] }),
      user('核对表格'),
      ...render('current.xlsx'),
    ]
    const original = JSON.stringify(messages)
    const tools = ['grep', 'qingclaw_recall_search', 'document_render'].map(name => ({ name, description: name, parameters: { type: 'object' } }))
    const finish = await recordedFinish(ctx, { provider, model, messages, tools })
    expect(finish?.reason.kind).toBe('stop')
    expect(finish?.requestTiming).toMatchObject({ imageCount: 1, pngConverted: 1, requestBytes: Buffer.byteLength(wire) })
    expect(wire).toContain('Earlier grep result shortened')
    expect(wire).not.toContain('hidden-middle')
    const sent = JSON.parse(wire) as ChatCompletionRequest
    const oldPage = sent.messages.find(m => m.role === 'tool' && typeof m.content === 'string' && m.content.includes('old.pdf'))
    expect(oldPage?.content).toContain('image omitted')
    expect(wire.match(/data:image\/webp;base64,/gu)).toHaveLength(1)
    expect(JSON.stringify(messages)).toBe(original)
  })

  async function previewGateway(vision = true, loader = false) {
    const provider = 'deepseek-account'
    const model = 'deepseek-v4.1-flash'
    const requests: ChatCompletionRequest[] = []
    const { ctx } = await mount(async (input, init) => {
      const request = new Request(input, init)
      switch (new URL(request.url).pathname) {
        case '/auth-api/v0/dsh/model_token': return grant(jwt(1))
        case '/auth-api/v0/dsh/model_key': return keyGrant(1)
        case '/auth-api/v0/dsh/models': return Response.json({ data: [{ id: model, input_modalities: vision ? ['text', 'image'] : ['text'] }] })
        case '/test/v1/chat/completions':
          requests.push(await request.json() as ChatCompletionRequest)
          return completionStream(undefined, 'stop', model)
        default: throw new Error('unexpected request ' + request.url)
      }
    }, undefined, undefined, false, loader)
    await ctx.plugin(FsLocal)
    const { attachment, dataURL } = await savedImage(ctx, provider, model)
    const source = { provider, model }
    return { ctx, requests, source, attachment, dataURL }
  }

  it('keeps reviewed pixels small after an upload retry even for an ordinary follow-up', async () => {
    const calls: { key: string | null; imageBytes: number[] }[] = []
    const file = '/work/review.png'
    const { ctx } = await mount(async (input, init) => {
      const request = new Request(input, init)
      switch (new URL(request.url).pathname) {
        case '/auth-api/v0/dsh/model_key': return keyGrant(1)
        case '/auth-api/v0/dsh/model_token': return grant(jwt(1))
        case '/auth-api/v0/dsh/models': return Response.json({ data: [{ id: 'qwen-plus', input_modalities: ['text', 'image'] }] })
        case '/auth-api/v0/dsh/model/usage': return new Response('ok')
        case '/test/v1/chat/completions': break
        default: throw new Error('Unexpected route ' + request.url)
      }
      const { messages } = await request.json() as ChatCompletionRequest
      const imageBytes = messages.flatMap(m => Array.isArray(m.content) ? m.content : [])
        .flatMap(p => p.image_url ? [Buffer.from(p.image_url.url.split(',')[1]!, 'base64').byteLength] : [])
      calls.push({ key: request.headers.get('Idempotency-Key'), imageBytes })
      if (calls.length === 1) return completionStream([{ tool_calls: [{
        index: 0, id: 'page', type: 'function', function: { name: 'read_image', arguments: JSON.stringify({ file_path: file }) },
      }] }], 'tool_calls')
      if (calls.length === 3) return Response.json({ error: { code: 'request_body_timeout' } }, { status: 408 })
      return completionStream()
    }, undefined, 'normal', false, true)
    await ctx.plugin(FsLocal)
    const pixels = Buffer.alloc(400 * 400 * 3)
    for (let i = 0; i < pixels.length; i++) pixels[i] = (i * i + Math.floor(i / 127)) % 251
    const data = await sharp(pixels, { raw: { width: 400, height: 400, channels: 3 } }).png().toBuffer()
    const { attachment } = await savedImage(ctx, 'deepseek-account', 'qwen-plus', data)
    const execute = vi.fn(async () => 'page')
    ctx.tools.register(defineTool({
      name: 'read_image', description: 'Read the page.', parameters: { file_path: { type: 'string' } },
      output: { schema: { type: 'string' }, render: () => [
        { type: 'text', text: '<path>' + file + '</path>\n<type>image</type>\n' }, { type: 'image', attachment },
      ] },
      execute,
    }))
    const loop = await mountAgentLoopTestHarness(ctx)
    const agent = await loop.create(SessionId('retry-review'), { provider: 'deepseek-account', model: 'qwen-plus' })
    for (const text of ['Open the page.', 'Describe the image.', '继续', 'Compare the details.']) {
      agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
      await agent.whenIdle()
      expect((await agent.session.readEvents()).at(-1)).toMatchObject({ type: 'turn/end', data: { reason: { kind: 'completed' } } })
    }
    expect(execute).toHaveBeenCalledTimes(1)
    expect(calls[2]?.key).toBeTruthy()
    expect(calls[3]?.key).toBe(calls[2]?.key)
    expect(calls[4]?.key).not.toBe(calls[2]?.key)
    const full = calls[1]!.imageBytes[0]!
    const preview = calls[3]!.imageBytes[0]!
    expect(full).toBeGreaterThan(128 * 1024)
    expect(preview).toBeGreaterThan(0)
    expect(preview).toBeLessThanOrEqual(128 * 1024)
    expect(calls.map(call => call.imageBytes)).toEqual([[], [full], [full], [preview], [preview], [preview]])
    expect(await readFile(ctx.attachments.imageHostPath(attachment)!)).toEqual(data)
  })

  it('carries all four review pages, effort, output bound and timing through the account adapter', async () => {
    const { ctx, requests, source, attachment, dataURL } = await previewGateway()
    const pages = [1, 2, 3, 4]
    const request = createUserMessage({ source: { kind: 'user' }, content: pages.flatMap(page => [
      { type: 'text' as const, text: 'Page ' + String(page) }, { type: 'image' as const, attachment },
    ]) })
    const finish = await recordedFinish(ctx, {
      ...source, messages: [request], reasoningEffort: ReasoningEffortId('low'), maxTokens: 1024,
    })
    expect(requests).toHaveLength(1)
    expect(requests[0]).toMatchObject({ reasoning_effort: 'low', max_tokens: 1024 })
    expect(requests[0]?.tools ?? []).toEqual([])
    const content = requests[0]?.messages.find(message => message.role === 'user')?.content
    expect(content).toMatchObject(pages.flatMap(page => [
      { type: 'text', text: 'Page ' + String(page) },
      { type: 'text' },
      { type: 'image_url', image_url: { url: dataURL } },
    ]))
    expect(JSON.stringify(content)).toContain(attachment.attachmentId)
    expect(finish?.requestTiming?.imageCount).toBe(4)
    expect(finish?.requestTiming?.firstBlockMs).toBeGreaterThanOrEqual(0)
    expect(finish?.requestTiming?.totalMs).toBeGreaterThanOrEqual(Number(finish?.requestTiming?.firstBlockMs))
  })

  it('does not reveal an attachment path to a text-only route after a temporary read', async () => {
    const { ctx, requests, source, attachment, dataURL } = await previewGateway(false)
    const id = brandString<ToolCallId>('shot')
    const messages = [
      createAssistantMessage({ source, content: [{ type: 'tool-call', id, name: 'read_image', arguments: '{"file_path":"/tmp/shot.png"}' }] }),
      createToolResultMessage({ callId: id, isError: false, content: [
        { type: 'text', text: '<path>/tmp/shot.png</path>\n<type>image</type>\n' },
        { type: 'image', attachment },
      ] }),
      createAssistantMessage({ source, content: [{ type: 'text', text: 'Seen' }] }),
      createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Continue' }] }),
    ]
    await run(ctx, { ...source, messages, tools: [{ name: 'read_image', description: 'Read', parameters: { type: 'object' } }] })
    expect(requests).toHaveLength(1)
    const payload = JSON.stringify(requests[0])
    expect(payload).not.toContain(dataURL)
    expect(payload).not.toContain(ctx.attachments.imageHostPath(attachment))
    expect(payload).toContain('/tmp/shot.png')
  })

  it('replaces a completed temporary read only when an ordinary gateway request can read it again', async () => {
    const { ctx, requests, source, attachment, dataURL } = await previewGateway()
    const id = brandString<ToolCallId>('shot')
    const tools = ['read', 'read_image'].map(name => ({ name, description: name, parameters: { type: 'object' } }))
    const messages = [
      createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Inspect the screenshot.' }] }),
      createAssistantMessage({ source, content: [{ type: 'tool-call', id, name: 'read_image', arguments: '{"file_path":"/tmp/shot.png"}' }] }),
      createToolResultMessage({ callId: id, isError: false, content: [
        { type: 'text', text: `<path>/private/tmp/shot.png</path>\n<type>image</type>\n<content>\nimage/png image, 1x1 px, ${attachment.bytes} bytes\n</content>` },
        { type: 'image', attachment },
      ] }),
    ]
    const first = await run(ctx, { ...source, messages, tools })
    messages.push(first.message(source), createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Continue.' }] }))
    await run(ctx, { ...source, messages, tools })
    await run(ctx, { ...source, messages, tools: tools.filter(tool => tool.name !== 'read_image') })
    await run(ctx, { ...source, messages, tools, purpose: 'compaction' })
    expect(requests.map(body => body.messages.flatMap(m => Array.isArray(m.content) ? m.content : [])
      .filter(part => part.type === 'image_url').map(part => part.image_url?.url))).toEqual([[dataURL], [], [dataURL], [dataURL]])
    const handle = requests[1]?.messages.find(message => message.role === 'tool')?.content
    expect(handle).toContain('/private/tmp/shot.png')
    expect(handle).toContain(attachment.attachmentId)
    expect(handle).toContain(JSON.stringify(ctx.attachments.imageHostPath(attachment)))
  })

  it('sends recent file images and lets the model reopen an earlier page on the account route', async () => {
    const { ctx, requests, source, attachment, dataURL } = await previewGateway(true, true)
    const tools = [{ name: 'read_image', description: 'Read', parameters: { type: 'object' } }]
    const messages: GenerateOptions['messages'] = [
      createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Review each page.' }] }),
    ]
    const read = (index: number, file: string) => {
      const id = brandString<ToolCallId>('page-' + String(index))
      messages.push(createAssistantMessage({ source, content: [
        { type: 'tool-call', id, name: 'read_image', arguments: JSON.stringify({ file_path: file }) },
      ] }), createToolResultMessage({ callId: id, isError: false, content: [
        { type: 'text', text: '<path>' + file + '</path>\n<type>image</type>\n' }, { type: 'image', attachment },
      ] }))
    }
    for (let i = 1; i <= 29; i++) read(i, 'D:\\work\\page' + String(i) + '.jpg')
    const first = await run(ctx, { ...source, messages, tools })
    messages.push(first.message(source), createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Continue.' }] }))
    await run(ctx, { ...source, messages, tools })
    await run(ctx, { ...source, messages, tools: [] })
    const path = ctx.attachments.imageHostPath(attachment)
    if (!path) throw new Error('Expected a local image')
    expect(requests[1]?.messages.find(m => m.role === 'tool')?.content).toContain(JSON.stringify(path))
    messages.push(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'What color is card one?' }] }))
    await run(ctx, { ...source, messages, tools })
    read(30, path)
    await run(ctx, { ...source, messages, tools })
    const counts = requests.map(body => body.messages.flatMap(m => Array.isArray(m.content) ? m.content : [])
      .filter(part => part.type === 'image_url' && part.image_url?.url === dataURL).length)
    expect({ pending: counts[0], continued: counts[1], noReader: counts[2], followUp: counts[3], reopened: counts[4] }).toMatchInlineSnapshot(`
      {
        "continued": 5,
        "followUp": 29,
        "noReader": 29,
        "pending": 5,
        "reopened": 6,
      }
    `)
    expect(messages.flatMap(m => m.content).filter(block => block.type === 'image')).toHaveLength(30)
  })

  it('sends current Office and PDF previews once and keeps read-only handles on the gateway wire', async () => {
    const { ctx, requests, source, attachment } = await previewGateway()
    const { model } = source
    const calls = ['draft.docx', 'source.pdf', 'data.xlsx', 'deck.pptx'].map((input, index) => ({
      type: 'tool-call' as const,
      id: brandString<ToolCallId>('render' + String(index)),
      name: 'document_render',
      arguments: JSON.stringify({ input }),
    }))
    const messages = [
      createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Compare these pages.' }] }),
      createAssistantMessage({ source, content: calls }),
      ...calls.map(call => createToolResultMessage({
        callId: call.id, isError: false, content: [{ type: 'text', text: call.arguments }, { type: 'image', attachment }],
      })),
    ]
    const first = await run(ctx, { model, messages })
    await run(ctx, { model, messages: [
      ...messages, first.message(source),
      createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Check the PDF.' }] }),
    ] })
    expect(requests.map(body => body.messages.flatMap(m => Array.isArray(m.content) ? m.content : [])
      .filter(item => item.type === 'image_url').length)).toEqual([4, 0])
    const replies = requests[1]?.messages.filter(m => m.role === 'tool')
    expect(replies?.[0]?.content).toContain('image omitted')
    const original = ctx.attachments.imageHostPath(attachment)
    if (!original) throw new Error('missing local image path')
    expect(replies?.[0]?.content).toContain(original)
    expect((await readFile(original)).length).toBeGreaterThan(0)
    expect(replies?.[0]?.content).toContain('draft.docx')
    expect(replies?.[1]?.content).toContain('source.pdf')
    expect(replies?.[2]?.content).toContain('data.xlsx')
    expect(replies?.[3]?.content).toContain('deck.pptx')
    for (const reply of replies ?? []) expect(reply.content).toContain(original)
  })

  it('assembles streamed function arguments and delivers the image returned by the tool in the next request', async () => {
    const requests: Request[] = []
    const { ctx } = await mount(async (input, init) => {
      const request = new Request(input, init)
      switch (new URL(request.url).pathname) {
        case '/auth-api/v0/dsh/model_token': return grant(jwt(1))
        case '/auth-api/v0/dsh/model_key': return keyGrant(1)
        case '/auth-api/v0/dsh/models':
          return Response.json({ data: [{ id: 'deepseek-v4.1-flash', input_modalities: ['text', 'image'] }] })
        case '/test/v1/chat/completions':
          requests.push(request)
          return requests.length > 1 ? completionStream(undefined, 'stop', model) : completionStream([
            { role: 'assistant', tool_calls: [{ index: 0, id: 'call_color', type: 'function', function: { name: 'color', arguments: '{"x":' } }] },
            { tool_calls: [{ index: 0, function: { arguments: '7}' } }] },
          ], 'tool_calls', model)
        default: throw new Error('unexpected request ' + request.url)
      }
    })
    const model = 'deepseek-v4.1-flash'
    const provider = 'deepseek-account'
    const { attachment, dataURL } = await savedImage(ctx, provider, model)
    const user = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Check the color.' }] })
    const tools = [{ name: 'color', description: 'Look up a color', parameters: { type: 'object', properties: { x: { type: 'integer' } } } }]
    const first = await run(ctx, { model, messages: [user], tools })
    expect(first.finish.kind).toBe('tool-calls')
    const assistant = first.message({ provider, model })
    const call = assistant.content.find(block => block.type === 'tool-call')
    expect(call).toMatchObject({ name: 'color', id: 'call_color', arguments: '{"x":7}' })
    const toolResult = createToolResultMessage({
      callId: call!.id, content: [{ type: 'text', text: 'sampled pixel' }, { type: 'image', attachment }], isError: false,
    })
    const second = await run(ctx, { model, messages: [user, assistant, toolResult], tools })
    expect(second.finish.kind).toBe('stop')
    expect(requests).toHaveLength(2)
    const body = await requests[1]!.json() as ChatCompletionRequest
    expect(body.tools).toMatchObject([{ type: 'function', function: { name: 'color' } }])
    expect(body.messages).toMatchObject([
      { role: 'user' },
      { role: 'assistant', tool_calls: [{ type: 'function', id: 'call_color', function: { name: 'color', arguments: '{"x":7}' } }] },
      { role: 'tool', tool_call_id: 'call_color' },
      { role: 'user' },
    ])
    expect(body.messages[2]!.content).toContain('sampled pixel')
    const imageContents = body.messages[3]!.content
    expect(Array.isArray(imageContents) && imageContents.find(part => part.type === 'image_url')?.image_url?.url).toBe(dataURL)
  })

  it.each([
    { body: 'quota exceeded', delay: undefined, expected: 'RATE_LIMIT' },
    { body: 'too many requests', delay: undefined, expected: 'RATE_LIMIT' },
    { body: 'quota exceeded', delay: '3', expected: 'RATE_LIMIT' },
  ])('classifies the gateway HTTP 429 body "$body" with retry delay $delay as $expected', async ({ body, delay, expected }) => {
    let keyExchanges = 0
    let messageRequests = 0
    const { ctx, rejectToken, refreshUsage } = await mount(async (input, init) => {
      const request = new Request(input, init)
      const path = new URL(request.url).pathname
      if (path === '/auth-api/v0/dsh/model_token') return grant(jwt(1))
      if (path === '/auth-api/v0/dsh/model_key') {
        return keyGrant(++keyExchanges)
      }
      if (path === '/auth-api/v0/dsh/models') return new Response(null, { status: 404 })
      if (path === '/test/v1/chat/completions') {
        messageRequests++
        const headers = new Headers({ 'content-type': 'text/plain', 'x-request-id': 'gateway-test' })
        if (delay) headers.set('retry-after', delay)
        return new Response(body, { status: 429, headers })
      }
      throw new Error('unexpected path ' + path)
    })
    const finish = await recordedFinish(ctx)
    expect(finish?.requestTiming?.httpStatus).toBe(429)
    expect(finish?.requestTiming?.totalMs).toBeGreaterThanOrEqual(0)
    expect(finish?.requestTiming).not.toHaveProperty('requestId')
    expect(finish?.reason).toMatchObject({
      kind: 'error', failure: { code: expected, status: 429, requestId: 'gateway-test',
        ...(delay && { providerRetryAfterMs: 3000 }),
      },
    })
    expect(messageRequests).toBe(1)
    expect(keyExchanges).toBe(1)
    expect(refreshUsage).not.toHaveBeenCalled()
    expect(rejectToken).not.toHaveBeenCalled()
  })

  it.each([
    { status: 402, code: 'insufficient_balance', expected: 'ACCOUNT_QUOTA', keys: [1, 2] },
    { status: 402, code: 'ACCOUNT_QUOTA', expected: 'ACCOUNT_QUOTA', keys: [1, 2] },
    { status: 402, code: 'provider_rejected', expected: 'INVALID_RESPONSE', keys: [1, 1] },
    { status: 429, code: 'insufficient_balance', expected: 'RATE_LIMIT', keys: [1, 1] },
    { status: 402, code: 'ACCOUNT_QUOTA_HELD', expected: 'ACCOUNT_QUOTA_HELD', keys: [1, 1] },
    { status: 429, code: 'ACCOUNT_QUOTA_HELD', expected: 'ACCOUNT_QUOTA_HELD', keys: [1, 1] },
  ])('classifies HTTP $status with error.code $code and refreshes credentials only for exhaustion', async ({ status, code, expected, keys }) => {
    let issued = 0
    const sent: Array<string | null> = []
    const { ctx, refreshUsage } = await mount(async (input, init) => {
      const request = new Request(input, init)
      const path = new URL(request.url).pathname
      if (path === '/auth-api/v0/dsh/model_token') return grant(jwt(1))
      if (path === '/auth-api/v0/dsh/models') return new Response(null, { status: 404 })
      if (path === '/auth-api/v0/dsh/model_key') return keyGrant(++issued)
      if (path === '/test/v1/chat/completions') {
        sent.push(request.headers.get('authorization'))
        return sent.length === 1
          ? Response.json({ error: { code, message: 'Insufficient balance' } }, {
            status, headers: { 'X-QC-Request-ID': 'test:abc-123_0.4@5' },
          })
          : completionStream()
      }
      throw new Error('unexpected path ' + path)
    })
    const finish = await recordedFinish(ctx)
    expect(finish?.reason).toMatchObject({
      kind: 'error', failure: { code: expected, status,
        ...(expected === 'ACCOUNT_QUOTA_HELD' && { message: '额度暂被进行中的任务占用，请稍后重试。' }),
      },
    })
    expect(finish?.requestTiming).toMatchObject({ qcRequestId: 'test:abc-123_0.4@5' })
    expect(sent).toEqual(['Bearer gateway-key-1'])
    expect(refreshUsage.mock.calls).toEqual(expected === 'ACCOUNT_QUOTA' ? [['long-lived-device-session']] : [])
    await expect(finishOf(ctx)).resolves.toMatchObject({ kind: 'stop' })
    expect(sent).toEqual(keys.map(n => 'Bearer gateway-key-' + String(n)))
  })

  it('drops only a gateway-rejected API key and exchanges a new one without signing out the device', async () => {
    const messageKeys: string[] = []
    let keyExchanges = 0
    let tokenExchanges = 0
    const request: typeof fetch = async (input, init) => {
      const request = new Request(input, init)
      const path = new URL(request.url).pathname
      if (path === '/auth-api/v0/dsh/model_token') return grant(jwt(++tokenExchanges))
      if (path === '/auth-api/v0/dsh/model_key') {
        const sequence = ++keyExchanges
        return keyGrant(sequence)
      }
      if (path === '/auth-api/v0/dsh/models') return new Response(null, { status: 404 })
      if (path === '/test/v1/chat/completions') {
        messageKeys.push(request.headers.get('authorization') ?? '')
        return messageKeys.length === 1
          ? new Response('Unauthorized', { status: 401 })
          : completionStream()
      }
      throw new Error(`unexpected request ${request.method} ${request.url}`)
    }
    const { ctx, rejectToken } = await mount(request)

    await expect(finishOf(ctx)).resolves.toMatchObject({
      kind: 'error', failure: { code: 'ACCOUNT_TOKEN_INVALID' },
    })
    await expect(finishOf(ctx)).resolves.toMatchObject({ kind: 'stop' })
    expect(messageKeys).toEqual(['Bearer gateway-key-1', 'Bearer gateway-key-2'])
    expect(keyExchanges).toBe(2)
    expect(rejectToken).not.toHaveBeenCalled()
  })

  it('keeps the real Loader namespace-plugin shape', () => {
    expect('default' in QingClawAccount).toBe(false)
    const loader = Object.create(Loader.prototype) as Loader
    const unwrapped = loader.unwrapExports(QingClawAccount) as Record<string, unknown>
    expect(unwrapped).toBe(QingClawAccount)
    expect(unwrapped.name).toBe('llm-qingclaw-account')
    expect(unwrapped.inject).toEqual(['llm', 'deepseekAccount'])
    expect(unwrapped.Config).toBeDefined()
    expect(typeof unwrapped.apply).toBe('function')
  })
})

it('finishes account inference with the same device catalog when a 14-minute token refresh is offline', async () => {
  let exchanges = 0
  const sent: string[] = []
  const { ctx } = await mount(async (input, init) => {
    const req = new Request(input, init)
    switch (new URL(req.url).pathname) {
      case '/auth-api/v0/dsh/model_token':
        if (++exchanges > 1) throw new TypeError('offline')
        return grant(jwt(1))
      case '/auth-api/v0/dsh/models': return Response.json({ data: [{ id: 'qwen-plus' }] })
      case '/auth-api/v0/dsh/model_key': return keyGrant(1)
      case '/auth-api/v0/dsh/model/usage': return new Response('ok')
      default:
        sent.push(req.headers.get('authorization') ?? '')
        return completionStream()
    }
  })
  await expect(finishOf(ctx)).resolves.toMatchObject({ kind: 'stop' })
  vi.useFakeTimers()
  try {
    vi.setSystemTime(Date.now() + 841_000)
    const result = finishOf(ctx)
    await vi.advanceTimersByTimeAsync(7_000)
    await expect(result).resolves.toMatchObject({ kind: 'stop' })
    expect(exchanges).toBe(4)
    expect(sent).toEqual(['Bearer gateway-key-1', 'Bearer gateway-key-1'])
    vi.spyOn(ctx.deepseekAccount, 'getPlatformSession').mockResolvedValue({
      origin: 'https://qingclaw.com', token: 'different-login', userId: null,
    })
    const denied = expect(ctx.llm.listModels('deepseek-account')).rejects.toMatchObject({ code: 'TRANSPORT' })
    await vi.advanceTimersByTimeAsync(7_000)
    await denied
    expect(sent).toHaveLength(2)
  } finally {
    vi.useRealTimers()
  }
})

it('pins media tools to the selected model until the next step and shares one authorized reference across four orders', async () => {
  const home = await mkdtemp(join(tmpdir(), 'qingclaw-media-live-'))
  onTestFinished(() => rm(home, { recursive: true, force: true }))
  const references = { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 14 }
  const models = [
    { model: 'first', kind: 'image', version: 'v1', modes: ['generate'], fields: { size: { type: 'string' } } },
    { model: 'second', kind: 'image', version: 'v2', modes: ['edit'], fields: {
      images: references, seed: { type: 'integer', minimum: 0, maximum: 8 }, watermark: { type: 'boolean' },
    } },
  ]
  let current = 'first'
  const seen: string[] = []
  const orders: Record<string, unknown>[] = []
  const receiptKeys = new Set<string>()
  const handle = 'qcasset:' + 'f'.repeat(64)
  const uploads: string[] = []
  const send = (name: string, args: object) => completionStream([{
    tool_calls: [{ index: 0, id: name + '-one', type: 'function', function: { name, arguments: JSON.stringify(args) } }],
  }], 'tool_calls')
  const { ctx } = await mount(async (input, init) => {
    const request = new Request(input, init)
    const url = new URL(request.url)
    switch (url.pathname) {
      case '/auth-api/v0/dsh/model_key': return keyGrant(1)
      case '/auth-api/v0/dsh/model_token': return grant(jwt(1))
      case '/auth-api/v0/dsh/models':
        if (url.searchParams.get('kind') === 'image') return Response.json({ data: models.map(model => ({
          id: model.model, kind: model.kind, default: model.model === current,
        })) })
        return Response.json({ data: [{ id: 'qwen-plus', input_modalities: ['text', 'image'] }] })
      case '/auth-api/v0/dsh/model/usage': return new Response('ok')
      case '/v1/media/generations': {
        expect(request.headers.get('authorization')).toBe('Bearer gateway-key-1')
        expect(request.headers.has('x-dsh-auth-token')).toBe(false)
        const body = await request.json() as Record<string, unknown>
        const key = request.headers.get('idempotency-key')!
        expect(key).toMatch(/^[a-f0-9]{64}$/u)
        if (body.kind === 'capabilities') {
          expect(body).toEqual({ kind: 'capabilities', model: '*' })
          return Response.json({ schema_version: 1, assets: { version: 1, max_bytes: 2000 }, models, tools: {} })
        }
        if (body.kind === 'asset') {
          uploads.push(String(body.data))
          return Response.json({ asset: handle, expires_in: 600 })
        }
        receiptKeys.add(key)
        orders.push(body)
        return Response.json({ id: 'gm_' + key, model: body.model, status: 'completed',
          billing: { kind: 'image', status: 'charged', amount: 10, net_amount: 10 },
          data: [{ b64_json: 'YWJj', content_type: 'image/png' }],
        })
      }
      case '/test/v1/chat/completions': {
        const body = await request.json() as { tools: { function: { name: string; parameters: { properties: object } } }[] }
        const image = body.tools.find(item => item.function.name === 'image_generate')!.function
        seen.push(Object.keys(image.parameters.properties).join(','))
        if (seen.length === 1) {
          current = 'second'
          return send('media_capabilities', { kind: 'image' })
        }
        if (seen.length === 2) return send('image_generate', { prompt: 'flower', images: ['ref.png', 'attachment:1'], seed: 0, watermark: false, n: 4 })
        return completionStream()
      }
      default: throw new Error('Unexpected request ' + request.url)
    }
  }, undefined, 'normal', false, true)
  await ctx.plugin(FsLocal, { cwd: home })
  const { attachment } = await savedImage(ctx, 'deepseek-account', 'qwen-plus')
  const saved = await ctx.attachments.readImage(attachment)
  await writeFile(join(home, 'ref.png'), saved.data)
  ctx.provide('workingDirectory', { ensure: async () => home })
  const loop = await mountAgentLoopTestHarness(ctx)
  const agent = await loop.create(SessionId('media-loop'), { provider: 'deepseek-account', model: 'qwen-plus' })
  const first = ctx.tools.get('image_generate', agent)!
  expect(first.description).toContain('Selected model first')
  agent.followup(createUserMessage({ content: [{ type: 'text', text: 'Edit.' }, { type: 'image', attachment }], source: { kind: 'user' } }))
  await agent.whenIdle()
  const events = await agent.session.readEvents()
  expect(events.filter(event => event.type === 'tool/result').map(event => event.data.message.isError)).toEqual([false, false])
  expect(seen).toMatchInlineSnapshot(`
    [
      "title,output_dir,output_path,size,prompt,n",
      "title,output_dir,output_path,images,seed,watermark,prompt,n",
      "title,output_dir,output_path,images,seed,watermark,prompt,n",
    ]
  `)
  expect(receiptKeys.size).toBe(4)
  expect(uploads).toEqual(['data:image/png;base64,' + Buffer.from(saved.data).toString('base64')])
  expect(orders).toEqual(Array.from({ length: 4 }, () => ({
    kind: 'image', model: 'second', prompt: 'flower', images: [handle, handle], seed: 0,
    n: 1, watermark: false, capability_version: 'v2',
  })))
  expect(JSON.stringify(events)).not.toContain(handle)
  expect(JSON.stringify(events)).not.toContain('data:image/png')
})

describe('model menu account changes', () => {
  it.each(['replace', 'relogin', 'replace with distinct JWT'])('scopes a cached catalog across %s', async (action) => {
    const shared = jwt(1)
    let listed = 0
    let grants = 0
    const { ctx } = await mount(async (input, init) => {
      const request = new Request(input, init)
      const path = new URL(request.url).pathname
      if (path === '/auth-api/v0/dsh/model_token') {
        grants++
        return grant(action === 'replace with distinct JWT' ? jwt(grants) : shared)
      }
      if (path !== '/auth-api/v0/dsh/models') throw new Error('unexpected route')
      expect(request.headers.has('x-qingclaw-listing-scope')).toBe(false)
      return Response.json({ data: [{ id: ++listed === 1 ? 'prior-only' : 'active-only' }] })
    })
    const list = async () => (await ctx.llm.listModels('deepseek-account')).map(model => model.id)
    expect(await list()).toEqual(['prior-only'])
    expect(await list()).toEqual(['prior-only'])
    expect(listed).toBe(1)
    if (action === 'relogin') ctx.emit('deepseek-account/signed-out')
    else {
      const login = await ctx.deepseekAccount.getPlatformSession()
      if (!login) throw new Error('missing test login')
      vi.spyOn(ctx.deepseekAccount, 'getPlatformSession').mockResolvedValue({ ...login, token: 'changed-login' })
    }
    expect(await list()).toEqual(['active-only'])
    expect(await list()).toEqual(['active-only'])
    expect(listed).toBe(2)
    expect(grants).toBe(2)
  })

  it.each([
    { first: false, status: 200 }, { first: false, status: 401 },
    { first: true, status: 200 }, { first: true, status: 401 }, { first: true, status: 503 },
  ])('isolates a late catalog HTTP $status with a reissued JWT (first read: $first)', async ({ first, status }) => {
    const shared = jwt(1)
    let grants = 0
    let listed = 0
    const opened = Promise.withResolvers<undefined>()
    const late = Promise.withResolvers<Response>()
    const { ctx } = await mount(async (input, init) => {
      const path = new URL(new Request(input, init).url).pathname
      if (path === '/auth-api/v0/dsh/model_token') {
        grants++
        return grant(shared)
      }
      if (path !== '/auth-api/v0/dsh/models') throw new Error('unexpected route')
      if (++listed === (first ? 1 : 2)) {
        opened.resolve(undefined)
        return late.promise
      }
      return Response.json({ data: [{ id: listed === 1 ? 'prior-only' : 'active-only' }] })
    })
    const list = async () => (await ctx.llm.listModels('deepseek-account')).map(model => model.id)
    if (!first) expect(await list()).toEqual(['prior-only'])
    const pending = first ? list() : ctx.llm.refreshModels('deepseek-account')
    await opened.promise
    ctx.emit('deepseek-account/signed-out')
    const visible = await list()
    late.resolve(Response.json({ data: [{ id: 'expired-response' }] }, { status }))
    const previous = await pending
    if (first) expect(previous).toEqual([])
    const after = await list()
    expect({ visible, after, listed, grants }).toEqual({ visible: ['active-only'], after: ['active-only'], listed: first ? 2 : 3, grants: 2 })
  })

  it('discards the first response if the account changed before another menu was opened', async () => {
    const shared = jwt(1)
    let listed = 0
    const late = Promise.withResolvers<Response>()
    const { ctx } = await mount(async (input, init) => {
      const path = new URL(new Request(input, init).url).pathname
      if (path === '/auth-api/v0/dsh/model_token') return grant(shared)
      if (path !== '/auth-api/v0/dsh/models') throw new Error('unexpected route')
      return ++listed === 1 ? late.promise : Response.json({ data: [{ id: 'active-only' }] })
    })
    const pending = ctx.llm.listModels('deepseek-account')
    await vi.waitFor(() => { expect(listed).toBe(1) })
    const previous = await ctx.deepseekAccount.getPlatformSession()
    if (!previous) throw new Error('missing test login')
    vi.spyOn(ctx.deepseekAccount, 'getPlatformSession').mockResolvedValue({ ...previous, token: 'changed-login' })
    late.resolve(Response.json({ data: [{ id: 'prior-only' }] }))
    expect(await pending).toEqual([])
    expect(await ctx.llm.listModels('deepseek-account')).toEqual([expect.objectContaining({ id: 'active-only' })])
    expect(listed).toBe(2)
  })

  it('refreshes a legitimately refused credential even if its replacement has the same value', async () => {
    const shared = jwt(1)
    let grants = 0
    let listed = 0
    const { ctx } = await mount(async (input, init) => {
      const path = new URL(new Request(input, init).url).pathname
      if (path === '/auth-api/v0/dsh/model_token') {
        grants++
        return grant(shared)
      }
      if (path !== '/auth-api/v0/dsh/models') throw new Error('unexpected route')
      if (++listed === 1) return new Response(null, { status: 401 })
      return Response.json({ data: [{ id: 'active-only' }] })
    })
    await expect(ctx.llm.listModels('deepseek-account')).resolves.toEqual([])
    await expect(ctx.llm.listModels('deepseek-account')).resolves.toEqual([expect.objectContaining({ id: 'active-only' })])
    expect({ grants, listed }).toEqual({ grants: 2, listed: 2 })
  })
})

describe('QingClaw catalog refresh boundaries', () => {
  const provider = 'deepseek-account'
  const first = () => Response.json({ data: [{ id: 'fixture-first', name: 'First', rate: 2 }] })
  const next = () => Response.json({ data: [{ id: 'fixture-next', rate: 1 }] })

  async function catalog(...responses: (() => Response)[]) {
    const shared = jwt(1)
    const listed = vi.fn(() => {
      const response = responses.shift()
      if (!response) throw new Error('Unexpected catalog load')
      return response()
    })
    const { ctx } = await mount(async (input, init) => {
      const path = new URL(new Request(input, init).url).pathname
      if (path === '/auth-api/v0/dsh/model_token') return grant(shared)
      if (path === '/auth-api/v0/dsh/models') return listed()
      throw new Error('Unexpected inference request')
    })
    const read = () => ctx.llm.listModels(provider)
    const refresh = async () => {
      await ctx.llm.refreshModels(provider)
      return read()
    }
    return { ctx, listed, read, refresh }
  }

  it.each([
    ['transport interruption', () => { throw new TypeError('offline') }],
    ['interrupted JSON', () => new Response('{"data":[')],
    ['non-JSON body', () => new Response('<html>')],
    ['null body', () => Response.json(null)],
    ['missing data', () => Response.json({ error: 'unavailable' })],
    ['non-array data', () => Response.json({ data: {} })],
    ['invalid rows', () => Response.json({ data: [null, 1, {}, { id: 1 }, { id: '' }] })],
    ['blank identifiers', () => Response.json({ data: [{ id: '  ', default: true }] })],
  ] as const)('keeps the previous same-login catalog after %s', async (_label, failed) => {
    const { read, refresh, listed } = await catalog(first, failed, next)
    const saved = await read()
    expect(saved).toMatchObject([{ id: 'fixture-first', name: 'First', rate: 2 }])
    expect(await refresh()).toEqual(saved)
    expect(await read()).toEqual(saved)
    expect(await refresh()).toMatchObject([{ id: 'fixture-next', rate: 1 }])
    expect(listed).toHaveBeenCalledTimes(3)
  })

  it('accepts an explicitly empty website catalog after a populated one', async () => {
    const { read, refresh } = await catalog(first, () => Response.json({ data: [] }), next)
    expect(await read()).toHaveLength(1)
    expect(await refresh()).toEqual([])
    expect(await read()).toEqual([])
    expect(await refresh()).toMatchObject([{ id: 'fixture-next' }])
  })

  it('keeps the first card per ID while ignoring invalid rows', async () => {
    const { read, refresh } = await catalog(first, () => Response.json({ data: [
      null, { id: 'fixture-a', name: ' A ', rate: 2 }, { id: 'fixture-a', name: 'Other', rate: 3 },
      { id: '', default: true }, { id: 'fixture-b', input_modalities: ['text', 'image', null, 'audio'] },
    ] }))
    await read()
    expect(await refresh()).toMatchObject([
      { id: 'fixture-a', name: 'A', rate: 2 }, { id: 'fixture-b', inputModalities: ['text', 'image'] },
    ])
    expect(await read()).toHaveLength(2)
  })

  it('lists each supported input modality once', async () => {
    const { read, refresh } = await catalog(first, () => Response.json({
      data: [{ id: 'fixture-next', input_modalities: ['text', 'image', 'image', null, 'audio', 'text'] }],
    }))
    await read()
    expect(await refresh()).toMatchObject([{ id: 'fixture-next', inputModalities: ['text', 'image'] }])
  })

  it('retains a partial model card but hides an incomplete price quote', async () => {
    const { read } = await catalog(() => Response.json({ data: [
      { id: 'fixture-bare' },
      { id: 'fixture-partial', rate: 2, pricing: { period: 'peak' }, name: false,
        input_modalities: ['audio'], max_output_tokens: 0.1, context_window: -1 },
      { id: 'fixture-legacy', rate: 3 },
    ] }))
    const models = await read()
    expect(models.map(model => model.id)).toEqual(['fixture-bare', 'fixture-partial', 'fixture-legacy'])
    expect(models[1]).toMatchObject({ name: 'fixture-partial', inputModalities: ['text'] })
    expect(models.map(model => model.rate)).toEqual([undefined, undefined, 3])
    expect(models[1]?.pricing).toBeUndefined()
  })

  it('does not restore the previous login on a failed listing with a reissued token', async () => {
    const { ctx, read, refresh, listed } = await catalog(first, () => new Response('offline'), next)
    expect(await read()).toMatchObject([{ id: 'fixture-first', rate: 2 }])
    ctx.emit('deepseek-account/signed-out')
    expect(await read()).toEqual([])
    expect(await refresh()).toMatchObject([{ id: 'fixture-next', rate: 1 }])
    expect(listed).toHaveBeenCalledTimes(3)
  })

  it('propagates a denied catalog exchange instead of returning the cached listing', async () => {
    let count = 0
    const { ctx } = await mount(async (input, init) => {
      const path = new URL(new Request(input, init).url).pathname
      if (path === '/auth-api/v0/dsh/model_token') return ++count === 1 ? grant(jwt(1)) : new Response(null, { status: 403 })
      if (path === '/auth-api/v0/dsh/models') return first()
      throw new Error('Unexpected inference request')
    })
    expect(await ctx.llm.listModels(provider)).toHaveLength(1)
    vi.useFakeTimers()
    try {
      vi.setSystemTime(Date.now() + 841_000)
      await expect(ctx.llm.listModels(provider)).rejects.toMatchObject({ code: 'HTTP_403' })
    } finally { vi.useRealTimers() }
  })
})
