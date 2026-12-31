/**
 * Multi-region PR-6b: every PR-6 string, pinned literally as locked (pr6-mock-locked/render.tsx `P`,
 * round 2.2). A change here needs a new lock, not a test update.
 */
import { describe, it, expect } from 'vitest'
import { PLAN_COUNT_COPY as P, isBillingHold, notCountedNote } from '../plan-count-copy'

describe('PR-6 locked strings', () => {
  it('fixed strings, verbatim', () => {
    expect(P.rowDefaultVpc).toBe("Default VPC · not counted toward your plan's resource limit")
    expect(P.billingDefaultVpc).toBe("Default VPCs aren't counted toward your plan's resource limit.")
    expect(P.rowNotOnPlan).toBe('Not on your current plan')
    expect(P.billingNotOnPlan).toBe("Resources of types your current plan doesn't include are listed from an earlier plan. They aren't updated and aren't counted toward your plan's resource limit.")
    expect(P.rowHold).toBe('Not updated while billing needs attention')
    expect(P.updateBilling).toBe('Update billing')
    expect(P.billingOverLimitHold).toBe("You're over your plan's resource limit, so Scan now is paused while your payment needs attention.")
    expect(P.upgradeKeepCurrent).toBe('Upgrade to keep them current')
    expect(P.freeBannerRetained).toBe("Other types from your earlier plan stay listed but aren't updated.")
    expect(P.servicesOverLimitA).toBe("You've reached the AWS resource limit on the ")
    expect(P.servicesOverLimitB).toBe(' plan, so Scan now is paused. Scheduled scans still discover new resources.')
    expect(P.infraOverLimit).toBe("You've reached your plan's resource limit. Scheduled scans continue; upgrade your plan to scan on demand again.")
    expect(P.infraOverLimitHold).toBe("You've reached your plan's resource limit. Scheduled scans continue; on-demand scans are paused while your payment needs attention.")
    expect(P.billingOverLimit).toBe("You're over your plan's resource limit, so Scan now is paused. Upgrade your plan to scan on demand again.")
  })

  it('L7 (founder ruling F1, 2026-12-27): the Region sentence, verbatim', () => {
    expect(P.regionsCounted).toBe("Your plan's resource limit counts resources in every AWS Region DevControl scans, not only your home Region.")
  })

  it('counted strings, singular and plural', () => {
    expect(P.listNotOnPlan(4)).toBe("4 resources from an earlier plan are listed but not counted here or toward your plan's resource limit. Their types aren't on your current plan, so they aren't updated.")
    expect(P.listNotOnPlan(1)).toBe("1 resource from an earlier plan is listed but not counted here or toward your plan's resource limit. Their types aren't on your current plan, so they aren't updated.")
    expect(P.holdLine(4)).toBe("4 resources aren't updated or counted while your payment needs attention.")
    expect(P.holdLine(1)).toBe("1 resource isn't updated or counted while your payment needs attention.")
    expect(P.filteredNotOnPlan(3)).toBe(' · 3 not on your current plan')
    expect(P.filteredHold(3)).toBe(' · 3 not updated while billing needs attention')
    expect(P.servicesOverLimit('starter')).toBe("You've reached the AWS resource limit on the starter plan, so Scan now is paused. Scheduled scans still discover new resources.")
    expect(P.servicesOverLimitA + 'free' + P.servicesOverLimitB).toBe(P.servicesOverLimit('free'))
  })

  it('one note per server reason; nothing for no reason or an unknown value (never inferred)', () => {
    expect(notCountedNote('default_vpc')).toBe(P.rowDefaultVpc)
    expect(notCountedNote('not_on_plan')).toBe(P.rowNotOnPlan)
    expect(notCountedNote('billing_hold')).toBe(P.rowHold)
    for (const v of [undefined, null, '', 'from_earlier_scan', 'DEFAULT_VPC', 1]) expect(notCountedNote(v)).toBeNull()
  })

  it('a billing hold is exactly the server\'s two hold values', () => {
    expect(isBillingHold('payment')).toBe(true)
    expect(isBillingHold('subscription_inactive')).toBe(true)
    for (const v of [null, undefined, '', 'none', 'PAYMENT', true]) expect(isBillingHold(v)).toBe(false)
  })
})
