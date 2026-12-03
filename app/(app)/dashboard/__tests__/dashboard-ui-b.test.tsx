/**
 * PR-UI-b (dashboard-step1.md §C, §F rows 1–9 and 20–26, §H UI; DB-D6, D7,
 * D9–D13), as PR A lays the page out: the header's scan line (no "Last login",
 * no /me request), the DevControl service status line in Data freshness, the
 * Data freshness row, savings colours on the one opportunity card, the mobile
 * banner link, the posture breakdown -- and that the four spend states are
 * unchanged. Synthetic data only.
 *
 * Fixed clock: 2026-11-13T01:37:00Z = Thu Nov 12, 8:37 PM in America/New_York.
 */
process.env.TZ = 'America/New_York'

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import * as fs from 'fs'
import * as path from 'path'
import axios from 'axios'
import api from '@/lib/api'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { CostMonthState, CostSummary, SystemHealth } from '@/lib/types'

const authState = vi.hoisted(() => ({ user: { id: 'u' } as Record<string, unknown> }))

vi.mock('next/navigation', () => {
  const router = { push: () => {}, replace: () => {}, refresh: () => {}, back: () => {}, forward: () => {}, prefetch: () => {} }
  return { useRouter: () => router, usePathname: () => '/dashboard', useSearchParams: () => new URLSearchParams() }
})
vi.mock('@/lib/hooks/useWebSocket', () => ({ useWebSocket: () => ({ socket: null, isConnected: false }) }))
vi.mock('@/lib/contexts/auth-context', () => ({
  useAuth: () => ({ organization: { id: 'org-test', name: 'Org Test', displayName: 'Acme Labs' }, user: authState.user }),
}))

import DashboardPage from '../page'
import { computeDashboardSpendCard } from '../dashboardSpendCard'
import { dataFreshnessSegments, headerStatusLine, serviceStatusView, SCAN_CADENCE } from '../dashboardFreshness'
import { lastCompletedScanIso } from '@/lib/scan-time'
import { describeCeilings, describeCeilingsWithoutEstimate } from '@/lib/savings-basis'
import { getSystemHealth } from '@/lib/services/monitoring.service'
import { platformStatsService } from '@/lib/services/platform-stats.service'
import { costRecommendationsService } from '@/lib/services/cost-recommendations.service'
import { accountSecurityFindingsService } from '@/lib/services/account-security-findings.service'
import { awsResourcesService } from '@/lib/services/aws-resources.service'
import awsServicesService, { type ServicesCoverage } from '@/lib/services/aws-services.service'
import { aiSummaryService } from '@/lib/services/ai-summary.service'
import { systemIntelligenceService } from '@/lib/services/system-intelligence.service'
import { activityFeedService } from '@/lib/services/activity-feed.service'
import { soc2Service } from '@/lib/services/soc2.service'
import { complianceFrameworksService } from '@/lib/services/compliance-frameworks.service'
import { authService } from '@/lib/services/auth.service'
import { expectNoMoneyZero } from '@/lib/__tests__/support/no-money-zero'

const NOW = Date.parse('2026-11-13T01:37:00Z')
const SCAN_DONE = '2026-11-12T23:02:00Z' // today, 6:02 PM
const PREVIOUS_LOGIN = '2026-11-11T14:14:00Z' // yesterday, 9:14 AM
const CURRENT_LOGIN = '2026-11-13T01:30:00Z' // today, 8:30 PM -- must never appear as "Last login"
const COSTS_FETCHED = '2026-11-12T23:05:00Z' // today, 6:05 PM
const CLOUDWATCH_CAPTURED = '2026-11-13T01:36:00Z' // today, 8:36 PM
const HEALTH_CHECKED = '2026-11-13T01:37:00.000Z' // today, 8:37 PM

const coverage = (overrides: Partial<ServicesCoverage> = {}, stale = false): ServicesCoverage => ({
  account: { connected: true, status: 'active', home_region: 'us-east-1' },
  scope: {
    home_region: { region: 'us-east-1', count: 12 },
    s3: { in_last_scan: true, regions: [] },
    cloudfront: { in_last_scan: false, count: 0 },
    enabled_regions: { known: true, count: 17, listed_at: SCAN_DONE, stale },
  },
  region_status: [],
  scan_in_progress: null,
  last_completed_scan: { started_at: '2026-11-12T22:58:00Z', completed_at: SCAN_DONE, resource_types: ['ec2'], warnings: [] },
  last_successful_scan_at: SCAN_DONE,
  last_scan: { status: 'completed', started_at: '2026-11-12T22:58:00Z', completed_at: SCAN_DONE, warnings: [] },
  resource_types: ['ec2'],
  tags_unknown_by_type: {},
  regions: [{ region: 'us-east-1', count: 12 }],
  total: 12,
  ...overrides,
})
const COVERAGE = {
  finished: coverage(),
  running: coverage({ scan_in_progress: { since: '2026-11-13T01:30:00Z' }, last_scan: { status: 'running', started_at: '2026-11-13T01:30:00Z', completed_at: null, warnings: [] } }),
  failed: coverage({ last_scan: { status: 'failed', started_at: '2026-11-13T00:00:00Z', completed_at: '2026-11-13T00:04:00Z', warnings: [] } }),
  abandoned: coverage({ last_scan: { status: 'running', started_at: '2026-11-12T23:30:00Z', completed_at: null, warnings: [] } }),
  none: coverage({ last_completed_scan: null, last_successful_scan_at: null, last_scan: null }),
  stale: coverage({}, true),
}

type Spend = CostSummary['spend']
const NO_MOM: CostSummary['monthOverMonth'] = { state: 'unavailable', source: 'DevControl month-over-month comparison', provenance: null, asOf: null, coverage: null, reason: 'fixture', data: null }
/**
 * `month`: the backend's month state (cost-month-state.ts) with its
 * evidence-based billedThrough. Left out: a response without one (a backend
 * that predates it).
 */
