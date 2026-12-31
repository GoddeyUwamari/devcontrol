/**
 * Billing-scope truth fix (review-logs/multi-account/billing-scope-build.md): the copy a
 * consolidated bill adds, and nothing else.
 *   - Costs, "What this page covers", AWS spend: "Your whole AWS bill: this account and
 *     <N−1> linked accounts · Cost Explorer · <period> · as of <time>" (singular for one).
 *   - Dashboard, "What this scan covers": Costs "Whole bill, <N> AWS accounts · <caption>";
 *     Resources and Security end their first line " · this account only".
 *   - Costs, Other AWS accounts (ruling Q4): "Spend from <N−1> linked accounts is included
 *     above. Their resources and security aren't checked." (singular for one).
 *   - Single account, unknown, a scope that's absent or malformed, an inventory estimate:
 *     every row is exactly what it is without a scope (today's copy).
 * The scope carries counts only, so no linked account ID or name can reach a row.
 */
import { describe, expect, it } from 'vitest'
import type { CostSummary } from '@/lib/types'
import { billingScopePendingFor, consolidatedBillOf, csvBasisLine, costAsOfTime, neutralSpendLine, THIS_ACCOUNT_ONLY } from '../cost-display'
import { consolidatedSpendLine, coverageRows, type CoverageInput } from '../cost-intelligence'
import { scanCoverageRows, SECURITY_COVERAGE_LINE } from '../../dashboard/scanCoverage'
import { liveMultiRegionCoverage } from '../../dashboard/__tests__/__fixtures__/multi-region-partial'
import type { SystemIntelligenceResult } from '@/lib/services/system-intelligence.service'

type Spend = CostSummary['spend']
type Scope = NonNullable<Spend['scope']>

const ASOF = '2026-12-04T15:05:00.000Z'
const base = { kind: 'cost_explorer', connectedAccountId: '123456789012', linkedAccountFilter: 'none', regions: 'all' }
const consolidated = (linked: number): Scope => ({ ...base, consolidatedBilling: true, linkedAccountCount: linked } as Scope)
const SINGLE = { ...base, consolidatedBilling: false } as Scope
const UNKNOWN = { ...base, consolidatedBilling: 'unknown' } as Scope

function section(scope: Scope | null | undefined, over: Partial<Spend> = {}): Spend {
  const s = {
    state: 'available', source: 'AWS Cost Explorer', provenance: 'actual', asOf: ASOF, coverage: null, reason: null,
    period: { kind: 'range', start: '2026-12-01', endExclusive: '2026-12-05' },
    data: { amount: 412.37, basis: 'billed_month_to_date', lastDayInProgress: false, monthState: { state: 'month_to_date' } },
    ...over,
  } as unknown as Spend
  if (scope !== undefined) (s as { scope?: unknown }).scope = scope
  return s
}

// ─── Costs: What this page covers ─────────────────────────────────────────

function costsInput(spend: Spend | undefined): CoverageInput {
  return {
    spend: { section: spend, isLoading: false, isError: false },
    trend: { isLoading: false, isError: false },
    scan: { key: 'never_analyzed', source: 'scheduled', completedAt: null, errorMessage: null, counts: null, failedChecks: null, uncheckedResources: 0 } as unknown as CoverageInput['scan'],
    runs: [],
    catalog: { data: undefined, isError: false },
    coverage: { homeRegion: 'xx-test-1', multiRegion: null, isLoading: false, isError: false },
  }
}
const spendRow = (spend: Spend | undefined) => coverageRows(costsInput(spend)).find((r) => r.id === 'spend')!
const asOf = costAsOfTime(ASOF)

