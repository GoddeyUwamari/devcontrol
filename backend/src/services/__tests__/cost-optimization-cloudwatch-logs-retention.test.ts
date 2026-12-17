/**
 * C3b: the CloudWatch log retention rule (Rule A, "never expire";
 * config/cloudwatch-logs-retention-rule.ts, cloudwatch-logs-retention-evaluation.ts),
 * judged by detectLogGroups from the unused check's own DescribeLogGroups
 * listing and its per-group verdicts. Fake DescribeLogGroups, DescribeLogStreams
 * and GetMetricData answers; no network. Every name is an invented placeholder
 * and every size a synthetic figure (the repo is public).
 *
 * Covers: the finding and its evidence; the account-level policy variant (ruling
 * D7); precedence (ruling D8: one card per group, Rule B wins; plan Q1: Rule B
 * undecided -> Rule A couldn't check); the floor at exactly 38,347,922,286 bytes
 * and +/-1 through the shared helper (ruling D9); the below-floor summary counts
 * (the same as Rule B's); dedup; fixed Low at any size; no dollar figure anywhere
 * (binding condition 1); listing failures fail both checks with the same class;
 * Rule A makes no AWS call of its own; Delivery class; names over 255 characters
 * (ruling D10) and the once-only long-name count (plan Q3); the run's once-only
 * couldn't-check count (plan Q2); the counts invariant; home-region wiring.
 */
import type { DescribeLogGroupsCommandInput, DescribeLogStreamsCommandInput } from '@aws-sdk/client-cloudwatch-logs';
import type { GetMetricDataCommandInput } from '@aws-sdk/client-cloudwatch';
import costOptimizationService, { type DetectorObservation } from '../cost-optimization.service';
import { AWSClientFactory, type AWSClients } from '../aws-client-factory.service';
import { OptimizationRuleConfigService } from '../optimization-rule-config.service';
import { logGroupUnusedWindow, type CloudWatchLogsUnusedCheckCounts } from '../cloudwatch-logs-unused-evaluation';
import { logGroupRetentionDescription, type CloudWatchLogsRetentionCheckCounts } from '../cloudwatch-logs-retention-evaluation';
import { CLOUDWATCH_LOGS_RETENTION_RULE } from '../../config/cloudwatch-logs-retention-rule';
import { CLOUDWATCH_LOGS_UNUSED_RULE } from '../../config/cloudwatch-logs-unused-rule';
import { BYTES_PER_GB, CLOUDWATCH_LOGS_UNUSED_FLOOR_BYTES } from '../../config/cloudwatch-logs-size';
import {
  ISSUE_CLOUDWATCH_LOG_GROUP_NO_RETENTION,
  ISSUE_CLOUDWATCH_LOG_GROUP_UNUSED,
  OPTIMIZATION_RULES,
} from '../../config/optimization-rules';
import { HOME_REGION_SCOPED_ISSUE_LIST } from '../../repositories/cost-recommendations.repository';
import { aggregateEstimatedSavings, classifySavingsBasis, countSavingsFindings, savingsFigure, type SavingsRecommendation } from '../estimated-savings';
import { isIdleEstimate, isIdleOrUnusedIssue } from '../ai/evidence/providers/cost';
import { weeklyFacts } from '../weekly-brief/facts';
import { attentionItems, composeWeeklyBrief, tiles } from '../weekly-brief/rules';
import { available, connectedEvidence, FIXTURE_ORG_NAME, NONE_OPEN, NONE_STILL_DETECTED, SOURCES } from '../../jobs/__tests__/weekly-email-fixtures';
import { summarizeDetectors } from '../cost-analysis-outcome';
import { fakeClient, accessDenied } from './helpers/low-activity-aws';

interface SentCommand<Input> {
  constructor: { name: string };
  input: Input;
}
type LogsCommand = SentCommand<Partial<DescribeLogGroupsCommandInput & DescribeLogStreamsCommandInput>>;
type MetricsCommand = SentCommand<GetMetricDataCommandInput>;

interface IssueView {
  resourceId: string;
  resourceName: string;
  resourceType: string;
  issue: string;
  description: string;
  potentialSavings: number;
  severity: string;
  awsRegion: string;
  metadata: Record<string, unknown> & { cloudwatch_logs_no_retention?: Record<string, unknown> };
}
interface DetectorResultView {
  success: boolean;
  issues: IssueView[];
  unknownResourceIds?: string[];
  endActiveForUnknown?: boolean;
  failureReason?: string;
  runUnknownCount?: number;
  cloudwatchLogsUnused?: CloudWatchLogsUnusedCheckCounts;
  cloudwatchLogsRetention?: CloudWatchLogsRetentionCheckCounts;
  logGroupRetention?: DetectorResultView;
}
type FakeLogs = ReturnType<typeof fakeLogs>;
type FakeMetrics = ReturnType<typeof fakeCloudWatch>;
interface DetectorClients {
  cloudWatchLogs?: FakeLogs;
  cloudWatch: FakeMetrics;
}

const service = costOptimizationService as unknown as {
  detectLogGroups(clients: DetectorClients, region: string, now?: Date): Promise<{ unused: DetectorResultView; retention: DetectorResultView }>;
  detectUnusedLogGroups(clients: DetectorClients, region: string, now?: Date): Promise<DetectorResultView>;
};
const otherDetectors = costOptimizationService as unknown as Record<string, (...args: never[]) => Promise<unknown>>;

