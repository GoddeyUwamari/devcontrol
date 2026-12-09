/**
 * EKS cluster state, read from one eks:DescribeCluster answer (or the error it threw):
 * the call evaluateEksService() in cloudwatch.service.ts already makes. Pure: no AWS
 * call, no I/O. Mirrors ecs-service-health.ts (#413): every result needs its own
 * evidence in the answer; a field that is missing or can't be read is "couldn't check",
 * never a default. Nothing here returns AWS text (issues[].message, issues[].resourceIds,
 * an error message, an unrecognised status value): only codes and DevControl's wording.
 *
 * Founder rulings (EKS health truth, Dec 7):
 *   FD-1  a per-cluster `eks` block of stable codes only.
 *   FD-2  CREATING / UPDATING are neutral transitional lifecycle states, kept apart from
 *         the health result: an UPDATING cluster with no issues still passes its check.
 *         Fix round 1 (R2): CREATING with NO health data from AWS is the neutral `creating`
 *         state (health `neutral`), left out of the pass/fail totals and never undetermined;
 *         CREATING WITH health data is judged on it (issues still count). UPDATING with no
 *         health data stays couldn't check (health_missing).
 *   FD-3  a confirmed deleted cluster (DescribeCluster's ResourceNotFoundException) is
 *         neutral and left out of the health counts; DELETING likewise (it was grouped
 *         with NotFound in the question). Ambiguous failures stay couldn't check.
 *   FD-9  an explicit severity per known AWS issue code; an unknown code is the generic
 *         `unrecognized` code, needs attention, with no severity claimed.
 *
 * Two separate axes:
 *   lifecycle  AWS's cluster.status as a code (null when no status was read)
 *   health     passing | needs_attention | couldnt_check | not_found
 * and one derived count (eksCountOf) that every consumer reads: Dashboard counts,
 * Operational Health evidence, Services Intelligence and the legacy status.
 */
import type { DescribeClusterCommandOutput } from '@aws-sdk/client-eks'

export type EksLifecycle = 'creating' | 'active' | 'updating' | 'deleting' | 'failed' | 'pending' | 'not_found'

/**
 * neutral: no verdict and none expected (R2): the cluster is being created and AWS returned no
 * health data yet. Left out of the counts like a deleted cluster; never couldn't check.
 */
export type EksHealthResult = 'passing' | 'needs_attention' | 'couldnt_check' | 'not_found' | 'neutral'

export type EksCouldntCheckReason =
  // the call itself (role-aware on the page: refused has the owner / member fix line, #412)
  | 'describe_refused'
  | 'describe_throttled'
  | 'describe_failed'
  // the answer
  | 'empty_answer'
  | 'status_missing'
  | 'status_unrecognized'
  /** PENDING: a documented AWS status DevControl has no rule for (EKS Anywhere / local clusters). */
  | 'status_unsupported'
  /** No health object, or one without an issues list: never read as "no issues" (E-2). */
  | 'health_missing'

/** AWS's ClusterIssue codes (EKS API Reference, ClusterIssue.code), plus DevControl's generic code. */
export type EksIssueCode =
  | 'AccessDenied'
  | 'ClusterUnreachable'
  | 'ConfigurationConflict'
  | 'Ec2SecurityGroupNotFound'
  | 'Ec2ServiceNotSubscribed'
  | 'Ec2SubnetNotFound'
  | 'IamRoleNotFound'
  | 'InsufficientFreeAddresses'
  | 'InternalFailure'
  | 'KmsGrantRevoked'
  | 'KmsKeyDisabled'
  | 'KmsKeyMarkedForDeletion'
  | 'KmsKeyNotFound'
  | 'Other'
  | 'ResourceLimitExceeded'
  | 'ResourceNotFound'
  | 'StsRegionalEndpointDisabled'
  | 'UnsupportedVersion'
  | 'VpcNotFound'
  /** Any code not in the table below (an AWS addition, or a malformed value): no severity claimed. */
  | 'unrecognized'