const billed = (o: { amount: number; endExclusive: string; finishedThrough: string | null; asOf?: string | null; month?: { state: 'month_to_date' | 'latest_days_updating' | 'no_billed_days_yet'; billedThrough: string | null } }): Spend => {
  const asOf = o.asOf === undefined ? COSTS_FETCHED : o.asOf
  const monthState: CostMonthState | undefined = o.month && {
    version: 1, state: o.month.state, period: { month: '2026-11', start: '2026-11-01', endExclusive: o.endExclusive, calendar: 'UTC' },
    amount: o.month.state !== 'no_billed_days_yet' ? o.amount : null, amountUsable: o.month.state !== 'no_billed_days_yet', costBasis: 'unblended_net_after_credits',
    lineItems: o.amount !== 0 ? 1 : 0, finishedThrough: o.finishedThrough ?? '2026-11-10', billedThrough: o.month.billedThrough, ceEstimated: true, asOf,
    reason: null, previousMonth: { month: '2026-10', start: '2026-10-01', endExclusive: '2026-11-01', amount: 412.3, latestDaysUpdating: false },
  }
  return {
    state: 'available', source: 'AWS Cost Explorer', provenance: 'actual', asOf,
    period: { kind: 'range', start: '2026-11-01', endExclusive: o.endExclusive }, coverage: null, reason: null,
    data: { amount: o.amount, basis: 'billed_month_to_date', lastDayInProgress: true, finishedThrough: o.finishedThrough, topServices: [], previousMonth: { start: '2026-10-01', endExclusive: '2026-11-01', amount: 412.3 }, ...(monthState ? { monthState } : {}) },
  }
}
const SPEND = {
  // Cost Explorer evidence (Nov 12) is later than the calendar rule (Nov 10): the freshness row shows the evidence (DAY1-D8).
  billed: billed({ amount: 123.45, endExclusive: '2026-11-13', finishedThrough: '2026-11-10', month: { state: 'month_to_date', billedThrough: '2026-11-12' } }),
  measuredZero: billed({ amount: 0, endExclusive: '2026-11-13', finishedThrough: '2026-11-10' }),
  noDataYet: billed({ amount: 0, endExclusive: '2026-11-02', finishedThrough: '2026-10-30' }),
  estimated: { state: 'available', source: 'DevControl inventory cost estimate', provenance: 'estimated', asOf: COSTS_FETCHED, coverage: null, reason: null, data: { amount: 80, basis: 'estimated_monthly_run_rate', lastDayInProgress: false } } as Spend,
  unavailable: { state: 'error', source: 'AWS Cost Explorer', provenance: null, asOf: null, coverage: null, reason: 'the Cost Explorer request failed', data: null } as unknown as Spend,
  notConnected: { state: 'unavailable', source: 'AWS Cost Explorer', provenance: null, asOf: null, coverage: null, reason: 'no AWS Cost Explorer result (no connected AWS account) and no inventory estimate', data: null } as unknown as Spend,
}
const summary = (spend: Spend): CostSummary => ({ spend, monthOverMonth: NO_MOM })

// ── 1. Header: Last scan · Last login ──

describe('header line (§F row 1, DB-D8; PR A: "· runs every 6 hours", no "Last login")', () => {
  const line = (cov: ServicesCoverage | undefined) => headerStatusLine({ coverage: cov, now: NOW })

  // PR 3d-1 (D3): the scan part is the Services page's scan line (servicesTruth scanState), word for word.
  it('finished scan, in the Services words, with the 6-hour cadence', () => {
    expect(line(COVERAGE.finished)).toBe('Last scan finished today, 6:02 PM · runs every 6 hours')
    expect(SCAN_CADENCE).toBe('every 6 hours')
  })

  it("running / failed / abandoned / none use the Services page's wording; the cadence only on schedule", () => {
    expect(line(COVERAGE.running)).toBe('Scan in progress since 8:30 PM · showing results from today, 6:02 PM · runs every 6 hours')
    expect(line(COVERAGE.failed)).toBe("Last scan: today, 7:04 PM · didn't finish")
    // A running job with no lease was abandoned: "didn't finish", never a plain finished line (R4).
    expect(line(COVERAGE.abandoned)).toBe("Last scan: today, 6:30 PM · didn't finish")
    expect(line(COVERAGE.none)).toBe('No scan has finished yet.')
  })

  it('a stale region list: no cadence (the freshness row\'s rule)', () => {
    expect(line(COVERAGE.stale)).toBe('Last scan finished today, 6:02 PM')
  })

  it('coverage loading or failed: no line; never "Last login"', () => {
    expect(line(undefined)).toBeNull()
    for (const c of Object.values(COVERAGE)) expect(line(c)).not.toMatch(/Last login/)
  })

  it('"Last scan" is the shared helper: last completed job, else the last successful scan', () => {
    expect(lastCompletedScanIso(COVERAGE.finished)).toBe(SCAN_DONE)
    // The completed job's own time wins over the account's last-successful timestamp.
    expect(lastCompletedScanIso(coverage({ last_successful_scan_at: '2026-11-10T12:00:00Z' }))).toBe(SCAN_DONE)
    expect(lastCompletedScanIso(coverage({ last_completed_scan: null, last_successful_scan_at: '2026-11-10T12:00:00Z' }))).toBe('2026-11-10T12:00:00Z')
    expect(lastCompletedScanIso(COVERAGE.none)).toBeNull()
  })

  it('Security, Infrastructure and the Dashboard read it from the one shared helper (no private copies left)', () => {
    const root = path.resolve(__dirname, '../../../..')
    for (const file of ['app/(app)/security/overview/securityModel.ts', 'app/(app)/infrastructure/overview/overviewModel.ts']) {
      const src = fs.readFileSync(path.join(root, file), 'utf8')
      expect(src).toContain("import { lastCompletedScanIso as lastCompletedIso } from '@/lib/scan-time'")
      expect(src).not.toMatch(/last_completed_scan\?\.completed_at \?\? c\.last_successful_scan_at/)
    }
    // PR 3d-1: the Dashboard reads its scan times through the Services truth module, which uses the helper.
    expect(fs.readFileSync(path.join(root, 'app/(app)/dashboard/dashboardFreshness.ts'), 'utf8')).toContain("from '../services/servicesTruth'")
    expect(fs.readFileSync(path.join(root, 'app/(app)/services/servicesTruth.ts'), 'utf8')).toContain("import { lastCompletedScanIso } from '@/lib/scan-time'")
  })
})

