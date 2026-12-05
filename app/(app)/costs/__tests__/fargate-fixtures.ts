/**
 * Fargate spend UI fixtures: GET /api/platform/costs/fargate answers shaped like the backend's
 * (backend/src/services/fargate-spend.ts) and Costs page trends whose ECS line feeds the collapsed card.
 * Figures are the mock's illustrative ones (Main.dc.html, States.dc.html). Usage-type names are
 * placeholders in the AWS naming pattern; no account, ARN or real data.
 */
import type { FargateComponent, FargateSpend, UsageTypeVerification } from '@/lib/services/fargate-spend.service'

const FARGATE: FargateComponent[] = ['vcpu', 'memory', 'ephemeral_storage', 'spot_vcpu', 'spot_memory', 'windows_os_license', 'other_fargate']
const ALL: FargateComponent[] = [...FARGATE, 'ecs_not_fargate', 'other_ecs']
const VERIFICATION: Record<FargateComponent, UsageTypeVerification> = {
  vcpu: 'verified', memory: 'verified', ephemeral_storage: 'verified', spot_vcpu: 'unverified', spot_memory: 'unverified',
  windows_os_license: 'verified', other_fargate: 'unrecognised', ecs_not_fargate: 'verified', other_ecs: 'unrecognised',
}
/** The backend's static bucket list (FARGATE_SPEND_BUCKETS), in display order. */
export const BUCKETS = ALL.map((component) => ({ component, fargate: FARGATE.includes(component), verification: VERIFICATION[component] }))

export type UsageRow = FargateSpend['byUsageType'][number]
export const usage = (usageType: string, component: FargateComponent, amount: number, over: Partial<UsageRow> = {}): UsageRow => ({
  usageType, component, amount, architecture: null, os: null,
  verification: component === 'other_fargate' || component === 'other_ecs' ? 'unrecognised' : VERIFICATION[component],
  ...over,
})

const round2 = (x: number) => Math.round(x * 100) / 100

/** Dec 1–2 final, Dec 3 still updating, Dec 4 not reported yet (the mock's days). */
export const MAIN_DAYS: FargateSpend['days'] = [
  { date: '2026-12-01', reportState: 'final', components: null, adjustments: null, net: null, lineItems: 0 },
  { date: '2026-12-02', reportState: 'final', components: null, adjustments: null, net: null, lineItems: 0 },
  { date: '2026-12-03', reportState: 'updating', components: null, adjustments: null, net: null, lineItems: 0 },
  { date: '2026-12-04', reportState: 'not_reported', components: null, adjustments: null, net: null, lineItems: 0 },
]

/**
 * A breakdown built the backend's way from usage rows: components = Σ rows per bucket, fargateUsage = Σ Fargate
 * buckets, ecsNet = usage + adjustments. `adjustment` is the credits/refunds/Savings Plans line.
 */
export function fargateSpend(rows: UsageRow[], { adjustment = 0, days = MAIN_DAYS, lineItems }: { adjustment?: number; days?: FargateSpend['days']; lineItems?: number } = {}): FargateSpend {
  const components = Object.fromEntries(ALL.map((c) => [c, 0])) as Record<FargateComponent, number>
  for (const r of rows) components[r.component] = round2(components[r.component] + r.amount)
  const fargateUsage = round2(FARGATE.reduce((s, c) => s + components[c], 0))
  const usageAll = round2(ALL.reduce((s, c) => s + components[c], 0))
  const reported = days.filter((d) => d.reportState !== 'not_reported').length
  const dayCounts = {
    final: days.filter((d) => d.reportState === 'final').length,
    updating: days.filter((d) => d.reportState === 'updating').length,
    notReported: days.filter((d) => d.reportState === 'not_reported').length,
  }
  return {
    period: { start: '2026-12-01', end: '2026-12-05' },
    basis: { components: 'usage_before_credits_refunds_savings_plans', net: 'net_after_credits_refunds_savings_plans', componentsSumToNet: false, metric: 'UnblendedCost', currency: 'USD', rounding: 'unrounded' },
    buckets: BUCKETS,
    fetchedAt: '2026-12-04T15:00:00.000Z',
    days,
    totals: reported === 0 ? null : {
      components,
      fargateUsage,
      ecsNotFargate: components.ecs_not_fargate,
      otherEcs: components.other_ecs,
      adjustments: adjustment ? [{ recordType: 'SavingsPlanNegation', amount: adjustment }] : [],
      ecsNet: round2(usageAll + adjustment),
    },
    byUsageType: reported === 0 ? [] : [...rows].sort((a, b) => Math.abs(b.amount) - Math.abs(a.amount)),
    dayCounts,
    lineItems: lineItems ?? (reported === 0 ? 0 : rows.length + (adjustment ? 1 : 0)),
    unrecognisedUsageTypes: rows.filter((r) => r.verification === 'unrecognised').map((r) => r.usageType).sort(),
  }
}

