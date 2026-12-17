/**
 * The CloudWatch log retention rule (config/cloudwatch-logs-retention-rule.ts,
 * C3b, Rule A) applied to one listed log group and the unused rule's verdict
 * for the same group. Pure: no AWS calls, no database, no clock (the caller
 * passes `now`). Same shape as the unused evaluation (C3a).
 *
 * One log group goes through, in this order:
 *   1. a reported size below the floor -> below floor (the run's existing
 *      below-floor summary line, never a card; the same shared floor and the
 *      same 2^30 conversion as Rule B, ruling D9);
 *   2. Delivery class -> excluded;
 *   3. retentionInDays returned -> not Rule A (its logs expire);
 *   4. storedBytes missing -> couldn't check;
 *   5. name over 255 characters -> skipped and counted (ruling D10);
 *   6. precedence (ruling D8, plan Q1): the unused rule flagged it -> no Rule A
 *      card (one card per group); the unused rule couldn't decide -> couldn't
 *      check; otherwise (not unused, or too new for the unused rule) -> flagged.
 */
import type { LogGroup } from '@aws-sdk/client-cloudwatch-logs';
import { CLOUDWATCH_LOGS_RETENTION_RULE } from '../config/cloudwatch-logs-retention-rule';
import { MAX_LOG_GROUP_NAME_LENGTH } from '../config/cloudwatch-logs-unused-rule';
import {
  CLOUDWATCH_LOGS_UNUSED_FLOOR_BYTES,
  CLOUDWATCH_LOGS_UNUSED_FLOOR_GB,
  formatStoredGb,
  isStoredBytes,
  meetsStoredSizeFloor,
} from '../config/cloudwatch-logs-size';
import { neverExpires } from './cloudwatch-logs-unused-evaluation';

// ─── The unused rule's verdict, as Rule A needs it ─────────────────────────────

/**
 * What the unused rule (Rule B) decided for one group, reduced to what
 * precedence needs. `couldnt_check` covers every Rule B reason that is not a
 * decision (no creation time, a failed or partial metric read, no streams, a
 * stream without both times, a failed stream read).
 */
export type UnusedRuleOutcome =
  | 'flagged'
  | 'not_unused'
  | 'too_new'
  | 'couldnt_check'
  | 'below_floor'
  | 'delivery_class'
  | 'name_too_long';

// ─── Counts ─────────────────────────────────────────────────────────────────

/**
 * What one run of the rule decided, stored on the run's check as
 * `cloudwatch_logs_retention`. Counts and sizes only, never log group or
 * policy names. Every listed log group with a name is counted exactly once:
 * evaluated = flagged + below_floor.count + not_flagged + yielded +
 * couldnt_check + excluded + skipped (each summed over its reasons).
 * `flagged_account_policy` is the part of `flagged` kept forever by an
 * account-level retention policy. `name_too_long_not_in_unused` is the part of
 * `skipped.name_too_long` the unused rule did not already count as
 * name_too_long (plan Q3: the Summary line counts each group once).
 */
export interface CloudWatchLogsRetentionCheckCounts {
  evaluated: number;
  flagged: number;
  flagged_account_policy: number;
  below_floor: { count: number; stored_bytes: number; floor_bytes: number; floor_gb: string };
  not_flagged: { retention_set: number };
  yielded: { unused: number };
  couldnt_check: { no_stored_bytes: number; unused_unknown: number };
  excluded: { delivery_class: number };
  skipped: { name_too_long: number };
  name_too_long_not_in_unused: number;
}

export function emptyCloudWatchLogsRetentionCounts(): CloudWatchLogsRetentionCheckCounts {
  return {
    evaluated: 0,
    flagged: 0,
    flagged_account_policy: 0,
    below_floor: { count: 0, stored_bytes: 0, floor_bytes: CLOUDWATCH_LOGS_UNUSED_FLOOR_BYTES, floor_gb: CLOUDWATCH_LOGS_UNUSED_FLOOR_GB },
    not_flagged: { retention_set: 0 },
    yielded: { unused: 0 },
    couldnt_check: { no_stored_bytes: 0, unused_unknown: 0 },
    excluded: { delivery_class: 0 },
    skipped: { name_too_long: 0 },
    name_too_long_not_in_unused: 0,
  };
}

// ─── The verdict ────────────────────────────────────────────────────────────

export type LogGroupRetentionVerdict =
  | { kind: 'below_floor'; storedBytes: number }
  | { kind: 'excluded'; reason: 'delivery_class' }
  | { kind: 'not_flagged'; reason: 'retention_set' }
  | { kind: 'couldnt_check'; reason: 'no_stored_bytes' | 'unused_unknown' }
  | { kind: 'skipped'; reason: 'name_too_long' }
  | { kind: 'yielded'; to: 'unused' }
  | { kind: 'flagged'; storedBytes: number; retentionPolicyName: string | null; unusedCheck: 'not_unused' | 'too_new' };

