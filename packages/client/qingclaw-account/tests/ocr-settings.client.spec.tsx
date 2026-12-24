// @vitest-environment jsdom
/** Desktop reporting and withdrawal of legacy receipts. */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { OcrSettings, WithdrawOcrSample } from '../src/client/OcrSettings.tsx'

const t = (key: string) => key
const diagnostics = '/api/qingclaw-ocr/diagnostics'
const withdraw = '/api/qingclaw-ocr/withdraw'
const previous = '96bfb1b4-7a55-45fe-9eff-b90601b5a081'
const button = (name: string) => screen.getByRole<HTMLButtonElement>('button', { name })

function mount() {
  const send = vi.fn(async (url: URL, options: RequestInit) => {
    if (url.pathname === diagnostics) {
      return Response.json({ enabled: options.method === 'POST', locked: false })
    }
    return new Response(null, { status: 404 })
  })
  vi.stubGlobal('__DSH_TRANSPORT__', { fetch: send })
  render(<OcrSettings t={t} />)
  return send
}

beforeEach(() => {
  vi.stubGlobal('dshDesktop', { protocolVersion: 1 })
})
afterEach(() => { cleanup(); vi.unstubAllGlobals() })

it('leaves ordinary browser settings free of local image and telemetry controls', () => {
  vi.stubGlobal('dshDesktop', undefined)
  const send = mount()
  expect(send).not.toHaveBeenCalled()
  expect(screen.queryByRole('switch')).toBeNull()
  expect(screen.queryByRole('button')).toBeNull()
})

it('respects an existing opt-out, supports re-enabling and shows a device lock', async () => {
  const send = mount()
  expect(screen.queryByRole('button')).toBeNull()
  expect(document.querySelector('input[type=file]')).toBeNull()
  const toggle = screen.getByRole('switch', { name: 'ocrDiagnostics' })
  await waitFor(() => { expect(toggle.hasAttribute('disabled')).toBe(false) })
  expect(toggle.getAttribute('aria-checked')).toBe('false')
  fireEvent.click(toggle)
  await waitFor(() => { expect(toggle.getAttribute('aria-checked')).toBe('true') })
  expect(send.mock.calls.map(([url, init]) => [url.pathname, init.method, init.body]))
    .toEqual([[diagnostics, 'GET', undefined], [diagnostics, 'POST', '{"enabled":true}']])
  send.mockResolvedValueOnce(Response.json({ enabled: false, locked: true }))
  fireEvent.click(toggle)
  await screen.findByText(/ocrLocked/u)
  expect(toggle.hasAttribute('disabled')).toBe(true)
})

it('lets the owner turn off counters without creating or uploading a sample', async () => {
  const send = vi.fn(async (_url: URL, init: RequestInit) => Response.json({ enabled: init.method === 'GET', locked: false }))
  vi.stubGlobal('__DSH_TRANSPORT__', { fetch: send })
  render(<OcrSettings t={t} />)
  const toggle = screen.getByRole('switch', { name: 'ocrDiagnostics' })
  await waitFor(() => { expect(toggle.getAttribute('aria-checked')).toBe('true') })
  fireEvent.click(toggle)
  await waitFor(() => { expect(toggle.getAttribute('aria-checked')).toBe('false') })
  expect(send.mock.calls.map(([url, init]) => [url.pathname, init.method, init.body]))
    .toEqual([[diagnostics, 'GET', undefined], [diagnostics, 'POST', '{"enabled":false}']])
})

it('requires a successful refresh before changing a preference whose status is unknown', async () => {
  const send = vi.fn().mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(Response.json({ enabled: true, locked: false }))
  vi.stubGlobal('__DSH_TRANSPORT__', { fetch: send })
  render(<OcrSettings t={t} />)
  const toggle = screen.getByRole('switch', { name: 'ocrDiagnostics' })
  expect((await screen.findByRole('alert')).textContent).toBe('ocrDiagnosticsError')
  expect(toggle.hasAttribute('disabled')).toBe(true)
  fireEvent.click(button('refresh'))
  await waitFor(() => { expect(toggle.getAttribute('aria-checked')).toBe('true') })
  expect(toggle.hasAttribute('disabled')).toBe(false)
  expect(screen.queryByRole('alert')).toBeNull()
})

function openWithdrawal() {
  const send = vi.fn<(url: URL, options: RequestInit) => Promise<Response>>()
  vi.stubGlobal('__DSH_TRANSPORT__', { fetch: send })
  const view = render(<WithdrawOcrSample t={t} close={vi.fn()} />)
  const input = screen.getByLabelText('ocrId')
  return { send, input, unmount: view.unmount }
}

it('only submits a validated receipt on request and waits for an exact withdrawal confirmation', async () => {
  const { send, input } = openWithdrawal()
  fireEvent.change(input, { target: { value: 'not-a-uuid' } })
  expect(button('ocrWithdraw').disabled).toBe(true)
  fireEvent.change(input, { target: { value: ' ' + previous.toUpperCase() + ' ' } })
  expect(send).not.toHaveBeenCalled()
  send.mockResolvedValueOnce(Response.json({ submissionId: previous }))
    .mockResolvedValueOnce(Response.json({ submissionId: previous, withdrawn: true }))
  fireEvent.click(button('ocrWithdraw'))
  await screen.findByText('ocrUnconfirmed')
  fireEvent.click(button('ocrWithdraw'))
  await screen.findByText('ocrWithdrawn')
  expect(send.mock.calls.map(([url, options]) => [url.pathname, options.body])).toEqual(
    Array(2).fill([withdraw, JSON.stringify({ submissionId: previous })]),
  )
})

it('aborts a pending withdrawal when the dialog closes', async () => {
  const { send, input, unmount } = openWithdrawal()
  send.mockImplementationOnce((_url, init) => new Promise((_resolve, reject) => {
    init.signal?.addEventListener('abort', () => { reject(new Error('aborted')) }, { once: true })
  }))
  fireEvent.change(input, { target: { value: previous } })
  fireEvent.click(button('ocrWithdraw'))
  expect(button('ocrWithdraw').disabled).toBe(true)
  unmount()
  expect(send.mock.calls[0]?.[1].signal?.aborted).toBe(true)
})

it.each([
  [401, 'ocrSignIn'], [403, 'ocrForbidden'], [404, 'ocrNotFound'], [422, 'ocrInvalidId'],
  [429, 'ocrRateLimit'], [503, 'ocrUnconfirmed'],
] as const)('displays a safe withdrawal error on %i without retrying', async (status, key) => {
  const { send, input } = openWithdrawal()
  send.mockResolvedValueOnce(Response.json({ error: 'unsafe upstream detail' }, { status }))
  fireEvent.change(input, { target: { value: previous } })
  fireEvent.click(button('ocrWithdraw'))
  expect((await screen.findByRole('alert')).textContent).toBe(key)
  expect(screen.queryByText('unsafe upstream detail')).toBeNull()
  expect(button('ocrWithdraw').disabled).toBe(status === 429)
  expect(send).toHaveBeenCalledTimes(1)
})
