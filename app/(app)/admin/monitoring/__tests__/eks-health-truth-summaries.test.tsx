/**
 * EKS health truth UI, Operational Health summaries (founder lock Dec 8; review-logs/eks-health-truth/ui-mock,
 * board 0 rows 9-13, 15, 16; board 3 V1-V5; V3's never-discovered form approved Dec 8). One test per row, with
 * its exact locked string.
 *
 * Rows 8 and 14 wait for backend fix round 5 (founder ruling Dec 8): their tests pin TODAY's output, so finishing
 * them shows up as a deliberate test change. Fixtures only.
 */
import { describe, expect, it, vi } from 'vitest'
import type { AlarmsData, Breakdown, PlanInfo, ResourcesData, Source } from '../operational-health/observabilityTypes'
import { bannerView, monitorView, typeCards } from '../operational-health/operationalHealthModel'
import { EKS_COPY, MONITOR_GROUPS, PAGE_COPY } from '../operational-health/operationalHealthCopy'
import type { ExplorerEvidence } from '../operational-health/discoveryEvidence'
import type { EksDiscovery } from '@/lib/services/aws-services.service'

vi.hoisted(() => {
  // The mock's times are Eastern ("today, 7:58 PM EST").
  process.env.TZ = 'America/New_York'
})

const HOME = 'us-east-1'
const COMPLETE: ExplorerEvidence = { state: 'complete' }
/** Dec 7, 8:24 PM EST. */
const NOW = new Date('2026-12-08T01:24:00.000Z')
const SWEEP = '2026-12-08T01:21:00.000Z'

const ZERO: Breakdown = {
  count: 0, measured: 0, passing: 0, needs_attention: 0, failing: 0, check_unknown: 0, check_failed: 0,
  neutral: 0, stopped: 0, no_activity: 0, not_enough_traffic: 0, not_measured: 0, outside_scope: 0,
  reporting: 0, no_telemetry: 0, unknown: 0,
}
function bd(over: Partial<Breakdown>): Breakdown {
  const b = { ...ZERO, ...over }
  b.neutral = b.stopped + b.no_activity + b.not_enough_traffic
  b.measured = b.passing + b.needs_attention + b.failing + b.check_unknown
  b.reporting = b.measured
  b.count = b.measured + b.neutral + b.not_measured + b.outside_scope
  return b
}
function okResources(types: Record<string, Breakdown>): Source<ResourcesData> {
  const fleet = { ...ZERO }
  for (const b of Object.values(types)) for (const k of Object.keys(fleet) as (keyof Breakdown)[]) fleet[k] += b[k]
  return {
    state: 'ok',
    data: {
      status: 'ok', region: HOME, account_count: 1, multiple_accounts: false, range: '1h', collection: 'complete',
      checked_at: SWEEP, captured_at: SWEEP, inventory_capped: false, inventory_capped_reasons: [], type_breakdown: types, fleet_summary: fleet,
    } as ResourcesData,
  }
}
const ALARMS: Source<AlarmsData> = {
  state: 'ok',
  data: { status: 'ok', reason: null, checked_at: SWEEP, region: HOME, in_alarm: [], in_alarm_complete: true, configured_count: 3, configured_count_complete: true, truncated: false },
}

describe('board 0 row 9: the green banner names EKS clusters, never "stopped or idle"', () => {
  it('V1 exactly as render.tsx bannerGreen', () => {
    const b = bannerView(okResources({ ec2: bd({ passing: 3 }), eks: bd({ stopped: 2, outside_scope: 1 }) }), ALARMS, COMPLETE)!
    expect(b).toEqual({
      kind: 'green', tone: 'success', headline: 'No issues detected in measured checks', action: null,
      lines: [
        '3 of 3 measured resources are passing, and no CloudWatch alarms are in ALARM. 2 EKS clusters being created or deleted aren’t counted. 1 EKS cluster in another region is checked but not counted here. Some resource types and signals aren’t measured yet; see "What we monitor".',
        '3 of 6 resources have health checks.',
      ],
    })
  })

  it('other types keep their sentences; EKS clusters are taken out of them', () => {
    const b = bannerView(okResources({ ec2: bd({ passing: 1, stopped: 1, outside_scope: 2 }), eks: bd({ passing: 1, stopped: 1, outside_scope: 2 }) }), ALARMS, COMPLETE)!
    expect(b.lines[0]).toBe(
      '2 of 2 measured resources are passing, and no CloudWatch alarms are in ALARM. 1 stopped or idle resource isn’t counted. 1 EKS cluster being created or deleted isn’t counted. 2 resources outside this account or region aren’t checked. 2 EKS clusters in other regions are checked but not counted here. Some resource types and signals aren’t measured yet; see "What we monitor".',
    )
  })

  it('standard singular and plural (founder, Dec 8)', () => {
    expect([1, 2].map(EKS_COPY.bannerNeutral)).toEqual(['1 EKS cluster being created or deleted isn’t counted.', '2 EKS clusters being created or deleted aren’t counted.'])
    expect([1, 2].map(EKS_COPY.bannerOutside)).toEqual(['1 EKS cluster in another region is checked but not counted here.', '2 EKS clusters in other regions are checked but not counted here.'])
  })

  it('nothing measured: the same EKS sentences', () => {
    const b = bannerView(okResources({ eks: bd({ stopped: 2 }) }), ALARMS, COMPLETE)!
    expect(b).toMatchObject({ kind: 'nothing_measured', lines: ['No resource in this account and region has a check result yet. 2 EKS clusters being created or deleted aren’t counted.'] })
  })
})

