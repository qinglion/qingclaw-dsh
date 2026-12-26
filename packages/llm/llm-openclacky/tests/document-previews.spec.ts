/** Exercise the three actual request serializers. No request leaves the process. */
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { BlockAssembler, LlmRuntime, ToolCallId, createAssistantMessage, createToolResultMessage, createUserMessage, type ImageBlock, type RequestMessage, type ToolSchema } from '@deepseek-ai/dsh-llm'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import LocalAttachments from '../../../attachment/attachment-local/src/index.ts'
import FsLocal from '../../../fs/fs-local/src/index.ts'
import { ConverseAdapter } from '../src/converse.ts'
import * as OpenClacky from '../src/index.ts'

const baseURL = 'https://openclacky.invalid'
const provider = 'openclacky'
const ask = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Read this' }] })
const call = { type: 'tool-call' as const, id: ToolCallId('render_abc'), name: 'document_render', arguments: '{"input":"brief.pdf"}' }
const label = { type: 'text' as const, text: 'Page 1' }
const readImage = { type: 'tool-call' as const, id: ToolCallId('read_shot'), name: 'read_image', arguments: '{"file_path":"/tmp/shot.png"}' }
const tools = [readImage.name, 'read'].map(name => ({
  name, description: 'Read a file', parameters: { type: 'object', properties: { file_path: { type: 'string' } }, required: ['file_path'] },
}))

function imageLabel(path: string, page: ImageBlock) {
  const { mediaType, width, height, bytes } = page.attachment
  return { type: 'text' as const, text: `<path>${path}</path>\n<type>image</type>\n<content>\n${mediaType} image, ${width}x${height} px, ${bytes} bytes\n</content>` }
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

async function fixture() {
  const ctx = new Context()
  const home = await mkdtemp(join(tmpdir(), 'openclacky-previews-'))
  onTestFinished(async () => {
    await ctx.fiber.dispose()
    await rm(home, { recursive: true, force: true })
  })
  const requests: string[] = []
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    requests.push(await new Request(input, init).text())
    return Response.json({ error: { message: 'test rejection' } }, { status: 400 })
  })
  await ctx.plugin(FsLocal)
  await ctx.plugin(LocalAttachments, { dshHome: home })
  const data = await readFile(new URL('../../llm-deepseek/tests/fixtures/red.png', import.meta.url))
  const attachment = await ctx.attachments.saveImage({ data, mediaType: 'image/png' })
  const page: ImageBlock = { type: 'image', attachment }
  return { ctx, requests, page, bytes: data.toString('base64') }
}

async function route(model: string) {
  const setup = await fixture()
  const { ctx } = setup
  vi.stubEnv('OPENCLACKY_API_KEY', 'fake-key')
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(OpenClacky, { baseURL })
  const source = { provider, model }
  const run = async (messages: RequestMessage[], activeTools: ToolSchema[] = []) => {
    const assembler = new BlockAssembler()
    for await (const chunk of ctx.llm.stream({ ...source, messages, tools: activeTools })) assembler.push(chunk)
    expect(assembler.finish).toMatchObject({ kind: 'error', failure: { status: 400 } })
  }
  return { ...setup, source, run }
}

it.each([
  ['oc-gpt-6.3-astra', 'messages'],
  ['abs-gpt-6.3-astra', 'input'],
])('%s sends tool requests in its own wire format', async (model, field) => {
  const { requests, run } = await route(model)
  await run([ask], tools)
  expect(requests).toHaveLength(1)
  const body: unknown = JSON.parse(requests[0]!)
  expect(body).toMatchObject({ model })
  expect(body).toHaveProperty(field, expect.any(Array))
  expect(body).toHaveProperty('tools.length', tools.length)
})

it('prices only the active pi-ai protocol and leaves Converse on the neutral estimate', async () => {
  const { ctx, requests, page } = await route('or-gemini-3-8-flash')
  const images = [page, { ...page, offloaded: true as const }]
  const price = (model: string) => ctx.llm.imageRequestPricing(provider, model)?.priceImages(images).map(p => p.visualTokens)
  expect(price('or-gemini-3-8-flash')).toEqual([1372, 0])
  expect(price('abs-gpt-6.2-sol')).toEqual([1372, 0])
  expect(price('oc-gpt-6.3-astra')).toEqual([1372, 0])
  expect(price('abs-claude-fable-5')).toBeUndefined()
  expect(price('abs-gpt-unknown')).toBeUndefined()
  expect(requests).toHaveLength(0)
})

