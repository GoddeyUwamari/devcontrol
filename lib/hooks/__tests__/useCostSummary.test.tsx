/**
 * DAY1-D10/D11 (day1-step1.md §E): a page left open across 00:00 UTC on the
 * 1st asks for the new month by itself -- the cost summary's key holds the
 * UTC day, which re-renders at midnight UTC -- so November's cached
 * month-to-date figure is never shown as December's, without a reload. And
 * an answer whose month is older than this browser's UTC month is shown as
 * sent (its own period) and refetched once. Synthetic data only.
 */
import { describe, it, expect, vi, afterEach } from 'vitest'
import { act, render, screen } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { CostSummary } from '@/lib/types'

const getCostSummary = vi.hoisted(() => vi.fn())
vi.mock('@/lib/services/platform-stats.service', () => ({ platformStatsService: { getCostSummary } }))

import { BILLING_SCOPE_REFETCH_DELAY_MS, costSummaryKey, msUntilNextUtcMidnight, useCostSummary, utcDayOf } from '../useCostSummary'

function summaryFor(month: string, start: string, endExclusive: string): CostSummary {
  return {
    spend: {
      state: 'available', source: 'AWS Cost Explorer', provenance: 'actual', asOf: null, coverage: null, reason: null,
      period: { kind: 'range', start, endExclusive },
      data: {
        amount: null, basis: 'billed_month_to_date', lastDayInProgress: true,
        monthState: {
          version: 1, state: 'no_billed_days_yet', period: { month, start, endExclusive, calendar: 'UTC' }, amount: null, amountUsable: false,
          costBasis: 'unblended_net_after_credits', lineItems: 0, finishedThrough: '2026-11-29', billedThrough: null, ceEstimated: null, asOf: null, reason: null, previousMonth: null,
        },
      },
    },
    monthOverMonth: { state: 'unavailable', source: 'x', provenance: null, asOf: null, coverage: null, reason: 'fixture', data: null },
  }
}

function Probe() {
  // The Dashboard's options: long staleTime and no refetch on mount or focus.
  const q = useCostSummary('org-1', { enabled: true, staleTime: 4 * 60 * 60 * 1000, gcTime: 24 * 60 * 60 * 1000, refetchOnMount: false, refetchOnWindowFocus: false, retry: false })
  return <p data-testid="month">{q.data?.spend.data?.monthState?.period.month ?? 'none'}</p>
}

function renderProbe() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(<QueryClientProvider client={client}><Probe /></QueryClientProvider>)
  return client
}

afterEach(() => {
  vi.useRealTimers()
  getCostSummary.mockReset()
})

describe('UTC day helpers', () => {
  it('utcDayOf is the UTC calendar date, whatever the browser zone', () => {
    expect(utcDayOf(Date.parse('2026-11-30T23:59:59Z'))).toBe('2026-11-30')
    expect(utcDayOf(Date.parse('2026-12-01T00:00:00Z'))).toBe('2026-12-01')
  })

  it('msUntilNextUtcMidnight', () => {
    expect(msUntilNextUtcMidnight(Date.parse('2026-11-30T23:59:30Z'))).toBe(30_000)
    expect(msUntilNextUtcMidnight(Date.parse('2026-12-01T00:00:00Z'))).toBe(24 * 3600_000)
  })

  it('the key is organization, then UTC day', () => {
    expect(costSummaryKey('org-1', '2026-12-01')).toEqual(['platform-cost-summary', 'org-1', '2026-12-01'])
  })
})