describe('board 0 row 10: the Region tile caption', () => {
  it('names EKS in other regions as checked and listed, but not counted (render.tsx tile)', () => {
    expect(PAGE_COPY.regionCaption(HOME)).toBe(
      "This page checks your home region, us-east-1. EKS clusters in other regions are checked and listed, but not counted. Other resources in other regions aren't checked here yet.",
    )
  })
})

const PLAN: PlanInfo = { status: 'known', tier: 'pro' }
const SEE = { label: 'See plans', href: '/pricing' }
const eksMonitorRow = (resources: Source<ResourcesData>, discovery: EksDiscovery | null) =>
  monitorView(resources, ALARMS, { state: 'none' }, PLAN, SEE, COMPLETE, 'unknown', discovery, NOW).groups.flatMap((g) => g.rows).find((r) => r.key === 'type:eks')!
const FLEET_TYPES = { ec2: bd({ passing: 2 }), eks: bd({ passing: 1, failing: 2, needs_attention: 1, check_unknown: 1, stopped: 3, outside_scope: 2 }) }
const FRESH: EksDiscovery = { last_successful_at: '2026-12-08T00:58:00.000Z', stale: false }
const NOT_CHECKED = 'Node groups, workloads and application availability aren’t checked.'

describe('board 0 rows 11 and 15: What we monitor, clusters listed (board 1)', () => {
  it('signals name the control plane only; the reason says what isn\'t checked (render.tsx mrow eks)', () => {
    const row = eksMonitorRow(okResources(FLEET_TYPES), FRESH)
    expect(row).toEqual({
      key: 'type:eks', label: 'EKS · cluster status, health issues · control plane only', service: 'EKS', signals: 'cluster status, health issues · control plane only',
      state: 'monitored', stateText: 'Monitored', reason: NOT_CHECKED, link: null, retry: null,
    })
    expect(MONITOR_GROUPS[0].rows.find((d) => d.kind === 'type' && d.type === 'eks')).toEqual({ kind: 'type', type: 'eks', signals: EKS_COPY.monitorSignals })
  })

  it('the not-checked line also shows with no eks_discovery, and after the row\'s own reason', () => {
    expect(eksMonitorRow(okResources(FLEET_TYPES), null).reason).toBe(NOT_CHECKED)
    const failed = eksMonitorRow(okResources({ eks: bd({ check_unknown: 2, check_failed: 2 }) }), FRESH)
    expect(failed).toMatchObject({ state: 'couldnt_check', reason: `The checks failed or were denied. ${NOT_CHECKED}` })
  })

  it('the type card keeps MEASURED_BY (no "control plane only")', () => {
    expect(typeCards(okResources(FLEET_TYPES), COMPLETE)!.find((c) => c.type === 'eks')!.measuredBy).toBe('cluster status, health issues')
  })
})

