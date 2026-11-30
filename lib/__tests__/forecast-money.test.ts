/**
 * F1 §8: Forecast money is US dollars to the cent, en-US whatever the
 * browser locale, never a bare toLocaleString(). A recorded amount under half
 * a cent is "<$0.01" (there was spend); a projected one is "$0.00", an
 * estimate (never "<$0.01" or "—"). Below zero is a true minus sign.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { forecastDay, formatProjectedUsd, formatRecordedUsd, formatSignedUsd, MINUS } from '../forecast-money'

afterEach(() => vi.restoreAllMocks())

describe('formatRecordedUsd', () => {
  it.each([
    [0.613, '$0.61'],
    [22.781, '$22.78'],
    [1234.5, '$1,234.50'],
    [-0.08, `${MINUS}$0.08`],
    [-461.25, `${MINUS}$461.25`],
    [0, '$0.00'],
    [-0, '$0.00'],
    [-0.0049, '$0.00'],
    [0.004, '<$0.01'],
    [0.005, '$0.01'],
  ])('%s -> %s', (amount, text) => {
    expect(formatRecordedUsd(amount)).toBe(text)
  })

  it('missing or not a number is "—", never "$NaN"', () => {
    expect([formatRecordedUsd(NaN), formatRecordedUsd(undefined), formatRecordedUsd(null), formatRecordedUsd(Infinity)]).toEqual(['—', '—', '—', '—'])
  })
})

describe('formatProjectedUsd', () => {
  it('a projection under half a cent is "$0.00" (an estimate), never "<$0.01" or "—"', () => {
    expect([formatProjectedUsd(0.004), formatProjectedUsd(0.0001), formatProjectedUsd(0)]).toEqual(['$0.00', '$0.00', '$0.00'])
  })

  it('two decimals, thousands separator', () => {
    expect([formatProjectedUsd(19.4712), formatProjectedUsd(58.2049), formatProjectedUsd(12345.678)]).toEqual(['$19.47', '$58.20', '$12,345.68'])
  })
})

describe('formatSignedUsd', () => {
  it('signs a change; the zero case has no sign', () => {
    expect([formatSignedUsd(3.2), formatSignedUsd(-1.05), formatSignedUsd(-0.001), formatSignedUsd(NaN)]).toEqual(['+$3.20', `${MINUS}$1.05`, '$0.00', '—'])
  })
})

describe('locale safety', () => {
  it('never calls Number#toLocaleString (a de-DE browser would make $22.781 read "$22,781")', () => {
    const spy = vi.spyOn(Number.prototype, 'toLocaleString').mockImplementation(function (this: number) { return 'LOCALE' })
    expect([formatRecordedUsd(22.781), formatProjectedUsd(22.781), formatSignedUsd(22.781)]).toEqual(['$22.78', '$22.78', '+$22.78'])
    expect(spy).not.toHaveBeenCalled()
  })

  it('days are en-US UTC ("Nov 5") wherever the browser is', () => {
    expect(forecastDay(new Date('2026-11-05T00:00:00.000Z'))).toBe('Nov 5')
  })
})
