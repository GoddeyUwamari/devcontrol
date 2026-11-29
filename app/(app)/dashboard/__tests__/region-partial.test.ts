/**
 * PR A: "Some regions partly checked" (regionPartial.ts): the trigger and the
 * Resources sentence, multi-region and home-only, with incomplete and
 * unattributed warnings. Coverage responses are fixtures.
 */
import { describe, it, expect } from 'vitest'
import type { MultiRegionCoverage, RegionCoverage, ServicesCoverage } from '@/lib/services/aws-services.service'
import { noViewSentence, regionPartialSentence, regionsPartlyChecked, resourcesCoverageLines, REGIONS_PARTLY_CHECKED_LEAD } from '../regionPartial'
import { organisingLine } from '../../services/redesignModel'
import { liveMultiRegionCoverage, NO_VIEW as LIVE_NO_VIEW } from './__fixtures__/multi-region-partial'

const NO_VIEW = 'resource_explorer_no_view'

const row = (region: string, status: RegionCoverage['status'], extra: Partial<RegionCoverage> = {}): RegionCoverage => ({
  region, home: false, status, last_scan_finished_at: '2026-11-28T00:00:00Z', last_success_at: '2026-11-28T00:00:00Z',
  last_error_code: null, consecutive_failures: 0, stale: false, ...extra,
})

function base(extra: Partial<ServicesCoverage> = {}): ServicesCoverage {
  return {
    account: { connected: true, status: 'active', home_region: 'us-east-1' },
    scope: { home_region: { region: 'us-east-1', count: 4 }, s3: { in_last_scan: true, regions: [] }, cloudfront: { in_last_scan: true, count: 0 }, enabled_regions: { known: true, count: 3, stale: false } },
    region_status: [row('us-east-1', 'ok', { home: true }), row('eu-west-1', 'never_scanned'), row('us-west-2', 'never_scanned')],
    scan_in_progress: null,
    last_completed_scan: { started_at: '2026-11-28T00:00:00Z', completed_at: '2026-11-28T00:10:00Z', resource_types: [], warnings: [] },
    last_successful_scan_at: '2026-11-28T00:10:00Z',
    last_scan: { status: 'completed', started_at: '2026-11-28T00:00:00Z', completed_at: '2026-11-28T00:10:00Z', warnings: [] },
    resource_types: [], tags_unknown_by_type: {}, regions: [], total: 4,
    home_only_coverage: { regions_total: 3, regions_checked: 1 },
    ...extra,
  }
}

function multi(mr: Partial<MultiRegionCoverage> & { partial?: number }): ServicesCoverage {
  const { partial = 0, ...rest } = mr
  const multiRegion: MultiRegionCoverage = {
    // The backend's invariant: with_resources + empty + zero_with_warnings = regions_checked (none partly checked by default).
    scan: { id: 's', status: 'completed', started_at: null, completed_at: null, regions_total: 5, regions_checked: 4, regions_with_resources: 2, regions_empty: 2, regions_zero_with_warnings: 0 },
    coverage_status: 'completed_with_regions_not_checked', home_region: 'us-east-1', savings_regions: [], not_enabled_regions: [], regions: [],
    regions_checked: { enabled: 5, complete: 4 - partial, partial, not_checked: 1, not_reached: 0, never_scanned: 0, by_state: {} as MultiRegionCoverage['regions_checked']['by_state'] },
    progress: null, region_warnings: [], region_warnings_complete: true, region_warnings_unattributed: [],
    ...rest,
  }
  return base({ multi_region: multiRegion, home_only_coverage: null })
}

describe('trigger', () => {
  it('multi-region: regions_checked.partial > 0', () => {
    expect(regionsPartlyChecked(multi({ partial: 0 }))).toBe(false)
    expect(regionsPartlyChecked(multi({ partial: 2 }))).toBe(true)
  })

  it('home only: the home row\'s status is partial (another row\'s partial does not count)', () => {
    expect(regionsPartlyChecked(base())).toBe(false)
    expect(regionsPartlyChecked(base({ region_status: [row('us-east-1', 'partial', { home: true })] }))).toBe(true)
    expect(regionsPartlyChecked(base({ region_status: [row('us-east-1', 'ok', { home: true }), row('eu-west-1', 'partial')] }))).toBe(false)
  })

  it('no coverage yet: no link', () => {
    expect(regionsPartlyChecked(undefined)).toBe(false)
    expect(regionPartialSentence(undefined)).toBeNull()
  })

  it('regions not checked at all are not "partly checked"', () => {
    expect(regionsPartlyChecked(base({ region_status: [row('us-east-1', 'failed', { home: true })] }))).toBe(false)
  })
})

