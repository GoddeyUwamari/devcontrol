/**
 * Multi-region PR-6b: the locked PR-6 mock's states (pr6-mock-locked/fixtures.ts, round 2.2), ported
 * for the repo's tests. Same rows, types, regions, reasons, counts and Billing numbers; resource names
 * as in the mock (invented); VPC IDs replaced by placeholders (public repo). Shapes follow the live
 * types plus PR-6a's optional fields (server-marked, never inferred in the client):
 *   AWSService.not_counted_reason?: 'default_vpc' | 'not_on_plan' | 'billing_hold'
 *   AWSServicesPage.counts.not_on_plan? / counts.billing_hold?   (present while such rows exist)
 *   usage.awsResources.notCountedDefaultVpcs? / notCountedNotOnPlan? / notCountedBillingHold?  (present only when > 0)
 */
import type { AWSService, AWSServicesPage, ServicesCoverage } from '@/lib/services/aws-services.service'

export const NOW = Date.parse('2026-12-14T15:00:00.000Z')
const T = '2026-12-14T12:00:20.000Z'
export const OLD = '2026-11-30T09:00:00.000Z' // last scan on the paid plan

export type NotCountedReason = 'default_vpc' | 'not_on_plan' | 'billing_hold'
export type Row = AWSService & { not_counted_reason?: NotCountedReason }

/** Placeholder VPC IDs (no real-looking identifiers in the repo). */
export const VPC = ['vpc-0123456789abcdef0', 'vpc-0123456789abcdef1', 'vpc-0123456789abcdef2', 'vpc-0123456789abcdef3', 'vpc-0123456789abcdef4', 'vpc-0123456789abcdef5']

let n = 0
export function row(name: string, type: string, region: string, o: Partial<Row> = {}): Row {
  n += 1
  return {
    id: `r${n}`, name, type, environment: null, region, status: type === 'vpc' || type === 's3' ? 'unknown' : 'healthy', uptime: 100,
    owner: null, team: null, last_deployed: null, metadata: {}, priority_severity: null, needs_attention: false, reason: null,
    aws_region: region, last_seen_at: T, ownership: type === 'vpc' || type === 'sns' ? 'unknown' : 'unowned', attention_cause: null, ...o,
  } as unknown as Row
}

/** One page as the API answers it: counts leave out the rows `countsExclude` names; `extra` adds the presence keys. */
export function page(rows: Row[], o: { countsExclude?: (r: Row) => boolean; extra?: Record<string, number> } = {}): AWSServicesPage {
  const counted = rows.filter((r) => !(o.countsExclude?.(r) ?? false))
  return {
    services: rows,
    pagination: { page: 1, limit: 25, total: rows.length, total_pages: 1, has_more: false },
    counts: { needs_attention: counted.filter((r) => r.needs_attention).length, no_flagged_issues: counted.filter((r) => !r.needs_attention).length, ...(o.extra ?? {}) },
  } as AWSServicesPage
}

/** The rows without any PR-6 marker (today's shape of the same rows). */
export const unmarked = (rows: Row[]): Row[] => rows.map(({ not_counted_reason: _r, ...r }) => r as Row)

// MK-1: Starter (limit 60), 12 resources, five proven default VPCs, one per region.
export const mk1Rows: Row[] = [
  row('app-server', 'ec2', 'us-east-1'),
  row('app-data', 'ebs', 'us-east-1'),
  row('assets-bucket', 's3', 'us-east-1', { needs_attention: true, priority_severity: 'high', reason: 'S3 bucket does not enforce HTTPS-only access' }),
  row('logs-bucket', 's3', 'us-east-1', { needs_attention: true, priority_severity: 'high', reason: 'S3 bucket does not enforce HTTPS-only access' }),
  row('backups-bucket', 's3', 'us-east-1'),
  row('alerts', 'sns', 'us-east-1'),
  row('ops-alerts', 'sns', 'us-east-1', { environment: 'production', ownership: 'unowned' }),
  row(VPC[0], 'vpc', 'us-east-1', { not_counted_reason: 'default_vpc' }),
  row(VPC[1], 'vpc', 'ap-southeast-1', { not_counted_reason: 'default_vpc' }),
  row(VPC[2], 'vpc', 'eu-west-1', { not_counted_reason: 'default_vpc' }),
  row(VPC[3], 'vpc', 'us-east-2', { not_counted_reason: 'default_vpc' }),
  row(VPC[4], 'vpc', 'us-west-2', { not_counted_reason: 'default_vpc' }),
]
export const mk1Page = page(mk1Rows) // D2: default VPCs stay in page totals
// MK-1b: Enterprise (no limit): the server marks nothing (FD-3).
export const mk1bPage = page(unmarked(mk1Rows))

