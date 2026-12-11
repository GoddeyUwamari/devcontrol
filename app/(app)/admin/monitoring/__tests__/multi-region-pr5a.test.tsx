/**
 * Multi-region PR-5a (regional gate and truth), Operational Health and the Dashboard, from the LOCKED mock
 * (review-logs/multi-region/pr5a-mock-locked/src/render.tsx, board 0 rows 1-16). Every locked string is asserted
 * exactly, and only in its state:
 *
 *   row 2   the Region caption while multi-region is effectively OFF (multi_region_effective false, every such
 *           workspace); ON and an older server's answer keep the live caption;
 *   rows 3-4  an outside-region row: ON "Not checked yet · In {r}, outside {home}"; OFF "Not checked · In {r},
 *           outside {home} · from an earlier scan" (any type, EKS included); another AWS account's row unchanged;
 *   rows 7-8  What we monitor, a type found only outside the home region: the neutral "Not checked" with
 *           "…; not checked right now" (OFF, EKS and others) or "…; not checked here yet" (ON, not EKS), ONLY when
 *           every out-of-scope row is outside the REGION (RC-1: a row in another account keeps the live wording);
 *           EKS ON keeps #422's "Not counted here";
 *   row 9   the SLO row's "· {n} outside {home}, checked because you set them up" (FD-C), n = checks actually made;
 *   row 11  type cards and banner: OFF falls back to the live wording (outside_region_checked 0); no new string;
 *   row 13  the Dashboard's EKS part while OFF: "… not checked right now" (multiRegionEffective false);
 *   row 12  the Dashboard's caption leaves out a non-EKS row with countedOnDashboard false.
 *
 * Synthetic placeholders only.
 */
import { describe, expect, it } from 'vitest'
import { render, screen } from '@testing-library/react'
import { bannerView, monitorView, outsideHomeSloChecks, sloRow, sloStateFor, tilesView, typeCards, type MonitorRow } from '../operational-health/operationalHealthModel'
import { statusView, tableView } from '../operational-health/resourceTableModel'
import { HealthTiles } from '../operational-health/HealthTiles'
import { STATE_CHIP } from '../operational-health/WhatWeMonitor'
import type { AlarmsData, Breakdown, ObservabilityRow, PlanInfo, ResourcesData, SloState, Source, TableBlock, TypeBreakdown } from '../operational-health/observabilityTypes'
import { resourceChecksView } from '@/components/dashboard/resource-checks-section'
import { monitoringRowParts } from '@/app/(app)/dashboard/acrossDevControl'
import { dashboardNeutralParts, eksDashboardCountsFrom, eksNeutralOnlyLine, eksOtherRegionsPart, noCheckResultsLine } from '@/lib/resource-checks'

const HOME = 'us-east-1'
const CAPTION_ON = `This page checks your home region, ${HOME}. EKS clusters in other regions are checked and listed, but not counted. Other resources in other regions aren’t checked here yet.`
const CAPTION_OFF = `This page checks your home region, ${HOME}. Resources in other regions aren’t checked right now.`

