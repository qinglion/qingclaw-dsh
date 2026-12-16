/**
 * OpenClacky Claude: the provider's Bedrock Converse route, spoken over the
 * gateway's `/model/<id>/converse-stream` SSE endpoint.
 *
 * Only `abs-claude-*` ids reach this transport; every other id is served by the
 * OpenAI-compatible routes that `adapter.ts` dispatches to.
 *
 * @module @qinglion/dsh-llm-openclacky/converse
 */
import {
  attributionHeaders, LlmAdapter, LlmError, ReasoningEffortId, ToolCallId,
} from '@deepseek-ai/dsh-llm'
import type {
  ContentBlock, FinishReason, GenerateOptions, ImageBlock, LlmModelInfo, LlmReasoningEffortInfo,
  LlmProviderInfo, LlmResolvedModelInfo, ModelModality, RequestMessage, StreamChunk, TextBlock,
  TokenUsage, ToolCallBlock, ToolResultMessage, ToolSchema,
} from '@deepseek-ai/dsh-llm'

import { documentRenderResults } from '@qinglion/dsh-qingclaw-document-previews'
import { MODELS } from './catalog.ts'
import type { ConverseImage, ConverseModel, ConverseRouteConfig } from './types.ts'

/** Model ids served when neither the route configuration nor the shipped catalog names any. */
const FALLBACK_MODEL_IDS: readonly string[] = [
  'abs-claude-fable-5-2',
  'abs-claude-fable-5-1',
  'abs-claude-fable-5',
  'abs-claude-opus-5-5',
  'abs-claude-opus-5',
  'abs-claude-opus-4-8',
  'abs-claude-opus-4-7',
  'abs-claude-sonnet-5-5',
  'abs-claude-sonnet-5',
  'abs-claude-sonnet-4-6',
  'abs-claude-haiku-5-5',
  'abs-claude-haiku-4-5',
]

/** Context window assumed for a model entry that declares none. */
const DEFAULT_CONTEXT_WINDOW = 200_000
/** Output-token cap assumed for a model entry that declares none. */
const DEFAULT_MAX_TOKENS = 8_192
/** Request budget used when the route configuration declares none. */
const DEFAULT_TIMEOUT_MS = 300_000
/** Request modalities assumed for a model entry that declares none. */
const DEFAULT_INPUT: readonly ModelModality[] = ['text', 'image']
/** Reasoning levels every Converse model advertises. */
const DEFAULT_REASONING_EFFORTS: readonly LlmReasoningEffortInfo[] = [
  { id: ReasoningEffortId('low'), name: 'Low', description: 'Prefer for routine or latency-sensitive tasks.' },
  { id: ReasoningEffortId('medium'), name: 'Medium', description: 'The default balance for most tasks.' },
  { id: ReasoningEffortId('high'), name: 'High', description: 'Reserve for the hardest quality-first tasks.' },
]
/** Converse image formats accepted for inline base64 sources. */
const IMAGE_FORMATS: ReadonlyMap<string, string> = new Map([
  ['image/png', 'png'],
  ['image/jpeg', 'jpeg'],
  ['image/jpg', 'jpeg'],
  ['image/gif', 'gif'],
  ['image/webp', 'webp'],
])

/** Resolver the route configuration supplies for one image block's inline bytes. */
type ImagesHook = (block: ImageBlock) => ConverseImage | undefined

/** One normalized model entry this route advertises. */
interface CatalogEntry {
  /** Model id sent to the gateway. */
  readonly id: string
  /** Selector label. */
  readonly name: string
  /** Maximum combined request and response context in tokens. */
  readonly contextWindow: number
  /** Maximum output tokens for one request. */
  readonly maxTokens: number
  /** Request modalities this model accepts. */
  readonly input: readonly ModelModality[]
}

/** A text or image block in a user message or tool result. */
type ConverseContent =
  | { text: string }
  | { image: { format: string; source: { bytes: string } } }

/** One Converse content block a request carries. */
type ConverseBlock =
  | ConverseContent
  | { toolUse: { toolUseId: string; name: string; input: Record<string, unknown> } }
  | { toolResult: { toolUseId: string; content: ConverseContent[]; status?: 'error' } }
  | { cachePoint: { type: 'default' } }