// ── 2. Service status (§F rows 2–7, DB-D7) ──

describe('DevControl service status mapping', () => {
  const view = (status: SystemHealth['status'] | undefined, lastUpdate = HEALTH_CHECKED) =>
    serviceStatusView(status ? { status, lastUpdate } : undefined, NOW)

  it('operational: the new caption plus "Checked <time>" from the check itself', () => {
    expect(view('operational')).toMatchObject({ state: 'operational', value: 'Operational', caption: "DevControl's API and database are responding. This is our service, not your AWS resources. · Checked today, 8:37 PM" })
  })
  it('operational without a check time: no "Checked" (never the page-load time)', () => {
    expect(view('operational', '').caption).toBe("DevControl's API and database are responding. This is our service, not your AWS resources.")
  })
  it('degraded / unavailable / checking', () => {
    expect(view('degraded')).toMatchObject({ value: 'Degraded', caption: 'Some DevControl services are slow or failing. Figures on this page may be delayed.' })
    expect(view('disrupted')).toMatchObject({ value: 'Unavailable', caption: "Can't reach DevControl's API right now. Figures on this page may be out of date." })
    expect(view(undefined)).toMatchObject({ value: 'Checking…', caption: "Checking DevControl's own service status." })
  })
})

describe('monitoring.service: Degraded only for a 500 whose database is disconnected', () => {
  afterEach(() => vi.restoreAllMocks())
  const reject = (response?: unknown, code = 'ERR_BAD_RESPONSE') =>
    vi.spyOn(axios, 'get').mockRejectedValue(Object.assign(new Error('failed'), { isAxiosError: true, code, response }))

  it('200 ok → operational', async () => {
    vi.spyOn(axios, 'get').mockResolvedValue({ status: 200, data: { status: 'ok', database: 'connected' } })
    expect((await getSystemHealth()).status).toBe('operational')
  })
  it('500 {database: "disconnected"} → degraded', async () => {
    reject({ status: 500, data: { status: 'error', database: 'disconnected' } })
    expect((await getSystemHealth()).status).toBe('degraded')
  })
  it.each([
    ['500 without a database field', { status: 500, data: { error: 'Internal Server Error' } }],
    ['503 with database disconnected', { status: 503, data: { status: 'error', database: 'disconnected' } }],
    ['502 from a proxy', { status: 502, data: '<html>Bad gateway</html>' }],
  ])('%s → disrupted', async (_, response) => {
    reject(response)
    expect((await getSystemHealth()).status).toBe('disrupted')
  })
  it('timeout / network error → disrupted', async () => {
    reject(undefined, 'ECONNABORTED')
    expect((await getSystemHealth()).status).toBe('disrupted')
  })
})

// ── 3. Data freshness (§F row 9, DAY1-D8 (replaces DB-D6), DB-D9/D10) ──

