import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { PluginOperationId } from '@deepseek-ai/dsh-plugin-manager/types'
import { randomUUID } from 'node:crypto'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import { createDiagnostics } from '../src/diagnostics.ts'
import { diagnosticsSchema } from '../src/feedback-protocol.ts'

afterEach(() => vi.unstubAllEnvs())

function setup() {
  vi.stubEnv('DSH_CLIENT_VERSION', '0.3.0-rc.4.1')
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  const read = createDiagnostics(ctx)
  const fail = (error: unknown) => {
    ctx.emit('agent/error', { agent: {} as Agent, turn: 1, step: 1, error })
  }
  return { ctx, read, fail }
}

it('bounds web Host previews to the most recent failures', () => {
  const { read, fail } = setup()
  for (let i = 0; i < 31; i++) fail({ code: 'TIMEOUT' })
  expect(read().events).toHaveLength(30)
})

it('omits unrecognized agent errors, plugin targets and messages, and clears live history on sign-out', () => {
  const { ctx, fail, read } = setup()
  fail({ code: 'PRIVATE', message: 'secret' })
  fail({ get code(): string { throw new Error('secret') } })
  fail({ code: 'ECONNRESET', message: 'secret' })
  const id = randomUUID() as PluginOperationId
  const op = { id, time: new Date().toISOString(), reason: 'install', target: 'private', stage: 'install' } as const
  ctx.emit('plugin-manager/operation', { ...op, phase: 'started' })
  ctx.emit('plugin-manager/operation', { ...op, phase: 'settled', application: 'failed',
    changed: false, errorCode: 'incompatible-version' })
  const snapshot = diagnosticsSchema.parse(read())
  expect(snapshot.events.map(({ at: _at, ...facts }) => facts)).toEqual([
    { category: 'network', phase: 'network', outcome: 'failed', error_code: 'ECONNRESET' },
    { category: 'plugin', phase: 'install', outcome: 'failed', operation_id: id,
      error_code: 'incompatible-version' },
  ])
  ctx.emit('deepseek-account/signed-out')
  expect(read().events).toEqual([])
  fail({ code: 'SERVER' })
  ctx.emit('deepseek-account/session-expired')
  expect(read().events).toEqual([])
})
