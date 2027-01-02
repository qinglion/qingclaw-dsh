/** Feedback row and QR dialog copy. */
export const zh = {
  entry: '意见反馈',
  close: '关闭',
  description: '微信扫码添加创始人镐赞微信，直接反馈使用问题',
  qrAlt: '创始人镐赞微信二维码',
  exportDiagnostics: '导出客户端诊断',
  exportHint: '报告保存在本机，不含对话、附件或登录凭证。请检查后通过微信发送',
  exportFailed: '无法打开诊断导出窗口，请重试',
} as const
/** Locale keys for the feedback row and dialog. */
export type FeedbackKey = keyof typeof zh
/** English copy. */
export const en: Record<FeedbackKey, string> = {
  entry: 'Feedback',
  close: 'Close',
  description: 'Scan the code to add the founder on WeChat and send your feedback directly',
  qrAlt: 'Founder WeChat QR code',
  exportDiagnostics: 'Export app diagnostics',
  exportHint: 'The local report excludes chats, attachments and credentials. Review it before sharing on WeChat.',
  exportFailed: 'Could not open the export dialog. Try again.',
}

/** Japanese messages. */
export const ja: Record<FeedbackKey, string> = {
  entry: 'フィードバック',
  close: '閉じる',
  description: 'QR コードをスキャンして創業者を WeChat に追加すると、直接フィードバックを送れます。',
  qrAlt: '創業者の WeChat QR コード',
  exportDiagnostics: 'アプリの診断情報をエクスポート',
  exportHint: 'レポートは端末に保存され、会話、添付ファイル、認証情報は含まれません。内容を確認してから WeChat で送信してください。',
  exportFailed: 'エクスポート画面を開けません。もう一度お試しください。',
}

/** Spanish messages. */
export const es: Record<FeedbackKey, string> = {
  entry: 'Comentarios',
  close: 'Cerrar',
  description: 'Escanea el código para añadir al fundador en WeChat y enviarle tus comentarios directamente.',
  qrAlt: 'Código QR del fundador en WeChat',
  exportDiagnostics: 'Exportar diagnóstico de la aplicación',
  exportHint: 'El informe local excluye chats, adjuntos y credenciales. Revísalo antes de enviarlo por WeChat.',
  exportFailed: 'No se pudo abrir la exportación. Vuelve a intentarlo.',
}

/** French messages. */
export const fr: Record<FeedbackKey, string> = {
  entry: 'Votre avis',
  close: 'Fermer',
  description: 'Scannez le code pour ajouter le fondateur sur WeChat et lui envoyer directement vos remarques.',
  qrAlt: 'Code QR WeChat du fondateur',
  exportDiagnostics: 'Exporter le diagnostic de l’application',
  exportHint: 'Le rapport local exclut les discussions, pièces jointes et identifiants. Vérifiez-le avant de le partager sur WeChat.',
  exportFailed: 'Impossible d’ouvrir la fenêtre d’exportation. Réessayez.',
}

/** German messages. */
export const de: Record<FeedbackKey, string> = {
  entry: 'Feedback',
  close: 'Schließen',
  description: 'Scanne den Code, um den Gründer auf WeChat hinzuzufügen und ihm direkt Feedback zu senden.',
  qrAlt: 'WeChat-QR-Code des Gründers',
  exportDiagnostics: 'App-Diagnose exportieren',
  exportHint: 'Der lokale Bericht enthält keine Chats, Anhänge oder Zugangsdaten. Prüfe ihn vor dem Senden über WeChat.',
  exportFailed: 'Exportfenster konnte nicht geöffnet werden. Versuche es erneut.',
}

/** Russian messages. */
export const ru: Record<FeedbackKey, string> = {
  entry: 'Обратная связь',
  close: 'Закрыть',
  description: 'Отсканируйте код, чтобы добавить основателя в WeChat и отправить отзыв напрямую.',
  qrAlt: 'QR-код основателя в WeChat',
  exportDiagnostics: 'Экспорт диагностики приложения',
  exportHint: 'Локальный отчёт не содержит чатов, вложений и данных для входа. Проверьте его перед отправкой через WeChat.',
  exportFailed: 'Не удалось открыть окно экспорта. Повторите попытку.',
}

/** Portuguese messages. */
export const pt: Record<FeedbackKey, string> = {
  entry: 'Enviar feedback',
  close: 'Fechar',
  description: 'Escaneie o código para adicionar o fundador no WeChat e enviar seu feedback diretamente.',
  qrAlt: 'Código QR do fundador no WeChat',
  exportDiagnostics: 'Exportar diagnóstico do aplicativo',
  exportHint: 'O relatório local exclui conversas, anexos e credenciais. Confira o conteúdo antes de enviar pelo WeChat.',
  exportFailed: 'Não foi possível abrir a janela de exportação. Tente de novo.',
}
