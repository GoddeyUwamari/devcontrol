/**
 * The EKS extended-support rule (config/eks-extended-support-rule.ts) applied to
 * what was read from AWS. Pure: no AWS calls, no database, no clock (the caller
 * passes `now`).
 *
 * One cluster goes through, in the rule's order (Stage A §9):
 *   judgeEksCluster   rows 1-3, from DescribeCluster alone: excluded (Outposts
 *                     local, connected, DELETING), couldn't check (identity not
 *                     this scan's, status not ACTIVE, version missing), or a
 *                     candidate with its version and upgrade policy;
 *   judgeEksVersion   rows 4-10, joining the candidate's version to the
 *                     DescribeClusterVersions rows (includeAll, clusterType
 *                     "eks", exact string match): couldn't check, not flagged,
 *                     or flagged.
 * A NotFound on describe (row 2) and a failed describe (row 3) are decided by
 * the detector, which saw the error.
 */
import type { Cluster, ClusterVersionInformation } from '@aws-sdk/client-eks';
import { EKS_EXTENDED_SUPPORT_RULE } from '../config/eks-extended-support-rule';
import { EKS_EXTENDED_SUPPORT_HOURLY_PRICE_SOURCE, eksExtendedSupportHourlyPrice } from '../config/aws-pricing';

// ─── Reasons and counts ─────────────────────────────────────────────────────

export type EksExclusionReason = 'outposts_local' | 'connected' | 'deleting' | 'not_found';

export type EksCouldntCheckReason =
  /** DescribeCluster failed (other than NotFound), or answered without a cluster. */
  | 'describe_failed'
  /** The ARN is missing or malformed, or names another account, region, service or cluster. */
  | 'identity_mismatch'
  /** CREATING, UPDATING (perhaps the upgrade itself), PENDING, FAILED, missing or unrecognised. */
  | 'cluster_status'
  | 'version_missing'
  /** No "eks" row for exactly this version in the includeAll answer. */
  | 'version_not_listed'
  /** More than one "eks" row for this version, and they disagree. */
  | 'version_conflict'
  /** versionStatus missing or not one of the three AWS values (the deprecated `status` is never read). */
  | 'version_status_unrecognised'
  /** A date contradicts the status, or a date is present but not a valid time. */
  | 'dates_contradict_status'
  /** Ruling Q2: billing between end of extended support and AWS's auto-upgrade is undocumented. */
  | 'unsupported_version'
  /** EXTENDED_SUPPORT and no recognised upgrade policy: none is assumed. */
  | 'upgrade_policy_unknown';

export type EksNotFlaggedReason = 'standard_support' | 'upgrade_policy_standard';

/**
 * What one run of the rule decided, by reason, stored on the run's check as
 * `eks_extended_support`. Counts only, never cluster names. Every listed name
 * (de-duplicated) is counted exactly once:
 * evaluated = flagged + not_flagged + couldnt_check + excluded.
 */
export interface EksExtendedSupportCheckCounts {
  evaluated: number;
  flagged: number;
  not_flagged: Record<EksNotFlaggedReason, number>;
  couldnt_check: Record<EksCouldntCheckReason, number>;
  excluded: Record<EksExclusionReason, number>;
}

export function emptyEksExtendedSupportCounts(): EksExtendedSupportCheckCounts {
  return {
    evaluated: 0,
    flagged: 0,
    not_flagged: { standard_support: 0, upgrade_policy_standard: 0 },
    couldnt_check: {
      describe_failed: 0,
      identity_mismatch: 0,
      cluster_status: 0,
      version_missing: 0,
      version_not_listed: 0,
      version_conflict: 0,
      version_status_unrecognised: 0,
      dates_contradict_status: 0,
      unsupported_version: 0,
      upgrade_policy_unknown: 0,
    },
    excluded: { outposts_local: 0, connected: 0, deleting: 0, not_found: 0 },
  };
}

// ─── Cluster (rows 1-3) ─────────────────────────────────────────────────────

/** The parts of an EKS cluster ARN: arn:<partition>:eks:<region>:<account>:cluster/<name>. Null when it isn't one. */
export function parseEksClusterArn(arn: unknown): { partition: string; region: string; accountId: string; name: string } | null {
  if (typeof arn !== 'string') return null;
  const match = /^arn:([a-z-]+):eks:([a-z0-9-]+):(\d{12}):cluster\/(.+)$/.exec(arn);
  if (!match) return null;
  return { partition: match[1], region: match[2], accountId: match[3], name: match[4] };
}

