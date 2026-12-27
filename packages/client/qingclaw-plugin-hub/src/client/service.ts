/**
 * PluginHubRuntime (`ctx.qingclawPluginHub`): the registry behind the composer's
 * 插件 menu. Platform plugins register data-only rows here instead of adding
 * their own composer icon, so the tool row gains one collection rather than one
 * glyph per installed plugin.
 *
 * Rows are published as one immutable snapshot; registration republishes it in
 * the same step that mutates the registry, so a menu already on screen updates
 * through its bound selector hook. Registrations are effects owned by the
 * contributing fiber: unloading a plugin removes its row, and the hub's own
 * disposal clears the registry.
 */
import { HarnessError } from '@deepseek-ai/dsh-error'
import { Service } from '@deepseek-ai/cordis'
import type { Context } from '@deepseek-ai/cordis'
import type { PluginHubContract, PluginHubItem } from './contract.ts'

/** Position a row takes when it declares none. */
const DEFAULT_ORDER = 100

/** Frozen empty snapshot: identity stays stable while nothing is registered. */
const EMPTY: readonly PluginHubItem[] = Object.freeze([])

/** The `ctx.qingclawPluginHub` registry. */
export class PluginHubRuntime extends Service implements PluginHubContract {
  /** Rows keyed by their stable id. */
  private readonly entries = new Map<string, PluginHubItem>()
  /** Current immutable snapshot handed to render code. */
  private snapshot: readonly PluginHubItem[] = EMPTY
  /** Selector-hook listeners bound by the renderer. */
  private readonly listeners = new Set<() => void>()

  /** Source the composer entry binds as its `useItems` hook. */
  readonly items: { getSnapshot(): readonly PluginHubItem[]; subscribe(listener: () => void): () => void } = {
    getSnapshot: () => this.snapshot,
    subscribe: (listener) => {
      this.listeners.add(listener)
      return () => { this.listeners.delete(listener) }
    },
  }

  /**
   * @param ctx - owning client context; the service registers itself as
   * `qingclawPluginHub` and follows that fiber's lifetime.
   */
  constructor(ctx: Context) {
    super(ctx, 'qingclawPluginHub')
  }

  /**
   * Register one row; the effect disposer rides the caller's fiber.
   * @param item - the row and its action.
   * @returns the idempotent disposer removing the row.
   * @throws when `id` is empty or already registered.
   */
  register(item: PluginHubItem): () => void {
    const dispose = this.ctx.effect(() => {
      if (item.id === '') throw new HarnessError('qingclaw-plugin-hub: a row needs a non-empty id', 'PLUGIN_HUB_INVALID_ROW')
      if (this.entries.has(item.id)) {
        throw new HarnessError(`qingclaw-plugin-hub: duplicate row "${item.id}"`, 'PLUGIN_HUB_DUPLICATE_ROW')
      }
      this.entries.set(item.id, item)
      this.publish()
      return () => {
        this.entries.delete(item.id)
        this.publish()
      }
    }, 'qingclawPluginHub.register()')
    return () => { void dispose() }
  }

  /**
   * Run one row's action for a conversation. The menu closes before this call;
   * an unknown id (the row's plugin unloaded while the menu was open) is a no-op.
   * @param itemId - the row id picked by the reader.
   * @param sessionId - the conversation that opened the hub.
   */
  run(itemId: string, sessionId: string): void {
    const item = this.entries.get(itemId)
    if (item === undefined) return
    const report = (error: unknown): void => {
      console.error(`qingclaw-plugin-hub: row "${itemId}" failed`, error)
    }
    try {
      const result = item.run({ sessionId })
      void Promise.resolve(result).catch(report)
    } catch (error) {
      report(error)
    }
  }

  /** Publish a new snapshot: sorted by row position, registration order on ties. */
  private publish(): void {
    this.snapshot = this.entries.size === 0
      ? EMPTY
      : Object.freeze([...this.entries.values()].sort(
        (left, right) => (left.order ?? DEFAULT_ORDER) - (right.order ?? DEFAULT_ORDER),
      ))
    for (const listener of [...this.listeners]) listener()
  }
}
