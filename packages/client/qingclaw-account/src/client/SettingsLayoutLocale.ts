const en = {
  title: 'Settings',
  back: 'Back to app',
  search: 'Search settings',
  empty: 'No matching settings',
  usageKeywords: 'credits usage consumption billing statements',
  accountKeywords: 'top up recharge',
}

/** Navigation copy for the QingClaw settings shell. Section labels belong to their plugins. */
export const settingsMessages = {
  en,
  zh: {
    title: '设置', back: '返回应用', search: '搜索设置', empty: '没有找到相关设置',
    usageKeywords: '额度 用量 消耗 消费 账单 明细', accountKeywords: '充值',
  },
  ja: {
    title: '設定', back: 'アプリに戻る', search: '設定を検索', empty: '該当する設定がありません',
    usageKeywords: 'クレジット 使用量 消費 請求 明細', accountKeywords: 'チャージ',
  },
  de: {
    title: 'Einstellungen', back: 'Zurück zur App', search: 'Einstellungen suchen', empty: 'Keine passenden Einstellungen',
    usageKeywords: 'Guthaben Nutzung Verbrauch Abrechnung', accountKeywords: 'Aufladen',
  },
  es: {
    title: 'Configuración', back: 'Volver a la aplicación', search: 'Buscar ajustes', empty: 'No se encontraron ajustes',
    usageKeywords: 'créditos uso consumo facturación', accountKeywords: 'recarga',
  },
  fr: {
    title: 'Paramètres', back: 'Retour à l’application', search: 'Rechercher un réglage', empty: 'Aucun réglage trouvé',
    usageKeywords: 'crédits utilisation consommation facturation', accountKeywords: 'recharger',
  },
  pt: {
    title: 'Configurações', back: 'Voltar ao app', search: 'Buscar configurações', empty: 'Nenhuma configuração encontrada',
    usageKeywords: 'créditos uso consumo cobrança', accountKeywords: 'recarga',
  },
  ru: {
    title: 'Настройки', back: 'В приложение', search: 'Поиск настроек', empty: 'Настройки не найдены',
    usageKeywords: 'кредиты использование расход списания', accountKeywords: 'пополнение',
  },
} satisfies Record<'zh' | 'en' | 'ja' | 'es' | 'fr' | 'de' | 'ru' | 'pt', Record<keyof typeof en, string>>

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap { 'qingclaw.settings': keyof typeof en }
}