const DAY = 24 * 3_600_000;
const NOW = new Date('2026-12-16T12:00:00.000Z');
const WINDOW = logGroupUnusedWindow(NOW);
const OLD = WINDOW.start.getTime() - 30 * DAY;
const RECENT_CREATION = NOW.getTime() - 10 * DAY;
const BEFORE = WINDOW.start.getTime() - 5 * DAY;
const FLOOR = CLOUDWATCH_LOGS_UNUSED_FLOOR_BYTES;
const BIG = 100 * BYTES_PER_GB;
const SUBSET_DOLLAR = /\$|\bUSD\b|dollar(?! estimate)|per month|\/mo\b/i;

function throttled(): Error {
  const error = new Error('slow down');
  error.name = 'ThrottlingException';
  return error;
}

/** A log group that never expires (no retentionInDays), old, big. */
function forever(name: string, overrides: Record<string, unknown> = {}) {
  return { logGroupName: name, creationTime: OLD, storedBytes: BIG, logGroupClass: 'STANDARD', ...overrides };
}

type StreamAnswer = Array<{ lastEventTimestamp?: number; lastIngestionTime?: number }> | Error;
type GroupsAnswer = unknown[] | Error | 'incomplete';

function fakeLogs(groups: GroupsAnswer, streams: Record<string, StreamAnswer> = {}) {
  return fakeClient((command: LogsCommand) => {
    const name = command.constructor.name;
    if (name === 'DescribeLogGroupsCommand') {
      expect(command.input.logGroupNamePattern).toBeUndefined();
      expect(command.input.logGroupNamePrefix).toBeUndefined();
      if (groups instanceof Error) throw groups;
      if (groups === 'incomplete') return { logGroups: [], nextToken: 'always-more' };
      return { logGroups: groups };
    }
    if (name === 'DescribeLogStreamsCommand') {
      const answer = streams[command.input.logGroupName ?? ''] ?? [{ lastEventTimestamp: BEFORE, lastIngestionTime: BEFORE }];
      if (answer instanceof Error) throw answer;
      return { logStreams: answer };
    }
    throw new Error(`unexpected ${name}`);
  });
}

interface FakeIncoming {
  daily?: (day: number) => number | null;
  status?: 'Complete' | 'PartialData' | 'Forbidden' | 'InternalError';
}

function fakeCloudWatch(byGroup: Record<string, FakeIncoming> = {}) {
  return fakeClient((command: MetricsCommand) => {
    const queries = command.input.MetricDataQueries ?? [];
    const results = queries.map((q) => {
      const spec = byGroup[q.MetricStat?.Metric?.Dimensions?.[0]?.Value ?? ''] ?? {};
      const Timestamps: Date[] = [];
      const Values: number[] = [];
      if (spec.daily) {
        for (let d = 0; d < CLOUDWATCH_LOGS_UNUSED_RULE.window.days; d++) {
          const v = spec.daily(d);
          if (v === null) continue;
          Timestamps.push(new Date(WINDOW.start.getTime() + d * DAY));
          Values.push(v);
        }
      }
      return { Id: q.Id, Timestamps, Values, StatusCode: spec.status ?? 'Complete' };
    });
    return { MetricDataResults: results };
  });
}

/** Active in the metric: Rule B decides "not unused". */
const ACTIVE: FakeIncoming = { daily: () => 1 };

async function detect(groups: GroupsAnswer, options: { metrics?: Record<string, FakeIncoming>; streams?: Record<string, StreamAnswer>; region?: string } = {}) {
  const cloudWatchLogs = fakeLogs(groups, options.streams ?? {});
  const cloudWatch = fakeCloudWatch(options.metrics ?? {});
  const { unused, retention } = await service.detectLogGroups({ cloudWatchLogs, cloudWatch }, options.region ?? 'us-east-1', NOW);
  return { unused, retention, cloudWatchLogs, cloudWatch };
}

const names = (result: DetectorResultView) => result.issues.map((i) => i.resourceId);
const sumRetention = (c: CloudWatchLogsRetentionCheckCounts) =>
  c.flagged + c.below_floor.count +
  [c.not_flagged, c.yielded, c.couldnt_check, c.excluded, c.skipped].reduce((sum: number, bucket: Record<string, number>) => sum + Object.values(bucket).reduce((a, b) => a + b, 0), 0);

const S2 = (gb: string) =>
  `This log group keeps its logs forever, and AWS reports that it stores ${gb} GB, which grows as new logs arrive. ` +
  "DevControl can't tell how long you need to keep these logs. " +
  "If you don't need them indefinitely, set a retention period that meets your requirements: older log events become eligible for deletion, which can reduce storage charges.";
const S3 = (policy: string, gb: string) =>
  `This log group's logs are kept forever by the account-level retention policy "${policy}", which overrides the log group's own setting. ` +
  `AWS reports that it stores ${gb} GB, which grows as new logs arrive. ` +
  "DevControl can't tell how long you need to keep these logs. " +
  "If you don't need them indefinitely, change that policy to keep less: older log events become eligible for deletion, which can reduce storage charges. " +
  'That policy can also apply to other log groups.';

