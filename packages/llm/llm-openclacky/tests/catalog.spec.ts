import { Context } from '@deepseek-ai/cordis'
import { LlmRuntime, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { expect, it, onTestFinished, vi } from 'vitest'
import * as OpenClacky from '../src/index.ts'
import { OpenclackyAdapter } from '../src/adapter.ts'

async function provider(key?: string) {
  const ctx = new Context()
  vi.stubEnv('OPENCLACKY_API_KEY', key)
  onTestFinished(() => { vi.unstubAllEnvs() })
  onTestFinished(async () => { await ctx.fiber.dispose() })
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(OpenClacky, { baseURL: 'https://openclacky.invalid' })
  return ctx.llm
}

it('keeps the OpenClacky picker empty until a key is configured', async () => {
  const llm = await provider()
  expect(await llm.listModels('openclacky')).toEqual([])
})

it('lists the curated OpenClacky preset in upstream order with distinct route labels', async () => {
  const llm = await provider('fixture-key')
  const models = await llm.listModels('openclacky')
  expect(models.map(model => model.id)).toEqual([
    'abs-claude-fable-5-2', 'abs-claude-fable-5-1', 'abs-claude-fable-5',
    'abs-claude-opus-5-5', 'abs-claude-opus-5', 'abs-claude-opus-4-8',
    'abs-claude-sonnet-5-5', 'abs-claude-sonnet-5', 'abs-claude-haiku-5-5',
    'oc-gpt-6.3-astra', 'oc-gpt-6.2-astra', 'oc-gpt-6.2-sol', 'oc-gpt-6-luna',
    'or-gemini-4-hydrogen', 'or-gemini-4-argon', 'or-gemini-3-1-pro', 'or-gemini-3-8-flash',
    'abs-gpt-6.3-astra', 'abs-gpt-6.2-astra', 'abs-gpt-6.2-sol', 'abs-gpt-6-luna',
  ])
  expect(new Set(models.map(model => model.name)).size).toBe(models.length)
})

it('rejects stale selections before any request can leave the client', async () => {
  const llm = await provider('fixture-key')
  const resolve = vi.spyOn(OpenclackyAdapter.prototype, 'resolveModel')
  onTestFinished(() => { resolve.mockRestore() })
  const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected request'))
  onTestFinished(() => { fetch.mockRestore() })
  for (const model of ['auto', 'abs-claude-removed', 'abs-gpt-removed', 'oc-removed']) {
    await expect(llm.resolveModelInfo('openclacky', model)).rejects.toMatchObject({ code: 'UNKNOWN_MODEL' })
    expect(resolve.mock.results.at(-1)?.value).toBeInstanceOf(Promise)
    const chunks: StreamChunk[] = []
    for await (const chunk of llm.stream({ provider: 'openclacky', model, messages: [] })) chunks.push(chunk)
    expect(chunks).toMatchObject([{ type: 'finish', reason: { kind: 'error', failure: { code: 'UNKNOWN_MODEL' } } }])
  }
  expect(fetch).not.toHaveBeenCalled()
})
