/**
 * Covers the Dashboard's "AWS Cost Trends defaults to 7 Days" fix.
 * CostTrendChart itself is a fully controlled component (dateRange/onDateRangeChange
 * come from the parent's state) -- this proves the range tabs correctly reflect
 * whichever range is passed in, and that 30/90 Days remain clickable and wire back
 * to the parent via onDateRangeChange, regardless of which tab starts active.
 */
import { describe, it, expect, vi } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import { CostTrendChart } from '../cost-trend-chart'

const sampleData = [
  { date: '2026-08-01', compute: 10, storage: 5, database: 2, network: 1, other: 1, total: 19 },
  { date: '2026-08-02', compute: 12, storage: 5, database: 2, network: 1, other: 1, total: 21 },
]

describe('CostTrendChart -- date range tabs', () => {
  it('marks "7D" as the active tab when dateRange="7d" (the dashboard\'s new default)', () => {
    render(
      <CostTrendChart data={sampleData} dateRange="7d" onDateRangeChange={() => {}} />
    )

    const sevenDays = screen.getByRole('button', { name: '7D' })
    const thirtyDays = screen.getByRole('button', { name: '30D' })
    const ninetyDays = screen.getByRole('button', { name: '90D' })

    expect(sevenDays.className).toMatch(/shadow-sm/)
    expect(thirtyDays.className).not.toMatch(/shadow-sm/)
    expect(ninetyDays.className).not.toMatch(/shadow-sm/)
  })

  it('30D and 90D remain clickable and report the selection back to the parent', () => {
    const onDateRangeChange = vi.fn()
    render(
      <CostTrendChart data={sampleData} dateRange="7d" onDateRangeChange={onDateRangeChange} />
    )

    fireEvent.click(screen.getByRole('button', { name: '30D' }))
    expect(onDateRangeChange).toHaveBeenCalledWith('30d')

    fireEvent.click(screen.getByRole('button', { name: '90D' }))
    expect(onDateRangeChange).toHaveBeenCalledWith('90d')
  })
})

describe('CostTrendChart -- basis', () => {
  it('PR A: "AWS cost trend", then two subtitle lines: what the bars are, and that negative per-service days show as $0 (never "excluded")', () => {
    render(<CostTrendChart data={sampleData} dateRange="7d" onDateRangeChange={() => {}} />)
    expect(screen.getByText('AWS cost trend')).toBeInTheDocument()
    const subtitle = screen.getByTestId('cost-trend-subtitle')
    expect([...subtitle.children].map((c) => c.textContent)).toEqual([
      expect.stringMatching(/^Daily cost by service( category| \(top 7 \+ Other\))$/),
      'After credits and refunds. Negative per-service daily amounts are shown as $0.',
    ])
    expect(screen.queryByText(/excluded/i)).toBeNull()
  })

  it.each(['6mo', '1yr'] as const)('%s: monthly Cost Explorer buckets are called monthly, not daily', (range) => {
    render(<CostTrendChart data={sampleData} dateRange={range} onDateRangeChange={() => {}} />)
    const subtitle = screen.getByTestId('cost-trend-subtitle')
    expect([...subtitle.children].map((c) => c.textContent)).toEqual([
      expect.stringMatching(/^Monthly cost by service( category| \(top 7 \+ Other\))$/),
      'After credits and refunds. Negative per-service monthly amounts are shown as $0.',
    ])
    expect(subtitle.textContent).not.toMatch(/Daily/)
  })
})

describe('periods AWS Cost Explorer has not reported yet (DAY1-D14)', () => {
  // netTotal as the backend sends it (PR B1): positive-only here, so it equals total.
  const point = (date: string, total: number, lineItems: number, provisional: boolean) =>
    ({ date, compute: total, storage: 0, database: 0, network: 0, other: 0, total, netTotal: total, lineItems, provisional })

  // The 7-day view draws the 7 UTC days ending today: Nov 26 .. Dec 2 at this clock (today-bar T1).
  const DEC2 = new Date('2026-12-02T12:00:00Z')

  it('daily: says unreported days are hatched, with no amount (round 2: drawn as a placeholder, never $0)', () => {
    render(<CostTrendChart data={[point('2026-11-30', 13.3, 2, true), point('2026-12-01', 0, 0, true)]} dateRange="7d" onDateRangeChange={() => {}} now={DEC2} />)
    expect(screen.queryByTestId('cost-trend-not-reported')).toBeNull() // PR A: no footnote line; the legend entry explains itself
    expect(screen.getByTestId('cost-trend-not-reported-info')).toBeInTheDocument()
    expect(screen.getByTestId('cost-trend-not-reported-legend')).toHaveTextContent('Not reported yet')
  })

  it('monthly on Dec 1: "December: no billed days yet"', () => {
    render(<CostTrendChart data={[point('2026-11-01', 399, 2, true), point('2026-12-01', 0, 0, true)]} dateRange="6mo" onDateRangeChange={() => {}} />)
    expect(screen.queryByTestId('cost-trend-not-reported')).toBeNull() // PR A: no footnote line; the legend entry explains itself
    expect(screen.getByTestId('cost-trend-not-reported-info')).toBeInTheDocument()
    expect(screen.getByTestId('cost-trend-not-reported-legend')).toHaveTextContent('Not reported yet')
  })

  it('unreported days are not $0 days for the spike check', () => {
    // Reported days $40, $40, $70 average $50: $70 is no spike. Counting two
    // unreported days as $0 would make the average $30 and flag $70 as one.
    const data = [point('2026-11-27', 40, 2, false), point('2026-11-28', 40, 2, false), point('2026-11-29', 70, 2, false), point('2026-11-30', 0, 0, true), point('2026-12-01', 0, 0, true)]
    render(<CostTrendChart data={data} dateRange="7d" onDateRangeChange={() => {}} now={DEC2} />)
    expect(screen.getByTestId('cost-trend-not-reported-legend')).toBeInTheDocument()
    expect(screen.queryByText(/unexpected AWS bill increase/)).toBeNull()
  })

  it('points without the flags: no note', () => {
    render(<CostTrendChart data={[{ date: '2026-12-01', compute: 0, storage: 0, database: 0, network: 0, other: 0, total: 0 }]} dateRange="7d" onDateRangeChange={() => {}} now={DEC2} />)
    expect(screen.queryByTestId('cost-trend-not-reported')).toBeNull()
    expect(screen.queryByTestId('cost-trend-not-reported-legend')).toBeNull()
  })
})
