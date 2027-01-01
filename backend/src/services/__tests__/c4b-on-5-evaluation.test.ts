/**
 * C4b-on ON-5: one finding per instance from DevControl's low-activity check and AWS Compute
 * Optimizer together (founder decision B3), and what each finding stores. Pure: no AWS, no
 * database. The strings are the locked mock's (round 8: rs-desc, aws-idle-desc, aws-idle-why-*).
 */
import {
  awsIdleDescription,
  awsIdleFindingMetadata,
  ec2ResourceIdentity,
  ec2RightsizingDescription,
  ec2RightsizingFindingMetadata,
  judgeEc2Rightsizing,
  storedFindingViolation,
  withAwsSignal,
  type Ec2InventoryInstance,
  type LowActivitySignal,
  type RightsizingInput,
  type RightsizingJudgement,
} from '../ec2-rightsizing-evaluation';
import { parseIdleRecommendation, parseInstanceRecommendation } from '../compute-optimizer-ec2-source';
import type { LowActivityOutcome } from '../low-activity-evaluation';
import type { RightsizingSourceRead } from '../rightsizing-source';
import { awsMonthlyFigure } from '../aws-estimate-figure';
import { aggregateEstimatedSavings } from '../estimated-savings';
import { publicCostMetadata } from '../public-cost-finding';
import { judgeFreshness } from '../cost-finding-freshness';
import { summarizeDetectors } from '../cost-analysis-outcome';
import { hasLowActivityRuleIdentity, LOW_ACTIVITY_RULE } from '../../config/low-activity-rule';
import { ISSUE_EC2_AWS_IDLE, ISSUE_EC2_IDLE_INSTANCE, ISSUE_EC2_RIGHTSIZING } from '../../config/optimization-rules';

const ACCOUNT = '111122223333';
const OTHER_ACCOUNT = '444455556666';
const REGION = 'us-east-1';
const ID = 'i-0aaaaaaaaaaaaaaaa';
const NOW = new Date('2026-12-26T12:00:00.000Z');
const HOUR = 60 * 60 * 1000;
const arn = (id = ID, account = ACCOUNT, region = REGION) => `arn:aws:ec2:${region}:${account}:instance/${id}`;
const usd = (value: number) => ({ currency: 'USD', value });
const saving = (amount: unknown) => ({ estimatedMonthlySavings: amount });

const instance = (overrides: Partial<Ec2InventoryInstance> = {}): Ec2InventoryInstance => ({
  instanceId: ID, instanceType: 'm5.xlarge', state: 'running', lifecycle: null, tenancy: 'default', platformDetails: 'Linux/UNIX',
  autoScalingTag: false, name: null, launchTime: new Date(NOW.getTime() - 60 * 24 * HOUR).toISOString(), ...overrides,
});
const ec2Record = (overrides: Record<string, unknown> = {}) => parseInstanceRecommendation({
  instanceArn: arn(), accountId: ACCOUNT, currentInstanceType: 'm5.xlarge', instanceState: 'running', finding: 'OVER_PROVISIONED',
  findingReasonCodes: ['CPUOverprovisioned'], lookBackPeriodInDays: 14, recommendationSources: [{ recommendationSourceType: 'Ec2Instance' }],
  effectiveRecommendationPreferences: { savingsEstimationMode: { source: 'PublicPricing' } },
  recommendationOptions: [{ rank: 1, instanceType: 'm5.large', performanceRisk: 1, savingsOpportunity: saving(usd(70.08)), savingsOpportunityAfterDiscounts: saving(usd(41.5)) }],
  ...overrides,
} as any);
const idleRecord = (overrides: Record<string, unknown> = {}) => parseIdleRecommendation({
  resourceArn: arn(), finding: 'Idle', lookBackPeriodInDays: 14, lastRefreshTimestamp: new Date('2026-12-25T01:00:00.000Z'),
  savingsOpportunity: saving(usd(61)), savingsOpportunityAfterDiscounts: saving(usd(28)), ...overrides,
} as any);

type Available = Extract<RightsizingSourceRead, { state: 'available' }>;
const read = (overrides: Partial<Available> = {}): Available => ({ state: 'available', records: [], idleRecords: [], resourceErrorIdentifiers: [], idleResourceErrorIdentifiers: [], ...overrides });

