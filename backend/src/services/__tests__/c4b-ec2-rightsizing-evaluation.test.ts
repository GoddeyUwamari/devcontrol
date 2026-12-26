/**
 * C4b: the EC2 rightsizing rule applied to fixtures (ec2-rightsizing-evaluation.ts). Pure: no
 * AWS, no database. One test per founder ruling (J-1..J-11) and per row of the locked C4
 * fixture matrix (c4a-stage-a.md, Addendum 2), plus the mapping and account-isolation rules.
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import {
  AWS_ESTIMATE_LABEL,
  COMMITMENTS_DISCLOSURE,
  awsMonthlyAmountText,
  ec2ResourceIdentity,
  ec2RightsizingDescription,
  ec2RightsizingDevControlEstimate,
  ec2RightsizingFindingMetadata,
  emptyEc2RightsizingCounts,
  inventoryFromInstances,
  judgeEc2Rightsizing,
  parseInstanceArn,
  rightsizingMembershipLookupIds,
  type Ec2InventoryInstance,
  type Ec2RightsizingCheckCounts,
  type RightsizingInput,
} from '../ec2-rightsizing-evaluation';
import { parseInstanceRecommendation } from '../compute-optimizer-ec2-source';
import type { RightsizingSourceRead } from '../rightsizing-source';
import type { LowActivityOutcome } from '../low-activity-evaluation';
import { EC2_RIGHTSIZING_RULE } from '../../config/ec2-rightsizing-rule';
import { aggregateEstimatedSavings, countSavingsFindings, savingsFigure } from '../estimated-savings';

const ACCOUNT = '123456789012';
const OTHER_ACCOUNT = '111122223333';
const REGION = 'us-east-1';
const A = 'i-0aaaaaaaaaaaaaaaa';
const B = 'i-0bbbbbbbbbbbbbbbb';
const C = 'i-0cccccccccccccccc';
const NOW = new Date('2026-11-29T12:00:00.000Z');
const arn = (id: string, account = ACCOUNT, region = REGION) => `arn:aws:ec2:${region}:${account}:instance/${id}`;

function instance(id: string, overrides: Partial<Ec2InventoryInstance> = {}): Ec2InventoryInstance {
  return {
    instanceId: id, instanceType: 'm5.xlarge', state: 'running', lifecycle: null, tenancy: 'default',
    platformDetails: 'Linux/UNIX', autoScalingTag: false, name: null, ...overrides,
  };
}

/**
 * An AWS InstanceRecommendation in the runbook-confirmed shape (redacted; placeholders only): upper-snake
 * finding, camel-case reason codes, instanceState present, no idle field, no Memory metric,
 * CostExplorerRightsizing, and saving fields on the rank-1 option only (ranks 2-3 omit them).
 */
function raw(id: string, overrides: Record<string, unknown> = {}) {
  return {
    instanceArn: arn(id),
    accountId: ACCOUNT,
    currentInstanceType: 'm5.xlarge',
    instanceState: 'running',
    finding: 'OVER_PROVISIONED',
    findingReasonCodes: ['CPUOverprovisioned'],
    currentPerformanceRisk: 'VeryLow',
    lookBackPeriodInDays: 14,
    lastRefreshTimestamp: new Date('2026-11-27T01:06:38.675Z'),
    recommendationSources: [{ recommendationSourceType: 'Ec2Instance' }],
    effectiveRecommendationPreferences: { savingsEstimationMode: { source: 'CostExplorerRightsizing' } },
    recommendationOptions: [
      { rank: 2, instanceType: 'r5.large', performanceRisk: 1.5, migrationEffort: 'Low', platformDifferences: [] },
      {
        rank: 1, instanceType: 'm5.large', performanceRisk: 1, migrationEffort: 'VeryLow', platformDifferences: [],
        savingsOpportunity: { estimatedMonthlySavings: { currency: 'USD', value: 70.08 } },
      },
      { rank: 3, instanceType: 't3.xlarge', performanceRisk: 2, migrationEffort: 'Medium', platformDifferences: ['Hypervisor'] },
    ],
    ...overrides,
  };
}

type AvailableRead = Extract<RightsizingSourceRead, { state: 'available' }>;
const available = (...records: unknown[]): AvailableRead => ({ state: 'available', records: records.map(parseInstanceRecommendation), idleRecords: [], resourceErrorIdentifiers: [], idleResourceErrorIdentifiers: [] });
/** The low-activity check's verdicts by ec2ResourceIdentity; an instance in neither set was judged not low activity (its CPU peaked). */
interface Idle { flagged: ReadonlySet<string>; unknown: ReadonlySet<string> }
const noIdle: Idle = { flagged: new Set<string>(), unknown: new Set<string>() };
function outcomes(inventory: readonly Ec2InventoryInstance[], idle: Idle): RightsizingInput['lowActivity'] {
  return new Map<string, LowActivityOutcome>([
    ...inventory.map((i): [string, LowActivityOutcome] => [ec2ResourceIdentity(REGION, i.instanceId), { kind: 'not_low_activity', reason: 'cpu_peak' }]),
    ...[...idle.unknown].map((id): [string, LowActivityOutcome] => [id, { kind: 'couldnt_check', reason: 'cloudwatch_incomplete' }]),
    ...[...idle.flagged].map((id): [string, LowActivityOutcome] => [id, { kind: 'low_activity', reason: null }]),
  ]);
}
const noMembers = { ok: true as const, memberIds: new Set<string>() };

