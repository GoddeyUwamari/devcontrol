/**
 * F1 on the page (approved mock v2): the 30-day figure first; Next 90 days;
 * History used and Daily range in place of Confidence and Volatility; the
 * summary says who wrote it; Risks and Recommendations only from evidence,
 * with truthful empty states; Alerts are a "coming soon" status, not a
 * control; money is two decimals, en-US, a sub-half-cent projection "$0.00".
 */
import { readFileSync } from 'fs'
import { join } from 'path'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { f1Forecast, preF1Forecast } from './f1-fixture'

const getForecast = vi.hoisted(() => vi.fn())
const push = vi.hoisted(() => vi.fn())

vi.mock('next/navigation', () => ({ useRouter: () => ({ push }) }))
vi.mock('@/lib/hooks/use-plan', () => ({
  usePlan: () => ({ status: 'known', isKnown: true, isFree: false, isStarter: true, isPro: true, isEnterprise: false, tier: 'pro', canAccess: () => true }),
}))
vi.mock('@/lib/services/forecast.service', () => ({ forecastService: { getForecast, generateScenario: vi.fn() } }))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }))
vi.mock('@/lib/services/aws-accounts.service', () => ({ default: { getAccountsAndConnection: async () => ({ accounts: [{ id: 'a', status: 'active' }], connection: 'connected' }) } }))

import ForecastPage from '../page'

const renderPage = () => render(
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><ForecastPage /></QueryClientProvider>
)

const PAGE_SOURCE = readFileSync(join(__dirname, '..', 'page.tsx'), 'utf8')

beforeEach(() => {
  getForecast.mockReset()
  push.mockReset()
})

describe('KPI cards', () => {
  it('Next 30 days: the window and the canonical amount to the cent, labelled an estimate', async () => {
    const f = f1Forecast()
    getForecast.mockResolvedValue(f)
    renderPage()
    const card = await screen.findByTestId('forecast-next-30')
    expect(card).toHaveTextContent('Next 30 days · Nov 30 – Dec 29')
    expect(card).toHaveTextContent(`$${f.predicted30Day.toFixed(2)}`)
    expect(card).toHaveTextContent('Estimate from recent net spend · never below $0 · not a bill')
  })

  it('Next 90 days: its own canonical amount, and a month as a third of it', async () => {
    const f = f1Forecast({ predicted30Day: 10, predicted90Day: 58.2049 })
    getForecast.mockResolvedValue(f)
    renderPage()
    const card = await screen.findByTestId('forecast-next-90')
    expect(card).toHaveTextContent('Next 90 days')
    expect(card).toHaveTextContent('$58.20')
    expect(card).toHaveTextContent('Same estimate, 90 days · ~$19.40 a month')
    // Not three times the 30-day figure.
    expect(card).not.toHaveTextContent('$30.00')
  })

  it('a projection under half a cent shows "$0.00" (an estimate), never "<$0.01" or "—"', async () => {
    getForecast.mockResolvedValue(f1Forecast({ predicted30Day: 0.003, predicted90Day: 0.004 }))
    renderPage()
    const card = await screen.findByTestId('forecast-next-30')
    expect(card).toHaveTextContent('$0.00')
    expect(card).toHaveTextContent('Estimate')
    expect(card.textContent).not.toMatch(/<\$0\.01|—/)
    expect(screen.getByTestId('forecast-next-90')).toHaveTextContent('$0.00')
  })

  it('History used: finished days and the actual period (not assumed to end yesterday)', async () => {
    getForecast.mockResolvedValue(f1Forecast())
    renderPage()
    const card = await screen.findByTestId('forecast-history-used')
    expect(card).toHaveTextContent('History used')
    expect(card).toHaveTextContent('86 finished days')
    expect(card).toHaveTextContent('Sep 4 – Nov 28 · later days still updating')
  })

  it('Daily range: the lowest and highest finished day, a credit day below $0; not a forecast range', async () => {
    getForecast.mockResolvedValue(f1Forecast())
    renderPage()
    const card = await screen.findByTestId('forecast-daily-range')
    expect(card).toHaveTextContent('−$0.08 to $1.38')
    expect(card).toHaveTextContent('Lowest and highest finished day (net, past). Not a forecast range.')
  })

  it('no Confidence or Volatility card, and no reliability or predictability claim', async () => {
    getForecast.mockResolvedValue(f1Forecast())
    renderPage()
    await screen.findByTestId('forecast-next-30')
    const text = document.body.textContent ?? ''
    for (const claim of ['Confidence', 'Volatility', 'High reliability', 'Predictable billing', 'confidence']) expect([claim, text.includes(claim)]).toEqual([claim, false])
  })

  it('an older backend without the F1 fields: "—", not a crash or a made-up figure', async () => {
    getForecast.mockResolvedValue(f1Forecast({ historyUsed: undefined, dailyRange: undefined }))
    renderPage()
    expect(await screen.findByTestId('forecast-history-used')).toHaveTextContent('—')
    expect(screen.getByTestId('forecast-daily-range')).toHaveTextContent('—')
  })
})

