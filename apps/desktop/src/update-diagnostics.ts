/** Associate observations with one checked target until retry, cancellation or installer handoff. */
import type { ClientDiagnosticEvent, ClientDiagnostics } from './client-diagnostics.ts'
import type { WindowsSignatureResult } from './updates/electron-updater/windows-signature.ts'

type Phase = Extract<ClientDiagnosticEvent['phase'], 'check' | 'download' | 'verify' | 'reverify' | 'inspect' | 'stage' | 'install' | 'configuration'>
type History = Pick<ClientDiagnostics, 'start' | 'record' | 'drain'>

/** Progress here is evidence for the report only. It cannot authorize a download or installation. */
export class UpdateDiagnostics {
  private id: string | undefined
  private phase: Phase = 'check'
  private since = 0
  private finished = false
  private signatureFailed = false

  /** @param history - Local history, omitted by isolated updater clients. */
  constructor(private readonly history?: History) {}

  /**
   * @param phase - Phase that started in the coordinator or the actual verifier.
   * @param version - Checked target if already known.
   */
  begin(phase: Phase, version?: string): void {
    if (this.id === undefined || phase === 'check' || phase === 'configuration') {
      this.id = this.history?.start('update', version)
      this.signatureFailed = false
    }
    this.phase = phase
    this.finished = false
    this.since = performance.now()
    if (this.id) this.history?.record(this.id, { phase, outcome: 'started' })
  }

  /**
   * @param targetVersion - Target learned from a completed check.
   * @param cancelled - True if the operation was retired without a verdict.
   */
  end(targetVersion?: string, cancelled = false): void {
    if (!this.id || this.finished) return
    this.history?.record(this.id, { phase: this.phase, outcome: cancelled ? 'cancelled' : 'succeeded',
      durationMs: Math.round(performance.now() - this.since), ...(targetVersion && { targetVersion }) })
    this.finished = true
  }

  /** @param result - Facts returned directly by the launched Windows verifier. */
  signature(result: WindowsSignatureResult): void {
    if (!this.id) return
    const { status, ...facts } = result
    this.signatureFailed = status !== 'valid'
    this.finished = true
    const verdict: ClientDiagnosticEvent = {
      phase: this.phase, outcome: this.signatureFailed ? 'failed' : 'succeeded',
      signatureStatus: status, ...facts,
    }
    if (status === 'valid' || status === 'publisher-mismatch') {
      this.history?.record(this.id, { ...verdict, signatureValid: true, publisherMatched: status === 'valid',
        ...(this.signatureFailed && { errorCode: 'ERR_UPDATER_INVALID_SIGNATURE' }) })
    } else if (status === 'invalid-signature') {
      this.history?.record(this.id, { ...verdict, signatureValid: false, errorCode: 'ERR_UPDATER_INVALID_SIGNATURE' })
    } else {
      this.history?.record(this.id, { ...verdict, errorCode: facts.errorCode ?? 'ERR_UPDATER_SIGNATURE_UNVERIFIABLE' })
    }
  }

  /**
   * @param error - Original failure, projected by the local history.
   * @param fallback - Owning operation if the completed phase has already returned.
   * @returns Local reference for the matching export, without any report contents.
   */
  fail(error: unknown, fallback: Phase): { diagnosticId?: string } {
    const id = this.id
    if (!id) return {}
    if (!this.signatureFailed) {
      this.history?.record(id, { phase: this.finished ? fallback : this.phase, outcome: 'failed', error,
        ...(!this.finished && { durationMs: Math.round(performance.now() - this.since) }) })
    }
    this.id = undefined
    return { diagnosticId: id }
  }

  /** @returns After a bounded attempt to retain the handoff across process exit. */
  async restarting(): Promise<void> {
    if (!this.id) return
    this.end()
    this.history?.record(this.id, { phase: 'restart', outcome: 'started' })
    await this.history?.drain()
  }
}