describe('Costs › What this page covers › AWS spend', () => {
  it('consolidated N = 2: "this account and 1 linked account" (singular), Cost Explorer, period, as of', () => {
    expect(asOf).toBe(new Date(ASOF).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }))
    expect(spendRow(section(consolidated(1)))).toEqual({
      id: 'spend', label: 'AWS spend', status: 'checked',
      detail: `Your whole AWS bill: this account and 1 linked account · Cost Explorer · Dec 1–4 (UTC) · as of ${asOf}`,
    })
  })

  it('consolidated N = 5: "4 linked accounts" (N − 1, never N)', () => {
    expect(spendRow(section(consolidated(4))).detail).toBe(`Your whole AWS bill: this account and 4 linked accounts · Cost Explorer · Dec 1–4 (UTC) · as of ${asOf}`)
  })

  it('consolidated with the latest days updating or partial data: the line, then the existing notes', () => {
    const updating = section(consolidated(4), { data: { amount: 1, basis: 'billed_month_to_date', lastDayInProgress: false, monthState: { state: 'latest_days_updating' } } as never })
    expect(spendRow(updating).detail).toBe(`${consolidatedSpendLine(updating, 4)} · latest days still updating`)
    const partial = section(consolidated(1), { state: 'partial' })
    expect(spendRow(partial)).toMatchObject({ status: 'partly_checked', detail: `${consolidatedSpendLine(partial, 1)} · partial data` })
  })

  it('no as-of or period is never invented: those parts are left out', () => {
    expect(consolidatedSpendLine(section(consolidated(1), { asOf: null, period: null } as never), 1))
      .toBe('Your whole AWS bill: this account and 1 linked account · Cost Explorer')
  })

  it.each([
    ['single account', SINGLE],
    ['unknown', UNKNOWN],
    ['null scope', null],
    ['true without a count', { ...base, consolidatedBilling: true } as Scope],
    ['true with 0 linked', consolidated(0)],
    ['true with a non-integer count', consolidated(1.5)],
    ['another scope kind', { kind: 'resource_inventory', consolidatedBilling: true, linkedAccountCount: 3 } as Scope],
  ])('%s: exactly today\'s row (the same as no scope at all)', (_name, scope) => {
    for (const over of [{}, { state: 'partial' }, { data: { amount: 1, basis: 'billed_month_to_date', lastDayInProgress: false, monthState: { state: 'latest_days_updating' } } }] as Array<Partial<Spend>>) {
      expect(spendRow(section(scope, over))).toEqual(spendRow(section(undefined, over)))
    }
    expect(spendRow(section(undefined)).detail).toBe('Spend that the connected account can see in AWS Cost Explorer.')
  })

  it('an inventory estimate is never called the whole bill, whatever the scope says', () => {
    const estimate = { provenance: 'estimated', data: { amount: 88, basis: 'estimated_monthly_run_rate', lastDayInProgress: false } } as Partial<Spend>
    expect(spendRow(section(consolidated(4), estimate))).toEqual(spendRow(section(undefined, estimate)))
  })

  it('only the spend and Other AWS accounts rows change: every other row is identical', () => {
    const others = (spend: Spend) => coverageRows(costsInput(spend)).filter((r) => r.id !== 'spend' && r.id !== 'other_accounts')
    expect(others(section(consolidated(4)))).toEqual(others(section(undefined)))
  })
})

// ─── Costs: Other AWS accounts (ruling Q4, 2026-12-05) ─────────────────────

const otherRow = (spend: Spend | undefined, over: Partial<CoverageInput['spend']> = {}) =>
  coverageRows({ ...costsInput(spend), spend: { section: spend, isLoading: false, isError: false, ...over } }).find((r) => r.id === 'other_accounts')!
const TODAY_OTHER = { id: 'other_accounts', label: 'Other AWS accounts', status: 'not_checked', detail: 'Cost checks run only in the connected AWS account.' }

describe('Costs › What this page covers › Other AWS accounts', () => {
  it('consolidated N = 2: singular "account"; the chip stays Not checked', () => {
    expect(otherRow(section(consolidated(1)))).toEqual({
      ...TODAY_OTHER, detail: "Spend from 1 linked account is included above. Their resources and security aren't checked.",
    })
  })

  it('consolidated N = 5: "4 linked accounts" (N − 1)', () => {
    expect(otherRow(section(consolidated(4))).detail).toBe("Spend from 4 linked accounts is included above. Their resources and security aren't checked.")
  })

  it.each([
    ['single account', SINGLE],
    ['unknown', UNKNOWN],
    ['null scope', null],
    ['no scope field', undefined],
    ['true with 0 linked', consolidated(0)],
  ])('%s: today\'s row exactly', (_name, scope) => {
    expect(otherRow(section(scope as Scope | null | undefined))).toEqual(TODAY_OTHER)
  })

  it('loading, an error, or an estimate: today\'s row', () => {
    expect(otherRow(section(consolidated(4)), { isLoading: true })).toEqual(TODAY_OTHER)
    expect(otherRow(section(consolidated(4)), { isError: true })).toEqual(TODAY_OTHER)
    expect(otherRow(section(consolidated(4), { provenance: 'estimated', data: { amount: 88, basis: 'estimated_monthly_run_rate', lastDayInProgress: false } as never }))).toEqual(TODAY_OTHER)
  })
})