const LOW: LowActivityOutcome = { kind: 'low_activity', reason: null };
const ACTIVE: LowActivityOutcome = { kind: 'not_low_activity', reason: 'cpu_peak' };
function judge(outcome: LowActivityOutcome | undefined, awsRead: RightsizingInput['read'], inventory = [instance()]): RightsizingJudgement {
  const lowActivity = new Map(outcome ? inventory.map((i) => [ec2ResourceIdentity(REGION, i.instanceId), outcome]) : []);
  return judgeEc2Rightsizing({ region: REGION, scanAccountId: ACCOUNT, inventory, lowActivity, read: awsRead, now: NOW }, { ok: true, memberIds: new Set() });
}
/** Where the one instance ended, from every place it could be reported or counted. */
function verdictOf(result: RightsizingJudgement): string {
  const { counts } = result;
  const reasons = (['not_flagged', 'excluded', 'couldnt_check'] as const).flatMap((group) => Object.entries(counts[group]).filter(([, n]) => n > 0).map(([reason, n]) => `${group}.${reason}:${n}`));
  const signal = result.lowActivitySignals.get(ID)?.kind;
  return [...(counts.flagged ? [`flagged:${counts.flagged}`] : []), ...reasons, ...(signal ? [`beside:${signal}`] : [])].join(' ');
}

describe('precedence: DevControl\'s outcome x AWS\'s verdict (B3, one finding per instance)', () => {
  const NEW_INSTANCE = instance({ launchTime: new Date(NOW.getTime() - HOUR).toISOString() });
  const AWS: Record<string, [Available, Ec2InventoryInstance]> = {
    idle: [read({ records: [ec2Record({ finding: 'OPTIMIZED' })], idleRecords: [idleRecord()] }), instance()],
    'idle and over': [read({ records: [ec2Record()], idleRecords: [idleRecord()] }), instance()],
    over: [read({ records: [ec2Record()] }), instance()],
    optimized: [read({ records: [ec2Record({ finding: 'OPTIMIZED' })] }), instance()],
    under: [read({ records: [ec2Record({ finding: 'UNDER_PROVISIONED' })] }), instance()],
    none: [read(), instance()],
    too_new: [read(), NEW_INSTANCE],
  };
  const beside = 'excluded.ec2_idle:1';
  const lowRow = [`${beside} beside:aws_idle`, `${beside} beside:aws_idle`, `${beside} beside:aws_over_provisioned`, beside, beside, beside, beside];
  const activeRow = ['excluded.aws_idle:1', 'excluded.aws_idle:1', 'flagged:1', 'not_flagged.optimized:1', 'not_flagged.under_provisioned:1', 'not_flagged.no_recommendation:1', 'excluded.too_new:1'];
  const unknownRow = ['excluded.aws_idle:1', 'excluded.aws_idle:1', ...Array(5).fill('couldnt_check.idle_unknown:1')];
  const autoScalingRow = ['excluded.aws_idle:1', 'excluded.aws_idle:1', ...Array(5).fill('excluded.auto_scaling_group:1')];
  const rows: Array<[LowActivityOutcome, string[]]> = [
    [LOW, lowRow],
    [{ kind: 'not_low_activity', reason: 'cpu_peak' }, activeRow],
    [{ kind: 'not_low_activity', reason: 'network' }, activeRow],
    [{ kind: 'not_low_activity', reason: 'load_balancer' }, activeRow],
    [{ kind: 'not_low_activity', reason: 'auto_scaling' }, autoScalingRow],
    [{ kind: 'couldnt_check', reason: 'too_new_or_restarted' }, unknownRow],
    [{ kind: 'couldnt_check', reason: 'cloudwatch_failed' }, unknownRow],
    [{ kind: 'couldnt_check', reason: 'cloudwatch_incomplete' }, unknownRow],
    [{ kind: 'couldnt_check', reason: 'topology_unreadable' }, unknownRow],
  ];
  const cases = rows.flatMap(([outcome, expected]) => Object.keys(AWS).map((aws, i) => [`${outcome.kind}:${outcome.reason}`, aws, expected[i], outcome] as const));

  it.each(cases)('%s x AWS %s -> %s', (_outcome, aws, expected, outcome) => {
    const [awsRead, listed] = AWS[aws];
    const result = judge(outcome, awsRead, [{ ...listed, autoScalingTag: outcome.reason === 'auto_scaling' }]);
    expect(verdictOf(result)).toBe(expected);
    // Never two findings: DevControl's own, the AWS-only idle one and the rightsizing one exclude each other.
    expect((outcome.kind === 'low_activity' ? 1 : 0) + result.awsIdle.length + result.flagged.length).toBeLessThanOrEqual(1);
    expect(result.awsIdle.length).toBe(expected.startsWith('excluded.aws_idle') ? 1 : 0);
    for (const candidate of [...result.awsIdle, ...result.flagged]) expect(candidate.lowActivity).toEqual(outcome);
    expect(result.unknownResourceIds).toEqual(expected.startsWith('couldnt_check') ? [ID] : []);
    // M-1 (ON-7): an instance the low-activity check couldn't check is counted there, not here again.
    expect(result.runUnknownCount).toBe(outcome.kind === 'couldnt_check' ? 0 : result.unknownResourceIds.length);
  });

  describe('M-1: no instance is counted twice in the run\'s unknown total', () => {
    const RESTARTED: LowActivityOutcome = { kind: 'couldnt_check', reason: 'too_new_or_restarted' };
    // Every reason decided before, or instead of, idle_unknown: the narrower fix (idle_unknown only) fails these.
    it.each([
      ['idle unknown', read({ records: [ec2Record()] }), {}, 'idle_unknown'],
      ['AWS\'s idle read listed an error for it', read({ idleResourceErrorIdentifiers: [arn()] }), {}, 'aws_idle_error'],
      ['two idle records that differ', read({ idleRecords: [idleRecord(), idleRecord({ lookBackPeriodInDays: 32 })] }), {}, 'conflicting_records'],
      ['an idle finding DevControl does not know', read({ idleRecords: [idleRecord({ finding: 'Unused' })] }), {}, 'unrecognized'],
      ['resized since AWS looked', read({ records: [ec2Record({ idle: 'True', currentInstanceType: 'm5.large' })] }), {}, 'stale_recommendation'],
      ['an unknown purchase type', read({}), { lifecycle: 'placeholder' }, 'unrecognized'],
      ['an unknown instance state', read({}), { state: 'placeholder' }, 'unrecognized'],
    ] as const)('%s: counted once when the low-activity check couldn\'t check it either, and still listed', (_name, awsRead, listed, reason) => {
      const both = judge(RESTARTED, awsRead, [instance(listed)]);
      expect(both.counts.couldnt_check[reason]).toBe(1);
      expect([both.runUnknownCount, both.unknownResourceIds]).toEqual([0, [ID]]);
      if (reason === 'idle_unknown') return;
      // Only rightsizing couldn't decide it: nothing else counted it, so this check does.
      const here = judge(ACTIVE, awsRead, [instance(listed)]);
      expect([here.runUnknownCount, here.unknownResourceIds]).toEqual([1, [ID]]);
    });

    it('an instance the low-activity check reported nothing for is still counted', () => {
      expect(judge(undefined, read({ records: [ec2Record()] })).runUnknownCount).toBe(1);
    });
  });

  it('an instance the low-activity check reported nothing for is one it couldn\'t check, never "not low activity"', () => {
    expect(verdictOf(judge(undefined, read({ records: [ec2Record()] })))).toBe('couldnt_check.idle_unknown:1');
  });

  it('Spot stays excluded whatever AWS says', () => {
    expect(verdictOf(judge(ACTIVE, read({ idleRecords: [idleRecord()] }), [instance({ lifecycle: 'spot' })]))).toBe('excluded.spot:1');
  });
});

