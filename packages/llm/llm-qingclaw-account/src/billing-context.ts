/** Non-content hints for attributing settled gateway orders to live account operations. */
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { LlmError, type GenerateOptions } from '@deepseek-ai/dsh-llm'
import type { PlatformSession } from '@deepseek-ai/dsh-deepseek-account'
import { sessionKey } from './model-key.ts'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'

type Purpose = 'chat' | 'subagent' | 'compact' | 'title' | 'tool' | 'media' | 'memory' | 'other'
interface Root {
  id: SessionId
  turn?: number
}
interface BillingStep {
  turn: number
  step: number
  order?: ChatOrder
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
  private readonly roots = new WeakMap<Session, Root>()

  /** @param ctx - Account plugin lifetime and optional Session/Agent services. */
  constructor(private readonly ctx: Context) {
    ctx.on('session/event', (session, event) => {
      if (event.type === 'step/start') {
        this.steps.set(session, { turn: event.data.turn, step: event.data.step })
      } else if (event.type === 'step/end' || event.type === 'turn/end') {
        this.steps.delete(session)
        // A resident child may later be woken by a different turn.
        if (event.type === 'turn/end') {
          const root = this.roots.get(session)
          if (root) this.roots.set(session, { id: root.id })
        }
      }
    })
    ctx.on('agent/created', ({ agent, source }) => {
      const child = agent.session
      if (child.header.origin !== 'subagent' || !child.header.parentSession) return
      const parent = ctx.get('sessions')?.get(child.header.parentSession)
      if (!parent) return
      const inherited = this.roots.get(parent)
      if (parent.header.origin === 'subagent' && !inherited) return
      const id = inherited?.id ?? parent.id
      const launched = source === 'startup' && ctx.get('agents')?.currentInitiator()?.session === parent
      const turn = inherited ? inherited.turn : this.steps.get(parent)?.turn
      this.roots.set(child, launched && turn !== undefined ? { id, turn } : { id })
    })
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
   * Bind a model request to the active step and reuse its key across retries.
   *
   * @param request - Model call with its own Session ID and optional auxiliary purpose.
   * @param binding - Device login used for the call.
   * @returns A per-attempt header snapshot and its paid operation.
   */
  chat(request: GenerateOptions<string>, binding: string): { headers: Record<string, string> & { 'Idempotency-Key': string }; order: ChatOrder; key: string } {
    const id = request.sessionId
    const session = id === undefined ? undefined : this.ctx.get('sessions')?.get(id)
    const purpose = chatPurpose(request.purpose, session)
    const initiated = session && this.ctx.get('agents')?.currentInitiator()?.session === session
    const step = initiated && request.purpose === undefined ? this.steps.get(session) : undefined
    const order = step ? (step.order ??= new ChatOrder(binding)) : new ChatOrder(binding)
    const headers = this.headers(purpose, id, session, step)
    const key = order.id(binding)
    return { headers: { ...headers, 'Idempotency-Key': key }, order, key }
  }

  /**
   * Attribute a tool or media call to the session that initiated it.
   *
   * @param purpose - The QingClaw endpoint performing the paid operation.
   * @param session - Tool's explicit Session, defaulting to the web provider's initiating Agent.
   * @returns Billing hints for one submission. Receipt lookups must omit them.
   */
  tool(purpose: 'tool' | 'media', session = this.ctx.get('agents')?.currentInitiator()?.session): Record<string, string> {
    return this.headers(purpose, session?.id, session, session && this.steps.get(session))
  }

  private headers(purpose: Purpose, id?: SessionId, session?: Session, step?: BillingStep) {
    const headers: Record<string, string> = { 'X-QC-Purpose': purpose }
    if (!validBillingSession(id)) return headers
    headers['X-QC-Session-ID'] = id
    if (!session) return headers
    const root = this.roots.get(session)
    if (root && validBillingSession(root.id)) {
      headers['X-QC-Root-Session-ID'] = root.id
      if (root.turn !== undefined) headers['X-QC-Root-Turn'] = String(root.turn)
    }
    if (step) {
      headers['X-QC-Turn'] = String(step.turn)
      headers['X-QC-Step'] = String(step.step)
    } else if (purpose === 'compact') {
      const active = this.ctx.get('agents')?.turnBoundaryOf(session)
      if (active && active.openTurnStartSeq !== null) headers['X-QC-Turn'] = String(active.lastTurn)
    }
    return headers
  }
}