// ─── Dashboard: What this scan covers ─────────────────────────────────────

type Components = SystemIntelligenceResult['components']
const component = (extra: Record<string, unknown> = {}) => ({ score: 90, status: 'Strong', ready: true, state: 'available', reason: null, ...extra })
const CAPTION = 'Dec 1–4 (UTC) · AWS Cost Explorer · latest days still updating'

function dashRows(spend: Spend | undefined, over: Partial<Parameters<typeof scanCoverageRows>[0]> = {}) {
  return scanCoverageRows({
    coverage: liveMultiRegionCoverage(),
    securityReason: 'Some checks need more data',
    resourceScanCompleted: false,
    resourceComplianceError: false,
    costSource: CAPTION,
    costSpend: spend,
    scanTime: 'today, 1:00 PM',
    intelligence: { loading: false, components: { cost: component(), security: component(), observability: component({ score: 100 }) } as unknown as Components },
    ...over,
  })
}
const dashRow = (rows: ReturnType<typeof scanCoverageRows>, key: string) => rows.find((r) => r.key === key)!

describe('Dashboard › What this scan covers', () => {
  it('consolidated N = 2: "Whole bill, 2 AWS accounts · <caption>"; Resources and Security end their first line " · this account only"', () => {
    const today = dashRows(section(undefined))
    const rows = dashRows(section(consolidated(1)))
    expect(dashRow(rows, 'costs').lines).toEqual([`Whole bill, 2 AWS accounts · ${CAPTION}`])
    expect(THIS_ACCOUNT_ONLY).toBe(' · this account only')
    for (const key of ['resources', 'security']) {
      const before = dashRow(today, key)
      expect(dashRow(rows, key)).toEqual({ ...before, lines: [`${before.lines[0]} · this account only`, ...before.lines.slice(1)] })
    }
    expect(dashRow(rows, 'security').lines).toEqual([`${SECURITY_COVERAGE_LINE} · today, 1:00 PM · this account only`, 'Some checks need more data', 'Compliance scan pending'])
    // Alerts and Live health, and every chip, are unchanged.
    for (const key of ['alerts', 'not-checked']) expect(dashRow(rows, key)).toEqual(dashRow(today, key))
    expect(rows.map((r) => r.status)).toEqual(today.map((r) => r.status))
  })

  it('consolidated N = 5: "Whole bill, 5 AWS accounts" (N, the connected account included)', () => {
    expect(dashRow(dashRows(section(consolidated(4))), 'costs').lines).toEqual([`Whole bill, 5 AWS accounts · ${CAPTION}`])
  })

  it.each([
    ['single account', SINGLE],
    ['unknown', UNKNOWN],
    ['null scope', null],
    ['true with 0 linked', consolidated(0)],
  ])('%s: every row exactly as without a scope', (_name, scope) => {
    expect(dashRows(section(scope))).toEqual(dashRows(section(undefined)))
  })

  it('an inventory estimate (or no spend section): no change', () => {
    const estimate = section(consolidated(4), { provenance: 'estimated', data: { amount: 88, basis: 'estimated_monthly_run_rate', lastDayInProgress: false } as never })
    expect(dashRows(estimate)).toEqual(dashRows(section(undefined, { provenance: 'estimated', data: { amount: 88, basis: 'estimated_monthly_run_rate', lastDayInProgress: false } as never })))
    expect(dashRows(undefined)).toEqual(dashRows(undefined, {}))
  })
})

describe('consolidatedBillOf: counts only', () => {
  it('N and N − 1 from the linked count; null for anything but a valid consolidated Cost Explorer scope', () => {
    expect(consolidatedBillOf(section(consolidated(1)))).toEqual({ accountCount: 2, linkedAccountCount: 1 })
    expect(consolidatedBillOf(section(consolidated(4)))).toEqual({ accountCount: 5, linkedAccountCount: 4 })
    for (const s of [SINGLE, UNKNOWN, null, consolidated(0), consolidated(-1)]) expect(consolidatedBillOf(section(s))).toBeNull()
    expect(consolidatedBillOf(undefined)).toBeNull()
  })

  it('no account ID appears in any changed row (the connected ID in the scope is never read into copy)', () => {
    const text = JSON.stringify([coverageRows(costsInput(section(consolidated(4)))), dashRows(section(consolidated(4)))])
    expect(text).not.toMatch(/\d{12}/)
  })
})

