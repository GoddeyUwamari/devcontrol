/**
 * PR A: the Dashboard cost trend's redesigned legend, tooltip and phone view.
 *   - Legend row 1: the backend's byServiceDisplay (top 7 + Other); hovering or focusing "Other"
 *     lists the range's otherServices.
 *   - Legend row 2 (under a divider): "Latest days still updating" and "Not reported yet ⓘ",
 *     each only when a matching day is in range; no footnote line.
 *   - Tooltip: Total = netTotal, never a sum of the clamped segments; when they differ, a short
 *     line says why (N-3); a net under half a cent is the zero case.
 *   - Phone (390px): one bar per day, max(0, netTotal), with "Daily total · days below $0 show
 *     as $0"; a day not reported yet is a hatched placeholder, never $0.
 * Recharts runs for real, as in cost-trend-chart-net-basis.test.tsx. All amounts are fixtures.
 */
import { cloneElement, useEffect } from 'react'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'

const open = vi.hoisted(() => ({ index: -1 }))
vi.mock('recharts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('recharts')>()
  return {
    ...actual,
    ResponsiveContainer: ({ children, onResize }: { children: React.ReactElement<{ width?: number; height?: number }>; onResize?: (w: number, h: number) => void }) => {
      useEffect(() => { onResize?.(600, 300) }, [onResize])
      return cloneElement(children, { width: 600, height: 300 })
    },
    Tooltip: (props: React.ComponentProps<typeof actual.Tooltip>) =>
      open.index >= 0 ? <actual.Tooltip {...props} active defaultIndex={open.index} /> : <actual.Tooltip {...props} />,
    Bar: (props: React.ComponentProps<typeof actual.Bar>) => <actual.Bar {...props} isAnimationActive={false} />,
  }
})

import { COST_TREND_CLAMP_NOTE_DAILY, COST_TREND_SUBTITLE_DAILY, CostTrendChart, netDifferenceNotes, NOT_REPORTED_INFO, phoneDailyTotal, PHONE_TOTAL_NOTE_DAILY } from '../cost-trend-chart'

const NOW = new Date('2026-11-18T15:00:00.000Z')
const DAYS = ['2026-11-12', '2026-11-13', '2026-11-14', '2026-11-15', '2026-11-16', '2026-11-17', '2026-11-18']
const SERVICES = ['EC2', 'S3', 'RDS', 'Lambda', 'CloudWatch', 'DynamoDB', 'ECS', 'Other']

type Opts = { amounts?: number[]; net?: number | null; reportState?: 'final' | 'updating' | 'not_reported' }
/** A point with the 8 display segments (floored at $0, as the backend sends them) and its real net. */
function point(date: string, { amounts = [3, 2, 1, 1, 1, 1, 1, 0.5], net, reportState = 'final' }: Opts = {}) {
  const segs = amounts.map((a, i) => ({ service: SERVICES[i], amount: Math.max(0, a), color: `#00000${i}` }))
  const realNet = amounts.reduce((s, a) => s + a, 0)
  return {
    date, compute: 0, storage: 0, database: 0, network: 0, other: 0, total: segs.reduce((s, x) => s + x.amount, 0),
    ...(net === null ? {} : { netTotal: net ?? realNet }),
    byServiceDisplay: reportState === 'not_reported' ? segs.map((s) => ({ ...s, amount: 0 })) : segs,
    lineItems: reportState === 'not_reported' ? 0 : 4, reportState, provisional: reportState !== 'final',
  }
}
const finalWeek = (override: Record<string, Opts> = {}) => DAYS.map((d) => point(d, override[d] ?? {}))
const OTHERS = ['Route 53', 'SNS', 'KMS']

const show = (data: unknown[], { index = -1, otherServices = OTHERS }: { index?: number; otherServices?: string[] } = {}) => {
  open.index = index
  return render(<CostTrendChart data={data as never} dateRange="7d" onDateRangeChange={() => {}} now={NOW} otherServices={otherServices} />)
}
const text = () => document.body.textContent ?? ''