function run({ idle = noIdle, ...overrides }: Partial<RightsizingInput> & { idle?: Idle } = {}, membership: Parameters<typeof judgeEc2Rightsizing>[1] = noMembers) {
  const inventory = overrides.inventory ?? [instance(A)];
  const input: RightsizingInput = { region: REGION, scanAccountId: ACCOUNT, inventory, lowActivity: outcomes(inventory, idle), read: available(raw(A)), ...overrides };
  return judgeEc2Rightsizing(input, membership);
}

function sumOf(record: Record<string, number>): number {
  return Object.values(record).reduce((n, v) => n + v, 0);
}
/** Every evaluated instance is counted exactly once. */
function expectBalanced(counts: Ec2RightsizingCheckCounts) {
  expect(counts.flagged + sumOf(counts.not_flagged) + sumOf(counts.excluded) + sumOf(counts.couldnt_check)).toBe(counts.evaluated);
  expect(sumOf(counts.priced.no_devcontrol_estimate) + counts.priced.devcontrol_estimate).toBe(counts.flagged);
}

describe('matrix 1: an over-provisioned running instance is a finding, with provenance', () => {
  it('flags it with AWS\'s rank-1 option and no DevControl estimate', () => {
    const result = run();
    expect(result.flagged).toHaveLength(1);
    expect(result.flagged[0].option).toMatchObject({ rank: 1, instanceType: 'm5.large', performanceRisk: 1 });
    expect(result.flagged[0].estimate).toEqual({
      kind: 'none', reason: 'no_regional_price_source',
      dimensions: { region: REGION, current_instance_type: 'm5.xlarge', recommended_instance_type: 'm5.large', operating_system: 'Linux/UNIX', tenancy: 'default', running: true },
    });
    expect(result.counts).toMatchObject({ state: 'checked', evaluated: 1, flagged: 1, aws_estimate_present: 1 });
    expect(result.counts.priced.no_devcontrol_estimate.no_regional_price_source).toBe(1);
    expect(result.unknownResourceIds).toEqual([]);
    expectBalanced(result.counts);
  });

  it('the finding text is the locked one (rs-desc): the recommendation, AWS\'s evidence and its qualifications, and no dollar amount', () => {
    const text = ec2RightsizingDescription(run().flagged[0]);
    expect(text).toBe(
      "AWS Compute Optimizer recommends m5.large instead of m5.xlarge. It finds this instance over-provisioned (CPU over-provisioned) from its last 14 days of metrics, last refreshed 2026-11-27."
      + " AWS rates the current size's performance risk very low. AWS didn't have memory data for this instance (that needs the CloudWatch agent)."
      + " AWS rates the recommended size's performance risk 1 on a scale of 0 to 4, with very low migration effort. Check the workload before resizing."
    );
    // The commitments caveat is kept with the evidence; the card shows it under the figure (fig-basis).
    expect((ec2RightsizingFindingMetadata(run().flagged[0], NOW).ec2_rightsizing as any).disclosure).toBe(COMMITMENTS_DISCLOSURE);
    expect(text).not.toMatch(/guarantee|will save|oversized|\$/i);
  });

  it('no DevControl dollar figure anywhere a total reads: AWS\'s figure is evidence, never counted', () => {
    const candidate = run().flagged[0];
    const metadata = ec2RightsizingFindingMetadata(candidate, NOW);
    expect(metadata.savings_basis).toBe('aws_estimate');
    expect(metadata).not.toHaveProperty('savings_claim');
    expect(metadata.provenance).toEqual(['aws_evidence', 'aws_recommendation', 'devcontrol_price_calculation', 'devcontrol_finding']);
    const details = metadata.ec2_rightsizing as Record<string, any>;
    expect(details.aws_compute_optimizer_estimate).toEqual({
      label: AWS_ESTIMATE_LABEL, on_demand_monthly: { currency: 'USD', value: 70.08 }, after_discounts_monthly: null,
      savings_estimation_source: 'CostExplorerRightsizing', counted_in_totals: false,
    });
    expect(details.devcontrol_price_calculation).toMatchObject({ outcome: 'no_devcontrol_estimate', reason: 'no_regional_price_source' });
    expect(details.aws_recommendation.other_options).toEqual([{ rank: 2, instance_type: 'r5.large' }, { rank: 3, instance_type: 't3.xlarge' }]);
    const row = { resource_type: 'EC2', potential_savings: 0, metadata };
    expect(savingsFigure(row)).toEqual({ kind: 'none' });
    expect(aggregateEstimatedSavings([row]).total).toBe(0);
    expect(countSavingsFindings([row])).toEqual({ estimatedFindings: 0, ceilingFindings: 0, unestimatedFindings: 1 });
    expect(metadata.rule).toEqual(JSON.parse(JSON.stringify(EC2_RIGHTSIZING_RULE)));
  });
});