it.each(['or-gemini-3-8-flash', 'abs-gpt-6.2-sol', 'abs-claude-fable-5'])('%s sends document pixels through retries then a handle', async (model) => {
  const { requests, page, bytes, source, run } = await route(model)
  const messages: RequestMessage[] = [
    ask, createAssistantMessage({ source, content: [call] }),
    createToolResultMessage({ callId: call.id, content: [label, page], isError: false }),
  ]
  await run(messages)
  await run(messages)
  messages.push(createAssistantMessage({ source, content: [label] }), ask)
  await run(messages)
  expect(requests.map(request => request.includes(bytes))).toEqual([true, true, false])
  for (const request of requests) {
    expect(request).toContain('Page 1')
    expect(request).toContain('render_abc')
  }
  expect(requests[2]).toContain('image omitted')
  expect(requests[2]).toContain(page.attachment.attachmentId)
  expect(messages[2]?.content).toEqual([label, page])
})

it.each(['or-gemini-3-8-flash', 'abs-gpt-6.2-sol'])('%s sends a temporary image through retries and on explicit reread', async (model) => {
  const { requests, page, bytes, source, run } = await route(model)
  const shot = imageLabel('/tmp/shot.png', page)
  const messages: RequestMessage[] = [
    ask, createAssistantMessage({ source, content: [readImage] }),
    createToolResultMessage({ callId: readImage.id, content: [shot, page], isError: false }),
  ]
  await run(messages, tools)
  await run(messages, tools)
  const read = { ...readImage, id: ToolCallId('read_notes'), name: 'read', arguments: '{"file_path":"notes.txt"}' }
  messages.push(createAssistantMessage({ source, content: [read] }),
    createToolResultMessage({ callId: read.id, content: [label], isError: false }))
  await run(messages, tools)
  const again = { ...readImage, id: ToolCallId('read_again') }
  messages.push(createAssistantMessage({ source, content: [again] }),
    createToolResultMessage({ callId: again.id, content: [shot, page], isError: false }))
  await run(messages, tools)
  expect(requests.map(request => request.split(bytes).length - 1)).toEqual([1, 1, 0, 1])
  expect(requests[2]).toContain('<path>/tmp/shot.png</path>')
  expect(requests[2]).toContain(page.attachment.attachmentId)
  expect(requests[2]).toContain('Normalized copy (read-only')
  expect(requests[3]).toContain('read_again')
  expect(messages[2]?.content).toEqual([shot, page])
})

it.each(['or-gemini-3-8-flash', 'abs-gpt-6.2-sol'])('%s keeps uploads, non-temporary reads and failed or unmappable image results', async (model) => {
  const { ctx, requests, page, bytes, source, run } = await route(model)
  const completed = (path: string, isError: boolean): RequestMessage[] => [
    ask, createAssistantMessage({ source, content: [{ ...readImage, arguments: JSON.stringify({ file_path: path }) }] }),
    createToolResultMessage({ callId: readImage.id, content: [imageLabel(path, page), page], isError }),
    createAssistantMessage({ source, content: [label] }), ask,
  ]
  await run([createUserMessage({ source: { kind: 'user' }, content: [page] }), createAssistantMessage({ source, content: [label] }), ask], tools)
  await run(completed('/workspace/shot.png', false), tools)
  await run(completed('/tmp/shot.png', true), tools)
  vi.spyOn(ctx.fs, 'processPathFromHostPath').mockReturnValue(undefined)
  await run(completed('/tmp/shot.png', false), tools)
  expect(requests.map(request => request.includes(bytes))).toEqual([true, true, true, true])
})

it('Converse does not read offloaded, failed or unrelated tool images or send images to text-only models', async () => {
  const { requests, page } = await fixture()
  const model = 'abs-claude-fable-5'
  const source = { provider, model }
  const images = vi.fn(() => ({ format: 'png', bytes: 'sensitive' }))
  const shot = imageLabel('/tmp/shot.png', page)
  const adapter = new ConverseAdapter({
    options: () => ({
      provider, baseURL, timeoutMs: 1_000, images,
      models: [
        { id: model, name: model, input: ['text'], contextWindow: 10000, maxTokens: 1000 },
        { id: 'abs-claude-opus-5', name: 'Opus', input: ['text', 'image'], contextWindow: 10000, maxTokens: 1000 },
      ],
    }),
    resolveApiKey: async () => 'test',
  })
  for (const [target, tool, isError, offloaded] of [
    [model, call, false, false],
    ['abs-claude-unknown', call, false, false],
    ['abs-claude-opus-5', { ...call, name: 'screenshot' }, false, false],
    ['abs-claude-opus-5', readImage, false, false],
    ['abs-claude-opus-5', call, true, false],
    ['abs-claude-opus-5', call, false, true],
  ] as const) {
    const item = tool === readImage ? shot : label
    const messages = [
      ask, createAssistantMessage({ source, content: [tool] }),
      createToolResultMessage({ callId: tool.id, content: [item, offloaded ? { ...page, offloaded } : page], isError }),
    ]
    await expect(adapter.stream({ provider, model: target, messages }).next()).rejects.toThrow('HTTP 400')
  }
  expect(requests).toHaveLength(6)
  expect(images).not.toHaveBeenCalled()
})
