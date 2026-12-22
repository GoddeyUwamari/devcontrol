/**
 * What the Operational Health page shows, from the responses as the backend
 * sent them. Pure: no requests, no React. Nothing is inferred from a missing
 * value: a source that didn't load is "—" with a reason, never 0.
 *
 * Founder decisions (o1-step1.md, Oct 29):
 *   D2  measured = passing + needs attention + failing + check unknown;
 *       neutral (stopped, no activity, not enough traffic) and outside scope
 *       are never measured, never passing and never set a tone.
 *   D3  banner, first match wins: not connected, several accounts, issues
 *       detected, a source failed, telemetry missing, nothing measured,
 *       then green (D2 rule) or, when discovery can't be confirmed complete,
 *       a neutral "can't confirm".
 *   D8  Free plan: types its discovery skips say "Not included in your plan".
 *   D12 "No <type> found" only when inventory_capped is exactly false.
 *
 * Discovery states (Dec 3, ops-health discovery states): ECS, EKS, DynamoDB and
 * Aurora are listed only by the home region's Resource Explorer search, so their
 * rows also need that search proven complete (discoveryEvidence.ts): found,
 * none found, partly checked (listed, but a known gap) or couldn't check.
 */
import { enterpriseHoldNotice } from '@/lib/plan/billing-hold-copy'
import type { TierRequiredReason } from '@/lib/plan/tier-required'
import { SLO_READ_STATUSES } from '@/lib/slo-card'
import { PLAN_DISPLAY_NAME } from '@/lib/plan/plan-names'
import type { AlarmsData, Breakdown, OutsideHomeSloChecks, PlanInfo, ResourcesData, ResourcesOk, SloState, Source, TypeBreakdown } from './observabilityTypes'
import {
  CONNECTION_FAILED_LABEL,
  FREE_DISCOVERED_TYPES,
  MEASURED_BY,
  MONITOR_GROUPS,
  NO_HEALTH_METRIC_TYPES,
  NOT_MEASURED_TYPES,
  PAGE_COPY,
  PAGE_HREF,
  STATE_LABEL,
  TYPE_LABEL,
  TYPE_ORDER,
  TYPE_PLURAL,
  type MonitorRowDef,
  DISCOVERY_COPY,
  CHECKED_SIGNALS,
  ECS_ROW,
  EKS_COPY,
  OUTSIDE_HOME_COPY,
} from './operationalHealthCopy'
import type { EksDiscovery } from '@/lib/services/aws-services.service'
import { isKnownGap, RESOURCE_EXPLORER_TYPES, type ExplorerEvidence, type ExplorerGap } from './discoveryEvidence'
import type { CheckAgainRole } from './useCheckAgainRole'

export type Tone = 'danger' | 'warning' | 'success' | 'neutral'

const plural = (n: number, one: string, many: string) => `${n.toLocaleString()} ${n === 1 ? one : many}`
const n = (v: number) => v.toLocaleString()

/** An ok answer with the OB2.1 fields; an older backend's ok answer (without them) counts as a source that didn't load. */
const resourcesOk = (s: Source<ResourcesData>): ResourcesOk | null =>
  s.state === 'ok' && s.data.status === 'ok' && s.data.fleet_summary && s.data.type_breakdown ? s.data : null
const alarmsOk = (s: Source<AlarmsData>) => (s.state === 'ok' && s.data.status === 'ok' ? s.data : null)

/** "at least N" when the backend says the count is a lower bound. */
const atLeast = (value: number, complete: boolean) => (complete ? n(value) : `at least ${n(value)}`)

// ---------------------------------------------------------------- header

export interface HeaderView {
  pill: { tone: Tone; text: string } | null
  lastCheck: string | null
  incomplete: boolean
  region: string | null
}

/** "today, 5:15 PM EDT", or "Oct 28, 2026, 5:15 PM EDT" on another day; local time with its zone. */
export function formatCheckTime(iso: string, now: Date = new Date()): string | null {
  const at = new Date(iso)
  if (isNaN(at.getTime())) return null
  const time = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit', timeZoneName: 'short' }).format(at)
  const sameDay = at.toDateString() === now.toDateString()
  if (sameDay) return `today, ${time}`
  const day = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', year: 'numeric' }).format(at)
  return `${day}, ${time}`
}

/** "just now", "12 min ago", "3 h ago", "2 d ago". */
export function relativeTime(at: Date, now: Date = new Date()): string {
  const seconds = Math.floor((now.getTime() - at.getTime()) / 1000)
  if (seconds < 60) return 'just now'
  if (seconds < 3600) return `${Math.floor(seconds / 60)} min ago`
  if (seconds < 86400) return `${Math.floor(seconds / 3600)} h ago`
  return `${Math.floor(seconds / 86400)} d ago`
}

export function regionOf(resources: Source<ResourcesData>, alarms: Source<AlarmsData>): string | null {
  const r = resourcesOk(resources)
  if (r) return r.region
  if (alarms.state === 'ok' && alarms.data.region) return alarms.data.region
  return null
}

export function headerView(resources: Source<ResourcesData>, alarms: Source<AlarmsData>, now?: Date): HeaderView {
  const region = regionOf(resources, alarms)
  if (resources.state === 'loading') return { pill: null, lastCheck: null, incomplete: false, region }
  if (resources.state === 'error') return { pill: { tone: 'warning', text: "Couldn't check" }, lastCheck: null, incomplete: false, region }
  const data = resources.data
  if (data.status === 'ok' && !resourcesOk(resources)) return { pill: { tone: 'warning', text: "Couldn't check" }, lastCheck: null, incomplete: false, region }
  if (data.status === 'not_connected') return { pill: { tone: 'neutral', text: 'AWS not connected' }, lastCheck: null, incomplete: false, region }
  if (data.status === 'multiple_accounts') return { pill: { tone: 'neutral', text: 'More than one AWS account' }, lastCheck: null, incomplete: false, region }
  if (data.status !== 'ok') {
    return {
      pill: data.reason === 'connection_failed' ? { tone: 'danger', text: CONNECTION_FAILED_LABEL } : { tone: 'warning', text: "Couldn't check" },
      lastCheck: null,
      incomplete: false,
      region,
    }
  }
  const at = data.checked_at ? formatCheckTime(data.checked_at, now) : null
  return {
    pill: { tone: 'success', text: 'CloudWatch connected' },
    lastCheck: at ? `Last successful check ${at}` : 'No complete check yet',
    incomplete: data.collection === 'partial',
    region,
  }
}