beforeEach(() => {
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

describe('log retention (Rule A): the finding', () => {
  it('flags a big never-expire group the unused check found active; no dollar figure, fixed Low, the approved copy', async () => {
    const { unused, retention } = await detect([forever('/placeholder/app-forever')], { metrics: { '/placeholder/app-forever': ACTIVE } });
    expect(unused.issues).toEqual([]);
    expect(retention.success).toBe(true);
    expect(names(retention)).toEqual(['/placeholder/app-forever']);
    const [issue] = retention.issues;
    expect(issue).toMatchObject({
      resourceId: '/placeholder/app-forever',
      resourceName: '/placeholder/app-forever',
      resourceType: 'CloudWatch',
      issue: 'Log Group With No Retention Limit',
      potentialSavings: 0,
      severity: 'LOW',
      awsRegion: 'us-east-1',
    });
    expect(issue.issue).toBe(ISSUE_CLOUDWATCH_LOG_GROUP_NO_RETENTION);
    expect(issue.description).toBe(S2('100.0'));
    expect(issue.metadata).toMatchObject({ rule_version: 1, savings_note: 'stored_size_billing_basis_unconfirmed', severity_basis: 'fixed_low_unknown_price' });
    expect(issue.metadata.rule).toEqual(JSON.parse(JSON.stringify(CLOUDWATCH_LOGS_RETENTION_RULE)));
    expect(issue.metadata.cloudwatch_logs_no_retention).toEqual({
      evaluated_at: NOW.toISOString(),
      stored_bytes: BIG,
      stored_gb: '100.0',
      stored_bytes_source: 'DescribeLogGroups.storedBytes',
      floor_bytes: FLOOR,
      never_expire: true,
      retention_policy_name: null,
      creation_time: new Date(OLD).toISOString(),
      log_group_class: 'STANDARD',
      deletion_protection: null,
      unused_check: 'not_unused',
    });
    expect(retention.endActiveForUnknown).toBe(true);
  });

  it('a never-expire group kept by an account-level retention policy gets the policy wording (ruling D7)', async () => {
    const { retention } = await detect(
      [forever('/placeholder/by-policy', { retentionPolicyName: 'placeholder-keep-everything' })],
      { metrics: { '/placeholder/by-policy': ACTIVE } },
    );
    expect(retention.issues[0].description).toBe(S3('placeholder-keep-everything', '100.0'));
    expect(retention.issues[0].metadata.cloudwatch_logs_no_retention).toMatchObject({ retention_policy_name: 'placeholder-keep-everything' });
    expect(retention.cloudwatchLogsRetention).toMatchObject({ flagged: 1, flagged_account_policy: 1 });
  });

  it('an empty policy name is no policy: the log group wording', async () => {
    const { retention } = await detect([forever('/placeholder/blank', { retentionPolicyName: '  ' })], { metrics: { '/placeholder/blank': ACTIVE } });
    expect(retention.issues[0].description).toBe(S2('100.0'));
    expect(retention.cloudwatchLogsRetention).toMatchObject({ flagged: 1, flagged_account_policy: 0 });
  });

  it('a group with a retention period (its own or a policy\'s) is never Rule A', async () => {
    const { retention } = await detect(
      [forever('/placeholder/thirty', { retentionInDays: 30 }), forever('/placeholder/policy-90', { retentionInDays: 90, retentionPolicyName: 'placeholder-ninety' })],
      { metrics: { '/placeholder/thirty': ACTIVE, '/placeholder/policy-90': ACTIVE } },
    );
    expect(retention.issues).toEqual([]);
    expect(retention.cloudwatchLogsRetention?.not_flagged.retention_set).toBe(2);
  });
});

describe('log retention: precedence (ruling D8: one card per group, Rule B wins; plan Q1)', () => {
  it('a never-expire group that is unused gets the unused card only', async () => {
    const { unused, retention } = await detect([forever('/placeholder/both')]);
    expect(names(unused)).toEqual(['/placeholder/both']);
    expect(retention.issues).toEqual([]);
    expect(retention.cloudwatchLogsRetention?.yielded.unused).toBe(1);
    expect(retention.unknownResourceIds).toEqual([]);
  });

  const decided: Array<{ label: string; options: Parameters<typeof detect>[1]; groups: unknown[]; unusedCheck: string }> = [
    { label: 'active in the metric', options: { metrics: { '/placeholder/g': ACTIVE } }, groups: [forever('/placeholder/g')], unusedCheck: 'not_unused' },
    {
      label: 'a recent newest stream',
      options: { streams: { '/placeholder/g': [{ lastEventTimestamp: NOW.getTime() - DAY, lastIngestionTime: NOW.getTime() - DAY }] } },
      groups: [forever('/placeholder/g')],
      unusedCheck: 'not_unused',
    },
    { label: 'too new for the unused check', options: {}, groups: [forever('/placeholder/g', { creationTime: RECENT_CREATION })], unusedCheck: 'too_new' },
  ];
  it.each(decided)('Rule B decided "not unused" ($label): Rule A flags it', async ({ options, groups, unusedCheck }) => {
    const { unused, retention } = await detect(groups, options);
    expect(unused.issues).toEqual([]);
    expect(names(retention)).toEqual(['/placeholder/g']);
    expect(retention.issues[0].metadata.cloudwatch_logs_no_retention).toMatchObject({ unused_check: unusedCheck });
  });

  const undecided: Array<{ label: string; overrides: Record<string, unknown>; options: Parameters<typeof detect>[1] }> = [
    { label: 'no creation time', overrides: { creationTime: undefined }, options: {} },
    { label: 'a failed metric read', overrides: {}, options: { metrics: { '/placeholder/g': { status: 'Forbidden' } } } },
    { label: 'no streams', overrides: {}, options: { streams: { '/placeholder/g': [] } } },
    { label: 'a stream without both times', overrides: {}, options: { streams: { '/placeholder/g': [{ lastEventTimestamp: BEFORE }] } } },
    { label: 'a failed stream read', overrides: {}, options: { streams: { '/placeholder/g': accessDenied() } } },
    { label: 'a throttled stream read', overrides: {}, options: { streams: { '/placeholder/g': throttled() } } },
  ];
  it.each(undecided)('Rule B could not decide ($label): Rule A couldn\'t check either, no card, kept for its lifecycle', async ({ overrides, options }) => {
    const { unused, retention } = await detect([forever('/placeholder/g', overrides)], options);
    expect(unused.issues).toEqual([]);
    expect(unused.unknownResourceIds).toEqual(['/placeholder/g']);
    expect(retention.issues).toEqual([]);
    expect(retention.cloudwatchLogsRetention?.couldnt_check.unused_unknown).toBe(1);
    expect(retention.unknownResourceIds).toEqual(['/placeholder/g']);
    expect(retention.runUnknownCount).toBe(0);
  });

  it('a group with a retention period that is unused: the unused card only, Rule A not flagged', async () => {
    const { unused, retention } = await detect([forever('/placeholder/thirty', { retentionInDays: 30 })]);
    expect(names(unused)).toEqual(['/placeholder/thirty']);
    expect(retention.issues).toEqual([]);
    expect(retention.cloudwatchLogsRetention?.not_flagged.retention_set).toBe(1);
  });

  it('never two cards for one log group, over a mixed listing', async () => {
    const groups = [
      forever('/placeholder/a'), forever('/placeholder/b'), forever('/placeholder/c', { creationTime: RECENT_CREATION }),
      forever('/placeholder/d', { retentionInDays: 7 }), forever('/placeholder/e'),
    ];
    const { unused, retention } = await detect(groups, { metrics: { '/placeholder/b': ACTIVE, '/placeholder/e': ACTIVE } });
    const all = [...names(unused), ...names(retention)];
    expect(new Set(all).size).toBe(all.length);
    expect(names(unused).sort()).toEqual(['/placeholder/a', '/placeholder/d']);
    expect(names(retention).sort()).toEqual(['/placeholder/b', '/placeholder/c', '/placeholder/e']);
  });
});

describe('log retention: the floor (ruling D9, the shared helper) and the below-floor summary', () => {
  it('the floor is exactly 38,347,922,286 bytes', () => {
    expect(FLOOR).toBe(38_347_922_286);
    expect(CLOUDWATCH_LOGS_RETENTION_RULE.floor.stored_bytes_min).toBe(38_347_922_286);
    expect(CLOUDWATCH_LOGS_RETENTION_RULE.floor.stored_bytes_min).toBe(CLOUDWATCH_LOGS_UNUSED_RULE.floor.stored_bytes_min);
  });

  it.each([
    [38_347_922_285, false],
    [38_347_922_286, true],
    [38_347_922_287, true],
  ])('never-expire, active, storedBytes %s -> card: %s', async (bytes, listed) => {
    const { unused, retention, cloudWatch } = await detect([forever('/placeholder/edge', { storedBytes: bytes })], { metrics: { '/placeholder/edge': ACTIVE } });
    expect(names(retention)).toEqual(listed ? ['/placeholder/edge'] : []);
    expect(retention.cloudwatchLogsRetention?.below_floor.count).toBe(listed ? 0 : 1);
    expect(retention.cloudwatchLogsRetention?.below_floor.count).toBe(unused.cloudwatchLogsUnused?.below_floor.count);
    if (listed) expect(retention.issues[0].description).toBe(S2('35.7'));
    else {
      expect(cloudWatch.count('GetMetricDataCommand')).toBe(0);
      expect(retention.unknownResourceIds).toEqual([]);
    }
  });

  it('a small account (synthetic, all never-expire) produces no card in either check; the below-floor counts agree', async () => {
    const groups = [
      forever('/placeholder/s1', { storedBytes: 12_345_678 }), forever('/placeholder/s2', { storedBytes: 2_048 }),
      forever('/placeholder/s3', { storedBytes: 0 }), forever('/placeholder/s4', { storedBytes: 4_096 }), forever('/placeholder/s5', { storedBytes: 99 }),
    ];
    const { unused, retention, cloudWatch, cloudWatchLogs } = await detect(groups);
    expect(unused.issues).toEqual([]);
    expect(retention.issues).toEqual([]);
    expect(retention.cloudwatchLogsRetention?.below_floor).toEqual({ count: 5, stored_bytes: 12_351_921, floor_bytes: FLOOR, floor_gb: '35.7' });
    expect(retention.cloudwatchLogsRetention?.below_floor).toEqual(unused.cloudwatchLogsUnused?.below_floor);
    expect(cloudWatch.count('GetMetricDataCommand')).toBe(0);
    expect(cloudWatchLogs.count('DescribeLogStreamsCommand')).toBe(0);
    expect(retention.unknownResourceIds).toEqual([]);
  });
});

describe('log retention: scope', () => {
  it('Delivery class: excluded at or above the floor; below it, in the below-floor count; no size, excluded', async () => {
    const { retention } = await detect([
      forever('/placeholder/d-big', { logGroupClass: 'DELIVERY' }),
      forever('/placeholder/d-small', { logGroupClass: 'DELIVERY', storedBytes: 10 }),
      forever('/placeholder/d-none', { logGroupClass: 'DELIVERY', storedBytes: undefined }),
    ]);
    expect(retention.issues).toEqual([]);
    expect(retention.cloudwatchLogsRetention).toMatchObject({ excluded: { delivery_class: 2 }, below_floor: { count: 1 } });
  });

  it('INFREQUENT_ACCESS and ESSENTIALS are evaluated like STANDARD', async () => {
    const { retention } = await detect(
      [forever('/placeholder/ia', { logGroupClass: 'INFREQUENT_ACCESS' }), forever('/placeholder/es', { logGroupClass: 'ESSENTIALS' })],
      { metrics: { '/placeholder/ia': ACTIVE, '/placeholder/es': ACTIVE } },
    );
    expect(names(retention).sort()).toEqual(['/placeholder/es', '/placeholder/ia']);
  });

  it('no reported size: couldn\'t check (never-expire), not flagged (retention set)', async () => {
    const { retention } = await detect([
      forever('/placeholder/no-size', { storedBytes: undefined }),
      forever('/placeholder/no-size-30', { storedBytes: undefined, retentionInDays: 30 }),
    ]);
    expect(retention.cloudwatchLogsRetention).toMatchObject({ couldnt_check: { no_stored_bytes: 1 }, not_flagged: { retention_set: 1 } });
    expect(retention.unknownResourceIds).toEqual(['/placeholder/no-size']);
  });

  it('a name over 255 characters is skipped and counted (ruling D10); 255 is evaluated', async () => {
    const long = `/placeholder/${'x'.repeat(256 - '/placeholder/'.length)}`;
    const max = `/placeholder/${'y'.repeat(255 - '/placeholder/'.length)}`;
    expect(long).toHaveLength(256);
    expect(max).toHaveLength(255);
    const { retention } = await detect([forever(long), forever(max)], { metrics: { [long]: ACTIVE, [max]: ACTIVE } });
    expect(names(retention)).toEqual([max]);
    expect(retention.cloudwatchLogsRetention?.skipped.name_too_long).toBe(1);
    expect(retention.unknownResourceIds).toEqual([long]);
  });

  it('dedup: a name listed twice is judged once and gives one card', async () => {
    const { retention } = await detect([forever('/placeholder/twice'), forever('/placeholder/twice')], { metrics: { '/placeholder/twice': ACTIVE } });
    expect(names(retention)).toEqual(['/placeholder/twice']);
    expect(retention.cloudwatchLogsRetention?.evaluated).toBe(1);
  });

  // Review L-1 (ruling D8): one name listed twice with DIFFERENT data in one listing (a group
  // recreated mid-listing). Rule B decides scope-stage verdicts (too new, below the floor...) inside
  // the listing loop and candidate verdicts (flagged, not unused) after it, so a later entry's
  // verdict used to stand in for the first entry's, which Rule A judges.
  it('dedup, different data: an old unused entry then a recreated too-new one gives one card, Rule B\'s (review L-1)', async () => {
    const name = '/placeholder/recreated';
    const { unused, retention } = await detect([forever(name), forever(name, { creationTime: NOW.getTime() - 2 * DAY })]);
    const all = [...names(unused), ...names(retention)];
    expect(all.filter((n) => n === name)).toHaveLength(1);
    expect(names(unused)).toEqual([name]);
    expect(retention.issues).toEqual([]);
    expect(retention.cloudwatchLogsRetention?.yielded.unused).toBe(1);
    expect(retention.cloudwatchLogsRetention?.evaluated).toBe(1);
  });

  it('dedup, different data: Rule A\'s evidence comes from the first entry only, never mixed with a later one (review L-1)', async () => {
    const name = '/placeholder/recreated';
    const recreated = NOW.getTime() - 2 * DAY;
    // Entry 1: old, active in the metric (Rule B: not unused). Entry 2: same name, too new.
    const { unused, retention } = await detect([forever(name), forever(name, { creationTime: recreated, storedBytes: 2 * BIG })], {
      metrics: { [name]: ACTIVE },
    });
    expect(unused.issues).toEqual([]);
    expect(names(retention)).toEqual([name]);
    expect(retention.issues[0].metadata.cloudwatch_logs_no_retention).toMatchObject({
      unused_check: 'not_unused',
      creation_time: new Date(OLD).toISOString(),
      stored_bytes: BIG,
    });
    expect(retention.issues[0].description).toBe(S2('100.0'));
  });

  it('dedup, different data, reverse order: a recreated too-new entry then the old unused one gives one card, Rule B\'s (review L-1)', async () => {
    const name = '/placeholder/recreated';
    const { unused, retention } = await detect([forever(name, { creationTime: NOW.getTime() - 2 * DAY }), forever(name)]);
    const all = [...names(unused), ...names(retention)];
    expect(all.filter((n) => n === name)).toHaveLength(1);
    expect(names(unused)).toEqual([name]);
    expect(retention.issues).toEqual([]);
    expect(retention.cloudwatchLogsRetention?.yielded.unused).toBe(1);
    expect(retention.cloudwatchLogsRetention?.evaluated).toBe(1);
  });
});

describe('log retention: fixed Low and no dollar figure anywhere (rulings D3/D4, binding condition 1)', () => {
  it.each([[FLOOR], [10 * FLOOR], [1000 * FLOOR]])('storedBytes %s: severity LOW, potentialSavings 0, no savings basis, claim or sub-cent amount', async (bytes) => {
    const { retention } = await detect([forever('/placeholder/size', { storedBytes: bytes })], { metrics: { '/placeholder/size': ACTIVE } });
    const [issue] = retention.issues;
    expect(issue.severity).toBe('LOW');
    expect(issue.potentialSavings).toBe(0);
    expect(issue.metadata).not.toHaveProperty('savings_basis');
    expect(issue.metadata).not.toHaveProperty('savings_claim');
    expect(issue.metadata).not.toHaveProperty('savings_unrounded_usd');
    expect(classifySavingsBasis(issue.metadata.savings_basis)).toBeNull();
    expect(issue.metadata.severity_basis).toBe('fixed_low_unknown_price');
  });

  it('no "$" or dollar figure in either description, the catalog name or detail, or the issue', () => {
    const rule = OPTIMIZATION_RULES.find((r) => r.id === 'cloudwatch_log_retention')!;
    const strings = [
      logGroupRetentionDescription({ storedBytes: FLOOR, retentionPolicyName: null }),
      logGroupRetentionDescription({ storedBytes: 5000 * BYTES_PER_GB, retentionPolicyName: 'placeholder-policy' }),
      rule.name, rule.detail, ISSUE_CLOUDWATCH_LOG_GROUP_NO_RETENTION,
    ];
    for (const s of strings) expect({ s, ok: !SUBSET_DOLLAR.test(s) }).toEqual({ s, ok: true });
  });
});

describe('log retention: listing failures and calls', () => {
  it.each([
    [accessDenied(), 'permissions'],
    [throttled(), 'rate_limited'],
  ])('a failed listing fails BOTH checks with the same class (%s)', async (error, reason) => {
    const { unused, retention } = await detect(error);
    expect(unused).toEqual({ success: false, issues: [], failureReason: reason });
    expect(retention).toEqual({ success: false, issues: [], failureReason: reason });
  });

  it('an incomplete listing (page cap) fails both as too many resources', async () => {
    const { unused, retention } = await detect('incomplete');
    expect(unused).toEqual({ success: false, issues: [], failureReason: 'too_many_resources' });
    expect(retention).toEqual({ success: false, issues: [], failureReason: 'too_many_resources' });
  });

  it('no CloudWatch Logs client: both fail, never "nothing found"', async () => {
    const { unused, retention } = await service.detectLogGroups({ cloudWatch: fakeCloudWatch() }, 'us-east-1', NOW);
    expect(unused).toEqual({ success: false, issues: [], failureReason: 'error' });
    expect(retention).toEqual({ success: false, issues: [], failureReason: 'error' });
  });

  it('Rule A makes no AWS call of its own: one listing, and only the unused check\'s reads', async () => {
    const groups = [forever('/placeholder/r1'), forever('/placeholder/r2', { retentionInDays: 30 }), forever('/placeholder/r3', { creationTime: RECENT_CREATION })];
    const { cloudWatchLogs, cloudWatch } = await detect(groups, { metrics: { '/placeholder/r1': ACTIVE } });
    expect(cloudWatchLogs.count('DescribeLogGroupsCommand')).toBe(1);
    // r1 active (no stream read), r2 unused (one stream read), r3 too new for the unused check (no read at all).
    expect(cloudWatchLogs.count('DescribeLogStreamsCommand')).toBe(1);
    expect(cloudWatch.count('GetMetricDataCommand')).toBe(1);
    expect(new Set([...cloudWatchLogs.calls, ...cloudWatch.calls])).toEqual(new Set(['DescribeLogGroupsCommand', 'DescribeLogStreamsCommand', 'GetMetricDataCommand']));
  });

  it('the compatibility wrapper: the unused result as before, plus the retention result on success only', async () => {
    const ok = await service.detectUnusedLogGroups({ cloudWatchLogs: fakeLogs([forever('/placeholder/w')]), cloudWatch: fakeCloudWatch({ '/placeholder/w': ACTIVE }) }, 'us-east-1', NOW);
    expect(ok.success).toBe(true);
    expect(ok.logGroupRetention?.issues.map((i) => i.resourceId)).toEqual(['/placeholder/w']);
    const failed = await service.detectUnusedLogGroups({ cloudWatchLogs: fakeLogs(accessDenied()), cloudWatch: fakeCloudWatch() }, 'us-east-1', NOW);
    expect(failed).toEqual({ success: false, issues: [], failureReason: 'permissions' });
  });
});

describe('log retention: counts once across both checks (plan Q2, Q3) and the run\'s counts', () => {
  it('counts every named group exactly once, with no names', async () => {
    const long = `/placeholder/${'q'.repeat(250)}`;
    const { retention } = await detect([
      forever('/placeholder/flag'),
      forever('/placeholder/policy', { retentionPolicyName: 'placeholder-keep' }),
      forever('/placeholder/unused'),
      forever('/placeholder/small', { storedBytes: 10 }),
      forever('/placeholder/thirty', { retentionInDays: 30 }),
      forever('/placeholder/no-size', { storedBytes: undefined }),
      forever('/placeholder/no-streams'),
      forever('/placeholder/delivery', { logGroupClass: 'DELIVERY' }),
      forever(long, { creationTime: RECENT_CREATION }),
    ], {
      metrics: { '/placeholder/flag': ACTIVE, '/placeholder/policy': ACTIVE, '/placeholder/thirty': ACTIVE },
      streams: { '/placeholder/no-streams': [] },
    });
    const counts = retention.cloudwatchLogsRetention!;
    expect(counts).toEqual({
      evaluated: 9,
      flagged: 2,
      flagged_account_policy: 1,
      below_floor: { count: 1, stored_bytes: 10, floor_bytes: FLOOR, floor_gb: '35.7' },
      not_flagged: { retention_set: 1 },
      yielded: { unused: 1 },
      couldnt_check: { no_stored_bytes: 1, unused_unknown: 1 },
      excluded: { delivery_class: 1 },
      skipped: { name_too_long: 1 },
      name_too_long_not_in_unused: 1,
    });
    expect(sumRetention(counts)).toBe(counts.evaluated);
    expect(JSON.stringify(counts)).not.toContain('placeholder');
  });

  it('a group neither check could evaluate counts once in the run; a group only Rule A skipped counts too', async () => {
    const longNew = `/placeholder/${'n'.repeat(250)}`;
    const longOld = `/placeholder/${'o'.repeat(250)}`;
    const { unused, retention } = await detect([
      forever('/placeholder/no-size', { storedBytes: undefined }), // both couldn't check
      forever('/placeholder/no-streams'), // Rule B no streams -> Rule A unused_unknown
      forever(longOld), // both skip the name
      forever(longNew, { creationTime: RECENT_CREATION }), // Rule B too new; only Rule A skips the name
    ], { streams: { '/placeholder/no-streams': [] } });
    expect(unused.unknownResourceIds?.sort()).toEqual(['/placeholder/no-size', '/placeholder/no-streams', longOld].sort());
    expect(retention.unknownResourceIds?.sort()).toEqual(['/placeholder/no-size', '/placeholder/no-streams', longOld, longNew].sort());
    expect(retention.runUnknownCount).toBe(1);
    expect(unused.cloudwatchLogsUnused?.skipped.name_too_long).toBe(1);
    expect(retention.cloudwatchLogsRetention).toMatchObject({ skipped: { name_too_long: 2 }, name_too_long_not_in_unused: 1 });

    const observations: DetectorObservation[] = [
      { issue: ISSUE_CLOUDWATCH_LOG_GROUP_UNUSED, success: true, recommendations: [], unknownResourceIds: unused.unknownResourceIds, endActiveForUnknown: true, cloudwatchLogsUnused: unused.cloudwatchLogsUnused },
      { issue: ISSUE_CLOUDWATCH_LOG_GROUP_NO_RETENTION, success: true, recommendations: [], unknownResourceIds: retention.unknownResourceIds, endActiveForUnknown: true, runUnknownCount: retention.runUnknownCount, cloudwatchLogsRetention: retention.cloudwatchLogsRetention },
    ];
    const summary = summarizeDetectors(observations, true, []);
    // 4 distinct log groups couldn't be fully checked: 3 counted by the unused check, 1 more by the retention check.
    expect(summary.unknownResourceCount).toBe(4);
    expect(summary.checks.find((c) => c.issue === ISSUE_CLOUDWATCH_LOG_GROUP_NO_RETENTION)).toMatchObject({ rule_id: 'cloudwatch_log_retention', unknown: 1 });
  });
});

describe('C3b wiring in analyzeAllResources', () => {
  const OTHER_DETECTORS = [
    'detectLowActivityEC2Instances', 'detectUnusedElasticIPs', 'detectUnattachedEBSVolumes', 'detectGp2ToGp3Migrations',
    'detectS3LifecycleOptimization', 'detectLowUsageLambdaFunctions', 'detectDynamoDBCapacityOptimization',
    'detectDynamoDBOnDemandVsProvisionedOptimization', 'detectReservedInstanceOpportunities', 'detectIdleRDSInstances', 'detectOldEBSSnapshots',
    'detectIdleNatGateways', 'detectEksExtendedSupport',
  ];
  function stubOthers() {
    const clients = { enabled: true, region: 'eu-west-1', ec2: {}, rds: {}, s3: {}, lambda: {}, cloudWatch: {}, cloudWatchLogs: {}, backup: {}, eks: {} };
    jest.spyOn(AWSClientFactory, 'createClients').mockResolvedValue(clients as unknown as AWSClients);
    jest.spyOn(OptimizationRuleConfigService.prototype, 'resolveEffectiveConfig').mockResolvedValue(
      { ruleId: 'lambda_low_usage', parameterId: 'max_invocations', value: 10, source: 'default' } as unknown as Awaited<ReturnType<OptimizationRuleConfigService['resolveEffectiveConfig']>>
    );
    for (const detector of OTHER_DETECTORS) jest.spyOn(otherDetectors, detector).mockResolvedValue({ success: true, issues: [] });
  }

  it('the retention check runs from the unused check\'s home-region listing; one card, no dollar figure, Low; its counts on the run', async () => {
    stubOthers();
    const real = service.detectLogGroups.bind(service);
    const spy = jest.spyOn(service, 'detectLogGroups').mockImplementation((_clients, region) =>
      real({ cloudWatchLogs: fakeLogs([forever('/placeholder/app-forever')]), cloudWatch: fakeCloudWatch({ '/placeholder/app-forever': ACTIVE }) }, region, NOW));
    const analysis = await costOptimizationService.analyzeAllResources('org-c3b-wiring');
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0][1]).toBe('eu-west-1');
    expect((spy.mock.calls[0][0] as unknown as { region?: string }).region).toBe('eu-west-1');
    const issues = analysis.observations.map((o) => o.issue);
    expect(issues.indexOf(ISSUE_CLOUDWATCH_LOG_GROUP_NO_RETENTION)).toBe(issues.indexOf(ISSUE_CLOUDWATCH_LOG_GROUP_UNUSED) + 1);
    const observation = analysis.observations.find((o) => o.issue === ISSUE_CLOUDWATCH_LOG_GROUP_NO_RETENTION)!;
    expect(observation).toMatchObject({ success: true, endActiveForUnknown: true, runUnknownCount: 0, unknownResourceIds: [] });
    expect(observation.recommendations).toHaveLength(1);
    expect(observation.recommendations[0]).toMatchObject({
      resource_id: '/placeholder/app-forever', resource_type: 'CloudWatch', issue: ISSUE_CLOUDWATCH_LOG_GROUP_NO_RETENTION, aws_region: 'eu-west-1', potential_savings: 0, severity: 'LOW',
    });
    expect(analysis.observations.find((o) => o.issue === ISSUE_CLOUDWATCH_LOG_GROUP_UNUSED)!.recommendations).toEqual([]);
    const check = summarizeDetectors(analysis.observations, true, []).checks.find((c) => c.issue === ISSUE_CLOUDWATCH_LOG_GROUP_NO_RETENTION)!;
    expect(check).toMatchObject({ rule_id: 'cloudwatch_log_retention', outcome: 'complete', detected: 1, unknown: 0 });
    expect(check.cloudwatch_logs_retention).toMatchObject({ evaluated: 1, flagged: 1 });
  });

  it('a failed listing carries its class to BOTH checks on the run record, never counts', async () => {
    stubOthers();
    const real = service.detectLogGroups.bind(service);
    jest.spyOn(service, 'detectLogGroups').mockImplementation((_clients, region) =>
      real({ cloudWatchLogs: fakeLogs(accessDenied()), cloudWatch: fakeCloudWatch() }, region, NOW));
    const analysis = await costOptimizationService.analyzeAllResources('org-c3b-wiring');
    const checks = summarizeDetectors(analysis.observations, true, []).checks;
    for (const issue of [ISSUE_CLOUDWATCH_LOG_GROUP_UNUSED, ISSUE_CLOUDWATCH_LOG_GROUP_NO_RETENTION]) {
      const check = checks.find((c) => c.issue === issue)!;
      expect(check).toMatchObject({ outcome: 'failed', failure_reason: 'permissions', detected: 0, unknown: 0 });
      expect(check).not.toHaveProperty('cloudwatch_logs_retention');
    }
  });

  it('home region only: the issue is home-scoped (removed on a home region change)', () => {
    expect(HOME_REGION_SCOPED_ISSUE_LIST).toContain(ISSUE_CLOUDWATCH_LOG_GROUP_NO_RETENTION);
  });
});

