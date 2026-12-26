// @vitest-environment jsdom
/** Only the opt-in snapshot pairs a live transport receipt with visible output. */
import { Context } from '@deepseek-ai/cordis'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import { createPreview } from '../src/client/feedback-request.ts'
import { diagnosticsSchema, type DiagnosticEvent } from '../src/feedback-protocol.ts'

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers() })

function setup(events: DiagnosticEvent[] = []) {
  const fetch = vi.fn()
  vi.stubGlobal('fetch', fetch)
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  const snapshot = { events, version: 'unknown', platform: 'darwin', arch: 'arm64' }
  const nativePreview = vi.fn(async () => snapshot)
  const read = createPreview(ctx, nativePreview)
  const preview = () => read(new AbortController().signal)
  const attempt = { operationId: '10000000-1234-4321-8abc-100000000001', startedAt: Date.now() }
  return { ctx, fetch, nativePreview, preview, attempt }
}

it('keeps the receipt and visibility independent and shares only allowed fields in a manual preview', async () => {
  vi.useFakeTimers()
  const { ctx, fetch, nativePreview, preview, attempt } = setup()
  const privatePayload = { ...attempt, elapsedMs: 520, text: 'private', sessionId: 'sensitive' }
  ctx.emit('chat/assistant-rendered', attempt)
  ctx.emit('chat/assistant-settled', privatePayload)
  ctx.emit('chat/assistant-rendered', { ...attempt, startedAt: attempt.startedAt - 1 })
  expect(nativePreview).not.toHaveBeenCalled()
  const network = {
    at: Date.now(), category: 'network', phase: 'network', outcome: 'succeeded',
    operation_id: attempt.operationId, duration_ms: 520,
  }
  expect((await preview())?.events).toEqual([network])
  ctx.emit('chat/assistant-rendered', attempt)
  ctx.emit('chat/assistant-rendered', attempt)
  ctx.emit('chat/assistant-settled', privatePayload)
  expect(diagnosticsSchema.parse(await preview()).events).toEqual([
    network,
    { at: Date.now(), category: 'runtime', phase: 'render', outcome: 'succeeded', operation_id: attempt.operationId },
  ])
  expect(fetch).not.toHaveBeenCalled()
})

it('records visible output without assuming transport completion and excludes malformed or historical attempts', async () => {
  const { ctx, preview, attempt } = setup()
  for (const rejected of [{ ...attempt, operationId: 'private' }, { ...attempt, startedAt: 1 }]) {
    ctx.emit('chat/assistant-settled', { ...rejected, elapsedMs: 50 })
    ctx.emit('chat/assistant-rendered', rejected)
  }
  ctx.emit('chat/assistant-settled', attempt)
  expect((await preview())?.events).toEqual([])
  ctx.emit('chat/assistant-rendered', attempt)
  expect((await preview())?.events).toEqual([expect.objectContaining({ phase: 'render', operation_id: attempt.operationId })])
})

it('clears observations, rejects stale previews and drops delayed callbacks on account reset', async () => {
  vi.useFakeTimers()
  const { ctx, preview, attempt } = setup()
  ctx.emit('chat/assistant-settled', { ...attempt, elapsedMs: 1 })
  const inFlight = preview()
  vi.advanceTimersByTime(10)
  ctx.emit('account-ui/change', { view: undefined, failed: false }, true)
  ctx.emit('chat/assistant-rendered', attempt)
  ctx.emit('chat/assistant-settled', { ...attempt, elapsedMs: 1 })
  expect(await inFlight).toBeUndefined()
  expect((await preview())?.events).toEqual([])
})

it('retains five attempts and prioritizes recent failures without splitting a delivery pair', async () => {
  const events: DiagnosticEvent[] = []
  const { ctx, preview } = setup(events)
  const ids = Array.from({ length: 6 }, (_, i) => `10000000-1234-4321-8abc-10000000000${i}`)
  for (const operationId of ids) {
    const attempt = { operationId, startedAt: Date.now() }
    ctx.emit('chat/assistant-settled', { ...attempt, elapsedMs: 1 })
    ctx.emit('chat/assistant-rendered', attempt)
  }
  expect((await preview())?.events.map(e => e.operation_id)).toEqual(ids.slice(1).flatMap(id => [id, id]))
  for (let i = 0; i < 29; i++) {
    events.push({ at: Date.now(), category: 'network', phase: 'connection', outcome: 'failed' })
  }
  expect((await preview())?.events).toEqual(events)
})
