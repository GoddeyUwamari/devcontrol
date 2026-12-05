/**
 * The Fargate split's pure model (fargate-split.ts): the copy table against the mock, the ECS month-to-date
 * figure from the page's own trend, day wording, the Spot fold, the totals and the hidden rows.
 * Fixtures only (fargate-fixtures.ts).
 */
import { describe, it, expect } from 'vitest'
import * as copy from '../fargate-split'
import { dayList, ecsMonthToDate, fargateSplitView, noFargateSpend, showsAsZero } from '../fargate-split'
import { BUCKETS, EXTRA_ROWS, MAIN, MAIN_ROWS, NO_FARGATE_USAGE, NO_FARGATE_USAGE_EC2_ONLY, NO_FARGATE_USAGE_OTHER_ECS_ONLY, NO_SPEND, NOTHING_REPORTED, SPOT, fargateSpend, trendWithEcs, usage } from './fargate-fixtures'

/**
 * Every customer-facing string, as it appears in the mock files (Main.dc.html, Phone.dc.html, States.dc.html),
 * word for word, with the mock's illustrative values where a string takes one.
 */
const COPY_TABLE: Array<[string, string, string]> = [
  ['Main', copy.FARGATE_DRIVERS_LINK, 'ECS: see the Fargate split ↓'],
  ['States A', copy.FARGATE_COLLAPSED_TITLE, 'Fargate (ECS) this month'],
  ['States A', copy.fargateCollapsedLead('$371.55'), 'ECS so far this month: $371.55. See how much of it is Fargate vCPU, memory and storage.'],
  ['States A', copy.FARGATE_SHOW_BUTTON, 'Show the Fargate split'],
  ['States A', copy.FARGATE_REQUEST_DISCLOSURE, 'Makes 1 Cost Explorer request (USD 0.01 to your AWS account), reused for up to 4 hours.'],
  ['States B', copy.FARGATE_LOADING, 'Loading from AWS Cost Explorer…'],
  ['States C', copy.fargateNothingReported('December'), "AWS hasn't reported any December days yet."],
  ['States H', copy.FARGATE_LOAD_FAILED, "Couldn't load the Fargate breakdown from AWS. Try again later."],
  ['Main', copy.fargateOpenedTitle('December 2026'), 'Fargate (ECS) · December 2026'],
  ['Main', copy.FARGATE_BILLED_BY_AWS, 'Billed by AWS'],
  ['Main', copy.fargateDataThrough('Dec 2'), 'AWS data through Dec 2 (final)'],
  ['Main', copy.fargateStillUpdating('Dec 3'), 'Dec 3 still updating'],
  ['Main', copy.fargateNotReportedYet('Dec 4'), 'Dec 4 not reported yet'],
  ['Main', copy.FARGATE_ACCOUNT_LEVEL, "From Cost Explorer, this AWS account. Account level: DevControl can't split this by service or task."],
  ['Main', copy.FARGATE_COLLAPSE_BUTTON, 'Collapse breakdown'],
  ['Main', copy.FARGATE_USAGE_TITLE, 'Fargate usage breakdown'],
  ['Main', copy.FARGATE_USAGE_BASIS, 'Before credits, refunds and Savings Plans'],
  ['Main', copy.fargateSoFarIncludes('Dec 3'), 'so far, includes Dec 3'],
  ['Main', copy.FARGATE_ROW_LABEL.vcpu, 'vCPU'],
  ['Main', copy.FARGATE_ROW_LABEL.memory, 'Memory'],
  ['Main', copy.FARGATE_ROW_LABEL.ephemeral_storage, 'Extra ephemeral storage'],
  ['States F', copy.FARGATE_ROW_LABEL.windows_os_license, 'Windows OS licence'],
  ['States F', copy.FARGATE_WINDOWS_SUFFIX, '· Fargate'],
  ['Main', copy.FARGATE_ROW_LABEL.other_fargate, 'Other Fargate charges'],
  ['Main', copy.fargateOtherDisclosure(2), "2 Fargate usage types DevControl doesn't recognise yet"],
  ['Main', copy.fargateArchitectureNote(['x86 82%', 'ARM 18%']), 'vCPU and memory: x86 82% · ARM 18%'],
  ['Main', copy.FARGATE_NET_TITLE, 'Total ECS net cost'],
  ['Main', copy.FARGATE_NET_BASIS, 'After credits, refunds and Savings Plans'],
  ['Main', copy.FARGATE_NET_NOT_RECONCILED, "A different basis from the Fargate usage breakdown. The two aren't meant to add up or reconcile."],
  ['States F', copy.FARGATE_ECS_NOT_FARGATE_LABEL, "ECS charges that aren't Fargate"],
  ['States F', copy.FARGATE_ECS_NOT_FARGATE_DETAIL, 'EC2 launch type, ECS Anywhere, Managed Instances'],
  ['Main', copy.FARGATE_OTHER_ECS_LABEL, 'Other ECS charges'],
  ['Main', copy.FARGATE_OTHER_ECS_DETAIL, 'not recognised yet, not counted as Fargate'],
  ['Phone', copy.FARGATE_OTHER_ECS_DETAIL_PHONE, 'Not recognised yet, not counted as Fargate'],
  ['Main', copy.fargateOtherEcsDisclosure(1), "1 ECS usage type DevControl doesn't recognise yet"],
  ['Main', copy.fargateFooterUpdating('Dec 3'), 'Both totals include Dec 3, which AWS may still change.'],
  ['Main', copy.fargateFooterNotReported('Dec 4'), 'No amount is shown for Dec 4.'],
  ['Main', copy.FARGATE_FOOTER_REQUEST, 'Loaded on request: 1 Cost Explorer request (USD 0.01 to your AWS account), reused for up to 4 hours'],
  // Founder rulings of Dec 5 (not in the mock).
  ['Ruling N-3', copy.fargateCollapsedLeadNegative('-$5.00'), 'ECS so far this month: -$5.00 after credits and refunds.'],
  ['Ruling N-4', copy.fargateNoUsage('December 2026'), 'AWS reported no Fargate usage for December 2026.'],
  ['Ruling RC-N1', copy.fargateFooterUpdatingOneTotal('Dec 3'), 'The total includes Dec 3, which AWS may still change.'],
]

