import { afterEach, expect, it, vi } from 'vitest'
import { LlmError } from '@deepseek-ai/dsh-llm'
import { recoverRequest, waitForRequest } from '../src/network-recovery.ts'

afterEach(() => { vi.useRealTimers() })

it('drops the old connection after sleep and resumes the pending upload once', async () => {
  vi.useFakeTimers()
  const send = vi.fn<(signal: AbortSignal) => Promise<string>>()
    .mockImplementationOnce(() => new Promise(() => {}))
    .mockResolvedValueOnce('complete')
  const job = recoverRequest('upload', 240_000, undefined, send)
  vi.setSystemTime(Date.now() + 50_000)
  await vi.advanceTimersByTimeAsync(2_000)
  await expect(job).resolves.toEqual('complete')
  expect(send.mock.calls[0]![0].aborted).toBe(true)
  expect(send).toHaveBeenCalledTimes(2)
  expect(vi.getTimerCount()).toBe(0)
})

it('counts suspended time against the OCR budget even if the transport ignores abort', async () => {
  vi.useFakeTimers()
  const send = vi.fn(() => new Promise(() => {}))
  const job = expect(recoverRequest('upload', 240_000, undefined, send)).rejects.toMatchObject({ code: 'TIMEOUT' })
  vi.setSystemTime(Date.now() + 410_000)
  await vi.advanceTimersByTimeAsync(1_000)
  await job
  expect(send).toHaveBeenCalledOnce()
  expect(vi.getTimerCount()).toBe(0)
})

it('rejects a late upload response even before the deadline timer runs', async () => {
  vi.useFakeTimers()
  const send = vi.fn(async () => {
    vi.setSystemTime(Date.now() + 240_000)
    return 'late'
  })
  await expect(recoverRequest('upload', 240_000, undefined, send)).rejects.toMatchObject({ code: 'TIMEOUT' })
  expect(send).toHaveBeenCalledOnce()
  expect(vi.getTimerCount()).toBe(0)
})

it('does not retry a local error without transport information', async () => {
  const error = new Error('invalid input')
  const send = vi.fn().mockRejectedValue(error)
  await expect(recoverRequest('upload', 240_000, undefined, send)).rejects.toBe(error)
  expect(send).toHaveBeenCalledOnce()
})

it('never resubmits an explicit paid-tool error, even when the provider is unavailable', async () => {
  const error = new LlmError('unavailable', 'SERVER', { status: 503 })
  const send = vi.fn().mockRejectedValue(error)
  await expect(recoverRequest('upload', 240_000, undefined, send)).rejects.toBe(error)
  expect(send).toHaveBeenCalledOnce()
})

it('cancels backoff and leaves a shared refresh available to other callers', async () => {
  vi.useFakeTimers()
  const controller = new AbortController()
  const send = vi.fn().mockRejectedValue(new LlmError('offline', 'TRANSPORT'))
  const pending = recoverRequest('upload', 240_000, controller.signal, send)
  const refresh = Promise.withResolvers<string>()
  const caller = waitForRequest(refresh.promise, controller.signal)
  await vi.advanceTimersByTimeAsync(500)
  controller.abort()
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
  await expect(caller).rejects.toMatchObject({ name: 'AbortError' })
  refresh.resolve('other caller')
  await expect(refresh.promise).resolves.toBe('other caller')
  expect(send).toHaveBeenCalledOnce()
  expect(vi.getTimerCount()).toBe(0)
})