describe('data freshness segments', () => {
  const ALL: Parameters<typeof dataFreshnessSegments>[0] = { costSummary: summary(SPEND.billed), costSummaryError: false, coverage: COVERAGE.finished, cloudwatchCapturedAt: Date.parse(CLOUDWATCH_CAPTURED), serviceCheckedAt: HEALTH_CHECKED, now: NOW }
  const seg = (o: Partial<typeof ALL> = {}) => dataFreshnessSegments({ ...ALL, ...o })
  const keys = (o: Partial<typeof ALL> = {}) => seg(o).map((s) => s.key)

  it('every source: the four segments of the mock, each from real data', () => {
    expect(seg().map((s) => `${s.label}: ${s.text}`)).toEqual([
      'Costs: AWS Cost Explorer, billed through Nov 12 · refreshed today, 6:05 PM',
      'Resources and security: last scan finished today, 6:02 PM · every 6 hours',
      'Alerts: CloudWatch · checked today, 8:36 PM',
      'DevControl service: checked today, 8:37 PM',
    ])
  })

  it('costs, alerts and the service carry no cadence; only the scan does', () => {
    const [costs, resources, alerts, service] = seg()
    for (const s of [costs, alerts, service]) expect(s.text).not.toMatch(/every|hourly|daily|hours/)
    expect(resources.text).toContain(SCAN_CADENCE)
  })

  it('"every 6 hours" is omitted when coverage is stale, the last attempt failed, or it was abandoned', () => {
    for (const cov of [COVERAGE.stale, COVERAGE.failed, COVERAGE.abandoned]) {
      expect(seg({ coverage: cov })[1]).toEqual({ key: 'resources', label: 'Resources and security', text: 'last scan finished today, 6:02 PM' })
    }
    expect(seg({ coverage: COVERAGE.running })[1].text).toBe('last scan finished today, 6:02 PM · every 6 hours')
  })

  it('costs: only billed Cost Explorer spend; omitted for an estimate, an error, a failed request or no time', () => {
    expect(keys({ costSummary: summary(SPEND.estimated) })).not.toContain('costs')
    expect(keys({ costSummary: summary(SPEND.unavailable) })).not.toContain('costs')
    expect(keys({ costSummary: summary(SPEND.notConnected) })).not.toContain('costs')
    expect(keys({ costSummary: undefined, costSummaryError: true })).not.toContain('costs')
    // Neither billedThrough evidence nor a Cost Explorer read time: no segment.
    expect(keys({ costSummary: summary(billed({ amount: 1, endExclusive: '2026-11-13', finishedThrough: '2026-11-10', asOf: null, month: { state: 'month_to_date', billedThrough: null } })) })).not.toContain('costs')
    expect(keys({ costSummary: summary(billed({ amount: 1, endExclusive: '2026-11-13', finishedThrough: '2026-11-10', asOf: null })) })).not.toContain('costs')
    // No Cost Explorer read time: the row keeps its format without "refreshed".
    expect(seg({ costSummary: summary(billed({ amount: 1, endExclusive: '2026-11-13', finishedThrough: '2026-11-10', asOf: null, month: { state: 'month_to_date', billedThrough: '2026-11-12' } })) })[0].text).toBe('AWS Cost Explorer, billed through Nov 12')
  })

  it('DAY1-D8: "billed through" is Cost Explorer evidence, never the calendar finishedThrough', () => {
    const text = (spend: Spend) => seg({ costSummary: summary(spend) })[0].text
    // Evidence Nov 12, calendar Nov 10.
    expect(text(SPEND.billed)).toBe('AWS Cost Explorer, billed through Nov 12 · refreshed today, 6:05 PM')
    // Nov 1, nothing reported yet: the calendar day (Oct 30) is another month's.
    expect(text(billed({ amount: 0, endExclusive: '2026-11-02', finishedThrough: '2026-10-30', month: { state: 'no_billed_days_yet', billedThrough: null } })))
      .toBe('AWS Cost Explorer, no billed days yet this month · refreshed today, 6:05 PM')
    // Evidence outside the current period is not shown.
    expect(text(billed({ amount: 0, endExclusive: '2026-11-02', finishedThrough: '2026-10-30', month: { state: 'no_billed_days_yet', billedThrough: '2026-10-31' } })))
      .toBe('AWS Cost Explorer, no billed days yet this month · refreshed today, 6:05 PM')
  })

  // F-1 (founder 2026-11-15): "no billed days yet this month" only in the month
  // state no_billed_days_yet. Evidence missing for any other reason leaves the
  // "billed through" part out, as on the Services tile.
  describe('F-1: missing evidence is not "no billed days yet"', () => {
    const text = (spend: Spend) => seg({ costSummary: summary(spend) })[0].text

    it('the daily request failed: month to date with line items, no billedThrough → no "billed through" part', () => {
      expect(text(billed({ amount: 123.45, endExclusive: '2026-11-13', finishedThrough: '2026-11-10', month: { state: 'month_to_date', billedThrough: null } })))
        .toBe('AWS Cost Explorer · refreshed today, 6:05 PM')
    })

    it('an older backend during a rolling deploy (no month state) → no part, even for a day-1-shaped response', () => {
      expect(text(billed({ amount: 123.45, endExclusive: '2026-11-13', finishedThrough: '2026-11-10' })))
        .toBe('AWS Cost Explorer · refreshed today, 6:05 PM')
      // Nov 1, $0, one-day period: the frontend's legacy inference would call this
      // "no billed days yet", but only the backend's month state may say so here.
      expect(text(billed({ amount: 0, endExclusive: '2026-11-02', finishedThrough: '2026-10-30' })))
        .toBe('AWS Cost Explorer · refreshed today, 6:05 PM')
    })

    it('a stale daily cache: charges reported (latest days updating) but the daily trend has no day of this month → no part', () => {
      // Nothing in the period at all.
      expect(text(billed({ amount: 13.3, endExclusive: '2026-11-02', finishedThrough: '2026-10-30', month: { state: 'latest_days_updating', billedThrough: null } })))
        .toBe('AWS Cost Explorer · refreshed today, 6:05 PM')
      // Its last billed day is still the previous month's.
      expect(text(billed({ amount: 13.3, endExclusive: '2026-11-03', finishedThrough: '2026-10-31', month: { state: 'latest_days_updating', billedThrough: '2026-10-31' } })))
        .toBe('AWS Cost Explorer · refreshed today, 6:05 PM')
    })

    it('without a read time either, there is still no segment', () => {
      expect(keys({ costSummary: summary(billed({ amount: 13.3, endExclusive: '2026-11-02', finishedThrough: '2026-10-30', asOf: null, month: { state: 'latest_days_updating', billedThrough: null } })) })).not.toContain('costs')
    })
  })

  it('resources: omitted while coverage loads or failed, and when no scan has finished', () => {
    expect(keys({ coverage: undefined })).not.toContain('resources')
    expect(keys({ coverage: COVERAGE.none })).not.toContain('resources')
  })

  it('alerts: omitted until Resource checks has loaded (DB-D9); service: omitted until a check returned', () => {
    expect(keys({ cloudwatchCapturedAt: null })).toEqual(['costs', 'resources', 'service'])
    expect(keys({ serviceCheckedAt: undefined })).toEqual(['costs', 'resources', 'alerts'])
  })

  it('nothing with a source: no segments', () => {
    expect(seg({ costSummary: undefined, costSummaryError: true, coverage: undefined, cloudwatchCapturedAt: null, serviceCheckedAt: undefined })).toEqual([])
  })
})

// ── 5. Ceiling wording (DB-D13: the weekly email's describeCeilings) ──

describe('per-type ceiling wording', () => {
  const fmt = (n: number) => `$${n.toFixed(2)}`
  it('with an estimate: one "Plus up to" line per type, S3 then DynamoDB; DynamoDB never called S3', () => {
    expect(describeCeilings({ DynamoDB: 0.02, S3: 0.01 }, fmt, 'month')).toEqual([
      'Plus up to $0.01/month if S3 data qualifies for Standard-IA (upper bound, not included above)',
      'Plus up to $0.02/month if DynamoDB provisioned capacity were cut to its observed peak (upper bound, not included above)',
    ])
  })
  it('without an estimate: "Up to … (upper bound)" per type', () => {
    expect(describeCeilingsWithoutEstimate({ DynamoDB: 0.02 }, fmt, 'month')).toEqual(['Up to $0.02/month if DynamoDB provisioned capacity were cut to its observed peak (upper bound)'])
    expect(describeCeilingsWithoutEstimate({ S3: 0 }, fmt, 'month')).toEqual([])
  })
  it('the Cost Optimization page default (/mo) is unchanged', () => {
    expect(describeCeilings({ S3: 1 }, fmt)).toEqual(['Plus up to $1.00/mo if S3 data qualifies for Standard-IA (upper bound, not included above)'])
  })
})

