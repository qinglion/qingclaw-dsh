/** Sealing for the persisted phone pairing, which carries a remote-access credential. */
import { safeStorage } from 'electron'
import type { PairingCipher } from './pairing-store.ts'

/**
 * Choose the strongest sealing the platform offers.
 *
 * The platform key store seals the credential when available; otherwise the
 * existing owner-only storage remains available on platforms other than macOS.
 * @param platform - macOS requires Keychain encryption for persisted pairings.
 * @returns sealing helpers, or null when macOS cannot protect a saved pairing.
 */
export function pairingCipher(platform: NodeJS.Platform): PairingCipher | null {
  if (safeStorage.isEncryptionAvailable()) {
    return {
      seal: plaintext => 'encrypted:' + safeStorage.encryptString(plaintext).toString('base64'),
      unseal: (value) => {
        if (!value.startsWith('encrypted:')) return undefined
        try {
          return safeStorage.decryptString(Buffer.from(value.slice('encrypted:'.length), 'base64'))
        } catch {
          // A rotated or unavailable key-store entry is expected; the phone scans again.
          return undefined
        }
      },
    }
  }
  if (platform === 'darwin') return null
  return {
    seal: plaintext => 'plain:' + Buffer.from(plaintext, 'utf8').toString('base64'),
    unseal: value => value.startsWith('plain:')
      ? Buffer.from(value.slice('plain:'.length), 'base64').toString('utf8')
      : undefined,
  }
}
