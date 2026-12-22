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

const fractionalDebt = new Intl.NumberFormat(undefined, { maximumFractionDigits: 6 })

/**
 * Preserve the sign of a live balance that would otherwise display as zero.
 * @param balance - signed account balance in credits.
 * @returns Positive amounts below half a credit as <1 and small debts to gateway precision.
 */
export function formatBalance(balance: number): string {
  if (balance > 0 && balance < 0.5) return '<1'
  if (balance < 0 && balance > -0.5) return fractionalDebt.format(balance)
  return formatCredits(balance)
}

/**
 * Hide inactive reservations and keep small active holds visible in the credit summary.
 * @param held - Credits currently reserved by the gateway, if reported.
 * @returns A visible amount for every active hold, including sub-unit holds that round to zero.
 */
export function heldCredits(held: number | null | undefined): string | undefined {
  if (held == null || held <= 0) return undefined
  return formatBalance(held)
}
