import { Context } from '@deepseek-ai/cordis'
import { LlmRuntime } from '@deepseek-ai/dsh-llm'
import { expect, it, onTestFinished, vi } from 'vitest'
import * as OpenClacky from '../src/index.ts'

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
    'auto',
    'abs-claude-fable-5-2', 'abs-claude-fable-5-1', 'abs-claude-fable-5',
    'abs-claude-opus-5-5', 'abs-claude-opus-5', 'abs-claude-opus-4-8',
    'abs-claude-sonnet-5-5', 'abs-claude-sonnet-5', 'abs-claude-haiku-5-5',
    'oc-gpt-6.3-astra', 'oc-gpt-6.2-astra', 'oc-gpt-6.2-sol', 'oc-gpt-6-luna',
    'or-gemini-4-hydrogen', 'or-gemini-4-argon', 'or-gemini-3-1-pro', 'or-gemini-3-8-flash',
    'abs-gpt-6.3-astra', 'abs-gpt-6.2-astra', 'abs-gpt-6.2-sol', 'abs-gpt-6-luna',
  ])
  expect(new Set(models.map(model => model.name)).size).toBe(models.length)
})

it('keeps the original capabilities of saved models hidden from the picker', async () => {
  const llm = await provider('fixture-key')
  for (const id of ['dsk-deepseek-v4.1-flash', 'oc-kimi-k3', 'abs-claude-haiku-4-5', 'abs-gpt-5.6-luna']) {
    expect(await llm.resolveModelInfo('openclacky', id)).toMatchObject({ id, inputModalities: ['text', 'image'] })
  }
  expect(await llm.resolveModelInfo('openclacky', 'oc-glm-5.3')).toMatchObject({ name: 'GLM 5.3', inputModalities: ['text'] })
})
