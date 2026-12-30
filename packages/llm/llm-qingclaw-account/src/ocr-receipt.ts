/** Reuse settled PDF results under the original account and order. @module */
import { LlmError } from '@deepseek-ai/dsh-llm'
import { z } from 'zod'
import type { ToolKeys } from './gateway-tools.ts'
import { readBody } from './gateway-response.ts'
import { waitForRequest } from './network-recovery.ts'
import { cloudOcrDocument, type OcrPage } from './ocr-output.ts'
import type { BatchRead } from './pdf-batches.ts'
import { identifyToolClient } from './tool-client.ts'

/** One random order key, never a URL parameter, diagnostic field or tool argument. */
export const recoveryHeader = 'X-QingClaw-OCR-Recovery-Key'
const maxReceiptBytes = 48 * 1024 * 1024
const receipt = z.object({
  page_count: z.number().int().positive(),
  pages: z.array(z.object({ index: z.number().int().nonnegative(), text: z.string(), finish_reason: z.string().optional() })),
})

/**
 * Look up a settled receipt directly on the authenticated gateway.
 * @param keys - current desktop gateway credentials.
 * @param baseURL - inference endpoint used by the uploading client.
 * @param login - login captured before resolving the file.
 * @param id - locally journaled order ID.
 * @param secret - receipt key journaled before dispatch.
 * @param signal - cancellation of the document read.
 * @param timeoutMs - maximum wait for this read-only lookup.
 * @returns the original response or undefined if the order cannot be recovered.
 */
export async function fetchPdfReceipt(
  keys: ToolKeys, baseURL: string, login: string, id: string, secret: string, signal: AbortSignal, timeoutMs: number,
): Promise<unknown> {
  signal.throwIfAborted()
  const limited = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
  try {
    const grant = await waitForRequest(keys.resolveBound(login), limited)
    if (!grant?.directTools || grant.sessionKey !== login) return
    const check = async () => {
      if (!await keys.isCurrent(grant, 'request', limited)) {
        throw new LlmError('QingClaw account changed during receipt retrieval.', 'ABORTED')
      }
      limited.throwIfAborted()
    }
    await check()
    const headers = new Headers({
      authorization: 'Bearer ' + grant.key, 'X-QingClaw-Request-ID': id, [recoveryHeader]: secret,
    })
    identifyToolClient(headers)
    const result = await fetch(new URL('/auth-api/v0/dsh/tools/ocr/result', new URL(baseURL).origin), {
      method: 'GET', headers, redirect: 'error', cache: 'no-store', credentials: 'omit', signal: limited,
    })
    if (result.status !== 200 || result.headers.get('X-QingClaw-Request-ID') !== id) {
      await result.body?.cancel()
      return
    }
    const body = await readBody(result, maxReceiptBytes)
    await check()
    return body
  } catch (error) {
    signal.throwIfAborted()
    if (error instanceof LlmError && error.code === 'ABORTED') throw error
    // A lookup failure leaves the order pending. No new submission is authorized.
    return undefined
  }
}

/**
 * Restore overlapping paid batches before deciding which pages still need recognition.
 * @param request - locked PDF read with the exact source, account and recognition settings.
 * @param total - verified original page count.
 * @param requested - original pages visible to this read.
 * @returns existing pages plus any complete, durably recovered receipts.
 */
export async function restorePdfPages(
  request: BatchRead, total: number, requested: readonly number[],
): Promise<ReadonlyMap<number, OcrPage> | undefined> {
  const { run, pending, signal, args, cached } = request
  if (!run.resume || !run.recoverPdf || args.source === 'local' || !pending.size) return cached
  const selected = new Set(requested)
  let restored: Map<number, OcrPage> | undefined
  for (const [name, order] of pending) {
    const { indexes, recovery } = order
    if (!recovery || recovery.origin !== run.recoverPdf.origin || !order.blocked) continue
    if (indexes.length && !indexes.some(i => selected.has(i))) continue
    signal.throwIfAborted()
    const body = await run.recoverPdf.read(order.id, recovery.key, signal)
    signal.throwIfAborted()
    const parsed = receipt.safeParse(body)
    if (!parsed.success) continue
    const originals = indexes.length ? indexes : Array.from({ length: total }, (_, index) => index)
    const { page_count, pages } = parsed.data
    if (page_count !== originals.length || pages.length !== page_count || pages.some((p, i) => p.index !== i)) continue
    if (new Set(originals).size !== originals.length || originals.some(i => !Number.isSafeInteger(i) || i < 0 || i >= total)) continue
    const cloud = cloudOcrDocument(parsed.data, args.quality)
    const mapped = cloud.pages.map((page, offset) => {
      const index = originals[offset]
      if (index === undefined) throw new LlmError('Missing source page in recovered OCR batch.', 'INVALID_RESPONSE')
      return { ...page, index }
    })
    await request.input.verify(signal)
    if (run.resume.isCurrent && !await run.resume.isCurrent()) {
      throw new LlmError('QingClaw account changed before saving the receipt.', 'ABORTED')
    }
    signal.throwIfAborted()
    pending.delete(name)
    request.checkpoint(total, mapped, originals)
    restored ??= new Map(cached)
    for (const page of mapped) restored.set(page.index, page)
  }
  return restored ?? cached
}