// ---------------------------------------------------------------- fixtures
const ZERO: Breakdown = {
  count: 0, measured: 0, passing: 0, needs_attention: 0, failing: 0, check_unknown: 0, check_failed: 0,
  neutral: 0, stopped: 0, no_activity: 0, not_enough_traffic: 0, not_measured: 0, outside_scope: 0,
  reporting: 0, no_telemetry: 0, unknown: 0,
}
function bd(over: Partial<TypeBreakdown>): TypeBreakdown {
  const b: TypeBreakdown = { ...ZERO, ...over }
  b.neutral = b.stopped + b.no_activity + b.not_enough_traffic
  b.measured = b.passing + b.needs_attention + b.failing + b.check_unknown
  if (over.reporting === undefined) b.reporting = b.measured
  b.count = b.measured + b.neutral + b.not_measured + b.outside_scope
  return b
}
function sum(types: Record<string, Breakdown>): Breakdown {
  const f = { ...ZERO }
  for (const b of Object.values(types)) for (const k of Object.keys(ZERO) as (keyof Breakdown)[]) f[k] += b[k]
  return f
}
/** effective: true / false as sent; undefined: an older server's answer without the field. */
function res(types: Record<string, TypeBreakdown>, effective: boolean | undefined, table?: TableBlock): Source<ResourcesData> {
  const data: Record<string, unknown> = {
    status: 'ok', region: HOME, account_count: 1, multiple_accounts: false, range: '1h', collection: 'complete',
    checked_at: '2026-12-10T18:00:00.000Z', captured_at: '2026-12-10T18:00:00.000Z',
    inventory_capped: false, inventory_capped_reasons: [], type_breakdown: types, fleet_summary: sum(types),
    ...(table ? { table } : {}),
  }
  if (effective !== undefined) data.multi_region_effective = effective
  return { state: 'ok', data: data as unknown as ResourcesData }
}
const ALARMS: Source<AlarmsData> = {
  state: 'ok',
  data: { status: 'ok', reason: null, checked_at: '2026-12-10T18:00:00.000Z', region: HOME, in_alarm: [], in_alarm_complete: true, configured_count: 3, configured_count_complete: true, truncated: false },
}
const SEE = { label: 'See plans', href: '/pricing' }
const PRO: PlanInfo = { status: 'known', tier: 'pro' }
const NO_SLO: SloState = { state: 'plan_required' }
const monitorRows = (r: Source<ResourcesData>, slo: SloState = NO_SLO): MonitorRow[] =>
  monitorView(r, ALARMS, slo, PRO, SEE, { state: 'complete' }).groups.flatMap((g) => g.rows)
const typeRowOf = (r: Source<ResourcesData>, type: string) => monitorRows(r).find((x) => x.key === `type:${type}`)!

function obsRow(over: Partial<ObservabilityRow>): ObservabilityRow {
  return {
    resource_id: 'i-0cccccccccccccccc', resource_type: 'ec2', name: 'eu-worker', region: 'eu-west-1',
    check_status: 'unknown', unknown_reason: 'outside_region', telemetry: 'unknown', activity: null,
    status_detail: null, last_seen: null, last_seen_source: null, metrics: [], ...over,
  } as ObservabilityRow
}

const EC2_HOME = bd({ passing: 1 })
/** type_breakdown.eks's round-5 split as the backend always sends it (every key, 0 when none). */
const EKS_SPLIT = { creating_no_health_data: 0, being_deleted: 0, deleted: 0, outside_region_checked: 0 }
const STATES = [['ON', true], ['OFF', false]] as const

// ---------------------------------------------------------------- row 2: the Region caption
describe('board 0 row 2: the Region caption', () => {
  it.each<[string, boolean | undefined, string]>([
    ['effectively OFF', false, CAPTION_OFF],
    ['effectively ON', true, CAPTION_ON],
    ['an older server (no field)', undefined, CAPTION_ON],
  ])('%s', (_name, effective, caption) => {
    const tiles = tilesView(res({ ec2: EC2_HOME }, effective), ALARMS)
    render(<HealthTiles tiles={tiles} onRetry={() => {}} onRetryAlarms={() => {}} />)
    expect(screen.getByTestId('region-caption').textContent).toBe(caption)
  })

  it('the flag is read from the resources answer (a failed answer carries it too); the region may come from alarms', () => {
    const failed = (extra: Record<string, unknown>): Source<ResourcesData> => ({ state: 'ok', data: { status: 'failed', reason: 'query_failed', region: null, account_count: 1, ...extra } as ResourcesData })
    expect(tilesView(failed({ multi_region_effective: false }), ALARMS).region).toEqual({ state: 'ok', region: HOME, multiRegionOff: true })
    expect(tilesView(failed({ multi_region_effective: true }), ALARMS).region).toEqual({ state: 'ok', region: HOME })
    expect(tilesView(failed({}), ALARMS).region).toEqual({ state: 'ok', region: HOME })
    expect(tilesView({ state: 'error' } as Source<ResourcesData>, ALARMS).region).toEqual({ state: 'ok', region: HOME })
  })
})

