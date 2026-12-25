/**
 * The Dashboard cost trend chart on production's 2026-11-16 7d trend
 * (trend-lag-build.md), as the new backend returns it
 * (backend/src/controllers/__tests__/__fixtures__/trend-lag/trend-7d-2026-11-16.new.json,
 * pinned by trend-lag-real-evidence.test.ts from the verbatim production response):
 *   - Nov 14-15 (not reported): a hatched placeholder (round 2), tooltip "Not
 *     reported yet by AWS Cost Explorer", never amounts or $0.00 (on the old
 *     backend Nov 14 listed every service at $0.00);
 *   - Nov 16 is today at the evidence's clock: the 7-day view draws the 7 UTC
 *     days ending today, Nov 10-16 (today-bar T1); today is not reported, so
 *     it is hatched too, labelled "Today", tooltip "Today's costs aren't reported…" (T3, launch fix 11);
 *   - Nov 13 (updating): a lighter bar, tooltip "Still updating · $0.06 so far.
 *     AWS Cost Explorer may still add charges.", legend "Latest days still updating";
 *   - Nov 10-12 (final): unchanged; Nov 9 (today-7) is not drawn.
 * Recharts runs for real: ResponsiveContainer gets a size, the Tooltip opens on
 * a chosen point (`active` + `defaultIndex`), bars are not animated.
 */
import { cloneElement } from 'react'
import * as fs from 'fs'
import * as path from 'path'
import { describe, it, expect, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'

const open = vi.hoisted(() => ({ index: -1 }))
vi.mock('recharts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('recharts')>()
  return {
    ...actual,
    ResponsiveContainer: ({ children }: { children: React.ReactElement<{ width?: number; height?: number }> }) =>
      cloneElement(children, { width: 600, height: 300 }),
    Tooltip: (props: React.ComponentProps<typeof actual.Tooltip>) =>
      open.index >= 0 ? <actual.Tooltip {...props} active defaultIndex={open.index} /> : <actual.Tooltip {...props} />,
    Bar: (props: React.ComponentProps<typeof actual.Bar>) => <actual.Bar {...props} isAnimationActive={false} />,
  }
})

import { CostTrendChart, UPDATING_BAR_OPACITY } from '../cost-trend-chart'

const REAL = JSON.parse(fs.readFileSync(
  path.resolve(__dirname, '../../../backend/src/controllers/__tests__/__fixtures__/trend-lag/trend-7d-2026-11-16.new.json'), 'utf8',
)).data as Array<{ date: string; reportState: string }>
/** The drawn days: Nov 10 .. Nov 16 (the response's today-7, Nov 9, is not drawn). */
const SHOWN = REAL.filter((p) => p.date >= '2026-11-10')
/** The tooltip index of a drawn day. */
const indexOf = (date: string) => SHOWN.findIndex((p) => p.date === date)
const NOW = new Date('2026-11-16T11:30:00.000Z')
const show = (index: number) => {
  open.index = index
  return render(<CostTrendChart data={REAL as never} dateRange="7d" onDateRangeChange={() => {}} now={NOW} />)
}

describe('real evidence 2026-11-16 (7d)', () => {
  it.each(['2026-11-14', '2026-11-15'])('%s: "Not reported yet by AWS Cost Explorer", with no amounts and no $0.00', async (date) => {
    show(indexOf(date))
    const tip = await screen.findByText('Not reported yet by AWS Cost Explorer')
    expect(tip.parentElement!.textContent).not.toMatch(/\$/)
    expect(document.body.textContent).not.toMatch(/\$0\.00/)
  })

  it('Nov 13: "Still updating · $0.06 so far. AWS Cost Explorer may still add charges.", once, with no per-service list', async () => {
    show(indexOf('2026-11-13'))
    const tip = await screen.findByText('Still updating · $0.06 so far. AWS Cost Explorer may still add charges.')
    // The day label, then the one line: no per-service amounts.
    expect(tip.parentElement!.textContent).toBe('Nov 13Still updating · $0.06 so far. AWS Cost Explorer may still add charges.')
    expect(screen.queryByText('Not reported yet by AWS Cost Explorer')).toBeNull()
  })

  it('Nov 12 (final) keeps its breakdown and total', async () => {
    show(indexOf('2026-11-12'))
    await waitFor(() => expect(document.body.textContent).toMatch(/Total:\$0\.83/))
    expect(screen.queryByText(/Still updating/)).toBeNull()
    expect(screen.queryByText('Not reported yet by AWS Cost Explorer')).toBeNull()
  })

  it('Nov 16 (today, not reported): hatched, labelled "Today", the stub tooltip (T3, launch fix 11)', async () => {
    const { container } = show(indexOf('2026-11-16'))
    expect((await screen.findByTestId('cost-trend-today-tooltip')).textContent).toBe("Today's costs aren't reported by AWS Cost Explorer yet. No data, not $0.")  // launch fix 11: the stub's tooltip
    const ticks = [...container.querySelectorAll('.recharts-xAxis-tick-labels .recharts-cartesian-axis-tick-value')].map((t) => t.textContent)
    expect(ticks).toEqual(['Nov 10', 'Nov 11', 'Nov 12', 'Nov 13', 'Nov 14', 'Nov 15', 'Today'])
    expect(screen.getAllByTestId('cost-trend-not-reported-placeholder')).toHaveLength(3)
  })

  it('legend: "Latest days still updating" and "Not reported yet" (no footnote, PR A)', async () => {
    show(-1)
    expect(await screen.findByTestId('cost-trend-updating-legend')).toHaveTextContent('Latest days still updating')
    expect(screen.getByTestId('cost-trend-not-reported-legend')).toHaveTextContent('Not reported yet')
    expect(screen.queryByTestId('cost-trend-not-reported')).toBeNull() // PR A: no footnote line; the legend entry explains itself
    expect(screen.getByTestId('cost-trend-not-reported-info')).toBeInTheDocument()
  })

  it('Nov 13 is drawn lighter; Nov 10-12 at full strength; Nov 14-16 draw no bar', async () => {
    const { container } = show(-1)
    await waitFor(() => expect(container.querySelectorAll('.recharts-bar-rectangle').length).toBeGreaterThan(0))
    const visible = [...container.querySelectorAll('.recharts-bar-rectangle')]
      .map((g) => g.querySelector('rect, path'))
      .filter((el): el is Element => !!el && el.getAttribute('fill') !== 'none')
    const lighter = visible.filter((el) => el.getAttribute('fill-opacity') === String(UPDATING_BAR_OPACITY))
    const full = visible.filter((el) => el.getAttribute('fill-opacity') === null)
    expect(lighter.length).toBeGreaterThan(0)
    expect(full.length).toBeGreaterThan(lighter.length)
    expect(UPDATING_BAR_OPACITY).toBe(0.45)
  })
})

