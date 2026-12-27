/** Per-account discovery with step-stable native and program tool declarations. */
import { createHash } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { ToolDefinition, ToolRegistry } from '@deepseek-ai/dsh-tools'
import { LlmError } from '@deepseek-ai/dsh-llm'
import { deadline } from '@deepseek-ai/dsh-timeout'
import type { ResolvedOptions } from './config.ts'
import type { GatewayMedia } from './gateway-media.ts'
import { toolSummary, type MediaCatalog, type MediaCapability } from './media-capabilities.ts'
import { MediaArgumentError, type MediaKind } from './media.ts'
import { waitForRequest } from './network-recovery.ts'
import type { websiteMedia } from './website-media.ts'

const kinds = ['image', 'video', 'audio'] as const
type Website = ReturnType<typeof websiteMedia>
type WebsiteModel = Awaited<ReturnType<Website['model']>>

/** One selection pinned to the identity that discovered it. */
export interface MediaBinding {
  readonly capability: MediaCapability
  readonly assets: MediaCatalog['assets']
  readonly gateway: GatewayMedia
  readonly origin: string
}

interface Snapshot {
  readonly catalog: MediaCatalog | undefined
  readonly models: Partial<Record<MediaKind, WebsiteModel[]>>
  readonly gateway: GatewayMedia
  readonly origin: string
  readonly expires: number
  readonly owner: string | undefined
  readonly lifetime: AbortSignal
}

interface Dependencies {
  readonly settings: () => ResolvedOptions
  readonly connect: () => Promise<GatewayMedia>
  readonly website: Website
  readonly definition: (kind: MediaKind, binding?: MediaBinding) => ToolDefinition
  readonly toolCapabilities: WeakMap<object, Record<string, unknown>>
}

function bindingFor(snapshot: Snapshot, kind: MediaKind, settings: ResolvedOptions): MediaBinding | undefined {
  const listed = snapshot.models[kind] ?? []
  const chosen = settings[`${kind}Model`]
  const selected = listed.find(entry => chosen ? entry.id === chosen : entry.default)
  const model = selected?.id ?? (chosen ? undefined : listed[0]?.id)
  const capability = snapshot.catalog?.models.find(item => item.kind === kind && item.model === model)
  if (capability && snapshot.origin === settings.protocol.baseURL) {
    return { capability, assets: snapshot.catalog?.assets, gateway: snapshot.gateway, origin: snapshot.origin }
  }
}

/**
 * Keep the registry entries identical throughout a captured step. Refreshes are published only
 * before the next capture and an approval can never silently retarget a different model.
 * @param ctx - owner of refresh work and lifecycle listeners.
 * @param deps - account services and tool factory of this plugin instance.
 * @returns Read source to include in both native and program-mode roots.
 */
