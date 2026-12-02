/**
 * Anomalies PR-2 fix round 1, F-8: the detail chart runs through the latest
 * finished day. The stored chart (PR-1: 30 finished days ending on the
 * finding's day) is kept as it is, and the later finished days come from the
 * 90-day cost trend the page already loads, but only when that trend is the
 * finding's AWS account and only with the finding's raw service. The appended
 * days are checked against PR-1's own series code (accountSeriesFrom +
 * chartSeries), so the chart's spend and baseline are what detection used.
 *
 * Fix round 2, B-1: merged PR-1 finishes a day only when it is 'final', has
 * byService AND is before today−3 at the fetch (`asOf`). The page never
 * re-implements that rule: it caps every finished-day read at PR-1's own
 * finished-through day (pageFinishedThrough). Here that day is PR-1's
 * accountSeriesFrom(trend, asOf).finishedThrough, exactly what a run stores.
 */
import { describe, expect, it } from 'vitest'
import { addDays, changeLabel, detailChartPoints, nextUnflaggedDay, spendChanges, type TrendPoint } from '../anomalies-model'
import type { ChartPoint } from '@/lib/services/cost-anomalies.service'
import { accountSeriesFrom, chartSeries } from '../../../../backend/src/services/cost-anomalies/series'
import { costReportStates } from '../../../../backend/src/services/cost-trend-report-state'
import { ACCOUNT_A, ACCOUNT_B, EC2, RDS, S3, day } from './anomalies-fixtures'

const LATEST = '2026-11-27'
/** When the trend was fetched: Dec 1 (UTC), so PR-1 never finishes Nov 28 .. Dec 1. */
const AS_OF = new Date('2026-12-01T12:00:00.000Z')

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

/** PR-1's chart for the same series, through `through`, as fetched at `asOf`. */
function pr1Chart(points: TrendPoint[], service: string, through: string, asOf: Date = AS_OF): ChartPoint[] {
  return chartSeries(accountSeriesFrom(points as never, asOf), service, through)
}

/** PR-1's finished-through day for the trend: what its run stores and the page's header shows. */
function pr1Through(points: TrendPoint[], asOf: Date = AS_OF): string | null {
  return accountSeriesFrom(points as never, asOf).finishedThrough
}

/** PR-1's finished-through day for trend() fetched Dec 1: Nov 27 (Nov 28..30 aren't final, and are inside today−3 anyway). */
const THROUGH = pr1Through(trend()) as string

const EC2_FINDING = { awsAccountId: ACCOUNT_A, service: EC2 }

