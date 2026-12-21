// @vitest-environment jsdom
import { randomUUID } from '@deepseek-ai/dsh-util-crypto'
import { Context } from '@deepseek-ai/cordis'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import { FeedbackDialog } from '../src/client/FeedbackDialog.tsx'
import { createPreview, sendFeedback } from '../src/client/feedback-request.ts'
import { zh } from '../src/client/locales.ts'
import type { Diagnostics } from '../src/feedback-protocol.ts'

const sample: Diagnostics = {
  version: '0.3.0-rc.4', platform: 'darwin', arch: 'arm64',
  events: [{ at: Date.now(), category: 'plugin', phase: 'install', outcome: 'failed', error_code: 'incompatible-version' }],
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

function mount() {
  const preview = vi.fn<ReturnType<typeof createPreview>>().mockResolvedValue(sample)
  const submit = vi.fn<typeof sendFeedback>().mockResolvedValue('sent')
  const view = render(<FeedbackDialog t={key => zh[key]} close={vi.fn()} preview={preview} submit={submit} />)
  const send = screen.getByRole('button', { name: zh.submit })
  const note = (value: string) => fireEvent.change(screen.getByRole('textbox'), { target: { value } })
  const attach = () => fireEvent.click(screen.getByRole('checkbox', { name: zh.attach }))
  return { preview, submit, send, note, attach, view }
}

it('starts with logs off, requires text and displays the confirmed reference', async () => {
  const { preview, submit, send, note } = mount()
  note('   ')
  expect(send.hasAttribute('disabled')).toBe(true)
  note('  简化界面  ')
  fireEvent.click(screen.getByRole('button', { name: zh.suggestion }))
  fireEvent.click(send)
  await screen.findByText(zh.sent)
  expect(preview).not.toHaveBeenCalled()
  const payload = submit.mock.calls[0]![0]
  expect(payload).toEqual({ category: 'suggestion', description: '简化界面', submission_id: payload.submission_id })
  expect(screen.getByRole('status').textContent).toContain(payload.submission_id)
})

it('sends the approved preview once per click and preserves the receipt ID across retries', async () => {
  const { preview, submit, send, note, attach } = mount()
  note('无法安装')
  attach()
  expect(send.hasAttribute('disabled')).toBe(true)
  await screen.findByText(/incompatible-version/u)
  submit.mockResolvedValueOnce('unconfirmed')
  fireEvent.click(send)
  fireEvent.click(send)
  expect((await screen.findByRole('alert')).textContent).toBe(zh.unconfirmed)
  expect(submit).toHaveBeenCalledOnce()
  expect(preview).toHaveBeenCalledOnce()
  const original = submit.mock.calls[0]![0]
  expect(original.diagnostics).toEqual(sample)
  fireEvent.click(send)
  await screen.findByText(zh.sent)
  expect(submit.mock.calls[1]![0]).toEqual(original)
})

it('drops the snapshot and starts a new submission after an edit', async () => {
  const { submit, send, note, attach } = mount()
  note('失败')
  attach()
  await screen.findByText(/incompatible-version/u)
  submit.mockResolvedValueOnce('rateLimited')
  fireEvent.click(send)
  expect((await screen.findByRole('alert')).textContent).toBe(zh.rateLimited)
  attach()
  note('安装失败')
  fireEvent.click(send)
  await screen.findByText(zh.sent)
  expect(submit.mock.calls[1]![0]).not.toHaveProperty('diagnostics')
  expect(submit.mock.calls[1]![0].submission_id).not.toBe(submit.mock.calls[0]![0].submission_id)
})

it('keeps a failed preview visible and permits text-only submission', async () => {
  const { preview, submit, send, note, attach } = mount()
  preview.mockResolvedValueOnce(undefined)
  note('反馈')
  attach()
  expect((await screen.findByRole('alert')).textContent).toBe(zh.unavailable)
  fireEvent.click(send)
  await screen.findByText(zh.sent)
  expect(submit.mock.calls[0]![0]).not.toHaveProperty('diagnostics')
})

it('cancels pending work on close', () => {
  const { preview, attach, view } = mount()
  attach()
  view.unmount()
  expect(preview.mock.calls[0]![0].aborted).toBe(true)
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

it.each([
  [401, 'signIn'], [429, 'rateLimited'], [422, 'invalid'], [500, 'unconfirmed'], [200, 'unconfirmed'],
] as const)('shows an actionable failure on HTTP %s without a matching receipt', async (status, result) => {
  vi.stubGlobal('__DSH_TRANSPORT__', { fetch: async () => Response.json({ feedback_id: 'wrong' }, { status }) })
  const draft = { category: 'bug' as const, description: 'issue', submission_id: randomUUID() }
  expect(await sendFeedback(draft, new AbortController().signal)).toBe(result)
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