describe('copy: word for word from the mock', () => {
  it.each(COPY_TABLE)('%s: %s', (_board, actual, mock) => {
    expect(actual).toBe(mock)
  })

  it('singular disclosure forms follow the mock\'s', () => {
    expect(copy.fargateOtherDisclosure(1)).toBe("1 Fargate usage type DevControl doesn't recognise yet")
    expect(copy.fargateOtherEcsDisclosure(2)).toBe("2 ECS usage types DevControl doesn't recognise yet")
  })

  it('the opened Main card\'s strings are exactly the mock\'s', () => {
    const v = fargateSplitView(MAIN)
    if (v.kind !== 'opened') throw new Error('expected opened')
    expect(v.title).toBe('Fargate (ECS) · December 2026')
    expect(v.freshness).toEqual({ lead: 'AWS data through Dec 2 (final)', rest: ['Dec 3 still updating', 'Dec 4 not reported yet'] })
    expect(v.fargateTotal).toBe('$412.37')
    expect(v.soFar).toBe('so far, includes Dec 3')
    expect(v.rows.map((r) => [r.label, r.amount])).toEqual([['vCPU', '$298.14'], ['Memory', '$96.02'], ['Extra ephemeral storage', '$6.40'], ['Other Fargate charges', '$11.81']])
    expect(v.rows.map((r) => Math.round(r.barPercent))).toEqual([72, 23, 2, 3])
    expect(v.architectureNote).toBe('vCPU and memory: x86 82% · ARM 18%')
    expect(v.ecsNet).toBe('$371.55')
    expect(v.ecsRows.map((r) => [r.label, r.detail, r.amount])).toEqual([['Other ECS charges', 'not recognised yet, not counted as Fargate', '$2.10']])
    expect(v.footer).toEqual({ days: 'Both totals include Dec 3, which AWS may still change. No amount is shown for Dec 4.', request: 'Loaded on request: 1 Cost Explorer request (USD 0.01 to your AWS account), reused for up to 4 hours' })
  })
})

