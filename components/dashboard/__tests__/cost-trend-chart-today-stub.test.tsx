/**
 * Launch fix 11: the cost trend's "Today", while AWS Cost Explorer hasn't
 * reported it, is a fixed ~10 px hatched stub on the plot's floor (8 px on a
 * phone), never a full-height column; its tooltip says "Today's costs aren't
 * reported by AWS Cost Explorer yet. No data, not $0."; the y-axis scale
 * ignores it. Earlier not-reported days keep their full-height placeholder.
 * Recharts runs for real (the cost-trend-chart-today.test.tsx harness).
 */
import { cloneElement, useEffect } from 'react'
import { describe, it, expect, vi } from 'vitest'
import { render, screen } from '@testing-library/react'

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

import { CostTrendChart, TODAY_NOT_REPORTED_STUB_TOOLTIP, TODAY_STUB_HEIGHT, todayStubRect } from '../cost-trend-chart'

const NOW = new Date('2026-12-03T10:00:00.000Z')
const DAYS = ['2026-11-27', '2026-11-28', '2026-11-29', '2026-11-30', '2026-12-01', '2026-12-02']
const TODAY = '2026-12-03'

const point = (date: string, amount: number, reportState: string, lineItems = 6) =>
  ({ date, compute: amount, storage: 0, database: 0, network: 0, other: 0, total: amount, netTotal: amount, reportState, lineItems })
/** Six reported days at `amount` a day (the last one still updating), then today not reported. */
const week = (amount: number, withToday = true) => [
  ...DAYS.map((d, i) => point(d, amount, i === DAYS.length - 1 ? 'updating' : 'final')),
  ...(withToday ? [point(TODAY, 0, 'not_reported', 0)] : []),
]

const show = (data: unknown[], index = -1) => {
  open.index = index
  return render(<CostTrendChart data={data as never} dateRange="7d" onDateRangeChange={() => {}} now={NOW} />)
}
const stub = () => document.querySelector('[data-today-stub]')
const yTicks = (container: HTMLElement) =>
  [...container.querySelectorAll('.recharts-yAxis-tick-labels .recharts-cartesian-axis-tick-value')].map((t) => t.textContent)

describe('launch fix 11: Today, not reported yet, is a short fixed-height stub', () => {
  it('the stub is the same 10 px whatever the other bars are (cents or hundreds of dollars a day)', async () => {
    const heights: number[] = []
    for (const amount of [0.12, 40, 900]) {
      const view = show(week(amount))
      await screen.findByText('Today')
      const el = stub()
      expect(el).not.toBeNull()
      heights.push(Number(el!.getAttribute('height')))
      view.unmount()
    }
    expect(heights).toEqual([TODAY_STUB_HEIGHT, TODAY_STUB_HEIGHT, TODAY_STUB_HEIGHT])
    expect(TODAY_STUB_HEIGHT).toBe(10)
  })

  it('it sits on the plot floor, hatched like the placeholder, with the tooltip text as its title', async () => {
    show(week(1))
    await screen.findByText('Today')
    const el = stub()!
    expect(el.getAttribute('fill')).toMatch(/^url\(#cost-trend-hatch-/)
    expect(el.querySelector('title')!.textContent).toBe(TODAY_NOT_REPORTED_STUB_TOOLTIP)
    // The stub's bottom is the x-axis line (the plot's floor).
    const axis = document.querySelector('.recharts-xAxis .recharts-cartesian-axis-line')!
    expect(Number(el.getAttribute('y')) + Number(el.getAttribute('height'))).toBeCloseTo(Number(axis.getAttribute('y1')), 0)
    // The geometry: the bar's width inside the band, the stub's height on the band's floor.
    expect(todayStubRect({ x: 100, y: 10, width: 50, height: 260 }, 10)).toEqual({ x: 105, y: 260, width: 40, height: 10 })
  })

  it('tooltip: "Today\'s costs aren\'t reported by AWS Cost Explorer yet. No data, not $0."', async () => {
    show(week(1), 6)
    expect((await screen.findByTestId('cost-trend-today-tooltip')).textContent).toBe("Today's costs aren't reported by AWS Cost Explorer yet. No data, not $0.")
    expect(TODAY_NOT_REPORTED_STUB_TOOLTIP).toBe("Today's costs aren't reported by AWS Cost Explorer yet. No data, not $0.")
  })

  it('the y-axis ignores it: the same ticks with or without today in the series', async () => {
    const withToday = show(week(0.4))
    await screen.findByText('Today')
    const a = yTicks(withToday.container)
    withToday.unmount()
    const without = show(week(0.4, false))
    await screen.findByText('Dec 2')
    expect(yTicks(without.container)).toEqual(a)
    expect(a.length).toBeGreaterThan(1)
  })

  it('an earlier not-reported day keeps the full-height placeholder; only today is the stub', async () => {
    const data = [...DAYS.slice(0, 4).map((d) => point(d, 1, 'final')), point('2026-12-01', 1, 'updating'), point('2026-12-02', 0, 'not_reported', 0), point(TODAY, 0, 'not_reported', 0)]
    show(data)
    await screen.findByText('Today')
    const placeholders = screen.getAllByTestId('cost-trend-not-reported-placeholder')
    expect(placeholders).toHaveLength(2)
    const [dec2, today] = placeholders
    expect(today.hasAttribute('data-today-stub')).toBe(true)
    expect(dec2.hasAttribute('data-today-stub')).toBe(false)
    expect(Number(dec2.getAttribute('height'))).toBeGreaterThan(100)
    expect(Number(today.getAttribute('height'))).toBe(TODAY_STUB_HEIGHT)
  })

  it('today with an amount so far (still updating) is unchanged: a lighter bar, no stub', async () => {
    show([...week(1, false), point(TODAY, 0.3, 'updating')], 6)
    expect((await screen.findByTestId('cost-trend-today-tooltip')).textContent).toBe('Today · $0.30 so far · still updating')
    expect(stub()).toBeNull()
  })
})
