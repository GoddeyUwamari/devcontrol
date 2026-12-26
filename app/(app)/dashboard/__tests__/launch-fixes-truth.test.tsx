/**
 * Dashboard launch fixes, part 2 (truth items 1–3; founder rulings Dec 3):
 * focused behaviour tests for the dashboard's own helpers and cards. The page
 * wiring (plan gate, request, detector off) is in dashboard-top-sections.test.tsx.
 *
 * 1. The posture tile's Cost row says "anomaly detection on" only when the
 *    live detector checks the connected account; otherwise its true sentence.
 * 2. Alert coverage keeps its 100 but names its scope and count; the scan
 *    coverage Alerts row states what is measured and what isn't, never
 *    "Alert Coverage 100/100 · Partial".
 * 3. The Anomalies row and freshness line from the existing anomalies list.
 */
import { describe, it, expect } from 'vitest'
import { render, screen, within } from '@testing-library/react'
import { ScanCoverageCard } from '@/components/dashboard/scan-coverage-card'
import { DataFreshnessCard } from '@/components/dashboard/data-freshness-card'
import { formatLocalWhen } from '@/lib/utils/localTime'
import type { SystemIntelligenceResult } from '@/lib/services/system-intelligence.service'
import { ACCOUNT_A, ACCOUNT_B, coverage, list, mainDays, run } from '../../anomalies/__tests__/anomalies-fixtures'
import { anomalyCoverage, ANOMALIES_NOT_ON_PLAN_LINE, type AnomalyPlan } from '../anomalyCoverage'
import { dataFreshnessSegments } from '../dashboardFreshness'
import { postureBreakdownLabel } from '../postureBreakdown'
import { scanCoverageRows } from '../scanCoverage'

type Components = SystemIntelligenceResult['components']
const BASIS = 'Based on AWS Cost Explorer billed spend for the last 30 days.'
const ALERT_REASON = 'Measures EC2 alert coverage only (1 of 1 in-scope resources covered); monitoring coverage, signal freshness, response setup, and ALB/Lambda alert coverage are not supported yet.'
const NOT_MEASURED = ['monitoring coverage', 'signal freshness', 'response setup', 'ALB/Lambda alert coverage']

const base = { label: '', detail: '', severity: 'healthy', delta: null, status: 'good', ready: true } as const
function components(p: { cost?: Partial<Components['cost']>; observability?: Partial<Components['observability']> } = {}): Components {
  return {
    cost: { ...base, score: 75, state: 'available', reason: null, ...p.cost } as Components['cost'],
    security: { ...base, score: 88, state: 'available', reason: null } as Components['security'],
    observability: { ...base, score: 100, state: 'partial', reason: ALERT_REASON, measured: { types: ['EC2'], covered: 1, inScope: 1, notMeasured: NOT_MEASURED }, ...p.observability } as Components['observability'],
  }
}

describe('item 1: the Cost row follows the live detector', () => {
  it('detector on: "Cost · anomaly detection on"', () => {
    expect(postureBreakdownLabel('cost', components({ cost: { anomalyDetection: 'on' } }))).toBe('Cost · anomaly detection on')
  })

  it('detector off: the true sentence, as before ("anomaly checks not yet active")', () => {
    const c = components({ cost: { anomalyDetection: 'off', state: 'partial', reason: `${BASIS} Anomaly checks not yet active.` } })
    expect(postureBreakdownLabel('cost', c)).toBe('Cost · anomaly checks not yet active')
  })

  it('on but not run / collecting / unreadable: each says so, never "on"', () => {
    const cases: Array<[NonNullable<Components['cost']['anomalyDetection']>, string, string]> = [
      ['not_run', "Anomaly checks haven't run yet.", "Cost · anomaly checks haven't run yet"],
      ['collecting', 'Anomaly checks are collecting history.', 'Cost · anomaly checks collecting history'],
      ['unknown', "Anomaly check status couldn't be read.", 'Cost · anomaly check status unavailable'],
    ]
    for (const [anomalyDetection, sentence, label] of cases) {
      expect(postureBreakdownLabel('cost', components({ cost: { anomalyDetection, state: 'partial', reason: `${BASIS} ${sentence}` } }))).toBe(label)
    }
  })

  it('below the plan (review finding): "Cost · anomaly detection not on your plan", as the Anomalies row; never "on", no upsell', () => {
    const c = components({ cost: { anomalyDetection: 'not_on_plan', state: 'partial', reason: `${BASIS} Anomaly detection is not on your plan.` } })
    const label = postureBreakdownLabel('cost', c)
    expect(label).toBe('Cost · anomaly detection not on your plan')
    expect(label).not.toMatch(/anomaly detection on$|upgrade|plans/i)
  })

  it('no cost score: the plain label (no caption over "Insufficient data")', () => {
    expect(postureBreakdownLabel('cost', components({ cost: { score: null, ready: true, anomalyDetection: 'on', insufficientData: true } }))).toBe('Cost')
  })

  it('no weights on the rows (as live)', () => {
    const c = components({ cost: { anomalyDetection: 'on' } })
    for (const key of ['cost', 'security', 'observability'] as const) expect(postureBreakdownLabel(key, c)).not.toMatch(/%/)
  })
})

