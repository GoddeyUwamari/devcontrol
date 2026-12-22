'use client'

import { useEffect } from 'react'
import Link from 'next/link'
import { CircleDashed, ExternalLink, ListChecks, Server } from 'lucide-react'
import { DASHBOARD_ICON_STROKE } from './icon-stroke'
import { Progress } from '@/components/ui/progress'
import { Num } from '@/components/ui/typography'
import { StatusIcon } from '@/components/ui/status-icon'
import { checkResultLabel, resourceTypeLabel } from '@/components/monitoring/ServiceHealthTable'
import { useInViewOnce, useResourceChecks, type ResourceChecksState } from '@/lib/hooks/useResourceChecks'
import { ecsLaunchTypeText, ecsNeutralCountParts, ECS_NEUTRAL_COUNTING_NOTE, type ecsAllNeutralLine } from '@/lib/ecs-service-state'
import { allNeutralLine, checkCountsFrom, eksDashboardCountsFrom, eksNeutralOnlyLine, mapServiceRow, noCheckResultsLine, couldntCheckLine, fleetCheckResultRows, isCouldntCheckServiceRow, type CloudWatchMetricsData, type EksDashboardCounts, type HealthSummary, type PaginationMeta, type ServiceHealth } from '@/lib/resource-checks'
import { CONNECTION_FAILED_LABEL, STATE_LABEL } from '@/app/(app)/admin/monitoring/operational-health/operationalHealthCopy'
import { EvidenceBadge, NEUTRAL_COLOR, toneFillClass } from './evidence-badge'
import { EvidenceInfo, EvidenceSection } from './evidence-info'

export const RESOURCE_CHECKS_TITLE = 'Resource checks'
export const RESOURCE_CHECKS_SCOPE = 'AWS status checks and configured CloudWatch thresholds for resources that report telemetry.'
export const RESOURCE_CHECKS_NOT_CHECKED = 'Latency, error rates, application health, and resources not reporting telemetry.'
export const MAX_RESOURCE_ROWS = 6
const MONITORING_HREF = '/admin/monitoring'

export interface ResourceCheckRow {
  key: string
  resourceType: string
  typeLabel: string
  shortId: string
  /** ECS only: the launch type ("Fargate"), null when ECS didn't name one or for any other type. */
  launchType: string | null
  label: string
  /** Status of the row as the backend reported it -- only used to color its chip. */
  status: ServiceHealth['status']
}

/** What the caption reads of a row; `count` when it stands for several resources with the same result. */
type CaptionRow = Pick<ResourceCheckRow, 'resourceType' | 'typeLabel' | 'label' | 'status'> & {
  count?: number
  /** DevControl couldn't check it (its check failed), as opposed to checked with no result. */
  couldntCheck?: true
}

/** What the section shows, derived only from the canonical response. */
export type ResourceChecksView =
  /**
   * The last forms: every reporting resource is an ECS service scaled to zero or deleted (ecsAllNeutralLine), or
   * nothing is counted and EKS clusters are being created or deleted (eksNeutralOnlyLine, board 0 row 20).
   */
  | { kind: 'line'; line: 'Loading…' | 'Could not be retrieved' | 'Not connected' | typeof CONNECTION_FAILED_LABEL | ReturnType<typeof couldntCheckLine> | ReturnType<typeof noCheckResultsLine> | ReturnType<typeof ecsAllNeutralLine> | NonNullable<ReturnType<typeof eksNeutralOnlyLine>> }
  | {
    kind: 'results'
    /** N: resources whose check passed. */
    passing: number
    /** M: resources reporting telemetry -- the same denominator as /admin/monitoring (checkCountsFrom().reporting). */
    reporting: number
    withIssues: number
    /** K: resources reporting telemetry whose check produced no result. */
    undetermined: number
    /** ECS services scaled to zero, and being deleted or deleted (D2): counted on their own, never in K. */
    scaledToZero: number
    deleted: number
    /** EKS clusters left out of every count (board 0 rows 17-18): healthSummary.eks's round-5 counts, from the whole fleet. */
    eks: EksDashboardCounts
    /** 'danger' when any result is critical or down, else 'warning'; null when all pass. */
    issueTone: 'warning' | 'danger' | null
    caption: string | null
    rows: ResourceCheckRow[]
    moreCount: number
    capturedAt: Date | null
  }

/**
 * "i-0c3e…c59": the resource's ID, middle-truncated when long. An ARN is shown
 * by the resource's name when it has one, else by its last segment.
 */