describe('summary', () => {
  it("the model's checked text: says it was written by AI and checked", async () => {
    getForecast.mockResolvedValue(f1Forecast())
    renderPage()
    expect(await screen.findByTestId('forecast-summary-source')).toHaveTextContent('Written by AI. Every dollar figure is checked against this forecast.')
    expect(screen.getByTestId('forecast-summary')).toHaveTextContent('Forecast summary')
    expect(screen.getByTestId('forecast-summary')).toHaveTextContent('Linear trend')
  })

  it('the template (the model text failed a check): does not say "Written by AI"', async () => {
    getForecast.mockResolvedValue(f1Forecast({ aiSummarySource: 'template', aiSummary: 'Your net spend averaged $0.61 a day.' }))
    renderPage()
    const source = await screen.findByTestId('forecast-summary-source')
    expect(source).toHaveTextContent("Written from this forecast's figures.")
    expect(source).not.toHaveTextContent('Written by AI')
  })

  // Review N-1 / N-3 (Q15): only the backend's explicit aiTextChecked earns the "checked" label.
  it('an older backend (no aiTextChecked): a neutral label that claims no check, even for its model text', async () => {
    getForecast.mockResolvedValue(f1Forecast({ aiTextChecked: undefined }))
    renderPage()
    const source = await screen.findByTestId('forecast-summary-source')
    expect(source).toHaveTextContent("Not checked against this forecast's figures.")
    expect(source).not.toHaveTextContent('Written by AI')
    expect(source).not.toHaveTextContent('Every dollar figure is checked')
    expect(source).not.toHaveTextContent("Written from this forecast's figures.")
  })

  it('aiTextChecked false: the same neutral label', async () => {
    getForecast.mockResolvedValue(f1Forecast({ aiTextChecked: false }))
    renderPage()
    expect(await screen.findByTestId('forecast-summary-source')).toHaveTextContent("Not checked against this forecast's figures.")
  })

  it('an empty summary is not replaced by invented text', async () => {
    getForecast.mockResolvedValue(f1Forecast({ aiSummary: '' }))
    renderPage()
    const summary = await screen.findByTestId('forecast-summary')
    expect(summary).toHaveTextContent('No summary for this forecast.')
    expect(summary.textContent).not.toMatch(/EC2|S3|stable/)
  })
})

describe('deploy order: this page against a pre-F1 backend', () => {
  it('renders without crashing: "—" for the F1 cards, no "undefined" or "NaN", and no checked label on the old text', async () => {
    getForecast.mockResolvedValue(preF1Forecast())
    renderPage()
    expect(await screen.findByTestId('forecast-history-used')).toHaveTextContent('—')
    expect(screen.getByTestId('forecast-daily-range')).toHaveTextContent('—')
    expect(screen.getByTestId('forecast-next-30')).toHaveTextContent('Next 30 days · Nov 30 – Dec 29')
    expect(screen.getByTestId('forecast-summary-source')).toHaveTextContent("Not checked against this forecast's figures.")
    expect(document.body.textContent).not.toMatch(/undefined|NaN|Every dollar figure is checked|Confidence|Volatility/)
  })

  it('a missing or malformed answer (the service rejects it): the error card, not a crash', async () => {
    getForecast.mockRejectedValue(new Error('Unexpected forecast response'))
    renderPage()
    expect(await screen.findByText('Unable to Load Forecast')).toBeInTheDocument()
  })
})

