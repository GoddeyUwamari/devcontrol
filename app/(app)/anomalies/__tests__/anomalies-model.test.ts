/**
 * Anomalies PR-2: the page model. Grouping (D3: one stored row per day, shown
 * per run), group totals and %, tabs and counts, filters, the summary cards,
 * states A–E, "Spend changes by service", the detail sentences and the honest
 * result of a group action.
 */
import { describe, expect, it } from 'vitest'
import {
  ACTIONS, DEFAULT_FILTERS, accountLabel, actionResultText, changeLabel, creditBanner, creditBannerCandidates, creditBannerText,
  creditSentence, filterDays, formatAxisMoney, formatMoney, formatPct, formatSignedMoney, groupDays, groupDaysLabel, groupsForTab,
  historyLines, howFoundText, pageState, rangeLabel, severityCountsLabel, spendChanges, summaryOf, tabCounts, withdrawnSentence, DEFAULT_THRESHOLDS,
  checkedAt, checkedDaysLabel, connectedCoverage, evaluatedDays, lastFailure, nothingFlaggedText, pageFinishedThrough, revisedTotal, statusBeforeWithdrawal, withdrawnChartPoints, withdrawnHowFoundText, withdrawnPanelNote,
  type TrendPoint,
} from '../anomalies-model'
import { ACCOUNT_A, ACCOUNT_B, EC2, LAMBDA, RDS, S3, VPC, coverage, day, mainDays, run } from './anomalies-fixtures'
import type { CreditEvidence } from '@/lib/services/cost-anomalies.service'

describe('money and percent', () => {
  it('two decimals, thousands separators, a real minus sign, never "-$0.00"', () => {
    expect(formatMoney(3283)).toBe('$3,283.00')
    expect(formatMoney(0.1 + 0.2)).toBe('$0.30')
    expect(formatMoney(-3.2)).toBe('−$3.20')
    expect(formatMoney(-0.004)).toBe('$0.00')
    expect(formatMoney(-0)).toBe('$0.00')
    expect(formatMoney(0.0049)).toBe('$0.00')
    expect(formatSignedMoney(1100)).toBe('+$1,100.00')
    expect(formatSignedMoney(-14.1)).toBe('−$14.10')
    expect(formatSignedMoney(-0.001)).toBe('$0.00')
    for (const v of [-0.004, -0.0001, -1e-9]) {
      expect(formatMoney(v)).not.toMatch(/[-−]\$0\.00/)
      expect(formatSignedMoney(v)).not.toMatch(/[-−]\$0\.00/)
    }
  })

  it('percent: whole numbers with sign, "0%" never signed, "—" without a baseline', () => {
    expect(formatPct(3.387)).toBe('+339%')
    expect(formatPct(-0.58)).toBe('−58%')
    expect(formatPct(0.004)).toBe('0%')
    expect(formatPct(-0.004)).toBe('0%')
    // Halves round away from zero, the same both ways.
    expect(formatPct(-0.195)).toBe('−20%')
    expect(formatPct(0.195)).toBe('+20%')
    expect(formatPct(null)).toBe('—')
    expect(formatPct(Infinity)).toBe('—')
  })

  it('axis labels', () => {
    expect(formatAxisMoney(0)).toBe('$0')
    expect(formatAxisMoney(750)).toBe('$750')
    expect(formatAxisMoney(1500)).toBe('$1.5k')
    expect(formatAxisMoney(12000)).toBe('$12k')
  })
})