/** failing = Failing (legacy critical); null = no severity claimed (the generic needs attention). */
export type EksIssueSeverity = 'failing' | null

/**
 * FD-9: the severity per AWS issue code. Source: the EKS API Reference, ClusterIssue
 * (https://docs.aws.amazon.com/eks/latest/APIReference/API_ClusterIssue.html), which lists
 * these 19 codes as "An issue with your Amazon EKS cluster", and the EKS User Guide's
 * "Cluster health FAQs and error codes with resolution paths"
 * (https://docs.aws.amazon.com/eks/latest/userguide/troubleshooting.html#cluster-health-status),
 * where every listed issue needs the customer to act (update the cluster's configuration,
 * restore a role, key or permission, or delete and recreate the cluster).
 *
 * - Every named code is `failing`: AWS reports a control-plane problem that needs action.
 *   This is the severity every code had before (critical); no code is promoted or demoted
 *   on a guess. AWS documents no severity scale of its own.
 * - `Other` has no documented meaning, so it gets no severity (null): the generic needs
 *   attention, exactly like an unrecognised code.
 *
 * A test pins this table to the installed SDK's ClusterIssueCode, so a code AWS adds is
 * noticed (and, until it is added here, reads as `unrecognized`).
 */
export const EKS_ISSUE_SEVERITY: Readonly<Record<Exclude<EksIssueCode, 'unrecognized'>, EksIssueSeverity>> = {
  AccessDenied: 'failing',
  ClusterUnreachable: 'failing',
  ConfigurationConflict: 'failing',
  Ec2SecurityGroupNotFound: 'failing',
  Ec2ServiceNotSubscribed: 'failing',
  Ec2SubnetNotFound: 'failing',
  IamRoleNotFound: 'failing',
  InsufficientFreeAddresses: 'failing',
  InternalFailure: 'failing',
  KmsGrantRevoked: 'failing',
  KmsKeyDisabled: 'failing',
  KmsKeyMarkedForDeletion: 'failing',
  KmsKeyNotFound: 'failing',
  Other: null,
  ResourceLimitExceeded: 'failing',
  ResourceNotFound: 'failing',
  StsRegionalEndpointDisabled: 'failing',
  UnsupportedVersion: 'failing',
  VpcNotFound: 'failing',
}

export interface EksIssue {
  code: EksIssueCode
  severity: EksIssueSeverity
}

/** The `eks` block on an EKS row of CloudWatchServiceHealth (additive API field). Codes only. */
export interface EksClusterHealthDetail {
  lifecycle: EksLifecycle | null
  health: EksHealthResult
  /** Only when health is needs_attention: failing (any failing code, or FAILED), else needs_attention. */
  severity: 'failing' | 'needs_attention' | null
  /** Only when health is couldnt_check. */
  couldntCheckReason: EksCouldntCheckReason | null
  /** AWS's issue codes, de-duplicated, in the order AWS listed them. Never message or resourceIds. */
  issues: EksIssue[]
  /** The Kubernetes version when it reads as major.minor, else null. */
  version: string | null
}

/**
 * THE neutral list (FD-2, FD-3): every lifecycle that is no verdict by itself. One list,
 * read by every consumer through the helpers below; nothing lists these states again.
 *   excluded: false  transitional; the control-plane health result is the cluster's verdict.
 *   excluded: true   the cluster is gone or going: left out of the health counts (Dashboard,
 *                    systemStatus), Stopped in Operational Health, not running in Services
 *                    Intelligence. Its health result, if any, is kept but never counted.
 *   neutralWithoutHealth: true  (R2) when AWS returned no health data, the cluster is the
 *                    neutral state (health `neutral`, left out of the counts), not couldn't
 *                    check. Only CREATING: health data may not exist yet for a cluster still
 *                    being created. With health data it is judged on it like any other.
 */