export function shortResourceId(id: string, name?: string): string {
  const tail = !id.startsWith('arn:') ? id
    : name && !name.startsWith('arn:') ? name
    : id.split(/[:/]/).filter(Boolean).pop() ?? id
  return tail.length > 16 ? `${tail.slice(0, 6)}…${tail.slice(-3)}` : tail
}

const lowerFirst = (s: string) => s.charAt(0).toLowerCase() + s.slice(1)

/**
 * One segment per resourceType present among the checked rows, in response
 * order, in each type's own check wording (checkResultLabel): "EC2: status
 * checks passing · ALB (2): 1 within thresholds, 1 threshold exceeded".
 * A row whose check failed reads "couldn't check", so its type never drops out of the line;
 * any other undetermined row is left out (undetermined rows are counted separately).
 */
export function resourceChecksCaption(rows: CaptionRow[]): string | null {
  const byType = new Map<string, { typeLabel: string; labels: Map<string, number>; count: number }>()
  for (const row of rows) {
    if (row.status === 'unknown' && !row.couldntCheck) continue
    const entry = byType.get(row.resourceType) ?? { typeLabel: row.typeLabel, labels: new Map<string, number>(), count: 0 }
    const n = row.count ?? 1
    entry.labels.set(row.label, (entry.labels.get(row.label) ?? 0) + n)
    entry.count += n
    byType.set(row.resourceType, entry)
  }
  if (byType.size === 0) return null
  return [...byType.values()].map(({ typeLabel, labels, count }) => {
    const name = count > 1 ? `${typeLabel} (${count})` : typeLabel
    const results = labels.size === 1
      ? lowerFirst([...labels.keys()][0])
      : [...labels.entries()].map(([label, n]) => `${n} ${lowerFirst(label)}`).join(', ')
    return `${name}: ${results}`
  }).join(' · ')
}

/** A response row as the caption reads it; null when it has no check result to name. */
function captionRowOf(raw: unknown, count = 1): CaptionRow | null {
  const row = mapServiceRow(raw)
  const couldntCheck = isCouldntCheckServiceRow(raw)
  // An EKS cluster that couldn't be read has no list label (it isn't monitored), but it is counted, so it is named.
  const label = couldntCheck ? STATE_LABEL.couldnt_check : checkResultLabel(row)
  if (!label || !row.resourceType) return null
  return { resourceType: row.resourceType, typeLabel: resourceTypeLabel(row.resourceType), label, status: row.status, count, ...(couldntCheck ? { couldntCheck: true as const } : {}) }
}