// ---------------------------------------------------------------- banner

export interface BannerView {
  kind: 'not_connected' | 'multiple_accounts' | 'issues' | 'source_failed' | 'telemetry_missing' | 'nothing_measured' | 'green' | 'unconfirmed'
  tone: Tone
  headline: string
  lines: string[]
  action: { kind: 'retry' } | { kind: 'link'; label: string; href: string } | null
}

/** A count as sent; anything but a positive integer is 0. */
const countOf = (v: unknown) => (typeof v === 'number' && Number.isInteger(v) && v > 0 ? v : 0)

/**
 * What the counts leave out. EKS (board 0 row 9, lock Dec 8): a stopped EKS row is a cluster being created with no
 * health data, being deleted, or deleted, never "stopped or idle"; an EKS cluster in another region with its own
 * result (round 5 G1: outside_region_checked, couldn't-check ones included) is named apart, never as "checked"
 * (founder ruling Dec 9, review M-1): each table row says its own result. An EKS cluster outside the scope with no
 * own result (another account, no region, not described) stays in "outside this account or region". All from the
 * type breakdown's own totals.
 */
function scopeExtras(f: Breakdown, eks: TypeBreakdown | undefined): string {
  const eksNeutral = Math.min(eks?.stopped ?? 0, f.neutral)
  const eksOutside = Math.min(countOf(eks?.outside_region_checked), eks?.outside_scope ?? 0, f.outside_scope)
  const neutral = f.neutral - eksNeutral
  const outside = f.outside_scope - eksOutside
  const parts: string[] = []
  if (neutral > 0) parts.push(`${plural(neutral, 'stopped or idle resource isn’t', 'stopped or idle resources aren’t')} counted.`)
  if (eksNeutral > 0) parts.push(EKS_COPY.bannerNeutral(eksNeutral))
  if (outside > 0) parts.push(`${plural(outside, 'resource', 'resources')} outside this account or region ${outside === 1 ? 'isn’t' : 'aren’t'} checked.`)
  if (eksOutside > 0) parts.push(EKS_COPY.bannerOutside(eksOutside))
  return parts.join(' ')
}

/**
 * Null while either source is still on its first load. `explorer`: the home region's Resource Explorer
 * evidence, or null when the plan's discovery doesn't list the types it covers (Free).
 */
export function bannerView(resources: Source<ResourcesData>, alarms: Source<AlarmsData>, explorer: ExplorerEvidence | null): BannerView | null {
  if (resources.state === 'loading' || alarms.state === 'loading') return null

  if (resources.state === 'ok' && resources.data.status === 'not_connected') {
    return {
      kind: 'not_connected',
      tone: 'neutral',
      headline: "CloudWatch isn't connected yet",
      lines: ['Connect your AWS account to start health checks.'],
      action: { kind: 'link', label: 'Connect AWS →', href: PAGE_HREF.connectAws },
    }
  }
  if (resources.state === 'ok' && resources.data.status === 'multiple_accounts') {
    return {
      kind: 'multiple_accounts',
      tone: 'neutral',
      headline: 'More than one AWS account is connected.',
      lines: ['This page checks one account, so nothing is shown yet.'],
      action: null,
    }
  }

  const r = resourcesOk(resources)
  const a = alarmsOk(alarms)
  const f = r?.fleet_summary ?? null
  const resourcesFailed = !r
  // Past the not-connected and several-accounts banners, any alarms answer that isn't ok (not_connected and
  // multiple_accounts included: the two requests disagreed), a partial sweep, or an in-ALARM list that didn't
  // complete is a source that didn't fully load (F1).
  const sourceFailed = resourcesFailed || !a || r?.collection === 'partial' || a.in_alarm_complete === false

  // Issues: a known problem beats missing data.
  const attention = f ? f.failing + f.needs_attention : 0
  const firing = a ? a.in_alarm.length : 0
  if (attention > 0 || firing > 0) {
    const parts: string[] = []
    if (f && f.failing > 0) parts.push(`${n(f.failing)} failing`)
    if (f && f.needs_attention > 0) parts.push(`${n(f.needs_attention)} ${f.needs_attention === 1 ? 'needs' : 'need'} attention`)
    if (a && firing > 0) parts.push(`${atLeast(firing, a.in_alarm_complete)} CloudWatch ${firing === 1 && a.in_alarm_complete ? 'alarm' : 'alarms'} in ALARM`)
    const lines = [parts.join(' · ')]
    // The table orders failing and needs-attention rows first (O4 decision 4).
    if (attention > 0) lines.push("They're listed first below.")
    if (sourceFailed) lines.push("Some checks couldn't load, so there may be more.")
    return {
      kind: 'issues',
      tone: f && f.failing > 0 ? 'danger' : 'warning',
      headline: attention > 0 ? `${plural(attention, 'resource needs', 'resources need')} attention` : `${atLeast(firing, a!.in_alarm_complete)} CloudWatch ${firing === 1 && a!.in_alarm_complete ? 'alarm is' : 'alarms are'} in ALARM`,
      lines,
      action: sourceFailed ? { kind: 'retry' } : null,
    }
  }

  if (sourceFailed) {
    const lines = ['Results below may be incomplete.']
    if (resources.state === 'ok' && resources.data.status === 'failed' && resources.data.reason === 'connection_failed') {
      lines.unshift("DevControl couldn't connect to your AWS account.")
    } else if (resources.state === 'error' && resources.kind === 'unavailable') {
      lines.unshift("DevControl couldn't reach AWS right now.")
    }
    return { kind: 'source_failed', tone: 'warning', headline: "Some checks couldn't load", lines, action: { kind: 'retry' } }
  }

  // From here both sources loaded completely.
  const fleet = f as Breakdown
  if (fleet.measured > 0 && (fleet.reporting < fleet.measured || fleet.check_unknown > 0)) {
    return {
      kind: 'telemetry_missing',
      tone: 'warning',
      headline:
        fleet.reporting < fleet.measured
          ? `${n(fleet.reporting)} of ${n(fleet.measured)} measured resources reporting telemetry`
          : `${plural(fleet.check_unknown, 'measured resource has', 'measured resources have')} no check result`,
      lines: ["Checks can't confirm the others are healthy. They're never counted as passing."],
      action: null,
    }
  }

  if (fleet.measured === 0) {
    return {
      kind: 'nothing_measured',
      tone: 'neutral',
      headline: 'Nothing measured yet',
      lines: [['No resource in this account and region has a check result yet.', scopeExtras(fleet, r!.type_breakdown.eks)].filter(Boolean).join(' ')],
      action: null,
    }
  }

  // Every measured resource passes and no alarm is in ALARM. Green only when
  // discovery is known to be complete (inventory_capped exactly false).
  if (r!.inventory_capped !== false) {
    return {
      kind: 'unconfirmed',
      tone: 'neutral',
      headline: "We can't confirm every resource was found",
      lines: [`${n(fleet.passing)} of ${n(fleet.measured)} measured resources are passing, but resource discovery didn't finish or was capped.`],
      action: null,
    }
  }
  // Nor while the types only Resource Explorer lists aren't proven listed (never green on an unproven search).
  if (explorer?.state === 'loading') return null
  if (explorer?.state === 'incomplete') {
    return {
      kind: 'unconfirmed',
      tone: 'neutral',
      headline: "We can't confirm every resource was found",
      lines: [DISCOVERY_COPY.bannerLine(fleet.passing, fleet.measured, r!.region)],
      action: null,
    }
  }
  return {
    kind: 'green',
    tone: 'success',
    headline: 'No issues detected in measured checks',
    lines: [
      [
        `${n(fleet.passing)} of ${n(fleet.measured)} measured resources are passing, and no CloudWatch alarms are in ALARM.`,
        scopeExtras(fleet, r!.type_breakdown.eks),
        'Some resource types and signals aren’t measured yet; see "What we monitor".',
      ]
        .filter(Boolean)
        .join(' '),
      // The coverage boundary (tidy mock): how many resources have checks at all, so the unmeasured are never read as healthy.
      PAGE_COPY.coverage(fleet.measured, fleet.count, (r!.type_breakdown.s3?.count ?? 0) > 0),
    ],
    action: null,
  }
}