describe('matrix 2 and J-3: only OVER_PROVISIONED is a finding', () => {
  it.each([
    ['UNDER_PROVISIONED', 'under_provisioned'],
    ['OPTIMIZED', 'optimized'],
  ])('%s is not flagged (%s)', (finding, reason) => {
    const result = run({ read: available(raw(A, { finding })) });
    expect(result.flagged).toEqual([]);
    expect(result.counts.not_flagged[reason as 'under_provisioned' | 'optimized']).toBe(1);
    expect(result.unknownResourceIds).toEqual([]);
    expectBalanced(result.counts);
  });

  it.each(['Overprovisioned', 'Underprovisioned', 'Optimized', 'NotOptimized', 'NOT_OPTIMIZED'])(
    '%s (not a runbook-confirmed value) is couldn\'t check, never a finding and never Optimized',
    (finding) => {
      const result = run({ read: available(raw(A, { finding })) });
      expect(result.flagged).toEqual([]);
      expect(result.counts.couldnt_check.unrecognized).toBe(1);
      expect(result.counts.not_flagged.optimized).toBe(0);
      expect(result.unknownResourceIds).toEqual([A]);
    }
  );

  it('runbook-confirmed: an UNDER_PROVISIONED t2.micro whose rank-1 t3.micro carries a $0.876/mo AWS saving is no finding (by finding, never by savings presence)', () => {
    const underWithSaving = raw(A, {
      currentInstanceType: 't2.micro',
      finding: 'UNDER_PROVISIONED',
      findingReasonCodes: ['CPUUnderprovisioned', 'EBSIOPSUnderprovisioned', 'EBSThroughputUnderprovisioned'],
      currentPerformanceRisk: 'Medium',
      recommendationOptions: [
        { rank: 1, instanceType: 't3.micro', performanceRisk: 1, migrationEffort: 'VeryLow', platformDifferences: [], savingsOpportunity: { estimatedMonthlySavings: { currency: 'USD', value: 0.876 } } },
        { rank: 2, instanceType: 't3.small', performanceRisk: 1, migrationEffort: 'VeryLow', platformDifferences: [] },
        { rank: 3, instanceType: 't3.medium', performanceRisk: 1, migrationEffort: 'VeryLow', platformDifferences: [] },
      ],
    });
    const result = run({ inventory: [instance(A, { instanceType: 't2.micro' })], read: available(underWithSaving) });
    expect(result.flagged).toEqual([]);
    expect(result.counts.not_flagged.under_provisioned).toBe(1);
    expect(result.counts.aws_estimate_present).toBe(0);
    expect(result.unknownResourceIds).toEqual([]);
  });

  it('the finding is classified FIRST: an UNDER_PROVISIONED record is not flagged even when a savings or option field is unusual', () => {
    const odd = raw(A, {
      finding: 'UNDER_PROVISIONED',
      recommendationOptions: [{ rank: 1, instanceType: 'm5.large', performanceRisk: 1, savingsOpportunity: { estimatedMonthlySavings: { currency: 'EUR', value: 3 } } }],
    });
    expect(run({ read: available(odd) }).counts.not_flagged.under_provisioned).toBe(1);
  });
});

describe('J-9: an unknown value anywhere skips the whole finding, counted as couldn\'t check', () => {
  it.each([
    ['finding', { finding: 'Rightsized' }],
    ['missing finding', { finding: undefined }],
    ['reason code', { findingReasonCodes: ['CPUOverprovisioned', 'QuantumOverprovisioned'] }],
    ['rank-1 platform difference', { recommendationOptions: [{ rank: 1, instanceType: 'm5.large', performanceRisk: 1, platformDifferences: ['Colour'] }] }],
    ['lower-rank platform difference', { recommendationOptions: [
      { rank: 1, instanceType: 'm5.large', performanceRisk: 1, platformDifferences: [] },
      { rank: 2, instanceType: 'r5.large', performanceRisk: 1, platformDifferences: ['Colour'] },
    ] }],
    ['instance state', { instanceState: 'hibernating' }],
    ['migration effort', { recommendationOptions: [{ rank: 1, instanceType: 'm5.large', performanceRisk: 1, migrationEffort: 'Trivial' }] }],
    ['recommendation source type', { recommendationSources: [{ recommendationSourceType: 'Mainframe' }] }],
    ['savings estimation source', { effectiveRecommendationPreferences: { savingsEstimationMode: { source: 'Psychic' } } }],
    ['currency', { recommendationOptions: [{ rank: 1, instanceType: 'm5.large', performanceRisk: 1, savingsOpportunity: { estimatedMonthlySavings: { currency: 'EUR', value: 3 } } }] }],
    ['idle value', { idle: 'Maybe' }],
    ['current performance risk', { currentPerformanceRisk: 'Extreme' }],
  ])('unknown %s', (_label, overrides) => {
    const result = run({ read: available(raw(A, overrides)) });
    expect(result.flagged).toEqual([]);
    expect(result.counts.couldnt_check.unrecognized).toBe(1);
    expect(result.counts.not_flagged).toEqual({ under_provisioned: 0, optimized: 0, no_recommendation: 0 });
    expect(result.unknownResourceIds).toEqual([A]);
    expectBalanced(result.counts);
  });
});

