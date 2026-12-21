/** Shared by the account balance and gateway receipts. Hide the minus sign on a rounded zero. */
const wholeCredits = new Intl.NumberFormat(undefined, { maximumFractionDigits: 0, signDisplay: 'negative' })

/**
 * Round a credit amount for display, with exact halves rounded away from zero.
 * @param value - signed balance or the exact decimal representation of a gateway charge.
 * @returns grouped whole credits without the unit.
 */
export function formatCredits(value: number | Intl.StringNumericLiteral): string {
  return wholeCredits.format(value)
}
