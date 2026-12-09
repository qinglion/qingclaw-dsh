/** 插件 composer entry copy. */
export const zh = {
  'trigger.label': '插件',
  'menu.title': '插件',
} as const

/** Locale keys of the plugin entry. */
export type PluginHubKey = keyof typeof zh

/** English copy. */
export const en: Record<PluginHubKey, string> = {
  'trigger.label': 'Plugins',
  'menu.title': 'Plugins',
}

/** Dictionary namespace this plugin owns. */
export const NS = 'qingclaw.pluginHub'

/** Japanese messages. */
export const ja: Record<PluginHubKey, string> = {
  'trigger.label': 'プラグイン',
  'menu.title': 'プラグイン',
}

/** Spanish messages. */
export const es: Record<PluginHubKey, string> = {
  'trigger.label': 'Complementos',
  'menu.title': 'Complementos',
}

/** French messages. */
export const fr: Record<PluginHubKey, string> = {
  'trigger.label': 'Extensions',
  'menu.title': 'Extensions',
}

/** German messages. */
export const de: Record<PluginHubKey, string> = {
  'trigger.label': 'Plugins',
  'menu.title': 'Plugins',
}

/** Russian messages. */
export const ru: Record<PluginHubKey, string> = {
  'trigger.label': 'Плагины',
  'menu.title': 'Плагины',
}

/** Portuguese messages. */
export const pt: Record<PluginHubKey, string> = {
  'trigger.label': 'Plugins',
  'menu.title': 'Plugins',
}

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    /** The composer 插件 trigger and its menu. */
    'qingclaw.pluginHub': PluginHubKey
  }
}