describe('grouping (D3)', () => {
  it('consecutive days of one account + service + status form one group; a gap starts a new one', () => {
    const days = [
      day({ service: EC2, usageDay: '2026-11-24' }), day({ service: EC2, usageDay: '2026-11-25' }),
      day({ service: EC2, usageDay: '2026-11-27' }),
    ]
    const groups = groupDays(days)
    expect(groups.map((g) => [g.firstDay, g.lastDay, g.days.length])).toEqual([['2026-11-27', '2026-11-27', 1], ['2026-11-24', '2026-11-25', 2]])
  })

  it('another service, another account or another status is never in the same group', () => {
    const groups = groupDays([
      day({ service: EC2, usageDay: '2026-11-24' }),
      day({ service: RDS, usageDay: '2026-11-25' }),
      day({ service: EC2, usageDay: '2026-11-25', awsAccountId: ACCOUNT_B }),
      day({ service: EC2, usageDay: '2026-11-26', status: 'acknowledged' }),
    ])
    expect(groups).toHaveLength(4)
    expect(groups.every((g) => g.days.length === 1)).toBe(true)
  })

  it('days across a month end are consecutive', () => {
    const groups = groupDays([day({ service: S3, usageDay: '2026-11-30' }), day({ service: S3, usageDay: '2026-12-01' })])
    expect(groups).toHaveLength(1)
    expect(groupDaysLabel(groups[0])).toBe('Nov 30–Dec 1 · 2 days')
    expect(rangeLabel('2026-11-24', '2026-11-26')).toBe('Nov 24–26')
  })

  it('group totals: Σ spend, baseline per day = Σ baseline ÷ days, Σ above, % = above ÷ (baseline × days), highest severity', () => {
    const [ec2] = groupDays(mainDays().filter((d) => d.service === EC2))
    expect(ec2.spend).toBeCloseTo(4080, 6)
    expect(ec2.baselinePerDay).toBeCloseTo(310, 6)
    expect(ec2.above).toBeCloseTo(3150, 6)
    expect(ec2.pct).toBeCloseTo(3150 / (310 * 3), 9)
    expect(formatPct(ec2.pct)).toBe('+339%')
    // Not the mean of the daily percentages (355 %, 345 %, 316 % -> 339 % only by coincidence of equal baselines).
    const mixed = groupDays([
      day({ service: RDS, usageDay: '2026-11-01', spend: 30, baseline: 10, severity: 'low' }),
      day({ service: RDS, usageDay: '2026-11-02', spend: 150, baseline: 100, severity: 'high' }),
    ])[0]
    expect(mixed.baselinePerDay).toBeCloseTo(55, 9)
    // (20 + 50) ÷ (55 × 2) = 63.6 %, not the mean of 200 % and 50 % (125 %).
    expect(mixed.pct).toBeCloseTo((20 + 50) / (55 * 2), 9)
    expect(formatPct(mixed.pct)).toBe('+64%')
    expect(mixed.pct).not.toBeCloseTo((2 + 0.5) / 2, 3)
    expect(mixed.severity).toBe('high')
  })

  it('a baseline per day under $0.01 has no % ("—"), never ∞ or 0 %', () => {
    const g = groupDays([day({ service: VPC, usageDay: '2026-06-01', spend: 10, baseline: 0 })])[0]
    expect(g.pct).toBeNull()
    expect(formatPct(g.pct)).toBe('—')
  })

  it('groups sort High → Low, then most recent', () => {
    expect(groupDays(mainDays().filter((d) => d.status === 'open')).map((g) => g.service)).toEqual([EC2, RDS, S3])
  })
})

describe('tabs, counts and filters', () => {
  const groups = groupDays(filterDays(mainDays(), DEFAULT_FILTERS, '2026-11-27'))

  it('counts are groups (rows), not days; withdrawn has its own tab; All lists every group', () => {
    expect(tabCounts(groups)).toEqual({ open: 3, acknowledged: 0, resolved: 2, withdrawn: 1 })
    expect(groupsForTab(groups, 'all')).toHaveLength(6)
    expect(groupsForTab(groups, 'withdrawn').map((g) => g.service)).toEqual([LAMBDA])
  })

  it('account, severity, service and period filter the days', () => {
    expect(filterDays(mainDays(), { ...DEFAULT_FILTERS, account: ACCOUNT_B }, '2026-11-27').map((d) => d.service)).toEqual([RDS])
    expect(filterDays(mainDays(), { ...DEFAULT_FILTERS, severity: 'high' }, '2026-11-27')).toHaveLength(3)
    expect(filterDays(mainDays(), { ...DEFAULT_FILTERS, service: S3 }, '2026-11-27')).toHaveLength(2)
    // 7 days back from Nov 27 = Nov 21..27.
    expect(filterDays(mainDays(), { ...DEFAULT_FILTERS, period: 7 }, '2026-11-27').every((d) => d.usageDay >= '2026-11-21')).toBe(true)
    expect(filterDays(mainDays(), { ...DEFAULT_FILTERS, period: 7 }, '2026-11-27')).toHaveLength(5)
  })
})