describe('AWS\'s idle verdict', () => {
  it.each([
    ['Unattached', { finding: 'Unattached' }],
    ['Unused', { finding: 'Unused' }],
    ['a value DevControl does not know', { finding: 'NotIdle' }],
    ['no finding', { finding: undefined }],
  ])('%s on an instance is couldn\'t check: neither idle nor "not idle"', (_name, overrides) => {
    const result = judge(ACTIVE, read({ records: [ec2Record()], idleRecords: [idleRecord(overrides)] }));
    expect(verdictOf(result)).toBe('couldnt_check.unrecognized:1');
    expect(judge(LOW, read({ records: [ec2Record()], idleRecords: [idleRecord(overrides)] })).lowActivitySignals.size).toBe(0);
  });

  it('two different idle records for one instance are couldn\'t check; the same one twice is one finding', () => {
    expect(verdictOf(judge(ACTIVE, read({ idleRecords: [idleRecord(), idleRecord({ lookBackPeriodInDays: 32 })] })))).toBe('couldnt_check.conflicting_records:1');
    expect(judge(ACTIVE, read({ idleRecords: [idleRecord(), idleRecord()] })).awsIdle).toHaveLength(1);
  });

  it.each([
    ['another account', arn(ID, OTHER_ACCOUNT)], ['another region', arn(ID, ACCOUNT, 'eu-west-1')],
    ['an instance not in this scan', arn('i-0ffffffffffffffff')], ['no ARN', undefined],
  ])('a record of %s is never matched', (_name, resourceArn) => {
    expect(verdictOf(judge(ACTIVE, read({ idleRecords: [idleRecord({ resourceArn })] })))).toBe('not_flagged.no_recommendation:1');
  });

  describe('from the EC2 record alone (idle: True, no idle record)', () => {
    it.each(['OVER_PROVISIONED', 'OPTIMIZED', 'UNDER_PROVISIONED'])('%s: idle, with no figure (the EC2 record\'s own saving is for a resize)', (finding) => {
      const result = judge(ACTIVE, read({ records: [ec2Record({ finding, idle: 'True' })] }));
      expect(verdictOf(result)).toBe('excluded.aws_idle:1');
      expect(awsIdleFindingMetadata(result.awsIdle[0], NOW).aws_idle_estimate).toEqual({ monthly: null, kind: null, source: null, counted_in_totals: false });
    });

    it.each([
      ['a value DevControl does not know elsewhere in the record', { findingReasonCodes: ['Placeholder'] }, 'couldnt_check.unrecognized:1'],
      ['no finding', { finding: undefined }, 'couldnt_check.unrecognized:1'],
      ['stopped when AWS looked', { instanceState: 'stopped' }, 'excluded.stopped:1'],
      ['resized since AWS looked', { currentInstanceType: 'm5.large' }, 'couldnt_check.stale_recommendation:1'],
    ])('%s: no idle finding', (_name, overrides, expected) => {
      expect(verdictOf(judge(ACTIVE, read({ records: [ec2Record({ idle: 'True', ...overrides })] })))).toBe(expected);
    });

    it('a record AWS returned an error for, or two that differ, says nothing about idle', () => {
      expect(verdictOf(judge(ACTIVE, read({ records: [ec2Record({ idle: 'True' })], resourceErrorIdentifiers: [arn()] })))).toBe('couldnt_check.aws_resource_error:1');
      expect(verdictOf(judge(ACTIVE, read({ records: [ec2Record({ idle: 'True' }), ec2Record()] })))).toBe('couldnt_check.conflicting_records:1');
    });
  });
});

