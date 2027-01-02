// @vitest-environment jsdom
import { Context } from '@deepseek-ai/cordis'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import { createPreview } from '../src/client/feedback-request.ts'
import type { Diagnostics } from '../src/feedback-protocol.ts'

const sample: Diagnostics = {
  version: '0.3.0-rc.4', platform: 'darwin', arch: 'arm64',
  events: [{ at: Date.now(), category: 'plugin', phase: 'install', outcome: 'failed', error_code: 'incompatible-version' }],
}

afterEach(() => {
  vi.unstubAllGlobals()
})

it('reports only a renderer failure code and never serializes exception text or file names', async () => {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  const fetch = vi.fn(async () => Response.json(sample))
  vi.stubGlobal('__DSH_TRANSPORT__', { fetch })
  const preview = createPreview(ctx)
  window.dispatchEvent(new ErrorEvent('error', { message: 'private', filename: 'case.docx' }))
  expect(fetch).toHaveBeenCalledWith(expect.any(URL), expect.objectContaining({
    method: 'POST', body: JSON.stringify({ error_code: 'UNHANDLED_ERROR' }),
  }))
  const logs = await preview(new AbortController().signal)
  expect(logs?.events).toHaveLength(2)
  expect(JSON.stringify(logs)).not.toMatch(/private|case\.docx/u)
  expect(logs?.events).toContainEqual(expect.objectContaining({ error_code: 'UNHANDLED_ERROR' }))
})

it('uses the desktop preview alone and refuses unexpected raw report fields', async () => {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  const fetch = vi.fn()
  vi.stubGlobal('__DSH_TRANSPORT__', { fetch })
  const native = vi.fn().mockResolvedValueOnce(sample).mockResolvedValueOnce({ ...sample, text: 'raw report' })
  const preview = createPreview(ctx, native)
  const signal = new AbortController().signal
  expect(await preview(signal)).toEqual(sample)
  expect(await preview(signal)).toBeUndefined()
  expect(fetch).not.toHaveBeenCalled()
})
