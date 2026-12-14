// PR-4 coverage truth: the LOCKED round-4.2 fixtures, copied verbatim from the founder's package
// (pr4-mock-r421/fixtures42.ts, sha256 67c8fb59…; R42-L1 included). Region codes and placeholder ids only.
/* eslint-disable @typescript-eslint/no-explicit-any */
// PR-4 mock ROUND 4.2 fixtures (R41-N2: board 4h traced from the scanner and route) — ROUND 4.1 fixtures (R4-N3) — ROUND 4 fixtures (round 3 + R3-N1 region_status codes, R2-N3 job warnings, real stale, 2a edge cases)
// ROUND 3 (round 2 + R2-M1 flag-off data flow, R2-N3 job warnings, R2-L2 failed newest scan).
// Shapes follow docs/SERVICES_COVERAGE_MULTI_REGION.md and
// backend/src/routes/services-coverage.routes.ts at ac966209: regions home first then name order (COLLATE "C");
// scan split counts by the route's own rule (checked = state checked/checked_with_warnings AND written by the
// described scan: scan_state 'done' while scanning, else result_of 'latest_scan'); regions_checked counts by status;
// region_warnings_complete = every scanned region's status is 'ok'; last_success_at moves only on status 'ok'
// (multi-region-foundation.repository.ts:337). No account, resource or bucket names.
export const T = '2026-12-14T12:00:20.000Z'       // this scan's regions
export const EARLIER = '2026-12-13T18:00:20.000Z' // the scan before
export const OLD = '2026-12-12T06:00:20.000Z'     // stale (> 13 h)
export const NOT_ENABLED_18 = ['af-south-1', 'ap-east-1', 'ap-east-2', 'ap-south-2', 'ap-southeast-3', 'ap-southeast-4', 'ap-southeast-5', 'ap-southeast-6',
  'ap-southeast-7', 'ca-west-1', 'eu-central-2', 'eu-south-1', 'eu-south-2', 'il-central-1', 'me-central-1', 'me-south-1', 'mx-central-1', 'sa-west-1']
export const FREE_TYPES = ['ec2', 'ebs', 'rds', 's3']
export const PAID_TYPES = ['ec2', 'ebs', 'rds', 's3', 'lambda', 'ecs', 'vpc', 'load-balancer', 'eks', 'dynamodb', 'cloudfront', 'api-gateway', 'elasticache', 'aurora', 'sqs', 'sns']
const STANDARD_17 = ['us-east-1', 'ap-northeast-1', 'ap-northeast-2', 'ap-northeast-3', 'ap-south-1', 'ap-southeast-1', 'ap-southeast-2', 'ca-central-1', 'eu-central-1',
  'eu-north-1', 'eu-west-1', 'eu-west-2', 'eu-west-3', 'sa-east-1', 'us-east-2', 'us-west-1', 'us-west-2']

export function region(name: string, o: Record<string, unknown> = {}): any {
  return { region: name, home: false, opt_in: false, status: 'ok', error_code: null, last_scan_finished_at: T, last_success_at: T, stale: false,
    result_of: 'latest_scan', scan_state: null, state: 'checked', resources: 1, resources_from: 'last_result', empty: false, ...o }
}
export const noView = (name: string, resources = 0, o: Record<string, unknown> = {}) => region(name, { error_code: 'resource_explorer_no_view', state: 'checked_with_warnings', resources, ...o })
export const noIndex = (name: string, resources = 0, o: Record<string, unknown> = {}) => region(name, { error_code: 'resource_explorer_no_index', state: 'checked_with_warnings', resources, ...o })
/** A failed Resource Explorer call: status 'partial' (region-scan-status.ts), so last_success_at stays at the last 'ok'. */
export const reFailed = (name: string, code: string, resources = 0, o: Record<string, unknown> = {}) =>
  region(name, { status: 'partial', error_code: code, state: 'checked_with_warnings', last_success_at: EARLIER, resources, ...o })