// ---------------------------------------------------------------- tiles

export interface Segment {
  key: string
  value: number
  tone: Tone
}

export type CountTile =
  | { state: 'loading' }
  | { state: 'unavailable'; reason: string; retry: boolean }
  | { state: 'none'; note: string | null }
  | { state: 'ok'; value: number; of: number; segments: Segment[]; legend: string; note: string | null }

export type AlarmsTile =
  | { state: 'loading' }
  | { state: 'unavailable'; reason: string; detail: string | null; retry: boolean }
  | { state: 'ok'; inAlarm: string; configured: string; region: string }

export type RegionTile =
  | { state: 'loading' }
  /** multiRegionOff (PR-5a, FD-6/FD-D): present only when the resources answer says multi-region is effectively OFF. */
  | { state: 'ok'; region: string; multiRegionOff?: true }
  | { state: 'unavailable'; reason: string; retry: boolean }

export interface TilesView {
  checks: CountTile
  telemetry: CountTile
  alarms: AlarmsTile
  region: RegionTile
}

const notMeasuredText = (f: Breakdown) => `Not measured: ${plural(f.not_measured, 'resource', 'resources')} (not counted)`

/** The tiles' line when no AWS account is connected; the not-connected page leaves it out (PR3). */
export const NOT_CONNECTED_REASON = 'AWS isn’t connected.'

/** No AWS account is connected: the resources answer says so (the banner's own rule, D3). */
export const isNotConnected = (resources: Source<ResourcesData>): boolean =>
  resources.state === 'ok' && resources.data.status === 'not_connected'

function unavailableFor(resources: Source<ResourcesData>): CountTile | null {
  if (resources.state === 'loading') return { state: 'loading' }
  if (resources.state === 'error') return { state: 'unavailable', reason: PAGE_COPY.checksError, retry: true }
  const d = resources.data
  if (d.status === 'not_connected') return { state: 'unavailable', reason: NOT_CONNECTED_REASON, retry: false }
  if (d.status === 'multiple_accounts') return { state: 'unavailable', reason: 'More than one AWS account is connected.', retry: false }
  if (d.status === 'failed') return { state: 'unavailable', reason: PAGE_COPY.checksError, retry: true }
  return null
}

export function tilesView(resources: Source<ResourcesData>, alarms: Source<AlarmsData>): TilesView {
  const blocked = unavailableFor(resources)
  const f = resourcesOk(resources)?.fleet_summary
  let checks: CountTile
  let telemetry: CountTile
  if (blocked || !f) {
    checks = blocked ?? { state: 'unavailable', reason: PAGE_COPY.checksError, retry: true }
    telemetry = checks
  } else if (f.measured === 0) {
    checks = { state: 'none', note: null }
    telemetry = { state: 'none', note: notMeasuredText(f) }
  } else {
    checks = {
      state: 'ok',
      value: f.passing,
      of: f.measured,
      segments: [
        { key: 'passing', value: f.passing, tone: 'success' },
        { key: 'needs_attention', value: f.needs_attention, tone: 'warning' },
        { key: 'failing', value: f.failing, tone: 'danger' },
        { key: 'check_unknown', value: f.check_unknown, tone: 'neutral' },
      ],
      legend: [`Passing ${n(f.passing)}`, `Needs attention ${n(f.needs_attention)}`, `Failing ${n(f.failing)}`, ...(f.check_unknown > 0 ? [`Can't be checked ${n(f.check_unknown)}`] : [])].join(' · '),
      note: null,
    }
    telemetry = {
      state: 'ok',
      value: f.reporting,
      of: f.measured,
      segments: [
        { key: 'reporting', value: f.reporting, tone: 'success' },
        { key: 'no_telemetry', value: f.no_telemetry, tone: 'warning' },
        { key: 'unknown', value: f.unknown, tone: 'neutral' },
      ],
      legend: `Reporting ${n(f.reporting)} · No telemetry ${n(f.no_telemetry)} · Unknown ${n(f.unknown)}`,
      note: notMeasuredText(f),
    }
  }

  let alarmsTile: AlarmsTile
  if (alarms.state === 'loading') alarmsTile = { state: 'loading' }
  else if (alarms.state === 'error') alarmsTile = { state: 'unavailable', reason: PAGE_COPY.alarmsError, detail: null, retry: true }
  else if (alarms.data.status === 'error') {
    const reason = alarms.data.reason
    // Retry only when resources disagree (the two requests raced an account change, F1).
    const resourcesAgree = resources.state === 'ok' && resources.data.status === reason
    alarmsTile =
      reason === 'not_connected'
        ? { state: 'unavailable', reason: NOT_CONNECTED_REASON, detail: null, retry: !resourcesAgree }
        : reason === 'multiple_accounts'
          ? { state: 'unavailable', reason: 'More than one AWS account is connected.', detail: null, retry: !resourcesAgree }
          : {
              state: 'unavailable',
              reason: PAGE_COPY.alarmsError,
              detail: reason === 'access_denied' ? "DevControl's role isn't allowed to read alarms." : reason === 'throttled' ? 'AWS limited the request rate. Try again shortly.' : null,
              retry: true,
            }
  } else {
    const d = alarms.data
    alarmsTile = { state: 'ok', inAlarm: atLeast(d.in_alarm.length, d.in_alarm_complete), configured: atLeast(d.configured_count, d.configured_count_complete), region: d.region }
  }

  // F4: no region is "—" with the same reason as the other tiles.
  const regionName = regionOf(resources, alarms)
  // PR-5a (FD-6/FD-D): OFF only from the resources answer's own multi_region_effective (on an ok answer, the same
  // cached sweep as the rows, so the caption and the rows can't disagree right after a switch); never from alarms.
  const multiRegionOff = resources.state === 'ok' && resources.data.multi_region_effective === false
  const regionTile: RegionTile = regionName
    ? multiRegionOff ? { state: 'ok', region: regionName, multiRegionOff: true } : { state: 'ok', region: regionName }
    : resources.state === 'loading'
      ? { state: 'loading' }
      : blocked && blocked.state === 'unavailable'
        ? { state: 'unavailable', reason: blocked.reason, retry: blocked.retry }
        : { state: 'unavailable', reason: PAGE_COPY.checksError, retry: true }

  return { checks, telemetry, alarms: alarmsTile, region: regionTile }
}