describe('a backend without reportState (rolling deploy): unchanged', () => {
  it('no legend entry, no lighter bars', async () => {
    open.index = -1
    render(<CostTrendChart data={[{ date: '2026-11-12', compute: 1, storage: 0, database: 0, network: 0, other: 0, total: 1, lineItems: 2, provisional: false }]} dateRange="7d" onDateRangeChange={() => {}} now={NOW} />)
    expect(await screen.findByText('Nov 12')).toBeInTheDocument()
    await screen.findByText('AWS cost trend')
    expect(screen.queryByTestId('cost-trend-updating-legend')).toBeNull()
  })
})

describe('review L-1: the "so far" amount has a thousands separator, as on Costs and Efficiency', () => {
  it('an updating day of $1,234.50: "Still updating · $1,234.50 so far. …", the same string the Costs Spend Trend builds', async () => {
    const { costsTrendTooltipLines } = await import('../../../app/(app)/costs/trend-chart-data')
    open.index = 1
    render(<CostTrendChart data={[
      // netTotal as the backend sends it (PR B1): positive-only, so it equals total.
      { date: '2026-11-12', compute: 900, storage: 0, database: 0, network: 0, other: 0, total: 900, netTotal: 900, lineItems: 8, reportState: 'final', provisional: false },
      { date: '2026-11-13', compute: 1234.5, storage: 0, database: 0, network: 0, other: 0, total: 1234.5, netTotal: 1234.5, lineItems: 8, reportState: 'updating', provisional: true },
    ]} dateRange="7d" onDateRangeChange={() => {}} now={NOW} />)
    const tip = await screen.findByText('Still updating · $1,234.50 so far. AWS Cost Explorer may still add charges.')
    expect(tip).toBeInTheDocument()
    expect(costsTrendTooltipLines({ reportState: 'updating', total: 1234.5 }, 'day')).toEqual([tip.textContent])
  })
})

describe('currency truth (FD-7)', () => {
  const MESSAGE = "Cost Explorer returned a currency that DevControl can't show here."
  const draw = (flaggedDate: string | null) => {
    open.index = -1
    const data = REAL.map((p) => (p.date === flaggedDate ? { ...p, currencyNotUsd: true } : p))
    return render(<CostTrendChart data={data as never} dateRange="7d" onDateRangeChange={() => {}} now={NOW} />)
  }

  it('a shown day not all in USD: the message, no chart, no amount', () => {
    const { container } = draw('2026-11-12')
    expect(screen.getByText(MESSAGE)).toBeInTheDocument()
    expect(container.querySelector('.recharts-surface')).toBeNull()
    // The subtitle's fixed "shown as $0." note is the only "$" left.
    expect(container.textContent!.replace('are shown as $0.', '')).not.toContain('$')
  })

  it.each([['all USD', null], ['only a day that is not drawn (Nov 9)', '2026-11-09']])('%s: the chart as before', (_label, date) => {
    const { container } = draw(date)
    expect(screen.queryByText(MESSAGE)).toBeNull()
    expect(container.querySelector('.recharts-surface')).not.toBeNull()
  })
})