const CHECKED = ['checked', 'checked_with_warnings']

export function coverage(regionsIn: any[], types: string[], o: { notEnabled?: string[]; scanning?: boolean; failed?: boolean; lastCompletedTypes?: string[] | null; neverCompleted?: boolean } = {}): any {
  const regions = [...regionsIn].sort((a, b) => (a.home === b.home ? (a.region < b.region ? -1 : 1) : a.home ? -1 : 1))
  const home = regions.find((r) => r.home)!.region
  const scanning = !!o.scanning
  const byScan = regions.filter((r) => CHECKED.includes(r.state) && (scanning ? r.scan_state === 'done' : r.result_of === 'latest_scan'))
  const withRes = byScan.filter((r) => (r.resources ?? 0) > 0).length
  const empty = byScan.filter((r) => r.empty).length
  const st = (s: string) => regions.filter((r) => r.state === s).length
  const mr = {
    scan: { id: '00000000-0000-4000-8000-0000000004b0', status: scanning ? 'running' : o.failed ? 'failed' : 'completed', started_at: '2026-12-14T12:00:00.000Z', completed_at: scanning ? null : T,
      regions_total: regions.length, regions_checked: byScan.length, regions_with_resources: withRes, regions_empty: empty, regions_zero_with_warnings: byScan.length - withRes - empty },
    coverage_status: scanning ? 'in_progress' : o.failed ? 'latest_scan_failed' : byScan.length === regions.length ? 'all_checked' : 'completed_with_regions_not_checked',
    home_region: home, savings_regions: [home], not_enabled_regions: o.notEnabled ?? NOT_ENABLED_18,
    regions_checked: {
      enabled: regions.length, complete: regions.filter((r) => r.status === 'ok').length, partial: regions.filter((r) => r.status === 'partial').length,
      not_checked: regions.filter((r) => ['denied', 'failed', 'timed_out'].includes(r.status)).length, not_reached: 0,
      never_scanned: regions.filter((r) => r.status === 'never_scanned').length,
      by_state: { not_started: st('not_started'), in_progress: st('in_progress'), checked: st('checked'), checked_with_warnings: st('checked_with_warnings'), failed: st('failed'),
        not_checked_budget: 0, not_checked_deadline: 0, denied: st('denied'), not_ready: 0, excluded: 0 },
    },
    progress: scanning ? { scan_started_at: '2026-12-14T12:00:00.000Z', regions_total: regions.length, regions_done: regions.filter((r) => r.scan_state === 'done').length,
      regions_running: regions.filter((r) => r.scan_state === 'running').length, regions_waiting: regions.filter((r) => r.scan_state === 'waiting').length } : null,
    region_warnings: regions.filter((r) => r.error_code).map((r) => ({ code: r.error_code, region: r.region })),
    region_warnings_complete: regions.filter((r) => r.status !== 'never_scanned').every((r) => r.status === 'ok'),
    region_warnings_unattributed: [],
    regions,
  }
  const counts = regions.filter((r) => (r.resources ?? 0) > 0).map((r) => ({ region: r.region, count: r.resources }))
  const lastTypes = o.lastCompletedTypes === undefined ? types : o.lastCompletedTypes
  return {
    account: { connected: true, status: 'active', home_region: home },
    scope: { home_region: { region: home, count: regions.find((r) => r.home)?.resources ?? 0 }, s3: { in_last_scan: !scanning, regions: [{ region: home, count: 1 }] },
      cloudfront: { in_last_scan: !scanning, count: 0 }, enabled_regions: { known: true, count: regions.length, listed_at: T, stale: false } },
    region_status: regions.map((r) => ({ region: r.region, home: r.home, status: r.status, last_scan_finished_at: r.last_scan_finished_at, last_success_at: r.last_success_at,
      // R3-N1: region_status keeps REGION_ERROR_CODES only (truncation + the three Resource Explorer failure codes).
      last_error_code: ['resource_explorer_denied', 'resource_explorer_throttled', 'resource_explorer_failed', 'deletion_detection_paused_truncated_index', 'discovery_listing_truncated'].includes(r.error_code) ? r.error_code : null,
      consecutive_failures: 0, stale: r.stale })),
    scan_in_progress: scanning ? { since: '2026-12-14T12:00:00.000Z' } : null,
    // R2-N3: the newest completed job carries the same codes as last_scan when they are the same job.
    // A failed newest scan: the newest COMPLETED job is the earlier one (R2-L2).
    last_completed_scan: o.neverCompleted ? null : { started_at: o.failed ? '2026-12-13T18:00:00.000Z' : '2026-12-14T12:00:00.000Z', completed_at: o.failed ? EARLIER : T, resource_types: lastTypes,
      warnings: [...new Set(regions.filter((r) => (scanning || o.failed) ? r.result_of === 'earlier_scan' || r.scan_state !== 'done' : true).map((r) => r.error_code).filter(Boolean))] },
    last_successful_scan_at: o.neverCompleted ? null : o.failed ? EARLIER : T,
    last_scan: { status: scanning ? 'running' : o.failed ? 'failed' : 'completed', started_at: '2026-12-14T12:00:00.000Z', completed_at: scanning ? null : T,
      // R2-N3: a running or failed newest job has written no warnings yet (they are written when the job completes).
      warnings: scanning || o.failed ? [] : [...new Set(regions.map((r) => r.error_code).filter(Boolean))] },
    // The NEWEST job's types (route L983/L1055): known from the moment a job exists, the running one included.
    resource_types: types, tags_unknown_by_type: {}, regions: counts, total: counts.reduce((n, r) => n + r.count, 0),
    multi_region: mr, not_enabled_regions: mr.not_enabled_regions,
  }
}

