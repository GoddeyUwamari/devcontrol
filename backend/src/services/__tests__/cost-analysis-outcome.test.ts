import { addReconcileCounts, EMPTY_RECONCILE_COUNTS, summarizeDetectors } from '../cost-analysis-outcome';
import { getOptimizationRules, ISSUE_EBS_OLD_SNAPSHOT, ISSUE_EC2_RESERVED_INSTANCE_OPPORTUNITY, ISSUE_RDS_IDLE_INSTANCE, ISSUE_RDS_OVERSIZED_INSTANCE } from '../../config/optimization-rules';
import { emptyRdsIdleCounts } from '../rds-idle-evaluation';
import { emptyOldSnapshotCounts } from '../ebs-old-snapshot-evaluation';
import { emptyNatIdleCounts } from '../nat-gateway-idle-evaluation';
import { ISSUE_NAT_GATEWAY_IDLE } from '../../config/optimization-rules';
import { ISSUE_EKS_EXTENDED_SUPPORT } from '../../config/optimization-rules';
import { emptyEksExtendedSupportCounts } from '../eks-extended-support-evaluation';
import { ISSUE_CLOUDWATCH_LOG_GROUP_NO_RETENTION } from '../../config/optimization-rules';
import { emptyCloudWatchLogsRetentionCounts } from '../cloudwatch-logs-retention-evaluation';
import type { DetectorObservation } from '../cost-optimization.service';
import type { CreateRecommendationRequest } from '../../types';

const finding = { resource_id: 'i-1234567890abcdef0', resource_type: 'EC2', potential_savings: 1, severity: 'LOW' } as CreateRecommendationRequest;
const retiredRds: DetectorObservation = { issue: ISSUE_RDS_OVERSIZED_INSTANCE, success: true, recommendations: [] };
const ok = (issue: string, recommendations: CreateRecommendationRequest[] = [], unknownResourceIds?: string[]): DetectorObservation => ({ issue, success: true, recommendations, unknownResourceIds });
const bad = (issue: string): DetectorObservation => ({ issue, success: false, recommendations: [] });