describe('matrix 3 and J-4: ec2_idle wins, decided before anything is persisted', () => {
  it('an instance ec2_idle flagged gets no rightsizing finding; the same canonical identity is used', () => {
    const idle = { flagged: new Set([ec2ResourceIdentity(REGION, A)]), unknown: new Set<string>() };
    const result = run({ idle });
    expect(result.flagged).toEqual([]);
    expect(result.counts.excluded.ec2_idle).toBe(1);
    expect(result.unknownResourceIds).toEqual([]);
    expect(ec2ResourceIdentity(REGION, A)).toBe(`EC2|${REGION}|${A}`);
  });

  it('an instance ec2_idle couldn\'t check is couldn\'t check here too (idle might still win)', () => {
    const result = run({ idle: { flagged: new Set(), unknown: new Set([ec2ResourceIdentity(REGION, A)]) } });
    expect(result.flagged).toEqual([]);
    expect(result.counts.couldnt_check.idle_unknown).toBe(1);
    expect(result.unknownResourceIds).toEqual([A]);
  });

  it('idle in another region is a different identity: it does not suppress this region\'s instance', () => {
    expect(run({ idle: { flagged: new Set([ec2ResourceIdentity('eu-west-1', A)]), unknown: new Set() } }).flagged).toHaveLength(1);
  });

  it('AWS\'s own idle flag also suppresses rightsizing: the AWS-only idle finding takes the instance (B3)', () => {
    const result = run({ read: available(raw(A, { idle: 'True' })) });
    expect(result.flagged).toEqual([]);
    expect(result.awsIdle.map((c) => c.instance.instanceId)).toEqual([A]);
    expect(result.counts.excluded.aws_idle).toBe(1);
  });
});

describe('matrix 4 and J-2: Spot, stopped and Auto Scaling group members are excluded and counted', () => {
  it('Spot is excluded, whatever AWS says', () => {
    const result = run({ inventory: [instance(A, { lifecycle: 'spot' })] });
    expect(result.flagged).toEqual([]);
    expect(result.counts.excluded.spot).toBe(1);
  });

  it('other purchase options are excluded; an unknown lifecycle is couldn\'t check', () => {
    expect(run({ inventory: [instance(A, { lifecycle: 'capacity-block' })] }).counts.excluded.other_purchase_option).toBe(1);
    expect(run({ inventory: [instance(A, { lifecycle: 'teleported' })] }).counts.couldnt_check.unrecognized).toBe(1);
  });

  it('stopped in this scan\'s listing is excluded; a missing state is couldn\'t check', () => {
    expect(run({ inventory: [instance(A, { state: 'stopped' })] }).counts.excluded.stopped).toBe(1);
    expect(run({ inventory: [instance(A, { state: null })] }).counts.couldnt_check.unrecognized).toBe(1);
  });

  it('stopped when AWS generated the recommendation is excluded', () => {
    const result = run({ read: available(raw(A, { instanceState: 'stopped' })) });
    expect(result.flagged).toEqual([]);
    expect(result.counts.excluded.stopped).toBe(1);
  });

  it('an Auto Scaling group member is excluded and counted: by tag, by membership read, or by AWS\'s source type', () => {
    expect(run({ inventory: [instance(A, { autoScalingTag: true })] }).counts.excluded.auto_scaling_group).toBe(1);
    expect(run({}, { ok: true, memberIds: new Set([A]) }).counts.excluded.auto_scaling_group).toBe(1);
    expect(run({ read: available(raw(A, { recommendationSources: [{ recommendationSourceType: 'AutoScalingGroup' }] })) }).counts.excluded.auto_scaling_group).toBe(1);
  });

  it('an unreadable membership is couldn\'t check, never assumed not a member', () => {
    const result = run({}, { ok: false });
    expect(result.flagged).toEqual([]);
    expect(result.counts.couldnt_check.asg_unreadable).toBe(1);
    expect(result.unknownResourceIds).toEqual([A]);
  });

  it('membership is read only for the instances that would otherwise be flagged', () => {
    const input: RightsizingInput = {
      region: REGION, scanAccountId: ACCOUNT, lowActivity: outcomes([instance(A), instance(B), instance(C)], noIdle),
      inventory: [instance(A), instance(B), instance(C, { lifecycle: 'spot' })],
      read: available(raw(A), raw(B, { finding: 'OPTIMIZED' }), raw(C)),
    };
    expect(rightsizingMembershipLookupIds(input)).toEqual([A]);
  });
});