export const EKS_NEUTRAL_LIFECYCLES: Readonly<Record<'creating' | 'updating' | 'deleting' | 'not_found', { excluded: boolean; neutralWithoutHealth: boolean }>> = {
  creating: { excluded: false, neutralWithoutHealth: true },
  updating: { excluded: false, neutralWithoutHealth: false },
  deleting: { excluded: true, neutralWithoutHealth: false },
  not_found: { excluded: true, neutralWithoutHealth: false },
}

export type EksNeutralLifecycle = keyof typeof EKS_NEUTRAL_LIFECYCLES

export function isEksNeutralLifecycle(lifecycle: EksLifecycle | null | undefined): lifecycle is EksNeutralLifecycle {
  return typeof lifecycle === 'string' && Object.prototype.hasOwnProperty.call(EKS_NEUTRAL_LIFECYCLES, lifecycle)
}

/** How a cluster counts, for every consumer: one of the health buckets, couldn't check, or left out. */
export type EksCount = 'passing' | 'needs_attention' | 'failing' | 'couldnt_check' | 'excluded'

export function eksCountOf(detail: Pick<EksClusterHealthDetail, 'lifecycle' | 'health' | 'severity'>): EksCount {
  if (isEksNeutralLifecycle(detail.lifecycle) && EKS_NEUTRAL_LIFECYCLES[detail.lifecycle].excluded) return 'excluded'
  if (detail.health === 'not_found' || detail.health === 'neutral') return 'excluded'
  if (detail.health === 'couldnt_check') return 'couldnt_check'
  if (detail.health === 'needs_attention') return detail.severity === 'failing' ? 'failing' : 'needs_attention'
  return 'passing'
}

const LIFECYCLE: Record<string, EksLifecycle> = {
  CREATING: 'creating',
  ACTIVE: 'active',
  UPDATING: 'updating',
  DELETING: 'deleting',
  FAILED: 'failed',
  PENDING: 'pending',
}

const VERSION = /^\d{1,3}\.\d{1,3}$/

const isKnownIssueCode = (code: unknown): code is Exclude<EksIssueCode, 'unrecognized'> =>
  typeof code === 'string' && Object.prototype.hasOwnProperty.call(EKS_ISSUE_SEVERITY, code)

/** AWS's issues as codes: each known code once, every unknown one as one `unrecognized`. */
export function eksIssuesOf(issues: readonly unknown[]): EksIssue[] {
  const seen = new Set<EksIssueCode>()
  const out: EksIssue[] = []
  for (const issue of issues) {
    const raw = (issue as { code?: unknown } | null | undefined)?.code
    const code: EksIssueCode = isKnownIssueCode(raw) ? raw : 'unrecognized'
    if (seen.has(code)) continue
    seen.add(code)
    out.push({ code, severity: code === 'unrecognized' ? null : EKS_ISSUE_SEVERITY[code] })
  }
  return out
}

/** R2: a lifecycle that expects no health data yet (neutralWithoutHealth), with none returned. */
const neutralWithoutHealth = (lifecycle: EksLifecycle, version: string | null): EksClusterHealthDetail => ({
  lifecycle,
  health: 'neutral',
  severity: null,
  couldntCheckReason: null,
  issues: [],
  version,
})

const couldntCheck = (reason: EksCouldntCheckReason, lifecycle: EksLifecycle | null = null, version: string | null = null): EksClusterHealthDetail => ({
  lifecycle,
  health: 'couldnt_check',
  severity: null,
  couldntCheckReason: reason,
  issues: [],
  version,
})

/** A cluster DescribeCluster says doesn't exist (FD-3): neutral, never a failed check. */
export const EKS_NOT_FOUND: Readonly<EksClusterHealthDetail> = Object.freeze({
  lifecycle: 'not_found',
  health: 'not_found',
  severity: null,
  couldntCheckReason: null,
  issues: [],
  version: null,
})

/**
 * Whether DescribeCluster's error says the cluster doesn't exist: only AWS's documented
 * ResourceNotFoundException (EKS API Reference, DescribeCluster, Errors: HTTP 404). Any
 * other error, a bare 404 included, is ambiguous and stays couldn't check (FD-3).
 */
