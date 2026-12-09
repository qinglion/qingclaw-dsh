/** 插件 composer entry copy. */
export const zh = {
  'trigger.label': '插件',
  'menu.title': '插件',
} as const

/** Locale keys of the plugin entry. */
export type PluginHubKey = keyof typeof zh

/** English copy; other languages fall back to it. */
export const en: Record<PluginHubKey, string> = {
  'trigger.label': 'Plugins',
  'menu.title': 'Plugins',
}

/** Dictionary namespace this plugin owns. */
export const NS = 'qingclaw.pluginHub'

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    /** The composer 插件 trigger and its menu. */
    'qingclaw.pluginHub': PluginHubKey
  }
}