describe('FD-D: an instance listed under the idle read\'s errors is couldn\'t check', () => {
  it.each([['its ARN', arn()], ['its bare instance ID', ID]])('by %s: no resize advice and no idle finding, counted, one unknown', (_name, identifier) => {
    for (const awsRead of [read({ records: [ec2Record()] }), read({ records: [ec2Record({ finding: 'OPTIMIZED' })] }), read({ idleRecords: [idleRecord()] })]) {
      const result = judge(ACTIVE, { ...awsRead, idleResourceErrorIdentifiers: [identifier] });
      expect(verdictOf(result)).toBe('couldnt_check.aws_idle_error:1');
      expect([result.unknownResourceIds, result.runUnknownCount]).toEqual([[ID], 1]);
    }
  });

  it('DevControl\'s own low-activity finding stands, with nothing of AWS\'s beside it', () => {
    expect(verdictOf(judge(LOW, read({ records: [ec2Record()], idleResourceErrorIdentifiers: [arn()] })))).toBe('excluded.ec2_idle:1');
  });

  it.each([
    ['another account', arn(ID, OTHER_ACCOUNT)], ['another region', arn(ID, ACCOUNT, 'eu-west-1')],
    ['an instance not in this scan', arn('i-0ffffffffffffffff')], ['another kind of resource', `arn:aws:ec2:${REGION}:${ACCOUNT}:volume/vol-0aaaaaaaaaaaaaaaa`],
  ])('an entry for %s changes nothing', (_name, identifier) => {
    expect(verdictOf(judge(ACTIVE, read({ records: [ec2Record()], idleResourceErrorIdentifiers: [identifier] })))).toBe('flagged:1');
  });

  it('the EC2 read\'s own error list doesn\'t hide AWS\'s idle verdict', () => {
    expect(verdictOf(judge(ACTIVE, read({ idleRecords: [idleRecord()], resourceErrorIdentifiers: [arn()] })))).toBe('excluded.aws_idle:1');
  });
});

describe('P-1: the account\'s state is one state, not N unknown instances', () => {
  const fleet = Array.from({ length: 30 }, (_, i) => instance({ instanceId: `i-0${i.toString(16).padStart(16, '0')}` }));
  it.each(['not_enrolled', 'enrollment_pending', 'enrollment_failed', 'not_available_in_region', 'update_connection', 'not_capable'] as const)('%s with 30 instances: 0 unknown, the state recorded', (state) => {
    for (const outcome of [ACTIVE, { kind: 'couldnt_check', reason: 'cloudwatch_failed' } as const]) {
      const result = judge(outcome, { state }, fleet);
      expect([result.runUnknownCount, result.counts.state, result.counts.evaluated]).toEqual([0, state, 30]);
      // Reconciliation still needs them: the scan says nothing about these instances, so no decision on them ends.
      expect(result.unknownResourceIds).toHaveLength(30);
    }
  });

  it('still analysing: only what the instances themselves left undecided counts', () => {
    const awsRead = { ...read({ idleResourceErrorIdentifiers: [fleet[0].instanceId] }), enrollment: 'active_not_ready' as const };
    const result = judge(ACTIVE, awsRead, fleet);
    expect(result.counts.couldnt_check).toMatchObject({ still_analysing: 29, aws_idle_error: 1 });
    expect([result.runUnknownCount, result.unknownResourceIds.length]).toEqual([1, 30]);
  });
});

