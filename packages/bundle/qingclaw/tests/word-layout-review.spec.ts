/** Drive the native review through the actual document tools, attachment store and fresh spawn provider. */
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import LocalAttachments from '@deepseek-ai/dsh-attachment-local'
import * as ImageOffload from '@deepseek-ai/dsh-compaction-image-offload'
import { brandString } from '@deepseek-ai/dsh-brand'
import {
  createUserMessage, IMAGE_OFFLOAD_REQUIRED_CODE, LlmError, ToolCallId, type LlmResolvedModelInfo, type ReasoningEffortId,
} from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import SkillRegistry from '@deepseek-ai/dsh-skill'
import * as SkillOffice from '@deepseek-ai/dsh-skill-office'
import SubagentRuntime, { type SubagentRunInfo } from '@deepseek-ai/dsh-subagent'
import * as SubagentSpawn from '@deepseek-ai/dsh-subagent-spawn-in-process'
import * as ToolDocument from '@deepseek-ai/dsh-tool-document'
import * as ToolFs from '@deepseek-ai/dsh-tool-fs'
import * as ToolSkill from '@deepseek-ai/dsh-tool-skill'
import * as ToolSubagent from '@deepseek-ai/dsh-tool-subagent'
import type { PostToolDecision, ToolExecution, ToolRunContext } from '@deepseek-ai/dsh-tools'
import { ToolStep } from '@deepseek-ai/dsh-tools/pipeline'
import { expect, it, onTestFinished, vi } from 'vitest'
import { MockAdapter, maxTokensResponse, textResponse, toolCallResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import * as Qingclaw from '../src/index.ts'

const review = 'word_layout_review'
const input = 'draft.docx'
const pages = [1, 3]
const finding = 'The signature overlaps the footer.'
const high = brandString<ReasoningEffortId>('high')

class VisionAdapter extends MockAdapter {
  override async resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return { ...await super.resolveModel(provider, model), inputModalities: ['text', 'image'] }
  }
}

type Script = ConstructorParameters<typeof MockAdapter>[0]

function setup(args: object, ...responses: Script) {
  return mount(args, responses)
}

async function mount(args: object, responses: Script, { bundleFirst = true, effort = high, supportLow = true, defaults = true } = {}) {
  const ctx = new Context()
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'qingclaw-layout-')))
  onTestFinished(async () => {
    await ctx.fiber.dispose()
    await rm(cwd, { recursive: true, force: true })
  })
  await writeFile(join(cwd, input), 'fixture document')
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: true, systemPrompt: { includeRuntimeContext: false } })
  const loop = await mountAgentLoopTestHarness(ctx)
  await ctx.plugin(LocalAttachments, { dshHome: cwd })
  await ctx.plugin(ImageOffload)
  await ctx.plugin(SubagentRuntime)
  await ctx.plugin(SubagentSpawn, { providerName: 'spawn' })
  await ctx.plugin(ToolSubagent, { provider: 'spawn' })
  await ctx.plugin(SkillRegistry)
  await ctx.plugin(SkillOffice)
  await ctx.plugin(ToolSkill)
  const first = await readFile(new URL('../../../llm/llm-deepseek/tests/fixtures/red.png', import.meta.url))
  const third = await readFile(new URL('../../../llm/llm-pi-ai/tests/fixtures/qr-code.png', import.meta.url))
  const renderImages = vi.fn<Context['officeKit']['renderImages']>(async () => ({
    renderer: 'libreoffice', dpi: 117, pageCount: 5, missingFonts: [],
    images: [{ page: 1, width: 1, height: 1, png: first }, { page: 3, width: 256, height: 256, png: third }],
  }))
  const kit: Pick<Context['officeKit'], 'renderImages' | 'outputDirectory'> = { renderImages, outputDirectory: cwd }
  ctx.provide('officeKit', kit as Context['officeKit'])
  if (!bundleFirst) await ctx.plugin(ToolDocument)
  const bundle = await ctx.plugin(Qingclaw)
  if (bundleFirst) await ctx.plugin(ToolDocument)
  const starts: SubagentRunInfo[] = []
  ctx.on('subagent/start', (info) => { starts.push(info) })
  const efforts = [{ id: high, name: 'High' }, { id: brandString<ReasoningEffortId>('off'), name: 'Off' }]
  if (supportLow) efforts.push({ id: brandString<ReasoningEffortId>('low'), name: 'Low' })
  const adapter = new VisionAdapter([
    textResponse('Private parent history.'),
    toolCallResponse('load', 'skill', { name: 'office' }),
    toolCallResponse('layout', review, args),
    ...responses,
  ], defaults ? { efforts, defaultEffort: high } : undefined, defaults ? 8192 : undefined)
  ctx.llm.registerAdapter(['mock'], adapter)
  const parent = await loop.create(brandString<SessionId>('parent'), { provider: 'mock', model: 'vision', ...defaults && { reasoningEffort: effort } }, { cwd })
  const run = async (expected: 'completed' | 'aborted' = 'completed', request = 'Inspect the selected pages.') => {
    for (const text of ['Keep this case private.', request]) {
      parent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] }))
      await parent.whenIdle()
    }
    const events = parent.session.snapshotEvents()
    expect(events.findLast(event => event.type === 'turn/end')?.data.reason.kind).toBe(expected)
    return events.findLast(event => event.type === 'tool/result')?.data.message
  }
  return { ctx, adapter, parent, renderImages, starts, run, bundle }
}

