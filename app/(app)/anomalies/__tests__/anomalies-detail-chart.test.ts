/**
 * Anomalies PR-2 fix round 1, F-8: the detail chart runs through the latest
 * finished day. The stored chart (PR-1: 30 finished days ending on the
 * finding's day) is kept as it is, and the later finished days come from the
 * 90-day cost trend the page already loads, but only when that trend is the
 * finding's AWS account and only with the finding's raw service. The appended
 * days are checked against PR-1's own series code (accountSeriesFrom +
 * chartSeries), so the chart's spend and baseline are what detection used.
 */
import { describe, expect, it } from 'vitest'
import { addDays, detailChartPoints, type TrendPoint } from '../anomalies-model'
import type { ChartPoint } from '@/lib/services/cost-anomalies.service'
import { accountSeriesFrom, chartSeries } from '../../../../backend/src/services/cost-anomalies/series'
import { ACCOUNT_A, ACCOUNT_B, EC2, RDS, S3 } from './anomalies-fixtures'

const LATEST = '2026-11-27'

/** EC2 near $310 (noisy), flagged Nov 24–26, $322 on Nov 27; S3 and RDS alongside; Nov 28–30 not finished. */
function trend(overrides: Partial<Record<string, TrendPoint>> = {}): TrendPoint[] {
  const points: TrendPoint[] = []
  for (let i = 59; i >= 0; i--) {
    const date = addDays(LATEST, -i)
    const ec2 = date === '2026-11-24' ? 1410 : date === '2026-11-25' ? 1380 : date === '2026-11-26' ? 1290 : date === LATEST ? 322 : 300 + ((i * 7) % 23)
    points.push(overrides[date] ?? {
      date,
      reportState: 'final',
      byService: [{ service: EC2, amount: ec2 }, { service: S3, amount: 38.9 + (i % 4) }, { service: RDS, amount: 108 + (i % 5) }],
    })
  }
  for (const [date, state] of [['2026-11-28', 'updating'], ['2026-11-29', 'updating'], ['2026-11-30', 'not_reported']] as const) {
    points.push(overrides[date] ?? { date, reportState: state, byService: [{ service: EC2, amount: 9999 }] })
  }
  return points
}

/** A stored chart: 30 days ending on `through`, values deliberately different from the trend's (stored is kept as is). */
function stored(through: string): ChartPoint[] {
  return Array.from({ length: 30 }, (_, i) => ({ date: addDays(through, i - 29), spend: 310 + i, baseline: 310 }))
}

/** PR-1's chart for the same series, through `day`. */
function pr1Chart(points: TrendPoint[], service: string, day: string): ChartPoint[] {
  return chartSeries(accountSeriesFrom(points as never), service, day)
}

const EC2_FINDING = { awsAccountId: ACCOUNT_A, service: EC2 }