describe('summary cards', () => {
  it('the mock: 3 open, 5 flagged days, High EC2, 1/1/1, $3,283.00 above, 3 services in 2 accounts', () => {
    const s = summaryOf(mainDays(), 'all', '2026-11-27')
    expect(s.openGroups).toBe(3)
    expect(s.openDays).toBe(5)
    expect(s.highest).toEqual({ severity: 'high', service: EC2 })
    expect(s.severityCounts).toEqual({ high: 1, medium: 1, low: 1 })
    expect(formatMoney(s.above)).toBe('$3,283.00')
    expect(s.services).toEqual([EC2, RDS, S3])
    expect(s.accounts).toBe(2)
  })

  it('only open days in the last 30 finished days of the selected account count', () => {
    const s = summaryOf([...mainDays(), day({ service: EC2, usageDay: '2026-10-01', spend: 999 })], ACCOUNT_A, '2026-11-27')
    expect(s.openGroups).toBe(2)
    expect(s.accounts).toBe(1)
  })
})

describe('states', () => {
  it('not checked: no successful detection', () => {
    expect(pageState([coverage({ lastSuccessfulDetection: null, lastDetection: run({ outcome: 'failed', errorCode: 'x' }) })])).toEqual({ kind: 'not_checked' })
    expect(pageState([])).toEqual({ kind: 'not_checked' })
  })

  it('B: collecting history, with the day checks start (one more finished day per day)', () => {
    expect(pageState([coverage({ collectingHistory: { historyDays: 6, requiredDays: 14 } })]))
      .toEqual({ kind: 'collecting', historyDays: 6, requiredDays: 14, startsAround: '2026-12-09' })
  })

  it('B with 0 finished days of spend: no start date (it would move forward every day)', () => {
    expect(pageState([coverage({ collectingHistory: { historyDays: 0, requiredDays: 14 } })]))
      .toEqual({ kind: 'collecting', historyDays: 0, requiredDays: 14, startsAround: null })
  })

  it('O-7: days actually evaluated = finished days of history - 14, at most 30', () => {
    const cov = (accountHistoryDays: number | null, p = {}) => coverage({ lastSuccessfulDetection: run({ accountHistoryDays }), ...p })
    expect([13, 14, 15, 16, 43, 44, 45, 87].map((h) => evaluatedDays([cov(h)]))).toEqual([0, 0, 1, 2, 29, 30, 30, 30])
    expect(evaluatedDays([cov(null)])).toBeNull()
    expect(evaluatedDays([])).toBeNull()
    // Two accounts: the smaller count, so the sentence holds for both; one still collecting has no evaluated day.
    expect(evaluatedDays([cov(87), cov(16)])).toBe(2)
    expect(evaluatedDays([cov(87), cov(9, { collectingHistory: { historyDays: 9, requiredDays: 14 } })])).toBe(30)
    expect(nothingFlaggedText(null, false).title).toBe('No unusual daily spend in the finished days checked')
    expect(checkedDaysLabel(null)).toBe('In the finished days checked')
  })

  it('one account still collecting does not hide another that is checked', () => {
    expect(pageState([coverage({ collectingHistory: { historyDays: 6, requiredDays: 14 } }), coverage({ awsAccountId: ACCOUNT_B })])).toEqual({ kind: 'checked' })
  })

  it('D: the credits note needs 3+ services up from ≤ $0.00 on one day AND recorded credits for every one of them', () => {
    const days = [VPC, RDS, EC2].map((service) => day({ service, usageDay: '2026-06-01', spend: 40, baseline: 0 }))
    const [candidate] = creditBannerCandidates(days)
    expect(candidate.days).toHaveLength(3)
    const recorded = { state: 'recorded' as const, lastCreditMonth: '2026-05-01', checkedAt: '2026-06-05T00:00:00Z' }
    const all = new Map([[VPC, recorded], [RDS, recorded], [EC2, recorded]])
    const b = creditBanner(candidate, all)!
    expect(creditBannerText(b, 'Staging')).toEqual({
      title: '3 services rose together on Jun 1: EC2, RDS and VPC (Staging)',
      body: 'Credits were last recorded against each of these services in May. The increase may reflect credits ending rather than higher usage. Check your AWS credits before investigating usage.',
    })
    // One service unknown or not recorded: no note (never inferred from spend).
    expect(creditBanner(candidate, new Map<string, CreditEvidence>([[VPC, recorded], [RDS, recorded], [EC2, { state: 'unknown' }]]))).toBeNull()
    expect(creditBanner(candidate, new Map<string, CreditEvidence>([[VPC, recorded], [RDS, recorded], [EC2, { state: 'not_recorded', checkedAt: 'x' }]]))).toBeNull()
    // Two services, or a usual spend above $0.00: not the pattern.
    expect(creditBannerCandidates(days.slice(0, 2))).toEqual([])
    expect(creditBannerCandidates(days.map((d) => ({ ...d, baseline: 12 })))).toEqual([])
  })

  it('E: a withdrawn day says what AWS revised, and why only as far as the numbers show', () => {
    const w = mainDays().find((d) => d.status === 'withdrawn')!
    expect(withdrawnSentence(w)).toBe("AWS revised this day from $64.00 to $31.00, below the rule's threshold. Kept for your records.")
    // Still above the $ and % floors after the revision: another check failed, so no "threshold" claim.
    expect(withdrawnSentence({ ...w, revisedSpend: 45 })).toBe('AWS revised this day from $64.00 to $45.00, and it no longer meets the rule. Kept for your records.')
  })

  it('E, O-8: spend changed by less than half a cent: not "AWS revised this day from $64.00 to $64.00"', () => {
    const w = mainDays().find((d) => d.status === 'withdrawn')!
    const text = 'After a later check, this day no longer meets the rule. Kept for your records.'
    expect([64, 64.0049, 63.9951].map((revisedSpend) => withdrawnSentence({ ...w, revisedSpend }))).toEqual([text, text, text])
    // Two amounts that print the same are never shown as a change.
    expect(withdrawnSentence({ ...w, spend: 64.006, revisedSpend: 64.014 })).toBe(text)
    expect(withdrawnSentence({ ...w, revisedSpend: 63.99 })).toContain('AWS revised this day from $64.00 to $63.99')
    const same = { ...w, revisedSpend: 64 }
    const other = { ...w, id: 'w2', usageDay: '2026-11-20' }
    expect(withdrawnPanelNote([same, other])).toBe('After a later check, these days no longer meet the rule. Kept for your records.')
    expect(withdrawnPanelNote([w, other])).toBe('AWS revised these days and they no longer meet the rule. Kept for your records.')
    expect(withdrawnHowFoundText([same], null)).toMatch(/\(\$24\.00\)\. After a later check, it no longer meets the rule\.$/)
    expect(withdrawnHowFoundText([same, other], null)).toMatch(/\(\$24\.00\)\. After a later check, they no longer meet the rule\.$/)
  })

  it('E, O-10: the status before withdrawal; every one when a group had more than one; null when not recorded', () => {
    const w = mainDays().find((d) => d.status === 'withdrawn')!
    expect(statusBeforeWithdrawal([w, w])).toBe('Open')
    expect(statusBeforeWithdrawal([w, { ...w, statusBeforeWithdrawal: 'not_anomaly' }])).toBe('Open and Not an anomaly')
    expect(statusBeforeWithdrawal([{ ...w, statusBeforeWithdrawal: null }])).toBeNull()
  })
})