// ---------------------------------------------------------------- by resource type

export interface TypeCard {
  type: string
  title: string
  pill: { tone: Tone; text: string }
  detail: string | null
  measuredBy: string | null
}

/**
 * type_breakdown.eks's round-5 split of "stopped" (G2), as sent; null when the answer doesn't carry it or it doesn't
 * add up to "stopped", so the card and "What we monitor" keep today's wording (never a guess).
 */
function eksSplitOf(b: TypeBreakdown): { creating: number; beingDeleted: number; deleted: number; otherRegionsChecked: number } | null {
  const keys = [b.creating_no_health_data, b.being_deleted, b.deleted, b.outside_region_checked]
  if (!keys.every((v) => typeof v === 'number' && Number.isInteger(v) && v >= 0)) return null
  const split = { creating: countOf(b.creating_no_health_data), beingDeleted: countOf(b.being_deleted), deleted: countOf(b.deleted), otherRegionsChecked: countOf(b.outside_region_checked) }
  return split.creating + split.beingDeleted + split.deleted === b.stopped ? split : null
}

/** "No health metric" for a type AWS gives no health signal for (S3), else "Not measured yet". */
const notMeasuredLabel = (type: string) => (NO_HEALTH_METRIC_TYPES.has(type) ? STATE_LABEL.no_health_metric : STATE_LABEL.not_measured)

/**
 * Worst state first: failing, needs attention, can't be checked, passing. Text carries the meaning. A type
 * only Resource Explorer lists says "Partly checked" first while its list has a known gap (the count is
 * what was listed, not a verified total).
 */
function typeCard(type: string, b: TypeBreakdown, explorer: ExplorerEvidence): TypeCard {
  const title = `${TYPE_LABEL[type] ?? type} · ${n(b.count)}`
  const details: string[] = []
  if (RESOURCE_EXPLORER_TYPES.has(type) && isKnownGap(explorer)) details.push(DISCOVERY_COPY.typeCardDetail)
  if (b.failing > 0) details.push(`${n(b.failing)} failing`)
  if (b.needs_attention > 0) details.push(`${n(b.needs_attention)} ${b.needs_attention === 1 ? 'needs' : 'need'} attention`)
  if (b.check_unknown > 0) details.push(`${n(b.check_unknown)} can't be checked`)
  const eks = type === 'eks' ? eksSplitOf(b) : null
  if (eks) {
    // Board 0 row 8: EKS's "stopped" by lifecycle, from round 5's counts.
    if (eks.creating > 0) details.push(EKS_COPY.typeCardCreating(n(eks.creating)))
    if (eks.beingDeleted + eks.deleted > 0) details.push(EKS_COPY.typeCardDeletedOrDeleting(n(eks.beingDeleted + eks.deleted)))
  } else if (b.stopped > 0) details.push(type === 'ecs' ? ECS_ROW.typeCardStopped(n(b.stopped)) : `${n(b.stopped)} stopped`)
  if (b.no_activity + b.not_enough_traffic > 0) details.push(`${n(b.no_activity + b.not_enough_traffic)} no activity`)
  if (b.not_measured > 0) details.push(`${n(b.not_measured)} not measured`)
  // An EKS cluster checked in another region is named as such; any other outside the scope as before.
  const otherRegions = eks ? Math.min(eks.otherRegionsChecked, b.outside_scope) : 0
  if (b.outside_scope - otherRegions > 0) details.push(`${n(b.outside_scope - otherRegions)} outside this account or region`)
  if (otherRegions > 0) details.push(EKS_COPY.typeCardOtherRegions(otherRegions, n(otherRegions)))
  const measuredBy = MEASURED_BY[type] ?? null

  if (NOT_MEASURED_TYPES.has(type) || b.not_measured === b.count) {
    return { type, title, pill: { tone: 'neutral', text: notMeasuredLabel(type) }, detail: null, measuredBy: null }
  }
  if (b.measured === 0) {
    return { type, title, pill: { tone: 'neutral', text: 'None measured' }, detail: details.join(' · ') || null, measuredBy }
  }
  const tone: Tone = b.failing > 0 ? 'danger' : b.needs_attention > 0 ? 'warning' : b.check_unknown > 0 ? 'neutral' : 'success'
  return { type, title, pill: { tone, text: `${n(b.passing)} of ${n(b.measured)} passing` }, detail: details.join(' · ') || null, measuredBy }
}

export function typeCards(resources: Source<ResourcesData>, explorer: ExplorerEvidence): TypeCard[] | null {
  const r = resourcesOk(resources)
  if (!r) return null
  const types = Object.keys(r.type_breakdown).filter((t) => r.type_breakdown[t].count > 0)
  types.sort((x, y) => (TYPE_ORDER.indexOf(x) + 1 || 99) - (TYPE_ORDER.indexOf(y) + 1 || 99))
  return types.map((t) => typeCard(t, r.type_breakdown[t], explorer))
}

