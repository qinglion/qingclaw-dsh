// @vitest-environment jsdom
/** Explicitly approved desktop training samples and independent diagnostic controls. */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { OcrSettings } from '../src/client/OcrSettings.tsx'

const t = (key: string) => key
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB'
const json = JSON.stringify({ text: '合同 7316' }) + '\n'
const diagnostics = '/api/qingclaw-ocr/diagnostics'
const sample = '/api/qingclaw-ocr/sample'
const upload = '/api/qingclaw-ocr/upload'
const withdraw = '/api/qingclaw-ocr/withdraw'
const previous = '96bfb1b4-7a55-45fe-9eff-b90601b5a081'
const button = (name: string) => screen.getByRole<HTMLButtonElement>('button', { name })

function mount() {
  const send = vi.fn(async (url: URL, options: RequestInit) => {
    if (url.pathname === diagnostics) {
      return Response.json({ enabled: options.method === 'POST', locked: false })
    }
    if (url.pathname === upload || url.pathname === withdraw) {
      const payload = JSON.parse(options.body as string) as { submissionId: string }
      return Response.json({ submissionId: payload.submissionId, ...(url.pathname === withdraw && { withdrawn: true }) })
    }
    if (url.pathname === sample) return Response.json({ png, json })
    return new Response(null, { status: 404 })
  })
  vi.stubGlobal('__DSH_TRANSPORT__', { fetch: send })
  render(<OcrSettings t={t} />)
  return send
}

beforeEach(() => {
  vi.stubGlobal('dshDesktop', { protocolVersion: 1 })
  vi.stubGlobal('Image', class {
    naturalWidth = 400
    naturalHeight = 500
    onload?: () => void
    set src(_url: string) { this.onload?.() }
  })
})
afterEach(() => { cleanup(); vi.unstubAllGlobals() })

async function selectImage() {
  fireEvent.click(screen.getByRole('button', { name: 'ocrOpen' }))
  const file = new File(['private original bytes'], 'confidential.jpg', { type: 'image/jpeg' })
  fireEvent.change(screen.getByLabelText('ocrChoose'), { target: { files: [file] } })
  await screen.findByRole('img', { name: 'ocrPageImage' })
}

function type(label: string, value: string) {
  fireEvent.change(screen.getByLabelText(label), { target: { value } })
}

it('leaves ordinary browser settings free of local image and telemetry controls', () => {
  vi.stubGlobal('dshDesktop', undefined)
  const send = mount()
  expect(send).not.toHaveBeenCalled()
  expect(screen.queryByRole('button')).toBeNull()
})

it('respects an existing opt-out, supports re-enabling and shows a device lock', async () => {
  const send = mount()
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

it('allows a keyboard selection, rejects a whole page and requires renewed approval after each edit', async () => {
  const send = mount()
  await selectImage()
  type('ocrPage', '2')
  type('ocrWidth', '400')
  type('ocrHeight', '500')
  type('ocrText', '合同 7316')
  const consent = screen.getByRole<HTMLInputElement>('checkbox', { name: 'ocrApprove' })
  expect(consent.disabled).toBe(true)
  type('ocrWidth', '200')
  type('ocrHeight', '48')
  type('ocrLeft', '80')
  type('ocrTop', '24')
  expect(screen.getByRole('img', { name: 'ocrPreview' }).getAttribute('viewBox')).toBe('80 24 200 48')
  fireEvent.click(consent)
  type('ocrTop', '25')
  expect(consent.checked).toBe(false)
  const submit = screen.getByRole<HTMLButtonElement>('button', { name: 'ocrPrepare' })
  expect(submit.disabled).toBe(true)
  fireEvent.click(consent)
  expect(send).toHaveBeenCalledTimes(1)
  fireEvent.click(submit)
  const imageLink = await screen.findByRole<HTMLAnchorElement>('link', { name: 'ocrPng' })
  const labelLink = screen.getByRole<HTMLAnchorElement>('link', { name: 'ocrJson' })
  expect(imageLink.href).toBe('data:image/png;base64,' + png)
  expect(decodeURIComponent(labelLink.href.split(',')[1]!)).toBe(json)
  expect(imageLink.download.replace('.png', '.json')).toBe(labelLink.download)
  expect(send).toHaveBeenCalledTimes(2)
  const [url, init] = send.mock.calls[1]!
  expect(url.pathname).toBe(sample)
  expect(init).toMatchObject({ method: 'POST', redirect: 'error', headers: { 'content-type': 'application/json' } })
  expect(JSON.parse(init.body as string)).toEqual({
    image: btoa('private original bytes'), page: 2, text: '合同 7316', userApproved: true,
    crop: { left: 80, top: 25, width: 200, height: 48 },
  })
  type('ocrText', '修正后')
  expect(consent.checked).toBe(false)
  expect(screen.queryByRole('link')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'ocrClear' }))
  expect(screen.queryByRole('img')).toBeNull()
  expect(screen.queryByRole('textbox')).toBeNull()
})