// ── Full page ──

const health = {
  ok: () => vi.spyOn(axios, 'get').mockResolvedValue({ status: 200, data: { status: 'ok', database: 'connected' } }),
  dbDown: () => vi.spyOn(axios, 'get').mockRejectedValue(Object.assign(new Error('500'), { isAxiosError: true, response: { status: 500, data: { status: 'error', database: 'disconnected' } } })),
  unreachable: () => vi.spyOn(axios, 'get').mockRejectedValue(Object.assign(new Error('timeout'), { isAxiosError: true, code: 'ECONNABORTED' })),
  checking: () => vi.spyOn(axios, 'get').mockImplementation(() => new Promise(() => {})),
}

const component = (label: string, score: number, status: 'good' | 'warning' | 'risk') =>
  ({ score, label, detail: '', severity: 'healthy', delta: null, status, ready: true, state: 'available', reason: null })
const INTELLIGENCE = {
  system_score: 71, status: 'Stable', composite_state: 'available', composite_reason: null, computed_at: '2026-11-12T23:00:00Z', top_action: null, top_drivers: [],
  components: { cost: component('Cost Efficiency', 96, 'good'), security: component('Security Posture', 57, 'risk'), observability: component('Observability', 60, 'warning') },
}
const rec = (id: string, resourceType: string, potentialSavings: number, basis: string | null) => ({
  id, resourceType, resourceId: id, resourceName: id, potentialSavings, severity: 'LOW', status: 'ACTIVE', metadata: basis ? { savings_basis: basis } : {}, title: id, description: '', createdAt: '2026-11-12T00:00:00Z',
})
const stats = (total: number, active: number, byType: Record<string, number>, ceilingByType: Record<string, number>) => ({
  totalPotentialSavings: total, activeRecommendations: active, totalRecommendations: active, potentialSavingsByResourceType: byType,
  potentialSavingsCeilingByResourceType: ceilingByType, potentialSavingsCeiling: Object.values(ceilingByType).reduce((a, b) => a + b, 0),
})

let client: QueryClient
function setup(o: { recs?: unknown[]; stats?: unknown; spend?: Spend; coverage?: ServicesCoverage; connected?: boolean; user?: Record<string, unknown>; me?: Record<string, unknown> | 'fail' } = {}) {
  authState.user = o.user ?? { id: 'u', lastLoginAt: CURRENT_LOGIN, previousLoginAt: PREVIOUS_LOGIN }
  // The Dashboard's own /me request; by default it answers with the same user as the auth store.
  if (o.me === 'fail') vi.spyOn(authService, 'getCurrentUser').mockRejectedValue(new Error('HTTP 503'))
  else vi.spyOn(authService, 'getCurrentUser').mockResolvedValue((o.me ?? authState.user) as never)
  vi.spyOn(platformStatsService, 'getDashboardStats').mockResolvedValue({ totalServices: 3, servicesChange: 0, activeDeployments: 1, deploymentsChange: 0, monthlyAwsCost: 123.45, costChange: 0, totalTeams: 1, teamsChange: 0, costSource: 'actual' } as never)
  vi.spyOn(platformStatsService, 'getCostSummary').mockResolvedValue(summary(o.spend ?? SPEND.billed) as never)
  vi.spyOn(costRecommendationsService, 'getAll').mockResolvedValue((o.recs ?? [rec('ebs1', 'EBS', 5.17, 'estimated:x')]) as never)
  vi.spyOn(costRecommendationsService, 'getStats').mockResolvedValue((o.stats ?? stats(5.17, 1, { EBS: 5.17 }, {})) as never)
  vi.spyOn(costRecommendationsService, 'getAnalysisRuns').mockResolvedValue([{ status: 'completed', completed_at: '2026-11-12T23:03:00Z', error_message: null, created_at: '2026-11-12T23:00:00Z' }] as never)
  vi.spyOn(awsResourcesService, 'getDiscoveryJobs').mockResolvedValue([] as never)
  vi.spyOn(accountSecurityFindingsService, 'getStats').mockResolvedValue({ bySeverity: { critical: 0, high: 1, medium: 2, low: 0 } } as never)
  vi.spyOn(accountSecurityFindingsService, 'getActive').mockResolvedValue([] as never)
  vi.spyOn(costRecommendationsService, 'getOptimizationRules').mockResolvedValue({ rules: [], summary: { totalRules: 1, implementedCount: 1, plannedCount: 0, services: [] } } as never)
  vi.spyOn(awsResourcesService, 'getStats').mockResolvedValue({ compliance_stats: null } as never)
  vi.spyOn(awsServicesService, 'getCoverage').mockResolvedValue(o.coverage ?? COVERAGE.finished)
  vi.spyOn(aiSummaryService, 'getSummary').mockResolvedValue({ topRisk: null, topRiskStatus: 'none_identified' } as never)
  vi.spyOn(activityFeedService, 'getActivity').mockResolvedValue([] as never)
  vi.spyOn(soc2Service, 'getReadiness').mockResolvedValue([] as never)
  vi.spyOn(complianceFrameworksService, 'getFrameworks').mockResolvedValue([] as never)
  vi.spyOn(systemIntelligenceService, 'getIntelligence').mockResolvedValue(INTELLIGENCE as never)
  const connected = o.connected ?? true
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    const u = String(url)
    if (u.includes('/api/aws/accounts')) return { ok: true, json: async () => (connected ? { data: [{ id: 'acct', status: 'active' }], connection: { state: 'connected' } } : { data: [], connection: { state: 'not_connected' } }) }
    if (u.includes('/api/cloudwatch/metrics')) {
      return { ok: true, json: async () => ({ success: true, data: {
        healthSummary: { total: 1, healthy: 1, degraded: 0, critical: 0, down: 0, monitored: 1 }, systemStatus: 'healthy',
        services: [{ resourceId: 'i-0abc', name: 'i-0abc', description: '', resourceType: 'ec2', status: 'healthy', uptime: 100, responseTimeMs: null, errorRate: null, critical: false, monitored: true }],
        pagination: { shown: 1, total: 1, hasMore: false, cursor: null }, capturedAt: CLOUDWATCH_CAPTURED,
      } }) }
    }
    return { ok: true, json: async () => ({ data: [] }) }
  }))
}

