import { HarnessError } from '@deepseek-ai/dsh-error'
import type { PlatformSession } from '@deepseek-ai/dsh-deepseek-account/types'
import type { BrowserWindow } from 'electron'
import { QINGCLAW_DESKTOP_DISTRIBUTION } from './distribution.ts'

/** The desktop grant stays at its original website. The bridge receives only the room-scoped response. */
export async function registerMobileRoom(origin: string, account: PlatformSession, signal: AbortSignal,
  request: typeof fetch = fetch): Promise<unknown> {
  const { test, production } = QINGCLAW_DESKTOP_DISTRIBUTION.services.platformOrigins
  if (origin !== account.origin || (origin !== test && origin !== production)) throw new HarnessError('Sign in required', 'ACCOUNT_SIGN_IN_REQUIRED')
  const headers = new Headers(account.requestHeaders)
  headers.set('x-dsh-auth-token', account.token)
  headers.set('accept', 'application/json')
  const response = await request(new URL('/auth-api/v0/dsh/mobile/rooms', origin), {
    method: 'POST', headers, signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
    redirect: 'error', credentials: 'omit', cache: 'no-store',
  })
  if (!response.ok) {
    await response.body?.cancel()
    if (response.status === 401 || response.status === 403) throw new HarnessError('Sign in required', 'ACCOUNT_SIGN_IN_REQUIRED')
    if ([404, 405, 503].includes(response.status)) throw new HarnessError('Service unavailable', 'MOBILE_PAIRING_UNAVAILABLE')
    throw new HarnessError('Connection failed', 'MOBILE_PAIRING_FAILED')
  }
  return response.json()
}

/** One account session's live pairing: the relay serving the phone and its management window. */
export interface DesktopMobilePairing {
  /** Reattaches the stored room so a phone that paired before a restart keeps its link. */
  restore(): Promise<void>
  /**
   * @param parent - window that owns the management page.
   * @param title - localized window title.
   */
  open(parent: BrowserWindow, title: string): Promise<void>
  /**
   * @param options - `preserveRoom` keeps the room and its stored credential for the next start.
   */
  dispose(options?: { preserveRoom?: boolean }): Promise<void>
}

/**
 * Owns the phone pairing of the signed-in account.
 *
 * A saved pairing can resume after the application restarts. A temporary pairing ends when
 * its desktop session closes. Signing out or explicitly disconnecting revokes a live room.
 */
export class DesktopMobileAccount {
  private account: PlatformSession | null = null
  private pairing: DesktopMobilePairing | undefined
  private closing: Promise<void> = Promise.resolve()
  private generation = 0
  private lifetime: AbortController | undefined

  constructor(private readonly createPairing: (account: PlatformSession, signal: AbortSignal) => DesktopMobilePairing) {}

  setSession(next: PlatformSession | null): Promise<void> {
    const previous = this.account
    this.account = next
    if (previous?.token === next?.token && previous?.origin === next?.origin
      && (!previous?.userId || !next?.userId || previous.userId === next.userId)) return this.closing
    this.lifetime?.abort()
    const generation = ++this.generation
    const pairing = this.pairing
    const pending = this.closing
    this.pairing = undefined
    this.closing = (async () => {
      await pending
      // Signing out revokes the phone; any other replacement only detaches this process.
      await pairing?.dispose({ preserveRoom: next !== null }).catch(() => undefined)
      if (generation !== this.generation || this.account === null) return
      this.lifetime = new AbortController()
      const created = this.createPairing(this.account, this.lifetime.signal)
      this.pairing = created
      await created.restore().catch(() => undefined)
    })()
    return this.closing
  }

  async open(parent: BrowserWindow, title: string): Promise<void> {
    const generation = this.generation
    await this.closing
    const pairing = this.pairing
    if (generation !== this.generation || pairing === undefined || this.account === null) {
      throw new HarnessError('Sign in to QingClaw to connect a phone', 'ACCOUNT_SIGN_IN_REQUIRED')
    }
    await pairing.open(parent, title)
  }

  /**
   * @param options - `preserveRoom` keeps the pairing alive for the next application start.
   * @returns resolution once the pairing detached.
   */
  close(options?: { preserveRoom?: boolean }): Promise<void> {
    this.lifetime?.abort()
    this.generation++
    const pairing = this.pairing
    const previous = this.closing
    this.pairing = undefined
    this.closing = (async () => {
      await previous
      await pairing?.dispose(options).catch(() => undefined)
    })()
    return this.closing
  }
}
