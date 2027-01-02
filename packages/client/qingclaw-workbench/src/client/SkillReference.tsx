/** Session-local skill labels. Only the canonical slash token crosses the submit boundary. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-input-trigger/client'
import type {} from '@deepseek-ai/dsh-client-ui-skill/client'
import type { ConversationInputReferenceIconOwnerProps, UserTextNodeProps } from '@deepseek-ai/dsh-client-ui-conversation/client'
import { IconSkillOutlineRegular, ReferenceChip } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { HostObservable, InjectFace, PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { WorkbenchSkill } from '../types.ts'
import { NS } from './locales.ts'
import { skillSource, skillTitle } from './skill-directory.ts'
import css from './SkillTrigger.module.css'

type Catalog = ReadonlyMap<string, WorkbenchSkill>

/** Share one read across visible transcript references, including restored conversations. */
function labelStore(ctx: Context, sessionId: SessionId) {
  let snapshot: Catalog = new Map()
  let initialized = false
  let pending: AbortController | undefined
  const listeners = new Set<() => void>()
  const update = (skills: readonly WorkbenchSkill[]) => {
    pending?.abort()
    pending = undefined
    initialized = true
    snapshot = new Map(skills.filter(skill => skill.enabled).map(skill => [skill.name, skill]))
    for (const listener of listeners) listener()
  }
  const observable: HostObservable<Catalog> = {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener)
      if (!initialized && !pending) {
        const controller = new AbortController()
        pending = controller
        void ctx.remote.qingclawWorkbench.listSkills(sessionId, false, controller.signal).then((result) => {
          if (!controller.signal.aborted && result.ok) update(result.value)
        }).catch(() => {
          // A disconnected Host leaves the original command readable.
        }).finally(() => { if (pending === controller) pending = undefined })
      }
      return () => {
        listeners.delete(listener)
        if (!listeners.size) { pending?.abort(); pending = undefined }
      }
    },
  }
  return { observable, update, refreshAliases: () => { update([...snapshot.values()]) } }
}

interface ReferenceInjected {
  hooks: { catalog: HostObservable<Catalog> }
  open: (ref: string) => void
}

function SentSkill({ node, raw, interactive, useCatalog, t, open }: UserTextNodeProps<'skill'>
  & PropsLocale<typeof NS> & InjectFace<ReferenceInjected>) {
  const catalog = useCatalog(value => value)
  const skill = catalog.get(node.data.name)
  const label = skill && skillTitle(skill, t)
  return <ReferenceChip appearance="skill" label={label && label !== node.data.name ? label : raw} title={raw}
    {...interactive && { onActivate: () => { open(raw) } }} />
}

function SkillIcon({ size, className, reference }: ConversationInputReferenceIconOwnerProps) {
  return <span className={className} title={reference}><IconSkillOutlineRegular size={size} className={css.glyph} /></span>
}

/**
 * Bind display names to the current Session generation and release the slots with the plugin.
 * @param ctx - workbench client scope.
 * @returns the shared label store for one live Session.
 */
export function installSkillReferences(ctx: Context) {
  const stores = new WeakMap<Context, ReturnType<typeof labelStore>>()
  const storeFor = (sessionId: SessionId) => {
    const scope = ctx.get('sessions')?.binding(sessionId)?.ctx
    if (!scope) return labelStore(ctx, sessionId)
    let store = stores.get(scope)
    if (!store) { store = labelStore(ctx, sessionId); stores.set(scope, store) }
    return store
  }
  ctx.inject(['inputTriggers', 'sessions'], (scope) => {
    const open = (sessionId: SessionId, ref: string) => {
      const binding = scope.sessions.binding(sessionId)
      return !!binding && scope.inputTriggers.sessionOf(binding.ctx).openReference('skill', { ref })
    }
    scope.effect(() => scope.inputTriggers.registerSource({
      trigger: '/', name: skillSource, showGroupTitle: false,
      candidates: async () => [],
      onPick: () => undefined,
      openReference: (session, { ref }) => open(session.sessionId, ref),
      codec: { clipboardText: ref => ref, serialize: ref => Promise.resolve(ref) },
    }), 'qingclaw-workbench: skill reference codec')
    scope.slots.inject('conversation.input.reference.icon', () => scope.slots.register({
      name: 'conversation.input.reference.icon', key: skillSource,
    }, SkillIcon))
    scope.slots.inject('conversation.user.text.node', () => scope.slots.register({
      name: 'conversation.user.text.node', key: 'skill', priority: 50, locale: NS,
      inject: (sessionId): ReferenceInjected => ({
        hooks: { catalog: storeFor(sessionId).observable },
        open: (ref) => { open(sessionId, ref) },
      }),
    }, SentSkill))
  })
  return storeFor
}
