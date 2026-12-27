/** Keep pending human input with its originating login without changing the Session format. */
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { Context } from '@deepseek-ai/cordis'
import { LlmError, type MessageId, type UserMessage } from '@deepseek-ai/dsh-llm'
import type { Session } from '@deepseek-ai/dsh-session'
import { deadline } from '@deepseek-ai/dsh-timeout'
import type { BillingContext } from './billing-context.ts'
import { sessionKey } from './model-key.ts'
import { waitForRequest } from './network-recovery.ts'

interface Entry {
  restored: boolean
  readonly outside?: boolean | undefined
  parked: boolean
  identity: string | null
  pending?: Promise<void>
  needsResume?: boolean
  edited?: boolean
  moving?: WeakRef<UserMessage['content']>
  resumed?: boolean
}

// The live agent can outlast the provider. Keep the queue binding in memory on its owner.
// A re-evaluated module must find the same live binding. Keep this key stable across compatible releases.
const queueOwners = '@qinglion/dsh-llm-qingclaw-account/queued-login/v1'
type QueueAgent = ReturnType<Context['agents']['list']>[number] & {
  [queueOwners]?: Map<MessageId, Entry>
}

function changed(entry: Entry, message: UserMessage): boolean {
  const { edited, moving } = entry
  delete entry.edited
  delete entry.moving
  // Only a split move needs a comparison. Missing data cannot prove that the content was unchanged.
  return edited === true || (moving !== undefined && !isDeepStrictEqual(moving.deref(), message.content))
}

function existing(agent: QueueAgent): Map<MessageId, Entry> | undefined {
  return agent[queueOwners]
}

function owners(agent: QueueAgent): Map<MessageId, Entry> {
  const prior = agent[queueOwners]
  if (prior) return prior
  const entries = new Map<MessageId, Entry>()
  Object.defineProperty(agent, queueOwners, { value: entries, configurable: true })
  agent.ctx.on('deepseek-account/signed-out', () => {
    // Revoke pending reads as well, even when the provider is temporarily disabled.
    for (const [id, entry] of entries) {
      entries.set(id, { restored: entry.restored, outside: entry.outside, parked: true, identity: null })
    }
  })
  agent.ctx.on('session/event', (session, event) => {
    if (session === agent.session && event.type === 'user/message') entries.delete(event.data.id)
  })
  agent.ctx.on('agent/inbox/discarded', ({ agent: subject, message }) => {
    if (subject !== agent) return
    const { id } = message
    const previous = entries.get(id)
    if (!previous) return
    const find = () => [...agent.inbox.nextTurn, ...agent.inbox.nextStep].find(item => item.id === id)
    const replacement = find()
    if (replacement && isDeepStrictEqual(replacement.content, message.content)) return
    if (previous.restored) {
      // A command already in flight cannot authorize replacement text.
      entries.set(id, { restored: true, outside: previous.outside, parked: true, identity: null })
    } else if (replacement) {
      previous.edited = true
    } else {
      // A split move can reinsert this ID later. Never retain or serialize a removed attachment.
      previous.moving = new WeakRef(message.content)
    }
    if (!replacement && agent.status !== 'running') {
      // Two synchronous splices can move an item even when no driver is active.
      queueMicrotask(() => { if (!find()) entries.delete(id) })
    }
  })
  agent.ctx.on('agent/status', ({ agent: subject, status }) => {
    if (subject !== agent || status !== 'idle' || !entries.size) return
    const pending = new Set([...agent.inbox.nextTurn, ...agent.inbox.nextStep].map(message => message.id))
    for (const [id, entry] of entries) {
      if (!pending.has(id)) entries.delete(id)
      else if (entry.restored) entries.set(id, { restored: true, outside: entry.outside, parked: true, identity: null })
      else {
        entry.parked = true
        delete entry.resumed
      }
    }
  })
  agent.ctx.effect(() => () => {
    entries.clear()
    Reflect.deleteProperty(agent, queueOwners)
  })
  return entries
}

