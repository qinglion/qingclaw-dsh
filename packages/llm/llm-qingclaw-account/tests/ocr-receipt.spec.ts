/** A receipt never falls back to submission, including during credential rotation. @module */
import { afterEach, expect, it, vi } from 'vitest'
import { fetchPdfReceipt } from '../src/ocr-receipt.ts'

const key = { key: 'test-key', sessionKey: 'login-A', directTools: true }

function credentials(grant = key) {
  return {
    resolveBound: vi.fn(async () => grant),
    isCurrent: vi.fn(async () => true),
    reject: vi.fn(), reconcileQuota: vi.fn(),
  }
}
function lookup(keys: ReturnType<typeof credentials>, signal = new AbortController().signal) {
  return fetchPdfReceipt(keys, 'https://gateway.test/v1', 'login-A', 'test-order', 'receipt-key', signal, 5000)
}

afterEach(() => { vi.unstubAllGlobals() })

it('keeps the receipt key away from a different login or the website relay', async () => {
  const request = vi.fn()
  vi.stubGlobal('fetch', request)
  await expect(lookup(credentials({ ...key, sessionKey: 'login-B' }))).resolves.toBeUndefined()
  await expect(lookup(credentials({ ...key, directTools: false }))).resolves.toBeUndefined()
  expect(request).not.toHaveBeenCalled()
})

it('rejects a response after the original login disappears', async () => {
  const keys = credentials()
  keys.isCurrent.mockResolvedValueOnce(true).mockResolvedValue(false)
  const request = vi.fn(async () => Response.json({ pages: [] }, { headers: { 'X-QingClaw-Request-ID': 'test-order' } }))
  vi.stubGlobal('fetch', request)
  await expect(lookup(keys)).rejects.toMatchObject({ code: 'ABORTED' })
  expect(request).toHaveBeenCalledOnce()
})

it('cancels a lookup before sending an HTTP request', async () => {
  const keys = credentials()
  const controller = new AbortController()
  controller.abort()
  const request = vi.fn()
  vi.stubGlobal('fetch', request)
  await expect(lookup(keys, controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
  expect(request).not.toHaveBeenCalled()
})