it('sends only the selected pages to a tool-free spawn and returns text to the parent', async () => {
  const { ctx, adapter, parent, renderImages, starts, run, bundle } = await setup({ input, pages }, textResponse(finding), textResponse('Done'))
  const result = await run()
  expect(result?.isError, JSON.stringify(result?.content)).toBe(false)
  expect(adapter.requests[1]?.tools?.map(tool => tool.name)).not.toContain(review)
  expect(adapter.requests[2]?.tools?.map(tool => tool.name)).toEqual(expect.arrayContaining([review, 'office_read']))
  expect(renderImages).toHaveBeenCalledOnce()
  expect(renderImages.mock.calls[0]?.[0]).toMatchObject({ pages, dpi: 96 })
  expect(starts).toHaveLength(1)
  expect(starts[0]).toMatchObject({ provider: 'spawn', local: true, parentSessionId: parent.id })
  const child = adapter.requests[3]!
  expect(child).toMatchObject({ sessionId: starts[0]?.id, reasoningEffort: 'low', maxTokens: 1024 })
  expect(child.tools ?? []).toEqual([])
  expect(JSON.stringify(child.messages)).not.toContain('Private parent history.')
  expect(JSON.stringify(child.messages)).not.toContain('Keep this case private.')
  expect(JSON.stringify(child.messages)).not.toContain(input)
  const task = child.messages.filter(message => message.source?.kind === 'agent-message')
  expect(task).toHaveLength(1)
  expect(task[0]?.content).toMatchObject([
    { type: 'text' }, { type: 'text' },
    { type: 'text', text: 'Page 1' }, { type: 'image', attachment: { width: 1 } },
    { type: 'text', text: 'Page 3' }, { type: 'image', attachment: { width: 256 } },
  ])
  const instruction = task[0]?.content[1]
  expect(instruction?.type === 'text' && instruction.text).toMatch(/^Review only/u)
  const final = adapter.requests[4]!
  expect(final).toMatchObject({ sessionId: parent.id, reasoningEffort: 'high', maxTokens: 8192 })
  expect(JSON.stringify(final.messages)).toContain(finding)
  expect(final.messages.flatMap(message => message.content).some(block => block.type === 'image')).toBe(false)
  expect(result?.content.every(block => block.type === 'text')).toBe(true)
  const report = JSON.stringify(result?.content)
  for (const piece of [finding, 'Page 1:', 'Page 3:', '117 DPI']) expect(report).toContain(piece)
  expect(ctx.agents.list()).toEqual([parent])
  expect(ctx.tools.get(review, parent)?.presentCall?.({ input, pages })).toMatchObject({
    card: 'generic', title: 'Review layout draft.docx', kind: 'read', locations: [{ path: input }],
  })
  await bundle.dispose()
  expect(ctx.tools.getRegistration(review, parent)).toBeUndefined()
})

it('honors a render guard before accessing Office or starting a reviewer', async () => {
  const { ctx, adapter, renderImages, starts, run } = await setup({ input, pages }, textResponse('Denied'))
  ctx.tools.guard(exec => exec.name === 'document_render' ? 'Rendering denied' : undefined)
  const result = await run()
  expect(result?.isError).toBe(true)
  expect(JSON.stringify(result?.content)).toContain('Rendering denied')
  expect(renderImages).not.toHaveBeenCalled()
  expect(starts).toEqual([])
  expect(adapter.requests).toHaveLength(4)
})

