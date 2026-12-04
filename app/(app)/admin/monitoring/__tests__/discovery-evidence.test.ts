/**
 * Operational Health discovery states (Dec 3): what the coverage answer proves about the home
 * region's Resource Explorer search (discoveryEvidence.ts), for both the flag-off and the flagged
 * (multi-region) shapes of GET /api/services/coverage. Nothing absent is ever 'complete'.
 */
import { describe, it, expect } from 'vitest'
import type { ServicesCoverage } from '@/lib/services/aws-services.service'
import { explorerTypesInPlan, isKnownGap, resourceExplorerEvidence, RESOURCE_EXPLORER_TYPES } from '../operational-health/discoveryEvidence'
import type { Source } from '../operational-health/observabilityTypes'
import { flaggedCoverage, homeOnlyCoverage } from './__fixtures__/discovery-coverage'

const ok = (data: ServicesCoverage): Source<ServicesCoverage> => ({ state: 'ok', data })
/** The evidence with inventory_capped exactly false (the newest scan completed, nothing cut off). */
const ev = (c: ServicesCoverage, capped: boolean | null = false) => resourceExplorerEvidence(capped, ok(c))
const gap = (g: string) => ({ state: 'incomplete', gap: g })

describe('the types it covers', () => {
  it('ECS, EKS, DynamoDB and Aurora: the page types only Resource Explorer lists', () => {
    expect([...RESOURCE_EXPLORER_TYPES].sort()).toEqual(['aurora', 'dynamodb', 'ecs', 'eks'])
  })
})

describe('flag off (the newest scan scanned the home region only)', () => {
  it('a completed scan with no warning and a checked home region: complete', () => {
    expect(ev(homeOnlyCoverage())).toEqual({ state: 'complete' })
  })

  it.each([
    ['resource_explorer_no_index', 'no_index'],
    ['resource_explorer_no_view', 'no_view'],
  ])('%s: the home row is ok with no code (RE not counted), the scan warning alone says it → %s', (code, g) => {
    const c = homeOnlyCoverage({ warnings: [code], home: { status: 'ok', last_error_code: null } })
    expect(ev(c)).toEqual(gap(g))
  })

  it.each([
    ['resource_explorer_denied', 'denied'],
    ['resource_explorer_throttled', 'throttled'],
    ['resource_explorer_failed', 'failed'],
  ])('%s: the home region is partial with that code → %s', (code, g) => {
    expect(ev(homeOnlyCoverage({ warnings: [code], home: { status: 'partial', last_error_code: code } }))).toEqual(gap(g))
  })

  it('a cut-off Resource Explorer index (inventory_capped true) → truncated', () => {
    const code = 'deletion_detection_paused_truncated_index'
    expect(ev(homeOnlyCoverage({ warnings: [code], home: { status: 'partial', last_error_code: code } }), true)).toEqual(gap('truncated'))
  })

  it('the most actionable code wins when a scan reported several', () => {
    const c = homeOnlyCoverage({ warnings: ['deletion_detection_paused_truncated_index', 'resource_explorer_no_view', 'resource_explorer_failed'] })
    expect(ev(c, true)).toEqual(gap('no_view'))
  })

  it('the newest scan running, failed or interrupted → not_finished (whatever it reported)', () => {
    for (const status of ['running', 'pending', 'failed', 'interrupted']) {
      expect(ev(homeOnlyCoverage({ status }), null)).toEqual(gap('not_finished'))
      expect(ev(homeOnlyCoverage({ status, warnings: ['resource_explorer_no_view'] }), null)).toEqual(gap('not_finished'))
    }
  })

  it('no scan at all → not_finished', () => {
    expect(ev({ ...homeOnlyCoverage(), last_scan: null }, null)).toEqual(gap('not_finished'))
  })

  it('the home region not checked in its last scan (denied, failed, timed out) → home_not_checked', () => {
    for (const status of ['denied', 'failed', 'timed_out'] as const) {
      expect(ev(homeOnlyCoverage({ home: { status } }))).toEqual(gap('home_not_checked'))
    }
  })

  it('a home region changed and never scanned since → home_not_checked', () => {
    expect(ev(homeOnlyCoverage({ home: { status: 'never_scanned', last_scan_finished_at: null, last_success_at: null } }))).toEqual(gap('home_not_checked'))
  })

  it('no region list yet: the scan alone, as the Services card reads it', () => {
    expect(ev(homeOnlyCoverage({ noRegionList: true }))).toEqual({ state: 'complete' })
    expect(ev(homeOnlyCoverage({ noRegionList: true, warnings: ['resource_explorer_no_index'] }))).toEqual(gap('no_index'))
  })

  it('a scan the coverage answer calls completed, but inventory_capped not exactly false (the two reads raced) → not_finished', () => {
    expect(ev(homeOnlyCoverage(), null)).toEqual(gap('not_finished'))
    // An older resources answer without the field.
    expect(resourceExplorerEvidence(undefined, ok(homeOnlyCoverage()))).toEqual(gap('not_finished'))
  })

  it('a core listing cut off (capped, no Resource Explorer code) → not_finished: not proven, but no Resource Explorer gap', () => {
    const c = homeOnlyCoverage({ warnings: ['discovery_listing_truncated'], home: { status: 'partial', last_error_code: 'discovery_listing_truncated' } })
    expect(ev(c, true)).toEqual(gap('not_finished'))
  })

  it('a partly checked home region with no code it can name and nothing capped → unknown, never complete', () => {
    expect(ev(homeOnlyCoverage({ home: { status: 'partial', last_error_code: null } }))).toEqual(gap('unknown'))
  })
})