function personal(kind: string): boolean {
  return kind === 'user' || kind === 'retry'
}

/**
 * Check the queue before claim and again before committing any pending input.
 * @param ctx - Lifetime of the account plugin.
 * @param provider - Account provider whose pending messages need login checks.
 * @param billing - Original turn login shared with chat and paid operations.
 * @param timeoutMs - Current credential lookup budget.
 */
export function installQueuedLogin(ctx: Context, provider: string, billing: BillingContext, timeoutMs: () => number): void {
  let generation = 0
  ctx.on('deepseek-account/signed-out', () => { generation++ })

  async function current(signal?: AbortSignal, turn?: Session): Promise<string | null> {
    const epoch = generation
    using limit = deadline(signal, timeoutMs(), 'QINGCLAW_INBOX_LOGIN_TIMEOUT')
    try {
      const account = await waitForRequest(ctx.deepseekAccount.getPlatformSession(), limit.signal)
      if (!account || generation !== epoch) return null
      const binding = sessionKey(account)
      if (turn) await billing.confirmTurnLogin(turn, binding, limit.signal)
      return generation === epoch ? createHash('sha256').update(binding).digest('hex') : null
    } catch {
      // The driver observes cancellation separately. A failed read cannot establish ownership.
      return null
    }
  }

  function capture(restored: boolean, signal?: AbortSignal): Entry {
    const entry: Entry = { restored, parked: false, identity: null }
    entry.pending = current(signal).then((identity) => {
      entry.identity = identity
      delete entry.pending
    })
    return entry
  }

  const resumes = new WeakMap<Session, Entry>()
  ctx.on('agent/input-preparing', ({ sessionId, onDelivery }) => {
    const live = ctx.get('agents')?.get(sessionId)
    if (live?.session.header.origin === 'subagent') return
    const epoch = generation
    const owner: Entry = live && live.model.current()?.provider !== provider
      ? { restored: true, outside: true, parked: true, identity: null }
      : capture(false)
    onDelivery((agent, id) => {
      if (agent.session.header.origin === 'subagent' || agent.model.current()?.provider !== provider) return
      const session = agent.session
      const binding: Entry = generation === epoch ? owner : { restored: false, parked: true, identity: null }
      if (id === undefined) {
        const prior = resumes.get(session)
        binding.restored = true
        resumes.set(session, binding)
        return {
          [Symbol.dispose]() {
            if (prior) resumes.set(session, prior)
            else resumes.delete(session)
          },
        }
      }
      owners(agent).set(id, binding)
    })
  })

  function restoreQueue(agent: QueueAgent): void {
    if (agent.session.header.origin === 'subagent') return
    // A fork can inherit pending input. A restored session may select its route later.
    const outside = agent.model.current()?.provider !== provider
    for (const message of [...agent.inbox.nextStep, ...agent.inbox.nextTurn]) {
      if (!personal(message.source.kind)) continue
      const entries = owners(agent)
      const prior = entries.get(message.id)
      if (!prior || prior.restored) {
        entries.set(message.id, { restored: true, outside: prior ? prior.outside : outside, parked: true, identity: null })
      } else if (changed(prior, message)) {
        // Edits made while the plugin was disabled have no verifiable editor.
        prior.needsResume = true
      }
    }
  }

  // An agent and its pending input can outlive the account plugin.
  for (const agent of ctx.get('agents')?.list() ?? []) restoreQueue(agent)
  ctx.on('agent/created', ({ agent, source }) => {
    if (source === 'resume' || agent.session.header.isSeeded) restoreQueue(agent)
  })
  ctx.on('agent/inbox/inserted', ({ agent, message }) => {
    if (!personal(message.source.kind) || agent.session.header.origin === 'subagent') return
    const entries = existing(agent)
    const previous = entries?.get(message.id)
    if (entries && previous) {
      if (!previous.restored && changed(previous, message)) {
        const edited: Entry = { restored: false, parked: false, identity: null }
        edited.pending = Promise.all([previous.pending, current()]).then(([, editor]) => {
          edited.identity = previous.identity
          if (previous.needsResume || !editor || editor !== previous.identity) edited.needsResume = true
          delete edited.pending
        })
        entries.set(message.id, edited)
      }
      return
    }
    const outside = agent.model.current()?.provider !== provider
    // A direct, synchronous idle wake takes its login from the opening turn.
    if (!outside && agent.status !== 'running' && !entries?.size) return
    // A local prompt has no account grant. Leave it alone until an account model is selected.
    owners(agent).set(message.id, outside ? { restored: true, outside, parked: true, identity: null } : capture(false))
  })
  ctx.on('agent/inbox/postponed', ({ agent, message }) => {
    if (!personal(message.source.kind) || agent.session.header.origin === 'subagent') return
    const entries = owners(agent)
    if (entries.has(message.id) || agent.model.current()?.provider !== provider) return
    entries.set(message.id, capture(false))
  })

  async function blocked(
    entries: Map<MessageId, Entry>, candidates: readonly { id: MessageId }[], signal: AbortSignal, turn?: Session, resumeQueue = false,
  ): Promise<ReadonlySet<MessageId>> {
    const captured = new Map<MessageId, Entry>()
    for (const { id } of candidates) {
      const entry = entries.get(id)
      if (entry) captured.set(id, entry)
    }
    const held = new Set<MessageId>()
    if (!captured.size) return held
    // A login read still pending after the previous driver stopped cannot hold up a fresh question.
    const checks = [...captured.values()].flatMap(entry => entry.pending && !entry.parked ? [entry.pending] : [])
    if (checks.length) await waitForRequest(Promise.all(checks), signal)
    const active = await current(signal, turn)
    for (const [id, entry] of captured) {
      const unconfirmedEdit = entry.needsResume && !resumeQueue && !entry.resumed
      if (entries.get(id) !== entry || !active || active !== entry.identity || unconfirmedEdit) held.add(id)
      else if (resumeQueue && entry.needsResume) entry.resumed = true
    }
    return held
  }

  function guarded(
    entries: Map<MessageId, Entry>, candidates: readonly { id: MessageId }[], selected: string | undefined,
  ) {
    return candidates.filter(({ id }) => {
      const entry = entries.get(id)
      return entry && (!entry.outside || selected === provider)
    })
  }

  ctx.on('agent/inbox/claiming', ({ agent, signal, defer, resumeQueue }) => {
    const entries = existing(agent)
    if (!entries?.size) return
    const { nextTurn, nextStep } = agent.inbox
    const candidates = [...nextTurn, ...nextStep]
    const checked = guarded(entries, candidates, agent.model.current()?.provider)
    if (!checked.length) return
    if (resumeQueue) {
      // Only a manual resume may adopt unowned input from disk or another route.
      let restored = resumes.get(agent.session)
      for (const { id } of checked) {
        const entry = entries.get(id)
        if (entry?.restored) entries.set(id, restored ??= capture(true, signal))
        else if (entry) entry.parked = false
      }
    }
    defer(blocked(entries, checked, signal, undefined, resumeQueue).then((held) => {
      // A newer command must get its own check even if every original entry was blocked.
      if (resumeQueue && held.size && nextTurn === agent.inbox.nextTurn && nextStep === agent.inbox.nextStep
        && candidates.every(item => held.has(item.id))) {
        throw new LlmError('无法确认原登录账号，队列中的消息尚未发送。请核对账号或移除待发消息。', 'ABORTED')
      }
      return held
    }))
  })
  ctx.on('agent/pre-step', async ({ agent, messages, modelSelection, signal }, next) => {
    const entries = existing(agent)
    if (!entries?.size) return next()
    const checked = guarded(entries, messages, modelSelection.provider)
    if (checked.length) {
      const held = await blocked(entries, checked, signal, agent.session)
      if (held.size) throw new LlmError('无法确认待发消息的原登录账号，消息已保留在队列中。', 'ABORTED')
    }
    return next()
  }, { prepend: true })
}