beforeEach(() => {
  localStorage.clear()
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW)
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

// Whole-page renders: under a loaded machine one can exceed the 5 s default.
vi.setConfig({ testTimeout: 15_000 })

const renderDashboard = () => render(<QueryClientProvider client={client}><DashboardPage /></QueryClientProvider>)
const kpi = (href: string) => screen.getAllByTestId('kpi-card').find((c) => c.querySelector(`a[href="${href}"]`)) as HTMLElement
const serviceLine = () => screen.getByTestId('freshness-service')
async function settled(o: { checking?: boolean } = {}) {
  await waitFor(() => {
    expect(within(kpi('/infrastructure').querySelector('.text-kpi') as HTMLElement).getByText(/^\d+$/)).toBeInTheDocument()
    expect(screen.getByTestId('across-monitoring-status').textContent).not.toMatch(/Loading…/)
    if (!o.checking) expect(serviceLine().textContent).not.toMatch(/Checking/)
  }, { timeout: 4000 })
  await act(async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0)) })
}

describe('page: the DevControl service status line (PR A: moved from its card into Data freshness)', () => {
  it.each([
    ['200 ok', health.ok, 'Operational · Checked today, 8:37 PM', false],
    ['500 database disconnected', health.dbDown, 'Degraded · Checked today, 8:37 PM', false],
    ['timeout', health.unreachable, 'Unavailable · Checked today, 8:37 PM', false],
    ['still checking', health.checking, 'Checking…', true],
  ] as const)('%s → "%s"; no card, no service-status link', async (_, mock, value, checking) => {
    setup()
    mock()
    renderDashboard()
    await settled({ checking })
    expect(serviceLine().textContent).toBe(`DevControl service: ${value}`)
    expect(screen.queryByTestId('system-health-card')).toBeNull()
    expect(serviceLine().querySelector('a, svg')).toBeNull()
    // The footer's Status link is the only /status link on the page.
    expect([...document.querySelectorAll('a[href="/status"]')].every((a) => a.closest('[data-testid="dashboard-footer"]'))).toBe(true)
    expect(document.body.textContent).not.toMatch(/System Health|Open DevControl status|Not responding/)
  })
})

describe('page: header', () => {
  it('shows the last scan with its schedule; no "Last login"', async () => {
    setup()
    health.ok()
    renderDashboard()
    await settled()
    expect(screen.getByTestId('dashboard-header-status').textContent).toBe('Last scan finished today, 6:02 PM · runs every 6 hours')
    expect(document.body.textContent).not.toContain('Last login')
    expect(document.body.textContent).not.toContain('8:30 PM')
  })

  it('the workspace name, never "your organization"', async () => {
    setup()
    health.ok()
    renderDashboard()
    await settled()
    expect(screen.getByTestId('dashboard-workspace').textContent).toBe('Acme Labs')
    expect(document.body.textContent).not.toMatch(/your organization/i)
  })
})

describe('page: no /me request (PR A: "Last login" removed)', () => {
  it('the Dashboard never asks /me, on first load or on return', async () => {
    setup({ me: { id: 'u', lastLoginAt: CURRENT_LOGIN, previousLoginAt: PREVIOUS_LOGIN } })
    health.ok()
    const first = renderDashboard()
    await settled()
    first.unmount()
    renderDashboard()
    await settled()
    expect(authService.getCurrentUser).not.toHaveBeenCalled()
    expect(client.getQueryCache().findAll({ queryKey: ['dashboard-me'] })).toHaveLength(0)
  })
})

describe('page: data freshness row', () => {
  it('replaces the old note; one segment per source, the service line with its status', async () => {
    setup()
    health.ok()
    renderDashboard()
    await settled()
    expect(document.body.textContent).not.toContain('Each data source refreshes on its own schedule.')
    const row = screen.getByTestId('data-freshness')
    expect(row.className).toContain('text-meta')
    expect(within(row).getByText('Data freshness')).toBeInTheDocument()
    expect(['costs', 'resources', 'alerts', 'service'].map((k) => within(row).getByTestId(`freshness-${k}`).textContent)).toEqual([
      'Costs: AWS Cost Explorer, billed through Nov 12 · refreshed today, 6:05 PM',
      'Resources and security: last scan finished today, 6:02 PM · every 6 hours',
      'Alerts: CloudWatch · checked today, 8:36 PM',
      'DevControl service: Operational · Checked today, 8:37 PM',
    ])
  })
  it('stale coverage: no cadence; estimated spend: no Costs segment', async () => {
    setup({ coverage: COVERAGE.stale, spend: SPEND.estimated })
    health.ok()
    renderDashboard()
    await settled()
    expect(screen.queryByTestId('freshness-costs')).toBeNull()
    expect(screen.getByTestId('freshness-resources').textContent).toBe('Resources and security: last scan finished today, 6:02 PM')
  })
})

