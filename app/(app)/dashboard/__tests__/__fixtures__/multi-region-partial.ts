/**
 * The founder's live multi-region shape (match-mock bugs a and b), as
 * GET /api/services/coverage builds it (backend services-coverage.routes.ts
 * multiRegionCoverage): 17 regions checked, 5 with resources, 12 whose
 * Resource Explorer has no default view. Those 12 are written
 * last_scan_status 'ok' with error_code resource_explorer_no_view
 * (awsResourceDiscovery: `{ status: 'ok', errorCode: explorerWarning }`), so
 * their state is checked_with_warnings, they are the scan's
 * regions_zero_with_warnings, and regions_checked.partial (status 'partial'
 * only) is 0.
 *
 * `warningsComplete` / `unattributed` give the incomplete and unattributed
 * variants (the sentence without numbers).
 */
import type { MultiRegionCoverage, MultiRegionRegion, ServicesCoverage } from '@/lib/services/aws-services.service'

export const NO_VIEW = 'resource_explorer_no_view'

export const LIVE_REGIONS = [
  'us-east-1', 'us-east-2', 'us-west-1', 'us-west-2', 'ca-central-1',
  'eu-west-1', 'eu-west-2', 'eu-west-3', 'eu-central-1', 'eu-north-1',
  'ap-south-1', 'ap-northeast-1', 'ap-northeast-2', 'ap-northeast-3', 'ap-southeast-1', 'ap-southeast-2', 'sa-east-1',
] as const
/** The five regions with resources (home first); the other twelve have no default view and found nothing. */
export const WITH_RESOURCES = new Set(['us-east-1', 'us-east-2', 'us-west-2', 'eu-west-1', 'ap-south-1'])

const AT = '2026-11-29T13:00:00.000Z'

function region(name: string): MultiRegionRegion {
  const withResources = WITH_RESOURCES.has(name)
  return {
    region: name,
    home: name === 'us-east-1',
    opt_in: false,
    status: 'ok',
    error_code: withResources ? null : NO_VIEW,
    last_scan_finished_at: AT,
    last_success_at: AT,
    stale: false,
    result_of: 'latest_scan',
    scan_state: null,
    state: withResources ? 'checked' : 'checked_with_warnings',
    resources: withResources ? 3 : 0,
    resources_from: 'last_result',
    empty: false,
  }
}

export function liveMultiRegionCoverage(opts: { warningsComplete?: boolean; unattributed?: string[] } = {}): ServicesCoverage {
  const regions = LIVE_REGIONS.map(region)
  const byState = { not_started: 0, in_progress: 0, checked: 5, checked_with_warnings: 12, failed: 0, not_checked_budget: 0, not_checked_deadline: 0, denied: 0, not_ready: 0, excluded: 0 }
  const multiRegion: MultiRegionCoverage = {
    scan: { id: 'job-live', status: 'completed', started_at: '2026-11-29T12:55:00.000Z', completed_at: AT, regions_total: 17, regions_checked: 17, regions_with_resources: 5, regions_empty: 0, regions_zero_with_warnings: 12 },
    coverage_status: 'all_checked',
    home_region: 'us-east-1',
    savings_regions: ['us-east-1'],
    not_enabled_regions: [],
    regions,
    regions_checked: { enabled: 17, complete: 17, partial: 0, not_checked: 0, not_reached: 0, never_scanned: 0, by_state: byState },
    progress: null,
    region_warnings: regions.filter((r) => r.error_code === NO_VIEW).map((r) => ({ code: NO_VIEW, region: r.region })),
    region_warnings_complete: opts.warningsComplete ?? true,
    region_warnings_unattributed: opts.unattributed ?? [],
  }
  return {
    account: { connected: true, status: 'active', home_region: 'us-east-1' },
    scope: { home_region: { region: 'us-east-1', count: 3 }, s3: { in_last_scan: true, regions: [] }, cloudfront: { in_last_scan: true, count: 0 }, enabled_regions: { known: true, count: 17, stale: false } },
    region_status: LIVE_REGIONS.map((name) => ({
      region: name, home: name === 'us-east-1', status: 'ok', last_scan_finished_at: AT, last_success_at: AT,
      last_error_code: WITH_RESOURCES.has(name) ? null : NO_VIEW, consecutive_failures: 0, stale: false,
    })),
    scan_in_progress: null,
    last_completed_scan: { started_at: '2026-11-29T12:55:00.000Z', completed_at: AT, resource_types: [], warnings: [NO_VIEW] },
    last_successful_scan_at: AT,
    last_scan: { status: 'completed', started_at: '2026-11-29T12:55:00.000Z', completed_at: AT, warnings: [NO_VIEW] },
    resource_types: [], tags_unknown_by_type: {}, regions: [], total: 15,
    home_only_coverage: null,
    multi_region: multiRegion,
  } as ServicesCoverage
}