describe('spend changes by service (existing 90-day trend)', () => {
  const points = (daysBack: number, by: (i: number) => Array<{ service: string; amount: number }>, last: TrendPoint['reportState'][] = []): TrendPoint[] =>
    Array.from({ length: daysBack }, (_, i) => ({
      date: new Date(Date.UTC(2026, 10, 1 + i)).toISOString().slice(0, 10),
      reportState: last[i - (daysBack - last.length)] ?? 'final',
      byService: by(i),
    }))

  it('the latest finished day vs the mean of the 7 finished days before it; updating days are not used', () => {
    const pts = points(30, (i) => [{ service: S3, amount: i === 26 ? 56 : 38.9 }, { service: EC2, amount: i === 26 ? 322 : 759.4 }], ['updating', 'not_reported', 'not_reported'])
    const r = spendChanges(pts, '2026-11-27')!
    expect(r.day).toBe('2026-11-27')
    expect(r.rows.map((x) => x.service)).toEqual([S3, EC2])
    expect(changeLabel(r.rows[0])).toBe('+$17.10 · +44%')
    expect(changeLabel(r.rows[1])).toBe('−$437.40 · −58%')
  })

  it('a service absent on a finished day spent $0.00; a service new in the window has no average', () => {
    const pts = points(20, (i) => (i >= 17 ? [{ service: LAMBDA, amount: 5 }, { service: S3, amount: 1 }] : [{ service: S3, amount: 1 }]))
    const r = spendChanges(pts, '2026-11-20')!
    const lambda = r.rows.find((x) => x.service === LAMBDA)!
    expect(lambda.average).toBeNull()
    expect(lambda.newDays).toBe(2)
    expect(r.rows[r.rows.length - 1].service).toBe(LAMBDA)
    expect(changeLabel(r.rows.find((x) => x.service === S3)!)).toBe('No change')
  })

  // O-5: "No change" beside $0.15 and $0.16 wasn't true.
  it('"No change" only with no difference; any other difference under $0.01 is "Less than $0.01"', () => {
    const row = (spend: number, average: number) => ({ service: S3, spend, average, newDays: null, change: spend - average, pct: (spend - average) / average })
    const label = (spend: number, average: number) => changeLabel(row(spend, average))
    expect(label(0.1535, 0.1565)).toBe('Less than $0.01')
    expect(label(0.1565, 0.1535)).toBe('Less than $0.01')
    expect(label(1.0001, 1)).toBe('Less than $0.01')
    expect(label(0.157, 0.15)).toBe('Less than $0.01')
    expect(label(0.15, 0.15)).toBe('No change')
    // Averaging seven equal amounts leaves float noise, which is not a change.
    expect(label(38.9, Array(7).fill(38.9).reduce((a: number, b: number) => a + b, 0) / 7)).toBe('No change')
    // $0.01 and more: as before.
    expect(label(0.03, 0.02)).toBe('+$0.01 · +50%')
    expect(label(56, 38.9)).toBe('+$17.10 · +44%')
    expect(label(0.15, 0.17)).toBe('−$0.02 · −12%')
  })

  it('no finished day with 7 finished days before it: nothing to compare', () => {
    expect(spendChanges(points(5, () => [{ service: S3, amount: 1 }]), '2026-11-05')).toBeNull()
    expect(spendChanges([], '2026-11-05')).toBeNull()
  })

  // Fix round 2, B-1: a 'final' trend day after PR-1's finished-through day may still be partly reported.
  it('never compares a day after the finished-through day, even when the trend calls it final', () => {
    // Nov 1..30 all 'final'; PR-1 finished through Nov 26 (Nov 27..30 are partly reported: S3 reads $0.00).
    const pts = points(30, (i) => (i >= 26 ? [{ service: EC2, amount: 120 }] : [{ service: S3, amount: 38.9 }, { service: EC2, amount: 300 }]))
    const r = spendChanges(pts, '2026-11-26')!
    expect(r.day).toBe('2026-11-26')
    expect(r.rows.map(changeLabel)).toEqual(['No change', 'No change'])
    // No finished-through day (no successful run for the connected account): nothing is compared.
    expect(spendChanges(pts, null)).toBeNull()
  })
})

