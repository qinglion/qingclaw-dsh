/** The account provider also runs in inference-only hosts with no toolkit installed. */
import { Context } from '@deepseek-ai/cordis'
import type { DeepSeekAccount } from '@deepseek-ai/dsh-deepseek-account'
import { LlmRuntime } from '@deepseek-ai/dsh-llm'
import { expect, it, onTestFinished, vi } from 'vitest'
import * as QingClawAccount from '../src/index.ts'

vi.mock('@deepseek-ai/dsh-tools', () => { throw new Error('Optional tools package is absent') })
vi.mock('@deepseek-ai/dsh-tools/pipeline', () => { throw new Error('Optional tools pipeline is absent') })

it('registers the account route without the optional tools package or an agent runtime', async () => {
  const ctx = new Context()
  onTestFinished(async () => { await ctx.fiber.dispose() })
  await ctx.plugin(LlmRuntime)
  const account: Pick<DeepSeekAccount, 'getPlatformSession'> = { getPlatformSession: async () => null }
  ctx.provide('deepseekAccount', account as DeepSeekAccount)
  const plugin = await ctx.plugin(QingClawAccount, { baseURL: 'https://account.test/v1' })
  expect(ctx.llm.listProviders().map(provider => provider.id)).toContain('deepseek-account')
  await expect(ctx.llm.listModels('deepseek-account')).resolves.toEqual([])
  await plugin.dispose()
  expect(ctx.llm.listProviders().map(provider => provider.id)).not.toContain('deepseek-account')
})