describe('the texts are the locked ones, with no dollar amount and no account', () => {
  const rightsizing = (overrides: Record<string, unknown> = {}) => ec2RightsizingDescription(judge(ACTIVE, read({ records: [ec2Record(overrides)] })).flagged[0]);
  const option = (extra: Record<string, unknown>) => [{ rank: 1, instanceType: 'm7g.large', performanceRisk: 2, savingsOpportunity: saving(usd(91)), ...extra }];

  it('rs-desc with everything AWS can send', () => {
    expect(rightsizing({
      findingReasonCodes: ['CPUOverprovisioned', 'MemoryOverprovisioned'], currentPerformanceRisk: 'Low', lastRefreshTimestamp: new Date('2026-12-15T03:00:00.000Z'),
      utilizationMetrics: [{ name: 'Memory', statistic: 'Maximum', value: 20 }],
      recommendationOptions: option({ migrationEffort: 'Medium', platformDifferences: ['Architecture', 'Hypervisor'] }),
    })).toBe(
      "AWS Compute Optimizer recommends m7g.large instead of m5.xlarge. It finds this instance over-provisioned (CPU over-provisioned, memory over-provisioned) from its last 14 days of metrics, last refreshed 2026-12-15."
      + " AWS rates the current size's performance risk low. AWS analysed memory for this instance."
      + ' AWS rates the recommended size\'s performance risk 2 on a scale of 0 to 4, with medium migration effort. AWS notes platform differences for the recommended type: Architecture, Hypervisor. Check the workload before resizing.'
    );
  });

  it('rs-desc with every optional part missing', () => {
    expect(rightsizing({ findingReasonCodes: [], lookBackPeriodInDays: undefined, recommendationOptions: option({}) })).toBe(
      "AWS Compute Optimizer recommends m7g.large instead of m5.xlarge. It finds this instance over-provisioned from AWS's lookback period. AWS didn't have memory data for this instance (that needs the CloudWatch agent)."
      + " AWS rates the recommended size's performance risk 2 on a scale of 0 to 4. Check the workload before resizing."
    );
  });

  it.each([
    ['cpu_peak', "DevControl's own low-activity check found it active: its CPU peaked above 10% in the last 30 days."],
    ['network', "DevControl's own low-activity check found it active: its network traffic was above 5 MB on some days in the last 30."],
    ['load_balancer', "DevControl's own low-activity check doesn't look at instances registered with a load balancer."],
    ['auto_scaling', "DevControl's own low-activity check doesn't look at instances in an Auto Scaling group."],
    ['too_new_or_restarted', "DevControl's own low-activity check needs 30 days of history, and this instance started or restarted more recently."],
    ['cloudwatch_failed', "DevControl's own low-activity check couldn't read this instance's CloudWatch metrics."],
    ['cloudwatch_incomplete', "DevControl's own low-activity check couldn't read this instance's CloudWatch metrics."],
    ['topology_unreadable', "DevControl's own low-activity check couldn't read whether this instance is behind a load balancer or in an Auto Scaling group."],
  ])('aws-idle-desc, %s', (reason, why) => {
    const kind = ['cpu_peak', 'network', 'load_balancer', 'auto_scaling'].includes(reason) ? 'not_low_activity' : 'couldnt_check';
    const [candidate] = judge({ kind, reason } as LowActivityOutcome, read({ idleRecords: [idleRecord()] })).awsIdle;
    expect(awsIdleDescription(candidate)).toBe(`AWS Compute Optimizer reports this instance idle. ${why} Check with its owner before stopping it: an idle reading doesn't prove nothing depends on it.`);
  });
});

