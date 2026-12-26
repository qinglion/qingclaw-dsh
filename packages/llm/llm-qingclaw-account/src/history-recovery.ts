/** Resume failed requests using the existing conversation and its saved results. */
import { deepEqual } from '@deepseek-ai/cosmokit'
import type { Context } from '@deepseek-ai/cordis'
import { lastAssistantStreamChunk, MessageId, type LlmFailure, type RequestMessage } from '@deepseek-ai/dsh-llm'
import type { Session } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-projection'
import { z } from 'zod'
import { STREAM_INTERRUPTED, UPLOAD_INTERRUPTED } from './retry-budget.ts'

const historyFailures = new Set([
  STREAM_INTERRUPTED, UPLOAD_INTERRUPTED, 'CONTEXT_WINDOW_EXCEEDED', 'IMAGE_OFFLOAD_REQUIRED', 'IMAGE_REQUEST_TOO_LARGE',
  'INVALID_REQUEST', 'TRANSPORT', 'TIMEOUT', 'SERVER', 'EMPTY_RESPONSE', 'STREAM_CLOSED', 'UNKNOWN',
])
// Keep provider text, identifiers and any embedded instructions out of recovery prompts.
const issues = z.enum(['upload', 'size', 'format', 'arguments', 'delivery', 'order', 'interrupted'])
type Issue = z.infer<typeof issues>

const advice: Record<Issue, string> = {
  upload: 'The previous upload was interrupted. Use saved results and request only missing pages in small batches.',
  size: 'The previous request exceeded a limit. Use smaller batches and targeted excerpts instead of loading the whole source.',
  format: 'The previous request was rejected. Before retrying, check the input format and simplify the failing step.',
  arguments: 'A tool call had invalid arguments. Check the tool schema and correct the arguments before trying again.',
  delivery: 'The response was interrupted. Check what finished and continue with a short, verifiable step.',
  order: 'The previous order is unconfirmed. Use an existing receipt to verify its status before any new submission.',
  interrupted: 'The previous turn was interrupted. Check the last confirmed result before proceeding.',
}

function classify(failure: LlmFailure): Issue {
  switch (failure.code) {
    case UPLOAD_INTERRUPTED: return 'upload'
    case 'CONTEXT_WINDOW_EXCEEDED': case 'IMAGE_OFFLOAD_REQUIRED': case 'IMAGE_REQUEST_TOO_LARGE': return 'size'
    case 'INVALID_REQUEST': return failure.status === 413 ? 'size' : 'format'
    case 'INVALID_TOOL_ARGUMENTS': return 'arguments'
    case 'STREAM_CLOSED': case 'TRANSPORT': case 'SERVER': case 'TIMEOUT': case 'EMPTY_RESPONSE': return 'delivery'
    case STREAM_INTERRUPTED: case 'ACCOUNT_ORDER_CHECK': return 'order'
    default: return 'interrupted'
  }
}

const messageId = z.string().transform(MessageId).nullable()
const stateSchema = z.object({
  account: z.boolean(),
  last: messageId,
  through: messageId,
  issue: issues.nullable(),
  repeated: z.boolean(),
  resume: messageId,
  limited: z.boolean(),
})

type HistoryRecovery = z.infer<typeof stateSchema>

function initial(account: boolean): HistoryRecovery {
  return { account, limited: false, last: null, through: null, issue: null, repeated: false, resume: null }
}

function primary(session: Session): boolean {
  return session.header.origin === undefined || session.header.origin === 'rewind'
}

const actions = new Set(['write', 'edit', 'apply_patch', 'image_generate', 'video_generate', 'audio_generate'])

// The QingClaw bundle supplies this instruction only after the user approves a continuation.
const approvedContinuation = 'qingclaw-lean-continuation'

function bareRetry(message: RequestMessage | undefined): boolean {
  if (message?.role !== 'user') return false
  // Manual retry is contributed by the optional session controller.
  const kind: string | undefined = message.source?.kind
  if (kind === 'retry' || kind === approvedContinuation) return true
  const [only] = message.content
  return message.source?.kind === 'user' && message.content.length === 1 && only?.type === 'text'
    && /^(?:继续|接着做|continue|resume)[。.!！\s]*$/iu.test(only.text.trim())
}

// A call id alone is not unique across model steps. Match only results owned
// by the immediately preceding assistant batch and by this interrupted task.
function completedAction(
  messages: readonly RequestMessage[], index: number, replay?: { name: string; arguments: unknown },
): boolean {
  if (!bareRetry(messages[index])) return false
  const completed = new Set<string>()
  for (let i = index - 1; i >= 0; --i) {
    const message = messages[i]
    if (message?.role === 'user' && message.source?.kind === 'user' && !bareRetry(message)) break
    if (message?.role === 'tool' && !message.isError && message.source.callId === message.toolCallId) {
      completed.add(message.toolCallId)
    }
    if (message?.role !== 'assistant') continue
    for (const block of message.content) {
      if (block.type !== 'tool-call' || !actions.has(block.name)) continue
      if (!completed.has(block.id)) continue
      if (!replay) return true
      if (block.name !== replay.name) continue
      try {
        if (deepEqual(JSON.parse(block.arguments), replay.arguments)) return true
      } catch {
        // An unreadable historical call cannot establish an exact match.
        continue
      }
    }
    completed.clear()
  }
  return false
}