describe('the Resources sentence', () => {
  it('multi-region: N = distinct no-view regions, M = the scan\'s regions_checked', () => {
    const c = multi({ partial: 2, region_warnings: [{ code: NO_VIEW, region: 'eu-west-1' }, { code: NO_VIEW, region: 'eu-west-1' }, { code: NO_VIEW, region: 'ap-south-1' }, { code: 'list_truncated', region: 'us-west-2' }] })
    expect(regionPartialSentence(c)).toBe(
      "Some regions were partly checked. Resource Explorer doesn't have a default view in 2 of 4 regions, so some resource types (such as ECS, VPC and DynamoDB) couldn't be listed there. Other checks still ran normally.",
    )
  })

  it('home only: N from region_status, M = home_only_coverage.regions_checked', () => {
    const c = base({ region_status: [row('us-east-1', 'partial', { home: true, last_error_code: NO_VIEW })] })
    expect(regionPartialSentence(c)).toBe(noViewSentence({ n: 1, m: 1 }))
    expect(regionPartialSentence(c)).toContain('in 1 of 1 region,')
  })

  it('incomplete warnings: the sentence without numbers', () => {
    const c = multi({ partial: 1, region_warnings: [{ code: NO_VIEW, region: 'eu-west-1' }], region_warnings_complete: false })
    expect(regionPartialSentence(c)).toBe(noViewSentence(null))
    expect(regionPartialSentence(c)).toContain('in some regions,')
    expect(regionPartialSentence(c)).not.toMatch(/\d+ of \d+/)
  })

  it('an unattributed no-view code: the sentence without numbers', () => {
    const c = multi({ partial: 1, region_warnings: [{ code: NO_VIEW, region: 'eu-west-1' }], region_warnings_unattributed: [NO_VIEW] })
    expect(regionPartialSentence(c)).toBe(noViewSentence(null))
  })

  it('partly checked for another reason (no no-view code): the first sentence only', () => {
    const c = multi({ partial: 1, region_warnings: [{ code: 'list_truncated', region: 'eu-west-1' }] })
    expect(regionPartialSentence(c)).toBe(REGIONS_PARTLY_CHECKED_LEAD)
  })

  it('not partly checked: no sentence, and the Resources row is the Services page\'s own organising line', () => {
    const c = multi({ partial: 0, region_warnings: [{ code: NO_VIEW, region: 'eu-west-1' }] })
    expect(regionPartialSentence(c)).toBeNull()
    expect(resourcesCoverageLines(c)).toEqual([organisingLine(c).text])
  })

  it('home only with no known regions checked: the sentence without numbers', () => {
    const c = base({ home_only_coverage: null, region_status: [row('us-east-1', 'partial', { home: true, last_error_code: NO_VIEW })] })
    expect(regionPartialSentence(c)).toBe(noViewSentence(null))
  })
})

describe('bug (a): the live multi-region shape (17 checked · 5 with resources · 12 partly checked)', () => {
  it('the fixture is the live shape: regions_checked.partial is 0, the organising line says "12 partly checked"', () => {
    const c = liveMultiRegionCoverage()
    expect(c.multi_region!.regions_checked.partial).toBe(0)
    expect(organisingLine(c).text).toBe('17 of 17 regions checked · 5 with resources · 12 partly checked')
  })

  it('partly checked although no region is status "partial": the no-view regions are checked_with_warnings', () => {
    expect(regionsPartlyChecked(liveMultiRegionCoverage())).toBe(true)
  })

  it('each signal alone triggers it: by_state.checked_with_warnings, scan.regions_zero_with_warnings, regions_checked.partial', () => {
    const none = multi({ partial: 0 })
    expect(regionsPartlyChecked(none)).toBe(false)
    const withState = multi({ partial: 0 })
    withState.multi_region!.regions_checked.by_state = { checked_with_warnings: 1 } as never
    expect(regionsPartlyChecked(withState)).toBe(true)
    const withZero = multi({ partial: 0 })
    withZero.multi_region!.scan = { ...withZero.multi_region!.scan!, regions_empty: 1, regions_zero_with_warnings: 1 }
    expect(regionsPartlyChecked(withZero)).toBe(true)
  })

  it('complete, attributed warnings: the sentence with "12 of 17", and the Resources row keeps the organising line first', () => {
    const c = liveMultiRegionCoverage()
    expect(regionPartialSentence(c)).toBe(noViewSentence({ n: 12, m: 17 }))
    expect(regionPartialSentence(c)).toContain('in 12 of 17 regions,')
    expect(resourcesCoverageLines(c)).toEqual(['17 of 17 regions checked · 5 with resources · 12 partly checked', noViewSentence({ n: 12, m: 17 })])
  })

  it('warnings incomplete: the sentence without numbers', () => {
    const c = liveMultiRegionCoverage({ warningsComplete: false })
    expect(regionsPartlyChecked(c)).toBe(true)
    expect(regionPartialSentence(c)).toBe(noViewSentence(null))
    expect(regionPartialSentence(c)).not.toMatch(/\d+ of \d+/)
  })

  it('the no-view code unattributed: the sentence without numbers', () => {
    const c = liveMultiRegionCoverage({ unattributed: [LIVE_NO_VIEW] })
    expect(regionsPartlyChecked(c)).toBe(true)
    expect(regionPartialSentence(c)).toBe(noViewSentence(null))
  })
})