/**
 * A flag-off (home-only) workspace, as the route really returns it (review R2-M1): region_status[].last_error_code is
 * limited to REGION_ERROR_CODES (services-coverage.routes.ts:473: truncation + the three Resource Explorer FAILURE
 * codes), so a no-index / no-view home row reads status 'ok' with code null; the code lives only in the newest job's
 * warnings (last_scan.warnings, last_completed_scan.warnings), which warningNotes() words for the home region.
 */
export function homeOnly(homeRegion: string, code: string, resources: number, types: string[], o: { running?: boolean; failedOther?: boolean; afterOn?: boolean } = {}): any {
  const failure = ['resource_explorer_denied', 'resource_explorer_throttled', 'resource_explorer_failed'].includes(code)
  const RUN = '2026-12-14T13:20:00.000Z'
  // The newest job: completed (default), failed for an unrelated reason after writing home (R3-M2), or running and not
  // yet at home (R3-L4). afterOn (R3-M1): the newest job still scanned every region (switched off since).
  const newest = o.running ? { status: 'running', started_at: RUN, completed_at: null, warnings: [] as string[] }
    : o.failedOther ? { status: 'failed', started_at: '2026-12-14T12:00:00.000Z', completed_at: T, warnings: [code] } // discoveryFailed path writes its codes (awsResourceDiscovery.ts ~L2576–2592)
    : { status: 'completed', started_at: '2026-12-14T12:00:00.000Z', completed_at: T, warnings: [code] }
  return {
    account: { connected: true, status: 'active', home_region: homeRegion },
    scope: { home_region: { region: homeRegion, count: resources }, s3: { in_last_scan: !o.running, regions: [{ region: homeRegion, count: 1 }] },
      cloudfront: { in_last_scan: !o.running, count: 0 }, enabled_regions: { known: true, count: 17, listed_at: T, stale: false } },
    region_status: STANDARD_17.map((r) => r === homeRegion
      ? { region: r, home: true, status: failure ? 'partial' : 'ok', last_scan_finished_at: T, last_success_at: failure ? EARLIER : T, last_error_code: failure ? code : null, consecutive_failures: 0, stale: false }
      : o.afterOn
        ? { region: r, home: false, status: 'ok', last_scan_finished_at: T, last_success_at: T, last_error_code: null, consecutive_failures: 0, stale: false }
        : { region: r, home: false, status: 'never_scanned', last_scan_finished_at: null, last_success_at: null, last_error_code: null, consecutive_failures: 0, stale: false }),
    scan_in_progress: o.running ? { since: RUN } : null,
    last_completed_scan: o.failedOther
      ? { started_at: '2026-12-13T18:00:00.000Z', completed_at: EARLIER, resource_types: types, warnings: [code] } // R4-N3: the earlier job also wrote home's code
      : { started_at: '2026-12-14T12:00:00.000Z', completed_at: T, resource_types: types, warnings: [code] },
    last_successful_scan_at: o.failedOther ? EARLIER : T,
    last_scan: newest,
    resource_types: types, tags_unknown_by_type: {}, regions: resources > 0 ? [{ region: homeRegion, count: resources }] : [], total: resources,
    home_only_coverage: { regions_total: 17, regions_checked: 1 },
    not_enabled_regions: NOT_ENABLED_18,
  }
}

