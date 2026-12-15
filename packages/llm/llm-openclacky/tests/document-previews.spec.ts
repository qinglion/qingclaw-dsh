/** Exercise the three actual request serializers. No request leaves the process. */
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { BlockAssembler, LlmRuntime, ToolCallId, createAssistantMessage, createToolResultMessage, createUserMessage, type ImageBlock, type RequestMessage } from '@deepseek-ai/dsh-llm'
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

it.each(['auto', 'abs-gpt-6-sol', 'abs-claude-fable-5'])('%s sends document pixels through retries then a handle', async (model) => {
  const { ctx, requests, page, bytes } = await fixture()
  vi.stubEnv('OPENCLACKY_API_KEY', 'fake-key')
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(OpenClacky, { baseURL })
  const source = { provider, model }
  const messages: RequestMessage[] = [
    ask, createAssistantMessage({ source, content: [call] }),
    createToolResultMessage({ callId: call.id, content: [label, page], isError: false }),
  ]
  const run = async () => {
    const assembler = new BlockAssembler()
    for await (const chunk of ctx.llm.stream({ ...source, messages })) assembler.push(chunk)
    expect(assembler.finish).toMatchObject({ kind: 'error', failure: { status: 400 } })
  }
  await run()
  await run()
  messages.push(createAssistantMessage({ source, content: [label] }), ask)
  await run()
  expect(requests.map(request => request.includes(bytes))).toEqual([true, true, false])
  for (const request of requests) {
    expect(request).toContain('Page 1')
    expect(request).toContain('render_abc')
  }
  expect(requests[2]).toContain('image omitted')
  expect(requests[2]).toContain(page.attachment.attachmentId)
  expect(messages[2]?.content).toEqual([label, page])
})

it('Converse does not read offloaded, failed or unrelated tool images or send images to text-only models', async () => {
  const { requests, page } = await fixture()
  const model = 'abs-claude-fable-5'
  const source = { provider, model }
  const images = vi.fn(() => ({ format: 'png', bytes: 'sensitive' }))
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
  for (const [target, name, isError, offloaded] of [
    [model, 'document_render', false, false],
    ['abs-claude-unknown', 'document_render', false, false],
    ['abs-claude-opus-5', 'screenshot', false, false],
    ['abs-claude-opus-5', 'document_render', true, false],
    ['abs-claude-opus-5', 'document_render', false, true],
  ] as const) {
    const messages = [
      ask, createAssistantMessage({ source, content: [{ ...call, name }] }),
      createToolResultMessage({ callId: call.id, content: [label, offloaded ? { ...page, offloaded } : page], isError }),
    ]
    await expect(adapter.stream({ provider, model: target, messages }).next()).rejects.toThrow('HTTP 400')
  }
  expect(requests).toHaveLength(5)
  expect(images).not.toHaveBeenCalled()
})