describe('what the findings store', () => {
  const idleEstimate = (overrides: Record<string, unknown> = {}) => awsIdleFindingMetadata(judge(ACTIVE, read({ idleRecords: [idleRecord(overrides)] })).awsIdle[0], NOW).aws_idle_estimate;
  const figure = (monthly: unknown, kind: string | null) => ({ monthly, kind, source: null, counted_in_totals: false });

  it.each([
    ['after discounts first', {}, usd(28), 'after'],
    ['On-Demand when AWS sent no after-discounts figure', { savingsOpportunityAfterDiscounts: undefined }, usd(61), 'ondemand'],
    ['an after-discounts $0 is not replaced', { savingsOpportunityAfterDiscounts: saving(usd(0)) }, usd(0), 'after'],
    ['neither', { savingsOpportunity: undefined, savingsOpportunityAfterDiscounts: undefined }, null, null],
    ['another currency, kept as AWS sent it', { savingsOpportunityAfterDiscounts: saving({ currency: 'CNY', value: 300 }) }, { currency: 'CNY', value: 300 }, 'after'],
  ])('AWS\'s idle figure: %s', (_name, overrides, monthly, kind) => {
    expect(idleEstimate(overrides)).toEqual(figure(monthly, kind));
  });

  it('an AWS-only idle finding: the rule, AWS\'s evidence, DevControl\'s outcome and the scan\'s account', () => {
    const metadata = awsIdleFindingMetadata(judge(ACTIVE, read({ idleRecords: [idleRecord()] })).awsIdle[0], NOW);
    expect(metadata).toMatchObject({
      rule_version: 3, rule: { id: 'ec2_rightsizing', version: 3 }, instance_type: 'm5.xlarge', savings_basis: 'aws_estimate',
      devcontrol_low_activity: { kind: 'not_low_activity', reason: 'cpu_peak' }, c4b_server_identity: { aws_account_id: ACCOUNT },
      ec2_rightsizing: { evaluated_at: NOW.toISOString(), source: 'aws_compute_optimizer', aws_evidence: { finding: 'IDLE', look_back_period_days: 14, last_refresh: '2026-12-25T01:00:00.000Z' } },
    });
    expect(metadata).not.toHaveProperty('savings_claim');
    expect(hasLowActivityRuleIdentity(metadata)).toBe(false);
  });

  it('a rightsizing finding stores the account, so its figure can be served for that account only', () => {
    const metadata = ec2RightsizingFindingMetadata(judge(ACTIVE, read({ records: [ec2Record()] })).flagged[0], NOW);
    expect(metadata).toMatchObject({ savings_basis: 'aws_estimate', devcontrol_low_activity: ACTIVE, c4b_server_identity: { aws_account_id: ACCOUNT } });
    const seenFrom = (connectedAwsAccountId: string) => awsMonthlyFigure(ISSUE_EC2_RIGHTSIZING, publicCostMetadata(metadata, { rightsizingVisible: true, connectedAwsAccountId }));
    expect([seenFrom(ACCOUNT), seenFrom(OTHER_ACCOUNT)]).toEqual([41.5, null]);
  });
});

describe('AWS\'s signal beside a low-activity finding (R1, F-1)', () => {
  const BASIS = 'estimated: placeholder basis, byte for byte';
  const finding = (priceSource: string, potentialSavings: number) => ({
    description: 'placeholder text', severity: 'LOW', potentialSavings,
    metadata: { rule_version: LOW_ACTIVITY_RULE.version, rule: { id: LOW_ACTIVITY_RULE.id, version: LOW_ACTIVITY_RULE.version }, low_activity: { evaluated_at: 'placeholder' }, price_source: priceSource, savings_basis: BASIS, savings_claim: { kind: 'full_resource_cost', resource_ids: [ID] } } as Record<string, unknown>,
  });
  const signal = (awsRead: Available): LowActivitySignal => judge(LOW, awsRead).lowActivitySignals.get(ID)!;
  const idle = (overrides: Record<string, unknown> = {}) => signal(read({ idleRecords: [idleRecord(overrides)] }));
  const ADDED = { devcontrol_low_activity: LOW, c4b_server_identity: { aws_account_id: ACCOUNT } };
  const estimate = { monthly: usd(28), kind: 'after', source: null, counted_in_totals: false };

  it('(a) a genuine list price keeps its figure and basis; AWS\'s figure is evidence beside it', () => {
    const before = finding('list_table', 140);
    const frozen = JSON.stringify(before);
    const after = withAwsSignal(before, idle(), ACCOUNT);
    expect(after).toEqual({ ...before, metadata: { ...before.metadata, ...ADDED, aws_idle_estimate: estimate } });
    expect(JSON.stringify(before)).toBe(frozen);
    expect(aggregateEstimatedSavings([{ resource_type: 'EC2', potential_savings: after.potentialSavings, metadata: after.metadata as any }]).total).toBe(140);
  });

  it('(b) the $50 default with an AWS figure: stored at 0 as AWS\'s estimate, the exact original kept, the claim kept (FD-6)', () => {
    const before = finding('default_unlisted_type', 50);
    const after = withAwsSignal(before, idle(), ACCOUNT);
    expect(after).toEqual({ ...before, potentialSavings: 0, metadata: { ...before.metadata, ...ADDED, aws_idle_estimate: estimate, savings_basis: 'aws_estimate', f1_default: { potential_savings: 50, savings_basis: BASIS } } });
    expect(aggregateEstimatedSavings([{ resource_type: 'EC2', potential_savings: after.potentialSavings, metadata: after.metadata as any }]).total).toBe(0);
  });

  it.each([
    ['no figure', { savingsOpportunity: undefined, savingsOpportunityAfterDiscounts: undefined }],
    ['a figure in another currency', { savingsOpportunityAfterDiscounts: saving({ currency: 'CNY', value: 300 }) }],
    ['a $0 figure', { savingsOpportunityAfterDiscounts: saving(usd(0)) }],
  ])('(c) the $50 default with %s: the figure and basis stay as today', (_name, overrides) => {
    const after = withAwsSignal(finding('default_unlisted_type', 50), idle(overrides), ACCOUNT);
    expect([after.potentialSavings, after.metadata.savings_basis]).toEqual([50, BASIS]);
    expect(after.metadata).not.toHaveProperty('f1_default');
  });

  it('AWS over-provisioned: evidence only, even beside the $50 default (its saving is for a resize, not for stopping)', () => {
    const before = finding('default_unlisted_type', 50);
    const after = withAwsSignal(before, signal(read({ records: [ec2Record()] })), ACCOUNT);
    expect(after).toEqual({ ...before, metadata: { ...before.metadata, ...ADDED, aws_rightsizing_signal: { finding: 'OVER_PROVISIONED', recommended_instance_type: 'm5.large', monthly: usd(41.5), kind: 'after', source: 'PublicPricing', counted_in_totals: false } } });
    expect(awsMonthlyFigure(ISSUE_EC2_IDLE_INSTANCE, after.metadata)).toBeNull();
  });

  it('the finding stays the low-activity rule\'s own', () => {
    expect(hasLowActivityRuleIdentity(withAwsSignal(finding('default_unlisted_type', 50), idle(), ACCOUNT).metadata)).toBe(true);
  });
});