describe('detail chart through the latest finished day (F-8)', () => {
  it('the cap used below is PR-1\'s own finished-through day for this trend', () => {
    expect(THROUGH).toBe(LATEST)
  })

  it('keeps the stored days and appends every later finished day through the latest one', () => {
    const s = stored('2026-11-26')
    const points = detailChartPoints(s, trend(), EC2_FINDING, ACCOUNT_A, THROUGH)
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
    const appended = detailChartPoints(s, t, EC2_FINDING, ACCOUNT_A, THROUGH).slice(30)
    expect(appended.map((p) => p.date)).toEqual(['2026-11-21', '2026-11-22', '2026-11-23', '2026-11-24', '2026-11-25', '2026-11-26', LATEST])
    const pr1 = pr1Chart(t, EC2, LATEST).filter((p) => p.date > '2026-11-20')
    expect(appended).toEqual(pr1)
    expect(appended.every((p) => p.baseline !== null)).toBe(true)
  })

  it('only the finding\'s raw service: other services and the day\'s total are never used', () => {
    const points = detailChartPoints(stored('2026-11-26'), trend(), EC2_FINDING, ACCOUNT_A, THROUGH)
    const total = 322 + 38.9 + 108
    expect(points[30].spend).toBe(322)
    expect(points[30].spend).not.toBe(total)
    const rds = detailChartPoints(stored('2026-11-26'), trend(), { awsAccountId: ACCOUNT_A, service: RDS }, ACCOUNT_A, THROUGH)
    expect(rds[30]).toEqual(pr1Chart(trend(), RDS, LATEST).at(-1))
  })

  it('a finding on another AWS account keeps its stored chart: the trend is the connected account\'s', () => {
    const s = stored('2026-11-25')
    expect(detailChartPoints(s, trend(), { awsAccountId: ACCOUNT_B, service: RDS }, ACCOUNT_A, THROUGH)).toEqual(s)
    expect(detailChartPoints(s, trend(), { awsAccountId: ACCOUNT_B, service: EC2 }, ACCOUNT_A, THROUGH)).toEqual(s)
  })

  it('no connected account, no trend, or an empty stored chart: unchanged', () => {
    const s = stored('2026-11-26')
    expect(detailChartPoints(s, trend(), EC2_FINDING, null, THROUGH)).toEqual(s)
    expect(detailChartPoints(s, undefined, EC2_FINDING, ACCOUNT_A, THROUGH)).toEqual(s)
    expect(detailChartPoints([], trend(), EC2_FINDING, ACCOUNT_A, THROUGH)).toEqual([])
  })

  it('a gap between the stored days and the trend\'s finished days: unchanged (never drawn across a missing day)', () => {
    const s = stored('2026-11-25')
    const t = trend({ '2026-11-26': { date: '2026-11-26', reportState: 'updating', byService: [{ service: EC2, amount: 1290 }] } })
    expect(detailChartPoints(s, t, EC2_FINDING, ACCOUNT_A, THROUGH)).toEqual(s)
    // A point without byService (an older cache shape) is not finished either.
    const t2 = trend({ '2026-11-26': { date: '2026-11-26', reportState: 'final' } })
    expect(detailChartPoints(s, t2, EC2_FINDING, ACCOUNT_A, THROUGH)).toEqual(s)
  })

  it('nothing finished after the stored days (the trend is older): unchanged', () => {
    const s = stored(LATEST)
    expect(detailChartPoints(s, trend(), EC2_FINDING, ACCOUNT_A, THROUGH)).toEqual(s)
  })

  it('a finished day without the service is a genuine $0.00, and duplicate groups are summed, as in PR-1', () => {
    const t = trend({
      [LATEST]: { date: LATEST, reportState: 'final', byService: [{ service: S3, amount: 40 }] },
      '2026-11-26': { date: '2026-11-26', reportState: 'final', byService: [{ service: EC2, amount: 1000 }, { service: EC2, amount: 290 }] },
    })
    const points = detailChartPoints(stored('2026-11-25'), t, EC2_FINDING, ACCOUNT_A, THROUGH)
    expect(points.slice(30)).toEqual(pr1Chart(t, EC2, LATEST).filter((p) => p.date > '2026-11-25'))
    expect(points[30].spend).toBe(1290)
    expect(points[31].spend).toBe(0)
  })

  it('a service with fewer than 14 finished days of history has no baseline on the appended days (as PR-1)', () => {
    const t = trend().map((p) => (p.reportState === 'final' && p.date < '2026-11-20'
      ? { ...p, byService: (p.byService ?? []).filter((g) => g.service !== EC2) }
      : p))
    const points = detailChartPoints(stored('2026-11-26'), t, EC2_FINDING, ACCOUNT_A, THROUGH)
    expect(points[30]).toEqual({ date: LATEST, spend: 322, baseline: null })
    expect(points[30]).toEqual(pr1Chart(t, EC2, LATEST).at(-1))
  })
})

// ─── Fix round 2, B-1: today already has line items (the reviewer's reproduction) ───

/**
 * Dec 2 (UTC) has line items, so PR-1's costReportStates marks only Dec 2
 * 'updating' and Nov 29..Dec 1 'final', although Cost Explorer has reported
 * only part of them (EC2 $120 against its usual $300; S3 not at all). PR-1's
 * lag guard finishes nothing from today−3 (Nov 29): finished through Nov 28.
 */