it('propagates rejected render approval without rendering or delegating', async () => {
  const { ctx, parent, renderImages, starts, run } = await setup({ input, pages }, textResponse('Denied'))
  const request = vi.fn<Context['approval']['request']>(async () => 'rejected')
  const approval: Pick<Context['approval'], 'request'> = { request }
  ctx.provide('approval', approval as Context['approval'])
  ctx.on('tools/pre-execute', async (exec, next) => {
    if (exec.name === 'document_render') return { kind: 'ask' as const }
    return next()
  })
  const result = await run()
  expect(request).toHaveBeenCalledOnce()
  expect(request.mock.calls[0]?.[0].agent).toBe(parent)
  expect(request.mock.calls[0]?.[0].toolName).toBe('document_render')
  expect(result?.isError).toBe(true)
  expect(result?.content[0]).toMatchObject({ text: 'Error: the user rejected tool "document_render"' })
  expect(renderImages).not.toHaveBeenCalled()
  expect(starts).toEqual([])
})

it.each(['document_render', 'subagent'])('withholds review when %s is restricted', async (name) => {
  const { adapter, parent, renderImages, starts, run } = await setup({ input, pages }, textResponse('Unavailable'))
  parent.ctx.tools.restrict({ deny: [name] })
  expect((await run())?.isError).toBe(true)
  expect(adapter.requests[2]?.tools?.map(tool => tool.name)).not.toContain(review)
  expect(renderImages).not.toHaveBeenCalled()
  expect(starts).toEqual([])
})

it.each([
  { input: 'x.pdf', pages }, { input, pages: [] }, { input, pages: [0] },
  { input, pages: [1, 1] }, { input, pages: [1, 2, 3, 4, 5] }, { input, pages, extra: true },
])('rejects invalid review arguments %j before rendering', async (args) => {
  const { renderImages, starts, run } = await setup(args, textResponse('Invalid request'))
  expect((await run())?.isError).toBe(true)
  expect(renderImages).not.toHaveBeenCalled()
  expect(starts).toEqual([])
})

it.each([
  { pages: [1, 2], reason: 'did not identify' },
  { pages: [1, 2, 3], reason: 'an image for each' },
])('refuses a renderer response that does not cover $pages', async ({ pages: requested, reason }) => {
  const { renderImages, starts, run } = await setup({ input, pages: requested }, textResponse('Unavailable'))
  const result = await run()
  expect(renderImages).toHaveBeenCalledOnce()
  expect(result?.isError).toBe(true)
  expect(JSON.stringify(result?.content)).toContain(reason)
  expect(starts).toEqual([])
})

it('does not present a truncated child answer as a completed review', async () => {
  const { ctx, parent, starts, run } = await setup({ input, pages }, maxTokensResponse(finding), textResponse('Incomplete'))
  const result = await run()
  expect(starts).toHaveLength(1)
  expect(result?.isError).toBe(true)
  expect(JSON.stringify(result?.content)).toContain('Layout review did not complete')
  expect(JSON.stringify(result?.content)).not.toContain(finding)
  expect(ctx.agents.list()).toEqual([parent])
})

it('releases the live reviewer when the parent is cancelled during a child response', async () => {
  const { ctx, parent, starts, run } = await setup({ input, pages }, 'hang')
  ctx.on('agent/assistant-stream', ({ agent, frame }) => {
    if (agent !== parent && frame.type === 'chunk') parent.cancel({ kind: 'user' })
  })
  await run('aborted')
  expect(starts).toHaveLength(1)
  expect(ctx.agents.list()).toEqual([parent])
})

it.each([
  { bundleFirst: false, effort: high, supportLow: true, expected: 'low' },
  { bundleFirst: true, effort: high, supportLow: false, expected: 'high' },
  { bundleFirst: true, effort: brandString<ReasoningEffortId>('off'), supportLow: true, expected: 'off' },
])('respects reasoning capabilities and settings with either plugin order %j', async (options) => {
  const { adapter, run } = await mount({ input, pages }, [textResponse(finding), textResponse('Done')], options)
  expect((await run())?.isError).toBe(false)
  expect(adapter.requests[3]?.reasoningEffort).toBe(options.expected)
  expect(adapter.requests[4]?.reasoningEffort).toBe(options.effort)
})

it('avoids sending pages to a newly selected model during a render', async () => {
  const { ctx, parent, renderImages, starts, run } = await setup({ input, pages })
  const other = new VisionAdapter([textResponse('Model switched')])
  ctx.llm.registerAdapter(['other'], other)
  const render = renderImages.getMockImplementation()!
  renderImages.mockImplementationOnce(async (request) => {
    parent.model.select({ provider: 'other', model: 'other-vision' })
    return render(request)
  })
  const result = await run()
  expect(result?.isError).toBe(true)
  expect(JSON.stringify(result?.content)).toContain('model changed')
  expect(starts).toHaveLength(0)
  expect(other.requests).toHaveLength(1)
  expect(other.requests[0]?.messages.flatMap(message => message.content).some(block => block.type === 'image')).toBe(false)
})

