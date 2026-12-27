/** Preserve the original output order and every recoverable image receipt. */
import { LlmError } from '@deepseek-ai/dsh-llm'
import { timeoutOf } from '@deepseek-ai/dsh-timeout'

/**
 * Drain all submissions before reporting a partial batch. The gateway may settle
 * a sibling after the first failure, so a rejected promise cannot end the batch.
 * @param requests - one independently billed operation per requested image, in input order.
 * @param signal - propagate cancellation, preserving recovery instructions for a batch timeout.
 * @returns the single receipt or the batch with one-based failure positions.
 */
export async function imageResults(requests: Promise<string>[], signal: AbortSignal): Promise<string> {
  if (requests.length === 1 && requests[0]) return requests[0]
  const results: { status: string }[] = []
  const failures: { index: number; error: string }[] = []
  const settled = await Promise.allSettled(requests)
  if (!timeoutOf(signal, 'IMAGE_BATCH_TIMEOUT')) signal.throwIfAborted()
  for (const [index, entry] of settled.entries()) {
    if (entry.status === 'fulfilled') {
      results.push(JSON.parse(entry.value) as { status: string })
    } else {
      const cause: unknown = entry.reason
      failures.push({ index: index + 1, error: cause instanceof Error ? cause.message : String(cause) })
    }
  }
  if (!failures.length) {
    const saved = results.filter(result => result.status === 'completed').length
    let status = 'completed'
    if (saved < results.length) {
      if (saved) status = 'partial'
      else if (results.every(result => result.status === 'queued')) status = 'queued'
      else status = 'in_progress'
    }
    return JSON.stringify({ status, results })
  }
  const error = failures.map(item => '第' + String(item.index) + '张：' + item.error).join('；')
  if (!results.length) {
    const first = settled[0]
    if (first?.status === 'rejected' && first.reason instanceof LlmError) {
      throw LlmError.fromFailure({ ...first.reason.failure, message: error }, { cause: first.reason })
    }
    throw new LlmError(error, 'UNKNOWN')
  }
  return JSON.stringify({ status: 'partial', results, failures, error })
}