export function mediaDiscovery(ctx: Context, deps: Dependencies): Pick<ToolRegistry, 'get' | 'getAll'> & {
  pdfReady(agent: object | undefined, identity: string | null): boolean
} {
  const { settings, website, connect, definition, toolCapabilities } = deps
  const views = new WeakMap<object, readonly ToolDefinition[]>()
  const published = new WeakMap<object, Snapshot | undefined>()
  let latest: Snapshot | undefined
  let pending: Promise<Snapshot> | undefined
  let controller = new AbortController()
  const active = new Set<Promise<Snapshot>>()

  async function load(signal: AbortSignal): Promise<Snapshot> {
    const { protocol, catalog: timing } = settings()
    using limit = deadline(signal, timing.timeoutMs, 'MEDIA_DISCOVERY')
    const gateway = await waitForRequest(connect(), limit.signal)
    const catalog = await gateway.capabilities(limit.signal)
    const models: Snapshot['models'] = {}
    if (catalog) {
      await Promise.all(kinds.map(async (kind) => {
        if (!catalog.models.some(item => item.kind === kind)) return
        // An unavailable category must not hide the others. Re-check listing and entitlement on submit.
        const selected = await website.list(kind, limit.signal).catch(() => undefined)
        if (selected) models[kind] = selected
      }))
    }
    limit.signal.throwIfAborted()
    let owner: string | undefined
    await gateway.checkOwner((login) => { owner = createHash('sha256').update(login).digest('hex') })
    limit.signal.throwIfAborted()
    return { catalog, models, gateway, owner, lifetime: signal, origin: protocol.baseURL, expires: Date.now() + timing.maxAgeMs }
  }

  function refresh(force: boolean): Promise<Snapshot> {
    if (pending) return pending
    if (!force && latest && latest.expires > Date.now() && latest.origin === settings().protocol.baseURL) return Promise.resolve(latest)
    const operation = load(controller.signal).then((snapshot) => {
      if (pending === operation) latest = snapshot
      return snapshot
    }).finally(() => {
      active.delete(operation)
      if (pending === operation) pending = undefined
    })
    pending = operation
    active.add(operation)
    return operation
  }

  const lookup: ToolDefinition = {
    name: 'media_capabilities',
    description: 'Refresh the selected QingClaw media model and inspect its options without generating or spending credits. Use before assuming a missing reference, editing, duration or voice feature is unavailable. Apply the result on the next step.',
    parameters: { type: 'object', additionalProperties: false, properties: {
      kind: { type: 'string', enum: [...kinds], description: 'Omit to check all three selected models and available cloud OCR, transcription, search and fetch options.' },
    } },
    output: {
      schema: { type: 'string' },
      render: (_args, value: string) => [{ type: 'text', text: value }],
    },
    execute: async (args, exec) => {
      if (!args || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).some(name => name !== 'kind')) {
        throw new MediaArgumentError('media_capabilities 只接受可选的 kind 参数。')
      }
      const filter: unknown = Reflect.get(args, 'kind')
      if (filter !== undefined && !kinds.some(kind => kind === filter)) throw new MediaArgumentError('kind 必须是 image、video 或 audio。')
      const snapshot = await waitForRequest(refresh(true), exec.signal)
      await snapshot.gateway.checkOwner()
      if (exec.agent && !exec.toolStep) publish(exec.agent)
      const selected = kinds.filter(kind => !filter || kind === filter).map((kind) => {
        const binding = bindingFor(snapshot, kind, settings())
        if (binding) return binding.capability
        const message = snapshot.catalog ? '未找到所选模型的可用声明，请在媒体设置检查选择。' : '当前网关仅支持旧版生成参数。'
        return { kind, message }
      })
      if (filter) return JSON.stringify(selected)
      return JSON.stringify({ models: selected, tools: toolSummary(snapshot.catalog?.tools ?? {}) })
    },
  }
  const original = [...kinds.map(kind => definition(kind)), lookup]
  function pdfReady(agent: object | undefined, identity: string | null): boolean {
    // Standalone hosts without an agent registry can invoke tools directly.
    if (!agent || !published.has(agent)) return !ctx.get('agents')
    const snapshot = published.get(agent)
    return !!snapshot && !snapshot.lifetime.aborted && snapshot.owner === identity && snapshot.origin === settings().protocol.baseURL
  }

  function publish(agent: object) {
    // A successful legacy response has a snapshot, even without a catalog.
    // A failed cold discovery has neither. Pin that distinction until the next step.
    published.set(agent, latest)
    if (!latest?.catalog || latest.origin !== settings().protocol.baseURL) {
      views.delete(agent)
      toolCapabilities.delete(agent)
      return
    }
    const snapshot = latest
    const selected = settings()
    const tools = kinds.flatMap((kind) => {
      const binding = bindingFor(snapshot, kind, selected)
      return binding ? [definition(kind, binding)] : []
    })
    views.set(agent, [...tools, lookup])
    toolCapabilities.set(agent, latest.catalog.tools)
  }

  ctx.on('deepseek-account/signed-out', () => {
    latest = undefined
    pending = undefined
    controller.abort(new LlmError('青狮账号已退出。', 'ABORTED'))
    controller = new AbortController()
  })
  ctx.effect(() => async () => {
    controller.abort(new LlmError('媒体能力目录已关闭。', 'ABORTED'))
    await Promise.allSettled(active)
  }, 'llm-qingclaw-account: media declarations')
  ctx.on('agent/created', async ({ agent, signal }) => {
    // The legacy schema and explicit refresh remain usable during a directory outage.
    await waitForRequest(refresh(false), signal).catch(() => undefined)
    if (!signal?.aborted) publish(agent)
  })
  ctx.on('session/event', (session, event) => {
    if (event.type !== 'turn/start' && event.type !== 'step/end') return
    const agent = ctx.get('agents')?.get(session.id)
    if (!agent || agent.session !== session) return
    publish(agent)
    if (event.type === 'turn/start') void refresh(false).catch(() => undefined)
  })
  const getAll = (scope?: object) => scope ? views.get(scope) ?? original : original
  return { pdfReady, getAll, get: (name: string, scope?: object) => getAll(scope).find(tool => tool.name === name) }
}
