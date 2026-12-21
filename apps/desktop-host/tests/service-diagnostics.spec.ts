import { Context } from '@deepseek-ai/cordis'
import { SessionSeq, type Session } from '@deepseek-ai/dsh-session'
import { expect, it, onTestFinished, vi } from 'vitest'
import { installServiceDiagnostics } from '../src/service-diagnostics.ts'

function observe() {
  const ctx = new Context()
  const send = vi.fn().mockResolvedValue(undefined)
  installServiceDiagnostics(ctx, send)
  onTestFinished(async () => { await ctx.fiber.dispose() })
  function call(session: Session, seq: number, name = 'parse_document'): void {
    ctx.emit('session/event', session, {
      type: 'tool/call', seq: SessionSeq(seq), time: 2000 + seq,
      data: { name, arguments: 'private-file', callId: 'private-call' as never, step: 1, turn: 1 },
    })
  }
  function result(session: Session, seq: number, code?: string): void {
    ctx.emit('session/event', session, {
      type: 'tool/result', seq: SessionSeq(seq + 10), time: 2200, surfaceOp: 'append', sourceEventSeqs: [SessionSeq(seq)],
      data: {
        turn: 1, step: 1, message: { isError: code !== undefined, content: ['private-OCR'] } as never,
        ...(code !== undefined && { error: { name: 'private-name', code, reason: 'private-message' } }),
      },
    })
  }
  function fail(error: unknown): void {
    ctx.emit('agent/error', { agent: {} as never, turn: 1, step: 0, error })
  }
  return { ctx, send, call, result, fail }
}

it('matches live OCR calls per session and sequence without exposing session, path, results or unknown errors', async () => {
  const { ctx, send, call, result } = observe()
  const session = { id: 'private-session' } as Session
  call(session, 1)
  call(session, 2, 'read')
  call(session, 3)
  call(session, 4)
  result({} as Session, 1)
  result(session, 2)
  result(session, 3, 'TOOL_TIMEOUT')
  result(session, 4, 'PRIVATE_CODE')
  result(session, 1)
  result(session, 1)
  call(session, 5)
  ctx.emit('session/event', session, { type: 'turn/end', seq: SessionSeq(20), time: 2500, data: {} as never })
  result(session, 5)
  await ctx.fiber.dispose()
  expect(send.mock.calls).toEqual([
    [{ category: 'ocr', failed: true, durationMs: 197, errorCode: 'TOOL_TIMEOUT' }],
    [{ category: 'ocr', failed: true, durationMs: 196, errorCode: 'UNCLASSIFIED' }],
    [{ category: 'ocr', failed: false, durationMs: 199 }],
  ])
})

it('sends only allowlisted terminal network errors, never error text or provider facts', async () => {
  const { ctx, send, fail } = observe()
  fail({ code: 'TRANSPORT', message: 'private-url', failure: { requestId: 'private-request-id' } })
  fail({ code: 'ECONNRESET', token: 'private-token' })
  fail({ get code() { throw new Error('unreadable') } })
  fail({ code: 'AUTH' })
  fail(new Error('TRANSPORT'))
  await ctx.fiber.dispose()
  expect(send.mock.calls).toEqual([
    [{ category: 'network', failed: true, errorCode: 'TRANSPORT' }],
    [{ category: 'network', failed: true, errorCode: 'ECONNRESET' }],
  ])
})

it('bounds outstanding IPC and isolates transport errors from agent failures', async () => {
  const { ctx, send, fail } = observe()
  send.mockRejectedValue(new Error('disconnected'))
  for (let i = 0; i < 500; i++) fail({ code: 'TIMEOUT' })
  await expect(ctx.fiber.dispose()).resolves.toBeUndefined()
  expect(send).toHaveBeenCalledTimes(32)
  fail({ code: 'TIMEOUT' })
  await Promise.resolve()
  expect(send).toHaveBeenCalledTimes(32)
})