describe('page: the one opportunity card (F9, F10, DB-D13; PR A)', () => {
  const figure = () => screen.getByTestId('cost-opportunity-figure')

  it('an estimate is green; the card picks one group; no ceiling lines, annual figure or totals header', async () => {
    setup({
      recs: [rec('ebs1', 'EBS', 5.17, 'estimated:x'), rec('s31', 'S3', 0.01, 'ceiling:s3'), rec('ddb1', 'DynamoDB', 0.02, 'ceiling:ddb')],
      stats: stats(5.17, 3, { EBS: 5.17 }, { S3: 0.01, DynamoDB: 0.02 }),
    })
    health.ok()
    renderDashboard()
    await settled()
    await waitFor(() => expect(figure().textContent).toBe('$5.17/mo'))
    // Final round: the mock's near-black figure (#0F172A, text-ink) for an estimate too; no inline tone.
    expect(figure().className.split(/\s+/)).toContain('text-ink')
    expect(figure().style.color).toBe('')
    expect(screen.getAllByTestId('cost-opportunity-card')).toHaveLength(1)
    for (const gone of ['savings-summary', 'savings-annual', 'savings-ceiling-line']) expect(screen.queryByTestId(gone)).toBeNull()
    expect(document.body.textContent).not.toMatch(/\$62\.04|S3 lifecycle|Estimated savings:/)
  })

  it('an upper bound only is neutral "Up to $X/mo" with its own "Upper bound" tag; a DynamoDB ceiling is never called S3', async () => {
    setup({ recs: [rec('ddb1', 'DynamoDB', 0.02, 'ceiling:ddb')], stats: stats(0, 1, {}, { DynamoDB: 0.02 }) })
    health.ok()
    renderDashboard()
    await settled()
    await waitFor(() => expect(figure().textContent).toBe('Up to $0.02/mo'))
    expect(screen.getByTestId('cost-opportunity-upper-bound').textContent).toBe('Upper bound')
    // The same near-black as an estimate: the purple "Upper bound" tag carries the difference.
    expect(figure().className.split(/\s+/)).toContain('text-ink')
    expect(figure().style.color).toBe('')
    expect(screen.getByTestId('cost-opportunity-card').textContent).not.toMatch(/S3/)
  })

  it('RI-only (no basis) is neutral "No dollar estimate", never --text-success', async () => {
    setup({ recs: [rec('ri1', 'EC2', 0, null)], stats: stats(0, 1, {}, {}) })
    health.ok()
    renderDashboard()
    await settled()
    await waitFor(() => expect(figure().textContent).toBe('No dollar estimate'))
    expect(figure().className.split(/\s+/)).toContain('text-ink-muted')
    expect(figure().outerHTML).not.toMatch(/success/)
  })

  it('"Never show $0" sweep (DB-1/DB-2): stored-0 ceilings and 0 estimate totals are no dollar figure; the section shows no money zero', async () => {
    for (const recs of [[rec('ebs0', 'EBS', 0, 'estimated:x')], [rec('s3-small', 'S3', 0, 'ceiling: s3')], [rec('ri1', 'EC2', 0, null)]]) {
      setup({ recs, stats: stats(0, 1, { EBS: 0, EC2: 0 }, { S3: 0 }) })
      health.ok()
      const { unmount } = renderDashboard()
      await settled()
      await waitFor(() => expect(figure().textContent).toBe('No dollar estimate'))
      expectNoMoneyZero(screen.getByTestId('cost-opportunities').textContent)
      unmount()
      vi.restoreAllMocks()
      vi.spyOn(console, 'error').mockImplementation(() => {})
      client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    }
  })
})

describe('page: the recommended action banner on a phone', () => {
  it('the link is the mock\'s filled button, at least 44 px tall at every width (match-mock)', async () => {
    setup()
    health.ok()
    renderDashboard()
    await settled()
    const cta = await screen.findByTestId('recommended-action-cta')
    const classes = cta.className.split(/\s+/)
    for (const c of ['min-h-11', 'whitespace-nowrap', 'inline-flex', 'items-center', 'bg-violet-600', 'text-white']) expect(classes).toContain(c)
    expect(classes.filter((c) => /min-h-0/.test(c))).toEqual([])
    // The fixture has no open finding: the EBS recommendation is the item.
    expect(cta.textContent).toBe('Review recommendation →')
    expect(screen.queryByTestId('recommended-action-savings')).toBeNull()
  })
})

describe('page: the posture breakdown, and what else is on the page', () => {
  it('the posture tile has no component caption; each component score is in its breakdown', async () => {
    setup()
    health.ok()
    renderDashboard()
    await settled()
    expect(kpi('/infrastructure').textContent).not.toMatch(/Composite ·/)
    expect(within(kpi('/infrastructure')).getByText('71')).toBeInTheDocument()
    for (const [key, score] of [['cost', '96'], ['security', '57'], ['observability', '60']]) {
      // match-mock fix round item 12: the plain value on the right, no "/100".
      expect(screen.getByTestId(`posture-breakdown-${key}`).lastElementChild!.textContent).toBe(score)
      expect(screen.getByTestId(`posture-breakdown-${key}`).textContent).not.toContain('/100')
    }
  })

  it('every section of the new layout and its links are there', async () => {
    setup()
    health.ok()
    renderDashboard()
    await settled()
    expect(screen.getAllByTestId('kpi-card').map((c) => within(c).getByTestId('kpi-title').textContent)).toEqual(['Month-to-date spend', 'Security posture', 'Infrastructure posture'])
    for (const id of ['recommended-action', 'cost-opportunities', 'evidence-row', 'security-findings', 'across-devcontrol', 'scan-coverage', 'data-freshness', 'dashboard-footer']) expect(screen.getByTestId(id)).toBeInTheDocument()
    for (const id of ['top-risk-card', 'system-health-card', 'posture-section', 'resource-checks-section', 'engineering-health-card']) expect(screen.queryByTestId(id)).toBeNull()
    for (const text of ['Cost-saving opportunities', 'DORA metrics', 'Recent activity', 'Across DevControl']) expect(screen.getAllByText(text).length).toBeGreaterThan(0)
    for (const href of ['/costs', '/security', '/infrastructure', '/cost-optimization', '/app/dora-metrics', '/admin/monitoring', '/compliance/frameworks']) expect(document.querySelector(`a[href="${href}"]`)).not.toBeNull()
  })
})