export function resourceChecksView(state: ResourceChecksState): ResourceChecksView {
  if (state.status === 'idle' || state.status === 'loading') return { kind: 'line', line: 'Loading…' }
  if (state.status === 'failed') return { kind: 'line', line: 'Could not be retrieved' }
  if (state.status === 'not_connected') return { kind: 'line', line: 'Not connected' }
  if (state.status === 'connection_failed') return { kind: 'line', line: CONNECTION_FAILED_LABEL }

  const data: CloudWatchMetricsData = state.data
  const summary: HealthSummary | undefined = data?.healthSummary
  if (!summary) return { kind: 'line', line: 'Could not be retrieved' }

  // The same counts /admin/monitoring shows: M includes undetermined resources, which
  // are never counted as passing and are shown separately.
  const counts = checkCountsFrom(summary)
  // PR-5a (board 0 row 13): the endpoint's own effective scope, from the same sweep as healthSummary.
  const eks = eksDashboardCountsFrom(summary, data?.multiRegionEffective)
  const services: unknown[] = Array.isArray(data.services) ? data.services : []
  // Every counted result in the fleet, when this page holds only part of it and something couldn't be checked.
  const fleet = fleetCheckResultRows(data.checkResults)
  if (counts.noIssues + counts.withIssues === 0) {
    // Only ECS services scaled to zero or deleted reported: each has a result, nothing is running to
    // check (allNeutralLine). Nothing counted and only EKS clusters being created or deleted: case C
    // (eksNeutralOnlyLine). Any undetermined resource among them keeps "No check results yet" (it has none), with
    // the EKS clusters in other regions named after it (founder, Dec 9: noCheckResultsLine).
    // A counted resource whose check failed means "Couldn't check" instead (PB-4): the failure is why there is no result.
    const couldntCheck = counts.undetermined > 0 && (fleet?.map((t) => t.row) ?? services).some((s) => isCouldntCheckServiceRow(s) && (s as { countedOnDashboard?: unknown }).countedOnDashboard !== false)
    return { kind: 'line', line: allNeutralLine(counts) ?? eksNeutralOnlyLine(counts, eks) ?? (couldntCheck ? couldntCheckLine(eks) : noCheckResultsLine(eks)) }
  }

  // Rows are the checked resources on the response's page: checkResultLabel gives no
  // label to a resource with no telemetry, so never-checked ones are left out.
  const rows: ResourceCheckRow[] = []
  // The caption's rows: only those counted in "N resources monitored" (board 0 row 19): a row outside the home region
  // (countedOnDashboard false: an EKS cluster there, or since PR-5a any type) is left out, as healthSummary leaves it out.
  const counted: CaptionRow[] = []
  services.forEach((raw, i) => {
    const row = mapServiceRow(raw)
    const captionRow = row.countedOnDashboard !== false ? captionRowOf(raw) : null
    if (captionRow) counted.push(captionRow)
    const label = checkResultLabel(row)
    if (!label || !row.resourceType) return
    const launchType = row.resourceType === 'ecs' && row.ecs ? ecsLaunchTypeText(row.ecs) : null
    const view: ResourceCheckRow = { key: `${row.resourceType}:${row.resourceId ?? row.name}:${i}`, resourceType: row.resourceType, typeLabel: resourceTypeLabel(row.resourceType), shortId: shortResourceId(row.resourceId ?? row.name, row.name), launchType, label, status: row.status }
    rows.push(view)
  })

  const pagination: PaginationMeta | undefined = data.pagination
  // The per-type caption needs every checked resource. With more pages to come it reads the fleet's own
  // tally, sent when something couldn't be checked; without one it would describe only part, so it is left out.
  const caption = fleet
    ? resourceChecksCaption(fleet.flatMap(({ row: raw, count }) => captionRowOf(raw, count) ?? []))
    : pagination?.hasMore ? null : resourceChecksCaption(counted)

  const shown = rows.slice(0, MAX_RESOURCE_ROWS)
  const capturedAt = data.capturedAt ? new Date(data.capturedAt) : null

  return {
    kind: 'results',
    passing: counts.noIssues,
    reporting: counts.reporting,
    withIssues: counts.withIssues,
    undetermined: counts.undetermined,
    scaledToZero: counts.scaledToZero,
    deleted: counts.deleted,
    eks,
    issueTone: counts.withIssues === 0 ? null : summary.critical + summary.down > 0 ? 'danger' : 'warning',
    caption,
    rows: shown,
    moreCount: Math.max(0, summary.monitored - shown.length),
    capturedAt: capturedAt && !isNaN(capturedAt.getTime()) ? capturedAt : null,
  }
}

/** "checked 4 min ago", from the time the backend finished the checks. */
export function checkedAgo(capturedAt: Date, now: number = Date.now()): string {
  const minutes = Math.floor((now - capturedAt.getTime()) / 60000)
  if (minutes < 1) return 'checked just now'
  if (minutes < 60) return `checked ${minutes} min ago`
  const hours = Math.floor(minutes / 60)
  return `checked ${hours} h ago`
}

const TONE_COLOR = { success: 'var(--text-success)', warning: 'var(--text-warning)', danger: 'var(--text-danger)' }

function rowChipColor(row: ResourceCheckRow): string {
  if (row.status === 'healthy') return TONE_COLOR.success
  if (row.status === 'degraded') return TONE_COLOR.warning
  if (row.status === 'critical' || row.status === 'down') return TONE_COLOR.danger
  return NEUTRAL_COLOR
}

function SectionInfo() {
  return (
    <>
      <EvidenceSection heading="What resource checks are">
        <p className="m-0">The latest check result for each discovered AWS resource that reports telemetry: {lowerFirst(RESOURCE_CHECKS_SCOPE)}</p>
      </EvidenceSection>
      <EvidenceSection heading="How results are counted">
        <p className="m-0">“N of M”: N resources have no issues detected; M is every resource reporting telemetry. A resource whose check produced no result is included in M, shown as undetermined, and never counted as passing. {ECS_NEUTRAL_COUNTING_NOTE}</p>
      </EvidenceSection>
      <EvidenceSection heading="Separate from the posture score">
        <p className="m-0">Resource check results are not included in the Infrastructure Posture score.</p>
      </EvidenceSection>
      <EvidenceSection heading="Not checked">
        <p className="m-0">{RESOURCE_CHECKS_NOT_CHECKED}</p>
      </EvidenceSection>
    </>
  )
}