let matchMediaPhone = false
beforeEach(() => {
  open.index = -1
  matchMediaPhone = false
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: matchMediaPhone && query.includes('max-width'), media: query, onchange: null,
    addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {}, dispatchEvent: () => false,
  }))
})
afterEach(() => vi.unstubAllGlobals())

describe('legend row 1: top 7 + Other, with the Other hover', () => {
  it('names the backend\'s 7 services and Other, in its order', async () => {
    show(finalWeek())
    const legend = await screen.findByTestId('cost-trend-series-legend')
    expect(within(legend).getAllByTestId('cost-trend-legend-item').map((b) => b.textContent)).toEqual(SERVICES)
    expect(legend.className).toContain('justify-between')
  })

  it('focusing "Other" lists the services it folds in (otherServices)', async () => {
    show(finalWeek())
    const other = within(await screen.findByTestId('cost-trend-series-legend')).getByRole('button', { name: 'Other' })
    await act(async () => { fireEvent.focus(other) })
    const tips = await screen.findAllByText((_, el) => el?.textContent === 'Other: Route 53, SNS, KMS')
    expect(tips.length).toBeGreaterThan(0)
  })

  it('no folded services: Other has no hover list', async () => {
    show(finalWeek(), { otherServices: [] })
    const other = within(await screen.findByTestId('cost-trend-series-legend')).getByRole('button', { name: 'Other' })
    await act(async () => { fireEvent.focus(other) })
    expect(screen.queryByTestId('cost-trend-other-services')).toBeNull()
    expect(text()).not.toContain('Other: ')
  })
})

describe('legend row 2: report states only with a matching day', () => {
  it('every day final and reported, today included: no status row at all', async () => {
    // Today is drawn lighter whatever its state, so give today no amount to paint.
    show(finalWeek({ '2026-11-18': { amounts: [0, 0, 0, 0, 0, 0, 0, 0] } }))
    await screen.findByTestId('cost-trend-series-legend')
    expect(screen.queryByTestId('cost-trend-status-legend')).toBeNull()
    expect(screen.queryByTestId('cost-trend-updating-legend')).toBeNull()
    expect(screen.queryByTestId('cost-trend-not-reported-legend')).toBeNull()
  })

  it('an updating day: "Latest days still updating" only, under the divider', async () => {
    show(finalWeek({ '2026-11-17': { reportState: 'updating' }, '2026-11-18': { amounts: [0, 0, 0, 0, 0, 0, 0, 0] } }))
    const row = await screen.findByTestId('cost-trend-status-legend')
    expect(row.className).toContain('border-t')
    expect(within(row).getByTestId('cost-trend-updating-legend')).toHaveTextContent('Latest days still updating')
    expect(within(row).queryByTestId('cost-trend-not-reported-legend')).toBeNull()
  })

  it('a day not reported yet: "Not reported yet" with its ⓘ tooltip; never a footnote line', async () => {
    show(finalWeek({ '2026-11-18': { reportState: 'not_reported' } }))
    const entry = await screen.findByTestId('cost-trend-not-reported-legend')
    expect(entry).toHaveTextContent('Not reported yet')
    await act(async () => { fireEvent.focus(screen.getByTestId('cost-trend-not-reported-info')) })
    expect((await screen.findAllByText(NOT_REPORTED_INFO)).length).toBeGreaterThan(0)
    expect(NOT_REPORTED_INFO).toBe('Not reported by AWS Cost Explorer yet. No data, not $0.')
    expect(screen.queryByTestId('cost-trend-not-reported')).toBeNull()
    expect(text()).not.toMatch(/Hatched days/)
  })
})