// ─── Founder addendum (review N-3 follow-up): billingScopePending → the neutral form ─────
// While the summary says its billing-scope read is still running, no scope-dependent line may
// imply the spend is one account's bill: no "connected account", no "this account", no "whole
// bill", whatever the scope field says. Not pending: exactly the copy above.
describe('billingScopePending: every scope line takes its neutral form', () => {
  const SCOPES: Array<[string, Scope | null | undefined]> = [
    ['unknown', UNKNOWN], ['single account', SINGLE], ['consolidated N = 5', consolidated(4)], ['null scope', null], ['no scope field', undefined],
  ]
  const pendingInput = (spend: Spend | undefined, over: Partial<CoverageInput['spend']> = {}): CoverageInput => {
    const input = costsInput(spend)
    return { ...input, spend: { ...input.spend, scopePending: true, ...over } }
  }
  const pendingRows = (spend: Spend | undefined, over: Partial<CoverageInput['spend']> = {}) => coverageRows(pendingInput(spend, over))
  const NEUTRAL_SPEND = `Cost Explorer · Dec 1–4 (UTC) · as of ${asOf}`
  const OTHER_ACCOUNTS_TODAY = 'Cost checks run only in the connected AWS account.'

  it.each(SCOPES)('Costs AWS spend, %s: "Cost Explorer · <period> · as of <time>", chip unchanged', (_name, scope) => {
    const row = pendingRows(section(scope)).find((r) => r.id === 'spend')!
    expect(row).toEqual({ id: 'spend', label: 'AWS spend', status: 'checked', detail: NEUTRAL_SPEND })
    expect(row.detail).not.toMatch(/account|whole bill/i)
  })

  it('Costs AWS spend: the state notes follow the neutral line; nothing is invented when period or time is missing', () => {
    const updating = section(UNKNOWN, { data: { amount: 1, basis: 'billed_month_to_date', lastDayInProgress: false, monthState: { state: 'latest_days_updating' } } as never })
    expect(pendingRows(updating).find((r) => r.id === 'spend')!.detail).toBe(`${NEUTRAL_SPEND} · latest days still updating`)
    expect(pendingRows(section(SINGLE, { state: 'partial' })).find((r) => r.id === 'spend')).toMatchObject({ status: 'partly_checked', detail: `${NEUTRAL_SPEND} · partial data` })
    expect(neutralSpendLine(section(UNKNOWN, { asOf: null, period: null } as never))).toBe('Cost Explorer')
  })

  it.each(SCOPES)('Costs Other AWS accounts, %s: today\'s row (where cost checks run; nothing about whose bill)', (_name, scope) => {
    const row = pendingRows(section(scope)).find((r) => r.id === 'other_accounts')!
    expect(row).toEqual(coverageRows(costsInput(section(undefined))).find((r) => r.id === 'other_accounts'))
    expect(row.detail).toBe(OTHER_ACCOUNTS_TODAY)
  })

  it('Costs: only the spend row differs from the no-scope rows while pending', () => {
    const today = coverageRows(costsInput(section(undefined)))
    const pending = pendingRows(section(consolidated(4)))
    expect(pending.map((r) => r.id)).toEqual(today.map((r) => r.id))
    expect(pending.filter((r, i) => JSON.stringify(r) !== JSON.stringify(today[i])).map((r) => r.id)).toEqual(['spend'])
  })

  it('Costs: loading, error and an inventory estimate keep their own rows (pending applies to Cost Explorer spend only)', () => {
    expect(pendingRows(section(UNKNOWN), { isLoading: true })).toEqual(coverageRows({ ...costsInput(section(UNKNOWN)), spend: { section: section(UNKNOWN), isLoading: true, isError: false } }))
    expect(pendingRows(section(UNKNOWN), { isError: true })).toEqual(coverageRows({ ...costsInput(section(UNKNOWN)), spend: { section: section(UNKNOWN), isLoading: false, isError: true } }))
    const estimate = section(UNKNOWN, { provenance: 'estimated', data: { amount: 9, basis: 'estimated_monthly_run_rate' } as never })
    expect(pendingRows(estimate)).toEqual(coverageRows(costsInput(estimate)))
    expect(billingScopePendingFor(estimate, true)).toBe(false)
    expect(billingScopePendingFor(section(UNKNOWN), true)).toBe(true)
    expect(billingScopePendingFor(section(UNKNOWN), false)).toBe(false)
    expect(billingScopePendingFor(section(UNKNOWN), undefined)).toBe(false)
  })

  it.each(SCOPES)('Dashboard, %s: Costs, Resources and Security rows carry no scope phrase (no "Whole bill", no "this account only")', (_name, scope) => {
    const rows = dashRows(section(scope), { costScopePending: true })
    expect(rows).toEqual(dashRows(section(undefined)))
    const text = rows.flatMap((r) => r.lines).join('\n')
    expect(text).not.toContain('Whole bill')
    expect(text).not.toContain(THIS_ACCOUNT_ONLY.trim())
    expect(rows.find((r) => r.key === 'costs')!.lines).toEqual([CAPTION])
    expect(rows.find((r) => r.key === 'security')!.lines[0]).toBe(`${SECURITY_COVERAGE_LINE} · today, 1:00 PM`)
  })

  it('not pending + unknown (e.g. a failed read): today\'s copy on every surface, as before', () => {
    const input = costsInput(section(UNKNOWN))
    const rows = coverageRows({ ...input, spend: { ...input.spend, scopePending: false } })
    expect(rows.find((r) => r.id === 'spend')!.detail).toBe('Spend that the connected account can see in AWS Cost Explorer.')
    expect(rows).toEqual(coverageRows(costsInput(section(undefined))))
    expect(dashRows(section(UNKNOWN), { costScopePending: false })).toEqual(dashRows(section(undefined)))
  })

  it('pending clears: the real scope copy comes back (consolidated)', () => {
    const input = costsInput(section(consolidated(4)))
    expect(coverageRows({ ...input, spend: { ...input.spend, scopePending: false } }).find((r) => r.id === 'spend')!.detail)
      .toBe(`Your whole AWS bill: this account and 4 linked accounts · Cost Explorer · Dec 1–4 (UTC) · as of ${asOf}`)
    expect(dashRows(section(consolidated(4)), { costScopePending: false }).find((r) => r.key === 'costs')!.lines[0]).toBe(`Whole bill, 5 AWS accounts · ${CAPTION}`)
  })
})