describe('ecsMonthToDate: the collapsed figure from the page\'s own trend', () => {
  it('sums the ECS line of byService over the reported days of this UTC month only', () => {
    expect(ecsMonthToDate(trendWithEcs(371.55))).toBeCloseTo(371.55, 6)
  })
  it('unclamped: a credit-heavy month is negative, not floored', () => {
    expect(ecsMonthToDate(trendWithEcs(-12.5))).toBeCloseTo(-12.5, 6)
  })
  it.each([
    ['no points', []],
    ['points that don\'t reach the 1st (a 7D window later in the month)', trendWithEcs().slice(-3)],
    ['a reported day without byService (an older cached response)', trendWithEcs(371.55, { withByService: false })],
    ['no day of the month reported yet', trendWithEcs().map((p) => (p.date >= '2026-12-01' ? { ...p, reportState: 'not_reported' } : p))],
  ])('missing (null): %s', (_n, points) => {
    expect(ecsMonthToDate(points as never)).toBeNull()
  })
  it('$0 when the month is reported and has no ECS line (a real $0, which hides the card)', () => {
    expect(ecsMonthToDate(trendWithEcs(null))).toBe(0)
  })
  it('not-reported days add nothing, even with a stray ECS amount', () => {
    const points = trendWithEcs(371.55)
    points[30] = { ...points[30], byService: [{ service: copy.ECS_SERVICE, amount: 999 }] } as never
    expect(ecsMonthToDate(points)).toBeCloseTo(371.55, 6)
  })
})

describe('amounts and days', () => {
  it('showsAsZero is exactly what the page formatter would print as $0.00 or -$0.00', () => {
    for (const x of [0, -0, -0.004, -0.0049]) expect(showsAsZero(x)).toBe(true)
    for (const x of [0.001, 0.004, 0.005, -0.005, 1, -1]) expect(showsAsZero(x)).toBe(false)
    expect(copy.formatFargateAmount(0.003)).toBe('<$0.01')
  })
  it('dayList: single days, runs with an en dash, and gaps', () => {
    expect(dayList(['2026-12-03'])).toBe('Dec 3')
    expect(dayList(['2026-12-04', '2026-12-03'])).toBe('Dec 3–4')
    expect(dayList(['2026-12-01', '2026-12-03', '2026-12-04'])).toBe('Dec 1, Dec 3–4')
  })
  it('no final day yet: the freshness line starts with the updating days', () => {
    const data = fargateSpend(MAIN_ROWS, { days: [
      { date: '2026-12-01', reportState: 'updating', components: null, adjustments: null, net: null, lineItems: 0 },
      { date: '2026-12-02', reportState: 'not_reported', components: null, adjustments: null, net: null, lineItems: 0 },
    ] })
    const v = fargateSplitView(data)
    if (v.kind !== 'opened') throw new Error('expected opened')
    expect(v.freshness).toEqual({ lead: null, rest: ['Dec 1 still updating', 'Dec 2 not reported yet'] })
    expect(v.soFar).toBe('so far, includes Dec 1')
  })
})

describe('states from the answer', () => {
  it('totals null is "nothing reported yet" with the month, never a $0 view', () => {
    expect(fargateSplitView(NOTHING_REPORTED)).toEqual({ kind: 'nothing_reported', month: 'December' })
    expect(noFargateSpend(NOTHING_REPORTED)).toBe(false)
  })
  it('lineItems 0 with reported days is "no Fargate spend" (hide)', () => {
    expect(noFargateSpend(NO_SPEND)).toBe(true)
    expect(noFargateSpend(MAIN)).toBe(false)
  })
})

