import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { bindScopeParent, createScope, type Scope } from '@deepseek-ai/dsh-scope'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { apply as applyNativeRegistry } from '@deepseek-ai/dsh-tool-registry-native'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { apply, applyQingclawWebPolicy, qingclawSearchAvailable, restrictQingClawWebSearch } from '../src/index.ts'

const contexts: Context[] = []

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
})

function tool(name: string): ToolDefinition {
  return {
    name,
    description: name,
    parameters: { type: 'object', properties: {} },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value as string }],
    },
    execute: () => Promise.resolve(name),
  }
}

async function runtime(): Promise<Context> {
  const ctx = new Context()
  contexts.push(ctx)
  await mountAgentLoopTestDependencies(ctx)
  return ctx
}

async function scoped(ctx: Context, key: object): Promise<Scope> {
  let scope: Scope | undefined
  await ctx.plugin(Object.assign((inner: Context) => { scope = createScope(inner, key) }, {
    inject: ['tools', 'systemPrompt'],
  }))
  if (scope === undefined) throw new Error('Scope plugin did not activate')
  return scope
}

async function presetAgent(ctx: Context, withWeb: boolean): Promise<{ agent: Scope; key: object }> {
  const presetKey = {}
  const preset = await scoped(ctx, presetKey)
  if (withWeb) {
    preset.ctx.tools.register(tool('web_search'))
    preset.ctx.tools.register(tool('web_fetch'))
  }
  const key = {}
  bindScopeParent(key, presetKey)
  return { agent: await scoped(ctx, key), key }
}

describe('QingClaw Web policy', () => {
  it.each(['native', 'saved'])('isolates Chat tools after late registration (%s preset)', async (presetType) => {
    const ctx = await runtime()
    const presetKey = {}
    const preset = await scoped(ctx, presetKey)
    const key = {}
    bindScopeParent(key, presetKey)
    const { key: standard } = await presetAgent(ctx, true)
    ctx.tools.register(tool('rename_current_session'))
    if (presetType === 'native') applyNativeRegistry(preset.ctx, { allow: ['web_search', 'web_fetch'] })
    else apply(preset.ctx, { chatToolsOnly: true })
    preset.ctx.tools.register(tool('web_search'))
    preset.ctx.tools.register(tool('web_fetch'))
    const agent = await scoped(ctx, key)
    for (const name of [
      'image_generate', 'audio_generate', 'video_generate', 'media_get', 'video_get', 'media_capabilities', 'parse_document', 'transcribe_audio',
    ]) ctx.tools.register(tool(name))
    expect(ctx.tools.getAll(key).map(schema => schema.name).sort()).toEqual(['web_fetch', 'web_search'])
    expect(ctx.tools.getAll(standard).map(schema => schema.name)).toHaveLength(11)
    if (presetType === 'native') {
      ctx.tools.register(tool('third_party_tool'))
      agent.ctx.tools.register(tool('agent_local_tool'))
      expect(ctx.tools.get('third_party_tool', standard)).toBeDefined()
      expect(ctx.tools.get('third_party_tool', key)).toBeUndefined()
      expect(ctx.tools.get('agent_local_tool', key)).toBeUndefined()
      expect(ctx.tools.getAll(key).map(schema => schema.name).sort()).toEqual(['web_fetch', 'web_search'])
    }
    const restore = restrictQingClawWebSearch(agent.ctx)
    expect(ctx.tools.getAll(key).map(schema => schema.name)).toEqual(['web_fetch'])
    restore()
    expect(ctx.tools.getAll(key).map(schema => schema.name).sort()).toEqual(['web_fetch', 'web_search'])
  })

  it('keeps fetch and hides search inherited from the Agent preset', async () => {
    const ctx = await runtime()
    const { agent, key } = await presetAgent(ctx, true)

    restrictQingClawWebSearch(agent.ctx)

    expect(ctx.tools.getAll(key).map(schema => schema.name)).toEqual(['web_fetch'])
  })

  it('keeps search when the QingClaw retrieval provider is registered', async () => {
    const ctx = await runtime()
    ctx.provide('web', {
      listProviders: () => ({ search: [{ id: 'qingclaw-tools' }], fetch: [] }),
    } as never)
    const { agent, key } = await presetAgent(ctx, true)

    expect(qingclawSearchAvailable(ctx)).toBe(true)
    applyQingclawWebPolicy(ctx, agent.ctx)

    expect(ctx.tools.getAll(key).map(schema => schema.name)).toEqual(['web_search', 'web_fetch'])
  })

  it('hides search when no QingClaw retrieval provider is registered', async () => {
    const ctx = await runtime()
    const { agent, key } = await presetAgent(ctx, true)

    expect(qingclawSearchAvailable(ctx)).toBe(false)
    applyQingclawWebPolicy(ctx, agent.ctx)

    expect(ctx.tools.getAll(key).map(schema => schema.name)).toEqual(['web_fetch'])
  })

  it('does nothing for the minimal preset, which has no Web tools', async () => {
    const ctx = await runtime()
    const { agent, key } = await presetAgent(ctx, false)

    expect(() => { restrictQingClawWebSearch(agent.ctx) }).not.toThrow()
    expect(ctx.tools.getAll(key)).toEqual([])
  })
})