// ─── Costs CSV, first line (MA-D13 copy, founder ruling 4, 2026-12-25) ─────

describe('csvBasisLine', () => {
  const NOTE = 'After credits and refunds; amounts below $0 count as $0'
  const NEUTRAL = `AWS Cost Explorer daily totals · ${NOTE}`
  const READ_AT = '2026-12-07T00:30:00.000Z'

  it("a consolidated bill: the whole bill, the count with the connected account in it (2 linked + 1), and the UTC date it was read", () => {
    expect(csvBasisLine({ spend: section(consolidated(2)), billingScopeAsOf: READ_AT }, NOTE))
      .toBe(`AWS Cost Explorer daily totals, whole AWS bill (3 accounts as of Dec 7, 2026) · ${NOTE}`)
  })

  it.each<[string, Parameters<typeof csvBasisLine>[0]]>([
    ['one account', { spend: section(SINGLE), billingScopeAsOf: READ_AT }],
    ['unknown', { spend: section(UNKNOWN), billingScopeAsOf: READ_AT }],
    ['no scope', { spend: section(undefined), billingScopeAsOf: READ_AT }],
    ['pending', { spend: section(consolidated(2)), billingScopeAsOf: READ_AT, billingScopePending: true }],
    ['out of date: no date from the server', { spend: section(consolidated(2)) }],
    ['a malformed date', { spend: section(consolidated(2)), billingScopeAsOf: 'x' }],
    ['an inventory estimate', { spend: section(consolidated(2), { provenance: 'estimated' }), billingScopeAsOf: READ_AT }],
    ['no summary (loading or an error)', undefined],
  ])('%s: the line without any scope', (_name, summary) => {
    expect(csvBasisLine(summary, NOTE)).toBe(NEUTRAL)
  })
})
