/**
 * EKS health truth UI, Operational Health summaries (founder lock Dec 8; review-logs/eks-health-truth/ui-mock,
 * board 0 rows 8-16; board 3 V1-V5; V3's never-discovered form and V4's extension approved Dec 8). One test per row,
 * with its exact locked string. Rows 8 and 14 read backend fix round 5's type_breakdown.eks split (G2) as sent.
 * Fixtures only.
 */
import { describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import type { AlarmsData, Breakdown, EksBreakdownSplit, PlanInfo, ResourcesData, Source, TypeBreakdown } from '../operational-health/observabilityTypes'
import { bannerView, monitorView, typeCards } from '../operational-health/operationalHealthModel'
import { EKS_COPY, EKS_ROW, MONITOR_GROUPS, PAGE_COPY } from '../operational-health/operationalHealthCopy'
import type { ExplorerEvidence } from '../operational-health/discoveryEvidence'
import { STATE_CHIP, WhatWeMonitor } from '../operational-health/WhatWeMonitor'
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
/**
 * type_breakdown.eks as round 5 sends it (G2): `stopped` = creating_no_health_data + being_deleted + deleted, and
 * outside_region_checked (each also in outside_scope). Every EKS breakdown has all four keys.
 */
function eksBd(over: Partial<Breakdown>, split: EksBreakdownSplit = {}): TypeBreakdown {
  return { ...bd(over), creating_no_health_data: 0, being_deleted: 0, deleted: 0, outside_region_checked: 0, ...split }
}
function okResources(types: Record<string, TypeBreakdown>): Source<ResourcesData> {
  const fleet = { ...ZERO }
  for (const b of Object.values(types)) for (const k of Object.keys(fleet) as (keyof Breakdown)[]) fleet[k] += b[k]
  return {
    state: 'ok',
    data: {
      status: 'ok', region: HOME, account_count: 1, multiple_accounts: false, range: '1h', collection: 'complete',
      checked_at: SWEEP, captured_at: SWEEP, inventory_capped: false, inventory_capped_reasons: [], type_breakdown: types, fleet_summary: fleet, multi_region_effective: true,
    } as ResourcesData,
  }
}
const ALARMS: Source<AlarmsData> = {
  state: 'ok',
  data: { status: 'ok', reason: null, checked_at: SWEEP, region: HOME, in_alarm: [], in_alarm_complete: true, configured_count: 3, configured_count_complete: true, truncated: false },
}

describe('board 0 row 9: the green banner names EKS clusters, never "stopped or idle"', () => {
  it('V1 exactly as render.tsx bannerGreen', () => {
    const b = bannerView(okResources({ ec2: bd({ passing: 3 }), eks: eksBd({ stopped: 2, outside_scope: 1 }, { creating_no_health_data: 1, being_deleted: 1, outside_region_checked: 1 }) }), ALARMS, COMPLETE)!
    expect(b).toEqual({
      kind: 'green', tone: 'success', headline: 'No issues detected in measured checks', action: null,
      lines: [
        '3 of 3 measured resources are passing, and no CloudWatch alarms are in ALARM. 2 EKS clusters being created or deleted aren’t counted. 1 EKS cluster in another region isn’t counted here. Some resource types and signals aren’t measured yet; see "What we monitor".',
        '3 of 6 resources have health checks.',
      ],
    })
  })

  it('other types keep their sentences; EKS clusters are taken out of them', () => {
    const b = bannerView(okResources({ ec2: bd({ passing: 1, stopped: 1, outside_scope: 2 }), eks: eksBd({ passing: 1, stopped: 1, outside_scope: 2 }, { deleted: 1, outside_region_checked: 2 }) }), ALARMS, COMPLETE)!
    expect(b.lines[0]).toBe(
      '2 of 2 measured resources are passing, and no CloudWatch alarms are in ALARM. 1 stopped or idle resource isn’t counted. 1 EKS cluster being created or deleted isn’t counted. 2 resources outside this account or region aren’t checked. 2 EKS clusters in other regions aren’t counted here. Some resource types and signals aren’t measured yet; see "What we monitor".',
    )
  })

  it('round 5: only the clusters with their own result in other regions are named; another EKS cluster outside the scope (another account, not described) stays with the resources that aren\'t', () => {
    const b = bannerView(okResources({ ec2: bd({ passing: 2 }), eks: eksBd({ passing: 1, outside_scope: 3 }, { outside_region_checked: 2 }) }), ALARMS, COMPLETE)!
    expect(b.lines[0]).toBe(
      '3 of 3 measured resources are passing, and no CloudWatch alarms are in ALARM. 1 resource outside this account or region isn’t checked. 2 EKS clusters in other regions aren’t counted here. Some resource types and signals aren’t measured yet; see "What we monitor".',
    )
    // An answer without outside_region_checked claims none was checked.
    const old = bannerView(okResources({ ec2: bd({ passing: 2 }), eks: bd({ passing: 1, outside_scope: 1 }) }), ALARMS, COMPLETE)!
    expect(old.lines[0]).toContain('1 resource outside this account or region isn’t checked.')
    expect(old.lines[0]).not.toContain('EKS cluster in another region')
  })

  it('standard singular and plural (founder, Dec 8)', () => {
    expect([1, 2].map(EKS_COPY.bannerNeutral)).toEqual(['1 EKS cluster being created or deleted isn’t counted.', '2 EKS clusters being created or deleted aren’t counted.'])
    expect([1, 2].map(EKS_COPY.bannerOutside)).toEqual(['1 EKS cluster in another region isn’t counted here.', '2 EKS clusters in other regions aren’t counted here.'])
  })

  it('founder ruling Dec 9 (M-1): the count never says "checked", whatever the other-region clusters\' own results', () => {
    // The reviewer's case: EC2 passing, one home cluster passing, dr-cluster in eu-west-1 access-denied. The backend's
    // outside_region_checked counts it (it has its own result, couldn't check); the banner names it without "checked".
    const b = bannerView(okResources({ ec2: bd({ passing: 2 }), eks: eksBd({ passing: 1, outside_scope: 1 }, { outside_region_checked: 1 }) }), ALARMS, COMPLETE)!
    expect(b.kind).toBe('green')
    expect(b.lines[0]).toContain('1 EKS cluster in another region isn’t counted here.')
    for (const n of [1, 2, 1200]) expect(EKS_COPY.bannerOutside(n)).not.toMatch(/checked/)
    expect(EKS_COPY.bannerOutside(1200)).toBe('1,200 EKS clusters in other regions aren’t counted here.')
    // Nothing measured (only other-region clusters): the same sentence, no "checked" either.
    const none = bannerView(okResources({ eks: eksBd({ outside_scope: 2 }, { outside_region_checked: 2 }) }), ALARMS, COMPLETE)!
    expect(none).toMatchObject({ kind: 'nothing_measured', lines: ['No resource in this account and region has a check result yet. 2 EKS clusters in other regions aren’t counted here.'] })
  })

  it('nothing measured: the same EKS sentences', () => {
    const b = bannerView(okResources({ eks: eksBd({ stopped: 2 }, { creating_no_health_data: 1, deleted: 1 }) }), ALARMS, COMPLETE)!
    expect(b).toMatchObject({ kind: 'nothing_measured', lines: ['No resource in this account and region has a check result yet. 2 EKS clusters being created or deleted aren’t counted.'] })
  })
})

describe('board 0 row 10: the Region tile caption', () => {
  it('names EKS in other regions as checked and listed, but not counted (render.tsx tile)', () => {
    expect(PAGE_COPY.regionCaption(HOME)).toBe(
      'This page checks your home region, us-east-1. EKS clusters in other regions are checked and listed, but not counted. Other resources in other regions aren’t checked here yet.',
    )
  })
})

const PLAN: PlanInfo = { status: 'known', tier: 'pro' }
const SEE = { label: 'See plans', href: '/pricing' }
const eksMonitorRow = (resources: Source<ResourcesData>, discovery: EksDiscovery | null) =>
  monitorView(resources, ALARMS, { state: 'none' }, PLAN, SEE, COMPLETE, 'unknown', discovery, NOW).groups.flatMap((g) => g.rows).find((r) => r.key === 'type:eks')!
/** The mock fleet's type_breakdown.eks, as backend-fix-round-5.md §2 G2 gives it. */
const FLEET_TYPES = {
  ec2: bd({ passing: 2 }),
  eks: eksBd({ passing: 1, failing: 2, needs_attention: 1, check_unknown: 1, stopped: 3, outside_scope: 2 }, { creating_no_health_data: 1, being_deleted: 1, deleted: 1, outside_region_checked: 2 }),
}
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
    const failed = eksMonitorRow(okResources({ eks: eksBd({ check_unknown: 2, check_failed: 2 }) }), FRESH)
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

  it('the new sentences use curly apostrophes (founder, Dec 8; Dec 9: all new copy)', () => {
    for (const s of [
      EKS_COPY.neverDiscovered(HOME), EKS_COPY.stale(HOME, 'x'), EKS_COPY.notChecked, EKS_COPY.mismatch, EKS_COPY.bannerNeutral(1), EKS_COPY.bannerNeutral(2),
      EKS_COPY.bannerOutside(1), EKS_COPY.bannerOutside(2), EKS_ROW.reason.healthMissing, PAGE_COPY.regionCaption(HOME),
    ]) {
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

describe('board 0 row 8: the EKS type card (round 5 G2 counts)', () => {
  const card = (eks: TypeBreakdown) => typeCards(okResources({ ec2: bd({ passing: 2 }), eks }), COMPLETE)!.find((c) => c.type === 'eks')!

  it('the mock fleet: exactly render.tsx\'s card, except the page\'s existing "can\'t be checked" (straight apostrophe)', () => {
    expect(card(FLEET_TYPES.eks)).toEqual({
      type: 'eks', title: 'EKS · 10', pill: { tone: 'danger', text: '1 of 5 passing' },
      detail: "2 failing · 1 needs attention · 1 can't be checked · 1 being created · 2 being deleted or deleted · 2 in other regions, not counted",
      measuredBy: 'cluster status, health issues',
    })
  })

  it('only the parts that apply; standard singular', () => {
    expect(card(eksBd({ passing: 1, stopped: 1, outside_scope: 1 }, { deleted: 1, outside_region_checked: 1 })).detail).toBe('1 being deleted or deleted · 1 in another region, not counted')
    expect(card(eksBd({ passing: 1, stopped: 2 }, { creating_no_health_data: 2 })).detail).toBe('2 being created')
  })

  it('an EKS cluster outside the scope that wasn\'t checked (another account, not described) keeps "outside this account or region"', () => {
    expect(card(eksBd({ passing: 1, outside_scope: 3 }, { outside_region_checked: 2 })).detail).toBe('1 outside this account or region · 2 in other regions, not counted')
  })

  it('never "{n} stopped" when the split is sent; today\'s card when it isn\'t, or doesn\'t add up (never a guess)', () => {
    expect(card(FLEET_TYPES.eks).detail).not.toMatch(/stopped|outside this account/)
    expect(card(bd({ passing: 1, stopped: 3, outside_scope: 2 })).detail).toBe('3 stopped · 2 outside this account or region')
    expect(card(eksBd({ passing: 1, stopped: 3 }, { creating_no_health_data: 1 })).detail).toBe('3 stopped')
  })

  it('other types are unchanged', () => {
    const ec2 = typeCards(okResources({ ec2: bd({ passing: 1, stopped: 1, outside_scope: 1 }) }), COMPLETE)![0]
    expect(ec2.detail).toBe('1 stopped · 1 outside this account or region')
  })
})

describe('board 0 row 14 (V4): only clusters being created or deleted', () => {
  const only = (split: EksBreakdownSplit, extra: Partial<Breakdown> = {}) => {
    const stopped = (split.creating_no_health_data ?? 0) + (split.being_deleted ?? 0) + (split.deleted ?? 0)
    return okResources({ ec2: bd({ passing: 2 }), eks: eksBd({ stopped, ...extra }, split) })
  }

  it('render.tsx V4 with the Dec 8 extension: "None running", "No active clusters to check."', () => {
    expect(eksMonitorRow(only({ creating_no_health_data: 1, being_deleted: 1 }), FRESH)).toEqual({
      key: 'type:eks', label: 'EKS · cluster status, health issues · control plane only', service: 'EKS', signals: 'cluster status, health issues · control plane only',
      state: 'none_found', stateText: 'None running', reason: '2 EKS clusters found in us-east-1: 1 being created, 1 being deleted. No active clusters to check.', link: null, retry: null,
    })
  })

  it('only the parts that apply; "being deleted" and "deleted" kept apart; standard singular', () => {
    expect(eksMonitorRow(only({ deleted: 1 }), FRESH).reason).toBe('1 EKS cluster found in us-east-1: 1 deleted. No active clusters to check.')
    expect(eksMonitorRow(only({ creating_no_health_data: 2, being_deleted: 1, deleted: 3 }), FRESH).reason).toBe(
      '6 EKS clusters found in us-east-1: 2 being created, 1 being deleted, 3 deleted. No active clusters to check.',
    )
  })

  it('the mismatch note still shows (it never changes the state); no not-checked line', () => {
    expect(eksMonitorRow(only({ being_deleted: 1 }), { ...FRESH, extended_support_mismatch: true })).toMatchObject({
      state: 'none_found', stateText: 'None running', reason: `1 EKS cluster found in us-east-1: 1 being deleted. No active clusters to check. ${EKS_COPY.mismatch}`,
    })
  })

  // Founder ruling Dec 9 (review L-1) replaces the two "Monitored, as before" pins that stood here: a cluster in
  // another region beside home clusters being created or deleted, and an answer without the split, were "Monitored"
  // with no cluster having a result. Now "None running" (every home-region cluster is being created or deleted).
  it('V4 also with clusters in other regions (L-1): the home clusters, then row 9\'s other-region sentence; never "Monitored"', () => {
    expect(eksMonitorRow(only({ creating_no_health_data: 1, outside_region_checked: 1 }, { outside_scope: 1 }), FRESH)).toMatchObject({
      state: 'none_found', stateText: 'None running',
      reason: '1 EKS cluster found in us-east-1: 1 being created. No active clusters to check. 1 EKS cluster in another region isn’t counted here.',
    })
    expect(eksMonitorRow(okResources(FLEET_TYPES), FRESH).state).toBe('monitored')
  })

  it('names its scope, the home region (founder ruling Dec 9, review RN-1), then the other-region line when present', () => {
    expect(eksMonitorRow(only({ creating_no_health_data: 1 }), FRESH).reason).toBe('1 EKS cluster found in us-east-1: 1 being created. No active clusters to check.')
    expect(EKS_COPY.onlyNeutral(1, { creating: 1, beingDeleted: 0, deleted: 0 }, 'us-east-1')).toBe('1 EKS cluster found in us-east-1: 1 being created. No active clusters to check.')
    // The region is the response's home region, never a fixed one.
    const euHome = okResources({ eks: eksBd({ stopped: 2, outside_scope: 1 }, { being_deleted: 1, deleted: 1, outside_region_checked: 1 }) }) as { state: 'ok'; data: ResourcesData }
    expect(eksMonitorRow({ state: 'ok', data: { ...euHome.data, region: 'eu-west-2' } as ResourcesData }, FRESH)).toMatchObject({
      state: 'none_found', stateText: 'None running',
      reason: '2 EKS clusters found in eu-west-2: 1 being deleted, 1 deleted. No active clusters to check. 1 EKS cluster in another region isn’t counted here.',
    })
  })

  it('no split in the answer: "None running" with no parts (never a guess), never "Monitored"', () => {
    expect(eksMonitorRow(okResources({ eks: bd({ stopped: 2 }) }), FRESH)).toMatchObject({ state: 'none_found', stateText: 'None running', reason: null })
  })
})

describe('founder ruling Dec 9 (review L-1): "Monitored" only when a cluster has an actual health result', () => {
  const states = (eks: TypeBreakdown, discovery: EksDiscovery | null = FRESH) => {
    const r = eksMonitorRow(okResources({ ec2: bd({ passing: 2 }), eks }), discovery)
    return [r.state, r.stateText, r.reason]
  }

  it('the reviewer\'s case: one home cluster being created + one in another region that couldn\'t be checked → not "Monitored"', () => {
    // type_breakdown.eks as round 5 sends it: dr-cluster is in outside_scope and in outside_region_checked.
    const eks = eksBd({ stopped: 1, outside_scope: 1 }, { creating_no_health_data: 1, outside_region_checked: 1 })
    const [state, text] = states(eks)
    expect(state).not.toBe('monitored')
    expect(text).not.toBe('Monitored')
    expect(states(eks)).toEqual(['none_found', 'None running', '1 EKS cluster found in us-east-1: 1 being created. No active clusters to check. 1 EKS cluster in another region isn’t counted here.'])
  })

  it('"Monitored" with one result of any kind: passing, needs attention or failing', () => {
    for (const over of [{ passing: 1 }, { needs_attention: 1 }, { failing: 1 }]) {
      expect(states(eksBd({ ...over, stopped: 1, check_unknown: 1, outside_scope: 1 }, { deleted: 1, outside_region_checked: 1 }))).toEqual(['monitored', 'Monitored', NOT_CHECKED])
    }
  })

  it('"Couldn\'t check" when no cluster has a result and the remaining checks couldn\'t be completed (was "Monitored · No check result yet.")', () => {
    // No health data / not yet judged, beside a cluster being created: no result anywhere.
    expect(states(eksBd({ check_unknown: 1, stopped: 1 }, { creating_no_health_data: 1 }))).toEqual(['couldnt_check', "Couldn't check", `No check result yet. ${NOT_CHECKED}`])
    // With a cluster in another region too: still no result that the whole-fleet counts can show.
    expect(states(eksBd({ check_unknown: 2, outside_scope: 1 }, { outside_region_checked: 1 }))).toEqual(['couldnt_check', "Couldn't check", `No check result yet. ${NOT_CHECKED}`])
    // Every check failed or was denied: as before.
    expect(states(eksBd({ check_unknown: 2, check_failed: 2 }))).toEqual(['couldnt_check', "Couldn't check", `The checks failed or were denied. ${NOT_CHECKED}`])
  })

  it('"None running" when every home-region cluster is being created or deleted', () => {
    expect(states(eksBd({ stopped: 3 }, { creating_no_health_data: 1, being_deleted: 1, deleted: 1 }))).toEqual(['none_found', 'None running', '3 EKS clusters found in us-east-1: 1 being created, 1 being deleted, 1 deleted. No active clusters to check.'])
    expect(states(eksBd({ stopped: 1, outside_scope: 2 }, { being_deleted: 1, outside_region_checked: 2 }))[2]).toBe(
      '1 EKS cluster found in us-east-1: 1 being deleted. No active clusters to check. 2 EKS clusters in other regions aren’t counted here.',
    )
  })

  it('a search gap still gives its own reason when no cluster is in the home region (unchanged)', () => {
    const r = monitorView(okResources({ eks: eksBd({ outside_scope: 1 }, { outside_region_checked: 1 }) }), ALARMS, { state: 'none' }, PLAN, SEE, { state: 'incomplete', gap: 'denied' } as ExplorerEvidence, 'owner', FRESH, NOW)
      .groups.flatMap((g) => g.rows).find((x) => x.key === 'type:eks')!
    expect(r.state).toBe('couldnt_check')
    expect(r.reason).not.toContain('Every EKS cluster found is outside')
  })
})

describe('ECS control (review RN-3): ECS\'s What we monitor row keeps its own rules in the states EKS\'s changed', () => {
  const GAP: ExplorerEvidence = { state: 'incomplete', gap: 'denied' }
  const ecsRow = (ecs: Breakdown, explorer: ExplorerEvidence = COMPLETE) => {
    const r = monitorView(okResources({ ec2: bd({ passing: 2 }), ecs, eks: eksBd({ stopped: 1 }, { creating_no_health_data: 1 }) }), ALARMS, { state: 'none' }, PLAN, SEE, explorer, 'owner', FRESH, NOW)
      .groups.flatMap((g) => g.rows).find((x) => x.key === 'type:ecs')!
    return [r.state, r.stateText, r.reason]
  }
  const LISTED_GAP = 'AWS refused DevControl\'s access to Resource Explorer in us-east-1, so the ECS services listed may be incomplete or out of date. Use Check again under Integrations > Manage AWS connection to see which permission checks fail.'

  it('no check result: "Monitored · No check result yet." (EKS reads "Couldn\'t check" here)', () => {
    expect(ecsRow(bd({ check_unknown: 2 }))).toEqual(['monitored', 'Monitored', 'No check result yet.'])
    expect(ecsRow(bd({ check_unknown: 1, stopped: 1 }))).toEqual(['monitored', 'Monitored', 'No check result yet.'])
  })

  it('every service scaled to zero or deleted: "Monitored" (EKS reads "None running" here)', () => {
    expect(ecsRow(bd({ stopped: 2 }))).toEqual(['monitored', 'Monitored', null])
    expect(ecsRow(bd({ stopped: 1, outside_scope: 1 }))).toEqual(['monitored', 'Monitored', null])
  })

  it('a known search gap: "Partly checked" with the gap\'s reason, in both of those states', () => {
    expect(ecsRow(bd({ check_unknown: 2 }), GAP)).toEqual(['partly_checked', 'Partly checked', LISTED_GAP])
    expect(ecsRow(bd({ stopped: 2 }), GAP)).toEqual(['partly_checked', 'Partly checked', LISTED_GAP])
  })

  it('every check failed, a result, and only outside the scope: as before (no "Not counted here")', () => {
    expect(ecsRow(bd({ check_unknown: 2, check_failed: 2 }))).toEqual(['couldnt_check', "Couldn't check", 'The checks failed or were denied.'])
    expect(ecsRow(bd({ passing: 1, stopped: 1 }))).toEqual(['monitored', 'Monitored', null])
    expect(ecsRow(bd({ outside_scope: 2 }))).toEqual(['couldnt_check', "Couldn't check", 'Found only outside the checked account or region.'])
  })
})

describe('founder ruling Dec 9 (review RL-1): a known search gap runs before "no result" and "None running"', () => {
  const GAP: ExplorerEvidence = { state: 'incomplete', gap: 'denied' }
  /** The gap's own state and reason, as at 9e3474f7: the list may be incomplete, and the owner's fix. */
  const GAP_ROW = {
    state: 'partly_checked', stateText: 'Partly checked',
    reason: `AWS refused DevControl's access to Resource Explorer in us-east-1, so the EKS clusters listed may be incomplete or out of date. Use Check again under Integrations > Manage AWS connection to see which permission checks fail. ${NOT_CHECKED}`,
  }
  const withGap = (eks: TypeBreakdown, explorer: ExplorerEvidence = GAP) =>
    monitorView(okResources({ ec2: bd({ passing: 2 }), eks }), ALARMS, { state: 'none' }, PLAN, SEE, explorer, 'owner', FRESH, NOW).groups.flatMap((g) => g.rows).find((r) => r.key === 'type:eks')!

  it('every listed home cluster being created + a known gap → the gap state, not "None running"', () => {
    const allCreating = eksBd({ stopped: 2 }, { creating_no_health_data: 2 })
    expect(withGap(allCreating)).toMatchObject(GAP_ROW)
    expect(withGap(allCreating).reason).not.toContain('No active clusters to check')
    // With a cluster in another region beside them: the same.
    expect(withGap(eksBd({ stopped: 1, outside_scope: 1 }, { being_deleted: 1, outside_region_checked: 1 }))).toMatchObject(GAP_ROW)
    // Without the gap: "None running", unchanged.
    expect(withGap(allCreating, COMPLETE)).toMatchObject({ state: 'none_found', stateText: 'None running' })
  })

  it('a cluster with no result + a known gap → the gap state, not "Couldn\'t check · No check result yet."', () => {
    const noResult = eksBd({ check_unknown: 1 })
    expect(withGap(noResult)).toMatchObject(GAP_ROW)
    expect(withGap(noResult).reason).not.toContain('No check result yet.')
    expect(withGap(eksBd({ check_unknown: 1, stopped: 1 }, { creating_no_health_data: 1 }))).toMatchObject(GAP_ROW)
    // Without the gap: "Couldn't check · No check result yet.", unchanged.
    expect(withGap(noResult, COMPLETE)).toMatchObject({ state: 'couldnt_check', reason: `No check result yet. ${NOT_CHECKED}` })
  })

  it('unchanged with a gap, as at 9e3474f7: a result → "Partly checked"; every check failed → "Couldn\'t check · The checks failed…"', () => {
    expect(withGap(eksBd({ passing: 1, check_unknown: 1 }))).toMatchObject(GAP_ROW)
    expect(withGap(eksBd({ check_unknown: 2, check_failed: 2 }))).toMatchObject({ state: 'couldnt_check', reason: `The checks failed or were denied. ${NOT_CHECKED}` })
  })
})

describe('founder ruling Dec 9 (review L-2, amended): EKS clusters only outside the home region → neutral "Not counted here"', () => {
  const REASON = 'Every EKS cluster found is outside us-east-1. Each row shows its own result; none is counted here.'
  /** An other-region cluster's table row (round 5 G1): its own result beside the unchanged outside-region row. */
  const otherRegionRow = (name: string, region: string, own: Record<string, unknown>) => ({
    resource_id: name, resource_type: 'eks', name, region, check_status: 'unknown', unknown_reason: 'outside_region', telemetry: 'unknown',
    activity: null, status_detail: null, last_seen: null, last_seen_source: null, metrics: [], counted_on_dashboard: false,
    own_region_result: { region, check_status: 'passing', unknown_reason: null, telemetry: 'reporting', activity: null, status_detail: null, last_seen: null, last_seen_source: null, metrics: [], ...own },
  })
  /** The whole-fleet breakdown plus the table rows the page would hold (the state reads the breakdown only). */
  const fleet = (rows: ReturnType<typeof otherRegionRow>[]): Source<ResourcesData> => {
    const r = okResources({ ec2: bd({ passing: 2 }), eks: eksBd({ outside_scope: rows.length }, { outside_region_checked: rows.length }) }) as { state: 'ok'; data: ResourcesData }
    return { state: 'ok', data: { ...r.data, table: { query: { q: '', filter: 'all', page: 1, page_size: 25, order: 'status' }, rows, total: rows.length, pages: 1, facets: { all: rows.length, attention: 0, types: { eks: rows.length } } } } as ResourcesData }
  }
  const NOT_COUNTED = { state: 'not_counted', stateText: 'Not counted here', reason: `${REASON} ${NOT_CHECKED}` }

  it('every cluster checked successfully in its own region: "Not counted here" with the approved reason', () => {
    const row = eksMonitorRow(fleet([otherRegionRow('prod', 'us-west-2', {}), otherRegionRow('prod-eu', 'eu-west-1', {})]), FRESH)
    expect(row).toMatchObject(NOT_COUNTED)
    expect(row.reason).not.toContain('Found only outside the checked account or region.')
    expect(EKS_COPY.onlyOtherRegions('eu-west-2')).toBe('Every EKS cluster found is outside eu-west-2. Each row shows its own result; none is counted here.')
  })

  it('a cluster that couldn\'t be checked in its region: the same neutral state', () => {
    const row = eksMonitorRow(fleet([otherRegionRow('prod', 'us-west-2', {}), otherRegionRow('dr-cluster', 'eu-west-1', { check_status: 'unknown', unknown_reason: 'access_denied', telemetry: 'unknown' })]), FRESH)
    expect(row).toMatchObject(NOT_COUNTED)
    expect(eksMonitorRow(fleet([otherRegionRow('dr-cluster', 'eu-west-1', { check_status: 'unknown', unknown_reason: 'access_denied', telemetry: 'unknown' })]), FRESH)).toMatchObject(NOT_COUNTED)
  })

  it('never green, never "Couldn\'t check": the chip is the neutral grey one', () => {
    const row = eksMonitorRow(fleet([otherRegionRow('prod', 'us-west-2', {})]), FRESH)
    expect(row.state).not.toBe('monitored')
    expect(row.state).not.toBe('couldnt_check')
    expect(STATE_CHIP.not_counted).toBe('none')
    render(<WhatWeMonitor groups={[{ title: 'Compute', rows: [row] }]} planNote={false} seePlans={SEE} onRetryAlarms={() => {}} onRetrySlo={() => {}} />)
    const chip = screen.getAllByTestId('monitor-chip').find((c) => c.textContent === 'Not counted here')!
    expect(chip.getAttribute('data-chip')).toBe('none')
    cleanup()
  })

  it('the mismatch note still shows (it never changes the state)', () => {
    expect(eksMonitorRow(fleet([otherRegionRow('prod', 'us-west-2', {})]), { ...FRESH, extended_support_mismatch: true })).toMatchObject({ state: 'not_counted', reason: `${REASON} ${EKS_COPY.mismatch}` })
  })

  it('the grey chip\'s legend reads "Nothing to count here" (founder ruling Dec 9, review RN-4), beside "Not counted here" and "None running"', () => {
    const notCounted = eksMonitorRow(fleet([otherRegionRow('prod', 'us-west-2', {})]), FRESH)
    const noneRunning = eksMonitorRow(okResources({ eks: eksBd({ stopped: 1 }, { creating_no_health_data: 1 }) }), FRESH)
    expect([notCounted.stateText, noneRunning.stateText]).toEqual(['Not counted here', 'None running'])
    render(<WhatWeMonitor groups={[{ title: 'Compute', rows: [{ ...notCounted, key: 'a' }, { ...noneRunning, key: 'b' }] }]} planNote={false} seePlans={SEE} onRetryAlarms={() => {}} onRetrySlo={() => {}} />)
    const legend = screen.getByTestId('health-monitor-legend').querySelectorAll('li')
    const grey = [...legend].filter((li) => li.querySelector('[data-testid="monitor-chip"]')!.getAttribute('data-chip') === 'none')
    expect(grey.map((li) => li.textContent)).toEqual(['None foundNothing to count here'])
    expect(screen.getByTestId('health-monitor-legend')).not.toHaveTextContent('checked, but you have none')
    for (const text of ['Not counted here', 'None running']) {
      expect(screen.getAllByTestId('monitor-chip').find((c) => c.textContent === text)!.getAttribute('data-chip')).toBe('none')
    }
    cleanup()
  })

  it('EKS clusters outside the scope that aren\'t all in other regions (another account, or no own result) keep "Couldn\'t check" and the old reason', () => {
    expect(eksMonitorRow(okResources({ eks: eksBd({ outside_scope: 2 }, { outside_region_checked: 1 }) }), FRESH)).toMatchObject({ state: 'couldnt_check', reason: `Found only outside the checked account or region. ${NOT_CHECKED}` })
    expect(eksMonitorRow(okResources({ eks: bd({ outside_scope: 2 }) }), FRESH)).toMatchObject({ state: 'couldnt_check', reason: `Found only outside the checked account or region. ${NOT_CHECKED}` })
  })

  it('other types are unchanged: "Found only outside the checked account or region."', () => {
    const r = monitorView(okResources({ ec2: bd({ outside_scope: 2 }) }), ALARMS, { state: 'none' }, PLAN, SEE, COMPLETE, 'unknown', FRESH, NOW).groups.flatMap((g) => g.rows).find((x) => x.key === 'type:ec2')!
    expect(r).toMatchObject({ state: 'couldnt_check', reason: 'Found only outside the checked account or region.' })
  })
})