describe('flagged (the newest scan\'s warnings hold every region\'s codes)', () => {
  it('every region checked, no code: complete', () => {
    expect(ev(flaggedCoverage())).toEqual({ state: 'complete' })
  })

  it('a Resource Explorer code from another region only: the home region\'s search is still complete', () => {
    const c = flaggedCoverage({ warnings: ['resource_explorer_no_view'], other: { state: 'checked_with_warnings', error_code: 'resource_explorer_no_view' } })
    expect(ev(c)).toEqual({ state: 'complete' })
  })

  it('the home row carries the code → that gap', () => {
    for (const [code, g] of [['resource_explorer_no_index', 'no_index'], ['resource_explorer_no_view', 'no_view'], ['resource_explorer_failed', 'failed']]) {
      const c = flaggedCoverage({ warnings: [code], home: { state: 'checked_with_warnings', error_code: code, status: code === 'resource_explorer_failed' ? 'partial' : 'ok' } })
      expect(ev(c)).toEqual(gap(g))
    }
  })

  it('a cut-off index in another region only is not the home region\'s: not_finished (capped), not truncated', () => {
    const code = 'deletion_detection_paused_truncated_index'
    const c = flaggedCoverage({ warnings: [code], other: { state: 'checked_with_warnings', status: 'partial', error_code: code } })
    expect(ev(c, true)).toEqual(gap('not_finished'))
    const home = flaggedCoverage({ warnings: [code], home: { state: 'checked_with_warnings', status: 'partial', error_code: code } })
    expect(ev(home, true)).toEqual(gap('truncated'))
  })

  it('scan cut-off: the home region ran past its deadline or never started, the job still completed and nothing capped → home_not_checked', () => {
    const deadline = flaggedCoverage({ warnings: ['region_incomplete'], home: { state: 'not_checked_deadline', status: 'timed_out', error_code: 'region_deadline' } })
    expect(ev(deadline, false)).toEqual(gap('home_not_checked'))
    const budget = flaggedCoverage({ warnings: ['region_incomplete', 'scan_budget'], home: { state: 'not_checked_budget', status: 'timed_out', error_code: 'scan_budget' } })
    expect(ev(budget, false)).toEqual(gap('home_not_checked'))
  })

  it('the home region refused or failed (the job still completed) → home_not_checked', () => {
    expect(ev(flaggedCoverage({ home: { state: 'denied', status: 'denied', error_code: 'access_denied' } }))).toEqual(gap('home_not_checked'))
    expect(ev(flaggedCoverage({ home: { state: 'failed', status: 'failed', error_code: 'error' } }))).toEqual(gap('home_not_checked'))
  })

  it('no home row anywhere → unknown', () => {
    const c = flaggedCoverage()
    c.multi_region!.regions = c.multi_region!.regions.filter((r) => !r.home)
    c.region_status = c.region_status!.filter((r) => !r.home)
    expect(ev(c)).toEqual(gap('unknown'))
  })
})

describe('missing or legacy answers: never fabricated success', () => {
  it('coverage still loading → loading; coverage failed → unknown', () => {
    expect(resourceExplorerEvidence(false, { state: 'loading' })).toEqual({ state: 'loading' })
    expect(resourceExplorerEvidence(false, { state: 'error', kind: 'failed' })).toEqual(gap('unknown'))
    expect(resourceExplorerEvidence(false, { state: 'error', kind: 'unavailable' })).toEqual(gap('unknown'))
  })

  it('a scan without a warnings list is unknown, never "no warnings"', () => {
    const c = homeOnlyCoverage()
    const legacy = { ...c, last_scan: { ...c.last_scan!, warnings: undefined } } as unknown as ServicesCoverage
    expect(ev(legacy)).toEqual(gap('unknown'))
  })
})

describe('isKnownGap and the plan', () => {
  it('known gaps prove the search incomplete; not_finished and unknown only fail to prove it complete', () => {
    for (const g of ['no_index', 'no_view', 'denied', 'throttled', 'failed', 'truncated', 'home_not_checked']) expect(isKnownGap(gap(g) as never)).toBe(true)
    for (const g of ['not_finished', 'unknown']) expect(isKnownGap(gap(g) as never)).toBe(false)
    expect(isKnownGap({ state: 'complete' })).toBe(false)
    expect(isKnownGap({ state: 'loading' })).toBe(false)
  })

  it('the Free plan\'s discovery lists none of these types; any other plan, or one not known yet, might', () => {
    expect(explorerTypesInPlan({ status: 'known', tier: 'free' })).toBe(false)
    for (const tier of ['starter', 'pro', 'enterprise'] as const) expect(explorerTypesInPlan({ status: 'known', tier })).toBe(true)
    expect(explorerTypesInPlan({ status: 'loading', tier: 'free' })).toBe(true)
    expect(explorerTypesInPlan({ status: 'error', tier: 'free' })).toBe(true)
  })
})
