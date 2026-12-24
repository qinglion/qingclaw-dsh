/** Phone pairing for this distribution, built from the shell's own state. */
import type { BrowserWindow } from 'electron'
import type { PlatformSession } from '@deepseek-ai/dsh-deepseek-account/types'
import { DesktopMobileAccount, registerMobileRoom } from '../mobile-account.ts'
import { MobilePairingWindow } from '../mobile-pairing-window.ts'
import { PairingStore, type PairingCipher } from './pairing-store.ts'
import { RemoteMobileBridge } from './remote-mobile-bridge.ts'
import { pairingCipher } from './pairing-cipher.ts'
import { requestPairingKeychainAccess, requestWebAccess } from './pairing-keychain-dialog.ts'

/** Shell facts the pairing feature reads; every one is a live lookup. */
export interface PhoneAccountDeps {
  /** Public platform origin sealed into this build, or its environment override. */
  readonly platformOrigin: () => string
  /** Main window for a pairing confirmation when the desktop restores its login. */
  readonly mainWindow: () => BrowserWindow | undefined
  /** Pairing record path under the Desktop user data directory. */
  readonly pairingPath: string
  /** Platform stylesheet the pairing page renders with. */
  readonly designCss: () => string
  /** Host origin while the backend is ready, so the phone can reach this desktop. */
  readonly harnessUrl: () => string | undefined
  /** Host authentication cookie while the backend is ready. */
  readonly harnessCookie: () => string | undefined
  /** Active shell language, narrowed to the pairing page's two languages. */
  readonly locale: () => 'zh' | 'en'
}

/**
 * Create the phone pairing owner and its window factory.
 * @param deps - the shell facts each pairing session reads.
 * @param platform - current OS, which determines how the shell requests Keychain access.
 * @returns the account owner the shell drives with sessions and lifecycle calls.
 */
export function createPhoneAccount(deps: PhoneAccountDeps, platform = process.platform): DesktopMobileAccount {
  // The choice lasts for this launch. A null cipher keeps new pairings in memory.
  let cipher: PairingCipher | null | undefined
  return new DesktopMobileAccount((account: PlatformSession, signal: AbortSignal) => {
    const origin = deps.platformOrigin()
    let pending: Promise<PairingCipher | null> | undefined
    async function selectCipher(): Promise<PairingCipher | null> {
      if (platform === 'darwin') {
        const allowed = await requestPairingKeychainAccess(deps.locale(), deps.mainWindow, signal)
        signal.throwIfAborted()
        if (!allowed) {
          cipher = null
          await store.clear().catch((error: unknown) => {
            console.error('desktop: could not remove the saved phone pairing', error)
          })
          return null
        }
      }
      cipher = pairingCipher(platform)
      return cipher
    }
    function resolveCipher(): Promise<PairingCipher | null> {
      signal.throwIfAborted()
      if (cipher !== undefined) return Promise.resolve(cipher)
      pending ??= selectCipher().finally(() => { pending = undefined })
      return pending
    }
    const store = new PairingStore({ path: deps.pairingPath, origin, accountId: account.userId, cipher: resolveCipher })
    const bridge = new RemoteMobileBridge({
      platformOrigin: origin,
      desktopTheme: deps.designCss(),
      createRoom: signal => registerMobileRoom(origin, account, signal),
      harnessUrl: deps.harnessUrl,
      harnessCookie: deps.harnessCookie,
      locale: deps.locale,
      approveWeb: stop => requestWebAccess(deps.locale(), deps.mainWindow(), AbortSignal.any([signal, stop])),
      pairing: store,
      sessionOnly: () => cipher === null,
    })
    const window = new MobilePairingWindow(bridge)
    return {
      restore: () => bridge.restore(),
      open: async (parent, title) => {
        await resolveCipher()
        signal.throwIfAborted()
        await window.open(parent, title)
      },
      dispose: options => window.dispose(options),
    }
  })
}
