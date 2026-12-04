/**
 * GET /api/services/coverage answers for the Operational Health discovery-state
 * tests, shaped like the route's (the M5c keys; multi_region per
 * docs/SERVICES_COVERAGE_MULTI_REGION.md). Synthetic: us-east-1 is the home
 * region, us-west-2 another enabled region; no account ids, ARNs or names.
 */
import type { MultiRegionCoverage, MultiRegionRegion, RegionCoverage, ServicesCoverage } from '@/lib/services/aws-services.service'

export const HOME = 'us-east-1'
export const OTHER = 'us-west-2'
const DONE = '2026-10-29T14:00:00.000Z'
const STARTED = '2026-10-29T13:55:00.000Z'

export function regionStatus(region: string, o: Partial<RegionCoverage> = {}): RegionCoverage {
  return { region, home: region === HOME, status: 'ok', last_scan_finished_at: DONE, last_success_at: DONE, last_error_code: null, consecutive_failures: 0, stale: false, ...o }
}

/**
 * Flag off (no multi_region): the newest scan's status and warnings, and the home row's last status. With
 * `noRegionList`, the region list was never stored (region_status empty, enabled_regions unknown).
 */
export function homeOnlyCoverage(o: {
  status?: string
  warnings?: string[]
  home?: Partial<RegionCoverage>
  noRegionList?: boolean
} = {}): ServicesCoverage {
  const status = o.status ?? 'completed'
  const completed = status === 'completed'
  return {
    account: { connected: true, status: 'active', home_region: HOME },
    scope: {
      home_region: { region: HOME, count: 3 },
      s3: { in_last_scan: completed, regions: [] },
      cloudfront: { in_last_scan: completed, count: 0 },
      enabled_regions: o.noRegionList ? { known: false, count: null } : { known: true, count: 2, listed_at: DONE, stale: false },
    },
    region_status: o.noRegionList ? [] : [regionStatus(HOME, o.home), regionStatus(OTHER, { status: 'never_scanned', last_scan_finished_at: null, last_success_at: null })],
    scan_in_progress: status === 'running' ? { since: STARTED } : null,
    last_completed_scan: { started_at: STARTED, completed_at: DONE, resource_types: ['ec2', 'ebs', 'rds', 's3', 'lambda', 'ecs', 'eks', 'dynamodb', 'aurora'], warnings: completed ? o.warnings ?? [] : [] },
    last_successful_scan_at: DONE,
    last_scan: { status, started_at: STARTED, completed_at: completed ? DONE : null, warnings: o.warnings ?? [] },
    resource_types: ['ec2', 'ebs', 'rds', 's3', 'lambda', 'ecs', 'eks', 'dynamodb', 'aurora'],
    tags_unknown_by_type: {},
    regions: [{ region: HOME, count: 3 }],
    total: 3,
    not_enabled_regions: [],
    home_only_coverage: o.noRegionList ? null : { regions_total: 2, regions_checked: 1 },
  }
}

export function mrRegion(region: string, o: Partial<MultiRegionRegion> = {}): MultiRegionRegion {
  return {
    region, home: region === HOME, opt_in: false, status: 'ok', error_code: null,
    last_scan_finished_at: DONE, last_success_at: DONE, stale: false,
    result_of: 'latest_scan', scan_state: 'done', state: 'checked', resources: 1, resources_from: 'last_result', empty: false,
    ...o,
  }
}

/** Flagged (multi_region present): the newest scan's warnings (every region's, in one list), and each region's row. */
export function flaggedCoverage(o: { warnings?: string[]; home?: Partial<MultiRegionRegion>; other?: Partial<MultiRegionRegion> } = {}): ServicesCoverage {
  const regions = [mrRegion(HOME, o.home), mrRegion(OTHER, o.other)]
  const mr: MultiRegionCoverage = {
    scan: {
      id: 'job-1', status: 'completed', started_at: STARTED, completed_at: DONE,
      regions_total: 2, regions_checked: 2, regions_with_resources: 2, regions_empty: 0, regions_zero_with_warnings: 0,
    },
    coverage_status: 'all_checked',
    home_region: HOME,
    savings_regions: [HOME],
    not_enabled_regions: [],
    regions,
    regions_checked: {
      enabled: 2, complete: 2, partial: 0, not_checked: 0, not_reached: 0, never_scanned: 0,
      by_state: { not_started: 0, in_progress: 0, checked: 2, checked_with_warnings: 0, failed: 0, not_checked_budget: 0, not_checked_deadline: 0, denied: 0, not_ready: 0, excluded: 0 },
    },
    progress: null,
    region_warnings: regions.filter((r) => r.error_code).map((r) => ({ code: r.error_code!, region: r.region })),
    region_warnings_complete: true,
    region_warnings_unattributed: [],
  }
  return {
    ...homeOnlyCoverage({ warnings: o.warnings }),
    region_status: regions.map((r) => regionStatus(r.region, { status: r.status as RegionCoverage['status'], last_error_code: r.error_code })),
    multi_region: mr,
  }
}