// ---------------------------------------------------------------- rows 3-4: the table rows
describe('board 0 rows 3-4: an outside-region row', () => {
  it('ON, any type but a described EKS cluster: "Not checked yet" · In {r}, outside {home}', () => {
    for (const type of ['ec2', 'rds', 'lambda', 'eks']) {
      expect(statusView(obsRow({ resource_type: type }), '1h', HOME, true)).toEqual({ label: 'Not checked yet', reason: `In eu-west-1, outside ${HOME}`, tone: 'neutral' })
    }
  })

  it('OFF, every type (EKS included): "Not checked" · In {r}, outside {home} · from an earlier scan', () => {
    for (const [type, region] of [['ec2', 'eu-west-1'], ['rds', 'eu-west-1'], ['eks', 'us-west-2']] as const) {
      expect(statusView(obsRow({ resource_type: type, region, from_earlier_scan: true }), '1h', HOME, false)).toEqual({
        label: 'Not checked', reason: `In ${region}, outside ${HOME} · from an earlier scan`, tone: 'neutral',
      })
    }
  })

  // Fix round 1 (founder decision 3; light-lane string outside the locked mock): a regional row with a missing or
  // empty region is never read: "Not checked · Region not recorded", in every state, whatever else the row carries.
  it('no recorded region (null or empty), every state and flag combination: exactly "Not checked · Region not recorded"', () => {
    for (const region of [null, ''] as const) {
      for (const type of ['ec2', 'rds', 'eks', 'lambda']) {
        for (const effective of [true, false, undefined]) {
          for (const earlier of [undefined, true] as const) {
            const view = statusView(obsRow({ resource_type: type, region, ...(earlier ? { from_earlier_scan: earlier } : {}) }), '1h', HOME, effective)
            expect(view).toEqual({ label: 'Not checked', reason: 'Region not recorded', tone: 'neutral' })
            expect(`${view.label} · ${view.reason}`).toBe('Not checked · Region not recorded')
            // The garbled reason ("In , outside us-east-1 · from an earlier scan") is unreachable.
            expect(view.reason).not.toMatch(/In ,|outside|earlier scan|another region/)
          }
        }
      }
    }
  })

  it('the new string is byte-exact: U+00B7 middle dot, single spaces', () => {
    const view = statusView(obsRow({ region: '' }), '1h', HOME, false)
    expect(Array.from(new TextEncoder().encode(`${view.label} · ${view.reason}`))).toEqual(Array.from(new TextEncoder().encode('Not checked \u00b7 Region not recorded')))
    expect(`${view.label} · ${view.reason}`).toBe('Not checked \u00b7 Region not recorded')
  })

  it('the three cases stay distinct: a home row, CloudFront ("global") and a recorded other region keep their own wording', () => {
    expect(statusView(obsRow({ region: HOME, check_status: 'passing', unknown_reason: null }), '1h', HOME, false)).toEqual({ label: 'Passing', reason: null, tone: 'success' })
    expect(statusView(obsRow({ resource_type: 'cloudfront', region: 'global', check_status: 'passing', unknown_reason: null }), '1h', HOME, false)).toEqual({ label: 'Passing', reason: null, tone: 'success' })
    expect(statusView(obsRow({}), '1h', HOME, true).reason).toBe(`In eu-west-1, outside ${HOME}`)
  })

  it('OFF with a recorded other region and no from_earlier_scan: the page flag alone makes it "Not checked", no earlier scan', () => {
    expect(statusView(obsRow({}), '1h', HOME, false)).toEqual({ label: 'Not checked', reason: `In eu-west-1, outside ${HOME}`, tone: 'neutral' })
  })

  it('"from an earlier scan" never appears while ON, and "Not checked yet" never while OFF', () => {
    expect(statusView(obsRow({}), '1h', HOME, true).reason).not.toMatch(/earlier scan/)
    expect(statusView(obsRow({ from_earlier_scan: true }), '1h', HOME, false).label).not.toMatch(/yet/)
  })

  it('another AWS account keeps the live wording, ON and OFF', () => {
    for (const [, effective] of STATES) {
      expect(statusView(obsRow({ unknown_reason: 'outside_account', region: HOME }), '1h', HOME, effective)).toEqual({ label: 'Unknown', reason: 'In another AWS account; not checked here', tone: 'neutral' })
    }
  })

  it('the table passes the answer’s own multi_region_effective to every row', () => {
    const row = obsRow({ from_earlier_scan: true })
    const table = (rows: ObservabilityRow[]): TableBlock => ({
      query: { q: '', filter: 'all', page: 1, page_size: 25, order: 'status' }, facets: { all: rows.length, attention: 0, types: { ec2: rows.length } }, total: rows.length, pages: 1, rows,
    })
    const view = (effective: boolean) => tableView(res({ ec2: bd({ outside_scope: 1, outside_region: 1 }) }, effective, table([{ ...row, from_earlier_scan: effective ? undefined : true }])), { q: '', filter: 'all', page: 1 }, undefined, undefined, null)
    const label = (v: ReturnType<typeof tableView>) => (v.state === 'ok' && v.body.kind === 'rows' ? v.body.rows[0].status.label : null)
    expect(label(view(true))).toBe('Not checked yet')
    expect(label(view(false))).toBe('Not checked')
  })
})

