/** Present only paths returned by successful local saves. Arguments are intentions, not receipts. */
import { z } from 'zod'

const path = z.string().min(1).max(4096)
const saved = z.object({ status: z.literal('completed'), data: z.array(z.object({ path, workspace_path: path })).min(1) })
const batch = z.object({ status: z.enum(['completed', 'partial']), results: z.array(z.unknown()) })
const queued = z.object({ status: z.enum(['queued', 'in_progress']) })
const count = z.number().int().nonnegative()
const processing = z.object({
  cloud_ocr_pages: count.nullable().optional(),
  pdf_order_check_pages: z.array(z.number().int().positive()).optional(),
  pdf_order_check_pages_count: count.optional(),
})
const document = z.object({ output_path: path, partial: z.boolean().optional(), page_count: count, processing: processing.optional() })
const preview = processing.extend({ source_page_count: count, processed_pages: count, displayed_pages: count })

type SavedFiles = { savedFiles: string[]; incomplete: boolean }

function receipt(value: string): unknown {
  try { return JSON.parse(value) } catch { return }
}

// Local text can fill every page while a cloud order still needs verification.
// Long page lists are represented by a count and bounded ranges in tool replies.
function needsOrderCheck(info: z.infer<typeof processing> | undefined): boolean {
  return info?.cloud_ocr_pages === null || (info?.pdf_order_check_pages?.length ?? 0) > 0
    || (info?.pdf_order_check_pages_count ?? 0) > 0
}

/**
 * Read the local export receipt or the generated header of a document preview.
 * @param args - validated OCR arguments. Only an explicit export can contribute a path.
 * @param value - the export receipt or preview returned by the document tool.
 * @returns saved paths and whether the operation still needs review.
 */
export function documentFiles(args: unknown, value: string): SavedFiles | null {
  if (!args || typeof args !== 'object') return null
  if (!('output_path' in args) || args.output_path === undefined) {
    // Parse only the first line. Document text and notes cannot report orders or saved files.
    const end = value.indexOf('\n')
    const info = preview.safeParse(receipt(end < 0 ? value : value.slice(0, end))).data
    return needsOrderCheck(info) ? { savedFiles: [], incomplete: true } : null
  }
  if (typeof args.output_path !== 'string') return null
  const result = document.safeParse(receipt(value)).data
  if (!result) return null
  return { savedFiles: [result.output_path], incomplete: result.partial === true || needsOrderCheck(result.processing) }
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