describe('Spot fold (ruling 5) and the totals', () => {
  it('unverified buckets fold into Other Fargate charges with their names; the Fargate total is the API\'s', () => {
    const v = fargateSplitView(SPOT)
    if (v.kind !== 'opened') throw new Error('expected opened')
    const other = v.rows.find((r) => r.key === 'other_fargate')!
    expect(other.amount).toBe('$66.01')
    expect(other.names.map((n) => n.usageType)).toEqual(['USE1-SpotUsage-Fargate-vCPU-Hours:perCPU', 'USE1-Fargate-Example-A-Hours', 'USE1-SpotUsage-Fargate-GB-Hours', 'USE1-Fargate-Example-B-Hours'])
    expect(v.rows.map((r) => r.key)).toEqual(['vcpu', 'memory', 'ephemeral_storage', 'other_fargate'])
    expect(v.fargateTotal).toBe('$466.57')
    expect(JSON.stringify({ ...v, rows: v.rows.map((r) => ({ ...r, names: [] })) })).not.toMatch(/spot/i)
  })

  it('an unverified NAME in a verified bucket moves to Other Fargate charges too (amount and name)', () => {
    const data = fargateSpend([...MAIN_ROWS, usage('USE1-Fargate-Pending-vCPU-Hours:perCPU', 'vcpu', 10, { verification: 'unverified', architecture: 'x86', os: 'linux' })])
    const v = fargateSplitView(data)
    if (v.kind !== 'opened') throw new Error('expected opened')
    expect(v.rows.find((r) => r.key === 'vcpu')!.amount).toBe('$298.14')
    expect(v.rows.find((r) => r.key === 'other_fargate')!.amount).toBe('$21.81')
    expect(v.rows.find((r) => r.key === 'other_fargate')!.names.map((n) => n.usageType)).toContain('USE1-Fargate-Pending-vCPU-Hours:perCPU')
    expect(v.fargateTotal).toBe('$422.37')
  })

  it('an unverified non-Fargate bucket (none today) folds into Other ECS charges, outside the Fargate total', () => {
    const data = { ...fargateSpend([...MAIN_ROWS, usage('USE1-ECS-EC2-vCPU-Hours', 'ecs_not_fargate', 5)]), buckets: BUCKETS.map((b) => (b.component === 'ecs_not_fargate' ? { ...b, verification: 'unverified' as const } : b)) }
    const v = fargateSplitView(data)
    if (v.kind !== 'opened') throw new Error('expected opened')
    expect(v.ecsRows.map((r) => [r.key, r.amount])).toEqual([['other_ecs', '$7.10']])
    expect(v.fargateTotal).toBe('$412.37')
  })

  it('ECS-not-Fargate and Other ECS are never in the Fargate total', () => {
    const v = fargateSplitView(EXTRA_ROWS)
    if (v.kind !== 'opened') throw new Error('expected opened')
    expect(v.fargateTotal).toBe('$430.77')
    expect(v.ecsRows.map((r) => [r.key, r.amount])).toEqual([['ecs_not_fargate', '$7.30'], ['other_ecs', '$2.10']])
    expect(v.rows.find((r) => r.key === 'windows_os_license')!.amount).toBe('$18.40')
  })

  it('Windows as a third variant joins the architecture note', () => {
    const data = fargateSpend([...MAIN_ROWS, usage('USE1-Fargate-Windows-vCPU-Hours:perCPU', 'vcpu', 39.42, { architecture: 'x86', os: 'windows' })])
    const v = fargateSplitView(data)
    if (v.kind !== 'opened') throw new Error('expected opened')
    expect(v.architectureNote).toBe('vCPU and memory: x86 75% · ARM 16% · Windows 9%')
  })
})

describe('founder ruling N-3: the collapsed line for an ECS month to date below zero', () => {
  it('positive amounts keep the mock\'s text', () => {
    expect(copy.fargateCollapsedLine(371.55)).toBe('ECS so far this month: $371.55. See how much of it is Fargate vCPU, memory and storage.')
    expect(copy.fargateCollapsedLine(0.003)).toBe('ECS so far this month: <$0.01. See how much of it is Fargate vCPU, memory and storage.')
  })
  it('below zero: the real amount in the page formatter, "after credits and refunds"', () => {
    expect(copy.fargateCollapsedLine(-5)).toBe('ECS so far this month: -$5.00 after credits and refunds.')
    expect(copy.fargateCollapsedLine(-1234.567)).toBe('ECS so far this month: -$1,234.57 after credits and refunds.')
    expect(copy.fargateCollapsedLine(-0.006)).toBe('ECS so far this month: -$0.01 after credits and refunds.')
  })
})