describe('board 0 rows 12-13: None found, gated on discovery freshness (FD-5)', () => {
  const none = okResources({ ec2: bd({ passing: 2 }) })

  it('V2: fresh discovery: "No EKS clusters found" with the last successful discovery time', () => {
    expect(eksMonitorRow(none, FRESH)).toMatchObject({ state: 'none_found', stateText: 'No EKS clusters found', reason: 'Last successful discovery: today, 7:58 PM EST' })
  })

  it('V3: no successful discovery of us-east-1 in 24 h: "Couldn\'t check", with the last time', () => {
    expect(eksMonitorRow(none, { last_successful_at: '2026-12-06T19:04:00.000Z', stale: true })).toMatchObject({
      state: 'couldnt_check', stateText: "Couldn't check",
      reason: 'No successful discovery of us-east-1 in the last 24 hours (last: Dec 6, 2026, 2:04 PM EST), so DevControl can’t say you have none.',
    })
  })

  it('V3 keeps the page\'s date format, with the year (founder, Dec 8)', () => {
    const reason = eksMonitorRow(none, { last_successful_at: '2026-12-06T19:04:00.000Z', stale: true }).reason!
    expect(reason).toContain('(last: Dec 6, 2026, 2:04 PM EST)')
  })

  it('the new sentences use curly apostrophes (founder, Dec 8)', () => {
    for (const s of [EKS_COPY.neverDiscovered(HOME), EKS_COPY.stale(HOME, 'x'), EKS_COPY.notChecked, EKS_COPY.mismatch, EKS_COPY.bannerNeutral(1), EKS_COPY.bannerNeutral(2)]) {
      expect(s).toMatch(/’/)
      expect(s).not.toContain("'")
    }
  })

  it('V3 (approved Dec 8): never discovered: "Couldn\'t check", no time', () => {
    expect(eksMonitorRow(none, { last_successful_at: null, stale: true })).toMatchObject({
      state: 'couldnt_check', stateText: "Couldn't check",
      reason: 'No successful discovery of us-east-1 yet, so DevControl can’t confirm whether any EKS clusters are present.',
    })
  })

  it('no eks_discovery in the answer: exactly as today', () => {
    expect(eksMonitorRow(none, null)).toMatchObject({ state: 'none_found', stateText: 'No EKS clusters found', reason: null })
  })

  it('a discovery that didn\'t finish keeps its own Couldn\'t check, whatever the freshness', () => {
    const capped: Source<ResourcesData> = { state: 'ok', data: { ...(none as { data: object }).data, inventory_capped: true } as ResourcesData }
    expect(eksMonitorRow(capped, FRESH)).toMatchObject({ state: 'couldnt_check', reason: "Discovery didn't finish, so we can't say none exist." })
  })
})

describe('board 0 row 16: the extended-support mismatch flag (V5)', () => {
  it('listed: state unchanged, the note in place of the not-checked line', () => {
    expect(eksMonitorRow(okResources(FLEET_TYPES), { ...FRESH, extended_support_mismatch: true })).toMatchObject({
      state: 'monitored', stateText: 'Monitored', reason: 'Your extended-support cost check found EKS clusters this list doesn’t show. The list may be incomplete.',
    })
  })

  it('none found: state unchanged, the note after the discovery time', () => {
    expect(eksMonitorRow(okResources({ ec2: bd({ passing: 2 }) }), { ...FRESH, extended_support_mismatch: true })).toMatchObject({
      state: 'none_found', reason: `Last successful discovery: today, 7:58 PM EST ${EKS_COPY.mismatch}`,
    })
  })

  it('false: no note', () => {
    expect(eksMonitorRow(okResources(FLEET_TYPES), { ...FRESH, extended_support_mismatch: false }).reason).toBe(NOT_CHECKED)
  })
})

describe('BLOCKED (round 5): rows 8 and 14 read as today', () => {
  it('row 8: the type card still says "{n} stopped" and "outside this account or region"', () => {
    // Locked: detail "2 failing · 1 needs attention · 1 can’t be checked · 1 being created · 2 being deleted or deleted · 2 in other regions, not counted".
    expect(typeCards(okResources(FLEET_TYPES), COMPLETE)!.find((c) => c.type === 'eks')).toMatchObject({
      title: 'EKS · 10', pill: { tone: 'danger', text: '1 of 5 passing' },
      detail: "2 failing · 1 needs attention · 1 can't be checked · 3 stopped · 2 outside this account or region",
    })
  })

  it('row 14 (V4): only clusters being created or deleted still reads "Monitored"', () => {
    // Locked (extension approved Dec 8): "None running" + "{n} EKS clusters found: … No active clusters to check."
    expect(eksMonitorRow(okResources({ eks: bd({ stopped: 2 }) }), FRESH)).toMatchObject({ state: 'monitored', stateText: 'Monitored', reason: NOT_CHECKED })
  })
})