/** One request turn; Converse requires alternation starting with `user`. */
interface ConverseTurn {
  role: 'user' | 'assistant'
  content: ConverseBlock[]
}

/** One Converse tool declaration. */
interface ConverseToolSpec {
  toolSpec: {
    name: string
    description: string
    inputSchema: { json: Record<string, unknown> }
  }
}

/** JSON body submitted to the Converse streaming endpoint. */
interface ConverseRequest {
  messages: ConverseTurn[]
  inferenceConfig: {
    maxTokens: number
    temperature?: number
    stopSequences?: string[]
  }
  system?: { text: string }[]
  toolConfig?: { tools: ConverseToolSpec[] }
  additionalModelRequestFields?: {
    thinking: { type: 'adaptive' }
    output_config: { effort: string }
  }
  stream?: true
}

/** One decoded SSE frame: its Converse event name and JSON payload. */
interface SseFrame {
  /** Converse event name, inferred from the payload when the frame carries no `event:` line. */
  readonly event: string
  /** Decoded payload; `unknown` until a reader narrows it. */
  readonly data: unknown
}

/** Block kinds the Converse stream assembles. */
type BlockType = 'text' | 'reasoning' | 'tool-call'

/** One response block being assembled; `index` is assigned when the harness block starts. */
interface BlockState {
  readonly providerIndex: number
  index: number
  type: BlockType | undefined
  text: string
  id: string | undefined
  name: string | undefined
  json: string
  closed: boolean
}

/** Read decoded JSON as a string-keyed record; undefined for every other value. */
function recordOf(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null ? value as Record<string, unknown> : undefined
}

/** Accept only positive safe integers.
 * @param value - candidate number.
 * @param fallback - value used when the candidate is unusable.
 * @returns the validated number.
 */
function positiveInteger(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : fallback
}

/** Count one provider usage field.
 * @param value - provider counter.
 * @returns the counter, or zero.
 */
function countOf(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0
}

/** Keep the modalities the harness understands.
 * @param value - configured input modalities.
 * @returns at least one accepted modality.
 */
function modalities(value: readonly ModelModality[]): readonly ModelModality[] {
  const kept = value.filter(modality => DEFAULT_INPUT.includes(modality))
  return kept.length > 0 ? kept : [...DEFAULT_INPUT]
}

/** Normalize one route-configured model entry; undefined when it names no id.
 * @param model - configured model entry.
 * @returns the normalized entry, or undefined when the entry carries no id.
 */
function entryOf(model: ConverseModel): CatalogEntry | undefined {
  if (model.id.length === 0) return undefined
  return {
    id: model.id,
    name: model.name.length > 0 ? model.name : model.id,
    contextWindow: positiveInteger(model.contextWindow, DEFAULT_CONTEXT_WINDOW),
    maxTokens: positiveInteger(model.maxTokens, DEFAULT_MAX_TOKENS),
    input: modalities(model.input),
  }
}

/** Normalize one bare model id with the route defaults.
 * @param id - model id from a request.
 * @returns the normalized entry.
 */
function entryForId(id: string): CatalogEntry {
  return {
    id,
    name: id,
    contextWindow: DEFAULT_CONTEXT_WINDOW,
    maxTokens: DEFAULT_MAX_TOKENS,
    input: [...DEFAULT_INPUT],
  }
}

/** Map Converse usage onto the harness's disjoint token accounting.
 * @param raw - provider usage object, when reported.
 * @returns token usage with an aggregate total.
 */
function tokenUsage(raw: unknown): TokenUsage {
  const source = recordOf(raw) ?? {}
  const inputTokens = countOf(source.inputTokens)
  const outputTokens = countOf(source.outputTokens)
  const cacheReadTokens = countOf(source.cacheReadInputTokens)
  const cacheWriteTokens = countOf(source.cacheWriteInputTokens)
  const usage: TokenUsage = { inputTokens, outputTokens }
  if (cacheReadTokens > 0) usage.cacheReadTokens = cacheReadTokens
  if (cacheWriteTokens > 0) usage.cacheWriteTokens = cacheWriteTokens
  usage.totalTokens = countOf(source.totalTokens) || inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens
  return usage
}