export type EksPolicy = 'EXTENDED' | 'STANDARD' | 'unrecognised';

export interface EksCandidate {
  name: string;
  version: string;
  /** upgradePolicy.supportType: only a second gate, never the status. */
  policy: EksPolicy;
}

export type EksClusterVerdict =
  | { kind: 'excluded'; reason: Exclude<EksExclusionReason, 'not_found'> }
  | { kind: 'couldnt_check'; reason: 'describe_failed' | 'identity_mismatch' | 'cluster_status' | 'version_missing' }
  | { kind: 'candidate'; candidate: EksCandidate };

const present = (value: unknown) => value !== undefined && value !== null;

function policyOf(cluster: Cluster): EksPolicy {
  const supportType = cluster.upgradePolicy?.supportType;
  return supportType === 'EXTENDED' || supportType === 'STANDARD' ? supportType : 'unrecognised';
}

/**
 * Rows 1-3 for one listed name, from its DescribeCluster answer. `scan` is the
 * scan's own region and 12-digit account: the cluster's ARN must name both, the
 * eks service and the listed name, or nothing about it is trusted.
 */
export function judgeEksCluster(cluster: Cluster | undefined, listedName: string, scan: { region: string; accountId: string }): EksClusterVerdict {
  if (!cluster || typeof cluster !== 'object') return { kind: 'couldnt_check', reason: 'describe_failed' };
  const arn = parseEksClusterArn(cluster.arn);
  const identified = !!arn && arn.region === scan.region && arn.accountId === scan.accountId && arn.name === listedName && cluster.name === listedName;
  // 1. Not an EKS cluster in an AWS Region that the surcharge applies to. EKS fix round 4 (F1,
  //    founder ruling Dec 8, Option 5): only a cluster whose identity is verified first (this
  //    scan's account and region, the listed name) is classified as Outposts / connected; such an
  //    exclusion makes the coverage API's extended-support mismatch flag's comparability unknown.
  //    Any other is couldn't check (identity_mismatch), like every cluster whose identity
  //    doesn't match.
  if (present(cluster.outpostConfig) || present(cluster.connectorConfig)) {
    if (!identified) return { kind: 'couldnt_check', reason: 'identity_mismatch' };
    return present(cluster.outpostConfig) ? { kind: 'excluded', reason: 'outposts_local' } : { kind: 'excluded', reason: 'connected' };
  }
  // 2. Going away.
  if (cluster.status === 'DELETING') return { kind: 'excluded', reason: 'deleting' };
  // 3. Identity, status, version.
  if (!identified) return { kind: 'couldnt_check', reason: 'identity_mismatch' };
  if (cluster.status !== EKS_EXTENDED_SUPPORT_RULE.decisions.evaluated_cluster_status) return { kind: 'couldnt_check', reason: 'cluster_status' };
  if (typeof cluster.version !== 'string' || cluster.version.length === 0) return { kind: 'couldnt_check', reason: 'version_missing' };
  return { kind: 'candidate', candidate: { name: listedName, version: cluster.version, policy: policyOf(cluster) } };
}

// ─── Version (rows 4-10) ────────────────────────────────────────────────────

export type EksVersionStatus = 'STANDARD_SUPPORT' | 'EXTENDED_SUPPORT' | 'UNSUPPORTED';
const VERSION_STATUSES: ReadonlySet<string> = new Set<EksVersionStatus>(['STANDARD_SUPPORT', 'EXTENDED_SUPPORT', 'UNSUPPORTED']);

/** The "eks" rows of a DescribeClusterVersions answer, by their exact clusterVersion string. Rows of any other clusterType are ignored. */
export function eksVersionRowsByVersion(rows: readonly ClusterVersionInformation[]): Map<string, ClusterVersionInformation[]> {
  const byVersion = new Map<string, ClusterVersionInformation[]>();
  for (const row of rows) {
    if (!row || row.clusterType !== EKS_EXTENDED_SUPPORT_RULE.version_evidence.cluster_type) continue;
    if (typeof row.clusterVersion !== 'string' || row.clusterVersion.length === 0) continue;
    const list = byVersion.get(row.clusterVersion) ?? [];
    list.push(row);
    byVersion.set(row.clusterVersion, list);
  }
  return byVersion;
}

type DateRead = { kind: 'absent' } | { kind: 'valid'; ms: number } | { kind: 'invalid' };