// ---------------------------------------------------------------- rows 7-8: What we monitor
describe('board 0 rows 7-8: What we monitor, a type found only outside the home region', () => {
  const onlyOutside = (type: string) => bd({ outside_scope: 1, outside_region: 1, ...(type === 'eks' ? { ...EKS_SPLIT, outside_region_checked: 0 } : {}) })

  it.each(['rds', 'ec2', 'lambda'])('%s OFF: Not checked (neutral) · Found only outside {home}; not checked right now', (type) => {
    expect(typeRowOf(res({ ...(type === 'ec2' ? {} : { ec2: EC2_HOME }), [type]: onlyOutside(type) }, false), type)).toMatchObject({
      state: 'not_checked', stateText: 'Not checked', reason: `Found only outside ${HOME}; not checked right now`,
    })
  })

  it.each(['rds', 'ec2', 'lambda'])('%s ON: Not checked (neutral) · Found only outside {home}; not checked here yet', (type) => {
    expect(typeRowOf(res({ ...(type === 'ec2' ? {} : { ec2: EC2_HOME }), [type]: onlyOutside(type) }, true), type)).toMatchObject({
      state: 'not_checked', stateText: 'Not checked', reason: `Found only outside ${HOME}; not checked here yet`,
    })
  })

  it('EKS OFF: Not checked · Found only outside {home}; not checked right now (no "what the check doesn’t cover" line)', () => {
    expect(typeRowOf(res({ ec2: EC2_HOME, eks: onlyOutside('eks') }, false), 'eks')).toMatchObject({
      state: 'not_checked', stateText: 'Not checked', reason: `Found only outside ${HOME}; not checked right now`,
    })
  })

  it('EKS ON (every cluster outside home, described): #422’s "Not counted here", unchanged', () => {
    const r = typeRowOf(res({ ec2: EC2_HOME, eks: bd({ ...EKS_SPLIT, outside_scope: 1, outside_region: 1, outside_region_checked: 1 }) }, true), 'eks')
    expect(r).toMatchObject({ state: 'not_counted', stateText: 'Not counted here' })
    expect(r.reason).toMatch(/^Every EKS cluster found is outside us-east-1\. Each row shows its own result; none is counted here\./)
  })

  it.each(STATES)('RC-1 (%s): a type with a row in another AWS account keeps "Couldn’t check · Found only outside the checked account or region."', (_s, effective) => {
    for (const type of ['rds', 'eks']) {
      expect(typeRowOf(res({ ec2: EC2_HOME, [type]: bd({ outside_scope: 2, outside_region: 1 }) }, effective), type)).toMatchObject({
        state: 'couldnt_check', stateText: "Couldn't check", reason: expect.stringContaining('Found only outside the checked account or region.'),
      })
    }
  })

  it('the neutral state renders as the neutral chip, never green or amber', () => {
    expect(STATE_CHIP.not_checked).toBe('none')
  })

  it('"not checked right now" never appears while ON, and "not checked here yet" never while OFF', () => {
    const texts = (effective: boolean) => monitorRows(res({ ec2: EC2_HOME, rds: onlyOutside('rds'), eks: onlyOutside('eks') }, effective)).map((r) => r.reason ?? '').join('\n')
    expect(texts(true)).not.toMatch(/not checked right now/)
    expect(texts(false)).not.toMatch(/not checked here yet/)
  })
})