describe('risks and recommendations', () => {
  it('evidence items are listed', async () => {
    getForecast.mockResolvedValue(f1Forecast())
    renderPage()
    expect(await screen.findByTestId('forecast-risks')).toHaveTextContent('A single spike day (Nov 5, $1.38)')
    expect(screen.getByTestId('forecast-recommendations')).toHaveTextContent('Review the Nov 5 spike in Costs')
  })

  it('no evidence: truthful empty states that say what was not checked, never "no risk"', async () => {
    getForecast.mockResolvedValue(f1Forecast({ aiRisks: [], aiRecommendations: [] }))
    renderPage()
    expect(await screen.findByTestId('forecast-risks-empty')).toHaveTextContent('No finished day ended below $0 or was more than twice the daily average. Resources and cost findings are not part of this forecast.')
    expect(screen.getByTestId('forecast-recommendations-empty')).toHaveTextContent('Nothing to review from the finished history. Cost findings are not part of this forecast.')
    expect(document.body.textContent).not.toMatch(/No significant risks/i)
  })
})

describe('alerts', () => {
  it('"Coming soon" is a status: no button, link or focusable control, and clicking it does nothing', async () => {
    getForecast.mockResolvedValue(f1Forecast())
    renderPage()
    const section = await screen.findByTestId('forecast-alerts-coming-soon')
    expect(section).toHaveTextContent('Forecast-based budget alerts')
    expect(section).toHaveTextContent('Coming soon')
    expect(section).toHaveTextContent('Get notified before spend passes your forecast. Not available yet.')
    expect(section.querySelectorAll('button, a, [role="button"], [tabindex], [onclick]')).toHaveLength(0)
    expect(within(section).queryAllByRole('button')).toHaveLength(0)
    fireEvent.click(section)
    fireEvent.click(within(section).getAllByText('Coming soon')[0])
    expect(push).not.toHaveBeenCalled()
    expect(document.body.textContent).not.toMatch(/Create alert|Create forecast-based budget alert|threshold/i)
  })

  it('the page has no alert navigation', () => {
    expect(PAGE_SOURCE).not.toMatch(/observability\/alerts|router\.push|useRouter/)
  })
})

describe('chart text', () => {
  it('names its unit ($ per day) and the net basis; legend "Historical (net)" and "Projected"', async () => {
    getForecast.mockResolvedValue(f1Forecast())
    renderPage()
    const unit = await screen.findByTestId('forecast-chart-unit')
    expect(unit).toHaveTextContent('$ per day · last 30 finished days of history (net of credits and refunds), then the next 30 days projected (never below $0)')
    expect(screen.getByText('Historical (net)')).toBeInTheDocument()
    expect(screen.getByText('Projected')).toBeInTheDocument()
    expect(screen.getByText('Daily spend and projection')).toBeInTheDocument()
  })

  it('keeps the note that later days are predicted, from the actual last finished day', async () => {
    getForecast.mockResolvedValue(f1Forecast())
    renderPage()
    expect(await screen.findByTestId('forecast-history-end')).toHaveTextContent('Actual spend through Nov 28, the last day AWS Cost Explorer has finished. Later days are predicted. Next 30 days counts from today (Nov 30).')
  })
})