describe('regression: the four spend states are unchanged (PR-MONEY owns them)', () => {
  it.each(['measuredZero', 'noDataYet', 'unavailable'] as const)('%s: the card face is exactly computeDashboardSpendCard', async (name) => {
    const expected = computeDashboardSpendCard({ costSummary: summary(SPEND[name]), isLoading: false, isError: false })
    setup({ spend: SPEND[name] })
    health.ok()
    renderDashboard()
    await settled()
    const card = kpi('/costs')
    // PR A: the tile title is the label in sentence case.
    expect(within(card).getByTestId('kpi-title').textContent).toBe(expected.label === 'Month-to-Date Spend' ? 'Month-to-date spend' : expected.label)
    expect(within(card).getByText(expected.value)).toBeInTheDocument()
    expect(card.textContent).toContain(expected.caption!)
    if (expected.previousMonth) expect(within(card).getByTestId('kpi-secondary-caption').textContent).toBe(expected.previousMonth)
    else expect(within(card).queryByTestId('kpi-secondary-caption')).toBeNull()
  })

  it('the three connected faces stay distinct, and measured $0 is never "—"', () => {
    const face = (s: Spend) => { const c = computeDashboardSpendCard({ costSummary: summary(s), isLoading: false, isError: false }); return `${c.value} | ${c.caption}` }
    expect(face(SPEND.measuredZero)).toBe('$0.00 | Nov 1–12 (UTC) · AWS Cost Explorer · today still billing')
    expect(face(SPEND.noDataYet)).toBe('— | Nov 1 (UTC) · AWS Cost Explorer · no billed days yet this month')
    expect(face(SPEND.unavailable)).toBe('— | Could not be retrieved')
    expect(new Set([face(SPEND.measuredZero), face(SPEND.noDataYet), face(SPEND.unavailable), face(SPEND.notConnected)]).size).toBe(4)
  })

  it('not connected: no KPI row, no header line, no freshness row', async () => {
    setup({ connected: false })
    health.ok()
    renderDashboard()
    await waitFor(() => expect(screen.getAllByTestId('preview-card').length).toBeGreaterThan(0))
    await act(async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0)) })
    expect(screen.queryByTestId('kpi-row')).toBeNull()
    expect(screen.queryByTestId('data-freshness')).toBeNull()
    expect(screen.queryByTestId('dashboard-header-status')).toBeNull()
  })
})

// ── PR-ICONS-b at page level (mock §2, §7, §8; data freshness block) ──

describe('the stats mapper (the weekly email counts)', () => {
  it('the stats request maps the counts, and leaves them null when the backend omits them (never 0)', async () => {
    vi.spyOn(api, 'get').mockResolvedValueOnce({ data: { success: true, data: { total_recommendations: 3, active_recommendations: 3, total_potential_savings: 5.17, estimated_findings: 1, unestimated_findings: 2 } } })
    expect(await costRecommendationsService.getStats()).toMatchObject({ estimatedFindings: 1, unestimatedFindings: 2 })
    vi.spyOn(api, 'get').mockResolvedValueOnce({ data: { success: true, data: { total_recommendations: 3, active_recommendations: 3, total_potential_savings: 5.17 } } })
    expect(await costRecommendationsService.getStats()).toMatchObject({ estimatedFindings: null, unestimatedFindings: null })
    vi.spyOn(api, 'get').mockResolvedValueOnce({ data: { success: true, data: { estimated_findings: '1', unestimated_findings: -1 } } })
    expect(await costRecommendationsService.getStats()).toMatchObject({ estimatedFindings: null, unestimatedFindings: null })
  })
})

describe('PR-ICONS-b page: data freshness block', () => {
  it('a light card: border and surface background, the mock\'s grey "DATA FRESHNESS" eyebrow, items in the secondary text colour; same segments; the service line\'s status dot', async () => {
    setup()
    health.ok()
    renderDashboard()
    await settled()
    const row = screen.getByTestId('data-freshness')
    // Launch fix 4: a full-width card like its neighbours (rounded-2xl).
    for (const cls of ['rounded-2xl', 'border', 'border-border', 'bg-[var(--surface-2)]', 'text-meta']) expect(row.className.split(/\s+/)).toContain(cls)
    expect(row.className).not.toContain('text-ink-muted')
    const label = screen.getByTestId('data-freshness-label')
    expect(label.textContent).toBe('Data freshness')
    // match-mock fix round item 5: 11 px, 600, letter-spaced, uppercase, #64748B (slate-500).
    expect(label.className.split(/\s+/)).toEqual(expect.arrayContaining(['text-[11px]', 'font-semibold', 'uppercase', 'tracking-[0.06em]', 'text-slate-500']))
    const list = row.querySelector('ul')!
    expect(list.style.color).toBe('var(--text-secondary)')
    expect(list.className).not.toMatch(/text-ink-muted/)
    expect([...list.querySelectorAll('li')].map((li) => li.textContent)).toEqual([
      'Costs: AWS Cost Explorer, billed through Nov 12 · refreshed today, 6:05 PM',
      'Resources and security: last scan finished today, 6:02 PM · every 6 hours',
      'Alerts: CloudWatch · checked today, 8:36 PM',
      'DevControl service: Operational · Checked today, 8:37 PM',
    ])
    expect(row.querySelector('svg')).toBeNull()
    // Item 6: the green dot before the operational service line (no other line has one).
    const dots = row.querySelectorAll('[data-testid="freshness-service-dot"]')
    expect(dots).toHaveLength(1)
    expect(dots[0].closest('li')!.getAttribute('data-testid')).toBe('freshness-service')
    expect(dots[0].className.split(/\s+/)).toEqual(expect.arrayContaining(['bg-green-600', 'rounded-full']))
  })
})
