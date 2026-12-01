/**
 * Deploy order (F1 fix round): the F1 page reads whichever backend answers.
 *   - A pre-F1 backend (1a3d0d50): parsed, with none of the F1 fields and no
 *     `aiTextChecked`, so the page claims no check (review N-1).
 *   - A missing or malformed answer: an error the page shows as its error
 *     card, never a crash while drawing.
 *   - The F1 backend: `aiTextChecked` and the F1 dates come through.
 * The fetch is a stub; no network.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { forecastService } from '../forecast.service'
import { f1Forecast, preF1Forecast } from '@/app/(app)/forecast/__tests__/f1-fixture'

const fetchSpy = vi.fn()
const answer = (body: unknown) => fetchSpy.mockResolvedValue({ ok: true, status: 200, json: async () => body })
/** The JSON a backend sends (dates become strings). */
const wire = (value: unknown) => JSON.parse(JSON.stringify(value))

beforeEach(() => {
  localStorage.setItem('accessToken', 'test-access-token')
  vi.stubGlobal('fetch', fetchSpy)
  fetchSpy.mockReset()
})
afterEach(() => {
  vi.unstubAllGlobals()
  localStorage.clear()
})

describe('forecastService.getForecast across deploy order', () => {
  it('a pre-F1 backend answer is parsed: no F1 fields, no aiTextChecked, its lists kept', async () => {
    answer({ success: true, forecast: wire(preF1Forecast()) })
    const f = await forecastService.getForecast('90d')
    expect(f.aiTextChecked).toBeUndefined()
    expect(f.aiSummarySource).toBeUndefined()
    expect(f.historyUsed).toBeUndefined()
    expect(f.dailyRange).toBeUndefined()
    expect(f.next30Days).toBeUndefined()
    expect(f.historicalEndDate).toBeInstanceOf(Date)
    expect(f.historicalData[0].date).toBeInstanceOf(Date)
    expect(f.aiRisks).toEqual(['Budget overruns are likely if growth continues.'])
  })

  it('the F1 backend answer: aiTextChecked and the F1 dates come through', async () => {
    answer({ success: true, forecast: wire(f1Forecast()) })
    const f = await forecastService.getForecast('90d')
    expect(f.aiTextChecked).toBe(true)
    expect(f.aiSummarySource).toBe('model')
    expect(f.next30Days!.start).toBeInstanceOf(Date)
    expect(f.historyUsed!.finishedDays).toBe(86)
  })

  it('missing lists become empty lists, never undefined (the page reads .length)', async () => {
    const { aiRisks, aiRecommendations, aiSummary, ...rest } = wire(f1Forecast())
    void aiRisks; void aiRecommendations; void aiSummary
    answer({ success: true, forecast: rest })
    const f = await forecastService.getForecast('90d')
    expect([f.aiRisks, f.aiRecommendations, f.aiSummary]).toEqual([[], [], ''])
  })

  it.each([
    ['no forecast at all', { success: true }],
    ['a forecast with no history list', { success: true, forecast: { ...wire(f1Forecast()), historicalData: undefined } }],
    ['a forecast with no predictions list', { success: true, forecast: { ...wire(f1Forecast()), predictions: null } }],
    ['a forecast with no last finished day', { success: true, forecast: { ...wire(f1Forecast()), historicalEndDate: undefined } }],
  ])('%s: rejected as an error (the page shows its error card)', async (_name, body) => {
    answer(body)
    await expect(forecastService.getForecast('90d')).rejects.toThrow('Unexpected forecast response')
  })
})