function SummaryCard({ view }: { view: ResourceChecksView }) {
  const noIssues = view.kind === 'results' && view.withIssues === 0
  // N = M > 0: every resource reporting telemetry passed its check (a scaled-to-zero or deleted ECS service did not).
  const allPass = noIssues && view.kind === 'results' && view.undetermined === 0 && view.scaledToZero === 0 && view.deleted === 0
  const issueColor = view.kind === 'results' && view.issueTone ? TONE_COLOR[view.issueTone] : NEUTRAL_COLOR
  const hasIssues = view.kind === 'results' && view.withIssues > 0

  return (
    <div className="min-w-0 self-start rounded-xl border border-border bg-[var(--surface-2)] p-5 flex items-start gap-4" data-testid="resource-checks-summary">
      <div className="w-10 h-10 rounded-xl flex items-center justify-center shrink-0 bg-[var(--surface-1)] border border-border">
        {/* Decorative: the "N of M" value and the chips next to it say the status. Undetermined is not a
            status, so it keeps the neutral outline dashed circle. */}
        {allPass ? <StatusIcon kind="success" size={20} data-testid="resource-checks-icon-pass" />
          : hasIssues ? <StatusIcon kind={view.kind === 'results' && view.issueTone === 'danger' ? 'error' : 'warning'} size={20} data-testid="resource-checks-icon-issue" />
          : <CircleDashed size={20} aria-hidden="true" style={{ color: 'var(--text-secondary)' }} data-testid="resource-checks-icon-neutral" />}
      </div>
      <div className="min-w-0 flex-1 self-center">
        {view.kind === 'line' ? (
          <p className="text-ui text-ink-muted m-0" data-testid="resource-checks-state">{view.line}</p>
        ) : (
          <>
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-section leading-none text-ink mr-1" data-testid="resource-checks-value">
                <Num>{view.passing}</Num> <span className="text-body font-semibold text-ink-muted">of</span> <Num>{view.reporting}</Num>
              </span>
              {noIssues
                ? <EvidenceBadge label="No issues detected" color={TONE_COLOR.success} testId="resource-checks-chip" />
                : <EvidenceBadge label={`${view.withIssues} with issues detected`} color={TONE_COLOR.danger} testId="resource-checks-chip" />}
              {view.undetermined > 0 && <EvidenceBadge label={`${view.undetermined} undetermined`} color={NEUTRAL_COLOR} testId="resource-checks-undetermined" />}
              {ecsNeutralCountParts(view).map((part) => <EvidenceBadge key={part} label={part} color={NEUTRAL_COLOR} testId="resource-checks-neutral" />)}
            </div>
            <div className="mt-4">
              <Progress
                value={(view.passing / view.reporting) * 100}
                className="h-2 bg-[color:var(--border)]"
                indicatorClassName={toneFillClass(noIssues ? TONE_COLOR.success : issueColor)}
                aria-label="Resources with no issues detected"
                aria-valuetext={`${view.passing} of ${view.reporting} with no issues detected`}
              />
            </div>
            {view.caption && (
              <p className="text-meta text-ink-muted leading-snug m-0 mt-3" data-testid="resource-checks-caption">{view.caption}</p>
            )}
          </>
        )}
      </div>
    </div>
  )
}