// ---------------------------------------------------------------- what we monitor

export type MonitorState =
  | 'monitored'
  | 'none_found'
  | 'not_measured'
  | 'no_activity'
  | 'couldnt_check'
  | 'needs_aws'
  | 'none_set'
  | 'not_in_plan'
  | 'checking'
  | 'on_plan'
  | 'partly_checked'
  /** EKS only (founder ruling Dec 9): every EKS cluster found is in another region. Neutral: never green, never "Couldn't check". */
  | 'not_counted'
  /**
   * Multi-region PR-5a (board 0 rows 7-8, FD-E): every row of the type is outside the home region, so none was
   * checked here. Neutral, rendered as 'not_counted' is: never green, never "Couldn't check".
   */
  | 'not_checked'

export interface MonitorRow {
  key: string
  /** The whole row label, "<service> · <signals>" (or the service alone); the page shows the two parts. */
  label: string
  service: string
  signals: string | null
  state: MonitorState
  stateText: string
  reason: string | null
  link: { label: string; href: string } | null
  retry: 'slo' | 'alarms' | null
}

export interface MonitorGroup {
  title: string
  rows: MonitorRow[]
}

const rowLabel = (service: string, signals: string | null) => (signals ? `${service} · ${signals}` : service)

/**
 * Why a type only Resource Explorer lists can't be counted as searched in full: the cause, then (none listed)
 * "couldn't list" or (some listed) "may be incomplete", then the fix when there is one. A refused search's
 * fix depends on who can use Check again: the owner uses it; anyone else (or an unknown role) asks the owner.
 */
function explorerReason(type: string, gap: ExplorerGap, region: string, listed: boolean, checkAgain: CheckAgainRole): string {
  if (gap === 'not_finished') return DISCOVERY_COPY.notFinished
  if (gap === 'unknown') return DISCOVERY_COPY.unknown
  const plural = TYPE_PLURAL[type] ?? type
  const lead = `${DISCOVERY_COPY.cause[gap](region)}, ${listed ? DISCOVERY_COPY.mayBeIncomplete(plural) : DISCOVERY_COPY.couldntList(plural)}`
  const fix =
    gap === 'denied'
      ? checkAgain === 'owner' ? DISCOVERY_COPY.deniedFix.owner : DISCOVERY_COPY.deniedFix.other
      : DISCOVERY_COPY.fix[gap]?.(region, plural, CHECKED_SIGNALS[type] ?? '')
  return fix ? `${lead} ${fix}` : lead
}

function typeRow(
  type: string, resources: Source<ResourcesData>, plan: PlanInfo, explorer: ExplorerEvidence, checkAgain: CheckAgainRole,
  signal?: { signals?: string; key?: string },
): MonitorRow {
  const key = signal?.key ?? `type:${type}`
  const service = TYPE_LABEL[type] ?? type
  const signals = signal?.signals ?? MEASURED_BY[type] ?? null
  const label = rowLabel(service, signals)
  const row = (state: MonitorState, stateText: string, reason: string | null = null): MonitorRow => ({ key, label, service, signals, state, stateText, reason, link: null, retry: null })

  if (NOT_MEASURED_TYPES.has(type)) return row('not_measured', notMeasuredLabel(type))
  // F2: a type the Free plan doesn't discover depends on the plan; until it's known, never "No … found".
  if (!FREE_DISCOVERED_TYPES.has(type)) {
    if (plan.status === 'loading') return row('checking', STATE_LABEL.checking)
    if (plan.status === 'error') return row('couldnt_check', STATE_LABEL.couldnt_check, "Your plan couldn't be loaded.")
    if (plan.tier === 'free') return row('not_in_plan', STATE_LABEL.not_in_plan)
  }

  if (resources.state === 'loading') return row('checking', STATE_LABEL.checking)
  // PR3 (Q5): nothing to check until AWS is connected: "Needs AWS", not a failure, and no reason line.
  if (isNotConnected(resources)) return row('needs_aws', STATE_LABEL.needs_aws)
  const r = resourcesOk(resources)
  if (!r) {
    const reason =
      resources.state === 'ok' && resources.data.status === 'multiple_accounts'
          ? 'More than one AWS account is connected.'
          : "Resource checks couldn't load."
    return row('couldnt_check', STATE_LABEL.couldnt_check, reason)
  }

  const b = r.type_breakdown[type]
  const viaExplorer = RESOURCE_EXPLORER_TYPES.has(type)
  if (!b || b.count === 0) {
    // None found only when the search that lists the type is proven complete; zero rows alone prove nothing.
    if (viaExplorer && explorer.state === 'loading') return row('checking', STATE_LABEL.checking)
    if (viaExplorer && explorer.state === 'incomplete') return row('couldnt_check', STATE_LABEL.couldnt_check, explorerReason(type, explorer.gap, r.region, false, checkAgain))
    if (r.inventory_capped === false) return row('none_found', STATE_LABEL.none_found(TYPE_PLURAL[type] ?? type))
    return row('couldnt_check', STATE_LABEL.couldnt_check, DISCOVERY_COPY.notFinished)
  }
  // Rows exist. A known gap in the search makes a found state "Partly checked": the rows stay, the row says why.
  const gap = viaExplorer && explorer.state === 'incomplete' && isKnownGap(explorer) ? explorer.gap : null
  const partly = (found: MonitorRow): MonitorRow =>
    gap && (found.state === 'monitored' || found.state === 'no_activity')
      ? row('partly_checked', STATE_LABEL.partly_checked, explorerReason(type, gap, r.region, true, checkAgain))
      : found
  if (b.not_measured === b.count) return row('not_measured', STATE_LABEL.not_measured)
  if (type === 'eks') return eksFoundRow(b, r.region, gap ? explorerReason(type, gap, r.region, false, checkAgain) : null, row, partly, r.multi_region_effective)
  if (b.measured > 0) {
    // F5: from check results, not telemetry. Couldn't check only when every measured check failed or was denied.
    if (b.check_failed === b.measured) return row('couldnt_check', STATE_LABEL.couldnt_check, 'The checks failed or were denied.')
    if (b.passing + b.needs_attention + b.failing === 0) return partly(row('monitored', STATE_LABEL.monitored, 'No check result yet.'))
    return partly(row('monitored', STATE_LABEL.monitored))
  }
  if (b.no_activity + b.not_enough_traffic > 0 && b.stopped === 0) return partly(row('no_activity', STATE_LABEL.no_activity))
  if (b.stopped > 0) return partly(row('monitored', STATE_LABEL.monitored))
  // Only outside the checked account or region: none in scope. With a known gap in the home region's search,
  // that gap is why none were listed here.
  if (gap) return row('couldnt_check', STATE_LABEL.couldnt_check, explorerReason(type, gap, r.region, false, checkAgain))
  return onlyOutsideRegion(b, r)
    ? row('not_checked', STATE_LABEL.not_checked, r.multi_region_effective === false ? OUTSIDE_HOME_COPY.notCheckedRightNow(r.region) : OUTSIDE_HOME_COPY.notCheckedHereYet(r.region))
    : row('couldnt_check', STATE_LABEL.couldnt_check, 'Found only outside the checked account or region.')
}