// Fix round 2, S-1: the header reads only the connected account's runs.
describe('the connected account\'s runs (header)', () => {
  const oldRun = run({ awsAccountId: ACCOUNT_B, finishedAt: '2026-10-31T03:00:00.000Z', ceFetchedAt: '2026-10-31T03:00:00.000Z', finishedThrough: '2026-10-28' })
  const cov = [coverage({ awsAccountId: ACCOUNT_B, lastDetection: run({ awsAccountId: ACCOUNT_B, outcome: 'failed', finishedAt: '2026-11-01T03:00:00.000Z' }), lastSuccessfulDetection: oldRun }), coverage()]

  it('after a reconnect to another account: finished-through, checked and failed-check come from the connected one only', () => {
    expect(connectedCoverage(cov, ACCOUNT_A).map((c) => c.awsAccountId)).toEqual([ACCOUNT_A])
    expect(pageFinishedThrough(cov, ACCOUNT_A)).toBe('2026-11-27')
    expect(checkedAt(connectedCoverage(cov, ACCOUNT_A))).toBe('2026-12-01T12:00:00.000Z')
    expect(lastFailure(connectedCoverage(cov, ACCOUNT_A))).toBeNull()
  })

  it('no connected account (or the accounts list did not load): no account\'s runs, nothing finished', () => {
    expect(connectedCoverage(cov, null)).toEqual([])
    expect(pageFinishedThrough(cov, null)).toBeNull()
    // The connected account has no successful run yet: nothing finished, never the old account's day.
    expect(pageFinishedThrough([cov[0], coverage({ lastSuccessfulDetection: null })], ACCOUNT_A)).toBeNull()
  })
})