export function isEksClusterNotFoundError(error: unknown): boolean {
  const e = error as { name?: unknown; Code?: unknown; code?: unknown } | null | undefined
  return [e?.name, e?.Code, e?.code].some((name) => name === 'ResourceNotFoundException')
}

/**
 * The detail for a DescribeCluster that threw. `outcome` is the call's recorded outcome
 * (describeFailureOutcome in cloudwatch.service.ts, the same isAccessDeniedError /
 * isThrottlingError helpers #412's region classifier reads).
 */
export function eksDetailForError(error: unknown, outcome: 'access_denied' | 'throttled' | 'query_failed' | string): EksClusterHealthDetail {
  if (isEksClusterNotFoundError(error)) return { ...EKS_NOT_FOUND }
  if (outcome === 'access_denied') return couldntCheck('describe_refused')
  if (outcome === 'throttled') return couldntCheck('describe_throttled')
  return couldntCheck('describe_failed')
}

/** The cluster's state from one DescribeCluster answer. */
export function evaluateEksClusterState(response: Pick<DescribeClusterCommandOutput, 'cluster'> | null | undefined): EksClusterHealthDetail {
  const cluster = response?.cluster
  if (!cluster || typeof cluster !== 'object') return couldntCheck('empty_answer')

  const version = typeof cluster.version === 'string' && VERSION.test(cluster.version) ? cluster.version : null
  const status = cluster.status as unknown
  if (status === undefined || status === null || status === '') return couldntCheck('status_missing', null, version)
  const lifecycle = typeof status === 'string' ? LIFECYCLE[status] : undefined
  if (!lifecycle) return couldntCheck('status_unrecognized', null, version)
  if (lifecycle === 'pending') return couldntCheck('status_unsupported', lifecycle, version)

  const rawIssues = cluster.health?.issues as unknown
  const issues = Array.isArray(rawIssues) ? eksIssuesOf(rawIssues) : null

  // FAILED is a verdict on its own, whatever the health object says.
  if (lifecycle === 'failed') {
    return { lifecycle, health: 'needs_attention', severity: 'failing', couldntCheckReason: null, issues: issues ?? [], version }
  }
  // ACTIVE, and the neutral lifecycles (creating, updating, deleting): the health object decides.
  // With no health data: CREATING is the neutral state (R2); every other one is couldn't check.
  if (issues === null) {
    return isEksNeutralLifecycle(lifecycle) && EKS_NEUTRAL_LIFECYCLES[lifecycle].neutralWithoutHealth
      ? neutralWithoutHealth(lifecycle, version)
      : couldntCheck('health_missing', lifecycle, version)
  }
  if (issues.length === 0) return { lifecycle, health: 'passing', severity: null, couldntCheckReason: null, issues, version }
  const severity = issues.some((i) => i.severity === 'failing') ? 'failing' : 'needs_attention'
  return { lifecycle, health: 'needs_attention', severity, couldntCheckReason: null, issues, version }
}

export type LegacyStatus = 'healthy' | 'degraded' | 'critical' | 'down' | 'unknown'

/**
 * The legacy `status` / `monitored` pair, from eksCountOf. A couldn't-check row is not
 * monitored (no live verdict) but the fleet counts still show it as undetermined
 * (isCouldntCheckRow / fleetHealthOf in cloudwatch.service.ts). An excluded row is not
 * monitored and not counted: discovered only.
 */
export function legacyEksStatusOf(detail: EksClusterHealthDetail): { status: LegacyStatus; monitored: boolean } {
  switch (eksCountOf(detail)) {
    case 'passing':
      return { status: 'healthy', monitored: true }
    case 'needs_attention':
      return { status: 'degraded', monitored: true }
    case 'failing':
      return { status: 'critical', monitored: true }
    case 'couldnt_check':
    case 'excluded':
    default:
      return { status: 'unknown', monitored: false }
  }
}