/** Main.dc.html: vCPU $298.14, Memory $96.02, storage $6.40, Other Fargate $11.81 (2 names), Other ECS $2.10; net $371.55. */
export const MAIN_ROWS: UsageRow[] = [
  usage('USE1-Fargate-vCPU-Hours:perCPU', 'vcpu', 244.48, { architecture: 'x86', os: 'linux' }),
  usage('USE1-Fargate-ARM-vCPU-Hours:perCPU', 'vcpu', 53.66, { architecture: 'arm', os: 'linux' }),
  usage('USE1-Fargate-GB-Hours', 'memory', 78.73, { architecture: 'x86', os: 'linux' }),
  usage('USE1-Fargate-ARM-GB-Hours', 'memory', 17.29, { architecture: 'arm', os: 'linux' }),
  usage('USE1-Fargate-EphemeralStorage-GB-Hours', 'ephemeral_storage', 6.4),
  usage('USE1-Fargate-Example-A-Hours', 'other_fargate', 9.2),
  usage('USE1-Fargate-Example-B-Hours', 'other_fargate', 2.61),
  usage('USE1-ECS-Example-Hours', 'other_ecs', 2.1),
]
/** ecsNet = 412.37 + 2.10 − 42.92 = 371.55, the mock's net and the collapsed card's ECS so far. */
export const MAIN = fargateSpend(MAIN_ROWS, { adjustment: -42.92 })

/** States E: Spot-like names (unverified) $50.00 + $4.20 fold into Other Fargate with its $11.81 → $66.01. */
export const SPOT = fargateSpend([
  ...MAIN_ROWS.filter((r) => r.component !== 'other_ecs'),
  usage('USE1-SpotUsage-Fargate-vCPU-Hours:perCPU', 'spot_vcpu', 50, { architecture: 'x86', os: 'linux' }),
  usage('USE1-SpotUsage-Fargate-GB-Hours', 'spot_memory', 4.2, { architecture: 'x86', os: 'linux' }),
])

/** States F: Windows OS licence $18.40 (Fargate), ECS charges that aren't Fargate $7.30, Other ECS $2.10 (outside the Fargate total). */
export const EXTRA_ROWS = fargateSpend([
  ...MAIN_ROWS,
  usage('USE1-Fargate-Windows-OS-Hours:perCPU', 'windows_os_license', 18.4, { os: 'windows' }),
  usage('USE1-ECS-EC2-vCPU-Hours', 'ecs_not_fargate', 7.3),
])

/** States C: the 1st, nothing reported yet. */
export const NOTHING_REPORTED = fargateSpend([], { days: [{ date: '2026-12-01', reportState: 'not_reported', components: null, adjustments: null, net: null, lineItems: 0 }] })

/** States D: reported days, no ECS line at all (hide the card). */
export const NO_SPEND = fargateSpend([], { days: MAIN_DAYS })

/** Founder ruling N-4: ECS charges, none of them Fargate (all EC2 launch type, plus an unrecognised ECS name). */
export const NO_FARGATE_USAGE = fargateSpend([
  usage('USE1-ECS-EC2-vCPU-Hours', 'ecs_not_fargate', 7.3),
  usage('USE1-ECS-Example-Hours', 'other_ecs', 2.1),
])
/** N-4 with "Other ECS charges" at $0: EC2 launch type only, after a credit (net $5.30). */
export const NO_FARGATE_USAGE_EC2_ONLY = fargateSpend([usage('USE1-ECS-EC2-vCPU-Hours', 'ecs_not_fargate', 7.3)], { adjustment: -2 })
/** N-4 with "ECS charges that aren't Fargate" at $0: only an unrecognised ECS name. */
export const NO_FARGATE_USAGE_OTHER_ECS_ONLY = fargateSpend([usage('USE1-ECS-Example-Hours', 'other_ecs', 2.1)])

/** States G: only on-demand x86 rows, Dec 3 still updating, Dec 4 not reported. */
export const UPDATING_ONLY_X86 = fargateSpend([
  usage('USE1-Fargate-vCPU-Hours:perCPU', 'vcpu', 300.0, { architecture: 'x86', os: 'linux' }),
  usage('USE1-Fargate-GB-Hours', 'memory', 112.37, { architecture: 'x86', os: 'linux' }),
])

const ECS = 'Amazon Elastic Container Service'

/**
 * A 30d trend response: 31 points, Nov 4 .. Dec 4 (today). Dec 3 updating, Dec 4 not reported. The ECS line on
 * Dec 1–3 adds up to `ecsDecember` (default $371.55); November days carry ECS too (never counted).
 */
export function trendWithEcs(ecsDecember: number | null = 371.55, { withByService = true }: { withByService?: boolean } = {}) {
  const decemberDays = ['2026-12-01', '2026-12-02', '2026-12-03']
  const perDay = ecsDecember === null ? null : [round2(ecsDecember / 3), round2(ecsDecember / 3)]
  const decemberEcs = perDay ? [...perDay, round2(ecsDecember! - perDay[0] - perDay[1])] : null
  return Array.from({ length: 31 }, (_, i) => {
    const date = new Date(Date.UTC(2026, 10, 4 + i)).toISOString().slice(0, 10)
    const reportState = i === 30 ? 'not_reported' : i === 29 ? 'updating' : 'final'
    const reported = reportState !== 'not_reported'
    const decIndex = decemberDays.indexOf(date)
    const ecs = !reported ? null : decIndex >= 0 ? (decemberEcs ? decemberEcs[decIndex] : null) : 9.99
    const byService = !reported ? [] : [{ service: 'Amazon Elastic Compute Cloud - Compute', amount: 40 }, ...(ecs !== null ? [{ service: ECS, amount: ecs }] : [])]
    const display = byService.map((s) => ({ service: s.service === ECS ? 'ECS' : 'EC2', amount: s.amount, color: s.service === ECS ? '#0D9488' : '#2563EB' }))
    const total = round2(display.reduce((s, x) => s + x.amount, 0))
    return { date, compute: total, storage: 0, database: 0, network: 0, other: 0, total, lineItems: display.length, reportState, byServiceDisplay: display, ...(withByService ? { byService } : {}) }
  })
}