/** Parse a historical tool-call argument string without losing the turn.
 * @param argumentsText - raw JSON produced by the model.
 * @returns the parsed object, or an empty object when it is not a JSON object.
 */
function toolInput(argumentsText: string): Record<string, unknown> {
  if (argumentsText.length === 0) return {}
  try {
    const parsed: unknown = JSON.parse(argumentsText)
    return recordOf(parsed) ?? {}
  } catch (_invalidToolArguments) {
    return {}
  }
}

/** Join the text blocks of one message.
 * @param content - message content blocks.
 * @returns the joined text, empty when the message carries none.
 */
function textOf(content: readonly ContentBlock[]): string {
  return content.filter((block): block is TextBlock => block.type === 'text').map(block => block.text).join('\n')
}

/** Convert a harness image block, or its placeholder when no byte resolver is configured.
 * @param block - the image block.
 * @param images - optional resolver returning base64 bytes and format.
 * @returns one Converse content block.
 */
function imageBlock(block: ImageBlock, images: ImagesHook | undefined): ConverseContent {
  if (images === undefined || block.offloaded) return { text: '[image omitted]' }
  let resolved: unknown
  try {
    resolved = images(block)
  } catch (_imageUnavailable) {
    return { text: '[image omitted]' }
  }
  if (resolved === undefined || resolved === null) return { text: '[image omitted]' }
  const fields = recordOf(resolved)
  const bytes = typeof resolved === 'string' ? resolved : fields?.bytes
  if (typeof bytes !== 'string' || bytes.length === 0) return { text: '[image omitted]' }
  const format = typeof fields?.format === 'string' ? fields.format : IMAGE_FORMATS.get(block.attachment.mediaType) ?? 'png'
  return { image: { format, source: { bytes } } }
}

/** Convert user content to Converse user blocks.
 * @param content - user message content.
 * @param images - optional image byte resolver.
 * @returns Converse content blocks.
 */
function userBlocks(content: readonly ContentBlock[], images: ImagesHook | undefined): ConverseContent[] {
  const blocks: ConverseContent[] = []
  for (const block of content) {
    switch (block.type) {
      case 'text':
        if (block.text.length > 0) blocks.push({ text: block.text })
        break
      case 'image':
        blocks.push(imageBlock(block, images))
        break
      case 'file':
        // Converse has no file content type; the harness projects files to text beforehand.
        blocks.push({ text: '[file omitted]' })
        break
      default:
        // Developer-only blocks (tool additions/removals) are not model input on this route.
        break
    }
  }
  return blocks
}

/** Convert assistant content to Converse assistant blocks.
 * @param content - assistant message content.
 * @returns Converse content blocks; reasoning blocks are not replayed.
 */
function assistantBlocks(content: readonly ContentBlock[]): ConverseBlock[] {
  const blocks: ConverseBlock[] = []
  for (const block of content) {
    if (block.type === 'text') {
      if (block.text.length > 0) blocks.push({ text: block.text })
    } else if (block.type === 'tool-call') {
      blocks.push({ toolUse: { toolUseId: String(block.id), name: block.name, input: toolInput(block.arguments) } })
    }
  }
  return blocks
}

/** Build one Converse tool result for a tool-role message.
 * @param message - the tool-role message.
 * @param images - supplied only for successful document renders on vision models.
 * @returns a toolResult content block.
 */
function toolResultBlock(message: ToolResultMessage, images?: ImagesHook): ConverseBlock {
  const content = images ? userBlocks(message.content, images) : [{ text: textOf(message.content) || '(no output)' }]
  const result: { toolUseId: string; content: ConverseContent[]; status?: 'error' } = {
    toolUseId: message.source.callId,
    content: content.length > 0 ? content : [{ text: '(no output)' }],
  }
  if (message.isError === true) result.status = 'error'
  return { toolResult: result }
}

/** Turn harness messages into alternating Converse turns.
 * @param messages - request messages.
 * @param images - optional image byte resolver.
 * @param allowRenders - whether the selected catalog entry explicitly accepts images.
 * @returns turns starting with user, with consecutive same-role turns merged.
 */