describe('a tab left open across 00:00 UTC on Dec 1', () => {
  it('asks for December by itself; November is never shown as this month after midnight', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    vi.setSystemTime(new Date('2026-11-30T23:59:30Z'))
    getCostSummary.mockResolvedValueOnce(summaryFor('2026-11', '2026-11-01', '2026-12-01'))
    getCostSummary.mockResolvedValueOnce(summaryFor('2026-12', '2026-12-01', '2026-12-02'))
    const client = renderProbe()
    expect(await screen.findByText('2026-11')).toBeInTheDocument()
    expect(getCostSummary).toHaveBeenCalledTimes(1)

    // Midnight UTC passes with the page still open (no reload, no remount).
    await act(async () => { await vi.advanceTimersByTimeAsync(31_000 + 1_000) })

    expect(await screen.findByText('2026-12')).toBeInTheDocument()
    expect(getCostSummary).toHaveBeenCalledTimes(2)
    expect(client.getQueryCache().findAll({ queryKey: ['platform-cost-summary'] }).map((q) => q.queryKey)).toEqual([
      ['platform-cost-summary', 'org-1', '2026-11-30'],
      ['platform-cost-summary', 'org-1', '2026-12-01'],
    ])
  })
})

describe('an answer from an earlier month than the browser\'s UTC month (DAY1-D11)', () => {
  it('is shown as sent, then refetched once', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    vi.setSystemTime(new Date('2026-12-01T00:05:00Z'))
    getCostSummary.mockResolvedValueOnce(summaryFor('2026-11', '2026-11-01', '2026-12-01'))
    getCostSummary.mockResolvedValue(summaryFor('2026-12', '2026-12-01', '2026-12-02'))
    renderProbe()
    expect(await screen.findByText('2026-12')).toBeInTheDocument()
    expect(getCostSummary).toHaveBeenCalledTimes(2)
  })

  it('a stale answer that stays stale is not refetched in a loop', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    vi.setSystemTime(new Date('2026-12-01T00:05:00Z'))
    getCostSummary.mockResolvedValue(summaryFor('2026-11', '2026-11-01', '2026-12-01'))
    renderProbe()
    expect(await screen.findByText('2026-11')).toBeInTheDocument()
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000) })
    expect(getCostSummary).toHaveBeenCalledTimes(2)
  })
})

