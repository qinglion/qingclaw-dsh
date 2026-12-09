/** QingClaw brand dictionaries. */

/** Locale namespace owned by the QingClaw brand UI. */
export const NS = 'qingclaw.brand'

/** Simplified Chinese dictionary and key source. */
export const zh = {
  accountName: '青狮账号',
  brandName: '青狮龙虾',
} satisfies Record<string, string>

/** QingClaw brand locale key union. */
export type QingClawBrandKey = keyof typeof zh

/** English dictionary. */
export const en = {
  accountName: 'QingClaw Account',
  brandName: 'QingClaw',
} satisfies Record<QingClawBrandKey, string>

/** Japanese dictionary. */
export const ja = {
  accountName: 'QingClaw アカウント',
  brandName: 'QingClaw',
} satisfies Record<QingClawBrandKey, string>

/** Spanish dictionary. */
export const es = {
  accountName: 'Cuenta QingClaw',
  brandName: 'QingClaw',
} satisfies Record<QingClawBrandKey, string>

/** French dictionary. */
export const fr = {
  accountName: 'Compte QingClaw',
  brandName: 'QingClaw',
} satisfies Record<QingClawBrandKey, string>

/** German dictionary. */
export const de = {
  accountName: 'QingClaw-Konto',
  brandName: 'QingClaw',
} satisfies Record<QingClawBrandKey, string>

/** Russian dictionary. */
export const ru = {
  accountName: 'Аккаунт QingClaw',
  brandName: 'QingClaw',
} satisfies Record<QingClawBrandKey, string>

/** Portuguese dictionary. */
export const pt = {
  accountName: 'Conta QingClaw',
  brandName: 'QingClaw',
} satisfies Record<QingClawBrandKey, string>

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    /** QingClaw brand copy. */
    'qingclaw.brand': QingClawBrandKey
  }
}