function converseMessages(messages: readonly RequestMessage[], images: ImagesHook | undefined, allowRenders: boolean): ConverseTurn[] {
  const turns: ConverseTurn[] = []
  const renders = allowRenders && images ? documentRenderResults(messages) : undefined
  const push = (role: ConverseTurn['role'], blocks: ConverseBlock[]): void => {
    if (blocks.length === 0) return
    const last = turns[turns.length - 1]
    if (last !== undefined && last.role === role) last.content.push(...blocks)
    else turns.push({ role, content: blocks })
  }
  for (const message of messages) {
    switch (message.role) {
      case 'system':
      case 'developer':
        continue
      case 'user':
        push('user', userBlocks(message.content, images))
        continue
      case 'assistant':
        push('assistant', assistantBlocks(message.content))
        continue
      case 'tool': {
        push('user', [toolResultBlock(message, renders?.has(message) ? images : undefined)])
        continue
      }
      default:
        // Merge-extensible roles this route does not send.
        break
    }
  }
  // Converse requires alternation starting with user; merged history cannot open on an assistant turn.
  while (turns.length > 0 && turns[0]?.role !== 'user') turns.shift()
  return turns
}

/** Collect the leading system prompt text and the caller's one-shot system text.
 * @param options - request options.
 * @returns ordered Converse system blocks.
 */
function systemBlocks(options: GenerateOptions): { text: string }[] {
  const blocks: { text: string }[] = []
  const push = (text: string | undefined): void => {
    if (text !== undefined && text.trim().length > 0) blocks.push({ text })
  }
  push(options.system)
  for (const message of options.messages) {
    // Only the leading system/developer run is read; this route declares no in-history prompt updates.
    if (message.role !== 'system' && message.role !== 'developer') break
    for (const block of message.content) {
      if (block.type === 'text') push(block.text)
    }
  }
  return blocks
}

/** Build one Converse tool specification.
 * @param tool - harness tool schema.
 * @returns the Converse tool specification.
 */
function toolSpec(tool: ToolSchema): ConverseToolSpec {
  return {
    toolSpec: {
      name: tool.name,
      description: tool.description,
      inputSchema: { json: tool.parameters },
    },
  }
}

/** Build the Converse request body.
 * @param options - request options.
 * @param entry - resolved model entry.
 * @param images - optional image byte resolver.
 * @returns the JSON request body.
 */
/**
 * Mark the last two turns as cache breakpoints, the placement OpenClacky's own
 * client uses: Bedrock caches everything up to a `cachePoint`, so the same
 * prefix is read back on the next turn instead of being re-billed.
 * @param turns - alternating conversation turns.
 * @returns the turns with a trailing cache point on the last two non-empty ones.
 */
function withCachePoints(turns: readonly ConverseTurn[]): ConverseTurn[] {
  return turns.map((turn, index) => index < turns.length - 2 || turn.content.length === 0
    ? turn
    : { ...turn, content: [...turn.content, { cachePoint: { type: 'default' } }] })
}

function requestBody(options: GenerateOptions, entry: CatalogEntry | undefined, images: ImagesHook | undefined): ConverseRequest {
  const messages = withCachePoints(converseMessages(options.messages, images, entry?.input.includes('image') === true))
  if (messages.length === 0) throw new LlmError('OpenClacky Converse request has no messages', 'INVALID_REQUEST')
  const inferenceConfig: ConverseRequest['inferenceConfig'] = { maxTokens: positiveInteger(options.maxTokens, entry?.maxTokens ?? DEFAULT_MAX_TOKENS) }
  if (typeof options.temperature === 'number') inferenceConfig.temperature = options.temperature
  if (options.stop !== undefined && options.stop.length > 0) inferenceConfig.stopSequences = [...options.stop]
  const body: ConverseRequest = { messages, inferenceConfig }
  const system = systemBlocks(options)
  if (system.length > 0) body.system = system
  const tools = options.tools
  if (tools !== undefined && tools.length > 0) body.toolConfig = { tools: tools.map(toolSpec) }
  const effort = options.reasoningEffort
  if (typeof effort === 'string' && effort.length > 0) {
    body.additionalModelRequestFields = {
      thinking: { type: 'adaptive' },
      output_config: { effort },
    }
  }
  return body
}

/** Parse one SSE frame.
 * @param raw - frame text without the terminating blank line.
 * @returns the named frame, or undefined for comments and empty frames.
 */
