/** QingClaw account copy; languages without a translation fall back to English. */

export const en = {
  planEndsAt: 'Ends {date}',
  nav: 'QingClaw account',
  mediaNav: 'Media models',
  mediaHint: 'New image, video and speech requests in all conversations use these models.',
  image: 'Image generation', video: 'Video generation', audio: 'Speech synthesis',
  mediaDefault: 'Website default', mediaEmpty: 'No models available', mediaRemoved: 'Unavailable', mediaLoading: 'Loading…',
  signedOutTitle: 'Sign in to QingClaw',
  signedOutHint: 'Sign in with your QingClaw website account to use the built-in models and credits.',
  signIn: 'Sign in',
  signOut: 'Sign out',
  signOutConfirm: 'Tasks are still running. Sign out anyway?',
  signOutConfirmAction: 'Sign out anyway',
  cancel: 'Cancel',
  refresh: 'Refresh',
  topUp: 'Top up',
  planFree: 'Free',
  planPro: 'Pro',
  planTeam: 'Team',
  planChipFree: 'Free · Upgrade',
  planChipExpiring: 'Pro · {days} days left',
  planChipExpired: 'Pro expired · Renew',
  planBannerExpiring: 'Pro ends in {days} days. Renew to keep it.',
  planBannerExpired: 'Pro has ended. Renew to restore it.',
  planBannerAction: 'Renew',
  quotaBannerEmpty: 'Your QingClaw account is out of credits. Top up for QingClaw tools like image generation.',
  quotaBannerLow: 'QingClaw account credits running low. Remaining:',
  quotaBannerAction: 'Top up',
  quotaTotal: 'Total credits',
  quotaUnknown: 'Unavailable',
  quotaTrial: 'Trial grant',
  quotaPurchased: 'Top-ups',
  quotaRemaining: 'Available credits',
  quotaHeading: 'Credits',
  quotaManage: 'Manage usage',
  offerEntry: 'Special offers',
}

/** Message keys used by the account and subscription views. */
export type AccountKey = keyof typeof en

/** Simplified Chinese account and subscription messages. */
export const zh: Record<AccountKey, string> = {
  planEndsAt: '到期 {date}',
  nav: '青狮账号',
  mediaNav: '媒体模型',
  mediaHint: '所有会话中的图片、视频和语音生成工具都会使用这里选择的模型。',
  image: '图片生成', video: '视频生成', audio: '语音合成',
  mediaDefault: '官网默认', mediaEmpty: '暂无上架模型', mediaRemoved: '已下架', mediaLoading: '正在读取…',
  signedOutTitle: '登录青狮账号',
  signedOutHint: '用青狮官网账号登录后即可使用内置模型与额度。',
  signIn: '登录',
  signOut: '退出登录',
  signOutConfirm: '还有任务在运行，确定退出登录吗？',
  signOutConfirmAction: '仍然退出',
  cancel: '取消',
  refresh: '刷新',
  topUp: '去充值',
  planFree: '免费版',
  planPro: '专业版',
  planTeam: '团队版',
  planChipFree: '免费版 · 升级',
  planChipExpiring: '专业版 · {days} 天后到期',
  planChipExpired: '专业版已到期 · 续费',
  planBannerExpiring: '专业版将于 {days} 天后到期，续费后不中断',
  planBannerExpired: '专业版已到期，续费后恢复专业功能',
  planBannerAction: '续费',
  quotaBannerEmpty: '青狮账号额度已用完，生图等青狮工具需充值',
  quotaBannerLow: '青狮账号额度即将用完，剩余：',
  quotaBannerAction: '去充值',
  quotaTotal: '总额度',
  quotaUnknown: '暂不可用',
  quotaTrial: '试用额度',
  quotaPurchased: '充值额度',
  quotaRemaining: '可用额度',
  quotaHeading: '额度',
  quotaManage: '管理用量',
  offerEntry: '特惠链接',
}

/** Shipped languages without an owned translation reuse the English copy. */
export const ja: Record<AccountKey, string> = en
/** English fallback for the Spanish account locale. */
export const es: Record<AccountKey, string> = en
/** English fallback for the French account locale. */
export const fr: Record<AccountKey, string> = en
/** English fallback for the German account locale. */
export const de: Record<AccountKey, string> = en
/** English fallback for the Russian account locale. */
export const ru: Record<AccountKey, string> = en
/** English fallback for the Portuguese account locale. */
export const pt: Record<AccountKey, string> = en