// ── The fixtures ──
// A. Founder workspace today (§12 Q3/Q4/Q11): 5 complete with resources, 12 no default view with 0. Paid.
export const founder = coverage([
  region('us-east-1', { home: true, resources: 8 }),
  ...['ap-northeast-1', 'ap-northeast-2', 'ap-northeast-3', 'ap-south-1', 'ap-southeast-2', 'ca-central-1', 'eu-central-1', 'eu-north-1', 'eu-west-2', 'eu-west-3', 'sa-east-1', 'us-west-1'].map((r) => noView(r)),
  ...['ap-southeast-1', 'eu-west-1', 'us-east-2', 'us-west-2'].map((r) => region(r)),
], PAID_TYPES)

const REST = STANDARD_17.filter((r) => r !== 'us-east-1')
// B1. New Free workspace, FIRST scan still running: 6 regions done (no index), 2 running, 8 waiting; no completed scan yet.
export const freeFirstRunning = coverage([
  noIndex('us-east-1', 3, { home: true, result_of: 'running_scan', scan_state: 'done' }),
  ...REST.slice(0, 5).map((r) => noIndex(r, 0, { result_of: 'running_scan', scan_state: 'done' })),
  ...REST.slice(5, 7).map((r) => region(r, { status: 'never_scanned', state: 'in_progress', scan_state: 'running', result_of: null, resources: null, resources_from: null, last_scan_finished_at: null, last_success_at: null })),
  ...REST.slice(7).map((r) => region(r, { status: 'never_scanned', state: 'not_started', scan_state: 'waiting', result_of: null, resources: null, resources_from: null, last_scan_finished_at: null, last_success_at: null })),
], FREE_TYPES, { scanning: true, neverCompleted: true })
// B2. The same workspace once the first scan finished: no index everywhere; resources only in home (3) and us-west-2 (2).
export const freeFirstDone = coverage([noIndex('us-east-1', 3, { home: true }), ...REST.map((r) => noIndex(r, r === 'us-west-2' ? 2 : 0))], FREE_TYPES)
// B3. An EMPTY new Free account (nothing anywhere): home has 0 resources and is never grouped.
export const freeEmpty = coverage([noIndex('us-east-1', 0, { home: true }), ...REST.map((r) => noIndex(r))], FREE_TYPES)