describe('founder rulings N-4: Fargate usage zero in the reported days', () => {
  it('only the Fargate usage figures give way to the message: the ECS-not-Fargate row, the net, Other ECS and the footer stay', () => {
    const v = fargateSplitView(NO_FARGATE_USAGE)
    expect(v).toEqual({
      kind: 'no_fargate_usage',
      title: 'Fargate (ECS) · December 2026',
      freshness: { lead: 'AWS data through Dec 2 (final)', rest: ['Dec 3 still updating', 'Dec 4 not reported yet'] },
      message: 'AWS reported no Fargate usage for December 2026.',
      notFargateRow: { key: 'ecs_not_fargate', label: "ECS charges that aren't Fargate", detail: 'EC2 launch type, ECS Anywhere, Managed Instances', amount: '$7.30', names: [] },
      ecsNet: '$9.40',
      soFar: 'so far, includes Dec 3',
      otherEcsRow: { key: 'other_ecs', label: 'Other ECS charges', detail: 'not recognised yet, not counted as Fargate', amount: '$2.10', names: [{ usageType: 'USE1-ECS-Example-Hours', amount: '$2.10' }] },
      footer: { days: 'The total includes Dec 3, which AWS may still change. No amount is shown for Dec 4.', request: 'Loaded on request: 1 Cost Explorer request (USD 0.01 to your AWS account), reused for up to 4 hours' },
    })
    expect(noFargateSpend(NO_FARGATE_USAGE)).toBe(false)
  })
  it('"ECS charges that aren\'t Fargate" at $0: no such row; the net and Other ECS stay', () => {
    const v = fargateSplitView(NO_FARGATE_USAGE_OTHER_ECS_ONLY)
    if (v.kind !== 'no_fargate_usage') throw new Error('expected no_fargate_usage')
    expect(v.notFargateRow).toBeNull()
    expect([v.ecsNet, v.otherEcsRow?.amount]).toEqual(['$2.10', '$2.10'])
  })
  it('"Other ECS charges" at $0: no such row; the net is after credits', () => {
    const v = fargateSplitView(NO_FARGATE_USAGE_EC2_ONLY)
    if (v.kind !== 'no_fargate_usage') throw new Error('expected no_fargate_usage')
    expect(v.otherEcsRow).toBeNull()
    expect([v.notFargateRow?.amount, v.ecsNet]).toEqual(['$7.30', '$5.30'])
  })
  it('a Fargate usage that would print as -$0.00 is "no usage" too; a positive sub-cent one is a breakdown ("<$0.01")', () => {
    const nearZero = (fargateUsage: number) => ({ ...NO_FARGATE_USAGE, totals: { ...NO_FARGATE_USAGE.totals!, fargateUsage } })
    expect(fargateSplitView(nearZero(-0.004)).kind).toBe('no_fargate_usage')
    const tiny = fargateSplitView(nearZero(0.003))
    if (tiny.kind !== 'opened') throw new Error('expected opened')
    expect(tiny.fargateTotal).toBe('<$0.01')
  })
  it('another month: the period follows period.start', () => {
    const nov = { ...NO_FARGATE_USAGE, period: { start: '2026-11-01', end: '2026-12-01' } }
    const v = fargateSplitView(nov)
    if (v.kind !== 'no_fargate_usage') throw new Error('expected no_fargate_usage')
    expect([v.title, v.message]).toEqual(['Fargate (ECS) · November 2026', 'AWS reported no Fargate usage for November 2026.'])
  })
})

describe('founder ruling RC-N1: the footer counts the totals the card shows', () => {
  const day = (date: string, reportState: 'final' | 'updating' | 'not_reported') => ({ date, reportState, components: null, adjustments: null, net: null, lineItems: 0 })
  /** The same days on both cards: a breakdown (two totals) and a no-Fargate-usage answer (one total, the ECS net). */
  const both = (days: ReturnType<typeof day>[]) => {
    const opened = fargateSplitView({ ...MAIN, days })
    const noUsage = fargateSplitView({ ...NO_FARGATE_USAGE, days })
    if (opened.kind !== 'opened' || noUsage.kind !== 'no_fargate_usage') throw new Error('expected opened and no_fargate_usage')
    return [opened.footer.days, noUsage.footer.days]
  }
  it('days still updating: "Both totals include …" on the opened card, "The total includes …" on the no-usage card', () => {
    expect(both([day('2026-12-01', 'final'), day('2026-12-02', 'final'), day('2026-12-03', 'updating'), day('2026-12-04', 'not_reported')])).toEqual([
      'Both totals include Dec 3, which AWS may still change. No amount is shown for Dec 4.',
      'The total includes Dec 3, which AWS may still change. No amount is shown for Dec 4.',
    ])
    expect(both([day('2026-12-01', 'final'), day('2026-12-02', 'updating'), day('2026-12-03', 'updating')])).toEqual([
      'Both totals include Dec 2–3, which AWS may still change.',
      'The total includes Dec 2–3, which AWS may still change.',
    ])
  })
  it('no day still updating: the no-usage card shows what the opened card shows (already singular)', () => {
    expect(both([day('2026-12-01', 'final'), day('2026-12-02', 'final'), day('2026-12-03', 'not_reported')])).toEqual(['No amount is shown for Dec 3.', 'No amount is shown for Dec 3.'])
    expect(both([day('2026-12-01', 'final'), day('2026-12-02', 'final')])).toEqual([null, null])
  })
})
