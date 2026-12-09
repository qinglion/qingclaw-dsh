/**
 * The plugin-hub contribution contract: what a platform plugin registers, and
 * the service face it registers through. Kept free of implementation imports so
 * a contributing package can depend on these declarations alone.
 */
import type { ReactNode } from 'react'

/** Values an action receives when the reader picks its row. */
export interface PluginHubScope {
  /** The conversation whose composer opened the hub. */
  sessionId: string
}

/** One action row inside the composer's 插件 menu. */
export interface PluginHubItem {
  /** Stable id, unique across the hub; a duplicate registration throws. */
  id: string
  /** Row position, ascending; omitted uses 100. Ties keep registration order. */
  order?: number
  /** Row glyph, drawn at 16px in the row's leading slot. */
  icon?: ReactNode
  /** Row label, read at render time so it follows the active language. */
  label: () => string
  /** Legacy description metadata accepted from existing contributors. */
  description?: () => string
  /**
   * The action. The hub closes its menu before calling this, so opening a panel,
   * dialog, or another overlay from here never fights the menu for focus.
   * Rejections are reported to the console and never reopen the menu.
   * @param scope - the conversation the action runs for.
   */
  run: (scope: PluginHubScope) => void | Promise<void>
}

/** The `qingclawPluginHub` client service face. */
export interface PluginHubContract {
  /**
   * Register one action row. The disposer rides the calling plugin's fiber, so
   * unloading the contributor removes its row; the returned function is
   * idempotent.
   * @param item - the row and its action.
   * @returns the disposer removing the row.
   */
  register(item: PluginHubItem): () => void
}

/**
 * Business face one hub entry receives: the rows as a bare observable plus the
 * dispatcher. The renderer binds `items` to the `useItems` selector hook.
 */
export interface PluginHubInjected {
  hooks: { items: { getSnapshot(): readonly PluginHubItem[]; subscribe(listener: () => void): () => void } }
  /** Run one row's action for the entry's own conversation. */
  run: (itemId: string) => void
}