/** DevControl's wording for the legacy `reason` field (API only; no page renders it). Never AWS text. */
export const EKS_REASON_TEXT = {
  failed: 'EKS cluster is in a failed state',
  issues: 'EKS reported cluster health issues',
  inProgress: (lifecycle: 'creating' | 'updating' | 'deleting') => `EKS cluster is ${lifecycle} (in-progress AWS operation, not a failure)`,
  not_found: 'EKS cluster not found via the EKS API',
  describe_refused: 'The EKS API refused access to this cluster',
  describe_throttled: 'The EKS API throttled the request for this cluster',
  describe_failed: 'Failed to reach the EKS API for this cluster',
  empty_answer: 'The EKS API returned no cluster',
  status_missing: 'The EKS API returned no status for this cluster',
  status_unrecognized: 'Unrecognized EKS cluster status',
  status_unsupported: 'This EKS cluster status is not evaluated',
  health_missing: 'The EKS API returned no health for this cluster',
} as const

export function legacyEksReasonOf(detail: EksClusterHealthDetail): string | null {
  if (detail.health === 'not_found') return EKS_REASON_TEXT.not_found
  if (detail.health === 'couldnt_check') return EKS_REASON_TEXT[detail.couldntCheckReason ?? 'describe_failed']
  if (detail.lifecycle === 'failed') return EKS_REASON_TEXT.failed
  if (detail.health === 'needs_attention') return EKS_REASON_TEXT.issues
  if (detail.lifecycle === 'creating' || detail.lifecycle === 'updating' || detail.lifecycle === 'deleting') return EKS_REASON_TEXT.inProgress(detail.lifecycle)
  return null
}

/**
 * R6 (fix round 1, FD-7): whether an EKS cluster counts in the Dashboard's totals. Only a
 * cluster recorded in the home region (the region every client of the sweep queried) does;
 * one recorded in another region, or with no region, is still described, listed and
 * health-checked, but left out of the Dashboard's counts and counted on its own
 * (healthSummary.eks.outsideHomeRegion). Exactly Operational Health's in-scope rule
 * (observability-states.ts verdictFor: a row whose region isn't the queried one is outside it).
 */
export function isEksCountedOnDashboard(region: string | null | undefined, homeRegion: string): boolean {
  return typeof region === 'string' && region === homeRegion
}

/**
 * Fix round 5 (G2, G3): the lifecycle split behind the neutral counts, one rule for Operational
 * Health's type breakdown and the Dashboard's healthSummary.eks:
 *   creating_no_health_data  CREATING and AWS returned no health data (R2, health `neutral`). A
 *                            creating cluster judged on its health data is NOT this: it is counted
 *                            by its verdict.
 *   being_deleted            DELETING, whatever its health data says (FD-3, excluded).
 *   deleted                  DescribeCluster said the cluster doesn't exist (FD-3, not found).
 *   null                     any other cluster.
 */
export type EksLifecycleSplit = 'creating_no_health_data' | 'being_deleted' | 'deleted'

export function eksLifecycleSplitOf(detail: Pick<EksClusterHealthDetail, 'lifecycle' | 'health'> | null | undefined): EksLifecycleSplit | null {
  if (!detail) return null
  if (detail.lifecycle === 'not_found' || detail.health === 'not_found') return 'deleted'
  if (detail.lifecycle === 'deleting') return 'being_deleted'
  if (detail.lifecycle === 'creating' && detail.health === 'neutral') return 'creating_no_health_data'
  return null
}

/**
 * G3 (c): whether a described cluster still exists: everything except a confirmed deletion
 * (DescribeCluster's ResourceNotFoundException). Creating, deleting, passing, failing and
 * couldn't check all still exist.
 */
export function eksClusterStillExists(detail: Pick<EksClusterHealthDetail, 'lifecycle' | 'health'> | null | undefined): boolean {
  return eksLifecycleSplitOf(detail) !== 'deleted'
}