describe('detail chart through the latest finished day (F-8)', () => {
  it('keeps the stored days and appends every later finished day through the latest one', () => {
    const s = stored('2026-11-26')
    const points = detailChartPoints(s, trend(), EC2_FINDING, ACCOUNT_A)
    expect(points).toHaveLength(31)
    expect(points.slice(0, 30)).toEqual(s)
    expect(points[30].date).toBe(LATEST)
    expect(points[30].spend).toBe(322)
    expect(points[30].baseline).not.toBeNull()
    // Never a day that isn't finished (Nov 28–30 are updating / not reported).
    expect(points.map((p) => p.date)).not.toContain('2026-11-28')
  })

  it('appended spend and baseline equal PR-1\'s own chart series (accountSeriesFrom + chartSeries) for those days', () => {
    const t = trend()
    const s = stored('2026-11-20')
    const appended = detailChartPoints(s, t, EC2_FINDING, ACCOUNT_A).slice(30)
    expect(appended.map((p) => p.date)).toEqual(['2026-11-21', '2026-11-22', '2026-11-23', '2026-11-24', '2026-11-25', '2026-11-26', LATEST])
    const pr1 = pr1Chart(t, EC2, LATEST).filter((p) => p.date > '2026-11-20')
    expect(appended).toEqual(pr1)
    expect(appended.every((p) => p.baseline !== null)).toBe(true)
  })

  it('only the finding\'s raw service: other services and the day\'s total are never used', () => {
    const points = detailChartPoints(stored('2026-11-26'), trend(), EC2_FINDING, ACCOUNT_A)
    const total = 322 + 38.9 + 108
    expect(points[30].spend).toBe(322)
    expect(points[30].spend).not.toBe(total)
    const rds = detailChartPoints(stored('2026-11-26'), trend(), { awsAccountId: ACCOUNT_A, service: RDS }, ACCOUNT_A)
    expect(rds[30]).toEqual(pr1Chart(trend(), RDS, LATEST).at(-1))
  })

  it('a finding on another AWS account keeps its stored chart: the trend is the connected account\'s', () => {
    const s = stored('2026-11-25')
    expect(detailChartPoints(s, trend(), { awsAccountId: ACCOUNT_B, service: RDS }, ACCOUNT_A)).toEqual(s)
    expect(detailChartPoints(s, trend(), { awsAccountId: ACCOUNT_B, service: EC2 }, ACCOUNT_A)).toEqual(s)
  })

  it('no connected account, no trend, or an empty stored chart: unchanged', () => {
    const s = stored('2026-11-26')
    expect(detailChartPoints(s, trend(), EC2_FINDING, null)).toEqual(s)
    expect(detailChartPoints(s, undefined, EC2_FINDING, ACCOUNT_A)).toEqual(s)
    expect(detailChartPoints([], trend(), EC2_FINDING, ACCOUNT_A)).toEqual([])
  })

  it('a gap between the stored days and the trend\'s finished days: unchanged (never drawn across a missing day)', () => {
    const s = stored('2026-11-25')
    const t = trend({ '2026-11-26': { date: '2026-11-26', reportState: 'updating', byService: [{ service: EC2, amount: 1290 }] } })
    expect(detailChartPoints(s, t, EC2_FINDING, ACCOUNT_A)).toEqual(s)
    // A point without byService (an older cache shape) is not finished either.
    const t2 = trend({ '2026-11-26': { date: '2026-11-26', reportState: 'final' } })
    expect(detailChartPoints(s, t2, EC2_FINDING, ACCOUNT_A)).toEqual(s)
  })

  it('nothing finished after the stored days (the trend is older): unchanged', () => {
    const s = stored(LATEST)
    expect(detailChartPoints(s, trend(), EC2_FINDING, ACCOUNT_A)).toEqual(s)
  })

  it('a finished day without the service is a genuine $0.00, and duplicate groups are summed, as in PR-1', () => {
    const t = trend({
      [LATEST]: { date: LATEST, reportState: 'final', byService: [{ service: S3, amount: 40 }] },
      '2026-11-26': { date: '2026-11-26', reportState: 'final', byService: [{ service: EC2, amount: 1000 }, { service: EC2, amount: 290 }] },
    })
    const points = detailChartPoints(stored('2026-11-25'), t, EC2_FINDING, ACCOUNT_A)
    expect(points.slice(30)).toEqual(pr1Chart(t, EC2, LATEST).filter((p) => p.date > '2026-11-25'))
    expect(points[30].spend).toBe(1290)
    expect(points[31].spend).toBe(0)
  })

  it('a service with fewer than 14 finished days of history has no baseline on the appended days (as PR-1)', () => {
    const t = trend().map((p) => (p.reportState === 'final' && p.date < '2026-11-20'
      ? { ...p, byService: (p.byService ?? []).filter((g) => g.service !== EC2) }
      : p))
    const points = detailChartPoints(stored('2026-11-26'), t, EC2_FINDING, ACCOUNT_A)
    expect(points[30]).toEqual({ date: LATEST, spend: 322, baseline: null })
    expect(points[30]).toEqual(pr1Chart(t, EC2, LATEST).at(-1))
  })
})