describe('what a stored finding must not carry (ON-2 N-1, N-2)', () => {
  const clean = { description: 'AWS Compute Optimizer reports this instance idle. Its network traffic was above 5 MB.', metadata: awsIdleFindingMetadata(judge(ACTIVE, read({ idleRecords: [idleRecord()] })).awsIdle[0], NOW) };
  const over = judge(ACTIVE, read({ records: [ec2Record()] })).flagged[0];
  const rightsizing = { description: ec2RightsizingDescription(over), metadata: ec2RightsizingFindingMetadata(over, NOW) };
  const within = (key: string, value: unknown) => ({ ...rightsizing, metadata: { ...rightsizing.metadata, ec2_rightsizing: { ...(rightsizing.metadata.ec2_rightsizing as object), [key]: value } } });

  it('the findings the rule writes pass', () => {
    expect(storedFindingViolation(clean, ACCOUNT)).toBeNull();
    expect(storedFindingViolation(rightsizing, ACCOUNT)).toBeNull();
    expect(storedFindingViolation({ description: 'text' }, ACCOUNT)).toBeNull();
  });

  it.each([
    ['the account in the text', { ...clean, description: `instance of ${ACCOUNT}` }, 'account_id'],
    ['the account nested in a served key', within('reopened', { from: { arn: arn() } }), 'account_id'],
    ['the account inside AWS\'s evidence', { ...clean, metadata: { ...clean.metadata, aws_idle_estimate: { note: ACCOUNT } } }, 'account_id'],
    ['a dollar amount in the text', { ...clean, description: 'AWS estimate $28/mo' }, 'aws_amount'],
    ['an amount in another currency in the text', { ...clean, description: 'AWS estimate 300 CNY' }, 'aws_amount'],
    ['an amount beside the withheld figures', within('reopened', { from: { monthly: usd(28) } }), 'aws_amount'],
    ['an amount in another served key', { ...clean, metadata: { ...clean.metadata, devcontrol_low_activity: { figure: usd(28) } } }, 'aws_amount'],
  ])('%s is refused', (_name, finding, violation) => {
    expect(storedFindingViolation(finding, ACCOUNT)).toBe(violation);
  });

  it('digits of a longer number are not the account', () => {
    expect(storedFindingViolation({ ...clean, metadata: { ...clean.metadata, low_activity: { worst: Number(`2.${ACCOUNT}`) } } }, ACCOUNT)).toBeNull();
  });
});