// Fix round 2, S-2: a withdrawn group's current figures are the revised ones; the flagged figures are history only.
describe('withdrawn detail (S-2)', () => {
  const w = mainDays().find((d) => d.status === 'withdrawn')!

  it('note, revised total and "how this was found" never give the flagged figures or severity as current', () => {
    expect(withdrawnPanelNote([w])).toBe('AWS revised this day and it no longer meets the rule. Kept for your records.')
    expect(revisedTotal([w])).toBe(31)
    expect(revisedTotal([w, { ...w, revisedSpend: null }])).toBeNull()
    const text = withdrawnHowFoundText([w], null)
    expect(text).toBe('When it was flagged, Nov 19 was compared with the median of the 14 finished days before it ($24.00). AWS later revised it to $31.00, and it no longer meets the rule.')
    expect(text).not.toMatch(/\$64\.00|\$40\.00|Medium|so it is/)
    const two = [w, { ...w, id: 'w2', usageDay: '2026-11-20', spend: 70, revisedSpend: 26 }]
    expect(withdrawnHowFoundText(two, null)).toBe('When they were flagged, each day was compared with the median of the 14 finished days before it ($24.00). '
      + 'AWS later revised Nov 19 to $31.00 and Nov 20 to $26.00, and they no longer meet the rule.')
  })

  // Review L-1: "AWS revised" only where the day's own spend changed, whatever the day's status is now.
  describe('history of a day that left the rule and met it again', () => {
    const at = (n: number) => `2026-11-${20 + n}T12:00:00.000Z`
    const entry = (n: number, reason: string, spend: number | null) => ({
      dayId: w.id, actor: 'system', from: null, to: (reason === 'no_longer_qualifies' ? 'withdrawn' : 'open') as 'withdrawn' | 'open', reason, note: null,
      details: spend === null ? null : { spend }, at: at(n),
    })
    const open = { ...w, status: 'open' as const, spend: 64, revisedSpend: null, withdrawnAt: null, statusBeforeWithdrawal: null }
    const texts = (d: typeof w, entries: ReturnType<typeof entry>[], first: number | null = 64) =>
      historyLines(entries, [d], () => 'x', false, first === null ? undefined : new Map([[d.id, first]])).map((l) => l.text)

    it('the baseline moved both times, $64.00 throughout: never "AWS revised"', () => {
      expect(texts(open, [entry(0, 'detected', null), entry(1, 'no_longer_qualifies', 64), entry(2, 'requalified', 64)])).toEqual([
        'Flagged once Nov 19 was finished',
        'After a later check, Nov 19 no longer meets the rule (withdrawn)',
        'After a later check, Nov 19 meets the rule again.',
      ])
    })
    it('AWS revised it to $31.00 and back to $64.00: both lines say so', () => {
      expect(texts(open, [entry(1, 'no_longer_qualifies', 31), entry(2, 'requalified', 64)])).toEqual([
        'AWS revised Nov 19; it no longer meets the rule (withdrawn)', 'AWS revised Nov 19; it meets the rule again',
      ])
    })
    it('half a cent is the line: $0.004 is not a revision, one cent is', () => {
      expect(texts(open, [entry(1, 'no_longer_qualifies', 64.004), entry(2, 'requalified', 64)])).toEqual([
        'After a later check, Nov 19 no longer meets the rule (withdrawn)', 'After a later check, Nov 19 meets the rule again.',
      ])
      expect(texts(open, [entry(1, 'no_longer_qualifies', 63.99), entry(2, 'requalified', 64)])).toEqual([
        'AWS revised Nov 19; it no longer meets the rule (withdrawn)', 'AWS revised Nov 19; it meets the rule again',
      ])
    })
    it('withdrawn again: each withdrawal is judged on its own figures', () => {
      const again = { ...w, spend: 64, revisedSpend: 31 }
      expect(texts(again, [entry(1, 'no_longer_qualifies', 64), entry(2, 'requalified', 64), entry(3, 'no_longer_qualifies', 31)])).toEqual([
        'After a later check, Nov 19 no longer meets the rule (withdrawn)', 'After a later check, Nov 19 meets the rule again.',
        'AWS revised Nov 19; it no longer meets the rule (withdrawn)',
      ])
    })
    // Review N-1: a day withdrawn now is compared with its last flagged figure, not the first one.
    it('AWS revised it while it was flagged ($64.00 to $70.00), then only the baseline moved: not "AWS revised"', () => {
      expect(texts({ ...w, spend: 70, revisedSpend: 70 }, [entry(1, 'no_longer_qualifies', 70)], 64)).toEqual([
        'After a later check, Nov 19 no longer meets the rule (withdrawn)',
      ])
    })
    it('a figure that was not recorded is never called a revision', () => {
      expect(texts(open, [entry(1, 'no_longer_qualifies', 31), entry(2, 'requalified', null)], null)).toEqual([
        'After a later check, Nov 19 no longer meets the rule (withdrawn)', 'After a later check, Nov 19 meets the rule again.',
      ])
    })
  })

  it('history keeps the flagged figures, as history: "was $64.00, Medium"', () => {
    const entries = [{ dayId: w.id, actor: 'system', from: null, to: 'open' as const, reason: 'detected', note: null, details: null, at: '2026-11-20T12:00:00.000Z' }]
    expect(historyLines(entries, [w], () => 'x', false)[0].text).toBe('Flagged once Nov 19 was finished · was $64.00, Medium')
    expect(historyLines(entries, [w], () => 'x', true)[0].text).toBe('Flagged once Nov 19 was finished · was $64.00, Medium')
    // An open day's history has no figures.
    expect(historyLines(entries, [{ ...w, status: 'open' }], () => 'x', false)[0].text).toBe('Flagged once Nov 19 was finished')
  })

  it('the chart draws the withdrawn day at its revised spend', () => {
    const pts = [{ date: '2026-11-18', spend: 24, baseline: 24 }, { date: '2026-11-19', spend: 64, baseline: 24 }]
    expect(withdrawnChartPoints(pts, [w])).toEqual([{ date: '2026-11-18', spend: 24, baseline: 24 }, { date: '2026-11-19', spend: 31, baseline: 24 }])
  })
})