describe('tooltip: Total is the net; the difference is explained (N-3)', () => {
  // Nov 12: a -$5 EC2 credit. The EC2 segment draws $0; the other seven add up to $10; the net is $5.
  const creditDay = { amounts: [-5, 2, 2, 2, 1, 1, 1, 1] }

  it('a -$5 credit day: the EC2 segment at $0.00, "Total: $5.00", and "Net after credits for the day"', async () => {
    show(finalWeek({ '2026-11-12': creditDay }), { index: 0 })
    const tip = await screen.findByTestId('cost-trend-tooltip')
    expect(tip.textContent).toMatch(/EC2:\$0\.00/)
    expect(within(tip).getByTestId('cost-trend-tooltip-total').textContent).toBe('$5.00')
    expect(tip.textContent).not.toMatch(/Total:\$10\.00/)
    expect(within(tip).getByTestId('cost-trend-tooltip-net-note').textContent).toBe('Net after credits for the day')
  })

  it('segments that add up to the net: no explanation line', async () => {
    show(finalWeek(), { index: 1 })
    const tip = await screen.findByTestId('cost-trend-tooltip')
    expect(within(tip).getByTestId('cost-trend-tooltip-total').textContent).toBe('$10.50')
    expect(within(tip).queryByTestId('cost-trend-tooltip-net-note')).toBeNull()
  })

  it('a series hidden in the legend: the Total stays the net, and the line says the hidden services are included', async () => {
    show(finalWeek(), { index: 1 })
    fireEvent.click(within(await screen.findByTestId('cost-trend-series-legend')).getByRole('button', { name: 'S3' }))
    const tip = await screen.findByTestId('cost-trend-tooltip')
    expect(within(tip).getByTestId('cost-trend-tooltip-total').textContent).toBe('$10.50')
    expect(tip.textContent).not.toMatch(/S3:/)
    expect(within(tip).getAllByTestId('cost-trend-tooltip-net-note').map((n) => n.textContent)).toEqual(['Includes services hidden in the legend'])
  })

  it('|net| < $0.005 is the zero case: "$0.00", never "-$0.00"', async () => {
    show(finalWeek({ '2026-11-12': { amounts: [1, -1, 0, 0, 0, 0, 0, 0], net: -0.004 } }), { index: 0 })
    const tip = await screen.findByTestId('cost-trend-tooltip')
    expect(within(tip).getByTestId('cost-trend-tooltip-total').textContent).toBe('$0.00')
    expect(text()).not.toMatch(/-\$0\.00/)
  })

  it('the pure rule: never a sum of clamped segments; unknown net, no line', () => {
    const series = SERVICES.map((key) => ({ key }))
    const row: Record<string, unknown> = { EC2: 0, S3: 2, RDS: 2, Lambda: 2, CloudWatch: 1, DynamoDB: 1, ECS: 1, Other: 1, netTotal: 5 }
    expect(netDifferenceNotes(row, series, new Set(), 'day')).toEqual(['Net after credits for the day'])
    expect(netDifferenceNotes({ ...row, netTotal: 10 }, series, new Set(), 'day')).toEqual([])
    expect(netDifferenceNotes({ ...row, netTotal: 10.004 }, series, new Set(), 'day')).toEqual([])
    expect(netDifferenceNotes({ ...row, netTotal: undefined }, series, new Set(), 'day')).toEqual([])
    expect(netDifferenceNotes(row, series, new Set(), 'month')).toEqual(['Net after credits for the month'])
  })
})

