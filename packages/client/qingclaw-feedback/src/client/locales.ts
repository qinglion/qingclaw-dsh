/** Feedback row and QR dialog copy. */
export const zh = {
  entry: '意见反馈',
  close: '关闭',
  description: '微信扫码添加创始人镐赞微信，直接反馈使用问题',
  qrAlt: '创始人镐赞微信二维码',
} as const
/** Locale keys for the feedback row and dialog. */
export type FeedbackKey = keyof typeof zh
/** English copy. */
export const en: Record<FeedbackKey, string> = {
  entry: 'Feedback',
  close: 'Close',
  description: 'Scan the code to add the founder on WeChat and send your feedback directly',
  qrAlt: 'Founder WeChat QR code',
}

/** Japanese messages. */
export const ja: Record<FeedbackKey, string> = {
  entry: 'フィードバック',
  close: '閉じる',
  description: 'QR コードをスキャンして創業者を WeChat に追加すると、直接フィードバックを送れます。',
  qrAlt: '創業者の WeChat QR コード',
}

/** Spanish messages. */
export const es: Record<FeedbackKey, string> = {
  entry: 'Comentarios',
  close: 'Cerrar',
  description: 'Escanea el código para añadir al fundador en WeChat y enviarle tus comentarios directamente.',
  qrAlt: 'Código QR del fundador en WeChat',
}

/** French messages. */
export const fr: Record<FeedbackKey, string> = {
  entry: 'Votre avis',
  close: 'Fermer',
  description: 'Scannez le code pour ajouter le fondateur sur WeChat et lui envoyer directement vos remarques.',
  qrAlt: 'Code QR WeChat du fondateur',
}

/** German messages. */
export const de: Record<FeedbackKey, string> = {
  entry: 'Feedback',
  close: 'Schließen',
  description: 'Scanne den Code, um den Gründer auf WeChat hinzuzufügen und ihm direkt Feedback zu senden.',
  qrAlt: 'WeChat-QR-Code des Gründers',
}

/** Russian messages. */
export const ru: Record<FeedbackKey, string> = {
  entry: 'Обратная связь',
  close: 'Закрыть',
  description: 'Отсканируйте код, чтобы добавить основателя в WeChat и отправить отзыв напрямую.',
  qrAlt: 'QR-код основателя в WeChat',
}

/** Portuguese messages. */
export const pt: Record<FeedbackKey, string> = {
  entry: 'Enviar feedback',
  close: 'Fechar',
  description: 'Escaneie o código para adicionar o fundador no WeChat e enviar seu feedback diretamente.',
  qrAlt: 'Código QR do fundador no WeChat',
}