function parseFrame(raw: string): SseFrame | undefined {
  let event: string | undefined
  const data: string[] = []
  for (const line of raw.split('\n')) {
    if (line.length === 0 || line.startsWith(':')) continue
    const colon = line.indexOf(':')
    const field = colon === -1 ? line : line.slice(0, colon)
    let value = colon === -1 ? '' : line.slice(colon + 1)
    if (value.startsWith(' ')) value = value.slice(1)
    if (field === 'event') event = value
    else if (field === 'data') data.push(value)
  }
  if (data.length === 0) return undefined
  const payload = data.join('\n')
  if (payload === '[DONE]') return { event: 'done', data: {} }
  let parsed: unknown
  try {
    parsed = JSON.parse(payload)
  } catch (_invalidSseJson) {
    throw new LlmError('OpenClacky Converse SSE frame is not JSON', 'MALFORMED_RESPONSE')
  }
  return { event: event ?? inferEvent(parsed), data: parsed }
}

/** Name a frame the server sent without an `event:` line.
 * @param data - decoded frame data.
 * @returns the Converse event name.
 */
function inferEvent(data: unknown): string {
  const frame = recordOf(data)
  if (frame === undefined) return 'unknown'
  if (frame.usage !== undefined) return 'metadata'
  if (frame.stopReason !== undefined) return 'messageStop'
  if (frame.delta !== undefined) return 'contentBlockDelta'
  if (frame.start !== undefined) return 'contentBlockStart'
  if (frame.contentBlockIndex !== undefined) return 'contentBlockStop'
  if (typeof frame.role === 'string') return 'messageStart'
  return 'unknown'
}

/** Decode the response body into SSE frames, tolerating frames split across chunks.
 * @param body - response byte stream.
 * @returns decoded frames in arrival order.
 */
async function* framesOf(body: ReadableStream<BufferSource>): AsyncGenerator<SseFrame> {
  const decoder = new TextDecoder()
  const reader = body.getReader()
  let buffer = ''
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      buffer = (buffer + decoder.decode(value, { stream: true })).replace(/\r\n/g, '\n')
      for (;;) {
        const boundary = buffer.indexOf('\n\n')
        if (boundary === -1) break
        const raw = buffer.slice(0, boundary)
        buffer = buffer.slice(boundary + 2)
        const frame = parseFrame(raw)
        if (frame !== undefined) yield frame
      }
    }
    buffer = (buffer + decoder.decode()).replace(/\r\n/g, '\n')
    const tail = parseFrame(buffer)
    if (tail !== undefined) yield tail
  } finally {
    // Closing the reader tears down the socket, including on consumer abort.
    void reader.cancel().catch(() => {
      // Cancelling an already drained or failed body is cleanup; the reply is decided either way.
    })
  }
}

/** Map a Converse stop reason onto the harness finish vocabulary.
 * @param raw - provider stop reason.
 * @returns the finish reason.
 */
function finishReason(raw: string | undefined): FinishReason {
  switch (raw) {
    case 'tool_use': return { kind: 'tool-calls' }
    case 'max_tokens': return { kind: 'max-tokens' }
    default: return { kind: 'stop' }
  }
}

/** Start one response block record.
 * @param providerIndex - provider content block index.
 * @returns mutable block state; `index` is assigned when the harness block starts.
 */
function blockState(providerIndex: number): BlockState {
  return { providerIndex, index: -1, type: undefined, text: '', id: undefined, name: undefined, json: '', closed: false }
}

/** Compose the assembled tool-call block for one closed state.
 * @param state - the block state.
 * @returns the harness tool-call block.
 */
function toolCallBlock(state: BlockState): ToolCallBlock {
  return {
    type: 'tool-call',
    id: ToolCallId(state.id ?? `toolu_openclacky_${state.index}`),
    name: state.name ?? '',
    arguments: state.json.length > 0 ? state.json : '{}',
  }
}

/** Translate decoded Converse frames into harness stream chunks.
 * @param frames - decoded frames in arrival order.
 * @returns block, usage, and finish chunks.
 */
