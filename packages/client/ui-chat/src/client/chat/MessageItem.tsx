import { memo, useCallback, useEffect, useMemo, useState } from 'react'
import type { ReactNode } from 'react'
import type { PendingSubmission } from '@deepseek-ai/dsh-api-session-controller/client'
import type { InjectFace, PropsRenderFactories, PropsRenderSlots } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { UserTextFacts } from '@deepseek-ai/dsh-client-ui-conversation/client'
import {
  DisclosureRow, IconBranchOutlineRegular, IconWarningOutlineRegular, IconWifiOffOutlineRegular, IconWifiOutlineRegular,
  InspectButton, JsonBlock, StateDot,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type {
  ChatNodeOwnerProps, ChatNodeViewProps, ChatViewSlotProps, OutputPauseInjected, UserContentAttachment, UserContentData, UserContentInput,
} from '../contract/slots.ts'
import type { ModelRetryNode, TurnErrorNode, UserMessageNode } from '../contract/snapshot.ts'
import { isAccountPause } from '../contract/turn-process.ts'
import { hasRetryResponse } from '../contract/assistant-content.ts'
import { CommandStatusRow } from './CommandStatusRow.tsx'
import { CompactionItem, type CompactionRowInjected } from './CompactionItem.tsx'
import { ContextInjectionRow } from './ContextInjectionRow.tsx'
import { StoppedWork } from './StoppedWork.tsx'
import { MessageIconActions } from './MessageIconActions.tsx'
import a11yCss from './accessibility.module.css'
import css from './MessageItem.module.css'

const EMPTY_TEXT_FACTS: Readonly<Partial<UserTextFacts>> = {}

type UserImage = Extract<UserMessageNode['content'][number], { type: 'image' }>
type UserFile = Extract<UserMessageNode['content'][number], { type: 'file' }>
function contentParts(content: readonly unknown[]): {
  text: string
  attachments: UserContentAttachment[]
  rest: unknown[]
} {
  const texts: string[] = []
  const attachments: UserContentAttachment[] = []
  const rest: unknown[] = []
  for (const block of content) {
    const b = block as { type?: string; text?: string; attachment?: unknown }
    if (b.type === 'text' && typeof b.text === 'string') texts.push(b.text)
    else if (b.type === 'image' && b.attachment !== undefined) {
      attachments.push({ type: 'image', image: { attachment: (b as UserImage).attachment } })
    }
    else if (b.type === 'file' && b.attachment !== undefined) {
      attachments.push({ type: 'file', file: (b as UserFile).attachment })
    }
    else rest.push(block)
  }
  return { text: texts.join(''), attachments, rest }
}

function retrySeconds(milliseconds: number): number {
  return Math.max(0, Math.ceil(milliseconds / 1_000))
}

interface RetryCountdown {
  deadline: number
  seconds: number
}

function failureMessage(message: string, code: unknown, t: ChatViewSlotProps['t']): string {
  switch (code) {
    case 'ACCOUNT_SIGNED_OUT': return t('message.failure.accountSignedOut')
    case 'INTERRUPTED': return t('message.failure.interrupted')
    case 'WORKING_DIRECTORY_UNAVAILABLE': return t('message.failure.workspaceUnavailable')
    case 'ACCOUNT_SIGN_IN_REQUIRED': return t('message.failure.accountSignInRequired')
    case 'ACCOUNT_UPLOAD_INTERRUPTED': return t('message.failure.uploadInterrupted')
    case 'ACCOUNT_STREAM_INTERRUPTED': return t('message.failure.streamInterrupted')
    case 'ACCOUNT_ORDER_CHECK': return t('message.failure.orderCheck')
    case 'ACCOUNT_QUOTA_HELD': return t('message.failure.quotaHeld')
    case 'ACCOUNT_QUOTA': return t('message.failure.accountQuota')
    case 'QUOTA': return t('message.failure.quota')
    case 'AUTH': return t('message.failure.auth')
    case 'TRANSPORT':
    case 'TIMEOUT': return t('message.failure.network')
    case 'RATE_LIMIT':
    case 'ACCOUNT_RATE_LIMIT': return t('message.failure.rateLimit')
    case 'SERVER': return t('message.failure.server')
    default:
      // Uncoded failures keep their recorded message; coded provider errors
      // always get localized, actionable copy instead of English diagnostics.
      if (code === undefined) return message
      return typeof code === 'string' && /^HTTP_5\d{2}$/u.test(code)
        ? t('message.failure.server')
        : t('message.failure.unknown')
  }
}

/** The retry glyph: an empty model answer is a warning; other failures read as connection trouble. */
function retryIcon(node: ModelRetryNode, failed: boolean): ReactNode {
  if (node.failure.code === 'EMPTY_RESPONSE') return <IconWarningOutlineRegular />
  return failed ? <IconWifiOffOutlineRegular /> : <IconWifiOutlineRegular />
}

function ModelRetryItem({ node, waiting, failed, grouped, inspect, t }: {
  node: ModelRetryNode
  /** The retry has started and its first response block is still pending. */
  waiting: boolean
  failed: boolean
  /** Whether the row sits beside step-group headers and uses their type size. */
  grouped: boolean
  inspect: (() => void) | undefined
  t: ChatViewSlotProps['t']
}) {
  const [open, setOpen] = useState(false)
  const toggle = useCallback(() => { setOpen(value => !value) }, [])
  // Anchor the host-scheduled delay to this browser's first render of the
  // retry node. Host event time and Date.now() may belong to different clocks.
  const deadline = useMemo(() => Date.now() + node.delayMs, [node.delayMs, node.seq])
  const scheduled = node.retryState === 'scheduled'
  const uploadInterrupted = node.failure.code === 'ACCOUNT_UPLOAD_INTERRUPTED'
  const maximum = uploadInterrupted ? node.retry : node.mode === 'normal' ? node.maxRetries : '∞'
  const [countdown, setCountdown] = useState<RetryCountdown>(() => ({
    deadline,
    seconds: retrySeconds(deadline - Date.now()),
  }))
  const remainingSeconds = countdown.deadline === deadline
    ? countdown.seconds
    : retrySeconds(deadline - Date.now())

  useEffect(() => {
    if (!scheduled) return
    const updateCountdown = (): number => {
      const next = retrySeconds(deadline - Date.now())
      setCountdown(current => (
        current.deadline === deadline && current.seconds === next
          ? current
          : { deadline, seconds: next }
      ))
      return next
    }
    if (updateCountdown() === 0) return
    const timer = window.setInterval(() => {
      if (updateCountdown() === 0) window.clearInterval(timer)
    }, 250)
    return () => { window.clearInterval(timer) }
  }, [scheduled, deadline])

  // Only the host can confirm a resend. Expiry of the local timer just hides the countdown.
  const retrying = scheduled || waiting
  let label: string
  if (waiting) label = t('message.retry.waiting')
  else if (node.retryState === 'cancelled') label = t('message.retry.cancelled')
  else if (scheduled) label = t('message.retry.scheduled')
  else label = t('message.retry.started')
  const counting = scheduled && remainingSeconds > 0
  const title = t('message.retry.title', { label, retry: node.retry, maximum })
  const status = counting
    ? t('message.retry.status', { label, retry: node.retry, maximum, seconds: remainingSeconds })
    : title
  return (
    <div className={grouped ? css.retryBesideGroups : undefined} data-retry-row data-inspect-scope
      data-active={retrying || undefined} data-failed={failed || undefined}>
      <span className={a11yCss.visuallyHidden} role="status" aria-atomic="true">{status}</span>
      <DisclosureRow icon={retryIcon(node, failed)} title={title}
        rowClassName={css.retryRow} leadingClassName={css.retryLeading} titleClassName={css.retryTitle}
        running={retrying} open={open} expandable expandOnRowClick keepContentWhenOpen onToggle={toggle}
        collapsedContent={counting && <>
          <span className={css.retrySeparator} data-shimmer-decoration aria-hidden />
          <span className={css.retryProgress}>{t('message.retry.countdown', { seconds: remainingSeconds })}</span>
        </>}>
        <div className={css.retryDetails}>
          <div>
            <span className={css.retryDetailLabel}>{t('message.retry.delay')}</span>
            {t('duration.milliseconds', { milliseconds: Math.round(node.delayMs) })}
          </div>
          <div>
            <span className={css.retryDetailLabel}>{t('message.retry.failure')}</span>
            <span title={node.failure.message}>
              {uploadInterrupted ? t('message.retry.uploadInterrupted') : failureMessage(node.failure.message, node.failure.code, t)}
            </span>
          </div>
        </div>
        {inspect !== undefined && <InspectButton label={t('message.retry.inspect')} onClick={inspect} />}
      </DisclosureRow>
    </div>
  )
}

/** Persistent, turn-positioned feedback for a terminal failure. */
function TurnErrorItem({ node, t }: {
  node: TurnErrorNode
  t: ChatViewSlotProps['t']
}) {
  const workspaceUnavailable = node.code === 'WORKING_DIRECTORY_UNAVAILABLE'
  const stopped = node.code === 'INTERRUPTED' || node.code === 'ACCOUNT_STREAM_INTERRUPTED'
  const showCode = !workspaceUnavailable && node.code !== undefined && !stopped
    && node.code !== 'ACCOUNT_UPLOAD_INTERRUPTED' && node.code !== 'ACCOUNT_ORDER_CHECK'
  let title = t('message.turnError')
  if (workspaceUnavailable) title = t('message.workspaceUnavailable')
  else if (node.code === 'ACCOUNT_SIGNED_OUT' || stopped) title = t('message.taskStopped')
  return (
    <div className={css.turnErrorRow} role="status">
      <StateDot state={workspaceUnavailable ? 'warning' : 'error'} className={css.turnErrorDot} />
      <div className={css.turnErrorCopy}>
        <span className={workspaceUnavailable ? css.maxTokensTitle : css.turnErrorTitle}>{title}</span>
        <span className={css.turnErrorMessage} title={workspaceUnavailable ? undefined : node.message}>
          {failureMessage(node.message, node.code, t)}
        </span>
      </div>
      {showCode && <code className={css.turnErrorCode}>{node.code}</code>}
    </div>
  )
}

/** Persistent, turn-positioned notice for a turn ended at the output-token cap. */
function TurnMaxTokensItem({ t }: {
  t: ChatViewSlotProps['t']
}) {
  return (
    <div className={css.turnErrorRow} role="status">
      <StateDot state="warning" className={css.turnErrorDot} />
      <div className={css.turnErrorCopy}>
        <span className={css.maxTokensTitle}>{t('message.maxTokens')}</span>
        <span className={css.turnErrorMessage}>{t('message.maxTokens.hint')}</span>
      </div>
    </div>
  )
}

/**
 * A row the message-source seat decorates. A durable Chat node satisfies it;
 * pending and local-echo rows pass a source-less stand-in.
 */
interface DecoratedRow {
  readonly kind: 'user' | 'steering'
  readonly data: { readonly source: unknown }
}

/** Pending and local-echo rows carry no durable source for the seat to elect. */
const UNDECORATED_ROW: DecoratedRow = { kind: 'user', data: { source: null } }

/** Occupant used by rows that do not own the message-source seat. */
const NO_MESSAGE_SOURCE: PropsRenderSlots<'conversation.chat.user.before'>['renderSlotChain'] = () => null

/** Right-aligned bubble shared by user and steering rows. */
function UserStyleBubble({
  node, renderSlotChain, content, loadImage, renderFactorySlot, actions,
  pending = false, echo = false, batchStart = false,
  referenceLabels, skillNames, previewAttachments, facts: inputFacts = EMPTY_TEXT_FACTS, interactive = false,
}: {
  content: readonly unknown[]
  renderFactorySlot: PropsRenderFactories['renderFactorySlot']
  /** Optional IconActions (or similar) below the bubble; receives the joined text. */
  actions?: (text: string) => ReactNode
  /** Row whose durable source the message-source seat elects above this bubble. */
  node: DecoratedRow
  /** Seat renderer; rows that do not own the seat pass {@link NO_MESSAGE_SOURCE}. */
  renderSlotChain: PropsRenderSlots<'conversation.chat.user.before'>['renderSlotChain']
  /** Whether this is the Host-authoritative pre-admission steering projection. */
  pending?: boolean
  /** Whether this is a local submission echo (invisible marker; the echo renders exactly like its durable replacement). */
  echo?: boolean
  /** Whether this admitted steering row starts its claim's batch and keeps the Turn tail slot above it. */
  batchStart?: boolean
  /** Exact session mention labels associated by the adjacent recall node. */
  referenceLabels?: readonly string[]
  /** Skill names the step's `skill-invocation` injections loaded for this message. */
  skillNames?: readonly string[]
  /** Local submission-echo attachments replacing the content-derived attachment sequence. */
  previewAttachments?: readonly UserContentAttachment[]
  /** Inputs used by text transforms, separate from row and rendering props. */
  facts?: Readonly<Partial<UserTextFacts>>
} & Pick<ChatNodeOwnerProps, 'loadImage'> & Pick<UserContentInput, 'interactive'>): ReactNode {
  const parts = useMemo(() => contentParts(content), [content])
  const prepared = useMemo<UserContentData>(() => ({
    text: parts.text,
    attachments: previewAttachments ?? parts.attachments,
    extraBlocks: parts.rest,
    ...(referenceLabels === undefined ? {} : { referenceLabels }),
  }), [parts, previewAttachments, referenceLabels])
  const facts = useMemo<Readonly<Partial<UserTextFacts>>>(() => ({
    ...inputFacts,
    ...(referenceLabels === undefined ? {} : { sessionLabels: referenceLabels }),
    ...(skillNames === undefined ? {} : { skillNames }),
  }), [inputFacts, referenceLabels, skillNames])
  return (
    <div
      className={css.userRow}
      data-pending-steering={pending || undefined}
      data-submission-echo={echo || undefined}
      data-chat-steering-batch={batchStart ? 'start' : undefined}
    >
      {renderSlotChain('conversation.chat.user.before', { source: node.data.source, kind: node.kind }, { fallback: null })}
      {renderFactorySlot('conversation.chat.user.content', {
        content: prepared,
        loadImage,
        facts,
        interactive,
      })}
      {actions?.(prepared.text)}
    </div>
  )
}

/**
 * Render one Host-authoritative pending steering item with the same visual
 * language as its eventual durable transcript node.
 * @param props - pending content, authorized image loader, and Factory/locale seats.
 * @returns the pending steering bubble.
 */
export function PendingSteeringBubble({ content, loadImage, renderFactorySlot, t }: {
  content: readonly unknown[]
  renderFactorySlot: PropsRenderFactories['renderFactorySlot']
  t: ChatViewSlotProps['t']
} & Pick<ChatNodeOwnerProps, 'loadImage'>): ReactNode {
  const renderActions = useCallback((text: string) => (
    <MessageIconActions
      text={text}
      clock="start"
      className={css.actions}
      t={t}
    />
  ), [t])
  return (
    <UserStyleBubble
      node={UNDECORATED_ROW}
      renderSlotChain={NO_MESSAGE_SOURCE}
      content={content}
      renderFactorySlot={renderFactorySlot}
      loadImage={loadImage}
      pending
      actions={renderActions}
    />
  )
}

/**
 * Render one local transcript or steering submission echo with the same
 * visual language and surface marker as the Host occurrence that replaces
 * it: draft text plus object-URL previews, visible from the submit click
 * until the durable `user/message` or steering occurrence renders.
 * @param props - the pending submission, authorized image loader, and render seats.
 * @returns the echoed user bubble.
 */
export function PendingSubmissionBubble({ submission, loadImage, renderFactorySlot, t }: {
  submission: PendingSubmission
  renderFactorySlot: PropsRenderFactories['renderFactorySlot']
  t: ChatViewSlotProps['t']
} & Pick<ChatNodeOwnerProps, 'loadImage'>): ReactNode {
  const content = useMemo(
    () => (submission.text === '' ? [] : [{ type: 'text', text: submission.text }]),
    [submission.text],
  )
  const previewAttachments = useMemo<readonly UserContentAttachment[]>(
    () => submission.attachments.map(attachment => attachment.type === 'image'
      ? {
        type: 'image',
        image: {
          preview: {
            url: attachment.value.previewUrl,
            ...(attachment.value.name === undefined ? {} : { name: attachment.value.name }),
            ...(attachment.value.width === undefined ? {} : { width: attachment.value.width }),
            ...(attachment.value.height === undefined ? {} : { height: attachment.value.height }),
          },
        },
      }
      : { type: 'file', file: attachment.value }),
    [submission.attachments],
  )
  const renderActions = useCallback((text: string) => (
    <MessageIconActions
      text={text}
      time={submission.time}
      clock="start"
      className={css.actions}
      t={t}
    />
  ), [submission.time, t])
  return (
    <UserStyleBubble
      node={UNDECORATED_ROW}
      renderSlotChain={NO_MESSAGE_SOURCE}
      content={content}
      previewAttachments={previewAttachments}
      renderFactorySlot={renderFactorySlot}
      loadImage={loadImage}
      pending={submission.placement === 'steering'}
      echo
      actions={renderActions}
    />
  )
}

/**
 * Official user and admitted-steering keyed Chat renderer.
 *
 * Renders the durable-message chain seat directly above the bubble. The seat is
 * declared by the `user` registration alone, so a steering row renders the same
 * bubble without asking for it.
 */
export const UserMessageNodeView = memo(function UserMessageNodeView({
  node, renderFactorySlot, loadImage, renderSlotChain, renderSlot, t,
}: ChatNodeViewProps<'user' | 'steering'> & {
  /** Bound by the `user` keyed registration, the only entry that declares the seat. */
  renderSlotChain: PropsRenderSlots<'conversation.chat.user.before'>['renderSlotChain']
  /** Bound by the `user` keyed registration, the only entry that declares the action list. */
  renderSlot: PropsRenderSlots<'conversation.chat.user-actions'>['renderSlot']
}) {
  const data = node.data
  // A steering row shares the renderer without the action list; a synthetic projection names no durable message.
  const userActions = node.kind === 'user' && data.messageId !== undefined
    ? renderSlot('conversation.chat.user-actions', { messageId: data.messageId })
    : null
  const renderActions = useCallback((text: string) => (
    <MessageIconActions
      text={text}
      time={data.time}
      clock="start"
      className={css.actions}
      extraActions={userActions}
      t={t}
    />
  ), [data.time, t, userActions])
  return (
    <UserStyleBubble
      node={node}
      renderSlotChain={renderSlotChain}
      content={data.content}
      interactive
      renderFactorySlot={renderFactorySlot}
      loadImage={loadImage}
      batchStart={node.kind === 'steering' && node.data.batchStart === true}
      {...data.referenceLabels === undefined ? {} : { referenceLabels: data.referenceLabels }}
      {...data.skillNames === undefined ? {} : { skillNames: data.skillNames }}
      actions={renderActions}
    />
  )
})

/** Injected-context keyed Chat renderer. */
export const ContextMessageNodeView = memo(function ContextMessageNodeView({ node, t }: ChatNodeViewProps<'context'>) {
  const data = node.data
  return (
    <ContextInjectionRow
      content={data.content}
      source={data.source}
      producer={data.producer}
      form={data.form}
      t={t}
    />
  )
})

/** Automatic compaction keyed Chat renderer. */
export const CompactionNodeView = memo(function CompactionNodeView({
  node, openCompaction, useCompactionPreview, t,
}: ChatNodeViewProps<'compaction'> & InjectFace<CompactionRowInjected>) {
  const available = useCompactionPreview(value => value)
  const data = node.data
  if (data.kind === 'compaction-progress') {
    const title = t('message.compaction.commandTitle')
    if (data.status === 'running') return <CommandStatusRow title={title} state="running" summary={t('message.compaction.running')} body={null} t={t} />
    const error = data.status === 'interrupted' ? t('message.taskStopped') : data.error
    return <CommandStatusRow title={title} state={error === undefined ? 'ok' : 'error'} summary={error ?? t('command.done')}
      body={error?.includes('\n') ? error : null} t={t} />
  }
  return <CompactionItem node={data} openCompaction={available ? openCompaction : undefined} t={t} />
})

/**
 * Divider between a forked Session's inherited history and its own messages. A rewind child draws none: it
 * takes its source's place, so the inherited history is this conversation's own.
 */
export const InheritedHistoryNodeView = memo(function InheritedHistoryNodeView({ sessionId, useSessions, t }: ChatNodeViewProps<'inherited-history'>) {
  const origin = useSessions(s => s.byId[sessionId]?.origin)
  if (origin === 'rewind') return null
  return (
    <div className={css.inheritedHistoryRow} role="separator" aria-label={t('message.inheritedHistory')}>
      <span className={css.inheritedHistoryLine} aria-hidden />
      <span className={css.inheritedHistoryCaption} aria-hidden>
        <IconBranchOutlineRegular className={css.inheritedHistoryIcon} />
        <span className={css.inheritedHistoryLabel}>{t('message.inheritedHistory')}</span>
      </span>
      <span className={css.inheritedHistoryLine} aria-hidden />
    </div>
  )
})

/** Correlated retry-chain keyed Chat renderer. */
export const RetryNodeView = memo(function RetryNodeView({ node, inspectRequest, stepRunsGrouped, useChat, t }: ChatNodeViewProps<'model-retry'>) {
  const { current, failed, inFlight } = node.data
  const waiting = useChat(snapshot => inFlight && !hasRetryResponse(snapshot.timeline, current))
  const inspect = useMemo(() => inspectRequest === undefined
    ? undefined
    : () => { inspectRequest(current.turn, current.step) }, [inspectRequest, current.turn, current.step])
  return <ModelRetryItem node={current} waiting={waiting} failed={failed} grouped={stepRunsGrouped === true} inspect={inspect} t={t} />
})

type PauseHooks = Pick<ChatNodeViewProps<'turn-error'>, 'useAccess' | 'useChat' | 'useProjection' | 'useSession'>

/** A queued continuation owns the task before its next turn appears in the timeline. */
function usePauseState({ useAccess, useChat, useProjection, useSession }: PauseHooks, turn: number) {
  const latest = useChat(snapshot => snapshot.timeline.turnOrder.at(-1) === turn)
  const busy = useSession(session => session.running || session.pendingSubmissions.length > 0)
  const writable = useSession(session => session.openState === 'open' && !session.removed && !session.subagent)
  const allowed = useAccess('session/prompt')
  const queued = useProjection('inbox', inbox => !!inbox && (inbox['next-step'].length > 0 || inbox['next-turn'].length > 0))
  if (!latest || busy || queued) return 'hidden'
  if (!allowed || !writable) return 'readonly'
  return 'resume'
}

/** Terminal turn-error keyed Chat renderer. */
export const TurnErrorNodeView = memo(function TurnErrorNodeView(
  props: ChatNodeViewProps<'turn-error'> & Pick<PropsRenderSlots<'conversation.chat.turn-pause'>, 'renderSlotChain'>,
) {
  const { node, t, openFile, renderSlotChain } = props
  const pause = usePauseState(props, node.data.turn)
  const fallback = <TurnErrorItem node={node.data} t={t} />
  const { code, progress } = node.data
  if (!progress) return fallback
  const work = <StoppedWork progress={progress} openFile={openFile} t={t} />
  if (!isAccountPause(code)) return <>{work}{fallback}</>
  if (pause === 'hidden') return work
  return <>{work}{renderSlotChain('conversation.chat.turn-pause', {
    code, progress, openFile, advice: failureMessage(node.data.message, code, t),
    ...pause === 'resume' ? { resumeTurn: node.data.turn } : {},
  }, { fallback })}</>
})

/** Max-tokens turn-end notice keyed Chat renderer. */
export const TurnMaxTokensNodeView = memo(function TurnMaxTokensNodeView(
  props: ChatNodeViewProps<'turn-max-tokens'> & InjectFace<OutputPauseInjected>
    & Pick<PropsRenderSlots<'conversation.chat.output-pause'>, 'renderSlotChain'>,
) {
  const { node, t, renderSlotChain, useOutputPauseAvailable, useTurnData } = props
  const available = useOutputPauseAvailable(value => value)
  const tail = useTurnData('turn-tail')
  const pause = usePauseState(props, node.data.turn)
  const work = tail?.progress && <StoppedWork progress={tail.progress} openFile={props.openFile} t={t} />
  if (!available || !tail?.outputPause) return <>{work}<TurnMaxTokensItem t={t} /></>
  if (pause === 'hidden') return work ?? null
  const advice = t('message.continuation.saved')
  return <>{work}{renderSlotChain('conversation.chat.output-pause', {
    code: 'OUTPUT_LIMIT', advice,
    ...pause === 'resume' ? { resumeTurn: node.data.turn } : {},
  }, { fallback: <div role="status">{advice}</div> })}</>
})

/** Explicit unknown-surface keyed Chat renderer. */
export const UnknownNodeView = memo(function UnknownNodeView({ node, t }: ChatNodeViewProps<'unknown'>) {
  const data = node.data
  const truncatedLabel = useCallback((total: number) => t('json.truncated', { total }), [t])
  return (
    <div className={css.contextRow}>
      <JsonBlock
        label={t('message.unknownSurface', { type: data.type })}
        payload={data.data}
        truncatedLabel={truncatedLabel}
      />
    </div>
  )
})