describe('item 2: alert coverage names its scope and count; the 100 stays', () => {
  it('posture row: "Alert coverage · EC2 alarms, 1 of 1 resource"', () => {
    expect(postureBreakdownLabel('observability', components())).toBe('Alert coverage · EC2 alarms, 1 of 1 resource')
  })

  it('EC2 and RDS: "EC2/RDS alarms, 3 of 5 resources"', () => {
    const c = components({ observability: { score: 60, measured: { types: ['EC2', 'RDS'], covered: 3, inScope: 5, notMeasured: NOT_MEASURED } } })
    expect(postureBreakdownLabel('observability', c)).toBe('Alert coverage · EC2/RDS alarms, 3 of 5 resources')
  })

  it('no measured numbers (an older backend) or no score: the plain label', () => {
    expect(postureBreakdownLabel('observability', components({ observability: { measured: undefined } }))).toBe('Alert coverage')
    expect(postureBreakdownLabel('observability', components({ observability: { score: null, ready: false, state: 'unavailable' } }))).toBe('Alert coverage')
  })

  const alertsRow = (c: Components) =>
    scanCoverageRows({ coverage: undefined, securityReason: null, resourceScanCompleted: true, resourceComplianceError: false, costSource: null, intelligence: { loading: false, components: c } })
      .find((r) => r.key === 'alerts')!

  it('scan coverage Alerts row: what is measured and what is not, in the code\'s terms; no "100/100 · Partial"', () => {
    const row = alertsRow(components())
    expect(row.status).toBe('partial')
    expect(row.lines).toEqual([
      "EC2 alarms only: 1 of 1 in-scope resource covered. Monitoring coverage, signal freshness, response setup and ALB/Lambda alert coverage aren't measured yet.",
    ])
    expect(row.lines.join(' ')).not.toMatch(/100\/100|Partial|resource types/)
  })

  it('without measured numbers: the backend\'s own reason alone; without a score: as before', () => {
    expect(alertsRow(components({ observability: { measured: undefined } })).lines).toEqual([ALERT_REASON])
    const unscored = alertsRow(components({ observability: { score: null, ready: false, state: 'unavailable', reason: 'no EC2 or RDS resources are in scope', measured: undefined } }))
    expect(unscored).toMatchObject({ status: 'not_checked', lines: ['Alert Coverage: Not yet available', 'no EC2 or RDS resources are in scope'] })
  })
})

