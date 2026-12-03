/** Plan facts and the phase the account surfaces derive from them. */

/** Paid tiers the deployment reports; any other value is not a known plan. */
export type PlanTier = 'free' | 'pro' | 'team'

/** What the plan chip and the expiry notice show right now. */
export type PlanPhase = 'free' | 'team' | 'pro' | 'pro-expiring' | 'pro-expired'

/** Dated plan facts; a profile may omit any of them. */
export interface PlanFacts {
  readonly plan?: string | null
  readonly subscriptionEndsAt?: string | null
  readonly subscriptionActive?: boolean | null
}

/** Derived plan state for one moment. */
export interface PlanView {
  /** Copy and tone the surfaces select. */
  readonly phase: PlanPhase
  /** Whole days left in the paid period, only while the countdown shows. */
  readonly daysLeft: number | null
}

/** Days before the period ends at which the countdown starts. */
export const PLAN_REMINDER_DAYS = 10

const DAY_MS = 86_400_000

/**
 * Derive the plan phase from the account facts.
 * A licence counts as professional only while the plan is pro, its period has
 * not ended, and the account does not report the subscription as inactive —
 * the same rule the workbench gate applies.
 * @param facts - plan fields of the signed-in profile, or undefined while signed out.
 * @param now - current time in epoch milliseconds.
 * @returns the derived view, or undefined when the deployment reports no known plan.
 */
export function planView(facts: PlanFacts | undefined, now: number): PlanView | undefined {
  const plan = facts?.plan
  if (plan !== 'free' && plan !== 'pro' && plan !== 'team') return undefined
  if (plan !== 'pro') return { phase: plan, daysLeft: null }
  if (facts?.subscriptionActive === false) return { phase: 'pro-expired', daysLeft: null }
  const endsAt = facts?.subscriptionEndsAt
  if (endsAt === undefined || endsAt === null) return { phase: 'pro', daysLeft: null }
  const end = Date.parse(endsAt)
  if (Number.isNaN(end)) return { phase: 'pro', daysLeft: null }
  if (end <= now) return { phase: 'pro-expired', daysLeft: null }
  const daysLeft = Math.ceil((end - now) / DAY_MS)
  return daysLeft > PLAN_REMINDER_DAYS
    ? { phase: 'pro', daysLeft: null }
    : { phase: 'pro-expiring', daysLeft }
}