// Review S-3: the drawn y-axis labels, at the chart's measured width on the desktop (1280) and phone (390) pages.
describe('y-axis labels as drawn', () => {
  afterEach(() => vi.unstubAllGlobals())

  /** The chart at `width` px: each y label's text and height on the page, top first. */
  async function labels(width: number, day?: number) {
    vi.stubGlobal('ResizeObserver', class {
      constructor(private readonly report: (entries: Array<{ contentRect: { width: number; height: number } }>) => void) {}
      observe() { this.report([{ contentRect: { width, height: 300 } }]) }
      unobserve() {}
      disconnect() {}
    })
    const f = f1Forecast()
    if (day !== undefined) f.historicalData = f.historicalData.map((p) => (new Date(p.date).toISOString().startsWith('2026-11-13') ? { ...p, value: day } : p))
    getForecast.mockResolvedValue(f)
    const { container } = renderPage()
    const read = () => [...container.querySelectorAll('.recharts-cartesian-axis-tick-value')].filter((t) => t.textContent?.includes('$'))
      .map((t) => ({ text: t.textContent, y: Number(t.getAttribute('y')) })).sort((a, b) => a.y - b.y)
    await waitFor(() => expect(read().length).toBeGreaterThan(0))
    return read()
  }
  const gaps = (ls: Array<{ y: number }>) => ls.slice(1).map((l, i) => l.y - ls[i].y)
  /** The chart text is 12 px. */
  const TEXT = 12

  it.each([
    ['desktop, positive only', 1118, 0.61, ['$1.50', '$1.00', '$0.50', '$0.00']],
    ['desktop, a small negative day (the mock)', 1118, undefined, ['$1.50', '$1.00', '$0.50', '$0.00', '−$0.25']],
    ['desktop, a −$25 day', 1118, -25, ['$10.00', '$0.00', '−$10.00', '−$20.00', '−$30.00']],
    ['desktop, a −$500 day', 1118, -500, ['$200', '$0', '−$200', '−$400', '−$600']],
    ['phone, positive only', 308, 0.61, ['$1.50', '$0']],
    ['phone, a small negative day (the mock)', 308, undefined, ['$1.50', '$0', '−$0.25']],
    ['phone, a −$25 day', 308, -25, ['$10.00', '$0', '−$30.00']],
    ['phone, a −$500 day', 308, -500, ['$200', '$0', '−$600']],
  ])('%s: these labels, none overlapping', async (_name, width, day, texts) => {
    const drawn = await labels(width, day)
    expect(drawn.map((l) => l.text)).toEqual(texts)
    expect(Math.min(...gaps(drawn))).toBeGreaterThanOrEqual(TEXT)
  })
})

describe('money and source', () => {
  // Review S-2: the y axis uses the compact tick text and a width from its labels, not cents at a fixed 56 px.
  it('the y axis uses the compact tick text and a width derived from its labels', () => {
    expect(PAGE_SOURCE).toMatch(/tickFormatter=\{yTickText\}/)
    expect(PAGE_SOURCE).toMatch(/formatYAxisTick\(v, yTicks\)/)
    expect(PAGE_SOURCE).toMatch(/width=\{yAxisWidth\(yTicks\.map\(yTickText\)\)\}/)
    expect(PAGE_SOURCE).not.toMatch(/width=\{56\}/)
  })

  it('no bare toLocaleString, no ×30 run rate, no uncertainty band in the page', () => {
    expect(PAGE_SOURCE).not.toMatch(/\.toLocaleString\(/)
    expect(PAGE_SOURCE).not.toMatch(/\*\s*30\b/)
    expect(PAGE_SOURCE).not.toMatch(/confidenceInterval|dataKey="upper"|dataKey="lower"|\/mo`/)
  })

  it('scenario amounts are two decimals, signed, and a missing percentage is "—"', async () => {
    const { forecastService } = await import('@/lib/services/forecast.service')
    ;(forecastService.generateScenario as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: 's', organizationId: 'o', type: 'optimization', name: 'Cost Optimization (-$500/mo)', description: 'd',
      baselineCost: 0, scenarioCost: 0, costDelta: -461.254, costDeltaPercent: -Infinity, predictions: [], predicted30Day: 0, predicted90Day: 0,
      aiAnalysis: 'a', aiRecommendations: [], createdAt: new Date(),
    })
    getForecast.mockResolvedValue(f1Forecast())
    renderPage()
    fireEvent.click(await screen.findByText('What-If Scenarios'))
    fireEvent.click(await screen.findByText('Optimization'))
    expect((await screen.findAllByText('−$461.25')).length).toBeGreaterThan(0)
    expect(document.body.textContent).not.toMatch(/\$-461|461\.254|-Infinity|NaN/)
  })
})