// ─── Review N-3 follow-up: billingScopePending ───────────────────────────────
// The day's first summary usually comes back before the billing-scope read has finished; it then
// carries billingScopePending: true and the page asks exactly once more, ~5 s later.
describe('billingScopePending: one more request, at most once', () => {
  type Scope = boolean | 'unknown'
  /** December's summary (the browser's month, so the month-roll refetch stays out of it), with a scope. */
  function decemberSummary(consolidatedBilling: Scope, pending: boolean): CostSummary {
    const base = summaryFor('2026-12', '2026-12-01', '2026-12-06')
    const scope = { kind: 'cost_explorer', connectedAccountId: null, linkedAccountFilter: 'none', regions: 'all', consolidatedBilling, ...(consolidatedBilling === true ? { linkedAccountCount: 3 } : {}) }
    return { ...base, spend: { ...base.spend, scope } as CostSummary['spend'], ...(pending ? { billingScopePending: true as const } : {}) }
  }

  function ScopeProbe({ id = 'scope', enabled = true }: { id?: string; enabled?: boolean }) {
    const q = useCostSummary('org-1', { enabled, staleTime: 4 * 60 * 60 * 1000, gcTime: 24 * 60 * 60 * 1000, refetchOnMount: false, refetchOnWindowFocus: false, retry: false })
    const scope = (q.data?.spend.scope as { consolidatedBilling?: Scope } | undefined)?.consolidatedBilling
    return <p data-testid={id} data-pending={String(q.data?.billingScopePending === true)}>{q.isError ? 'error' : scope === undefined ? 'none' : String(scope)}</p>
  }

  function renderScope(ui: React.ReactElement = <ScopeProbe />) {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>)
    return client
  }

  const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })

  function at() {
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    vi.setSystemTime(new Date('2026-12-05T09:00:00Z'))
  }

  it('the delay is about 5 s', () => {
    expect(BILLING_SCOPE_REFETCH_DELAY_MS).toBe(5_000)
  })

  it('pending: nothing before ~5 s, then exactly one request, whose answer replaces the shown one', async () => {
    at()
    getCostSummary.mockResolvedValueOnce(decemberSummary('unknown', true))
    getCostSummary.mockResolvedValue(decemberSummary(true, false))
    renderScope()
    expect(await screen.findByText('unknown')).toBeInTheDocument()
    await wait(BILLING_SCOPE_REFETCH_DELAY_MS - 100)
    expect(getCostSummary).toHaveBeenCalledTimes(1)
    await wait(200)
    expect(await screen.findByText('true')).toBeInTheDocument()
    expect(getCostSummary).toHaveBeenCalledTimes(2)
    await wait(60_000)
    expect(getCostSummary).toHaveBeenCalledTimes(2)
  })

  it('a second answer that is still pending is not asked for again: one refetch max, no loop', async () => {
    at()
    getCostSummary.mockResolvedValue(decemberSummary('unknown', true))
    renderScope()
    expect(await screen.findByText('unknown')).toBeInTheDocument()
    for (let i = 0; i < 12; i++) await wait(BILLING_SCOPE_REFETCH_DELAY_MS)
    expect(getCostSummary).toHaveBeenCalledTimes(2)
    // The follow-up's answer is still pending: it stays pending (the pages keep the neutral form), no timer, no retry.
    expect(screen.getByTestId('scope').getAttribute('data-pending')).toBe('true')
  })

  it.each<[string, Scope]>([['consolidated', true], ['single account', false], ['unknown (empty or failed read)', 'unknown']])(
    'not pending (%s): no refetch', async (_name, scope) => {
      at()
      getCostSummary.mockResolvedValue(decemberSummary(scope, false))
      renderScope()
      expect(await screen.findByText(String(scope))).toBeInTheDocument()
      await wait(60_000)
      expect(getCostSummary).toHaveBeenCalledTimes(1)
    })

  it('the refetch fails: no retry, and the answer on screen stays (never an error state)', async () => {
    at()
    getCostSummary.mockResolvedValueOnce(decemberSummary('unknown', true))
    getCostSummary.mockRejectedValue(new Error('API request failed'))
    renderScope()
    expect(await screen.findByText('unknown')).toBeInTheDocument()
    await wait(BILLING_SCOPE_REFETCH_DELAY_MS + 100)
    await wait(60_000)
    expect(getCostSummary).toHaveBeenCalledTimes(2)
    expect(screen.getByTestId('scope').textContent).toBe('unknown')
  })

  it('two hooks on the same summary (two pages\' parts mounted together): still one refetch', async () => {
    at()
    getCostSummary.mockResolvedValueOnce(decemberSummary('unknown', true))
    getCostSummary.mockResolvedValue(decemberSummary(true, false))
    renderScope(<><ScopeProbe id="a" /><ScopeProbe id="b" /></>)
    await screen.findAllByText('unknown')
    await wait(BILLING_SCOPE_REFETCH_DELAY_MS + 100)
    await wait(30_000)
    expect(getCostSummary).toHaveBeenCalledTimes(2)
    expect(screen.getByTestId('a').textContent).toBe('true')
    expect(screen.getByTestId('b').textContent).toBe('true')
  })

  it('stops when the shown answer stops being pending before the delay (another page cached a newer one)', async () => {
    at()
    getCostSummary.mockResolvedValue(decemberSummary('unknown', true))
    const client = renderScope()
    expect(await screen.findByText('unknown')).toBeInTheDocument()
    act(() => { client.setQueryData(costSummaryKey('org-1', '2026-12-05'), decemberSummary(false, false)) })
    expect(await screen.findByText('false')).toBeInTheDocument()
    await wait(60_000)
    expect(getCostSummary).toHaveBeenCalledTimes(1)
  })

  it('a disabled hook (demo) never asks, even with a pending answer in the cache', async () => {
    at()
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    client.setQueryData(costSummaryKey('org-1', '2026-12-05'), decemberSummary('unknown', true))
    render(<QueryClientProvider client={client}><ScopeProbe enabled={false} /></QueryClientProvider>)
    expect(await screen.findByText('unknown')).toBeInTheDocument()
    await wait(60_000)
    expect(getCostSummary).not.toHaveBeenCalled()
  })
})