describe('matrix 6, 8, 7: account-level states never read as "no savings" or "no recommendations"', () => {
  it.each(['not_enrolled', 'enrollment_pending', 'enrollment_failed', 'not_available_in_region', 'update_connection'] as const)(
    '%s: no finding; every undecided instance is couldn\'t check and the state is recorded',
    (state) => {
      const result = run({ inventory: [instance(A), instance(B, { lifecycle: 'spot' })], read: { state } });
      expect(result.flagged).toEqual([]);
      expect(result.counts.state).toBe(state);
      expect(result.counts.couldnt_check.no_aws_evidence).toBe(1);
      expect(result.counts.not_flagged.no_recommendation).toBe(0);
      expect(result.counts.not_flagged.optimized).toBe(0);
      expect(result.counts.excluded.spot).toBe(1);
      // Still undecided for reconciliation (a decision on it stays open), but no unknown resource of the run (P-1).
      expect(result.unknownResourceIds).toEqual([A]);
      expect(result.runUnknownCount).toBe(0);
      expectBalanced(result.counts);
    }
  );
});

describe('matrix 11: enrolled, no recommendation for an instance', () => {
  it('the instance is simply absent: not flagged, no error, not unknown', () => {
    const result = run({ inventory: [instance(A), instance(B)], read: available(raw(A)) });
    expect(result.flagged.map((c) => c.instance.instanceId)).toEqual([A]);
    expect(result.counts.not_flagged.no_recommendation).toBe(1);
    expect(result.unknownResourceIds).toEqual([]);
  });

  it('an errors[] entry for the instance is couldn\'t check, not "no recommendation"', () => {
    const read: AvailableRead = { state: 'available', records: [], idleRecords: [], resourceErrorIdentifiers: [arn(A)], idleResourceErrorIdentifiers: [] };
    const result = run({ read });
    expect(result.counts.couldnt_check.aws_resource_error).toBe(1);
    expect(result.counts.not_flagged.no_recommendation).toBe(0);
  });
});

describe('matrix 12: multiple options and records', () => {
  it('the rank-1 option is chosen whatever the order, never the cheapest or the first', () => {
    const result = run();
    expect(result.flagged[0].option.instanceType).toBe('m5.large');
  });

  it.each([
    ['no rank-1 option', [{ rank: 2, instanceType: 'm5.large', performanceRisk: 1 }]],
    ['two rank-1 options', [{ rank: 1, instanceType: 'm5.large', performanceRisk: 1 }, { rank: 1, instanceType: 'r5.large', performanceRisk: 1 }]],
    ['rank-1 without a type', [{ rank: 1, performanceRisk: 1 }]],
    ['rank-1 same as current', [{ rank: 1, instanceType: 'm5.xlarge', performanceRisk: 0 }]],
    ['risk above 4', [{ rank: 1, instanceType: 'm5.large', performanceRisk: 5 }]],
    ['no risk', [{ rank: 1, instanceType: 'm5.large' }]],
  ])('%s is couldn\'t check (invalid options)', (_label, recommendationOptions) => {
    const result = run({ read: available(raw(A, { recommendationOptions })) });
    expect(result.flagged).toEqual([]);
    expect(result.counts.couldnt_check.invalid_options).toBe(1);
  });

  it('the same record twice is one finding (deduplicated)', () => {
    const result = run({ read: available(raw(A), raw(A)) });
    expect(result.flagged).toHaveLength(1);
    expect(result.counts.flagged).toBe(1);
  });

  it('two different records for one instance are couldn\'t check, never a guess', () => {
    const result = run({ read: available(raw(A), raw(A, { currentInstanceType: 'm5.2xlarge' })) });
    expect(result.flagged).toEqual([]);
    expect(result.counts.couldnt_check.conflicting_records).toBe(1);
  });

  it('AWS\'s current type differs from the listed type (resized since): couldn\'t check', () => {
    const result = run({ inventory: [instance(A, { instanceType: 'm5.2xlarge' })] });
    expect(result.counts.couldnt_check.stale_recommendation).toBe(1);
  });
});