describe('phone: daily totals only', () => {
  it('phoneDailyTotal = max(0, netTotal); not reported or no net is no bar (never $0)', () => {
    expect(phoneDailyTotal({ netTotal: 12.5, reportState: 'final' })).toBe(12.5)
    expect(phoneDailyTotal({ netTotal: -5, reportState: 'final' })).toBe(0)
    expect(phoneDailyTotal({ netTotal: 0, reportState: 'final' })).toBe(0)
    expect(phoneDailyTotal({ netTotal: 4, reportState: 'not_reported' })).toBeNull()
    expect(phoneDailyTotal({ reportState: 'final' })).toBeNull()
  })

  it('at 390px: one total per day, the "Daily total" line, no series legend; the two status swatches stay', async () => {
    matchMediaPhone = true
    const { container } = show(finalWeek({ '2026-11-12': { amounts: [-20, 1, 1, 1, 1, 1, 1, 1] }, '2026-11-17': { reportState: 'updating' }, '2026-11-18': { reportState: 'not_reported' } }))
    await waitFor(() => expect(screen.getByTestId('cost-trend-subtitle').children[0].textContent).toBe(PHONE_TOTAL_NOTE_DAILY))
    expect(PHONE_TOTAL_NOTE_DAILY).toBe('Daily total · days below $0 show as $0')
    expect(screen.queryByTestId('cost-trend-series-legend')).toBeNull()
    expect(screen.getByTestId('cost-trend-updating-legend')).toBeInTheDocument()
    expect(screen.getByTestId('cost-trend-not-reported-legend')).toBeInTheDocument()
    expect(screen.getAllByTestId('cost-trend-not-reported-placeholder')).toHaveLength(1)
    // One bar series: the totals (Nov 12's -$13 net draws at $0 and paints nothing).
    expect(container.querySelectorAll('.recharts-bar')).toHaveLength(1)
  })

  // The painted height of each day's bar, in data order (0 when it paints nothing). The phone view
  // has one series, so a painted bar is its top segment: a path "M x,y+r Q x,y … L x,y+height Z".
  const phoneBarHeights = (container: HTMLElement) =>
    Array.from(container.querySelectorAll('.recharts-bar-rectangle')).map((g) => {
      const shape = g.firstElementChild
      if (shape?.tagName.toLowerCase() !== 'path') return Number(shape?.getAttribute('height') ?? 0)
      const nums = (shape.getAttribute('d') ?? '').match(/-?\d+(\.\d+)?/g)!.map(Number)
      // nums: [x, y+r, Qx, y, …, x, y+height]: the top is the Q's y, the bottom the last y.
      return nums[nums.length - 1] - nums[3]
    })

  it('at 390px each bar is max(0, the day\'s net), never the clamped category total (N-1)', async () => {
    matchMediaPhone = true
    // Nov 12: a -$20 credit; net -$13, segments (floored) add up to $7: no bar.
    // Nov 13: a -$2 credit; net $7.50, segments add up to $9.50: the bar is $7.50.
    // Nov 14: no credit; net = segments = $10.50.
    const { container } = show(finalWeek({
      '2026-11-12': { amounts: [-20, 1, 1, 1, 1, 1, 1, 1] },
      '2026-11-13': { amounts: [-2, 3, 2, 1, 1, 1, 1, 0.5] },
      '2026-11-18': { amounts: [0, 0, 0, 0, 0, 0, 0, 0] },
    }))
    await waitFor(() => expect(phoneBarHeights(container)).toHaveLength(DAYS.length))
    const [nov12, nov13, nov14] = phoneBarHeights(container)
    expect(nov12).toBe(0)
    expect(nov14).toBeGreaterThan(0)
    // Heights are linear from $0: the ratio is the amounts' ratio.
    expect(nov13 / nov14).toBeCloseTo(7.5 / 10.5, 3)
    expect(nov13 / nov14).not.toBeCloseTo(9.5 / 10.5, 2)
  })

  it('the subtitle: at 390px only the daily-totals line; on desktop both lines, unchanged', async () => {
    matchMediaPhone = true
    const { unmount } = show(finalWeek())
    await waitFor(() => expect(screen.getByTestId('cost-trend-subtitle').children[0].textContent).toBe(PHONE_TOTAL_NOTE_DAILY))
    const phone = screen.getByTestId('cost-trend-subtitle')
    expect(Array.from(phone.children).map((c) => c.textContent)).toEqual(['Daily total · days below $0 show as $0'])
    expect(phone.textContent).not.toContain('Negative per-service')
    unmount()
    matchMediaPhone = false
    show(finalWeek())
    const desktop = await screen.findByTestId('cost-trend-subtitle')
    expect(Array.from(desktop.children).map((c) => c.textContent)).toEqual([COST_TREND_SUBTITLE_DAILY, COST_TREND_CLAMP_NOTE_DAILY])
    expect(COST_TREND_CLAMP_NOTE_DAILY).toBe('After credits and refunds. Negative per-service daily amounts are shown as $0.')
  })

  it('the phone tooltip: the day\'s net as Total, with no segments', async () => {
    matchMediaPhone = true
    show(finalWeek({ '2026-11-12': { amounts: [-20, 1, 1, 1, 1, 1, 1, 1] } }), { index: 0 })
    const tip = await screen.findByTestId('cost-trend-tooltip')
    expect(within(tip).getByTestId('cost-trend-tooltip-total').textContent).toBe('-$13.00')
    expect(tip.textContent).not.toMatch(/EC2:|S3:/)
  })
})
