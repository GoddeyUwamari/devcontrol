/**
 * match-mock item 7: the spend tile's sparkline values (spendSparkline.ts):
 * this month's days to date, each day's netTotal (never the clamped segments
 * or their total), not-reported days omitted, nothing without daily data.
 */
import { describe, it, expect } from 'vitest'
import { sparklinePath, spendSparklineValues, type SparklineDay } from '../spendSparkline'

/** A trend point as the API sends it: clamped segments and total, plus the unclamped netTotal. */
const day = (date: string, netTotal: number | null | undefined, extra: Partial<SparklineDay> & { total?: number } = {}) =>
  ({ date, compute: Math.max(0, netTotal ?? 0), storage: 0, database: 0, network: 0, other: 0, total: Math.max(0, netTotal ?? 0), netTotal, reportState: 'final', ...extra }) as SparklineDay

describe('spendSparklineValues', () => {
  it('this month only, in date order, from netTotal: a credit day stays negative (never the clamped $0 total)', () => {
    const points = [
      day('2026-10-30', 9), day('2026-10-31', 9),
      day('2026-11-02', 0.75), day('2026-11-01', 0.6), day('2026-11-03', -0.4, { total: 0 }), day('2026-11-04', 0.7),
    ]
    expect(spendSparklineValues(points, '2026-11')).toEqual([0.6, 0.75, -0.4, 0.7])
  })

  it('never reads the clamped segments: a day whose total differs from its net uses the net', () => {
    const points = [day('2026-11-01', 1, { total: 5 }), day('2026-11-02', -2, { total: 3 })]
    expect(spendSparklineValues(points, '2026-11')).toEqual([1, -2])
  })

  it('not-reported days are omitted, not drawn as $0 (reportState, and the older provisional + no line items form)', () => {
    const points = [
      day('2026-11-01', 1), day('2026-11-02', 0, { reportState: 'not_reported' }), day('2026-11-03', 2),
      day('2026-11-04', 0, { reportState: undefined, provisional: true, lineItems: 0 }), day('2026-11-05', 3, { reportState: 'updating' }),
    ]
    expect(spendSparklineValues(points, '2026-11')).toEqual([1, 2, 3])
  })

  it('a day without a net (null, absent, not finite) is omitted, never replaced by its clamped total', () => {
    const points = [day('2026-11-01', 1), day('2026-11-02', null, { total: 4 }), day('2026-11-03', undefined, { total: 4 }), day('2026-11-04', Number.NaN), day('2026-11-05', 2)]
    expect(spendSparklineValues(points, '2026-11')).toEqual([1, 2])
  })

  it('no daily data: no sparkline (no points, no day this month, or a single day)', () => {
    expect(spendSparklineValues([], '2026-11')).toBeNull()
    expect(spendSparklineValues([day('2026-10-31', 4)], '2026-11')).toBeNull()
    expect(spendSparklineValues([day('2026-11-01', 4)], '2026-11')).toBeNull()
    expect(spendSparklineValues([day('2026-11-01', 4), day('2026-11-02', 0, { reportState: 'not_reported' })], '2026-11')).toBeNull()
  })
})

describe('sparklinePath', () => {
  it('spans the 300 × 40 box inside a 2px inset: the lowest net at the bottom, the highest at the top', () => {
    expect(sparklinePath([-0.4, 0.6, 1.6])).toBe('M0.0 38.0 L150.0 20.0 L300.0 2.0')
  })

  it('a flat series is a straight line, never NaN', () => {
    expect(sparklinePath([2, 2])).toBe('M0.0 38.0 L300.0 38.0')
  })
})