const TODAY = new Date('2026-12-02T10:00:00.000Z')
function laggedTrend(): TrendPoint[] {
  const dates = Array.from({ length: 61 }, (_, i) => addDays('2026-12-02', i - 60))
  const states = costReportStates(dates.map((d) => ({ lastDay: d, lineItems: 2, estimated: null })), TODAY)
  return dates.map((date, i) => ({
    date,
    reportState: states[i],
    byService: date >= '2026-11-29'
      ? [{ service: EC2, amount: 120 }]
      : [{ service: EC2, amount: date === '2026-11-24' ? 1410 : date === '2026-11-25' ? 1380 : date === '2026-11-26' ? 1290 : 300 }, { service: S3, amount: 38.9 }],
  }))
}

describe('B-1: nothing after PR-1\'s finished-through day is treated as finished', () => {
  const t = laggedTrend()
  const through = pr1Through(t, TODAY) as string

  it('the scenario: the trend says final for Nov 29..Dec 1, PR-1 finishes only through Nov 28', () => {
    expect(t.slice(-6).map((p) => `${p.date.slice(5)}=${p.reportState}`)).toEqual(
      ['11-27=final', '11-28=final', '11-29=final', '11-30=final', '12-01=final', '12-02=updating'])
    expect(through).toBe('2026-11-28')
  })

  it('detail chart: appends Nov 27 and Nov 28 only, exactly PR-1\'s chart; no partly reported day is drawn', () => {
    const series = accountSeriesFrom(t as never, TODAY)
    const storedChart = chartSeries(series, EC2, '2026-11-26')
    const points = detailChartPoints(storedChart, t, EC2_FINDING, ACCOUNT_A, through)
    expect(points.slice(storedChart.length).map((p) => p.date)).toEqual(['2026-11-27', '2026-11-28'])
    expect(points.slice(storedChart.length)).toEqual(chartSeries(series, EC2, through).filter((p) => p.date > '2026-11-26'))
    expect(points.some((p) => p.date >= '2026-11-29')).toBe(false)
    expect(points.some((p) => p.spend === 120)).toBe(false)
    // No finished-through day: the stored chart only.
    expect(detailChartPoints(storedChart, t, EC2_FINDING, ACCOUNT_A, null)).toEqual(storedChart)
  })

  it('"next day … was not flagged": only for a day PR-1 finished', () => {
    const group = { awsAccountId: ACCOUNT_A, service: EC2, lastDay: '2026-11-26' }
    expect(nextUnflaggedDay(group, t, [], ACCOUNT_A, through)).toEqual({ day: '2026-11-27', spend: 300 })
    // A group ending on the finished-through day: Nov 29 is final in the trend but PR-1 never evaluated it. No sentence.
    expect(nextUnflaggedDay({ ...group, lastDay: '2026-11-28' }, t, [], ACCOUNT_A, through)).toBeNull()
    expect(nextUnflaggedDay({ ...group, lastDay: '2026-11-29' }, t, [], ACCOUNT_A, through)).toBeNull()
    // Unchanged rules: no finished-through day, another account, or a flagged next day.
    expect(nextUnflaggedDay(group, t, [], ACCOUNT_A, null)).toBeNull()
    expect(nextUnflaggedDay(group, t, [], ACCOUNT_B, through)).toBeNull()
    expect(nextUnflaggedDay(group, t, [day({ service: EC2, usageDay: '2026-11-27' })], ACCOUNT_A, through)).toBeNull()
  })

  it('"Spend changes by service": Nov 28 against its 7 finished days, never Dec 1\'s partial $120 as a fall', () => {
    const r = spendChanges(t, through)!
    expect(r.day).toBe('2026-11-28')
    const ec2 = r.rows.find((x) => x.service === EC2)!
    expect(ec2.spend).toBe(300)
    expect(r.rows.map(changeLabel)).not.toContain('−$128.57 · −52%')
    expect(r.rows.find((x) => x.service === S3)!.spend).toBe(38.9)
  })
})
