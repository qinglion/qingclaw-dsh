/** 插件 composer entry copy. */
export const zh = {
  'trigger.label': '插件',
  'menu.title': '插件',
  'menu.search': '搜索插件',
  'menu.clear': '清空搜索',
  'menu.empty': '未找到匹配的插件',
} as const

/** Locale keys of the plugin entry. */
export type PluginHubKey = keyof typeof zh

/** English copy. */
export const en: Record<PluginHubKey, string> = {
  'trigger.label': 'Plugins',
  'menu.title': 'Plugins',
  'menu.search': 'Search plugins',
  'menu.clear': 'Clear search',
  'menu.empty': 'No matching plugins',
}

/** Dictionary namespace this plugin owns. */
export const NS = 'qingclaw.pluginHub'

/** Japanese messages. */
export const ja: Record<PluginHubKey, string> = {
  'trigger.label': 'プラグイン',
  'menu.title': 'プラグイン',
  'menu.search': 'プラグインを検索',
  'menu.clear': '検索をクリア',
  'menu.empty': '一致するプラグインはありません',
}

/** Spanish messages. */
export const es: Record<PluginHubKey, string> = {
  'trigger.label': 'Complementos',
  'menu.title': 'Complementos',
  'menu.search': 'Buscar complementos',
  'menu.clear': 'Borrar búsqueda',
  'menu.empty': 'No se encontraron complementos',
}

/** French messages. */
export const fr: Record<PluginHubKey, string> = {
  'trigger.label': 'Extensions',
  'menu.title': 'Extensions',
  'menu.search': 'Rechercher une extension',
  'menu.clear': 'Effacer la recherche',
  'menu.empty': 'Aucune extension trouvée',
}

/** German messages. */
export const de: Record<PluginHubKey, string> = {
  'trigger.label': 'Plugins',
  'menu.title': 'Plugins',
  'menu.search': 'Plugins suchen',
  'menu.clear': 'Suche löschen',
  'menu.empty': 'Keine passenden Plugins',
}

/** Russian messages. */
export const ru: Record<PluginHubKey, string> = {
  'trigger.label': 'Плагины',
  'menu.title': 'Плагины',
  'menu.search': 'Поиск плагинов',
  'menu.clear': 'Очистить поиск',
  'menu.empty': 'Плагины не найдены',
}

/** Portuguese messages. */
export const pt: Record<PluginHubKey, string> = {
  'trigger.label': 'Plugins',
  'menu.title': 'Plugins',
  'menu.search': 'Pesquisar plugins',
  'menu.clear': 'Limpar pesquisa',
  'menu.empty': 'Nenhum plugin encontrado',
}

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    /** The composer 插件 trigger and its menu. */
    'qingclaw.pluginHub': PluginHubKey
  }
}
