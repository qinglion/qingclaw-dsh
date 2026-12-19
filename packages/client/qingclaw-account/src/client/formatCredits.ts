/** Fractional-credit display shared by the sidebar control and the composer banner. */

/**
 * Display fractional credits at the gateway's millionth-credit precision.
 * @param value - gateway credit balance, possibly fractional.
 * @returns grouped credits.
 */
export function formatCredits(value: number): string {
  return value.toLocaleString(undefined, { maximumFractionDigits: 6 })
}