// ---------------------------------------------------------------- row 9: the SLO row (FD-C)
describe('board 0 row 9: the SLO row discloses outside-home SLO checks actually made', () => {
  const ev = (status: string, resourceRegion?: string | null) => ({ status, ...(resourceRegion !== undefined ? { resourceRegion, homeRegion: HOME } : {}) })
  const known: PlanInfo = { status: 'known', tier: 'enterprise' }

  it('the locked line', () => {
    const evaluations = [ev('healthy', HOME), ev('healthy', 'eu-west-1'), ev('insufficient_data'), ev('healthy', HOME)]
    const outsideChecked = outsideHomeSloChecks(evaluations)
    expect(outsideChecked).toEqual({ count: 1, home: HOME })
    const slo = sloStateFor(known, { state: 'ok', statuses: evaluations.map((e) => e.status), outsideChecked })
    expect(sloRow(slo, SEE)).toMatchObject({ state: 'monitored', stateText: 'Monitored', reason: `4 set · 0 at risk · 1 couldn't be evaluated · 1 outside ${HOME}, checked because you set them up` })
  })

  it('counts only reads actually made outside home (never a resource not found, never a home read, never an unmarked one)', () => {
    expect(outsideHomeSloChecks([ev('resource_not_found', 'eu-west-1'), ev('aws_not_connected'), ev('healthy', HOME), ev('breached')])).toBeUndefined()
    expect(outsideHomeSloChecks([ev('breached', 'eu-west-1'), ev('insufficient_data', 'ap-south-1'), ev('healthy', null)])).toEqual({ count: 2, home: HOME })
  })

  it('no outside-home read: the row is exactly as before', () => {
    const slo = sloStateFor(known, { state: 'ok', statuses: ['healthy', 'breached'] })
    expect(slo).toEqual({ state: 'ok', count: 2, breached: 1, unevaluated: 0 })
    expect(sloRow(slo, SEE).reason).toBe('2 set · 1 at risk')
  })
})

// ---------------------------------------------------------------- row 11: type cards and banner (no new string)
describe('board 0 row 11: EKS type card and banner fall back to the live wording while OFF', () => {
  const eksOn = bd({ ...EKS_SPLIT, outside_scope: 1, outside_region: 1, outside_region_checked: 1 })
  const eksOff = bd({ ...EKS_SPLIT, outside_scope: 1, outside_region: 1, outside_region_checked: 0 })
  const ec2 = bd({ passing: 1, outside_scope: 1, outside_region: 1 })

  it('type card', () => {
    const card = (eks: TypeBreakdown, effective: boolean) => typeCards(res({ ec2, eks }, effective), { state: 'complete' })!.find((c) => c.type === 'eks')!.detail
    expect(card(eksOn, true)).toBe('1 in another region, not counted')
    expect(card(eksOff, false)).toBe('1 outside this account or region')
  })

  it('banner: the other-region EKS sentence only while ON', () => {
    const lines = (eks: TypeBreakdown, effective: boolean) => (bannerView(res({ ec2, eks }, effective), ALARMS, { state: 'complete' })?.lines ?? []).join(' ')
    expect(lines(eksOn, true)).toMatch(/1 EKS cluster in another region isn’t counted here\./)
    expect(lines(eksOff, false)).not.toMatch(/EKS cluster in another region/)
  })
})

