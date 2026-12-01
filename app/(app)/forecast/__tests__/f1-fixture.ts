/**
 * An F1 forecast in the approved mock's shape (mock v2, Nov 30): 86 finished
 * days Sep 4 .. Nov 28 at $0.61 a day, one credit day (Nov 13, −$0.08), one
 * spike day (Nov 5, $1.38); today Nov 30 (Nov 29 still updating, so it is
 * predicted); a slowly rising daily projection from Nov 29 to Feb 27. The
 * 30- and 90-day totals are summed over their windows, as the backend does.
 */
import type { CostForecast } from '@/types/forecast.types'

const utc = (d: string) => new Date(`${d}T00:00:00.000Z`)
const DAY = 86_400_000

/**
 * The same forecast as a pre-F1 backend (1a3d0d50) answered it, after the
 * page's service parsed it: none of the F1 fields (basis, historyUsed,
 * dailyRange, next30Days, next90Days, aiSummarySource, aiTextChecked), the
 * old confidence / volatility / trend fields, and the old unchecked model text.
 */
export function preF1Forecast(): CostForecast {
  const { basis, historyUsed, dailyRange, next30Days, next90Days, aiSummarySource, aiTextChecked, ...rest } = f1Forecast()
  void basis; void historyUsed; void dailyRange; void next30Days; void next90Days; void aiSummarySource; void aiTextChecked
  return {
    ...rest,
    predictedYear: rest.predicted90Day * 4,
    growthRate: 8.2, trend: 'increasing', seasonality: false, volatility: 12, confidence: 85, confidenceInterval: { lower: 0.2, upper: 1.1 },
    aiSummary: 'Your AWS costs are projected to grow at 8.2% with 85% confidence, driven by EC2.',
    aiRisks: ['Budget overruns are likely if growth continues.'],
    aiRecommendations: ['Purchase Reserved Instances for steady workloads.'],
  } as unknown as CostForecast
}

export function f1Forecast(overrides: Partial<CostForecast> = {}): CostForecast {
  const historicalData = Array.from({ length: 86 }, (_, i) => {
    const date = new Date(utc('2026-09-04').getTime() + i * DAY)
    const key = date.toISOString().slice(0, 10)
    return { date, value: key === '2026-11-13' ? -0.08 : key === '2026-11-05' ? 1.38 : 0.61, actual: true }
  })
  // Nov 29 (lead day) .. Feb 27: 91 days.
  const predictions = Array.from({ length: 91 }, (_, i) => ({ date: new Date(utc('2026-11-29').getTime() + i * DAY), value: 0.64 + i * 0.001, actual: false }))
  const ahead = predictions.slice(1)
  const sum = (n: number) => ahead.slice(0, n).reduce((s, p) => s + p.value, 0)
  return {
    id: 'f-1',
    organizationId: '00000000-0000-4000-8000-000000000001',
    generatedAt: new Date('2026-11-30T14:10:00'),
    basis: 'net',
    historicalData,
    historicalStartDate: utc('2026-09-04'),
    historicalEndDate: utc('2026-11-28'),
    historicalAverage: 0.611,
    historicalTotal: 52.54,
    historyUsed: { finishedDays: 86, startDate: utc('2026-09-04'), endDate: utc('2026-11-28') },
    dailyRange: { low: -0.08, lowDate: utc('2026-11-13'), high: 1.38, highDate: utc('2026-11-05') },
    predictions,
    predictionStartDate: utc('2026-11-29'),
    predictionEndDate: utc('2027-02-27'),
    forecastStartDate: utc('2026-11-30'),
    next30Days: { start: utc('2026-11-30'), end: utc('2026-12-29'), days: 30 },
    next90Days: { start: utc('2026-11-30'), end: utc('2027-02-27'), days: 90 },
    forecastPeriod: '90d',
    forecastMethod: 'ensemble',
    predicted30Day: sum(30),
    predicted60Day: sum(60),
    predicted90Day: sum(90),
    predictedQuarter: sum(90),
    aiSummary: 'Your net spend averaged about $0.61 a day over the last 86 finished days, after credits and refunds. At that pace, the next 30 days come to about $19.64. One day ended below $0 because of a credit.',
    aiSummarySource: 'model',
    aiTextChecked: true,
    aiRisks: [
      'One day (Nov 13) ended below $0 because of credits or refunds (−$0.08). The projection is built on this net history, so spend may be higher if credits stop.',
      'A single spike day (Nov 5, $1.38) was more than twice the daily average ($0.61).',
    ],
    aiRecommendations: ['Review the Nov 5 spike in Costs to see which service caused it.'],
    modelVersion: '1.1.0',
    ...overrides,
  }
}