describe('C3b surfaces: a real Rule A finding never reads as money (binding condition 1; plan §7)', () => {
  /** A money zero in rendered text: "$0", "$0.0", "$0.00" (not "$0.01"), or a bare "0/mo". */
  const MONEY_ZERO = /(?<![<\d.,])\$0(?:\.0{1,2})?(?![.\d])|(?<![\d.$])0\/mo\b/;
  async function realRow() {
    const { retention } = await detect([forever('/placeholder/app-forever')], { metrics: { '/placeholder/app-forever': ACTIVE } });
    const [issue] = retention.issues;
    // As the repository stores it (potential_savings NUMERIC, metadata JSONB).
    const metadata = issue.metadata as SavingsRecommendation['metadata'] & Record<string, unknown>;
    return { issue: issue.issue, resource_id: issue.resourceId, resource_type: issue.resourceType, potential_savings: issue.potentialSavings, metadata };
  }

  it('/stats: totals and ceilings unchanged, one more finding with no dollar estimate, no CloudWatch amount', async () => {
    const row = await realRow();
    const priced = { resource_type: 'EBS', potential_savings: 3.2, metadata: { savings_basis: 'estimated: list price' } };
    expect(aggregateEstimatedSavings([priced, row])).toEqual(aggregateEstimatedSavings([priced]));
    expect(aggregateEstimatedSavings([row])).toEqual({ total: 0, byResourceType: {}, ceilingTotal: 0, ceilingByResourceType: {} });
    expect(countSavingsFindings([priced, row])).toEqual({ estimatedFindings: 1, ceilingFindings: 0, unestimatedFindings: 1 });
  });

  it('activity feed: the one row rule gives no figure ("no dollar estimate", S6)', async () => {
    expect(savingsFigure(await realRow())).toEqual({ kind: 'none' });
  });

  it('AI evidence: basis unknown, never an idle estimate, so never in the report\'s totals or allowed figures', async () => {
    const row = await realRow();
    const savingsBasis = classifySavingsBasis(row.metadata?.savings_basis) ?? 'unknown';
    expect(savingsBasis).toBe('unknown');
    expect(isIdleOrUnusedIssue(row.issue)).toBe(false);
    expect(isIdleEstimate({ issue: row.issue, savingsBasis })).toBe(false);
  });

  it('weekly brief: one open finding and one detected again (S8) read "no dollar estimate", never a money zero', async () => {
    const row = await realRow();
    const counts = countSavingsFindings([row]);
    const facts = weeklyFacts(connectedEvidence({
      recommendations: available(SOURCES.recommendations, { ...NONE_OPEN, active: 1, estimatedMonthlySavings: 0, estimatedFindings: counts.estimatedFindings, ceilingByResourceType: {}, unestimatedFindings: counts.unestimatedFindings }),
      stillDetected: available(SOURCES.still, { ...NONE_STILL_DETECTED, count: 1, estimatedMonthlySavings: 0, ceilingMonthlySavings: 0, example: { check: row.issue, resource: row.resource_id, region: 'us-east-1', resolvedAt: '2026-12-10T00:00:00.000Z' } }),
    }));
    const brief = JSON.stringify(composeWeeklyBrief(facts, { organizationName: FIXTURE_ORG_NAME, planName: 'Optimization Engine' }));
    expect(brief).toContain('Log Group With No Retention Limit on /placeholder/app-forever (us-east-1).');
    expect(brief).toContain('1 open opportunity, no dollar estimate yet.');
    // The cost findings' own output (the attention item and the savings tile). The rest of the brief also holds the
    // fixture's spend sections, whose pre-existing credits sentence says "counts as $0" about spend, not findings.
    const cost = JSON.stringify([attentionItems(facts).filter((i) => i.tone === 'info'), tiles(facts).filter((t) => t.label === 'ESTIMATED SAVINGS')]);
    expect(cost).toContain('Log Group With No Retention Limit on /placeholder/app-forever (us-east-1).');
    expect(cost).toContain('no dollar estimate yet');
    const zero = MONEY_ZERO.exec(cost);
    expect(zero ? cost.slice(Math.max(0, zero.index - 160), zero.index + 40) : null).toBeNull();
  });
});