// ---------------------------------------------------------------- rows 12-13: the Dashboard
describe('board 0 rows 12-13: the Dashboard Monitoring row', () => {
  const ec2 = (id: string, region = HOME, counted?: boolean) => ({
    resourceId: id, name: id, description: '', resourceType: 'ec2', status: 'healthy', uptime: 100, responseTimeMs: null, errorRate: null,
    critical: false, monitored: true, region, ...(counted === false ? { countedOnDashboard: false } : {}),
  })
  const ebs = { resourceId: 'vol-0bbbbbbbbbbbbbbbb', name: 'vol-0bbbbbbbbbbbbbbbb', description: '', resourceType: 'ebs', status: 'healthy', uptime: 100, responseTimeMs: null, errorRate: null, critical: false, monitored: true }
  const placeholder = { resourceId: 'i-0cccccccccccccccc', name: 'eu-worker', description: '', resourceType: 'ec2', status: 'unknown', uptime: null, responseTimeMs: null, errorRate: null, critical: false, monitored: false, region: 'eu-west-1', countedOnDashboard: false }
  const eksElsewhere = { resourceId: 'prod', name: 'prod', description: 'EKS cluster', resourceType: 'eks', status: 'unknown', uptime: null, responseTimeMs: null, errorRate: null, critical: false, monitored: false, region: 'us-west-2', countedOnDashboard: false }
  const summary = { total: 2, monitored: 2, healthy: 2, degraded: 0, critical: 0, down: 0, eks: { creating: 0, updating: 0, deleting: 0, notFound: 0, outsideHomeRegion: 1, outsideHomeRegionExisting: 1 } }
  const row = (multiRegionEffective: boolean | undefined, services: unknown[] = [ec2('i-0aaaaaaaaaaaaaaaa'), ebs, placeholder, eksElsewhere]) =>
    monitoringRowParts(resourceChecksView({ status: 'ok', data: { healthSummary: summary, systemStatus: 'healthy', services, pagination: { shown: services.length, total: services.length, hasMore: false, cursor: null }, capturedAt: null, ...(multiRegionEffective === undefined ? {} : { multiRegionEffective }) } } as never))

  it('OFF: the locked line', () => {
    expect(row(false)).toEqual({ text: '2 resources monitored · EC2: status checks passing · EBS: status checks passing · 1 EKS cluster in another region not checked right now', chip: { label: '0 need attention', tone: 'success' } })
  })

  it('ON (and an older server): the live "not counted" part', () => {
    for (const effective of [true, undefined]) {
      expect(row(effective).text).toBe('2 resources monitored · EC2: status checks passing · EBS: status checks passing · 1 EKS cluster in another region not counted')
    }
  })

  it('row 12: a non-EKS row the backend did not count (checked with home clients, no recorded region) is left out of the caption', () => {
    const blank = { ...ec2('i-0bbbbbbbbbbbbbbbb', ''), countedOnDashboard: false }
    expect(row(true, [ec2('i-0aaaaaaaaaaaaaaaa'), ebs, blank]).text).toBe('2 resources monitored · EC2: status checks passing · EBS: status checks passing · 1 EKS cluster in another region not counted')
  })

  it('every builder words the part by the same flag; plural and singular', () => {
    expect(eksOtherRegionsPart(1, true)).toBe('1 EKS cluster in another region not checked right now')
    expect(eksOtherRegionsPart(2, true)).toBe('2 EKS clusters in other regions not checked right now')
    expect(eksOtherRegionsPart(2)).toBe('2 EKS clusters in other regions not counted')
    const off = eksDashboardCountsFrom({ ...summary, eks: { ...summary.eks, outsideHomeRegionExisting: 2 } }, false)
    expect(off).toEqual({ beingCreated: 0, deleted: 0, otherRegions: 2, otherRegionsNotChecked: true })
    expect(dashboardNeutralParts({ scaledToZero: 0, deleted: 0 }, off)).toEqual(['2 EKS clusters in other regions not checked right now'])
    expect(noCheckResultsLine(off)).toBe('No check results yet · 2 EKS clusters in other regions not checked right now')
    expect(eksNeutralOnlyLine({ reporting: 0, noIssues: 0, withIssues: 0, undetermined: 0, scaledToZero: 0, deleted: 0, discovered: 0 }, { ...off, beingCreated: 1 })).toBe(
      'No active clusters to check · 1 EKS cluster being created · 2 EKS clusters in other regions not checked right now'
    )
    // ON, an older server, and OFF with no other-region cluster: never flagged.
    expect(eksDashboardCountsFrom(summary, true)).not.toHaveProperty('otherRegionsNotChecked')
    expect(eksDashboardCountsFrom(summary, undefined)).not.toHaveProperty('otherRegionsNotChecked')
    expect(eksDashboardCountsFrom({ ...summary, eks: undefined }, false)).not.toHaveProperty('otherRegionsNotChecked')
  })
})

// ---------------------------------------------------------------- every other workspace: unchanged
describe('a workspace with nothing outside the home region reads exactly as before, ON, OFF or an older server', () => {
  it('What we monitor, type cards and banner are identical whatever multi_region_effective says', () => {
    const types = { ec2: EC2_HOME, rds: bd({ passing: 1 }), eks: bd({ ...EKS_SPLIT, passing: 1 }) }
    const views = [true, false, undefined].map((e) => {
      const r = res(types, e)
      return JSON.stringify({ m: monitorRows(r), c: typeCards(r, { state: 'complete' }), b: bannerView(r, ALARMS, { state: 'complete' }) })
    })
    expect(views[1]).toBe(views[0])
    expect(views[2]).toBe(views[0])
  })
})