// C. Mixed paid scan: every grouping rule and the type-source rule.
export const mixed = coverage([
  region('us-east-1', { home: true, resources: 41 }),
  noView('eu-west-1', 6),                                           // resources -> own row, deletion line
  reFailed('us-west-2', 'resource_explorer_throttled', 4),          // temporary, resources -> own row
  reFailed('eu-central-1', 'resource_explorer_denied', 0),          // denied, 0 -> own row, no deletion line
  noView('ap-south-1'), noView('ap-northeast-1'), noView('sa-east-1'),
  noView('ap-east-1', 0, { opt_in: true }),                         // opted-in region inside the group keeps its label
  noIndex('ca-central-1'),                                          // a lone no-index region -> own row (groups need 2+)
  noView('eu-north-1'),
  noIndex('eu-west-3', 2, { result_of: 'earlier_scan', last_scan_finished_at: EARLIER, last_success_at: EARLIER }), // older scan -> types not named
  region('us-east-2', { resources: 0, empty: true }),
], PAID_TYPES, { notEnabled: ['af-south-1', 'me-south-1'] })

// D. Flag-off (home-only) workspaces — every customer except the founder today.
export const offPaid = homeOnly('us-east-1', 'resource_explorer_no_view', 23, PAID_TYPES)
export const offFree = homeOnly('us-east-1', 'resource_explorer_no_index', 4, FREE_TYPES)
export const offFreeEmpty = homeOnly('us-east-1', 'resource_explorer_no_index', 0, FREE_TYPES)

// E. R2-L2: the newest scan FAILED after reaching 9 regions; the other 8 keep the earlier scan's result (earlier_scan).
export const failedNewest = coverage([
  region('us-east-1', { home: true, resources: 12 }),
  ...['ap-northeast-1', 'ap-northeast-2', 'ap-south-1', 'ca-central-1', 'eu-central-1'].map((r) => noView(r)),
  region('eu-west-1', { resources: 3 }), region('us-east-2'), region('us-west-2'),
  ...['ap-northeast-3', 'ap-southeast-1', 'ap-southeast-2', 'eu-north-1', 'eu-west-2', 'eu-west-3', 'sa-east-1'].map((r) =>
    noView(r, 0, { result_of: 'earlier_scan', last_scan_finished_at: EARLIER, last_success_at: EARLIER })),
  noView('us-west-1', 5, { result_of: 'earlier_scan', last_scan_finished_at: EARLIER, last_success_at: EARLIER }),
], PAID_TYPES, { failed: true })

// F. Scans stopped (realistic stale, R3-N1): the newest scan finished 31 h ago, so EVERY region is stale.
export const stopped = (() => {
  const c = coverage(founder.multi_region.regions.map((r: any) => ({ ...r, stale: true, last_scan_finished_at: OLD, last_success_at: OLD })), PAID_TYPES)
  c.last_completed_scan.completed_at = OLD; c.last_completed_scan.started_at = '2026-12-12T06:00:00.000Z'; c.last_successful_scan_at = OLD
  c.last_scan.completed_at = OLD; c.last_scan.started_at = '2026-12-12T06:00:00.000Z'; c.multi_region.scan.completed_at = OLD; c.multi_region.scan.started_at = '2026-12-12T06:00:00.000Z'
  c.region_status.forEach((r: any) => { r.stale = true; r.last_scan_finished_at = OLD; r.last_success_at = OLD })
  return c
})()
// G. 2a edge cases (flag off).
export const offPaidRunning = homeOnly('us-east-1', 'resource_explorer_no_view', 23, PAID_TYPES, { running: true })
export const offPaidFailedOther = homeOnly('us-east-1', 'resource_explorer_no_view', 23, PAID_TYPES, { failedOther: true })
// offAfterOn: replaced in round 4.2 (see switchedOff below)
export const offEu = homeOnly('eu-west-1', 'resource_explorer_no_index', 7, PAID_TYPES) // dynamic home region
// H. Multi-region on, the home region itself has no default view (R2-H1 leftover: Infrastructure, flagged).
export const mrHomeNoView = coverage([noView('us-east-1', 8, { home: true }), ...founder.multi_region.regions.filter((r: any) => !r.home)], PAID_TYPES)

