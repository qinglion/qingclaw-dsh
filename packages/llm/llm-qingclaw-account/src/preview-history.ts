/** Project completed Word layout checks onto DSH's existing, recoverable image handles. */
import type { RequestMessage, ToolCallId } from '@deepseek-ai/dsh-llm'

function officeInput(name: string, args: string): string | undefined {
  const convert = name === 'document_convert' || name === 'office_convert'
  if (!convert && name !== 'document_render' && name !== 'office_render') return
  let value: unknown
  try { value = JSON.parse(args) } catch (_incompleteArguments) { return }
  if (typeof value !== 'object' || value === null || !('input' in value) || typeof value.input !== 'string') return
  if (convert && (!('format' in value) || value.format !== 'pdf' || !/\.docx$/i.test(value.input))) return
  return value.input
}

// Request messages lack the session event's meta.file. Match the converter's
// own receipt and the exact input path. Unrecognized formats keep their pixels.
function temporaryPdf(input: string, text: string): string | undefined {
  const prefix = 'Converted ' + input + ' to pdf ('
  if (!text.startsWith(prefix)) return
  return /^\d+ bytes(?:, \d+ pages?)?\): ([^\r\n]+\.pdf)\r?\nCopy this temporary file /.exec(text.slice(prefix.length))?.[1]
}

/**
 * Keep a render batch through the next recorded assistant message. Subsequent requests retain
 * the tool pairing, document path, page labels and read-only image handles.
 * A new render or read_image still supplies pixels, even for the same attachment.
 * @param messages - immutable conversation projected by the session.
 * @returns wire-only history with earlier Word previews marked for omission.
 */
export function projectWordPreviews(messages: RequestMessage[]): RequestMessage[] {
  // Results after the last assistant have not been seen yet. Keep parallel
  // results together across retries without an assistant message.
  const boundary = messages.findLastIndex(message => message.role === 'assistant')
  let projected: RequestMessage[] | undefined
  const renders = new Set<ToolCallId>()
  const conversions = new Map<ToolCallId, string>()
  const wordPdfs = new Set<string>()
  for (let i = 0; i < boundary; ++i) {
    const message = messages[i]
    if (message?.role === 'assistant') {
      renders.clear()
      conversions.clear()
      for (const block of message.content) {
        if (block.type !== 'tool-call') continue
        const input = officeInput(block.name, block.arguments)
        if (input === undefined) continue
        if (block.name === 'document_convert' || block.name === 'office_convert') conversions.set(block.id, input)
        else if (/\.docx$/i.test(input) || wordPdfs.has(input)) renders.add(block.id)
      }
    }
    if (message?.role !== 'tool') continue
    const input = conversions.get(message.toolCallId)
    if (input !== undefined) {
      conversions.delete(message.toolCallId)
      const first = message.content[0]
      if (message.isError || first?.type !== 'text') continue
      const file = temporaryPdf(input, first.text)
      if (file !== undefined) wordPdfs.add(file)
    } else if (renders.delete(message.toolCallId) && !message.isError
      && message.content.some(block => block.type === 'image' && !block.offloaded)) {
      projected ??= messages.slice()
      projected[i] = {
        ...message,
        content: message.content.map(block => block.type === 'image' ? { ...block, offloaded: true } : block),
      }
    }
  }
  return projected ?? messages
}