it('reuses only a matching successful review and allows a fresh opinion', async () => {
  const { renderImages, starts, parent, run } = await setup({ input, pages }, textResponse(finding),
    toolCallResponse('again', review, { input, pages }), toolCallResponse('fresh', review, { input, pages, fresh: true }),
    textResponse('Second opinion'), textResponse('Done'))
  const result = await run()
  expect(result?.isError).toBe(false)
  expect(JSON.stringify(result?.content)).toContain('Second opinion')
  expect(renderImages).toHaveBeenCalledTimes(3)
  expect(starts).toHaveLength(2)
  const reused = parent.session.snapshotEvents().filter(event => event.type === 'tool/result').at(-2)?.data.message
  expect(JSON.stringify(reused?.content)).toContain('Reused the previous review')
})

it('checks updated pixels even when the path and page labels stay the same', async () => {
  const { renderImages, starts, run } = await setup({ input, pages }, textResponse(finding),
    toolCallResponse('again', review, { input, pages }), textResponse('Updated pages'), textResponse('Done'))
  const render = renderImages.getMockImplementation()!
  renderImages.mockImplementationOnce(render).mockImplementationOnce(async (request) => {
    const output = await render(request)
    const [first, third] = output.images
    return { ...output, images: [{ ...first!, png: third!.png }, third!] }
  })
  const result = await run()
  expect(JSON.stringify(result?.content)).toContain('Updated pages')
  expect(starts).toHaveLength(2)
})

it('rechecks render permission before reuse', async () => {
  const { ctx, renderImages, starts, run } = await setup({ input, pages }, textResponse(finding),
    toolCallResponse('again', review, { input, pages }), textResponse('Denied'))
  ctx.tools.guard(exec => exec.name === 'document_render' && starts.length ? 'Read access revoked' : undefined)
  const result = await run()
  expect(result?.isError).toBe(true)
  expect(JSON.stringify(result?.content)).toContain('Read access revoked')
  expect(renderImages).toHaveBeenCalledOnce()
  expect(starts).toHaveLength(1)
})

it('rejects incomplete reviews when a page exceeds the image budget', async () => {
  const overBudget = () => { throw new LlmError('Too many images', IMAGE_OFFLOAD_REQUIRED_CODE, { offloadImages: 1 }) }
  const { adapter, starts, run } = await setup({ input, pages }, overBudget, textResponse('Unchecked'), textResponse('Done'))
  const result = await run()
  expect(result?.isError).toBe(true)
  expect(JSON.stringify(result?.content)).toContain('Retry fewer pages')
  expect(starts).toHaveLength(1)
  expect(adapter.requests.filter(call => call.sessionId === starts[0]?.id)).toHaveLength(1)
})

it('ends a review on an invented tool call, without another child request', async () => {
  const { ctx, parent, adapter, starts, run } = await setup({ input, pages },
    toolCallResponse('unexpected', 'read_image', { path: 'anything.png' }), textResponse('Done'))
  let outer: ToolExecution | undefined
  let denial: string | undefined
  ctx.on('tools/pre-execute', async (exec, next) => {
    if (exec.name === review) outer = exec
    return next()
  })
  ctx.on('agent/created', ({ agent }) => {
    if (agent !== parent && outer) denial = ctx.tools.checkGuards({ ...outer, agent })?.reason
  })
  const result = await run()
  expect(denial).toContain('read-only')
  expect(result?.isError).toBe(true)
  expect(adapter.requests.filter(call => call.sessionId === starts[0]?.id)).toHaveLength(1)
  expect(ctx.agents.list()).toEqual([parent])
})

it('leaves provider failures to the usual error policy', async () => {
  const { ctx, starts, run } = await setup({ input, pages },
    () => { throw new LlmError('Unavailable', 'AUTH') }, textResponse('Unchecked'))
  const policy = vi.fn()
  ctx.on('agent/request-finish', async ({ reason }, next) => {
    if (reason.kind !== 'error' && reason.kind !== 'aborted') return next()
    const { failure } = reason
    policy(failure.code)
    return next()
  })
  expect((await run())?.isError).toBe(true)
  expect(policy).toHaveBeenCalledWith('AUTH')
  expect(starts).toHaveLength(1)
})