describe('detail sentences', () => {
  it('"How this was found" for the mock group, from the stored numbers', () => {
    const ec2 = mainDays().filter((d) => d.service === EC2)
    expect(howFoundText(ec2, DEFAULT_THRESHOLDS, { day: '2026-11-27', spend: 322 })).toBe(
      'Each day was compared with the median of the 14 finished days before it ($310.00). '
      + 'Nov 24 was $1,100.00 (355%) above, Nov 25 $1,070.00 (345%) and Nov 26 $980.00 (316%), each at least $100 and 200% above, so each is High. '
      + 'They are grouped because they are consecutive. Nov 27 was $322.00 and was not flagged.')
  })

  it('the phone\'s compact form leaves the per-day figures to the Days list (mock PhoneDetail)', () => {
    const ec2 = mainDays().filter((d) => d.service === EC2)
    expect(howFoundText(ec2, DEFAULT_THRESHOLDS, { day: '2026-11-27', spend: 322 }, true)).toBe(
      'Each day was compared with the median of the 14 finished days before it ($310.00). '
      + 'All three were at least $100 and 200% above, so each is High. Nov 27 was $322.00 and was not flagged.')
    expect(howFoundText(ec2.slice(0, 2), DEFAULT_THRESHOLDS, null, true)).toContain('Both were at least $100 and 200% above, so each is High.')
    // Different severities: the full sentence, which names each day's.
    const mixed = [ec2[0], { ...ec2[1], severity: 'medium' as const }]
    expect(howFoundText(mixed, DEFAULT_THRESHOLDS, null, true)).toBe(howFoundText(mixed, DEFAULT_THRESHOLDS, null))
  })

  it('the severity counts name only the severities present', () => {
    expect(severityCountsLabel({ high: 1, medium: 1, low: 1 })).toBe('1 high · 1 medium · 1 low')
    expect(severityCountsLabel({ high: 3, medium: 0, low: 0 })).toBe('3 high')
    expect(severityCountsLabel({ high: 1, medium: 0, low: 2 })).toBe('1 high · 2 low')
  })

  it('one day, and a day with no usual spend', () => {
    const rds = mainDays().find((d) => d.service === RDS)!
    expect(howFoundText([rds], DEFAULT_THRESHOLDS, null)).toBe(
      'Nov 25 was compared with the median of the 14 finished days before it ($108.00). It was $113.00 (105%) above, at least $25 and 100% above, so it is Medium.')
    const fresh = day({ service: VPC, usageDay: '2026-06-01', spend: 10, baseline: 0, severity: 'low' })
    expect(howFoundText([fresh], DEFAULT_THRESHOLDS, null)).toContain('The median was under $0.01, so only the dollar floor applies: at least $5 above, so it is Low.')
  })

  it('credit sentence only from credit evidence', () => {
    expect(creditSentence({ state: 'unknown' }, null, EC2, '2026-08-01')).toBeNull()
    expect(creditSentence({ state: 'not_recorded', checkedAt: 'x' }, null, EC2, '2026-08-01')).toBe('No credits were recorded against EC2 since Aug 1.')
    expect(creditSentence({ state: 'recorded', lastCreditMonth: '2026-05-01', checkedAt: 'x' }, 'NOTE FROM API', EC2, null)).toBe('NOTE FROM API')
  })

  it('history: first day flagged, later days added, one group action is one line', () => {
    const ec2 = mainDays().filter((d) => d.service === EC2)
    const entries = [
      ...ec2.map((d, i) => ({ dayId: d.id, actor: 'system', from: null, to: 'open' as const, reason: 'detected', note: null, details: null, at: `2026-11-${28 + i}T12:00:00.000Z` })),
      ...ec2.map((d, i) => ({ dayId: d.id, actor: 'user-1', from: 'open' as const, to: 'acknowledged' as const, reason: 'acknowledged', note: null, details: null, at: `2026-12-01T10:00:0${i}.000Z` })),
    ]
    expect(historyLines(entries, ec2, () => 'Sam', false).map((l) => l.text)).toEqual([
      'Flagged once Nov 24 was finished', 'Nov 25 added to this anomaly', 'Nov 26 added to this anomaly', 'Acknowledged by Sam',
    ])
  })

  it('accounts: nickname, else the last four digits', () => {
    expect(accountLabel(ACCOUNT_A, new Map([[ACCOUNT_A, 'Production']]))).toBe('Production')
    expect(accountLabel(ACCOUNT_B, new Map())).toBe('Account ending 3333')
  })
})

