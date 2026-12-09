/** Upgrade prompt copy for the QingClaw entitlement gate. */

/** Dictionary namespace owned by this plugin. */
export const NS = 'qingclaw.entitlement'

/** Simplified Chinese dictionary (the key-set source of truth). */
export const zh = {
  title: '需要专业版',
  body: '「{name}」需要专业版授权。当前账号未开通或已到期，升级后即可继续使用。',
  upgrade: '去升级',
  later: '稍后',
}

/** English dictionary mirroring {@link zh}. */
export const en: typeof zh = {
  title: 'Professional plan required',
  body: '"{name}" needs a professional licence. This account has no active subscription; upgrade to keep using it.',
  upgrade: 'Upgrade',
  later: 'Not now',
}

/** Every locale key this plugin registers. */
export type EntitlementKey = keyof typeof zh

/** Japanese messages. */
export const ja: Record<EntitlementKey, string> = {
  title: 'Pro プランが必要です',
  body: '「{name}」を使用するには Pro プランが必要です。このアカウントには有効なサブスクリプションがありません。引き続き利用するにはアップグレードしてください。',
  upgrade: 'アップグレード',
  later: '後で',
}

/** Spanish messages. */
export const es: Record<EntitlementKey, string> = {
  title: 'Se requiere el plan Pro',
  body: '«{name}» requiere el plan Pro. Esta cuenta no tiene una suscripción activa. Mejora tu plan para seguir usándolo.',
  upgrade: 'Mejorar plan',
  later: 'Ahora no',
}

/** French messages. */
export const fr: Record<EntitlementKey, string> = {
  title: 'L’offre Pro est requise',
  body: '« {name} » nécessite l’offre Pro. Ce compte n’a pas d’abonnement actif. Passez à l’offre Pro pour continuer à l’utiliser.',
  upgrade: 'Passer à Pro',
  later: 'Plus tard',
}

/** German messages. */
export const de: Record<EntitlementKey, string> = {
  title: 'Pro-Tarif erforderlich',
  body: 'Für „{name}“ ist der Pro-Tarif erforderlich. Dieses Konto hat kein aktives Abonnement. Wechsle zu Pro, um die Funktion weiter zu nutzen.',
  upgrade: 'Auf Pro wechseln',
  later: 'Später',
}

/** Russian messages. */
export const ru: Record<EntitlementKey, string> = {
  title: 'Требуется тариф Pro',
  body: 'Для «{name}» требуется тариф Pro. У этой учётной записи нет действующей подписки. Перейдите на Pro, чтобы продолжить.',
  upgrade: 'Перейти на Pro',
  later: 'Не сейчас',
}

/** Portuguese messages. */
export const pt: Record<EntitlementKey, string> = {
  title: 'O plano Pro é necessário',
  body: '“{name}” exige o plano Pro. Esta conta não tem uma assinatura ativa. Mude de plano para continuar usando o recurso.',
  upgrade: 'Mudar de plano',
  later: 'Agora não',
}

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    /** QingClaw workbench upgrade prompt. */
    'qingclaw.entitlement': EntitlementKey
  }
}