it('supports a vision route without reasoning or output defaults', async () => {
  const { ctx, adapter, run } = await mount({ input, pages }, [textResponse(finding), textResponse('Done')], { defaults: false })
  vi.spyOn(ctx.subagents, 'resolveMaxDepth').mockReturnValue(undefined)
  const result = await run()
  expect(result?.isError, JSON.stringify(result?.content)).toBe(false)
  expect(adapter.requests[3]?.maxTokens).toBe(1024)
  expect(adapter.requests[3]?.reasoningEffort).toBeUndefined()
})

it('rejects a render result stripped of its page labels', async () => {
  const { ctx, starts, run } = await setup({ input, pages }, textResponse('Unchecked'))
  ctx.on('tools/post-execute', async (exec, result, next): Promise<PostToolDecision> => {
    if (exec.name !== 'document_render') return next()
    return { kind: 'accept', content: result.content.filter(block => block.type === 'image') }
  })
  const result = await run()
  expect(result?.isError).toBe(true)
  expect(JSON.stringify(result?.content)).toContain('did not identify')
  expect(starts).toHaveLength(0)
})

it('propagates a nested renderer stop and its deferred context', async () => {
  const { ctx, parent, starts, run } = await setup({ input, pages }, textResponse('Done'))
  ctx.on('tools/execute', async (exec, next) => {
    if (exec.name === 'document_render') (exec as ToolRunContext).concludeTurn()
    return next()
  })
  ctx.on('tools/post-execute', async (exec, _result, next): Promise<PostToolDecision> => {
    if (exec.name !== 'document_render') return next()
    return { kind: 'accept', additionalContexts: [createUserMessage({
      source: { kind: 'qingclaw-followup', form: 'instructions' }, content: [{ type: 'text', text: 'Renderer stopped' }],
    })] }
  })
  const result = await run()
  expect(JSON.stringify(result?.content)).toContain('No pages were checked')
  expect(JSON.stringify(parent.session.snapshotEvents().filter(event => event.type === 'user/message'))).toContain('Renderer stopped')
  expect(starts).toHaveLength(0)
})

it('rejects direct requests without a session, a declared renderer or a current route', async () => {
  const { ctx, parent, starts, renderImages, run } = await setup({ input, pages }, textResponse(finding), textResponse('Done'))
  const request = {
    signal: new AbortController().signal,
    calls: [{ type: 'tool-call' as const, name: review, id: ToolCallId('direct'), arguments: JSON.stringify({ input, pages }) }],
  }
  expect((await ctx.tools.execute(request)).results[0]?.result).toMatchObject({
    isError: true, error: { message: 'Use document_render for direct inspection.' },
  })
  expect((await run())?.isError).toBe(false)
  const toolStep = ToolStep.capture({ getAll: () => [ctx.tools.get(review, parent)!] }, parent)
  const stale = await ctx.tools.execute({ ...request, agent: parent, toolStep })
  expect(stale.results[0]?.result.isError).toBe(true)
  expect(renderImages).toHaveBeenCalledOnce()
  const render = renderImages.getMockImplementation()!
  renderImages.mockImplementationOnce(async (spec) => {
    vi.spyOn(parent.session, 'requestHeader').mockReturnValueOnce(undefined)
    return render(spec)
  })
  const missing = await ctx.tools.execute({ ...request, agent: parent })
  expect(missing.results[0]?.result).toMatchObject({ isError: true, error: { message: 'The review model is unavailable.' } })
  expect(starts).toHaveLength(1)
})

it('expires the last matching review after two minutes', async () => {
  const { renderImages, starts, run } = await setup({ input, pages }, textResponse(finding),
    toolCallResponse('again', review, { input, pages }), textResponse('Later view'), textResponse('Done'))
  const render = renderImages.getMockImplementation()!
  renderImages.mockImplementationOnce(render).mockImplementationOnce(async (request) => {
    const now = performance.now.bind(performance)
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now() + 120_001)
    onTestFinished(() => { clock.mockRestore() })
    return render(request)
  })
  const result = await run()
  expect(JSON.stringify(result?.content)).toContain('Later view')
  expect(starts).toHaveLength(2)
})

it('avoids both rendering and a child model request for normal Word formatting', async () => {
  const { ctx, renderImages, starts, run } = await setup({ input, pages }, textResponse('Verified text.'))
  await ctx.plugin(ToolFs, { documentPreviews: true })
  const result = await run('completed', '请把 draft.docx 字体调大并检查排版')
  expect(JSON.stringify(result)).toContain('不要截图或渲染页面')
  expect(renderImages).not.toHaveBeenCalled()
  expect(starts).toEqual([])
})
