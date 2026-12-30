/** One recognition run. Counts are collected even when a later provider succeeds. @module */
import type { OcrPolicy } from './ocr-policy.ts'
import type { ResumeScope } from './ocr-resume.ts'

/** Execution-owned options, never accepted from model-supplied arguments. */
export interface OcrRun {
  readonly policy?: OcrPolicy
  readonly runtime?: string
  /** A waiting reader may consume the previous result without retrying its unconfirmed orders. */
  readonly deferPendingRetry?: boolean
  readonly resume?: ResumeScope
  /** Past declarations supplied by the Host, never by document arguments. */
  readonly previousCapabilities?: readonly string[]
  /** Offer one human decision for this request, excluding known pending pages. */
  readonly approveLegacyUpload?: (pages: readonly number[], signal: AbortSignal) => Promise<boolean>
  /** Read an existing settled PDF receipt without ever submitting a file. */
  readonly recoverPdf?: {
    origin: string
    read(id: string, key: string, signal: AbortSignal): Promise<unknown>
  }
  readonly trace?: OcrTrace
  /** Check the serialized upload against the current provider before recording a pending order. */
  readonly checkUpload?: (size: number) => void
}

/** Fixed categories prevent operating-system error strings from escaping the device. */
export class OcrTrace {
  /** First local recognition failure, or the latest successful status. */
  local: 'none' | 'ok' | 'partial' | 'unsupported' | 'language_missing' | 'self_test_failed' | 'timeout' | 'render_failed' | 'engine_error' = 'none'
  /** Cloud recognition status for the current document. */
  cloud: 'none' | 'ok' | 'timeout' | 'error' | 'order_conflict' = 'none'
  /** Count of number warnings encountered during recognition. */
  warnings = 0

  /**
   * Preserve the first failure across later successful batches.
   * @param status - normalized status reported for the current batch.
   */
  localResult(status: typeof this.local): void {
    if (this.local === 'none' || this.local === 'ok') this.local = status
  }

  /**
   * Classify only known native adapter failures.
   * @param error - local exception to classify without recording its message.
   */
  localFailure(error: unknown): void {
    const message = error instanceof Error ? error.message : ''
    if (message.includes('Chinese OCR language pack')) this.localResult('language_missing')
    else if (message.includes('Chinese text and number test')) this.localResult('self_test_failed')
    else if (message.includes('timed out')) this.localResult('timeout')
    else if (message.includes('could not recognize the selected')) this.localResult('render_failed')
    else this.localResult('engine_error')
  }
}