it('discards an invalid file without submitting it', async () => {
  const send = mount()
  fireEvent.click(screen.getByRole('button', { name: 'ocrOpen' }))
  const file = new File(['original'], 'case.pdf', { type: 'application/pdf' })
  fireEvent.change(screen.getByLabelText('ocrChoose'), { target: { files: [file] } })
  expect((await screen.findByRole('alert')).textContent).toBe('ocrImageError')
  expect(send).toHaveBeenCalledTimes(1)
})

it('keeps a draft on export failure, and aborts a pending retry when closing', async () => {
  const send = mount()
  await selectImage()
  type('ocrWidth', '200')
  type('ocrHeight', '40')
  type('ocrText', '合同 7316')
  fireEvent.click(screen.getByRole('checkbox', { name: 'ocrApprove' }))
  send.mockResolvedValueOnce(new Response(null, { status: 422 }))
  fireEvent.click(screen.getByRole('button', { name: 'ocrPrepare' }))
  await screen.findByText('ocrExportError')
  expect(screen.getByRole<HTMLInputElement>('textbox').value).toBe('合同 7316')
  const delayed = Promise.withResolvers<Response>()
  send.mockReturnValueOnce(delayed.promise)
  fireEvent.click(screen.getByRole('button', { name: 'ocrPrepare' }))
  fireEvent.click(screen.getByRole('button', { name: 'ocrClose' }))
  expect(send.mock.calls.at(-1)?.[1].signal?.aborted).toBe(true)
  delayed.resolve(Response.json({ png, json }))
  fireEvent.click(screen.getByRole('button', { name: 'ocrOpen' }))
  expect(screen.queryByRole('link')).toBeNull()
  expect(screen.queryByRole('img')).toBeNull()
})

async function draft() {
  const send = mount()
  await selectImage()
  type('ocrWidth', '180')
  type('ocrHeight', '32')
  type('ocrText', '合同 7316')
  const consent = screen.getByRole<HTMLInputElement>('checkbox', { name: 'ocrApprove' })
  return { send, consent }
}

it('sends only on a separate upload click, copies the receipt, then withdraws without sending any page again', async () => {
  const writeText = vi.fn(async (_id: string) => {})
  vi.stubGlobal('navigator', { clipboard: { writeText } })
  const { send, consent } = await draft()
  expect(button('ocrUpload').disabled).toBe(true)
  fireEvent.click(consent)
  expect(send).toHaveBeenCalledTimes(1)
  fireEvent.click(button('ocrPrepare'))
  await screen.findByRole('link', { name: 'ocrPng' })
  expect(send.mock.calls.map(([url]) => url.pathname)).toEqual([diagnostics, sample])
  fireEvent.click(button('ocrUpload'))
  await screen.findByText('ocrUploaded')
  const [url, init] = send.mock.calls[2]!
  expect(url.pathname).toBe(upload)
  expect(init).toMatchObject({ method: 'POST', redirect: 'error', cache: 'no-store', headers: { 'content-type': 'application/json' } })
  const submissionId = screen.getByText(/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u).textContent
  expect(JSON.parse(init.body as string)).toEqual({
    image: btoa('private original bytes'), page: 1, crop: { left: 0, top: 0, width: 180, height: 32 },
    text: '合同 7316', userApproved: true, uploadApproved: true, submissionId,
  })
  expect(screen.queryByText('ocrUpload')).toBeNull()
  fireEvent.click(button('ocrCopy'))
  await screen.findByText('ocrCopied')
  expect(writeText).toHaveBeenCalledWith(submissionId)
  fireEvent.click(button('ocrWithdraw'))
  await screen.findByText('ocrWithdrawn')
  expect(send.mock.calls[3]?.[0].pathname).toBe(withdraw)
  expect(send.mock.calls[3]?.[1]).toMatchObject({ method: 'POST', body: JSON.stringify({ submissionId }) })
  expect(screen.queryByText('ocrWithdraw')).toBeNull()
  expect(screen.queryByText('ocrUpload')).toBeNull()
  fireEvent.click(button('ocrClear'))
  expect(screen.queryByText(submissionId)).toBeNull()
  expect(screen.queryByRole('link')).toBeNull()
  expect(screen.queryByRole('img')).toBeNull()
})