/**
 * Multi-region PR-5a (FD-E, RC-1): every row of the type is outside the home REGION (type_breakdown's outside_region),
 * so the neutral "Not checked" applies. A row in another AWS account (outside_scope but not outside_region) keeps the
 * live "Couldn't check · Found only outside the checked account or region."
 */
export function onlyOutsideRegion(b: TypeBreakdown, r: Pick<ResourcesOk, 'region'>): boolean {
  return typeof r.region === 'string' && b.count > 0 && b.outside_region === b.count
}

/**
 * The EKS row once clusters are listed (founder rulings Dec 9, review L-1 / L-2), from type_breakdown.eks's whole-fleet
 * counts only, never the table's page. Never green merely because clusters were discovered:
 * - "Monitored" only when at least one cluster has an actual health result (passing, needs attention or failing).
 *   A cluster in another region is never that proof here: the whole-fleet counts don't say which of them could be
 *   checked (outside_region_checked counts couldn't-check ones too), so its own row shows its result instead.
 * - Every check failed or was denied: "Couldn't check", as before (with or without a search gap).
 * - A known gap in the home region's search (review RL-1): "Partly checked" with the gap's reason, before the two
 *   states below, which the incomplete list can't support.
 * - Checks with no result: "Couldn't check · No check result yet."
 * - "None running" (V4) when every home-region cluster is being created with no health data, being deleted or
 *   deleted. Clusters in other regions may be listed too: V4's sentence counts the home ones and names the home
 *   region, then row 9's other-region sentence names the rest.
 * - Every listed cluster in another region (L-2): the neutral "Not counted here" with L-2's reason (founder ruling Dec 9),
 *   whatever those clusters' own results; never green, never "Couldn't check".
 * - Otherwise "Couldn't check": no cluster has a result.
 * The no-activity state and the gap's own reason when none is listed in the home region are kept where they were.
 */
function eksFoundRow(
  b: TypeBreakdown, home: string, gapReason: string | null,
  row: (state: MonitorState, stateText: string, reason?: string | null) => MonitorRow, partly: (found: MonitorRow) => MonitorRow,
  multiRegionEffective?: boolean,
): MonitorRow {
  if (b.passing + b.needs_attention + b.failing > 0) return partly(row('monitored', STATE_LABEL.monitored))
  if (b.measured > 0 && b.check_failed === b.measured) return row('couldnt_check', STATE_LABEL.couldnt_check, 'The checks failed or were denied.')
  const inHome = b.count - b.outside_scope
  const allHomeNeutral = inHome > 0 && b.stopped === inHome
  // Founder ruling Dec 9 (review RL-1): a known gap in the home region's search runs before "no result" and
  // "None running": the listed clusters may not be all of them, so the row keeps the gap's state and reason
  // ("… may be incomplete", and its fix), as before the UI (9e3474f7).
  if (gapReason && (b.measured > 0 || allHomeNeutral)) return partly(row('monitored', STATE_LABEL.monitored))
  if (b.measured > 0) return row('couldnt_check', STATE_LABEL.couldnt_check, 'No check result yet.')
  if (b.no_activity + b.not_enough_traffic > 0 && b.stopped === 0) return partly(row('no_activity', STATE_LABEL.no_activity))
  const split = eksSplitOf(b)
  const otherRegions = split ? Math.min(split.otherRegionsChecked, b.outside_scope) : 0
  if (allHomeNeutral) {
    // Without round 5's split the parts can't be named (never a guess): the state alone.
    const reason = split
      ? [EKS_COPY.onlyNeutral(b.stopped, { creating: split.creating, beingDeleted: split.beingDeleted, deleted: split.deleted }, home), otherRegions > 0 ? EKS_COPY.bannerOutside(otherRegions) : null].filter(Boolean).join(' ')
      : null
    return row('none_found', EKS_COPY.noneRunning, reason)
  }
  if (gapReason) return row('couldnt_check', STATE_LABEL.couldnt_check, gapReason)
  if (inHome === 0) {
    const allOtherRegions = otherRegions > 0 && otherRegions === b.outside_scope
    if (allOtherRegions) return row('not_counted', EKS_COPY.notCountedHere, EKS_COPY.onlyOtherRegions(home))
    // Multi-region PR-5a (board 0 row 7, FD-E): while effectively OFF no other-region cluster is described; with every
    // cluster outside the home region (RC-1) the row is the neutral "Not checked". ON keeps #422's wording above.
    return multiRegionEffective === false && onlyOutsideRegion(b, { region: home })
      ? row('not_checked', STATE_LABEL.not_checked, OUTSIDE_HOME_COPY.notCheckedRightNow(home))
      : row('couldnt_check', STATE_LABEL.couldnt_check, 'Found only outside the checked account or region.')
  }
  return row('couldnt_check', STATE_LABEL.couldnt_check, 'No check result yet.')
}

/** The states that say what discovery found; the others (checking, needs AWS, not in plan, …) are kept as they are. */
const EKS_FOUND_STATES: ReadonlySet<MonitorState> = new Set(['monitored', 'partly_checked', 'no_activity', 'couldnt_check', 'not_counted'])

/**
 * The EKS row from discovery's freshness (coverage eks_discovery; board 0 rows 12, 13, 15, 16, lock Dec 8). Applied
 * only when the backend sent eks_discovery for the connected account:
 * - no clusters listed and "No EKS clusters found": only with a successful discovery of the home region in the last
 *   24 hours, shown with its time (V2); otherwise "Couldn't check" (V3, or never discovered);
 * - clusters listed: what the check doesn't cover (FD-4), or the extended-support mismatch note instead (V5);
 *   the mismatch never changes the state.
 */
