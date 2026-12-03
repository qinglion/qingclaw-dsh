/** Complete, page-indexed OCR output for downstream document processing. @module */
import type { FileSystem, FsTarget } from '@deepseek-ai/dsh-fs'
import { LlmError } from '@deepseek-ai/dsh-llm'
import type { SandboxPolicyService } from '@deepseek-ai/dsh-sandbox-policy'
import type { Session } from '@deepseek-ai/dsh-session'
import { MediaArgumentError } from './media.ts'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Check every page before publishing any of the OCR response. */
function completePageCount(result: unknown): number {
  if (!isRecord(result)) throw new LlmError('OCR returned an invalid document response.', 'INVALID_RESPONSE')
  const { page_count: count, pages } = result
  if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 1
    || !Array.isArray(pages) || pages.length !== count) {
    throw new LlmError('OCR page count does not match the returned pages.', 'INVALID_RESPONSE')
  }

  for (const [index, page] of pages.entries()) {
    if (!isRecord(page) || page.index !== index || typeof page.text !== 'string') {
      throw new LlmError(`OCR page ${index + 1} has an invalid index or text.`, 'INVALID_RESPONSE')
    }
    if (page.finish_reason !== 'stop') {
      const reason = page.finish_reason === 'length' ? 'was truncated' : 'has no successful finish reason'
      throw new LlmError(`OCR page ${index + 1} ${reason}.`, 'INVALID_RESPONSE')
    }
  }
  return count
}

/**
 * Check the destination before a paid request, then create it atomically on a complete response.
 * @param files - filesystem serving this tool invocation.
 * @param input - resolved document being recognized.
 * @param outputPath - new JSON file requested by the caller.
 * @param options - input and output share the session working directory and cancellation signal.
 * @param policies - standing write policies when the filesystem confines writes.
 * @param session - session whose policy applies to this output.
 * @returns a writer producing a compact JSON receipt after the file has been created.
 */
export async function prepareOcrOutput(
  files: FileSystem,
  input: FsTarget,
  outputPath: string,
  options: { cwd?: string; signal?: AbortSignal },
  policies: SandboxPolicyService | undefined,
  session: Session | undefined,
): Promise<(result: Record<string, unknown>) => Promise<string>> {
  if (typeof outputPath !== 'string' || outputPath.trim().length === 0) {
    throw new MediaArgumentError('output_path must name a new JSON file.')
  }
  const output = await files.resolve(outputPath, options)
  if (output.targetKey === input.targetKey || await files.stat(output, options.signal) !== undefined) {
    throw new MediaArgumentError('output_path already exists. Choose a new file for the OCR result.')
  }
  if (files.sandboxMode !== undefined && policies === undefined) {
    throw new MediaArgumentError('The session write policy is unavailable for the OCR output file.')
  }
  const policy = files.sandboxMode === undefined ? undefined : policies?.resolve(session === undefined ? {} : { session })
  if (policy?.mode === 'read-only') throw new MediaArgumentError('The session is read-only and cannot save OCR output.')

  return async (result) => {
    const count = completePageCount(result)
    await files.writeText(output, JSON.stringify(result), { kind: 'createIfAbsent' }, options.signal, policy)
    return JSON.stringify({ output_path: output.displayPath, page_count: count })
  }
}