describe('item 3: the Anomalies row and freshness line', () => {
  const NOW = Date.parse('2026-12-02T09:00:00.000Z')
  const cover = (p: { plan?: AnomalyPlan; list?: ReturnType<typeof list>; error?: unknown; connected?: string | null; demo?: boolean } = {}) =>
    anomalyCoverage({ isDemoActive: p.demo ?? false, plan: p.plan ?? 'included', list: p.list, error: p.error, connectedAccountId: p.connected === undefined ? ACCOUNT_A : p.connected, now: NOW })
  const httpError = (status: number, code?: string) => ({ response: { status, data: code ? { code } : {} } })

  it('checked: services checked and open anomalies of the connected account, daily; freshness = the last run\'s finish time', () => {
    const r = cover({ list: list(mainDays()) })
    expect(r.row).toMatchObject({ key: 'anomalies', label: 'Anomalies', status: 'checked' })
    // Account A: EC2 Nov 24–26 and S3 Nov 27 open (2 rows); account B's RDS is not counted.
    expect(r.row!.lines).toEqual(['Unusual daily AWS spend by service · 14 services checked, 2 open · daily'])
    expect(r.freshness).toBe(`checked daily · last run ${formatLocalWhen('2026-12-01T12:00:00.000Z', NOW)}`)
  })

  it('only the connected account counts (a former account\'s runs and anomalies are ignored)', () => {
    const b = run({ awsAccountId: ACCOUNT_B, servicesEvaluated: 3, finishedAt: '2026-12-01T20:00:00.000Z' })
    const r = cover({ list: list(mainDays(), [coverage(), coverage({ awsAccountId: ACCOUNT_B, lastDetection: b, lastSuccessfulDetection: b })]), connected: ACCOUNT_B })
    expect(r.row!.lines).toEqual(['Unusual daily AWS spend by service · 3 services checked, 1 open · daily'])
    expect(r.freshness).toBe(`checked daily · last run ${formatLocalWhen('2026-12-01T20:00:00.000Z', NOW)}`)
  })

  it('collecting history: Partly checked, what it has and when checks start', () => {
    const r = cover({ list: list([], [coverage({ collectingHistory: { historyDays: 9, requiredDays: 14 } })]) })
    expect(r.row).toMatchObject({ status: 'partial', lines: ['Collecting history: 9 of 14 days · checks start around Dec 6'] })
  })

  it('collecting history with 0 finished days of spend: no start date (it would move forward every day)', () => {
    const r = cover({ list: list([], [coverage({ collectingHistory: { historyDays: 0, requiredDays: 14 } })]) })
    expect(r.row).toMatchObject({ status: 'partial', lines: ['Collecting history: no finished days with spend yet'] })
  })

  it('no successful run yet: Not checked; no freshness line without a run', () => {
    const r = cover({ list: list([], [coverage({ lastDetection: null, lastSuccessfulDetection: null })]) })
    expect(r.row).toMatchObject({ status: 'not_checked', lines: ["Anomaly checks haven't run yet"] })
    expect(r.freshness).toBeNull()
  })

  it('a run that failed after the last success: Partly checked, says so', () => {
    const failed = run({ outcome: 'failed', errorCode: 'ce_throttled', finishedAt: '2026-12-02T08:00:00.000Z' })
    const r = cover({ list: list(mainDays(), [coverage({ lastDetection: failed })]) })
    expect(r.row!.status).toBe('partial')
    expect(r.row!.lines[1]).toBe("Last check didn't finish · results through Nov 27")
  })

  it('a check refused for its currency (FD-7): Not checked with the approved text, never "didn\'t finish" and no counts or freshness line, with or without an earlier success', () => {
    const refused = run({ outcome: 'failed', errorCode: 'currency_not_usd', finishedAt: '2026-12-02T08:00:00.000Z' })
    for (const c of [coverage({ lastDetection: refused }), coverage({ lastDetection: refused, lastSuccessfulDetection: null })]) {
      expect(cover({ list: list(mainDays(), [c]) })).toEqual({
        row: { key: 'anomalies', label: 'Anomalies', status: 'not_checked', lines: ["Cost Explorer returned a currency that DevControl can't show here."] },
        freshness: null,
      })
    }
  })

  it('below the plan that includes anomaly detection (or the API\'s 402): "Not on your plan", the plain line, no freshness', () => {
    for (const r of [cover({ plan: 'not_included' }), cover({ error: httpError(402, 'TIER_REQUIRED') })]) {
      expect(r.row).toEqual({ key: 'anomalies', label: 'Anomalies', status: 'not_on_plan', lines: [ANOMALIES_NOT_ON_PLAN_LINE] })
      expect(r.freshness).toBeNull()
    }
    expect(ANOMALIES_NOT_ON_PLAN_LINE).toBe('Unusual daily spend by service')
  })

  it('detector off (503 not enabled): no row and no line, no claim either way', () => {
    expect(cover({ error: httpError(503, 'COST_ANOMALIES_NOT_ENABLED') })).toEqual({ row: null, freshness: null })
  })

  it('plan unknown, demo or still loading: nothing; any other failure: no chip, "Unavailable"', () => {
    expect(cover({ plan: 'unknown', list: list(mainDays()) }).row).toBeNull()
    expect(cover({ demo: true, list: list(mainDays()) }).row).toBeNull()
    expect(cover({}).row).toBeNull()
    expect(cover({ error: httpError(500) }).row).toMatchObject({ status: null, lines: ['Unavailable'] })
  })

  it('the card: the row sits between Costs and Resources; the grey "Not on your plan" chip has no link or button', () => {
    const rows = scanCoverageRows({
      coverage: undefined, securityReason: null, resourceScanCompleted: true, resourceComplianceError: false, costSource: 'Dec 1–2 (UTC) · AWS Cost Explorer',
      intelligence: { loading: false, components: components() }, anomalies: cover({ plan: 'not_included' }).row,
    })
    expect(rows.map((r) => r.key)).toEqual(['costs', 'anomalies', 'security', 'alerts', 'not-checked'])
    render(<ScanCoverageCard rows={rows} />)
    const row = screen.getByTestId('scan-coverage-anomalies')
    const chip = within(row).getByTestId('scan-coverage-anomalies-status')
    expect(chip).toHaveTextContent(/^Not on your plan$/)
    expect(chip.className).toContain('bg-slate-100')
    expect(chip.style.color).toBe('var(--text-secondary)')
    expect(row).toHaveTextContent('Unusual daily spend by service')
    expect(within(row).queryByRole('link')).toBeNull()
    expect(within(row).queryByRole('button')).toBeNull()
  })

  it('freshness: "Anomalies: checked daily · last run …" in the right-hand column at desktop, after Alerts', () => {
    const text = cover({ list: list(mainDays()) }).freshness
    const segments = dataFreshnessSegments({
      costSummary: undefined, costSummaryError: false, coverage: undefined, cloudwatchCapturedAt: NOW - 60_000, serviceCheckedAt: null, anomalies: text, now: NOW,
    })
    expect(segments.map((s) => s.key)).toEqual(['alerts', 'anomalies'])
    render(<DataFreshnessCard segments={segments} serviceStatus={{ state: 'operational', color: 'var(--text-success)' }} />)
    const item = screen.getByText('Anomalies:', { exact: false }).closest('li')!
    expect(item).toHaveTextContent(`Anomalies: ${text}`)
    expect(item.className.split(/\s+/)).toContain('lg:col-start-2')
    expect(dataFreshnessSegments({ costSummary: undefined, costSummaryError: false, coverage: undefined, cloudwatchCapturedAt: null, serviceCheckedAt: null, anomalies: null, now: NOW })).toEqual([])
  })
})