const EXCLUDED_CLASSES: ReadonlySet<string> = new Set(CLOUDWATCH_LOGS_RETENTION_RULE.scope.excluded_log_group_classes);

/** The account-level retention policy keeping the group's logs, when DescribeLogGroups names one (ruling D7). */
export function accountRetentionPolicyName(group: LogGroup): string | null {
  const name = group.retentionPolicyName;
  return typeof name === 'string' && name.trim() !== '' ? name : null;
}

export function judgeLogGroupRetention(group: LogGroup & { logGroupName: string }, unused: UnusedRuleOutcome): LogGroupRetentionVerdict {
  if (isStoredBytes(group.storedBytes) && !meetsStoredSizeFloor(group.storedBytes)) return { kind: 'below_floor', storedBytes: group.storedBytes };
  if (typeof group.logGroupClass === 'string' && EXCLUDED_CLASSES.has(group.logGroupClass)) return { kind: 'excluded', reason: 'delivery_class' };
  if (!neverExpires(group)) return { kind: 'not_flagged', reason: 'retention_set' };
  if (!isStoredBytes(group.storedBytes)) return { kind: 'couldnt_check', reason: 'no_stored_bytes' };
  if (group.logGroupName.length > MAX_LOG_GROUP_NAME_LENGTH) return { kind: 'skipped', reason: 'name_too_long' };
  // Precedence (ruling D8, plan Q1): Rule B wins; Rule B undecided -> Rule A undecided too.
  if (unused === 'flagged') return { kind: 'yielded', to: 'unused' };
  if (unused === 'not_unused' || unused === 'too_new') {
    return { kind: 'flagged', storedBytes: group.storedBytes, retentionPolicyName: accountRetentionPolicyName(group), unusedCheck: unused };
  }
  return { kind: 'couldnt_check', reason: 'unused_unknown' };
}

// ─── Description, evidence ──────────────────────────────────────────────────

/**
 * The finding description: the approved copy (c3b-plan.md §9 S2/S3, with the
 * founder's Dec 16 replacement of the last clause), with the size from the
 * shared conversion and its AWS source named. No dollar amount, ever (binding
 * condition 1).
 */
export function logGroupRetentionDescription(input: { storedBytes: number; retentionPolicyName: string | null }): string {
  const gb = formatStoredGb(input.storedBytes);
  if (input.retentionPolicyName !== null) {
    // S3 (account-level retention policy, ruling D7).
    return (
      `This log group's logs are kept forever by the account-level retention policy "${input.retentionPolicyName}", which overrides the log group's own setting. ` +
      `AWS reports that it stores ${gb} GB, which grows as new logs arrive. ` +
      "DevControl can't tell how long you need to keep these logs. " +
      "If you don't need them indefinitely, change that policy to keep less: older log events become eligible for deletion, which can reduce storage charges. " +
      'That policy can also apply to other log groups.'
    );
  }
  // S2 (the log group's own setting).
  return (
    `This log group keeps its logs forever, and AWS reports that it stores ${gb} GB, which grows as new logs arrive. ` +
    "DevControl can't tell how long you need to keep these logs. " +
    "If you don't need them indefinitely, set a retention period that meets your requirements: older log events become eligible for deletion, which can reduce storage charges."
  );
}

function ruleSnapshot(): Record<string, unknown> {
  return JSON.parse(JSON.stringify(CLOUDWATCH_LOGS_RETENTION_RULE)) as Record<string, unknown>;
}

/** The rule identity and evidence stored on a log retention finding. */
export function logGroupRetentionFindingMetadata(input: {
  group: LogGroup;
  storedBytes: number;
  retentionPolicyName: string | null;
  unusedCheck: 'not_unused' | 'too_new';
  evaluatedAt: Date;
}): Record<string, unknown> {
  const group = input.group;
  const created = group.creationTime;
  return {
    rule_version: CLOUDWATCH_LOGS_RETENTION_RULE.version,
    rule: ruleSnapshot(),
    cloudwatch_logs_no_retention: {
      evaluated_at: input.evaluatedAt.toISOString(),
      stored_bytes: input.storedBytes,
      stored_gb: formatStoredGb(input.storedBytes),
      stored_bytes_source: CLOUDWATCH_LOGS_RETENTION_RULE.floor.source,
      floor_bytes: CLOUDWATCH_LOGS_UNUSED_FLOOR_BYTES,
      never_expire: true,
      retention_policy_name: input.retentionPolicyName,
      creation_time: typeof created === 'number' && Number.isFinite(created) ? new Date(created).toISOString() : null,
      log_group_class: group.logGroupClass ?? null,
      deletion_protection: typeof group.deletionProtectionEnabled === 'boolean' ? group.deletionProtectionEnabled : null,
      unused_check: input.unusedCheck,
    },
  };
}