describe('summarizeDetectors', () => {
  it('completed: every detector completed', () => {
    const summary = summarizeDetectors([ok('Idle Instance'), retiredRds], true, []);
    expect(summary.state).toBe('completed');
    expect(summary.failedDetectorCount).toBe(0);
  });

  it('partial: some detectors failed', () => {
    const summary = summarizeDetectors([ok('Idle Instance'), bad('Unused Elastic IP'), retiredRds], true, []);
    expect(summary.state).toBe('partial');
    expect(summary.failedDetectorCount).toBe(1);
  });

  it('failed: every real detector failed, although the retired RDS observation reports success', () => {
    const summary = summarizeDetectors([bad('Idle Instance'), bad('Unused Elastic IP'), retiredRds], false, []);
    expect(summary.state).toBe('failed');
    expect(summary.failedDetectorCount).toBe(3);
  });

  it('failed: nothing reported at all', () => {
    expect(summarizeDetectors([], false, []).state).toBe('failed');
  });

  it('never lists the retired RDS category as a check', () => {
    const { checks } = summarizeDetectors([ok('Idle Instance'), retiredRds], true, []);
    expect(checks.map((c) => c.issue)).toEqual(['Idle Instance', ISSUE_EC2_RESERVED_INSTANCE_OPPORTUNITY]);
  });

  it('unknown resources are counted and do not make a run partial', () => {
    const summary = summarizeDetectors([ok('Idle Instance', [], ['i-1234567890abcdef0', 'i-0123456789abcdef0'])], true, []);
    expect(summary.state).toBe('completed');
    expect(summary.unknownResourceCount).toBe(2);
  });

  it('a failed detector reports nothing detected', () => {
    const { checks } = summarizeDetectors([bad('Idle Instance')], true, [finding]);
    expect(checks[0]).toMatchObject({ outcome: 'failed', detected: 0 });
    expect(checks[1]).toMatchObject({ outcome: 'complete', detected: 1 });
  });

  it('names each check by its registry rule, and holds nothing but the agreed fields', () => {
    const { checks } = summarizeDetectors([ok('Idle Instance', [finding])], true, []);
    expect(checks[0].rule_id).toBe('ec2_idle');
    expect(Object.keys(checks[0]).sort()).toEqual(['detected', 'issue', 'outcome', 'rule_id', 'unknown']);
    expect(JSON.stringify(checks)).not.toContain(finding.resource_id);
  });

  it('FP PR 2b (FP2b-Q21): the low-activity check adds its counts by reason -- counts only, no resource IDs', () => {
    const lowActivity = {
      evaluated: 4, low_activity: 1,
      not_low_activity: { cpu_peak: 1, network: 0, load_balancer: 1, auto_scaling: 0 },
      couldnt_check: { too_new_or_restarted: 1, cloudwatch_failed: 0, cloudwatch_incomplete: 0, topology_unreadable: 0 },
    };
    const { checks } = summarizeDetectors([{ ...ok('Idle Instance', [finding], ['i-0123456789abcdef0']), lowActivity }], true, []);
    expect(checks[0]).toEqual({ rule_id: 'ec2_idle', issue: 'Idle Instance', outcome: 'complete', detected: 1, unknown: 1, low_activity: lowActivity });
    expect(JSON.stringify(checks)).not.toContain('i-0123456789abcdef0');
    expect(JSON.stringify(checks)).not.toContain(finding.resource_id);
  });

  it('a failed low-activity check records no counts (they would describe no complete answer)', () => {
    const lowActivity = { evaluated: 0, low_activity: 0, not_low_activity: { cpu_peak: 0, network: 0, load_balancer: 0, auto_scaling: 0 }, couldnt_check: { too_new_or_restarted: 0, cloudwatch_failed: 0, cloudwatch_incomplete: 0, topology_unreadable: 0 } };
    const { checks } = summarizeDetectors([{ ...bad('Idle Instance'), lowActivity }], true, []);
    expect(checks[0]).not.toHaveProperty('low_activity');
  });

  it('C1 review S-1: the idle RDS and old snapshot checks add their counts by reason -- counts only, no resource IDs', () => {
    const rdsIdle = emptyRdsIdleCounts();
    Object.assign(rdsIdle, { evaluated: 3, flagged: 1 });
    rdsIdle.couldnt_check.cloudwatch_failed = 1;
    rdsIdle.excluded.aurora = 1;
    const oldSnapshots = emptyOldSnapshotCounts();
    Object.assign(oldSnapshots, { evaluated: 4, flagged: 1 });
    oldSnapshots.not_flagged.too_recent = 1;
    oldSnapshots.excluded.locked = 1;
    oldSnapshots.excluded.ami = 1;
    const { checks } = summarizeDetectors([
      { ...ok(ISSUE_RDS_IDLE_INSTANCE, [], ['placeholder-db-1']), rdsIdle },
      { ...ok(ISSUE_EBS_OLD_SNAPSHOT, [], []), oldSnapshots },
    ], true, []);
    expect(checks[0]).toEqual({ rule_id: 'rds_idle', issue: ISSUE_RDS_IDLE_INSTANCE, outcome: 'complete', detected: 0, unknown: 1, rds_idle: rdsIdle });
    expect(checks[1]).toEqual({ rule_id: 'ebs_old_snapshots', issue: ISSUE_EBS_OLD_SNAPSHOT, outcome: 'complete', detected: 0, unknown: 0, old_snapshots: oldSnapshots });
    expect(JSON.stringify(checks)).not.toContain('placeholder-db-1');
    // Every reason Stage A §6 names is a key, even at zero.
    expect(Object.keys(rdsIdle.excluded).sort()).toEqual(['aurora', 'db_cluster_member', 'rds_custom', 'read_replica', 'read_replica_source', 'stopped']);
    expect(Object.keys(oldSnapshots.excluded).sort()).toEqual(['ami', 'aws_backup', 'dlm', 'locked']);
  });

  it('a failed idle RDS or old snapshot check records no counts', () => {
    const { checks } = summarizeDetectors([
      { ...bad(ISSUE_RDS_IDLE_INSTANCE), rdsIdle: emptyRdsIdleCounts() },
      { ...bad(ISSUE_EBS_OLD_SNAPSHOT), oldSnapshots: emptyOldSnapshotCounts() },
    ], true, []);
    expect(checks[0]).not.toHaveProperty('rds_idle');
    expect(checks[1]).not.toHaveProperty('old_snapshots');
  });

  it('C2: the idle NAT gateway check adds its counts by reason -- counts only, no gateway IDs', () => {
    const natIdle = emptyNatIdleCounts();
    Object.assign(natIdle, { evaluated: 5, flagged: 1 });
    natIdle.not_flagged.packets_from_destination = 1;
    natIdle.couldnt_check.cloudwatch_incomplete = 1;
    natIdle.couldnt_check.routes_unreadable = 1;
    natIdle.excluded.regional = 1;
    const { checks } = summarizeDetectors([{ ...ok(ISSUE_NAT_GATEWAY_IDLE, [], ['nat-placeholder-1', 'nat-placeholder-2']), natIdle }], true, []);
    expect(checks[0]).toEqual({ rule_id: 'nat_gateway_idle', issue: ISSUE_NAT_GATEWAY_IDLE, outcome: 'complete', detected: 0, unknown: 2, nat_idle: natIdle });
    expect(JSON.stringify(checks)).not.toContain('nat-placeholder');
    // Every reason Stage A §5.2 names is a key, even at zero (plus unrecognised, which fails safe).
    expect(Object.keys(natIdle.not_flagged).sort()).toEqual(['active_connections', 'bytes_from_destination', 'bytes_from_source', 'packets_from_destination', 'packets_from_source']);
    expect(Object.keys(natIdle.couldnt_check).sort()).toEqual(['cloudwatch_failed', 'cloudwatch_incomplete', 'pending', 'routes_unreadable', 'too_new', 'unrecognised']);
    expect(Object.keys(natIdle.excluded).sort()).toEqual(['deleted', 'deleting', 'failed', 'regional']);
  });

  it('a failed idle NAT gateway check records no counts', () => {
    const { checks } = summarizeDetectors([{ ...bad(ISSUE_NAT_GATEWAY_IDLE), natIdle: emptyNatIdleCounts() }], true, []);
    expect(checks[0]).not.toHaveProperty('nat_idle');
  });

  it('EKS extended support adds its counts by reason -- counts only, no cluster names; a failed check records none', () => {
    const counts = emptyEksExtendedSupportCounts();
    Object.assign(counts, { evaluated: 4, flagged: 1 });
    counts.not_flagged.upgrade_policy_standard = 1;
    counts.couldnt_check.unsupported_version = 1;
    counts.excluded.outposts_local = 1;
    const { checks } = summarizeDetectors([{ ...ok(ISSUE_EKS_EXTENDED_SUPPORT, [], ['cluster-placeholder-1']), eksExtendedSupport: counts }], true, []);
    expect(checks[0]).toEqual({ rule_id: 'eks_extended_support', issue: ISSUE_EKS_EXTENDED_SUPPORT, outcome: 'complete', detected: 0, unknown: 1, eks_extended_support: counts });
    expect(JSON.stringify(checks)).not.toContain('cluster-placeholder');
    expect(Object.keys(counts.not_flagged).sort()).toEqual(['standard_support', 'upgrade_policy_standard']);
    expect(Object.keys(counts.couldnt_check).sort()).toEqual([
      'cluster_status', 'dates_contradict_status', 'describe_failed', 'identity_mismatch', 'unsupported_version',
      'upgrade_policy_unknown', 'version_conflict', 'version_missing', 'version_not_listed', 'version_status_unrecognised',
    ]);
    expect(Object.keys(counts.excluded).sort()).toEqual(['connected', 'deleting', 'not_found', 'outposts_local']);
    const failed = summarizeDetectors([{ ...bad(ISSUE_EKS_EXTENDED_SUPPORT), eksExtendedSupport: emptyEksExtendedSupportCounts() }], true, []);
    expect(failed.checks[0]).not.toHaveProperty('eks_extended_support');
  });

  it('C3b: the log retention check adds its counts (no names) and counts only the unknown groups no other check counts', () => {
    const counts = emptyCloudWatchLogsRetentionCounts();
    Object.assign(counts, { evaluated: 3, flagged: 1 });
    counts.couldnt_check.unused_unknown = 1;
    counts.skipped.name_too_long = 1;
    const observation: DetectorObservation = { ...ok(ISSUE_CLOUDWATCH_LOG_GROUP_NO_RETENTION, [], ['/placeholder/a', '/placeholder/b']), runUnknownCount: 1, cloudwatchLogsRetention: counts };
    const summary = summarizeDetectors([observation], true, []);
    expect(summary.checks[0]).toEqual({ rule_id: 'cloudwatch_log_retention', issue: ISSUE_CLOUDWATCH_LOG_GROUP_NO_RETENTION, outcome: 'complete', detected: 0, unknown: 1, cloudwatch_logs_retention: counts });
    expect(summary.unknownResourceCount).toBe(1);
    expect(JSON.stringify(summary.checks)).not.toContain('placeholder');
    // runUnknownCount absent: every unknown ID counts (every other check, unchanged).
    expect(summarizeDetectors([ok(ISSUE_CLOUDWATCH_LOG_GROUP_NO_RETENTION, [], ['/placeholder/a', '/placeholder/b'])], true, []).checks[0].unknown).toBe(2);
    const failed = summarizeDetectors([{ ...bad(ISSUE_CLOUDWATCH_LOG_GROUP_NO_RETENTION), cloudwatchLogsRetention: counts }], true, []);
    expect(failed.checks[0]).not.toHaveProperty('cloudwatch_logs_retention');
  });

  it('every implemented rule can be named by a check', () => {
    const implemented = getOptimizationRules().filter((rule) => rule.status === 'implemented');
    expect(implemented).toHaveLength(15);
    for (const rule of implemented) expect(rule.issue).toEqual(expect.any(String));
  });
});

describe('addReconcileCounts', () => {
  it('adds every field', () => {
    const one = { detected: 1, new: 1, refreshed: 1, suppressedResolved: 1, suppressedDismissed: 1, duplicate: 1, persisted: 1 };
    expect(addReconcileCounts(one, one)).toEqual({ detected: 2, new: 2, refreshed: 2, suppressedResolved: 2, suppressedDismissed: 2, duplicate: 2, persisted: 2 });
    expect(addReconcileCounts(one, EMPTY_RECONCILE_COUNTS)).toEqual(one);
  });
});