it('locks a pending transfer, reuses its ID after lost or mismatched replies and requires fresh consent after edits', async () => {
  const { send, consent } = await draft()
  const pending = Promise.withResolvers<Response>()
  send.mockReturnValueOnce(pending.promise)
  fireEvent.click(consent)
  fireEvent.click(button('ocrUpload'))
  expect(button('ocrUpload').disabled).toBe(true)
  fireEvent.click(button('ocrUpload'))
  expect(send).toHaveBeenCalledTimes(2)
  const original = send.mock.calls[1]?.[1].body
  pending.reject(new TypeError('untrusted message'))
  await screen.findByText('ocrUnconfirmed')
  expect(screen.queryByText('untrusted message')).toBeNull()
  fireEvent.click(consent)
  fireEvent.click(consent)
  send.mockResolvedValueOnce(Response.json({ submissionId: previous }))
  fireEvent.click(button('ocrUpload'))
  await screen.findByText('ocrUnconfirmed')
  expect(send.mock.calls[2]?.[1].body).toBe(original)
  fireEvent.click(button('ocrUpload'))
  await screen.findByText('ocrUploaded')
  expect(send.mock.calls[3]?.[1].body).toBe(original)
  const ids = new Set([screen.getByText(/^[a-f0-9-]{36}$/u).textContent])
  for (const [key, value] of [['ocrTop', '1'], ['ocrText', '新文字'], ['ocrPage', '4']] as const) {
    type(key, value)
    expect(consent.checked).toBe(false)
    expect(screen.queryByText('ocrUploaded')).toBeNull()
    expect(button('ocrUpload').disabled).toBe(true)
    fireEvent.click(consent)
    fireEvent.click(button('ocrUpload'))
    await screen.findByText('ocrUploaded')
    const id = screen.getByText(/^[a-f0-9-]{36}$/u).textContent
    expect(ids.has(id)).toBe(false)
    ids.add(id)
  }
  const file = new File(['next page'], 'next.png', { type: 'image/png' })
  fireEvent.change(screen.getByLabelText('ocrChoose'), { target: { files: [file] } })
  await screen.findByRole('img', { name: 'ocrPageImage' })
  expect(screen.queryByText('ocrUploaded')).toBeNull()
  expect(screen.getByRole<HTMLInputElement>('checkbox').checked).toBe(false)
})

it('accepts an earlier ID without an image, validates the ID and requires a matching withdrawal receipt', async () => {
  const send = mount()
  fireEvent.click(button('ocrOpen'))
  fireEvent.click(button('ocrPrevious'))
  type('ocrId', 'not-a-uuid')
  expect(button('ocrWithdraw').disabled).toBe(true)
  expect(send).toHaveBeenCalledTimes(1)
  type('ocrId', ' ' + previous.toUpperCase() + ' ')
  send.mockResolvedValueOnce(Response.json({ submissionId: previous }))
  fireEvent.click(button('ocrWithdraw'))
  await screen.findByText('ocrUnconfirmed')
  fireEvent.click(button('ocrWithdraw'))
  await screen.findByText('ocrWithdrawn')
  expect(send.mock.calls.slice(1).map(([url, options]) => [url.pathname, options.body])).toEqual(
    Array(2).fill([withdraw, JSON.stringify({ submissionId: previous })]),
  )
  fireEvent.click(button('ocrClose'))
  fireEvent.click(button('ocrOpen'))
  expect(screen.queryByRole('textbox')).toBeNull()
  expect(screen.queryByText('ocrWithdrawn')).toBeNull()
})

it.each([
  [401, 'ocrSignIn'], [403, 'ocrForbidden'], [404, 'ocrNotFound'], [409, 'ocrConflict'],
  [413, 'ocrTooLarge'], [422, 'ocrInvalid'], [429, 'ocrRateLimit'], [503, 'ocrUnconfirmed'],
] as const)('displays a safe error on %i and never retries automatically', async (status, key) => {
  const { send, consent } = await draft()
  send.mockResolvedValueOnce(Response.json({ error: 'unsafe upstream detail' }, { status }))
  fireEvent.click(consent)
  fireEvent.click(button('ocrUpload'))
  expect((await screen.findByRole('alert')).textContent).toBe(key)
  expect(screen.queryByText('unsafe upstream detail')).toBeNull()
  expect(button('ocrUpload').disabled).toBe(status === 429)
  expect(button('ocrPrepare').disabled).toBe(false)
  expect(send).toHaveBeenCalledTimes(2)
})