async function* translate(frames: AsyncIterable<SseFrame>): AsyncGenerator<StreamChunk> {
  const blocks = new Map<number, BlockState>()
  let nextIndex = 0
  let produced = 0
  let stopReason: string | undefined
  let usage: unknown
  let settled = false
  const open = (state: BlockState, type: BlockType): void => {
    state.type = type
    state.index = nextIndex
    nextIndex += 1
    produced += 1
  }
  for await (const { event, data } of frames) {
    if (event === 'messageStart' || event === 'done' || event === 'unknown' || event === 'ping') continue
    const payload = recordOf(data) ?? {}
    if (event === 'metadata') {
      if (payload.usage !== undefined) usage = payload.usage
      continue
    }
    if (event === 'messageStop') {
      const reason = payload.stopReason
      if (typeof reason === 'string') stopReason = reason
      settled = true
      continue
    }
    const rawIndex = payload.contentBlockIndex
    if (typeof rawIndex !== 'number' || !Number.isSafeInteger(rawIndex) || rawIndex < 0) {
      throw new LlmError('OpenClacky Converse SSE frame has no content block index', 'MALFORMED_RESPONSE')
    }
    const providerIndex = rawIndex
    if (event === 'contentBlockStart') {
      const state = blocks.get(providerIndex) ?? blockState(providerIndex)
      blocks.set(providerIndex, state)
      const toolUse = recordOf(payload.start)?.toolUse
      if (toolUse !== undefined) {
        if (state.type !== undefined) throw new LlmError('OpenClacky Converse repeated a content block', 'MALFORMED_RESPONSE')
        const fields = recordOf(toolUse) ?? {}
        open(state, 'tool-call')
        const announced = fields.toolUseId
        const id = typeof announced === 'string' && announced.length > 0
          ? announced
          : `toolu_openclacky_${state.index}`
        state.id = id
        state.name = typeof fields.name === 'string' ? fields.name : ''
        yield { type: 'block-start', index: state.index, blockType: 'tool-call' }
        yield { type: 'tool-call-delta', index: state.index, id: ToolCallId(id), name: state.name, argumentsDelta: '' }
      }
      continue
    }
    const state = blocks.get(providerIndex)
    if (state === undefined) throw new LlmError(`OpenClacky Converse ${event} arrived before its content block`, 'MALFORMED_RESPONSE')
    if (event === 'contentBlockDelta') {
      const delta = recordOf(payload.delta) ?? {}
      if (typeof delta.text === 'string') {
        const text = delta.text
        if (state.type === undefined) {
          open(state, 'text')
          yield { type: 'block-start', index: state.index, blockType: 'text' }
        }
        if (state.type !== 'text') throw new LlmError('OpenClacky Converse mixed text into a non-text block', 'MALFORMED_RESPONSE')
        state.text += text
        if (text.length > 0) yield { type: 'text-delta', index: state.index, text }
        continue
      }
      if (delta.reasoningContent !== undefined) {
        const content = recordOf(delta.reasoningContent)?.text
        const text = typeof content === 'string' ? content : ''
        if (state.type === undefined) {
          open(state, 'reasoning')
          yield { type: 'block-start', index: state.index, blockType: 'reasoning' }
        }
        if (state.type !== 'reasoning') {
          throw new LlmError('OpenClacky Converse mixed reasoning into a non-reasoning block', 'MALFORMED_RESPONSE')
        }
        state.text += text
        if (text.length > 0) yield { type: 'reasoning-delta', index: state.index, text }
        continue
      }
      if (delta.toolUse !== undefined) {
        const input = recordOf(delta.toolUse)?.input
        const fragment = typeof input === 'string' ? input : input === undefined ? '' : JSON.stringify(input)
        if (state.type === undefined) {
          open(state, 'tool-call')
          state.id = `toolu_openclacky_${state.index}`
          state.name = ''
          yield { type: 'block-start', index: state.index, blockType: 'tool-call' }
          yield {
            type: 'tool-call-delta', index: state.index,
            id: ToolCallId(state.id), name: state.name, argumentsDelta: '',
          }
        }
        if (state.type !== 'tool-call') {
          throw new LlmError('OpenClacky Converse mixed tool input into a non-tool block', 'MALFORMED_RESPONSE')
        }
        const id = state.id ?? `toolu_openclacky_${state.index}`
        state.json += fragment
        if (fragment.length > 0) {
          yield { type: 'tool-call-delta', index: state.index, id: ToolCallId(id), argumentsDelta: fragment }
        }
        continue
      }
      continue
    }
    if (event === 'contentBlockStop') {
      if (state.closed) throw new LlmError('OpenClacky Converse closed a content block twice', 'MALFORMED_RESPONSE')
      state.closed = true
      if (state.type === undefined) continue
      if (state.type === 'tool-call') {
        yield { type: 'block-end', index: state.index, block: toolCallBlock(state) }
      } else if (state.type === 'text') {
        yield { type: 'block-end', index: state.index, block: { type: 'text', text: state.text } }
      } else {
        yield { type: 'block-end', index: state.index, block: { type: 'reasoning', text: state.text } }
      }
      continue
    }
  }
  if (!settled) throw new LlmError('OpenClacky Converse stream ended before messageStop', 'STREAM_CLOSED')
  if ([...blocks.values()].some(state => state.type !== undefined && !state.closed)) {
    throw new LlmError('OpenClacky Converse stream ended inside a content block', 'STREAM_CLOSED')
  }
  if (produced === 0) throw new LlmError('OpenClacky Converse returned no content', 'EMPTY_RESPONSE')
  yield { type: 'usage', usage: tokenUsage(usage) }
  yield {
    type: 'finish',
    reason: finishReason(stopReason),
    replayState: { response: { stopReason: stopReason ?? null } },
  }
}