/**
 * Keep the failed prefix small and direct the next admitted request to reuse
 * completed work. Never wake an agent or submit a request from the projection.
 * @param ctx - provider lifetime, including optional session services.
 * @param provider - account route which owns the recovery policy.
 * @returns a reader scoped to the primary conversation and its current route.
 */
export function installHistoryRecovery(ctx: Context, provider: string): (session: Session) => HistoryRecovery | undefined {
  let read: ((session: Session) => HistoryRecovery | undefined) | undefined
  // Discovery and stand-alone provider calls run without an agent or a session store.
  ctx.inject(['sessionProjections'], async (scope) => {
    const handle = await scope.sessionProjections.register({
      key: 'qingclawHistoryRecovery',
      stateVersion: 4,
      stateSchema,
      init: () => initial(false),
      apply(state, event): HistoryRecovery {
        if (event.type === 'request/context' || event.type === 'request/header') {
          const account = (event.type === 'request/context' ? event.data : event.data.header.config).provider === provider
          return account === state.account ? state : initial(account)
        }
        if (!state.account) return state
        if (event.type === 'tool/result') return { ...state, last: event.data.message.id }
        if (event.type === 'assistant/attempt' && state.last !== state.through) {
          // A confirmed pre-order upload failure is safe to shrink immediately.
          // Keep this boundary even when the automatic retry succeeds.
          const finish = lastAssistantStreamChunk(event.data.stream, 'finish')
          if (finish?.reason.kind === 'error' && finish.reason.failure.code === UPLOAD_INTERRUPTED) {
            return { ...state, through: state.last }
          }
        }
        if (event.type === 'user/message') {
          const kind: string = event.data.source.kind
          // The button already supplies guidance. Keep the replay guard even
          // when a length limit ended the previous turn without an error.
          if (event.surfaceOp === 'append' && kind === approvedContinuation) {
            return { ...state, limited: false, issue: null, repeated: false, resume: event.data.id }
          }
          const manual = kind === 'user' || kind === 'retry'
          // A length limit has no failure hint. Only a bare continuation keeps
          // the previous task's completed actions in scope.
          if (state.limited && event.surfaceOp === 'append' && manual) {
            return { ...state, limited: false, resume: bareRetry(event.data) ? event.data.id : null }
          }
          if (state.issue && !state.resume && event.surfaceOp === 'append' && manual) {
            return { ...state, resume: event.data.id }
          }
          // Internal context can follow an approved continuation in the same
          // step. Only a new user request may change that task before turn/end.
          if (state.resume && (state.issue !== null || manual)) {
            return { ...state, issue: null, repeated: false, resume: null }
          }
        }
        if (event.type === 'assistant/message' && state.issue && !state.resume) {
          return { ...state, issue: null, repeated: false, resume: null }
        }
        if (event.type !== 'turn/end') return state
        const { reason } = event.data
        let issue: Issue | null = null
        if (reason.kind === 'error') issue = classify(reason.error)
        else if (reason.kind === 'interrupted') issue = 'interrupted'
        const affected = reason.kind === 'interrupted' || (reason.kind === 'error' && historyFailures.has(reason.error.code))
        return {
          ...state,
          limited: reason.kind === 'max-tokens',
          through: affected ? state.last : state.through,
          issue,
          repeated: issue !== null && issue === state.issue && state.resume !== null,
          resume: null,
        }
      },
    })
    if (scope.fiber.uid === null) return
    scope.inject(['tools'], (child) => {
      child.tools.guard((exec) => {
        if (!exec.agent || exec.parent || !exec.toolStep || !actions.has(exec.name) || !primary(exec.agent.session)) return
        const { session } = exec.agent
        const resume = handle.stateOf(session).resume
        if (!resume) return
        const messages = session.deriveMessages()
        if (completedAction(messages, messages.findIndex(message => message.id === resume), exec)) {
          return 'This exact action already succeeded before the interruption. Use its earlier result. Do not submit it again.'
        }
      })
    })
    scope.effect(() => {
      read = session => handle.stateOf(session)
      return () => { read = undefined }
    }, 'qingclaw: recover failed requests')
  })
  return session => primary(session) ? read?.(session) : undefined
}

/**
 * Add a task safety reminder to this request only. A manual retry may have
 * no text. A new instruction can change or abandon the previous task.
 * @param messages - projected history, including the admitted follow-up.
 * @param recovery - the first follow-up and the type of failure it can recover from.
 * @returns the original history or a copy with one request-only reminder.
 */
export function guideRecovery(messages: RequestMessage[], recovery?: HistoryRecovery): RequestMessage[] {
  if (!recovery?.resume || !recovery.issue) return messages
  const { resume, issue, repeated } = recovery
  const index = messages.findIndex(message => message.role === 'user' && message.id === resume)
  if (index < 0 || messages.slice(index + 1).some(message => message.role === 'assistant')) return messages
  const receipt = completedAction(messages, index)
    ? 'A previous tool action already succeeded. If the saved results fulfill the task, give the requested final answer now without any tool call. '
    : ''
  const change = repeated && bareRetry(messages[index])
    ? 'The same failure recurred. Choose a different approach or finish the part you can verify from saved results. '
    : ''
  const result = messages.slice()
  result.splice(index, 0, {
    role: 'user',
    content: [{ type: 'text', text: 'Follow the latest user request in the user’s language, including any change of direction. '
      + 'If resuming, reuse completed results and start at the first unfinished step. ' + receipt + advice[issue] + ' ' + change
      + 'Never resubmit a paid or state-changing action whose outcome is uncertain.' }],
  })
  return result
}