// ── Round 4.2 (R41-N2 / R4-N3, founder R41-L1 = A) ──
/**
 * Just switched off (or rolled back): multi_region is null, region_status keeps every row the newest (multi-region)
 * job wrote. Traced at ac966209:
 * - job warnings: one shared array across regions (awsResourceDiscovery.ts ctx.warnings.push L654/667/696, failure
 *   codes L829), written deduped for a multi-region scan (L2504 `[...new Set(warnings)]`) at the finish UPDATE;
 *   so the job lists EVERY code any of its regions pushed, once each;
 * - region rows: last_error_code only for REGION_ERROR_CODES (routes:473): no-index / no-view rows read ok + null,
 *   a failed Resource Explorer call reads status 'partial' with its code (last_success_at stays at the last 'ok');
 * - switched off DURING the scan adds 'multi_region_switched_off' (L2500), an INTERNAL code (coverage.ts
 *   INTERNAL_WARNINGS) that no page shows; switched off after it finished adds nothing. Shown here: after.
 * `rows`: region → code its scan pushed (null = clean).
 */
export function switchedOff(homeRegion: string, resources: number, rows: Record<string, string | null>): any {
  const FAIL = ['resource_explorer_denied', 'resource_explorer_throttled', 'resource_explorer_failed']
  const started = '2026-12-14T12:00:00.000Z'
  const pushed = STANDARD_17.map((r) => rows[r] ?? null).filter(Boolean) as string[]
  const warnings = [...new Set(pushed)]
  return {
    account: { connected: true, status: 'active', home_region: homeRegion },
    scope: { home_region: { region: homeRegion, count: resources }, s3: { in_last_scan: true, regions: [{ region: homeRegion, count: 1 }] },
      cloudfront: { in_last_scan: true, count: 0 }, enabled_regions: { known: true, count: 17, listed_at: T, stale: false } },
    region_status: STANDARD_17.map((r) => {
      const code = rows[r] ?? null
      const failure = !!code && FAIL.includes(code)
      return { region: r, home: r === homeRegion, status: failure ? 'partial' : 'ok', last_scan_finished_at: T, last_success_at: failure ? EARLIER : T,
        last_error_code: failure ? code : null, consecutive_failures: 0, stale: false }
    }),
    scan_in_progress: null,
    last_completed_scan: { started_at: started, completed_at: T, resource_types: PAID_TYPES, warnings },
    last_successful_scan_at: T,
    last_scan: { status: 'completed', started_at: started, completed_at: T, warnings },
    resource_types: PAID_TYPES, tags_unknown_by_type: {}, regions: resources > 0 ? [{ region: homeRegion, count: resources }] : [], total: resources,
    // R42-L1: the route's homeOnlyCoverage() (routes L1095) counts the home row only: 1 when its status is ok or partial.
    home_only_coverage: { regions_total: 17, regions_checked: 1 },
    not_enabled_regions: NOT_ENABLED_18,
  }
}
const NO_VIEW_11 = ['ap-northeast-1', 'ap-northeast-2', 'ap-northeast-3', 'ap-south-1', 'ap-southeast-2', 'ca-central-1', 'eu-central-1', 'eu-west-2', 'eu-west-3', 'sa-east-1', 'us-west-1']
// 4h (corrected): home no view (23 resources); 11 others no view; eu-north-1 no index; us-west-2 throttled → job: no_view, no_index, throttled.
export const offAfterOn = switchedOff('us-east-1', 23, {
  'us-east-1': 'resource_explorer_no_view', ...Object.fromEntries(NO_VIEW_11.map((r) => [r, 'resource_explorer_no_view'])),
  'eu-north-1': 'resource_explorer_no_index', 'us-west-2': 'resource_explorer_throttled',
})
// 4h-2: same window, but the HOME row itself carries a throttle (kept as a home sentence); eu-central-1 denied → neutral.
export const offAfterOnHomeFail = switchedOff('us-east-1', 23, {
  'us-east-1': 'resource_explorer_throttled', ...Object.fromEntries(NO_VIEW_11.filter((r) => r !== 'eu-central-1').map((r) => [r, 'resource_explorer_no_view'])),
  'eu-central-1': 'resource_explorer_denied',
})