/** Read a provider-requested retry delay.
 * @param headers - failed response headers.
 * @returns the delay in milliseconds, or undefined when it is absent or unusable.
 */
function retryAfterOf(headers: Headers): number | undefined {
  const value = headers.get('retry-after')
  if (value === null) return undefined
  const seconds = Number(value)
  return Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds * 1000) : undefined
}

/** Read one provider error body into a diagnostic summary.
 * @param response - failed response.
 * @returns the provider message, the raw body, or an empty string.
 */
async function errorDetail(response: Response): Promise<string> {
  const text = await response.text().catch(() => '')
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (_nonJsonErrorBody) {
    return text.trim().slice(0, 500)
  }
  const error = recordOf(parsed)?.error
  if (typeof error === 'string') return error
  const message = recordOf(error)?.message
  if (typeof message === 'string') return message
  return text.trim().slice(0, 500)
}

/**
 * OpenClacky Claude: the provider's Bedrock Converse route.
 *
 * Route configuration: `{ provider, baseURL, models, timeoutMs, images? }`. `models` entries carry
 * `{ id, name, contextWindow, maxTokens, input }`. `images`, when supplied, resolves one image
 * block to `{ format, bytes }` and must return undefined when it cannot; without it every image is
 * sent as an `[image omitted]` text block.
 */
export class ConverseAdapter extends LlmAdapter {
  /**
   * @param dependencies - route configuration and credential lookup.
   * @param dependencies.options - returns the current route configuration.
   * @param dependencies.resolveApiKey - resolves the bearer key; may reject with an LlmError.
   */
  constructor(private readonly dependencies: {
    /** Returns the current route configuration. */
    readonly options: () => ConverseRouteConfig
    /** Resolves the bearer key; may reject with an LlmError. */
    readonly resolveApiKey: () => Promise<string>
  }) {
    super()
  }

  /**
   * Describe this adapter's provider route.
   * @param provider - registered route name.
   * @returns display metadata.
   */
  override providerInfo(provider: string): LlmProviderInfo {
    return { id: provider, name: 'OpenClacky Claude' }
  }