describe('mapping and isolation (Stage A §F): only this scan\'s account, region and listing', () => {
  it('a recommendation for an instance not in this scan\'s inventory is ignored and counted', () => {
    const result = run({ inventory: [instance(A)], read: available(raw(A), raw(B)) });
    expect(result.flagged.map((c) => c.instance.instanceId)).toEqual([A]);
    expect(result.counts.ignored.not_in_inventory).toBe(1);
    expect(result.counts.evaluated).toBe(1);
  });

  it('another account\'s record is ignored even when its instance ID is in this scan\'s listing (another organization\'s data never mixed)', () => {
    const otherOrgRecord = raw(A, { instanceArn: arn(A, OTHER_ACCOUNT), accountId: OTHER_ACCOUNT });
    const result = run({ read: available(otherOrgRecord) });
    expect(result.flagged).toEqual([]);
    expect(result.counts.ignored.account_mismatch).toBe(1);
    expect(result.counts.not_flagged.no_recommendation).toBe(1);
    // The other organization's own scan sees it, and only its own.
    const theirs = run({ scanAccountId: OTHER_ACCOUNT, read: available(otherOrgRecord, raw(A)) });
    expect(theirs.flagged).toHaveLength(1);
    expect(theirs.flagged[0].record.accountId).toBe(OTHER_ACCOUNT);
    expect(theirs.counts.ignored.account_mismatch).toBe(1);
  });

  it('an accountId field that differs from the ARN\'s is ignored', () => {
    expect(run({ read: available(raw(A, { accountId: OTHER_ACCOUNT })) }).counts.ignored.account_mismatch).toBe(1);
  });

  it('another region\'s ARN is ignored', () => {
    expect(run({ read: available(raw(A, { instanceArn: arn(A, ACCOUNT, 'eu-west-1') })) }).counts.ignored.region_mismatch).toBe(1);
  });

  it.each([
    ['aws-cn partition', `arn:aws-cn:ec2:cn-north-1:${ACCOUNT}:instance/${A}`],
    ['malformed', 'not-an-arn'],
    ['not an instance', `arn:aws:ec2:${REGION}:${ACCOUNT}:volume/vol-1234567890abcdef0`],
    ['missing', undefined],
  ])('%s ARN is unmappable', (_label, instanceArn) => {
    expect(run({ read: available(raw(A, { instanceArn })) }).counts.ignored.unmappable).toBe(1);
  });

  it('parseInstanceArn reads only the aws partition', () => {
    expect(parseInstanceArn(arn(A))).toEqual({ region: REGION, accountId: ACCOUNT, instanceId: A });
    expect(parseInstanceArn(`arn:aws-us-gov:ec2:us-gov-west-1:${ACCOUNT}:instance/${A}`)).toBeNull();
  });

  it('the counts carry no instance identifiers', () => {
    const result = run({ inventory: [instance(A), instance(B)], read: available(raw(A), raw(C)) });
    expect(JSON.stringify(result.counts)).not.toMatch(/i-0|arn:|\d{12}/);
  });
});

describe('matrix 9 and J-1: pricing never becomes $0; missing dimensions are named', () => {
  const dims = { region: REGION, current_instance_type: 'm5.xlarge', recommended_instance_type: 'm5.large', operating_system: 'Linux/UNIX', tenancy: 'default', running: true };

  it.each([
    ['instance_type_unknown', { recommended_instance_type: null }],
    ['operating_system_unknown', { operating_system: null }],
    ['tenancy_unknown', { tenancy: null }],
    ['tenancy_not_default', { tenancy: 'dedicated' }],
    ['no_regional_price_source', {}],
  ])('%s', (reason, overrides) => {
    expect(ec2RightsizingDevControlEstimate({ ...dims, ...overrides })).toEqual({ kind: 'none', reason, dimensions: { ...dims, ...overrides } });
  });

  it('a flagged instance with no OS in the listing has no DevControl estimate, with that reason, never $0', () => {
    const result = run({ inventory: [instance(A, { platformDetails: null })] });
    expect(result.flagged[0].estimate.reason).toBe('operating_system_unknown');
    expect(result.counts.priced.no_devcontrol_estimate.operating_system_unknown).toBe(1);
    expect((ec2RightsizingFindingMetadata(result.flagged[0], NOW).ec2_rightsizing as any).devcontrol_price_calculation).toMatchObject({ outcome: 'no_devcontrol_estimate', reason: 'operating_system_unknown' });
    expect(ec2RightsizingDescription(result.flagged[0])).not.toContain('$');
  });

  it('the evaluation never reads the us-east-1 list-price table or its $50 default', () => {
    const source = readFileSync(join(__dirname, '..', 'ec2-rightsizing-evaluation.ts'), 'utf8');
    const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    expect(code).not.toMatch(/EC2_MONTHLY_LIST_PRICES|EC2_UNLISTED_DEFAULT_MONTHLY_COST|estimateEC2Cost|cost-optimization\.service/);
  });
});

