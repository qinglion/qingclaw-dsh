/** Plan phases and credit warnings behind the account surfaces. */
import { describe, expect, it } from 'vitest'
import { PLAN_REMINDER_DAYS, planView } from '../src/client/plan-state.ts'
import { quotaWarning } from '../src/client/quota-warning.ts'

const NOW = Date.parse('2026-12-01T00:00:00.000Z')
const DAY = 86_400_000
/** ISO end date the given number of days from the fixed now. */
const inDays = (days: number): string => new Date(NOW + days * DAY).toISOString()

describe('planView', () => {
  it('reports no plan while signed out or on an unknown tier', () => {
    expect(planView(undefined, NOW)).toBeUndefined()
    expect(planView({ plan: null }, NOW)).toBeUndefined()
    expect(planView({ plan: 'enterprise' }, NOW)).toBeUndefined()
  })

  it('reports the free and team tiers without a countdown', () => {
    expect(planView({ plan: 'free' }, NOW)).toEqual({ phase: 'free', daysLeft: null })
    expect(planView({ plan: 'team' }, NOW)).toEqual({ phase: 'team', daysLeft: null })
  })

  it('keeps a healthy professional term plain', () => {
    expect(planView({ plan: 'pro', subscriptionActive: true, subscriptionEndsAt: inDays(30) }, NOW))
      .toEqual({ phase: 'pro', daysLeft: null })
    expect(planView({ plan: 'pro' }, NOW)).toEqual({ phase: 'pro', daysLeft: null })
    expect(planView({ plan: 'pro', subscriptionEndsAt: 'not-a-date' }, NOW))
      .toEqual({ phase: 'pro', daysLeft: null })
  })

  it('counts down the last ten days', () => {
    expect(planView({ plan: 'pro', subscriptionActive: true, subscriptionEndsAt: inDays(5) }, NOW))
      .toEqual({ phase: 'pro-expiring', daysLeft: 5 })
    expect(planView({ plan: 'pro', subscriptionActive: true, subscriptionEndsAt: inDays(PLAN_REMINDER_DAYS) }, NOW))
      .toEqual({ phase: 'pro-expiring', daysLeft: PLAN_REMINDER_DAYS })
    expect(planView({ plan: 'pro', subscriptionActive: true, subscriptionEndsAt: inDays(PLAN_REMINDER_DAYS + 1) }, NOW))
      .toEqual({ phase: 'pro', daysLeft: null })
  })

  it('reports a lapsed or ended licence', () => {
    expect(planView({ plan: 'pro', subscriptionActive: false, subscriptionEndsAt: inDays(5) }, NOW))
      .toEqual({ phase: 'pro-expired', daysLeft: null })
    expect(planView({ plan: 'pro', subscriptionActive: true, subscriptionEndsAt: inDays(0) }, NOW))
      .toEqual({ phase: 'pro-expired', daysLeft: null })
  })
})

describe('quotaWarning', () => {
  it('reports an empty, low, or healthy balance', () => {
    expect(quotaWarning(undefined)).toBeUndefined()
    expect(quotaWarning({ quotaRemaining: null, quotaTotal: null })).toBeUndefined()
    expect(quotaWarning({ quotaRemaining: 0, quotaTotal: 1000 })).toBe('empty')
    expect(quotaWarning({ quotaRemaining: -2, quotaHeld: 2 })).toBe('empty')
    expect(quotaWarning({ quotaRemaining: -2, quotaHeld: 2.5 })).toBeUndefined()
    expect(quotaWarning({ quotaRemaining: 40, quotaHeld: 100, quotaTotal: 1000 })).toBeUndefined()
    expect(quotaWarning({ quotaRemaining: null, quotaHeld: 100 })).toBeUndefined()
    expect(quotaWarning({ quotaRemaining: 40, quotaTotal: 1000 })).toBe('low')
    expect(quotaWarning({ quotaRemaining: 400, quotaTotal: 1000 })).toBeUndefined()
    expect(quotaWarning({ quotaRemaining: 40, quotaTotal: 0 })).toBeUndefined()
    expect(quotaWarning({ quotaRemaining: 40, quotaTotal: null })).toBeUndefined()
  })
})