function eksMonitorRow(row: MonitorRow, resources: Source<ResourcesData>, discovery: EksDiscovery | null, now: Date): MonitorRow {
  const r = resourcesOk(resources)
  if (!r) return row
  const mismatch = discovery?.extended_support_mismatch === true ? EKS_COPY.mismatch : null
  const withReason = (base: MonitorRow, ...extra: Array<string | null>): MonitorRow => ({ ...base, reason: [base.reason, ...extra].filter(Boolean).join(' ') || null })
  const listed = (r.type_breakdown.eks?.count ?? 0) > 0
  if (listed) {
    if (EKS_FOUND_STATES.has(row.state)) return withReason(row, mismatch ?? EKS_COPY.notChecked)
    // PR-5a (board 0 row 7): nothing was checked, so no "what the check doesn't cover" line; the mismatch note still shows.
    if (row.state === 'not_checked') return withReason(row, mismatch)
    // V4 (only clusters being created or deleted): nothing is checked, so no not-checked line; the mismatch note still shows.
    return row.state === 'none_found' ? withReason(row, mismatch) : row
  }
  if (row.state !== 'none_found' || !discovery) return row
  const last = discovery.last_successful_at ? formatCheckTime(discovery.last_successful_at, now) : null
  if (discovery.stale || !last) {
    const reason = last ? EKS_COPY.stale(r.region, last) : EKS_COPY.neverDiscovered(r.region)
    return withReason({ ...row, state: 'couldnt_check', stateText: STATE_LABEL.couldnt_check, reason }, mismatch)
  }
  return withReason({ ...row, reason: EKS_COPY.lastDiscovery(last) }, mismatch)
}

function alarmsRow(alarms: Source<AlarmsData>): MonitorRow {
  const base = { key: 'alarms', label: 'CloudWatch alarms', service: 'CloudWatch alarms', signals: null, link: null }
  if (alarms.state === 'loading') return { ...base, state: 'checking', stateText: STATE_LABEL.checking, reason: null, retry: null }
  if (alarms.state === 'error') return { ...base, state: 'couldnt_check', stateText: STATE_LABEL.couldnt_check, reason: "Alarms couldn't be read.", retry: 'alarms' }
  const d = alarms.data
  if (d.status === 'error' && d.reason === 'not_connected') return { ...base, state: 'needs_aws', stateText: STATE_LABEL.needs_aws, reason: null, retry: null }
  if (d.status === 'error') {
    const reason =
      d.reason === 'multiple_accounts'
          ? 'More than one AWS account is connected.'
          : d.reason === 'access_denied'
            ? "DevControl's role isn't allowed to read alarms."
            : d.reason === 'throttled'
              ? 'AWS limited the request rate.'
              : "Alarms couldn't be read."
    const retry = d.reason === 'multiple_accounts' ? null : ('alarms' as const)
    return { ...base, state: 'couldnt_check', stateText: STATE_LABEL.couldnt_check, reason, retry }
  }
  if (d.configured_count === 0 && d.configured_count_complete) return { ...base, state: 'none_set', stateText: STATE_LABEL.none_set, reason: null, retry: null }
  return { ...base, state: 'monitored', stateText: STATE_LABEL.monitored, reason: null, retry: null }
}

export function sloRow(slo: SloState, seePlans: { label: string; href: string }, canManageBilling = false): MonitorRow {
  const base = { key: 'slos', label: 'Service level objectives', service: 'Service level objectives', signals: null }
  switch (slo.state) {
    case 'loading':
      return { ...base, state: 'checking', stateText: STATE_LABEL.checking, reason: null, link: null, retry: null }
    case 'plan_required':
      // D11 (A6, locked mock A6): refused by a billing hold -> "Not checked", the billing sentence (+ "Ask…" for
      // anyone but an owner/admin) and "Go to billing →" for an owner/admin; never "On Revenue Protection" / See plans.
      if (slo.holdReason) {
        const held = enterpriseHoldNotice(slo.holdReason, canManageBilling)
        return { ...base, state: 'not_checked', stateText: STATE_LABEL.not_checked, reason: held.note ? `${held.text} ${held.note}` : held.text, link: held.link ? { label: `${held.link.label} →`, href: held.link.href } : null, retry: null }
      }
      return { ...base, state: 'on_plan', stateText: `On ${PLAN_DISPLAY_NAME.enterprise}`, reason: null, link: { label: `${seePlans.label} →`, href: seePlans.href }, retry: null }
    case 'plan_error':
      return { ...base, state: 'couldnt_check', stateText: STATE_LABEL.couldnt_check, reason: "Your plan couldn't be loaded.", link: null, retry: null }
    case 'none':
      return { ...base, state: 'none_set', stateText: STATE_LABEL.none_set, reason: null, link: { label: PAGE_COPY.setUpSlos, href: PAGE_HREF.sloReport }, retry: null }
    case 'error':
      return { ...base, state: 'couldnt_check', stateText: STATE_LABEL.couldnt_check, reason: "SLOs couldn't be evaluated.", link: null, retry: 'slo' }
    case 'ok': {
      // PR-5b L-4 follow-up (founder, Dec 11), extending PR-5a's RC-2: NO SLO was actually checked (all skipped while
      // OFF, all with no recorded region, or any mix). The row is then the neutral "Not checked", never "Monitored",
      // and carries no "{b} at risk" part: that would be a result for SLOs never evaluated (RC-M1; locked RC-2 board
      // "2 set · 2 outside {home}, not checked right now"). One evaluated or attempted SLO keeps both.
      const noneChecked = (slo.notChecked ?? 0) === slo.count
      const parts = noneChecked ? [`${n(slo.count)} set`] : [`${n(slo.count)} set`, `${n(slo.breached)} at risk`]
      if (slo.unevaluated > 0) parts.push(`${n(slo.unevaluated)} couldn't be evaluated`)
      // Multi-region PR-5a (board 0 row 9, FD-C): SLOs on resources outside the home region that were actually checked.
      if (slo.outsideChecked) parts.push(OUTSIDE_HOME_COPY.sloChecked(n(slo.outsideChecked.count), slo.outsideChecked.home))
      // Multi-region PR-5a (board 0 row 12), wired by PR-5b review L-4: SLOs skipped by scope while OFF.
      if (slo.outsideNotChecked) parts.push(OUTSIDE_HOME_COPY.sloNotChecked(n(slo.outsideNotChecked.count), slo.outsideNotChecked.home))
      if (noneChecked) {
        return { ...base, state: 'not_checked', stateText: STATE_LABEL.not_checked, reason: parts.join(' · '), link: null, retry: null }
      }
      return { ...base, state: 'monitored', stateText: STATE_LABEL.monitored, reason: parts.join(' · '), link: null, retry: null }
    }
  }
}