describe('every key a customer is served today is still served (ON-2 N-1)', () => {
  // Written out, not read from the contract: a key dropped from the allow-list fails here, whatever the detectors write.
  const SERVED = [
    'allocated_storage_gb', 'allocation_id', 'analysis_window_days', 'autoscaling_state', 'availability_zone', 'avg_duration_ms', 'billing_mode',
    'capacity_change_context', 'cloudwatch_logs_no_retention', 'cloudwatch_logs_unused', 'configuration', 'coverage_basis', 'current_capacity_mode', 'current_iops',
    'current_monthly_cost', 'db_instance_arn', 'db_instance_class', 'dbi_resource_id', 'ebs_old_snapshot', 'ec2_rightsizing', 'eks_extended_support',
    'enabled_rule_count', 'encrypted', 'engine', 'engine_version', 'gp3_included_baseline_iops', 'gp3_included_baseline_throughput_mibps', 'gsi_presence',
    'hours_per_month', 'instance_ids', 'instance_type', 'invocations_30d', 'license_model', 'lifecycle_state', 'low_activity', 'memory_mb', 'min_absolute_advantage_usd',
    'min_low_utilization_interval_percent', 'min_percentage_advantage', 'min_valid_intervals', 'modeled_cost_difference', 'modeled_on_demand_cost',
    'modeled_percentage_difference', 'modeled_provisioned_cost', 'multi_az', 'nat_gateway_idle', 'nominal_intervals', 'on_outposts', 'period_seconds',
    'price_deployment', 'price_engine', 'price_engine_label', 'price_instance_class', 'price_license_model', 'price_per_gb_month', 'price_per_hour', 'price_published',
    'price_region', 'price_source', 'price_version', 'pricing_assumptions', 'proposed_monthly_cost', 'provenance', 'public_ip', 'rds_idle', 'read', 'recommendation',
    'recommended_volume_type', 'reference_utilization_threshold_percent', 'replica_presence', 'reserved_count', 'rule', 'rule_version', 'running_count', 'savings_basis',
    'savings_claim', 'savings_note', 'savings_unrounded_usd', 'scenario_monthly_cost', 'secondary_availability_zone', 'severity_basis', 'severity_cap', 'size_gb',
    'standard_storage_gb', 'storage_type', 'table_age_days', 'table_class', 'uncovered_count', 'usage_state', 'utilization_reference_percent',
    'variability_min_percent_below_peak', 'variability_peak_fraction', 'volume_type', 'write', 'average_cpu', 'cpu_evidence', 'current_instance_class', 'days_analyzed',
    'environment', 'estimated_discount', 'recommended_instance_class', 'devcontrol_low_activity',
  ];
  const NO_EVIDENCE = { rightsizingVisible: false, connectedAwsAccountId: null };

  it('one row with all of them, for a viewer without AWS evidence; the server-only and AWS keys are not among them', () => {
    const served = Object.fromEntries(SERVED.map((key) => [key, `value of ${key}`]));
    const stored = { ...served, aws_idle_estimate: 1, aws_rightsizing_signal: 1, c4b_server_identity: { aws_account_id: ACCOUNT }, f1_default: 1, placeholder_unknown_key: 1 };
    expect(publicCostMetadata(stored, NO_EVIDENCE)).toEqual(served);
    expect(SERVED).toHaveLength(102);
  });
});

describe('one check for both kinds of finding', () => {
  const rec = (issue: string, id: string) => ({ resource_id: id, resource_type: 'EC2', issue, description: '', potential_savings: 0, severity: 'LOW' }) as any;
  const both = (success: boolean) => [
    { issue: ISSUE_EC2_RIGHTSIZING, success, failureReason: 'timeout' as const, recommendations: success ? [rec(ISSUE_EC2_RIGHTSIZING, 'i-1')] : [], unknownResourceIds: ['i-3', 'i-4'], runUnknownCount: 1 },
    { issue: ISSUE_EC2_AWS_IDLE, success, failureReason: 'timeout' as const, recommendations: success ? [rec(ISSUE_EC2_AWS_IDLE, 'i-2')] : [], unknownResourceIds: ['i-3', 'i-4'], runUnknownCount: 1 },
  ];

  it('the run records one check: both kinds detected, the unknown instances once', () => {
    const summary = summarizeDetectors(both(true), true, []);
    expect(summary.checks.map((c) => c.issue)).toEqual([ISSUE_EC2_RIGHTSIZING, 'Reserved Instance Opportunity']);
    expect(summary.checks[0]).toMatchObject({ detected: 2, unknown: 1 });
    expect(summary.unknownResourceCount).toBe(1);
  });

  it('a failure is one failed check', () => {
    expect(summarizeDetectors(both(false), true, [])).toMatchObject({ state: 'partial', failedDetectorCount: 1 });
  });

  it('a hidden AWS-only idle finding is confirmed from that check', () => {
    const run = (issue: string, outcome: 'complete' | 'failed') => ({ id: 'run-1', run_state: 'completed' as const, checks: [{ rule_id: null, issue, outcome, detected: 1, unknown: 0 }] });
    const input = { issue: ISSUE_EC2_AWS_IDLE, decidedAt: '2026-12-25T00:00:00Z', observation: { run_id: 'run-1', outcome: 'detected' as const, observed_at: '2026-12-26T00:00:00Z' } };
    expect(judgeFreshness({ ...input, latestRun: run(ISSUE_EC2_RIGHTSIZING, 'complete') })).toEqual({ state: 'still_detected', reason: null });
    expect(judgeFreshness({ ...input, latestRun: run(ISSUE_EC2_RIGHTSIZING, 'failed') }).reason).toBe('check_failed');
    expect(judgeFreshness({ ...input, latestRun: run(ISSUE_EC2_IDLE_INSTANCE, 'complete') }).reason).toBe('analysis_incomplete');
  });
});