describe('group action result', () => {
  const ack = ACTIONS[0]
  it('all days changed: one success line naming them', () => {
    expect(actionResultText(ack, [{ day: '2026-11-24', ok: true }, { day: '2026-11-25', ok: true }])).toEqual({ ok: true, text: 'Acknowledged: Nov 24 and Nov 25.' })
  })
  it('partial failure: never a success; names the days that failed and why', () => {
    const r = actionResultText(ack, [{ day: '2026-11-24', ok: true }, { day: '2026-11-25', ok: false, reason: "the request didn't complete" }])
    expect(r.ok).toBe(false)
    expect(r.text).toBe("Acknowledged: Nov 24. Not changed: Nov 25 (the request didn't complete). Nothing else was changed; try again.")
  })
  it('O-9: no "try again" when every failure is a 409; kept when any other failure is among them', () => {
    const conflict = { day: '2026-11-25', ok: false, reason: 'it is already acknowledged', conflict: true }
    expect(actionResultText(ack, [{ day: '2026-11-24', ok: true }, conflict]).text)
      .toBe('Acknowledged: Nov 24. Not changed: Nov 25 (it is already acknowledged). Nothing else was changed.')
    expect(actionResultText(ack, [conflict, { day: '2026-11-26', ok: false, reason: "the request didn't complete", conflict: false }]).text)
      .toMatch(/Nothing else was changed; try again\.$/)
  })
})
