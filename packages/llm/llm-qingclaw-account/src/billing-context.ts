/** Non-content hints for attributing settled gateway orders to live account operations. */
import { createHash, randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { LlmError, type GenerateOptions } from '@deepseek-ai/dsh-llm'
import type { PlatformSession } from '@deepseek-ai/dsh-deepseek-account'
import { deadline } from '@deepseek-ai/dsh-timeout'
import { sessionKey } from './model-key.ts'
import { waitForRequest } from './network-recovery.ts'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'

type Purpose = 'chat' | 'subagent' | 'compact' | 'title' | 'tool' | 'media' | 'memory' | 'other'
const taskNames = {
  tool: ['ocr', 'asr', 'search', 'fetch'],
  media: ['image', 'video', 'audio'],
} as const
type TaskName = (typeof taskNames)[keyof typeof taskNames][number]
interface Root {
  id: SessionId
  turn?: number
  owner?: TurnLogin
}
interface TurnLogin {
  identity: string | null
  readonly epoch: number
  pending?: { snapshot: Promise<void>; timeoutMs: number }
}

// The bundle registers this message source outside the account plugin's type graph.
const automaticContinuation: string = 'qingclaw-output-continuation'

function turnIdentity(binding: string): string {
  return createHash('sha256').update(binding).digest('hex')
}

interface BillingStep {
  turn: number
  step: number
  order?: ChatOrder
  web?: object
}

function chatPurpose(purpose: string | undefined, session?: Session): Purpose {
  switch (purpose) {
    case undefined: return session?.header.origin === 'subagent' ? 'subagent' : 'chat'
    case 'session-title': return 'title'
    case 'compaction': return 'compact'
    case 'memory': return 'memory'
    // Extension names are not part of the gateway protocol.
    default: return 'other'
  }
}

/**
 * Restrict both new and legacy attribution headers to the gateway's opaque ID alphabet.
 * @param id - Session ID supplied by the caller, if present.
 * @returns Whether this ID can be sent without truncation or normalization.
 */
export function validBillingSession(id: SessionId | undefined): id is SessionId {
  return id !== undefined && /^[a-zA-Z0-9_.:-]{1,128}$/u.test(id)
}

/** Reuse one key through transport failure, and replace it only after an explicit zero-charge release. */
export class ChatOrder {
  private key = randomUUID()
  private uploadRetry = false
  private admissionRetry = false

  /**
   * Bound renewal and temporary credit waits together, including in always mode.
   * @returns Whether the step may retry this rejected admission.
   */
  claimAdmissionRetry(): boolean {
    if (this.admissionRetry) return false
    this.admissionRetry = true
    return true
  }

  /** Whether this step has already used its one confirmed pre-order upload retry. */
  get retryingUpload(): boolean { return this.uploadRetry }

  /**
   * Reserve the single pre-order upload retry for this step.
   * @returns Whether this call acquired the retry.
   */
  claimUploadRetry(): boolean {
    if (this.uploadRetry) return false
    this.uploadRetry = true
    return true
  }

  /** @param binding - Device login initially used by this operation. */
  constructor(private readonly binding: string) {}

  /**
   * Match the retry to the original login before returning the order key.
   *
   * @param binding - Login resolved for this attempt.
   * @returns The operation key for this login.
   */
  id(binding: string): string {
    if (binding !== this.binding) throw new LlmError('青狮账号已切换，已停止重试。', 'ABORTED')
    return this.key
  }

  /**
   * Check a pending usage report against the active login.
   *
   * @param account - Login active when a delayed legacy usage report is about to be sent.
   * @returns Whether the login also initiated the order.
   */
  belongsTo(account: PlatformSession): boolean {
    return this.binding === sessionKey(account)
  }

  /**
   * Rotate the order key only when the released attempt still owns it.
   *
   * @param attempted - Key of the definitively released order.
   */
  release(attempted: string): void {
    if (this.key === attempted) this.key = randomUUID()
  }
}

/** Scope order keys and child-task attribution to one plugin lifetime. */
export class BillingContext {
  private readonly steps = new WeakMap<Session, BillingStep>()
  private readonly turnLogins = new WeakMap<Session, TurnLogin>()
  private readonly queued = new WeakMap<Session, { id: string; owner: TurnLogin }>()
  private epoch = 0
  private readonly turns = new WeakMap<Session, number>()
  private readonly roots = new WeakMap<Session, Root>()

  /** @param ctx - Account plugin lifetime and optional Session/Agent services. */
  constructor(private readonly ctx: Context) {
    ctx.on('deepseek-account/signed-out', () => { this.epoch++ })
    ctx.on('session/event', (session, event) => {
      if (event.type === 'turn/start') {
        const owner = this.roots.get(session)?.owner
        if (owner) this.turnLogins.set(session, owner)
        else this.turnLogins.delete(session)
        this.turns.set(session, event.data.turn)
      } else if (event.type === 'user/message') {
        const pending = this.queued.get(session)
        if (pending && event.data.source.kind === automaticContinuation && pending.id === event.data.id) {
          this.turnLogins.set(session, pending.owner)
          this.queued.delete(session)
        }
      } else if (event.type === 'step/start') {
        this.steps.set(session, { turn: event.data.turn, step: event.data.step })
      } else if (event.type === 'step/end' || event.type === 'turn/end') {
        this.steps.delete(session)
        // A resident child may later be woken by a different turn.
        if (event.type === 'turn/end') {
          // A length-limited response may already have queued a single text-only continuation.
          this.queued.delete(session)
          const owner = this.turnLogins.get(session)
          if (owner && event.data.reason.kind === 'max-tokens') {
            const agent = this.ctx.get('agents')?.get(session.id)
            const message = agent?.session === session && agent.inbox.nextTurn.find(
              item => item.source.kind === automaticContinuation,
            )
            if (message) this.queued.set(session, { id: message.id, owner })
          }
          this.turnLogins.delete(session)
          this.turns.delete(session)
          const root = this.roots.get(session)
          if (root) this.roots.set(session, { id: root.id })
        }
      }
    })
    ctx.on('agent/created', ({ agent, source }) => { this.link(agent.session, source === 'startup') })
    ctx.on('agent/status', ({ agent, status }) => {
      if (status === 'running') this.link(agent.session, true)
    })
  }

  private initiator(): Session | undefined {
    const session = this.ctx.get('agents')?.currentInitiator()?.session
    // An inherited async context can outlive the Session generation that started it.
    return session && this.ctx.get('sessions')?.get(session.id) === session ? session : undefined
  }

  private rootId(session: Session): SessionId | undefined {
    const seen = new Set<SessionId>()
    let current = session
    while (current.header.origin === 'subagent') {
      seen.add(current.id)
      const id = this.roots.get(current)?.id
      if (id !== undefined) return seen.has(id) ? undefined : id
      const parentId = current.header.parentSession
      if (!validBillingSession(parentId) || seen.has(parentId)) return
      const parent = this.ctx.get('sessions')?.get(parentId)
      // A resumed first-level child can outlive its creator. Never treat a
      // missing intermediate parent as the root of a nested delegation.
      if (!parent) return current.header.delegationDepth === 1 ? parentId : undefined
      current = parent
    }
    return current.id
  }

  private link(child: Session, triggered: boolean): void {
    if (child.header.origin !== 'subagent') return
    const id = this.rootId(child)
    if (!validBillingSession(id)) return
    if (!this.roots.has(child)) this.roots.set(child, { id })
    if (!triggered) return
    const parent = this.initiator()
    if (!parent || parent.id !== child.header.parentSession) return
    const turn = parent.id === id ? this.turns.get(parent) : this.roots.get(parent)?.turn
    if (turn !== undefined) {
      const owner = this.turnLogins.get(parent)
      this.roots.set(child, { id, turn, ...owner && { owner } })
    }
  }

  /**
   * Find the order only while the original step is still active.
   *
   * @param session - Owner of the completed model step.
   * @param turn - Completed turn number.
   * @param step - Completed step number.
   * @returns The step's live order, if this provider sent it.
   */
  orderFor(session: Session, turn: number, step: number): ChatOrder | undefined {
    const current = this.steps.get(session)
    return current?.turn === turn && current.step === step ? current.order : undefined
  }

  /**
   * Share the usage check's login read without delaying the prompt or local work.
   * @param session - Live session, possibly bound to its parent turn.
   * @param account - Login snapshot at turn start, or null if unavailable.
   * @param timeoutMs - Credential timeout for a chat waiting on that snapshot.
   */
  captureTurnLogin(session: Session, account: Promise<PlatformSession | null>, timeoutMs: number): void {
    if (this.turnLogins.has(session)) return
    const owner: TurnLogin = { identity: null, epoch: this.epoch }
    this.turnLogins.set(session, owner)
    // A late resolution may only update its original turn, never the next one.
    const snapshot = account.then((login) => {
      if (login) owner.identity = turnIdentity(sessionKey(login))
      delete owner.pending
    })
    owner.pending = { snapshot, timeoutMs }
  }

  /**
   * Reject a continuation under another login. A tool cannot establish ownership.
   * @param session - Live session object of the calling agent.
   * @param binding - Current login of the paid operation, or null after sign-out.
   */
  checkTurnLogin(session: Session | undefined, binding: string | null): void {
    const active = session ?? this.initiator()
    const owner = active && this.turnLogins.get(active)
    if (owner?.identity === null) {
      throw new LlmError('无法确认本轮开始时的登录账号，已停止请求。请检查登录状态。', 'ABORTED')
    }
    if (owner && (binding === null || owner.epoch !== this.epoch || owner.identity !== turnIdentity(binding))) {
      throw new LlmError('青狮账号已切换，已停止本轮任务。', 'ABORTED')
    }
  }

  /**
   * Match a queued message or chat to the login observed when this turn began.
   * @param session - Live session that owns this turn.
   * @param binding - Device login observed at the current boundary.
   * @param signal - Caller cancellation while the initial login read is pending.
   */
  async confirmTurnLogin(session: Session, binding: string, signal?: AbortSignal): Promise<void> {
    const owner = this.turnLogins.get(session)
    if (owner?.pending) {
      const { snapshot, timeoutMs } = owner.pending
      using limit = deadline(signal, timeoutMs, 'QINGCLAW_TURN_LOGIN_TIMEOUT')
      try {
        await waitForRequest(snapshot, limit.signal)
      } catch {
        signal?.throwIfAborted()
        throw new LlmError('无法确认本轮开始时的登录账号，已停止请求。请检查登录状态。', 'ABORTED')
      }
      if (this.turnLogins.get(session) !== owner) throw new LlmError('原任务已停止。', 'ABORTED')
    }
    this.checkTurnLogin(session, binding)
  }

  /**
   * Bind a model request to the active step and reuse its key across retries.
   *
   * @param request - Model call with its own Session ID and optional auxiliary purpose.
   * @param binding - Device login used for the call.
   * @returns A per-attempt header snapshot and its paid operation.
   */
  async chat(request: GenerateOptions<string>, binding: string): Promise<{
    headers: Record<string, string> & { 'Idempotency-Key': string }
    order: ChatOrder
    key: string
  }> {
    const initiator = this.initiator()
    const id = request.sessionId === undefined ? initiator?.id : request.sessionId
    const session = id === undefined ? undefined : this.ctx.get('sessions')?.get(id)
    const purpose = chatPurpose(request.purpose, session)
    const initiated = session && initiator === session
    // Auxiliary requests can share the causal turn, never its model order.
    const step = initiated && request.sessionId !== undefined && request.purpose === undefined ? this.steps.get(session) : undefined
    if (session && (initiated || purpose === 'compact')) {
      await this.confirmTurnLogin(session, binding, request.signal)
    }
    if (step && session && !this.turnLogins.has(session)) {
      this.turnLogins.set(session, { identity: turnIdentity(binding), epoch: this.epoch })
    }
    const order = step ? (step.order ??= new ChatOrder(binding)) : new ChatOrder(binding)
    const headers = this.headers(purpose, id, session, step, initiated ? this.turns.get(session) : undefined)
    const key = order.id(binding)
    return { headers: { ...headers, 'Idempotency-Key': key }, order, key }
  }

  /**
   * Attribute a tool or media call to the session that initiated it.
   *
   * @param purpose - The QingClaw endpoint performing the paid operation.
   * @param session - Tool's explicit Session, defaulting to the web provider's initiating Agent.
   * @param task - Fixed route or media kind, never a caller-supplied name.
   * @returns Billing hints for one submission. Receipt lookups must omit them.
   */
  tool(purpose: 'tool' | 'media', session = this.initiator(), task?: TaskName): Record<string, string> {
    const live = session && this.ctx.get('sessions')?.get(session.id) === session ? session : undefined
    return this.headers(purpose, session?.id, live, live && this.steps.get(live), live && this.turns.get(live), task)
  }

  /**
   * Identify the session that issued a search.
   * @returns Whether a live child agent initiated the retrieval.
   */
  searchFromSubagent(): boolean {
    return this.initiator()?.header.origin === 'subagent'
  }

  /**
   * Group concurrent searches while the current login resolves.
   * @returns An opaque object for this step, or undefined outside a live account step.
   */
  searchScope(): object | undefined {
    const session = this.initiator()
    if (!session) return
    const owner = this.turnLogins.get(session)
    if (!owner || owner.epoch !== this.epoch) return
    const step = this.steps.get(session)
    return step && (step.web ??= {})
  }

  private headers(purpose: Purpose, id?: SessionId, session?: Session, step?: BillingStep, turn?: number, task?: TaskName) {
    const headers: Record<string, string> = { 'X-QC-Purpose': purpose }
    const child = session?.header.origin === 'subagent'
    if (child && !this.roots.has(session)) this.link(session, false)
    const root = session && this.roots.get(session)
    if (!validBillingSession(id) || !session || (child && !root)) {
      headers['X-QC-Task-Source'] = purpose
      if ((purpose === 'tool' || purpose === 'media') && task && taskNames[purpose].some(name => name === task)) {
        headers['X-QC-Task-Name'] = task
      }
    }
    if (!validBillingSession(id)) return headers
    headers['X-QC-Session-ID'] = id
    if (!session) return headers
    if (root && validBillingSession(root.id)) {
      headers['X-QC-Root-Session-ID'] = root.id
      if (root.turn !== undefined) headers['X-QC-Root-Turn'] = String(root.turn)
    }
    if (step) {
      headers['X-QC-Turn'] = String(step.turn)
      headers['X-QC-Step'] = String(step.step)
    } else if (turn !== undefined) {
      headers['X-QC-Turn'] = String(turn)
    } else if (purpose === 'compact') {
      const active = this.ctx.get('agents')?.turnBoundaryOf(session)
      if (active && active.openTurnStartSeq !== null) headers['X-QC-Turn'] = String(active.lastTurn)
    }
    return headers
  }
}
