import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { RemoteWebAccess } from '../src/mobile/remote-web-access.ts'

const first = '1517e807-1672-4086-ac88-9b63bce26e39'
const second = '235de71b-f23d-4fb7-8395-9be93eca32ee'
const denied = { ok: false, error: 'Remote preview unavailable.' }
const ready = { ok: true, value: { protocol: 1 } }

function fixture() {
  const approveWeb = vi.fn<(signal: AbortSignal) => Promise<boolean>>().mockResolvedValue(true)
  const emit = vi.fn<(id: string, value: Record<string, unknown>) => void>()
  const host = {
    harnessUrl: () => 'http://127.0.0.1:8001',
    harnessCookie: () => 'dsh-desktop-session=' + 'A'.repeat(43),
  }
  const options = { ...host, approveWeb }
  const access = new RemoteWebAccess(options, emit)
  onTestFinished(() => { access.setLease() })
  const open = (clientId = first) => access.request('web.open', { clientId })
  const close = (clientId = first) => access.request('web.close', { clientId })
  // No local socket is required. A granted request reaches the real plugin's idempotent close operation.
  const use = (clientId = first) => access.request('web.request', { clientId, op: 'socket.close' })
  return { access, options, host, approveWeb, emit, open, close, use }
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})

describe('owner access for the paired Web preview', () => {
  it('requires a server lease, a supported desktop and a browser id even for a capability probe', async () => {
    const { access, host, emit, approveWeb, open, use } = fixture()
    const probe = { clientId: first, probe: true }
    expect(await access.request('web.open', probe)).toEqual(denied)
    expect(await open()).toEqual(denied)
    access.setLease('lease-a')
    const unsupported = new RemoteWebAccess(host, emit)
    unsupported.setLease('lease-a')
    expect(await unsupported.request('web.open', probe)).toEqual(denied)
    expect(await open('invalid')).toEqual(denied)
    expect(await access.request('web.open', probe)).toEqual(ready)
    expect(await use()).toEqual(denied)
    expect(approveWeb).not.toHaveBeenCalled()
  })

  it('keeps the preview closed when desktop approval is denied or arrives after the prompt expires', async () => {
    const { access, open, use, approveWeb } = fixture()
    access.setLease('lease-a')
    approveWeb.mockResolvedValueOnce(false)
    expect(await open()).toEqual(denied)
    const deadline = new AbortController()
    const timer = vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(deadline.signal)
    const pending = open()
    expect(timer).toHaveBeenCalledWith(25_000)
    deadline.abort()
    expect(await pending).toEqual(denied)
    expect(await use()).toEqual(denied)
  })

  it('cancels stale consent when the phone changes and admits only one pending decision at a time', async () => {
    const { access, open, use, approveWeb } = fixture()
    access.setLease('lease-a')
    const answer = Promise.withResolvers<boolean>()
    approveWeb.mockReturnValueOnce(answer.promise)
    const pending = open()
    expect(await open(second)).toEqual(denied)
    expect(await use()).toEqual(denied)
    expect(approveWeb).toHaveBeenCalledTimes(1)
    access.setLease('lease-b')
    expect(approveWeb.mock.calls[0]?.[0].aborted).toBe(true)
    expect(await open(second)).toEqual(ready)
    answer.resolve(true)
    expect(await pending).toEqual(denied)
    expect(await use()).toEqual(denied)
    expect(await use(second)).toEqual({ ok: true, value: {} })
  })

  it('ends approval on explicit closure, lease replacement or offline transition and requires fresh consent after reconnect', async () => {
    const { access, open, close, use } = fixture()
    access.setLease('lease-a')
    expect(await open()).toEqual(ready)
    access.setLease('lease-a')
    expect(await use(second)).toEqual(denied)
    await close(second)
    expect(await use()).toEqual({ ok: true, value: {} })
    await close()
    expect(await use()).toEqual(denied)
    expect(await open()).toEqual(ready)
    access.setLease('lease-b')
    expect(await use()).toEqual(denied)
    expect(await open()).toEqual(ready)
    access.setLease()
    expect(await use()).toEqual(denied)
    access.setLease('lease-b')
    expect(await use()).toEqual(denied)
  })

  it('expires the old client only after another client receives approval', async () => {
    const { access, open, use, emit, approveWeb } = fixture()
    access.setLease('lease-a')
    expect(await open()).toEqual(ready)
    approveWeb.mockResolvedValueOnce(false)
    expect(await open(second)).toEqual(denied)
    expect(emit).not.toHaveBeenCalled()
    expect(await use()).toEqual({ ok: true, value: {} })
    expect(await open(second)).toEqual(ready)
    expect(emit).toHaveBeenCalledExactlyOnceWith(first, { event: 'expired' })
    expect(await use()).toEqual(denied)
    expect(await use(second)).toEqual({ ok: true, value: {} })
  })

  it.each(['origin', 'cookie'])('refuses a decision after the Host %s changes during the prompt', async (field) => {
    const { access, options, open, use } = fixture()
    access.setLease('lease-a')
    const pending = open()
    if (field === 'origin') options.harnessUrl = () => 'http://127.0.0.1:8002'
    else options.harnessCookie = () => 'dsh-desktop-session=' + 'B'.repeat(43)
    expect(await pending).toEqual(denied)
    expect(await use()).toEqual(denied)
  })

  it('keeps an approved browser connected when a different browser cancels its pending prompt', async () => {
    const { access, open, close, use, emit, approveWeb } = fixture()
    access.setLease('lease-a')
    expect(await open()).toEqual(ready)
    const pending = open(second)
    await close(second)
    expect(approveWeb.mock.calls[1]?.[0].aborted).toBe(true)
    expect(await pending).toEqual(denied)
    expect(await use()).toEqual({ ok: true, value: {} })
    expect(await use(second)).toEqual(denied)
    expect(emit).not.toHaveBeenCalled()
  })

  it('resets the ten-minute idle deadline on traffic from the authorized browser only', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const { access, open, use, emit } = fixture()
    access.setLease('lease-a')
    expect(await open()).toEqual(ready)
    vi.advanceTimersByTime(599_999)
    expect(await use()).toEqual({ ok: true, value: {} })
    vi.advanceTimersByTime(599_999)
    expect(emit).not.toHaveBeenCalled()
    expect(await use(second)).toEqual(denied)
    vi.advanceTimersByTime(1)
    expect(emit).toHaveBeenCalledExactlyOnceWith(first, { event: 'expired' })
    expect(await use()).toEqual(denied)
  })
})