// MK-2: multi-region off; us-west-2 is an earlier-scan region holding a default VPC (earlier scan wins, D9).
export const mk2Rows: Row[] = [
  row('api-prod-1', 'ec2', 'us-east-1', { environment: 'production', ownership: 'owned', owner: 'platform', team: 'platform' }),
  row(VPC[0], 'vpc', 'us-east-1', { not_counted_reason: 'default_vpc' }),
  row(VPC[4], 'vpc', 'us-west-2', { from_earlier_scan: true, last_seen_at: OLD }),
  row('worker-west', 'ec2', 'us-west-2', { from_earlier_scan: true, last_seen_at: OLD }),
]
export const mk2Page = page(mk2Rows, { countsExclude: (r) => !!r.from_earlier_scan, extra: { from_earlier_scan: 2 } })
/** MK-2's rows as today: the home default VPC unmarked (earlier-scan rows only). */
export const mk2PageUnmarked = page(unmarked(mk2Rows), { countsExclude: (r) => !!r.from_earlier_scan, extra: { from_earlier_scan: 2 } })

// MK-3: Starter → Free. Lambda, load balancer, ECS and VPC rows from the last paid scan.
export const mk3Rows: Row[] = [
  row('api-prod-1', 'ec2', 'us-east-1', { environment: 'production', ownership: 'owned', owner: 'platform', team: 'platform' }),
  row('orders-db', 'rds', 'us-east-1', { environment: 'production', ownership: 'owned', owner: 'data', team: 'data' }),
  row('assets-bucket', 's3', 'us-east-1'),
  row('checkout-fn', 'lambda', 'us-east-1', { not_counted_reason: 'not_on_plan', last_seen_at: OLD, ownership: 'owned', owner: 'payments', team: 'payments' }),
  row('public-alb', 'load-balancer', 'us-east-1', { not_counted_reason: 'not_on_plan', last_seen_at: OLD }),
  row('jobs-cluster', 'ecs', 'us-west-2', { not_counted_reason: 'not_on_plan', last_seen_at: OLD }),
  row(VPC[5], 'vpc', 'us-east-1', { not_counted_reason: 'not_on_plan', last_seen_at: OLD }),
]
export const mk3Page = page(mk3Rows, { countsExclude: (r) => r.not_counted_reason === 'not_on_plan', extra: { not_on_plan: 4 } })
/** Today (and MK-6, plan restored): the same rows, counted, unlabelled. */
export const mk3PageToday = page(unmarked(mk3Rows))

// MK-4: billing hold (stored Starter, effective Free): the same rows marked billing_hold (FD-2).
export const mk4Rows: Row[] = mk3Rows.map((r) => (r.not_counted_reason === 'not_on_plan' ? { ...r, not_counted_reason: 'billing_hold' } as Row : r))
export const mk4Page = page(mk4Rows, { countsExclude: (r) => r.not_counted_reason === 'billing_hold', extra: { billing_hold: 4 } })

// MK-3b: Free with nothing on the Free list: counted 0, four retained rows listed.
export const mk3bRows: Row[] = mk3Rows.filter((r) => r.not_counted_reason === 'not_on_plan')
export const mk3bPage = page(mk3bRows, { countsExclude: (r) => r.not_counted_reason === 'not_on_plan', extra: { not_on_plan: 4 } })

