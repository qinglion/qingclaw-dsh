/** Default model references remain live without a settings service. */
import { Context } from '@deepseek-ai/cordis'
import { expect, it, onTestFinished, vi } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import DefaultModel from '../src/index.ts'
import { liveConfig } from '../../../settings/settings/tests/live-config.ts'

it('reads complete selections from volatile config and clears omitted reasoning effort', async () => {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  const live = await liveConfig(ctx, DefaultModel, { provider: 'p', model: 'm' })
  const consumer = ctx.agentDefaultModel
  await live.update({ provider: 'q', model: 'n', reasoningEffort: 'high' })
  expect(consumer.currentSelection()).toEqual({ provider: 'q', model: 'n', reasoningEffort: 'high' })
  await live.replace({ provider: 'p', model: 'm' })
  expect(consumer.currentSelection()).toEqual({ provider: 'p', model: 'm' })
  await consumer.saveSelection({ provider: 'unsaved', model: 'unsaved' })
  expect(consumer.currentSelection()).toEqual({ provider: 'p', model: 'm' })
})

it('persists complete selections through its owning profile entry', async () => {
  const { configurationFixture } = await import('../../../settings/settings/tests/configuration-fixture.ts')
  const { ctx } = await configurationFixture({ hmr: false })
  await ctx.agentDefaultModel.saveSelection({ provider: 'test', model: 'next', reasoningEffort: brandString<ReasoningEffortId>('high') })
  expect(ctx.agentDefaultModel.currentSelection()).toEqual({ provider: 'test', model: 'next', reasoningEffort: 'high' })
  await ctx.agentDefaultModel.saveSelection({ provider: 'test', model: 'final' })
  expect(ctx.agentDefaultModel.currentSelection()).toEqual({ provider: 'test', model: 'final' })
  const standalone = new Context()
  onTestFinished(() => standalone.fiber.dispose())
  await standalone.plugin(DefaultModel, { provider: 'test', model: 'original' })
  await standalone.agentDefaultModel.saveSelection({ provider: 'test', model: 'ignored' })
  expect(standalone.agentDefaultModel.currentSelection().model).toBe('original')
})

it('remembers an explicit user choice and clears the mark on a deployment save', async () => {
  const { configurationFixture } = await import('../../../settings/settings/tests/configuration-fixture.ts')
  const { ctx } = await configurationFixture({ hmr: false })
  expect(ctx.agentDefaultModel.isUserSelected()).toBe(false)
  await ctx.agentDefaultModel.saveSelection({ provider: 'test', model: 'chosen' }, { userSelected: true })
  expect(ctx.agentDefaultModel.isUserSelected()).toBe(true)
  expect(ctx.agentDefaultModel.currentSelection()).toEqual({ provider: 'test', model: 'chosen' })
  const row = ctx.configEditor.configuration().find(entry => entry.entry.options.id === 'default-model')
  expect(row?.override).toMatchObject({ provider: 'test', model: 'chosen', userSelected: true })
  await ctx.agentDefaultModel.saveSelection({ provider: 'test', model: 'catalog' })
  expect(ctx.agentDefaultModel.isUserSelected()).toBe(false)
  expect(ctx.agentDefaultModel.currentSelection()).toEqual({ provider: 'test', model: 'catalog' })
})

it('protects a pending manual selection from background saves based on the previous default', async () => {
  const { configurationFixture } = await import('../../../settings/settings/tests/configuration-fixture.ts')
  const { ctx } = await configurationFixture({ hmr: false })
  const defaults = ctx.agentDefaultModel
  const chosen = { provider: 'test', model: 'chosen', reasoningEffort: brandString<ReasoningEffortId>('high') }
  await Promise.all([
    defaults.saveSelection({ provider: 'test', model: 'previous' }),
    defaults.saveSelection(chosen, { userSelected: true }),
    defaults.saveSelection({ provider: 'test', model: 'stale' }),
    defaults.saveSelection({ provider: 'test', model: 'also-stale' }),
  ])
  expect(defaults.currentSelection()).toEqual(chosen)
  expect(defaults.isUserSelected()).toBe(true)
  await defaults.saveSelection({ provider: 'test', model: 'replacement' })
  expect(defaults.currentSelection().model).toBe('replacement')
  expect(defaults.isUserSelected()).toBe(false)
})

it('preserves the last explicit save and lets a deployment save follow a failed choice', async () => {
  const { configurationFixture } = await import('../../../settings/settings/tests/configuration-fixture.ts')
  const { ctx } = await configurationFixture({ hmr: false })
  const defaults = ctx.agentDefaultModel
  await Promise.all(['first', 'second'].map(model => defaults.saveSelection({ provider: 'test', model }, { userSelected: true })))
  expect(defaults.currentSelection().model).toBe('second')
  const edit = vi.spyOn(ctx.configEditor, 'edit').mockRejectedValueOnce(new Error('save denied'))
  onTestFinished(() => { edit.mockRestore() })
  const failed = defaults.saveSelection({ provider: 'test', model: 'third' }, { userSelected: true })
  const fallback = defaults.saveSelection({ provider: 'test', model: 'fallback' })
  await expect(failed).rejects.toThrow('save denied')
  await fallback
  expect(defaults.currentSelection().model).toBe('fallback')
  expect(defaults.isUserSelected()).toBe(false)
})

it('serializes overlapping saves and continues after a rejected write', async () => {
  const { configurationFixture } = await import('../../../settings/settings/tests/configuration-fixture.ts')
  const { ctx } = await configurationFixture({ hmr: false })
  const entered = Promise.withResolvers<undefined>()
  const release = Promise.withResolvers<undefined>()
  const editor = ctx.configEditor
  const edit = editor.edit.bind(editor)
  const calls: string[] = []
  const intercepted = vi.spyOn(editor, 'edit').mockImplementationOnce(async () => {
    calls.push('rejected')
    entered.resolve(undefined)
    await release.promise
    throw new Error('read-only document')
  }).mockImplementation(async (entry, change) => {
    calls.push('saved')
    await edit(entry, change)
  })
  const first = ctx.agentDefaultModel.saveSelection({ provider: 'test', model: 'rejected' })
  const failed = expect(first).rejects.toThrow('read-only document')
  const lastSelection = { provider: 'test', model: 'final' }
  const last = ctx.agentDefaultModel.saveSelection(lastSelection)
  onTestFinished(async () => {
    release.resolve(undefined)
    await Promise.allSettled([failed, last])
    intercepted.mockRestore()
  })
  lastSelection.model = 'mutated'
  await entered.promise
  expect(calls).toEqual(['rejected'])
  release.resolve(undefined)
  await failed
  await last
  expect(calls).toEqual(['rejected', 'saved'])
  expect(ctx.agentDefaultModel.currentSelection()).toEqual({ provider: 'test', model: 'final' })
})
