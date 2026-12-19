/** Credit display shared by account settings and the sidebar. */

/**
 * Keep fractional balances and outstanding usage visible down to one microcredit.
 * @param value - signed account credits.
 * @returns grouped credits with up to six decimal places.
 */
export function formatCredits(value: number): string {
  return value.toLocaleString(undefined, { maximumFractionDigits: 6 })
}