describe('matrix 10: AWS\'s figure as text', () => {
  it.each([
    [{ currency: 'USD', value: 70.08 }, '$70/mo'],
    [{ currency: 'USD', value: 0.42 }, '$0.42/mo'],
    [{ currency: 'USD', value: 0.004 }, 'less than $0.01/mo'],
    [{ currency: 'USD', value: 0 }, null],
    [{ currency: 'USD', value: -3 }, null],
    [{ currency: 'CNY', value: 50 }, null],
    [null, null],
  ] as const)('%p -> %p (never $0)', (amount, text) => {
    expect(awsMonthlyAmountText(amount as any)).toBe(text);
  });

  it('a genuine sub-cent AWS figure keeps its original amount in metadata', () => {
    const recommendationOptions = [{ rank: 1, instanceType: 'm5.large', performanceRisk: 1, savingsOpportunity: { estimatedMonthlySavings: { currency: 'USD', value: 0.004 } } }];
    const candidate = run({ read: available(raw(A, { recommendationOptions })) }).flagged[0];
    expect(ec2RightsizingDescription(candidate)).not.toContain('$');
    expect((ec2RightsizingFindingMetadata(candidate, NOW).ec2_rightsizing as any).aws_compute_optimizer_estimate.on_demand_monthly).toEqual({ currency: 'USD', value: 0.004 });
  });

  it('no AWS figure is stored as none, and never $0', () => {
    const recommendationOptions = [{ rank: 1, instanceType: 'm5.large', performanceRisk: 1 }];
    const candidate = run({ read: available(raw(A, { recommendationOptions })) }).flagged[0];
    expect((ec2RightsizingFindingMetadata(candidate, NOW).ec2_rightsizing as any).aws_compute_optimizer_estimate).toMatchObject({ on_demand_monthly: null, after_discounts_monthly: null });
    expect(ec2RightsizingDescription(candidate)).not.toContain('$');
  });

  it('both AWS figures are labelled AWS\'s, the after-discounts one as such', () => {
    const recommendationOptions = [{
      rank: 1, instanceType: 'm5.large', performanceRisk: 1,
      savingsOpportunity: { estimatedMonthlySavings: { currency: 'USD', value: 70 } },
      savingsOpportunityAfterDiscounts: { estimatedMonthlySavings: { currency: 'USD', value: 41 } },
    }];
    const candidate = run({ read: available(raw(A, { recommendationOptions })) }).flagged[0];
    expect((ec2RightsizingFindingMetadata(candidate, NOW).ec2_rightsizing as any).aws_compute_optimizer_estimate).toEqual({
      label: AWS_ESTIMATE_LABEL, on_demand_monthly: { currency: 'USD', value: 70 }, after_discounts_monthly: { currency: 'USD', value: 41 },
      savings_estimation_source: 'CostExplorerRightsizing', counted_in_totals: false,
    });
    expect(ec2RightsizingDescription(candidate)).not.toMatch(/\$|70|41/);
  });
});

describe('runbook-confirmed shapes (fixture coverage, not a contract)', () => {
  it('rank 1 is chosen by rank; ranks 2-3 with no saving fields carry no AWS figure, never $0', () => {
    const candidate = run().flagged[0];
    expect(candidate.option.rank).toBe(1);
    expect(candidate.otherOptions).toEqual([{ rank: 2, instance_type: 'r5.large' }, { rank: 3, instance_type: 't3.xlarge' }]);
    expect(candidate.record.options.filter((o) => o.rank !== 1).map((o) => [o.awsOnDemandMonthlySavings, o.awsAfterDiscountsMonthlySavings])).toEqual([[null, null], [null, null]]);
    expect(ec2RightsizingDescription(candidate)).not.toContain('$');
  });

  it('a rank-1 option without saving fields: still a finding (by finding), with no AWS figure', () => {
    const recommendationOptions = [
      { rank: 1, instanceType: 'm5.large', performanceRisk: 1, migrationEffort: 'VeryLow', platformDifferences: [] },
      { rank: 2, instanceType: 'r5.large', performanceRisk: 1, migrationEffort: 'Low', platformDifferences: [] },
    ];
    const result = run({ read: available(raw(A, { recommendationOptions })) });
    expect(result.flagged).toHaveLength(1);
    expect(result.counts.aws_estimate_present).toBe(0);
    expect((ec2RightsizingFindingMetadata(result.flagged[0], NOW).ec2_rightsizing as any).aws_compute_optimizer_estimate).toMatchObject({ on_demand_monthly: null, after_discounts_monthly: null });
  });

  it('an absent idle field is not read as idle: the finding stands; AWS idle False is the same', () => {
    expect(run().flagged).toHaveLength(1);
    expect(run({ read: available(raw(A, { idle: 'False' })) }).flagged).toHaveLength(1);
  });

  it('no Memory metric: the finding says AWS had no memory data; CostExplorerRightsizing with savings present is labelled AWS\'s', () => {
    const candidate = run().flagged[0];
    expect(ec2RightsizingDescription(candidate)).toContain("AWS didn't have memory data for this instance (that needs the CloudWatch agent).");
    expect((ec2RightsizingFindingMetadata(candidate, NOW).ec2_rightsizing as any).aws_compute_optimizer_estimate).toMatchObject({ label: AWS_ESTIMATE_LABEL, savings_estimation_source: 'CostExplorerRightsizing' });
  });

  it('an empty errors[] changes nothing', () => {
    const read: AvailableRead = { ...available(raw(A)), resourceErrorIdentifiers: [] };
    expect(run({ read }).flagged).toHaveLength(1);
  });
});