// MK-3c: MK-3 filtered to us-east-1: 6 listed, 3 retained.
export const mk3cRows: Row[] = mk3Rows.filter((r) => r.region === 'us-east-1')
export const mk3cPage = page(mk3cRows, { countsExclude: (r) => r.not_counted_reason === 'not_on_plan', extra: { not_on_plan: 3 } })

// MK-4c: MK-4 filtered to us-east-1: 6 listed, 3 held.
export const mk4cRows: Row[] = mk4Rows.filter((r) => r.region === 'us-east-1')
export const mk4cPage = page(mk4cRows, { countsExclude: (r) => r.not_counted_reason === 'billing_hold', extra: { billing_hold: 3 } })

/** Billing usage (server billing summary). used = the plan count. */
export const billing = {
  mk1: { today: { used: 12, limit: 60 }, proposed: { used: 7, limit: 60, notCountedDefaultVpcs: 5 } },
  mk1b: { today: { used: 12, limit: null }, proposed: { used: 12, limit: null } },
  mk2: { today: { used: 2, limit: 60, notCountedFromEarlierScans: 2 }, proposed: { used: 1, limit: 60, notCountedFromEarlierScans: 2, notCountedDefaultVpcs: 1 } },
  mk3: { today: { used: 7, limit: 20 }, proposed: { used: 3, limit: 20, notCountedNotOnPlan: 4 } },
  mk5: { today: { used: 23, limit: 20 }, proposed: { used: 23, limit: 20 } },
  mk4: { today: { used: 7, limit: 20 }, proposed: { used: 3, limit: 20, notCountedBillingHold: 4 } },
  mk4b: { today: { used: 29, limit: 20 }, proposed: { used: 25, limit: 20, notCountedBillingHold: 4 } },
  mk6: { today: { used: 7, limit: 60 }, proposed: { used: 7, limit: 60 } },
  mk7: { today: { used: 3, limit: 20 }, proposed: { used: 3, limit: 20 } },
  mk8: { today: { used: 9, limit: 60 }, proposed: { used: 9, limit: 60 } },
}

/** Coverage as the mock renders it: connected, home us-east-1; `earlier` adds us-west-2 as an earlier-scan region. */
export function cov(earlier = false): ServicesCoverage {
  return {
    account: { connected: true, status: 'active', home_region: 'us-east-1' },
    scope: { home_region: { region: 'us-east-1', count: 2 }, s3: { in_last_scan: true, regions: [] }, cloudfront: { in_last_scan: true, count: 0 }, enabled_regions: { known: true, count: 17, listed_at: null, stale: false } },
    ...(earlier ? { earlier_regions: [{ region: 'us-west-2', former_home: false, count: 2, last_success_at: '2026-11-30T09:00:00.000Z' }] } : { multi_region: { regions: [] } }),
  } as unknown as ServicesCoverage
}

/**
 * /services/stats for a row set: `total` (and the other counts) over the COUNTED rows, `regions` over
 * every LISTED row (services.routes.ts: the regions facet is always the listed rows).
 */
export function statsOf(rows: Row[], counted: (r: Row) => boolean = (r) => !r.from_earlier_scan && r.not_counted_reason !== 'not_on_plan' && r.not_counted_reason !== 'billing_hold') {
  const c = rows.filter(counted)
  const byRegion = new Map<string, number>()
  for (const r of rows) byRegion.set(r.aws_region ?? 'unknown', (byRegion.get(r.aws_region ?? 'unknown') ?? 0) + 1)
  return {
    total: c.length,
    healthy: c.filter((r) => !r.needs_attention).length,
    needs_attention: c.filter((r) => r.needs_attention).length,
    avg_uptime: null,
    findings_by_severity: { critical: 0, high: c.filter((r) => r.priority_severity === 'high').length, medium: 0, low: 0 },
    ownership: {
      owned: c.filter((r) => r.ownership === 'owned').length,
      unowned: c.filter((r) => r.ownership === 'unowned').length,
      unknown: c.filter((r) => r.ownership === 'unknown').length,
    },
    unknown_by_type: {},
    teams: { top: [], all: [], total_teams: 0 },
    regions: [...byRegion.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).map(([region, count]) => ({ region, count })),
  }
}
