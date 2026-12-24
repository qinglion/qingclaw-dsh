/** One short-lived owner approval, bound to the current signed-in phone and Desktop Host. */
import type { MobileHostOptions } from './mobile-host.ts'
import { RemoteWebPlugin } from './remote-web.ts'

type Frame = Record<string, unknown>
const clientIdPattern = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/iu
const denied = { ok: false, error: 'Remote preview unavailable.' }
const approvalTimeout = 25_000
const idleTimeout = 10 * 60_000

/** Desktop UI and local Host access, neither of which crosses the relay. */
export interface RemoteWebOptions extends MobileHostOptions {
  /** Ask for owner access independently of ordinary chat pairing. */
  approveWeb?: (signal: AbortSignal) => Promise<boolean>
}

/** Stop an old grant before a new account, phone, or Host can use it. */
export class RemoteWebAccess {
  private lease: string | undefined
  private active: { id: string; plugin: RemoteWebPlugin } | undefined
  private pending: { id: string; abort: AbortController } | undefined
  private expiry: ReturnType<typeof setTimeout> | undefined

  /**
   * @param options - local approval and Host accessors.
   * @param emit - relay sink for the active Web connection.
   */
  constructor(private readonly options: RemoteWebOptions, private readonly emit: (id: string, value: Frame) => void) {}

  /** The last server grant, used to discard queued writes when the phone changes. */
  get currentLease(): string | undefined { return this.lease }

  /**
   * @param lease - opaque grant from the site, absent on earlier servers or when access ends.
   */
  setLease(lease?: string): void {
    if (this.lease === lease) return
    this.close()
    this.lease = lease
  }

  private close(): void {
    this.pending?.abort.abort()
    this.pending = undefined
    clearTimeout(this.expiry)
    const active = this.active
    this.active = undefined
    active?.plugin.stop()
  }

  private refresh(): void {
    clearTimeout(this.expiry)
    this.expiry = setTimeout(() => {
      const id = this.active?.id
      this.close()
      if (id) this.emit(id, { event: 'expired' })
    }, idleTimeout)
    this.expiry.unref()
  }

  /**
   * @param method - website-approved Web verb.
   * @param payload - request from one bound browser.
   * @returns a chat relay reply. The capability probe never authorizes a connection.
   */
  async request(method: string, payload: Frame): Promise<Frame> {
    const { clientId, ...body } = payload
    if (!this.lease || !this.options.approveWeb || typeof clientId !== 'string' || !clientIdPattern.test(clientId)) return denied
    if (method === 'web.close') {
      if (clientId === this.pending?.id) {
        this.pending.abort.abort()
        this.pending = undefined
      }
      if (clientId === this.active?.id) this.close()
      return { ok: true }
    }
    if (method === 'web.open') {
      if (body.probe === true) return { ok: true, value: { protocol: 1 } }
      if (this.pending) return denied
      const origin = this.options.harnessUrl()
      const cookie = this.options.harnessCookie()
      if (!origin || !cookie) return denied
      const pending = { id: clientId, abort: new AbortController() }
      this.pending = pending
      const signal = AbortSignal.any([pending.abort.signal, AbortSignal.timeout(approvalTimeout)])
      try {
        const approved = await this.options.approveWeb(signal)
        if (!approved || signal.aborted || this.pending !== pending ||
          this.options.harnessUrl() !== origin || this.options.harnessCookie() !== cookie) return denied
        this.pending = undefined
        const previous = this.active
        this.close()
        if (previous) this.emit(previous.id, { event: 'expired' })
        const plugin = new RemoteWebPlugin(this.options, (value) => {
          if (this.active?.plugin === plugin) this.emit(clientId, value)
        })
        this.active = { id: clientId, plugin }
        this.refresh()
        return { ok: true, value: { protocol: 1 } }
      } finally {
        if (this.pending === pending) this.pending = undefined
      }
    }
    const active = this.active
    if (method !== 'web.request' || active?.id !== clientId) return denied
    this.refresh()
    const value = await active.plugin.request(body)
    return this.active === active ? { ok: true, value } : denied
  }
}