describe('inventory and counts', () => {
  it('reads the listing\'s own fields', () => {
    expect(inventoryFromInstances([{
      InstanceId: A, InstanceType: 'm5.xlarge', State: { Name: 'running' }, InstanceLifecycle: 'spot',
      Placement: { Tenancy: 'default' }, PlatformDetails: 'Linux/UNIX',
      Tags: [{ Key: 'aws:autoscaling:groupName', Value: 'placeholder-asg' }, { Key: 'Name', Value: 'placeholder-name' }],
    } as any, { InstanceType: 'm5.large' } as any])).toEqual([{
      instanceId: A, instanceType: 'm5.xlarge', state: 'running', lifecycle: 'spot', tenancy: 'default',
      platformDetails: 'Linux/UNIX', autoScalingTag: true, name: 'placeholder-name', launchTime: null,
    }]);
    // PR-2: LaunchTime is kept (ISO) for the too-new count.
    expect(inventoryFromInstances([{ InstanceId: B, LaunchTime: new Date('2026-11-28T00:00:00.000Z') } as any])[0].launchTime).toBe('2026-11-28T00:00:00.000Z');
  });

  it('a mixed fleet balances: every instance once', () => {
    const result = run({
      inventory: [instance(A), instance(B), instance(C, { lifecycle: 'spot' }), instance('i-0dddddddddddddddd'), instance('i-0eeeeeeeeeeeeeeee')],
      idle: { flagged: new Set([ec2ResourceIdentity(REGION, 'i-0eeeeeeeeeeeeeeee')]), unknown: new Set() },
      read: available(raw(A), raw(B, { finding: 'UNDER_PROVISIONED' }), raw('i-0dddddddddddddddd', { finding: 'Rightsized' }), raw('i-0eeeeeeeeeeeeeeee'), raw('i-0ffffffffffffffff')),
    });
    expect(result.counts).toMatchObject({ evaluated: 5, flagged: 1 });
    expect(result.counts.not_flagged.under_provisioned).toBe(1);
    expect(result.counts.excluded).toMatchObject({ spot: 1, ec2_idle: 1 });
    expect(result.counts.couldnt_check.unrecognized).toBe(1);
    expect(result.counts.ignored.not_in_inventory).toBe(1);
    expectBalanced(result.counts);
  });

  it('the empty counts start at zero for every reason', () => {
    const counts = emptyEc2RightsizingCounts();
    expect(counts.state).toBe('checked');
    expect([counts.flagged, ...Object.values(counts.not_flagged), ...Object.values(counts.excluded), ...Object.values(counts.couldnt_check), ...Object.values(counts.ignored)].every((n) => n === 0)).toBe(true);
  });
});

describe('Compute Optimizer PR-2: still analysing (active_not_ready) and too new', () => {
  const HOUR = 60 * 60 * 1000;
  const launched = (hoursAgo: number) => new Date(NOW.getTime() - hoursAgo * HOUR).toISOString();

  it('an instance with no record, launched less than 30 hours ago, is excluded as too new (never "no recommendation")', () => {
    const result = run({ inventory: [instance(A, { launchTime: launched(29.9) })], read: available(), now: NOW });
    expect(result.counts.excluded.too_new).toBe(1);
    expect(result.counts.not_flagged.no_recommendation).toBe(0);
    expect(result.unknownResourceIds).toEqual([]);
    expectBalanced(result.counts);
  });

  it('30 hours or older, an unknown launch time, or no clock: no recommendation as before', () => {
    for (const overrides of [
      { inventory: [instance(A, { launchTime: launched(30) })], now: NOW },
      { inventory: [instance(A, { launchTime: null })], now: NOW },
      { inventory: [instance(A, { launchTime: launched(1) })] },
    ]) {
      const result = run({ read: available(), ...overrides });
      expect(result.counts.not_flagged.no_recommendation).toBe(1);
      expect(result.counts.excluded.too_new).toBe(0);
    }
  });

  it('a too-new instance that does have a record is judged on it', () => {
    const result = run({ inventory: [instance(A, { launchTime: launched(1) })], now: NOW });
    expect(result.counts.flagged).toBe(1);
    expect(result.counts.excluded.too_new).toBe(0);
  });

  it('while AWS is still analysing (Active < 24 h), an instance with no record is couldn\'t check (still analysing), never "no recommendation"', () => {
    const read: AvailableRead = { ...available(raw(B)), enrollment: 'active_not_ready' };
    const result = run({ inventory: [instance(A), instance(B)], read, now: NOW });
    expect(result.counts.state).toBe('active_not_ready');
    expect(result.counts.couldnt_check.still_analysing).toBe(1);
    expect(result.counts.not_flagged.no_recommendation).toBe(0);
    expect(result.counts.flagged).toBe(1);
    expect(result.unknownResourceIds).toEqual([A]);
    expectBalanced(result.counts);
  });

  it('an Active, settled account keeps "checked" and "no recommendation"', () => {
    const result = run({ inventory: [instance(A)], read: { ...available(), enrollment: 'active' }, now: NOW });
    expect(result.counts.state).toBe('checked');
    expect(result.counts.not_flagged.no_recommendation).toBe(1);
  });

  it('a not-capable role (no call) is an account-level state: every instance couldn\'t check, never "no recommendation"', () => {
    const result = run({ inventory: [instance(A), instance(B)], read: { state: 'not_capable' }, now: NOW });
    expect(result.counts.state).toBe('not_capable');
    expect(result.counts.couldnt_check.no_aws_evidence).toBe(2);
    expect(result.counts.not_flagged.no_recommendation).toBe(0);
  });
});