function readDate(value: unknown): DateRead {
  if (value === undefined || value === null) return { kind: 'absent' };
  if (value instanceof Date && !Number.isNaN(value.getTime())) return { kind: 'valid', ms: value.getTime() };
  return { kind: 'invalid' };
}

const dateKey = (value: unknown): string => {
  const read = readDate(value);
  return read.kind === 'valid' ? String(read.ms) : read.kind;
};

/** Two rows say the same thing: same versionStatus and the same two dates (the deprecated `status` is not compared). */
function sameEvidence(a: ClusterVersionInformation, b: ClusterVersionInformation): boolean {
  return a.versionStatus === b.versionStatus
    && dateKey(a.endOfStandardSupportDate) === dateKey(b.endOfStandardSupportDate)
    && dateKey(a.endOfExtendedSupportDate) === dateKey(b.endOfExtendedSupportDate);
}

/**
 * Whether the row's dates contradict its status at `now` (UTC instants; billing
 * starts at the beginning of the UTC day standard support ends). Extended support
 * is [end of standard, end of extended); standard support is before end of
 * standard. A date that is present but not a valid time is a contradiction. A
 * missing date contradicts nothing.
 */
export function datesContradictStatus(status: EksVersionStatus, row: ClusterVersionInformation, now: Date): boolean {
  const endStandard = readDate(row.endOfStandardSupportDate);
  const endExtended = readDate(row.endOfExtendedSupportDate);
  if (endStandard.kind === 'invalid' || endExtended.kind === 'invalid') return true;
  const t = now.getTime();
  const pastStandard = endStandard.kind === 'valid' && t >= endStandard.ms;
  const beforeStandard = endStandard.kind === 'valid' && t < endStandard.ms;
  const pastExtended = endExtended.kind === 'valid' && t >= endExtended.ms;
  const beforeExtended = endExtended.kind === 'valid' && t < endExtended.ms;
  if (status === 'STANDARD_SUPPORT') return pastStandard || pastExtended;
  if (status === 'EXTENDED_SUPPORT') return beforeStandard || pastExtended;
  return beforeExtended; // UNSUPPORTED while extended support has not ended
}

export type EksVersionVerdict =
  | { kind: 'couldnt_check'; reason: Exclude<EksCouldntCheckReason, 'describe_failed' | 'identity_mismatch' | 'cluster_status' | 'version_missing'> }
  | { kind: 'not_flagged'; reason: EksNotFlaggedReason }
  | { kind: 'flagged'; row: ClusterVersionInformation & { versionStatus: 'EXTENDED_SUPPORT' } };

/** Rows 4-10 for one candidate. `rows` is eksVersionRowsByVersion of a complete includeAll answer. */
export function judgeEksVersion(candidate: EksCandidate, rows: ReadonlyMap<string, readonly ClusterVersionInformation[]>, now: Date): EksVersionVerdict {
  // 4. Exactly this version, one answer.
  const matches = rows.get(candidate.version) ?? [];
  if (matches.length === 0) return { kind: 'couldnt_check', reason: 'version_not_listed' };
  const [row] = matches;
  if (matches.some((other) => !sameEvidence(row, other))) return { kind: 'couldnt_check', reason: 'version_conflict' };
  const status = row.versionStatus;
  if (typeof status !== 'string' || !VERSION_STATUSES.has(status)) return { kind: 'couldnt_check', reason: 'version_status_unrecognised' };
  // 5. Dates agree with the status.
  if (datesContradictStatus(status as EksVersionStatus, row, now)) return { kind: 'couldnt_check', reason: 'dates_contradict_status' };
  // 6.-7.
  if (status === 'UNSUPPORTED') return { kind: 'couldnt_check', reason: 'unsupported_version' };
  if (status === 'STANDARD_SUPPORT') return { kind: 'not_flagged', reason: 'standard_support' };
  // 8.-10. EXTENDED_SUPPORT: the upgrade policy decides whether AWS charges for it.
  if (candidate.policy === 'STANDARD') return { kind: 'not_flagged', reason: 'upgrade_policy_standard' };
  if (candidate.policy !== 'EXTENDED') return { kind: 'couldnt_check', reason: 'upgrade_policy_unknown' };
  return { kind: 'flagged', row: row as ClusterVersionInformation & { versionStatus: 'EXTENDED_SUPPORT' } };
}

// ─── Savings ────────────────────────────────────────────────────────────────