  /**
   * Advertise the configured Converse models.
   * @param provider - registered route name.
   * @returns selector entries.
   */
  override listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    return Promise.resolve(this.catalog().map(entry => ({
      provider,
      id: entry.id,
      name: entry.name,
      inputModalities: entry.input,
    })))
  }

  /**
   * Resolve one exact model's capabilities.
   * @param provider - registered route name.
   * @param model - requested model id.
   * @param _signal - cancellation for this lookup; resolution performs no I/O and settles immediately.
   * @returns model metadata.
   */
  override resolveModel(provider: string, model: string, _signal?: AbortSignal): Promise<LlmResolvedModelInfo> {
    const entry = this.catalog().find(candidate => candidate.id === model) ?? entryForId(model)
    return Promise.resolve({
      provider,
      id: entry.id,
      name: entry.name,
      inputModalities: entry.input,
      context: { contextWindow: entry.contextWindow },
      defaultMaxTokens: entry.maxTokens,
      reasoning: { efforts: DEFAULT_REASONING_EFFORTS },
    })
  }

  /**
   * Stream one Converse response.
   * @param options - the assembled request.
   * @returns harness stream chunks.
   */
  override async *stream(options: GenerateOptions): AsyncGenerator<StreamChunk> {
    const config = this.dependencies.options()
    if (config.baseURL.length === 0) {
      throw new LlmError('OpenClacky Converse route has no base URL', 'INVALID_CONFIG')
    }
    const entry = this.catalog().find(candidate => candidate.id === options.model)
    const timeoutMs = positiveInteger(config.timeoutMs, DEFAULT_TIMEOUT_MS)
    const controller = new AbortController()
    const deadline = { expired: false }
    const timer = setTimeout(() => {
      deadline.expired = true
      controller.abort(new Error('timeout'))
    }, timeoutMs)
    timer.unref()
    const signal = options.signal === undefined
      ? controller.signal
      : AbortSignal.any([controller.signal, options.signal])
    try {
      let apiKey: string
      try {
        apiKey = await this.dependencies.resolveApiKey()
      } catch (error) {
        if (error instanceof LlmError) throw error
        throw new LlmError('llm-openclacky: the credential lookup failed', 'MISSING_CREDENTIAL', { cause: error })
      }
      if (apiKey.trim().length === 0) {
        throw new LlmError(`llm-openclacky: no credential for provider route "${options.provider}"`, 'MISSING_CREDENTIAL')
      }
      const body: ConverseRequest = { ...requestBody(options, entry, config.images), stream: true }
      const url = `${config.baseURL.replace(/\/+$/, '')}/model/${encodeURIComponent(options.model)}/converse-stream`
      const response = await fetch(url, {
        method: 'POST',
        signal,
        redirect: 'error',
        body: JSON.stringify(body),
        headers: {
          ...attributionHeaders(),
          'content-type': 'application/json',
          accept: 'text/event-stream',
          authorization: `Bearer ${apiKey.trim()}`,
        },
      })
      if (!response.ok) {
        const detail = await errorDetail(response)
        const retryAfterMs = retryAfterOf(response.headers)
        throw new LlmError(
          `OpenClacky Converse HTTP ${response.status}${detail.length > 0 ? `: ${detail}` : ''}`,
          `HTTP_${response.status}`,
          { status: response.status, ...retryAfterMs === undefined ? {} : { providerRetryAfterMs: retryAfterMs } },
        )
      }
      if (response.body === null) throw new LlmError('OpenClacky Converse returned no response body', 'EMPTY_RESPONSE')
      yield* translate(framesOf(response.body))
    } catch (error) {
      if (options.signal !== undefined && options.signal.aborted) {
        throw new LlmError('OpenClacky Converse request aborted', 'ABORTED', { cause: error })
      }
      if (deadline.expired) {
        throw new LlmError(`OpenClacky Converse request timed out after ${timeoutMs}ms`, 'TIMEOUT', { cause: error })
      }
      if (error instanceof LlmError) throw error
      throw new LlmError('OpenClacky Converse transport failed', 'TRANSPORT', { cause: error })
    } finally {
      clearTimeout(timer)
      controller.abort()
    }
  }

  /** List the Converse models this route serves, in selector order.
   * @returns normalized entries.
   */
  private catalog(): readonly CatalogEntry[] {
    const configured = this.dependencies.options().models
    if (configured.length > 0) {
      const entries: CatalogEntry[] = []
      for (const model of configured) {
        const entry = entryOf(model)
        if (entry !== undefined) entries.push(entry)
      }
      if (entries.length > 0) return entries
    }
    const shipped = MODELS.filter(model => model.protocol === 'bedrock-converse')
    const fromCatalog = shipped.map(entryOf).filter((entry): entry is CatalogEntry => entry !== undefined)
    if (fromCatalog.length > 0) return fromCatalog
    return FALLBACK_MODEL_IDS.map(entryForId)
  }
}
