/**
 * The CloudWatch log retention rule (C3b, Rule A, "never expire"): the one
 * place its scope, floor, detection and precedence live. Founder rulings:
 * c3-stage-a.md Addenda 1 and 2 (Nov 26) and the C3b plan rulings Q1-Q8
 * (c3b-plan.md, Dec 16).
 *
 * A log group gets a Rule A finding only when ALL of these hold:
 *   - DescribeLogGroups reported its storedBytes, and it is at least the floor
 *     (config/cloudwatch-logs-size.ts, ruling D9: the SAME floor and the same
 *     2^30 conversion as Rule B; below it the group is in the run's existing
 *     below-floor summary line, never a card);
 *   - it is not a Delivery-class group;
 *   - DescribeLogGroups returned no retentionInDays: its logs never expire,
 *     either by its own setting or by an account-level retention policy
 *     (retentionPolicyName names that policy, ruling D7);
 *   - its name fits the finding identity (255 characters; longer names are
 *     skipped and counted, ruling D10);
 *   - AND the unused rule (Rule B) decided this group: it did not flag it (one
 *     card per group, Rule B wins, ruling D8) and it could check it (plan Q1:
 *     when Rule B could not decide, Rule A reports "couldn't check" too).
 * No age gate.
 *
 * No dollar figure, fixed Low severity (rulings D3/D4 and binding condition 1):
 * whether storedBytes is the billed size is not confirmed (gate G-S).
 *
 * CLOUDWATCH_LOGS_RETENTION_RULE is copied verbatim into every finding it
 * produces (metadata.rule). Any change to it must bump `version`: the snapshot
 * test in config/__tests__/c3-rule-identity.test.ts enforces that.
 *
 * Pure data: no AWS calls, no database.
 */
import { BYTES_PER_GB, CLOUDWATCH_LOGS_UNUSED_FLOOR_BYTES } from './cloudwatch-logs-size';
import { CLOUDWATCH_LOGS_UNUSED_RULE, MAX_LOG_GROUP_NAME_LENGTH } from './cloudwatch-logs-unused-rule';

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const inner of Object.values(value as Record<string, unknown>)) deepFreeze(inner);
    Object.freeze(value);
  }
  return value;
}

export const CLOUDWATCH_LOGS_RETENTION_RULE = deepFreeze({
  id: 'cloudwatch_log_retention',
  version: 1,
  listing: { api: 'DescribeLogGroups', page_size: 50, name_pattern_filter: false, linked_accounts: false, region: 'home', shared_with: CLOUDWATCH_LOGS_UNUSED_RULE.id },
  scope: {
    excluded_log_group_classes: ['DELIVERY'],
    max_name_length: MAX_LOG_GROUP_NAME_LENGTH,
    on_longer_name: 'skip_and_count',
    on_missing_stored_bytes: 'couldnt_check',
    age_gate: false,
  },
  floor: {
    stored_bytes_min: CLOUDWATCH_LOGS_UNUSED_FLOOR_BYTES,
    bytes_per_gb: BYTES_PER_GB,
    source: 'DescribeLogGroups.storedBytes',
    below_floor: 'summary_line',
  },
  detection: {
    never_expire_when: 'retentionInDays_absent',
    account_policy_field: 'retentionPolicyName',
  },
  precedence: {
    yields_to: CLOUDWATCH_LOGS_UNUSED_RULE.id,
    on_unused_unknown: 'couldnt_check',
  },
  savings: { dollar_figure: false, reason: 'stored_size_billing_basis_unconfirmed', severity: 'LOW' },
} as const);

export type CloudWatchLogsRetentionRule = typeof CLOUDWATCH_LOGS_RETENTION_RULE;