export type EksExtendedSupportSavings =
  | { kind: 'estimate'; monthly: number; pricePerHour: number }
  | { kind: 'none'; note: 'no_price_for_region' };

/** The region's extended-support surcharge x 730 hours, rounded to cents; never another region's price. */
export function eksExtendedSupportSavings(region: string): EksExtendedSupportSavings {
  const pricePerHour = eksExtendedSupportHourlyPrice(region);
  if (pricePerHour === null) return { kind: 'none', note: 'no_price_for_region' };
  return { kind: 'estimate', pricePerHour, monthly: Math.round(pricePerHour * EKS_EXTENDED_SUPPORT_RULE.savings.hours_per_month * 100) / 100 };
}

/** A price as dollars with at least two decimals ($0.50, never $0.5), and every decimal the price has. */
export function usdPerHour(price: number): string {
  const decimals = (String(price).split('.')[1] ?? '').length;
  return `$${price.toFixed(Math.max(2, decimals))}`;
}

/** metadata.savings_basis of an estimate (Stage A §9, ruling Q7): names the account's home region and the hourly price. */
export function eksExtendedSupportSavingsBasis(region: string, pricePerHour: number): string {
  const hours = EKS_EXTENDED_SUPPORT_RULE.savings.hours_per_month;
  return `estimated: the ${region} EKS extended-support hourly list price (${usdPerHour(pricePerHour)}/hour, ${hours} hours) for a cluster whose Kubernetes version AWS lists as in extended support; the standard cluster fee, nodes and upgrade work are not included; not billed cost`;
}

/** The price source stored with an estimate: where the hourly price came from, and its publication date. */
export const EKS_PRICE_EVIDENCE = Object.freeze({
  price_source: EKS_EXTENDED_SUPPORT_HOURLY_PRICE_SOURCE.url,
  price_published: EKS_EXTENDED_SUPPORT_HOURLY_PRICE_SOURCE.published,
});

// ─── Evidence, description ──────────────────────────────────────────────────

const isoOrNull = (value: unknown): string | null => {
  const read = readDate(value);
  return read.kind === 'valid' ? new Date(read.ms).toISOString() : null;
};

function ruleSnapshot(): Record<string, unknown> {
  return JSON.parse(JSON.stringify(EKS_EXTENDED_SUPPORT_RULE)) as Record<string, unknown>;
}

/**
 * The rule identity and evidence stored on a finding: an allow-list (Stage A
 * §9). Never the endpoint, certificate, role ARN, VPC configuration, tags,
 * connector data or the cluster ARN.
 */
export function eksExtendedSupportFindingMetadata(input: {
  region: string;
  candidate: EksCandidate;
  row: ClusterVersionInformation & { versionStatus: 'EXTENDED_SUPPORT' };
  evaluatedAt: Date;
}): Record<string, unknown> {
  return {
    rule_version: EKS_EXTENDED_SUPPORT_RULE.version,
    rule: ruleSnapshot(),
    eks_extended_support: {
      evaluated_at: input.evaluatedAt.toISOString(),
      region: input.region,
      cluster_version: input.candidate.version,
      cluster_type: EKS_EXTENDED_SUPPORT_RULE.version_evidence.cluster_type,
      version_status: input.row.versionStatus,
      end_of_standard_support_date: isoOrNull(input.row.endOfStandardSupportDate),
      end_of_extended_support_date: isoOrNull(input.row.endOfExtendedSupportDate),
      upgrade_policy: input.candidate.policy,
    },
  };
}

const DAY_FORMAT = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });

/**
 * The finding description (Stage A §9, ruling Q7). States what AWS lists, never
 * that AWS is billing the cluster, and never a target version: the dates show
 * when each period ends, and only the dates AWS returned are shown.
 */
export function eksExtendedSupportDescription(version: string, row: ClusterVersionInformation): string {
  const endStandard = isoOrNull(row.endOfStandardSupportDate);
  const endExtended = isoOrNull(row.endOfExtendedSupportDate);
  const dates = [
    ...(endStandard ? [`standard support ended ${DAY_FORMAT.format(new Date(endStandard))}`] : []),
    ...(endExtended ? [`extended support ends ${DAY_FORMAT.format(new Date(endExtended))}`] : []),
  ];
  const period = dates.length > 0 ? ` (${dates.join('; ')})` : '';
  return `Runs Kubernetes ${version}. AWS lists ${version} as in extended support${period}. AWS charges an extra hourly fee for clusters in extended support. The fee stops when the control plane runs a version in standard support.`;
}
