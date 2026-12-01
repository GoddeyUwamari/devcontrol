/**
 * The EKS extended-support rule: the one place its evidence, decision order and
 * savings basis live (Stage A: review-logs/ecs-eks/eks-extended-support-stage-a.md
 * §3, §9, §11, §12; founder rulings Q1-Q8 and G-E1, 2026-11-30).
 *
 * AWS publishes a support status per Kubernetes VERSION, not per cluster ("The
 * Support Period cannot be retrieved with the AWS API or CLI"). So a cluster's
 * status is an exact join:
 *   - the cluster's `version` (DescribeCluster), and
 *   - that version's `versionStatus` from DescribeClusterVersions, read with
 *     includeAll (so UNSUPPORTED versions are in the answer: G-E1), in the same
 *     region and scan, keeping only rows whose clusterType is "eks" (G-E1: the
 *     only value AWS returns today).
 * The join is string equality ("1.3" is never "1.30"). The deprecated `status`
 * field of a version row is never read. Its dates are a consistency check only:
 * a contradiction with the status is "couldn't check", never a finding.
 *
 * The cluster's upgrade policy (`upgradePolicy.supportType`) is a second gate,
 * never the status: EXTENDED_SUPPORT with policy STANDARD is no finding (AWS: no
 * extended-support charge, ruling Q1); a missing or unknown policy is "couldn't
 * check" (AWS pages disagree on the default, so none is assumed).
 *
 * Decision order, the first match wins (Stage A §9):
 *   1. outpostConfig or connectorConfig present -> excluded (outposts_local / connected);
 *   2. status DELETING, or the cluster is gone between list and describe -> excluded;
 *   3. describe failed; ARN missing or not this scan's account/region/name; status
 *      not ACTIVE; version missing -> couldn't check;
 *   4. no "eks" row for exactly this version, conflicting rows, or a missing or
 *      unrecognised versionStatus -> couldn't check;
 *   5. dates contradict the status -> couldn't check;
 *   6. UNSUPPORTED -> couldn't check (ruling Q2; billing there is undocumented);
 *   7. STANDARD_SUPPORT -> no finding;
 *   8. EXTENDED_SUPPORT, policy STANDARD -> no finding (ruling Q1);
 *   9. EXTENDED_SUPPORT, policy missing or unrecognised -> couldn't check;
 *  10. EXTENDED_SUPPORT, policy EXTENDED, status ACTIVE -> finding.
 *
 * Savings (ruling Q5): an estimate, the region's extended-support surcharge
 * (its own AWS price-list SKU, config/aws-pricing.ts) x 730 hours. The standard
 * cluster fee, nodes and upgrade work are not included. A region with no price:
 * no dollar figure and a fixed Low severity. Otherwise severity is the shared
 * calculateSeverity (ruling Q4).
 *
 * Home region only (HOME_REGION_SCOPED_ISSUES); an EKS cluster in another region
 * is not checked.
 *
 * EKS_EXTENDED_SUPPORT_RULE is copied verbatim into every finding it produces
 * (metadata.rule). Any change to it must bump `version`: the snapshot test in
 * config/__tests__/eks-extended-support-rule-identity.test.ts enforces that.
 *
 * Pure data: no AWS calls, no database.
 */

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const inner of Object.values(value as Record<string, unknown>)) deepFreeze(inner);
    Object.freeze(value);
  }
  return value;
}

/** The resource type its findings are stored under (its rule's service; joins to Services by cluster name, ruling Q3). */
export const EKS_RESOURCE_TYPE = 'EKS';

export const EKS_EXTENDED_SUPPORT_RULE = deepFreeze({
  id: 'eks_extended_support',
  version: 1,
  scope: { region: 'home', listing: 'eks:ListClusters', describe: 'eks:DescribeCluster' },
  version_evidence: {
    source: 'eks:DescribeClusterVersions',
    include_all: true,
    cluster_type: 'eks',
    status_field: 'versionStatus',
    deprecated_status_field: 'never_read',
    join: 'exact_version_string',
    on_missing_or_conflicting_row: 'couldnt_check',
  },
  dates: { role: 'consistency_check_only', clock: 'utc_instant', extended_period: 'end_of_standard <= now < end_of_extended', on_contradiction: 'couldnt_check' },
  decisions: {
    excluded: ['outposts_local', 'connected', 'deleting', 'not_found'],
    evaluated_cluster_status: 'ACTIVE',
    flagged: { version_status: 'EXTENDED_SUPPORT', upgrade_policy: 'EXTENDED' },
    not_flagged: { version_status: 'STANDARD_SUPPORT', upgrade_policy_standard: 'STANDARD' },
    unsupported: 'couldnt_check',
    upgrade_policy_missing_or_unrecognised: 'couldnt_check',
  },
  savings: {
    basis: 'estimate',
    price: 'regional_eks_extended_support_hourly',
    hours_per_month: 730,
    missing_price: 'no_estimate',
    excludes: ['standard_cluster_fee', 'nodes', 'upgrade_work'],
  },
} as const);

export type EksExtendedSupportRule = typeof EKS_EXTENDED_SUPPORT_RULE;
