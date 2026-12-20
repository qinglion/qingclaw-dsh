import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'

type Translate = PropsLocale<'qingclaw.account'>['t']

const modelNames = new Map([
  ['deepseek-flash', 'DeepSeek Flash'], ['qwen3.8-flash', 'Qwen3.8 Flash'],
  ['qwen4-max', 'Qwen4 Max'], ['kimi-k3.1-pro', 'Kimi K3.1 Pro'], ['qwen-image-3.0', 'Qwen Image 3.0'],
])

/**
 * Use the same model and tool labels in settings and conversation receipts.
 * @param row - the gateway model or tool key.
 * @param t - account dictionary.
 * @returns a consistent display name across settings and receipts.
 */
export function displayName(row: { model: string }, t: Translate): string {
  switch (row.model) {
    case 'tool:search': return t('ledgerSearch')
    case 'tool:ocr': return t('ledgerOcr')
    case 'tool:fetch': return t('ledgerFetch')
    case 'tool:asr': return t('ledgerTranscribe')
    default: return modelNames.get(row.model) ?? (row.model || t('ledgerOther'))
  }
}

// Format validated decimal digits directly. Converting a full balance to
// Number would lose precision above 2^53 millionths.
const amountFormat = new Intl.NumberFormat(undefined, { maximumFractionDigits: 6 })

/**
 * Format a gateway charge without rounding its integer millionths to a floating-point number.
 * @param digits - gateway charge in integer millionths of a credit.
 * @param t - account dictionary.
 * @returns the exact localized charge, including its unit.
 */
export function credits(digits: string, t: Translate): string {
  const padded = digits.padStart(7, '0')
  const decimal = `${padded.slice(0, -6)}.${padded.slice(-6)}` as Intl.StringNumericLiteral
  return t('ledgerCredits', { value: amountFormat.format(decimal) })
}