function staticNotMeasured(label: string): MonitorRow {
  return { key: `static:${label}`, label, service: label, signals: null, state: 'not_measured', stateText: STATE_LABEL.not_measured, reason: null, link: null, retry: null }
}

export function monitorView(
  resources: Source<ResourcesData>,
  alarms: Source<AlarmsData>,
  slo: SloState,
  plan: PlanInfo,
  seePlans: { label: string; href: string },
  explorer: ExplorerEvidence,
  /** Who can use Check again (useCheckAgainRole.ts); unknown is worded as a member. */
  checkAgain: CheckAgainRole = 'unknown',
  /** The coverage answer's eks_discovery (EKS health truth FD-5 / FD-6); null when absent or not loaded. */
  eksDiscovery: EksDiscovery | null = null,
  now: Date = new Date()
): { groups: MonitorGroup[]; planNote: boolean } {
  const rowFor = (def: MonitorRowDef): MonitorRow => {
    switch (def.kind) {
      case 'type': {
        const row = typeRow(def.type, resources, plan, explorer, checkAgain, def)
        return def.type === 'eks' ? eksMonitorRow(row, resources, eksDiscovery, now) : row
      }
      case 'static_not_measured':
        return staticNotMeasured(def.label)
      case 'alarms':
        return alarmsRow(alarms)
      case 'slos':
        return sloRow(slo, seePlans, plan.canManageBilling === true)
    }
  }
  return {
    groups: MONITOR_GROUPS.map((g) => ({ title: g.title, rows: g.rows.map(rowFor) })),
    planNote: plan.status === 'known' && plan.tier === 'free',
  }
}

/** The SLO row's state from the plan and the evaluation result (O1 §2.5). */
export function sloStateFor(
  plan: PlanInfo,
  result: { state: 'idle' } | { state: 'loading' } | { state: 'ok'; statuses: string[]; outsideChecked?: OutsideHomeSloChecks; outsideNotChecked?: OutsideHomeSloChecks } | { state: 'plan_required'; holdReason?: TierRequiredReason } | { state: 'error' }
): SloState {
  if (plan.status === 'loading') return { state: 'loading' }
  if (plan.status === 'error') return { state: 'plan_error' }
  if (plan.tier !== 'enterprise') return { state: 'plan_required' }
  switch (result.state) {
    case 'idle':
    case 'loading':
      return { state: 'loading' }
    case 'plan_required':
      // D11 (A6): a stored-Enterprise plan always asks; the server's refusal carries the hold reason.
      return result.holdReason ? { state: 'plan_required', holdReason: result.holdReason } : { state: 'plan_required' }
    case 'error':
      return { state: 'error' }
    case 'ok': {
      if (result.statuses.length === 0) return { state: 'none' }
      const healthy = result.statuses.filter((s) => s === 'healthy').length
      const breached = result.statuses.filter((s) => s === 'breached').length
      // PR-5b review L-4 (founder, Dec 11): a not-checked SLO (skipped while OFF, or no recorded region) was not
      // attempted, so it is never "couldn't be evaluated". Skipped-while-OFF SLOs have their own locked segment
      // (outsideNotChecked); no-region SLOs have none, so they count only in "{n} set".
      const notChecked = result.statuses.filter((s) => SLO_NOT_CHECKED_STATUSES.has(s)).length
      const ok = { state: 'ok' as const, count: result.statuses.length, breached, unevaluated: result.statuses.length - healthy - breached - notChecked }
      return {
        ...ok,
        // PR-5b L-4 follow-up: how many SLOs were not checked at all (present only when some were).
        ...(notChecked > 0 ? { notChecked } : {}),
        ...(result.outsideChecked ? { outsideChecked: result.outsideChecked } : {}),
        ...(result.outsideNotChecked ? { outsideNotChecked: result.outsideNotChecked } : {}),
      }
    }
  }
}

// The statuses of an SLO whose resource was actually read: lib/slo-card.ts SLO_READ_STATUSES, shared with the SLO
// card's outside-home disclosure (PR-5b). PR-5b's check_failed, resource_ambiguous and not_checked_outside_region
// are not reads.

/** PR-5b review L-4: the statuses of an SLO that was not checked (no attempt): never "couldn't be evaluated". */
export const SLO_NOT_CHECKED_STATUSES: ReadonlySet<string> = new Set(['not_checked_outside_region', 'not_checked_region_not_recorded'])

/**
 * PR-5b review L-4 (PR-5a locked board 0 row 12): how many SLOs this load skipped by scope only (outside the home
 * region while multi-region is OFF), with the home region the backend names; undefined when there are none.
 */
export function outsideHomeSloSkips(evaluations: ReadonlyArray<{ status: string; homeRegion?: string }>): OutsideHomeSloChecks | undefined {
  let count = 0
  let home: string | null = null
  for (const e of evaluations) {
    if (e.status !== 'not_checked_outside_region' || typeof e.homeRegion !== 'string' || e.homeRegion === '') continue
    count += 1
    home ??= e.homeRegion
  }
  return count > 0 && home ? { count, home } : undefined
}

/**
 * Multi-region PR-5a (FD-C): how many SLO checks this load read a resource outside the home region. Only an
 * evaluation the backend marks with the region it read in (resourceRegion, homeRegion: present only when a read was
 * made) counts; undefined when there are none.
 */
export function outsideHomeSloChecks(
  evaluations: ReadonlyArray<{ status: string; resourceRegion?: string | null; homeRegion?: string }>,
): OutsideHomeSloChecks | undefined {
  let count = 0
  let home: string | null = null
  for (const e of evaluations) {
    if (!SLO_READ_STATUSES.has(e.status) || typeof e.homeRegion !== 'string' || !e.resourceRegion || e.resourceRegion === e.homeRegion) continue
    count += 1
    home ??= e.homeRegion
  }
  return count > 0 && home ? { count, home } : undefined
}
