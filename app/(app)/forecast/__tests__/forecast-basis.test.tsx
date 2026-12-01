/**
 * F1 (founder rulings 2026-11-30, approved mock v2): the forecast is projected
 * from AWS Cost Explorer daily NET spend (credits and refunds netted in, never
 * floored), and the projection is floored at $0. A real forecast says so with
 * the approved line; the shared floored-trend note (TREND_TOTALS_NOTE, still
 * used by Costs) is no longer the Forecast's basis and is not shown. The demo
 * forecast does not claim a Cost Explorer basis at all.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'

const getForecast = vi.hoisted(() => vi.fn())

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }))
vi.mock('@/lib/hooks/use-plan', () => ({
  usePlan: () => ({ status: 'known', isKnown: true, isFree: false, isStarter: true, isPro: true, isEnterprise: false, tier: 'pro', canAccess: () => true }),
}))
vi.mock('@/lib/services/forecast.service', () => ({ forecastService: { getForecast, generateScenario: vi.fn() } }))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))
// PR4a: /forecast reads the connection first; these cases are a connected organization.
vi.mock('@/lib/services/aws-accounts.service', () => ({ default: { getAccountsAndConnection: async () => ({ accounts: [{ id: 'a', status: 'active' }], connection: 'connected' }) } }))

import ForecastPage from '../page'
import { TREND_TOTALS_NOTE } from '@/lib/cost-trend-basis'

/** The page needs a QueryClient since PR4a (the connection query). */
const renderPage = () => render(
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><ForecastPage /></QueryClientProvider>
)

function forecast(organizationId: string) {
  const day = (d: string, value: number) => ({ date: new Date(d), value, actual: true })
  return {
    id: 'f-1',
    organizationId,
    generatedAt: new Date('2026-10-01T00:00:00Z'),
    historicalData: [day('2026-09-29', 10), day('2026-09-30', 11)],
    historicalStartDate: new Date('2026-09-29T00:00:00Z'),
    historicalEndDate: new Date('2026-09-30T00:00:00Z'),
    historicalAverage: 10.5,
    historicalTotal: 21,
    predictions: [{ date: new Date('2026-10-01'), value: 12, actual: false }],
    predictionStartDate: new Date('2026-10-01T00:00:00Z'),
    predictionEndDate: new Date('2026-10-30T00:00:00Z'),
    forecastPeriod: '90d',
    forecastMethod: 'ensemble',
    predicted30Day: 330,
    predicted60Day: 660,
    predicted90Day: 990,
    predictedQuarter: 990,
    predictedYear: 3960,
    growthRate: 1,
    trend: 'stable',
    seasonality: false,
    volatility: 10,
    confidence: 80,
    confidenceInterval: { lower: 300, upper: 360 },
    aiSummary: 'Summary',
    aiRisks: [],
    aiRecommendations: [],
    modelVersion: 'test',
  }
}

beforeEach(() => {
  getForecast.mockReset()
})

describe('/forecast basis', () => {
  it('a real forecast says it is projected from Cost Explorer daily net spend, and that the projection is never below $0', async () => {
    getForecast.mockResolvedValue(forecast('00000000-0000-4000-8000-000000000001'))
    renderPage()
    const basis = await screen.findByTestId('forecast-basis')
    expect(basis.textContent).toBe('Projected from AWS Cost Explorer daily net spend, after credits and refunds. Days below $0 contribute $0 to the projection, and the projection is never shown below $0.')
    // The shared floored-trend note is not the Forecast's basis any more (and is itself unchanged: cost-trend-basis).
    expect(document.body.textContent).not.toContain(TREND_TOTALS_NOTE)
    expect(document.body.textContent).not.toContain('amounts below $0 count as $0')
  })

  it('the demo forecast makes no Cost Explorer claim', async () => {
    getForecast.mockResolvedValue(forecast('demo'))
    renderPage()
    await screen.findByText('Cost Forecasting')
    expect(screen.queryByTestId('forecast-basis')).toBeNull()
  })
})
