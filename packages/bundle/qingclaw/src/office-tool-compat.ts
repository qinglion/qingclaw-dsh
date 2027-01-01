/** Resolve legacy Office calls before the agent records and dispatches them. */
import type { Context } from '@deepseek-ai/cordis'
import { isAgentLoopRequest, type StreamChunk } from '@deepseek-ai/dsh-llm'

const OFFICE_RENAMES = [
  ['office_render', 'document_render'],
  ['office_convert', 'document_convert'],
  ['office_recalculate', 'document_recalculate'],
] as const

const OFFICE_TOOLS = new Set<string>(['office_read', ...OFFICE_RENAMES.flat()])

/**
 * Recognize native Office declarations recorded before and after the tool rename.
 * @param name - tool name from a saved request header.
 * @returns whether the resumed session already loaded Office tools.
 */
export function isOfficeTool(name: unknown): boolean {
  return typeof name === 'string' && OFFICE_TOOLS.has(name)
}

/**
 * Resolve an Office name for discovery hints only, including optional Word tools.
 * @param name - exact tool name or shell lookup operand.
 * @returns the current spelling, without granting access or inferring activation.
 */
export function currentOfficeName(name: string): string | undefined {
  if (!isOfficeTool(name) && name !== 'word_format' && name !== 'word_layout_review') return
  return OFFICE_RENAMES.find(([legacy]) => legacy === name)?.[1] ?? name
}

function renameChunk(chunk: StreamChunk, names: ReadonlyMap<string, string>): StreamChunk {
  if (chunk.type === 'tool-call-delta' && chunk.name !== undefined) {
    const name = names.get(chunk.name)
    if (name !== undefined) return { ...chunk, name }
  } else if (chunk.type === 'block-end' && chunk.block.type === 'tool-call') {
    const name = names.get(chunk.block.name)
    if (name !== undefined) return { ...chunk, block: { ...chunk.block, name } }
  }
  return chunk
}

async function * renameCalls(stream: AsyncIterable<StreamChunk>, names: ReadonlyMap<string, string>): AsyncIterable<StreamChunk> {
  for await (const chunk of stream) yield renameChunk(chunk, names)
}

/**
 * Match only direct calls to tools declared for this step. The agent still
 * checks the original tool registry entry, approvals and guards at dispatch.
 * @param ctx - QingClaw distribution context.
 */
export function installOfficeToolCompat(ctx: Context): void {
  ctx.on('llm/stream', (options, next) => {
    if (!isAgentLoopRequest(options) || 'purpose' in options || options.tools === undefined) return next()
    const declared = new Set(options.tools.map(tool => tool.name))
    const names = new Map<string, string>()
    for (const [legacy, current] of OFFICE_RENAMES) {
      if (declared.has(current) && !declared.has(legacy)) names.set(legacy, current)
    }
    if (names.size === 0) return next()
    return renameCalls(next(), names)
  })
}
