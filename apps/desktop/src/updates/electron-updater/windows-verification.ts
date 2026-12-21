/** Enforce the same publisher policy for downloaded, cached and staged NSIS installers. */
import { HarnessError } from '@deepseek-ai/dsh-error'
import { win32 } from 'node:path'
import type { NsisUpdater } from 'electron-updater'
import type { UpdateDiagnostics } from '../../update-diagnostics.ts'
import { createWindowsSignatureVerifier } from './windows-signature.ts'

/** The pinned updater may skip its signature hook for a cached file or missing configuration. */
export class WindowsVerification {
  private publishers: string[] = []
  private verified = false
  private staging = false
  private readonly verify: NsisUpdater['verifyUpdateCodeSignature']

  /**
   * @param updater - Packaged Windows updater whose download hook is installed once.
   * @param diagnostics - Receives observations independently from authorization.
   */
  constructor(private readonly updater: NsisUpdater, diagnostics: UpdateDiagnostics) {
    const verify = createWindowsSignatureVerifier((result) => { diagnostics.signature(result) })
    this.verify = async (publishers, path) => {
      diagnostics.end()
      diagnostics.begin(this.staging ? 'reverify' : 'verify')
      const result = await verify(publishers, path)
      if (result !== null) throw new HarnessError('Windows update rejected', 'ERR_UPDATER_INVALID_SIGNATURE')
      this.verified = true
      if (this.staging) diagnostics.begin('stage')
      return result
    }
    updater.verifyUpdateCodeSignature = this.verify
  }

  /** @returns When the installed application's publisher policy has been validated, before download. */
  async begin(): Promise<void> {
    this.verified = false
    this.staging = false
    // The pinned 6.x declarations omit configOnDisk. The NSIS hook reads this same cached promise.
    const owner = this.updater as NsisUpdater & { configOnDisk: { value: Promise<{ publisherName?: string | string[] }> } }
    const { publisherName } = await owner.configOnDisk.value
    const publishers = Array.isArray(publisherName) ? publisherName : [publisherName]
    if (!publishers.length || !publishers.every((name): name is string => typeof name === 'string' && name.trim() !== '')) {
      throw new HarnessError('Missing Windows update publisher', 'ERR_UPDATER_SIGNATURE_UNVERIFIABLE')
    }
    this.publishers = publishers
  }

  /**
   * @param files - Main-owned paths returned by electron-updater, including pending-cache hits.
   * @returns Only once the installer has passed the verifier for this attempt.
   */
  async beforeStage(files: readonly string[]): Promise<void> {
    if (!this.verified) {
      const [file] = files
      if (!file || !win32.isAbsolute(file) || win32.extname(file).toLowerCase() !== '.exe') {
        throw new HarnessError('Missing Windows update installer', 'ERR_UPDATER_SIGNATURE_UNVERIFIABLE')
      }
      await this.verify(this.publishers, file)
    }
    this.staging = true
  }
}