function DetailsPanel({ view }: { view: ResourceChecksView }) {
  return (
    <div className="min-w-0 rounded-xl border border-border bg-[var(--surface-2)] p-5 flex flex-col gap-4" data-testid="resource-checks-details">
      <div>
        <p className="text-ui font-semibold text-ink m-0">What this checks</p>
        <p className="text-meta text-ink-muted leading-snug m-0 mt-1">{RESOURCE_CHECKS_SCOPE}</p>
      </div>
      {view.kind === 'results' && (
        <div>
          <p className="text-ui font-semibold text-ink m-0 mb-1">Resources</p>
          <ul className="list-none m-0 p-0" data-testid="resource-checks-rows">
            {view.rows.map((row) => (
              <li key={row.key} className="flex items-center gap-3 py-2 border-b border-border last:border-b-0" data-testid="resource-checks-row">
                <span className="w-8 h-8 rounded-lg flex items-center justify-center shrink-0 bg-[var(--surface-1)] border border-border">
                  <Server size={14} strokeWidth={DASHBOARD_ICON_STROKE} aria-hidden="true" className="text-ink-muted" />
                </span>
                <span className="min-w-0 flex-1 flex flex-col items-start gap-1 sm:flex-row sm:items-center sm:justify-between sm:gap-3">
                  <span className="text-ui text-ink max-w-full truncate">{[row.typeLabel, row.launchType, row.shortId].filter(Boolean).join(' · ')}</span>
                  <EvidenceBadge label={row.label} color={rowChipColor(row)} testId="resource-checks-row-result" />
                </span>
              </li>
            ))}
          </ul>
          {view.moreCount > 0 && (
            <Link href={MONITORING_HREF} className="inline-block text-label font-semibold no-underline mt-2" style={{ color: 'var(--text-accent)' }} data-testid="resource-checks-more">
              +{view.moreCount} more
            </Link>
          )}
        </div>
      )}
      <div>
        <p className="text-ui font-semibold text-ink m-0">Not checked</p>
        <p className="text-meta text-ink-muted leading-snug m-0 mt-1">{RESOURCE_CHECKS_NOT_CHECKED}</p>
      </div>
      {view.kind === 'results' ? (
        <>
          <p className="text-meta text-ink-muted m-0" data-testid="resource-checks-source">
            Amazon CloudWatch{view.capturedAt ? ` · ${checkedAgo(view.capturedAt)}` : ''}
          </p>
          <Link href={MONITORING_HREF} className="inline-flex items-center gap-1.5 text-label font-semibold no-underline mt-auto" style={{ color: 'var(--text-accent)' }}>
            <ExternalLink size={13} strokeWidth={DASHBOARD_ICON_STROKE} aria-hidden="true" /> Open resource checks →
          </Link>
        </>
      ) : (
        <p className="text-meta text-ink-muted m-0" data-testid="resource-checks-details-state">{view.line}</p>
      )}
    </div>
  )
}

/**
 * Resource checks section: the canonical /api/cloudwatch/metrics results,
 * fetched once the section scrolls into view (watched only after the sections
 * above have loaded, so their loading skeletons cannot pull it into view). Not part of Infrastructure
 * Posture. Never shown in demo mode (no check results are invented).
 */
export function ResourceChecksSection({ isDemoActive, organizationId, aboveLoaded = true, onCapturedAt }: {
  isDemoActive: boolean
  organizationId: string | null | undefined
  /** False while sections above are still loading and can still move this one. */
  aboveLoaded?: boolean
  /** The shown results' CloudWatch capture time (ms), or null while there are none (the Dashboard's freshness row). */
  onCapturedAt?: (capturedAtMs: number | null) => void
}) {
  const [ref, inView] = useInViewOnce<HTMLDivElement>(aboveLoaded)
  const state = useResourceChecks(inView && !isDemoActive, organizationId)
  const view = resourceChecksView(state)
  const capturedAtMs = !isDemoActive && view.kind === 'results' && view.capturedAt ? view.capturedAt.getTime() : null
  useEffect(() => { onCapturedAt?.(capturedAtMs) }, [capturedAtMs, onCapturedAt])
  if (isDemoActive) return null

  return (
    <div ref={ref} className="bg-[var(--surface-2)] rounded-2xl border border-border p-5 mb-6" data-testid="resource-checks-section">
      <div className="relative flex flex-wrap items-start justify-between gap-x-4 gap-y-2 mb-5">
        <div className="flex items-start gap-2.5 min-w-0">
          <div className="w-9 h-9 rounded-xl flex items-center justify-center shrink-0 bg-[var(--bg-accent)]">
            <ListChecks size={16} strokeWidth={DASHBOARD_ICON_STROKE} aria-hidden="true" style={{ color: 'var(--text-accent)' }} />
          </div>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-section text-ink m-0">{RESOURCE_CHECKS_TITLE}</h3>
              <EvidenceInfo about={RESOURCE_CHECKS_TITLE} heading="How these checks work" tooltip="How these checks work" align="start">
                <SectionInfo />
              </EvidenceInfo>
            </div>
            <p className="text-meta text-ink-muted m-0 mt-0.5">Not included in the posture score</p>
          </div>
        </div>
        <Link href={MONITORING_HREF} className="text-label font-semibold no-underline whitespace-nowrap py-2" style={{ color: 'var(--text-accent)' }}>
          View all checks →
        </Link>
      </div>
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <SummaryCard view={view} />
        <DetailsPanel view={view} />
      </div>
    </div>
  )
}
