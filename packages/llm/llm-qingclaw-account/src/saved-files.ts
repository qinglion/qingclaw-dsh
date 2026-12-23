/** Present only paths returned by successful local saves. Arguments are intentions, not receipts. */
import { z } from 'zod'

const path = z.string().min(1).max(4096)
const saved = z.object({ status: z.literal('completed'), data: z.array(z.object({ path, workspace_path: path })).min(1) })
const batch = z.object({ status: z.enum(['completed', 'partial']), results: z.array(z.unknown()) })
const queued = z.object({ status: z.enum(['queued', 'in_progress']) })
const document = z.object({ output_path: path, partial: z.boolean().optional(), page_count: z.number().int().nonnegative() })

type SavedFiles = { savedFiles: string[]; incomplete: boolean }

function receipt(value: string): unknown {
  try { return JSON.parse(value) } catch { return }
}

/**
 * Read the local export receipt after document recognition.
 * @param args - validated OCR arguments, which must explicitly request an export.
 * @param value - the receipt returned after the local export completed.
 * @returns saved paths and whether unresolved pages remain. Previews contribute no metadata.
 */
export function documentFiles(args: unknown, value: string): SavedFiles | null {
  if (!args || typeof args !== 'object' || !('output_path' in args) || typeof args.output_path !== 'string') return null
  const result = document.safeParse(receipt(value)).data
  return result ? { savedFiles: [result.output_path], incomplete: result.partial === true } : null
}

/**
 * Collect completed files from media generation and retrieval receipts.
 * @param _args - ignored, because a path requested by the model does not establish delivery.
 * @param value - a single generation receipt or a settled batch of receipts.
 * @returns locally saved paths. Queued or partial results still need follow-up.
 */
export function mediaFiles(_args: unknown, value: string): SavedFiles | null {
  const data = receipt(value)
  const group = batch.safeParse(data).data
  const savedFiles: string[] = []
  let incomplete = group?.status === 'partial'
  for (const item of group?.results ?? [data]) {
    const result = saved.safeParse(item).data
    if (result) savedFiles.push(...result.data.map(file => file.path))
    else if (group || queued.safeParse(item).success) incomplete = true
  }
  return savedFiles.length || incomplete ? { savedFiles, incomplete } : null
}
