/**
 * Launch fix 9 (founder, Dec 3): the spend tile's sparkline is daily spend over
 * the last 14 COMPLETE days, crossing month boundaries (spendSparkline.ts):
 * each day's netTotal (never the clamped segments or their total), days still
 * updating, not reported and today left out, fewer than 7 complete days → no
 * line and the note, never padded with $0 days, y-scale from $0.
 */
import { describe, it, expect } from 'vitest'
import { sparklinePath, spendSparkline, SPARKLINE_TOO_FEW_NOTE, type SparklineDay } from '../spendSparkline'

/** A trend point as the API sends it: clamped segments and total, plus the unclamped netTotal. */
const day = (date: string, netTotal: number | null | undefined, extra: Partial<SparklineDay> & { total?: number } = {}) =>
  ({ date, compute: Math.max(0, netTotal ?? 0), storage: 0, database: 0, network: 0, other: 0, total: Math.max(0, netTotal ?? 0), netTotal, reportState: 'final', lineItems: 6, ...extra }) as SparklineDay

const addDays = (iso: string, n: number) => {
  const [y, m, d] = iso.split('-').map(Number)
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10)
}
/** `count` consecutive days ending `last` (oldest first), net = 1 + index/10 unless overridden. */
const run = (last: string, count: number, net = (i: number) => 1 + i / 10) =>
  Array.from({ length: count }, (_, i) => day(addDays(last, i - count + 1), net(i)))

const TODAY = '2026-12-03'

describe('spendSparkline: the last 14 complete days', () => {
  it('14 complete days crossing into last month (Nov 18 – Dec 1); Dec 2 still updating and today left out', () => {
    const points = [...run('2026-12-01', 29), day('2026-12-02', 0.5, { reportState: 'updating' }), day(TODAY, 0, { reportState: 'not_reported', lineItems: 0 })]
    const s = spendSparkline(points, TODAY)
    expect(s.kind).toBe('line')
    if (s.kind !== 'line') return
    expect(s.values).toHaveLength(14)
    expect([s.first, s.last]).toEqual(['2026-11-18', '2026-12-01'])
    expect(s.caption).toBe('Daily spend · last 14 complete days (Nov 18 – Dec 1)')
    // The last 14 of the 29 nets (index 15..28), in date order.
    expect(s.values).toEqual(Array.from({ length: 14 }, (_, i) => 1 + (i + 15) / 10))
  })

  it('review: "complete" is the backend\'s reportState, never AWS\'s month-long Estimated flag (recorded only, cost-trend-report-state.ts R-1)', () => {
    // Every day of the month flagged Estimated by Cost Explorer, as AWS does until the month closes: Dec 1 still counts.
    const points = [...run('2026-12-01', 29), day('2026-12-02', 0.5, { reportState: 'updating' }), day(TODAY, 0, { reportState: 'not_reported', lineItems: 0 })]
      .map((p) => ({ ...p, estimated: true, ceEstimated: true }))
    const s = spendSparkline(points, TODAY)
    expect(s.kind === 'line' && s.caption).toBe('Daily spend · last 14 complete days (Nov 18 – Dec 1)')
  })

  it('reads netTotal, never the clamped total: a credit day stays negative', () => {
    const points = run('2026-12-01', 7).map((p, i) => (i === 3 ? { ...p, netTotal: -0.4, total: 0 } : i === 4 ? { ...p, netTotal: 1, total: 5 } : p))
    const s = spendSparkline(points, TODAY)
    expect(s.kind === 'line' && s.values.slice(3, 5)).toEqual([-0.4, 1])
  })

  it('today is never a complete day, even when the backend calls it final', () => {
    const s = spendSparkline([...run('2026-12-02', 8), day(TODAY, 9, { reportState: 'final' })], TODAY)
    expect(s.kind === 'line' && s.last).toBe('2026-12-02')
    expect(s.kind === 'line' && s.values).not.toContain(9)
  })

  it('not-reported and updating days are left out, not drawn as $0; an older backend counts only provisional: false', () => {
    const points = [
      ...run('2026-11-29', 7),
      day('2026-11-30', 7, { reportState: undefined, provisional: true }),
      day('2026-12-01', 8, { reportState: 'updating' }),
      day('2026-12-02', 0, { reportState: 'not_reported', lineItems: 0 }),
    ]
    const s = spendSparkline(points, TODAY)
    expect(s.kind === 'line' && s.last).toBe('2026-11-29')
    expect(s.kind === 'line' && s.values).toHaveLength(7)
    const legacy = spendSparkline([...run('2026-11-29', 6), day('2026-11-30', 7, { reportState: undefined, provisional: false })], TODAY)
    expect(legacy.kind === 'line' && legacy.last).toBe('2026-11-30')
  })

  it('fewer than 7 complete days of history: no line, the note', () => {
    expect(spendSparkline(run('2026-12-01', 6), TODAY)).toEqual({ kind: 'too_few', note: SPARKLINE_TOO_FEW_NOTE })
    expect(SPARKLINE_TOO_FEW_NOTE).toBe('Daily trend shows once AWS has 7 complete days of costs')
    expect(spendSparkline([], TODAY).kind).toBe('too_few')
  })

  it('never padded with $0 days: the empty days before the first line item are not history', () => {
    // A new account: 20 empty $0 days, then 5 days with charges. Five complete days, not 14.
    const empty = Array.from({ length: 20 }, (_, i) => day(addDays('2026-11-06', i), 0, { lineItems: 0 }))
    const s = spendSparkline([...empty, ...run('2026-12-01', 5)], TODAY)
    expect(s.kind).toBe('too_few')
    // A reported $0 day after spending started is a real $0 and stays on the line.
    const withZero = spendSparkline([...run('2026-11-25', 4), day('2026-11-26', 0, { lineItems: 0 }), ...run('2026-11-29', 3)], TODAY)
    expect(withZero.kind === 'line' && withZero.values).toEqual([1, 1.1, 1.2, 1.3, 0, 1, 1.1, 1.2])
  })

  it('a day without a net (null, absent, not finite) is omitted, never replaced by its clamped total', () => {
    const points = [...run('2026-11-28', 7), day('2026-11-29', null, { total: 4 }), day('2026-11-30', undefined, { total: 4 }), day('2026-12-01', Number.NaN)]
    const s = spendSparkline(points, TODAY)
    expect(s.kind === 'line' && s.values).toHaveLength(7)
    expect(s.kind === 'line' && s.last).toBe('2026-11-28')
  })
})

describe('sparklinePath: the y-scale starts at $0', () => {
  it('$0 is the bottom (inside the 2px inset), the highest day the top; never stretched from the lowest day', () => {
    // 1 → 2 → 4: from $0, $1 sits a quarter of the way up, not at the bottom.
    expect(sparklinePath([1, 2, 4])).toBe('M0.0 29.0 L150.0 20.0 L300.0 2.0')
  })

  it('a credit day below $0 lowers the floor to it', () => {
    expect(sparklinePath([-0.4, 0.6, 1.6])).toBe('M0.0 38.0 L150.0 20.0 L300.0 2.0')
  })

  it('every day $0: a line on the baseline, never NaN', () => {
    expect(sparklinePath([0, 0])).toBe('M0.0 38.0 L300.0 38.0')
  })
})
