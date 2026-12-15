/**
 * The EC2 rightsizing rule (config/ec2-rightsizing-rule.ts) applied to what a
 * rightsizing source read (rightsizing-source.ts) and to this scan's own EC2
 * listing. Pure: no AWS calls, no database, no clock (the caller passes `now`).
 *
 * Mapping (Stage A §F). aws_resources has no AWS account column, so account
 * isolation comes from the scan itself: a record counts only when its ARN is
 * `arn:aws:ec2:<scan region>:<scan account>:instance/<id>`, its accountId field
 * (when sent) is the scan's account too, and the instance is in this scan's own
 * running listing. Every other record is ignored and counted, never matched to
 * a stored row.
 *
 * Every running instance of the listing is counted exactly once:
 *   evaluated = flagged + not_flagged + excluded + couldnt_check (each summed).
 * The order, for one instance:
 *   1. purchase option: Spot (and other non-on-demand options) excluded;
 *   2. ec2_idle precedence (J-4): an instance the idle check flagged is excluded
 *      here, one it couldn't check is couldn't check: one instance never carries
 *      two savings claims. Decided here, before anything is persisted;
 *   3. an Auto Scaling group tag: excluded (J-2, counted);
 *   4. the account-level state: without AWS evidence (not enrolled, not available
 *      in the region, connection needs updating, ...) every instance is couldn't
 *      check, never "no recommendation" and never "no savings";
 *   5. AWS's record: none -> no recommendation (not flagged), except (PR-2) an
 *      instance launched less than 30 hours ago (too new: excluded, counted) and,
 *      while AWS is still analysing a newly enrolled account (active_not_ready),
 *      couldn't check (still analysing), never "no recommendation"; an errors[]
 *      entry or conflicting duplicates -> couldn't check;
 *   6. the finding FIRST, before any savings or option field (runbook-confirmed):
 *      a missing or unrecognised finding -> couldn't check (J-9), never Optimized;
 *      UNDER_PROVISIONED and OPTIMIZED -> not flagged, whatever savings AWS
 *      attached (a real UNDER_PROVISIONED instance had a rank-1 saving);
 *   7. OVER_PROVISIONED only: any other value DevControl does not recognise ->
 *      couldn't check (J-9); AWS's state not running -> stopped; AWS idle ->
 *      excluded (an absent idle field is not read as either value); an ASG source
 *      -> excluded;
 *   8. AWS's current type must be the listed type, and exactly one valid rank-1
 *      option must exist (chosen by rank, never by which options carry savings);
 *  10. Auto Scaling membership read for the remaining candidates: a member is
 *      excluded, an unreadable membership is couldn't check;
 *  11. flagged.
 */
import type { Instance } from '@aws-sdk/client-ec2';
import { EC2_RIGHTSIZING_RULE } from '../config/ec2-rightsizing-rule';
import { formatSavingsCurrency } from '../utils/formatSavingsCurrency';
import { LESS_THAN_ONE_CENT } from './estimated-savings';
import type {
  ReportedAmount,
  RightsizingAccountState,
  RightsizingOption,
  RightsizingRecord,
  RightsizingSourceRead,
} from './rightsizing-source';

// ─── Inventory and identity ─────────────────────────────────────────────────

/** One instance of this scan's own running EC2 listing, as rightsizing reads it. */
export interface Ec2InventoryInstance {
  instanceId: string;
  instanceType: string | null;
  state: string | null;
  /** InstanceLifecycle: absent for On-Demand. */
  lifecycle: string | null;
  tenancy: string | null;
  platformDetails: string | null;
  autoScalingTag: boolean;
  name: string | null;
  /** LaunchTime, ISO (PR-2, too new); null or absent when not known (never read as too new). */
  launchTime?: string | null;
}

export function inventoryFromInstances(instances: readonly Instance[]): Ec2InventoryInstance[] {
  return instances.flatMap((i) => (i.InstanceId ? [{
    instanceId: i.InstanceId,
    instanceType: i.InstanceType ?? null,
    state: i.State?.Name ?? null,
    lifecycle: i.InstanceLifecycle ?? null,
    tenancy: i.Placement?.Tenancy ?? null,
    platformDetails: i.PlatformDetails ?? null,
    autoScalingTag: (i.Tags ?? []).some((tag) => tag.Key === 'aws:autoscaling:groupName'),
    name: i.Tags?.find((tag) => tag.Key === 'Name')?.Value ?? null,
    launchTime: i.LaunchTime instanceof Date && Number.isFinite(i.LaunchTime.getTime()) ? i.LaunchTime.toISOString() : null,
  }] : []));
}

/**
 * The canonical EC2 resource identity both ec2_idle and ec2_rightsizing claim
 * savings under: the stored row's resource_type, aws_region and resource_id.
 */
export function ec2ResourceIdentity(region: string, instanceId: string): string {
  return `EC2|${region}|${instanceId}`;
}

const INSTANCE_ARN = /^arn:aws:ec2:([a-z0-9-]+):(\d{12}):instance\/(i-[0-9a-f]{8,17})$/;

/** The parts of an `aws`-partition EC2 instance ARN, or null for anything else. */
export function parseInstanceArn(arn: string | null): { region: string; accountId: string; instanceId: string } | null {
  const match = arn ? INSTANCE_ARN.exec(arn) : null;
  return match ? { region: match[1], accountId: match[2], instanceId: match[3] } : null;
}

// ─── Counts ─────────────────────────────────────────────────────────────────

/** 'active_not_ready' (PR-2): AWS returned records, but the account was enrolled less than 24 hours ago. */
export type RightsizingCheckState = 'checked' | 'no_instances' | 'active_not_ready' | RightsizingAccountState;

/** AWS needs about 30 hours of metrics for a new instance (Stage A §2.2): younger instances are counted as too new. */
export const TOO_NEW_MS = 30 * 60 * 60 * 1000;

export type NoEstimateReason =
  | 'instance_type_unknown'
  | 'operating_system_unknown'
  | 'tenancy_unknown'
  | 'tenancy_not_default'
  | 'no_regional_price_source';

/**
 * What one run of the rule decided, stored on the run's check as
 * `ec2_rightsizing`. Counts and the state only, never instance identifiers.
 * `ignored` counts AWS records that matched no instance of this scan (other
 * accounts, other regions, instances not in the listing); it is not part of
 * `evaluated`.
 */
export interface Ec2RightsizingCheckCounts {
  source: 'aws_compute_optimizer';
  state: RightsizingCheckState;
  evaluated: number;
  flagged: number;
  not_flagged: { under_provisioned: number; optimized: number; no_recommendation: number };
  excluded: { spot: number; other_purchase_option: number; stopped: number; auto_scaling_group: number; ec2_idle: number; aws_idle: number; too_new: number };
  couldnt_check: {
    no_aws_evidence: number;
    unrecognized: number;
    aws_resource_error: number;
    conflicting_records: number;
    stale_recommendation: number;
    invalid_options: number;
    idle_unknown: number;
    asg_unreadable: number;
    still_analysing: number;
  };
  ignored: { not_in_inventory: number; account_mismatch: number; region_mismatch: number; unmappable: number };
  /** Flagged findings by price outcome: DevControl estimates, and why the rest have none. */
  priced: { devcontrol_estimate: number; no_devcontrol_estimate: Record<NoEstimateReason, number> };
  /** Flagged findings that carry an AWS Compute Optimizer savings figure (evidence only, never counted in totals). */
  aws_estimate_present: number;
}

export function emptyEc2RightsizingCounts(state: RightsizingCheckState = 'checked'): Ec2RightsizingCheckCounts {
  return {
    source: 'aws_compute_optimizer',
    state,
    evaluated: 0,
    flagged: 0,
    not_flagged: { under_provisioned: 0, optimized: 0, no_recommendation: 0 },
    excluded: { spot: 0, other_purchase_option: 0, stopped: 0, auto_scaling_group: 0, ec2_idle: 0, aws_idle: 0, too_new: 0 },
    couldnt_check: {
      no_aws_evidence: 0, unrecognized: 0, aws_resource_error: 0, conflicting_records: 0,
      stale_recommendation: 0, invalid_options: 0, idle_unknown: 0, asg_unreadable: 0, still_analysing: 0,
    },
    ignored: { not_in_inventory: 0, account_mismatch: 0, region_mismatch: 0, unmappable: 0 },
    priced: {
      devcontrol_estimate: 0,
      no_devcontrol_estimate: { instance_type_unknown: 0, operating_system_unknown: 0, tenancy_unknown: 0, tenancy_not_default: 0, no_regional_price_source: 0 },
    },
    aws_estimate_present: 0,
  };
}

// ─── Pricing (J-1, P4) ──────────────────────────────────────────────────────

export interface PriceDimensions {
  region: string;
  current_instance_type: string | null;
  recommended_instance_type: string | null;
  operating_system: string | null;
  tenancy: string | null;
  running: boolean;
}

/** DevControl's estimate for one finding. C4b has no approved regional EC2 price source, so it is always 'none'. */
export type DevControlEstimate = { kind: 'none'; reason: NoEstimateReason; dimensions: PriceDimensions };

/**
 * The approved regional EC2 instance list-price source. None exists: adding one
 * is its own task (a generator + uniqueness check like the RDS table's). The
 * us-east-1 EC2_MONTHLY_LIST_PRICES table (with its $50 default) is never used here.
 */
export const EC2_RIGHTSIZING_PRICE_SOURCE: null = EC2_RIGHTSIZING_RULE.pricing.price_source;

/**
 * The exact regional list-price difference between the current and the
 * recommended type, only when every dimension is known. Each missing dimension
 * is a reason of its own, so the outcome says what would be needed.
 */
export function ec2RightsizingDevControlEstimate(dimensions: PriceDimensions): DevControlEstimate {
  const none = (reason: NoEstimateReason): DevControlEstimate => ({ kind: 'none', reason, dimensions });
  if (!dimensions.current_instance_type || !dimensions.recommended_instance_type) return none('instance_type_unknown');
  if (!dimensions.operating_system) return none('operating_system_unknown');
  if (!dimensions.tenancy) return none('tenancy_unknown');
  if (dimensions.tenancy !== 'default') return none('tenancy_not_default');
  // Every dimension is known; there is no approved price to look them up in.
  return none('no_regional_price_source');
}

const NO_ESTIMATE_TEXT: Readonly<Record<NoEstimateReason, string>> = Object.freeze({
  instance_type_unknown: 'the instance type is not known to DevControl',
  operating_system_unknown: "the instance's operating system is not known to DevControl",
  tenancy_unknown: "the instance's tenancy is not known to DevControl",
  tenancy_not_default: 'DevControl does not price dedicated or host tenancy',
  no_regional_price_source: 'DevControl has no regional EC2 list price for this instance type, region, operating system and tenancy yet',
});

// ─── Judging ────────────────────────────────────────────────────────────────

export type AutoScalingMembership = { ok: true; memberIds: ReadonlySet<string> } | { ok: false };

export interface RightsizingInput {
  region: string;
  scanAccountId: string;
  inventory: readonly Ec2InventoryInstance[];
  /** ec2_idle's verdicts this scan, as ec2ResourceIdentity values. */
  idle: { flagged: ReadonlySet<string>; unknown: ReadonlySet<string> };
  read: Exclude<RightsizingSourceRead, { state: 'couldnt_check' }>;
  /** The scan's clock (PR-2): instances launched less than TOO_NEW_MS before it are too new. Absent: none is. */
  now?: Date;
}

export interface RightsizingCandidate {
  instance: Ec2InventoryInstance;
  record: RightsizingRecord;
  option: RightsizingOption & { rank: 1; instanceType: string; performanceRisk: number };
  otherOptions: Array<{ rank: number; instance_type: string }>;
  estimate: DevControlEstimate;
}

export interface RightsizingJudgement {
  flagged: RightsizingCandidate[];
  /** Instances this scan could not decide: their earlier findings are not kept as fresh evidence. */
  unknownResourceIds: string[];
  counts: Ec2RightsizingCheckCounts;
}

const NON_ON_DEMAND_LIFECYCLES: ReadonlySet<string> = new Set(['capacity-block', 'scheduled']);
/** EC2 states that are not running: excluded (J-2). A missing or unknown state is couldn't check. */
const NOT_RUNNING_STATES: ReadonlySet<string> = new Set(['pending', 'stopping', 'stopped', 'shutting-down', 'terminated']);

function hasUnrecognised(record: RightsizingRecord): boolean {
  const option = (o: RightsizingOption) =>
    o.migrationEffort === 'unrecognized'
    || o.unrecognizedPlatformDifferences > 0
    || o.awsOnDemandMonthlySavings?.currency === 'unrecognized'
    || o.awsAfterDiscountsMonthlySavings?.currency === 'unrecognized';
  return record.unrecognizedReasonCodes > 0
    || record.instanceState === 'unrecognized'
    || record.idle === 'unrecognized'
    || record.sourceKinds.includes('unrecognized')
    || record.currentPerformanceRisk === 'unrecognized'
    || record.savingsEstimationSource === 'unrecognized'
    || record.options.some(option);
}

/** The one rank-1 option, valid and different from the current type, or null. Lower ranks are evidence only. */
function rankOneOption(record: RightsizingRecord): RightsizingCandidate['option'] | null {
  const ranked = record.options.filter((o) => o.rank === 1);
  if (ranked.length !== 1) return null;
  const option = ranked[0];
  if (!option.instanceType || option.instanceType === record.currentInstanceType) return null;
  if (option.performanceRisk === null || option.performanceRisk < 0 || option.performanceRisk > 4) return null;
  return option as RightsizingCandidate['option'];
}

const sameRecord = (a: RightsizingRecord, b: RightsizingRecord) => JSON.stringify(a) === JSON.stringify(b);

type Verdict =
  | { kind: 'flag'; candidate: Omit<RightsizingCandidate, 'estimate'> }
  | { kind: 'not_flagged'; reason: keyof Ec2RightsizingCheckCounts['not_flagged'] }
  | { kind: 'excluded'; reason: keyof Ec2RightsizingCheckCounts['excluded'] }
  | { kind: 'couldnt_check'; reason: keyof Ec2RightsizingCheckCounts['couldnt_check'] };

function judge(input: RightsizingInput, membership: AutoScalingMembership | 'assume_not_member'): RightsizingJudgement {
  const stillAnalysing = input.read.state === 'available' && input.read.enrollment === 'active_not_ready';
  const counts = emptyEc2RightsizingCounts(
    input.inventory.length === 0 && input.read.state === 'available' ? 'no_instances'
      : stillAnalysing ? 'active_not_ready'
        : input.read.state === 'available' ? 'checked' : input.read.state
  );
  const tooNew = (instance: Ec2InventoryInstance) =>
    input.now !== undefined && typeof instance.launchTime === 'string' && input.now.getTime() - Date.parse(instance.launchTime) < TOO_NEW_MS;
  const flagged: RightsizingCandidate[] = [];
  const unknownResourceIds: string[] = [];
  const inventoryIds = new Set(input.inventory.map((i) => i.instanceId));

  // AWS's records for this scan's instances; everything else is ignored and counted.
  const recordsById = new Map<string, RightsizingRecord[]>();
  const errorIds = new Set<string>();
  if (input.read.state === 'available') {
    for (const record of input.read.records) {
      const arn = parseInstanceArn(record.instanceArn);
      if (!arn) { counts.ignored.unmappable += 1; continue; }
      if (arn.accountId !== input.scanAccountId || (record.accountId !== null && record.accountId !== input.scanAccountId)) {
        counts.ignored.account_mismatch += 1;
        continue;
      }
      if (arn.region !== input.region) { counts.ignored.region_mismatch += 1; continue; }
      if (!inventoryIds.has(arn.instanceId)) { counts.ignored.not_in_inventory += 1; continue; }
      recordsById.set(arn.instanceId, [...(recordsById.get(arn.instanceId) ?? []), record]);
    }
    for (const identifier of input.read.resourceErrorIdentifiers) {
      const arn = parseInstanceArn(identifier);
      const id = arn && arn.accountId === input.scanAccountId && arn.region === input.region ? arn.instanceId : identifier;
      if (inventoryIds.has(id)) errorIds.add(id);
    }
  }

  const verdictFor = (instance: Ec2InventoryInstance): Verdict => {
    if (instance.lifecycle === 'spot') return { kind: 'excluded', reason: 'spot' };
    if (instance.lifecycle !== null && NON_ON_DEMAND_LIFECYCLES.has(instance.lifecycle)) return { kind: 'excluded', reason: 'other_purchase_option' };
    if (instance.lifecycle !== null) return { kind: 'couldnt_check', reason: 'unrecognized' };
    if (instance.state !== 'running') {
      return instance.state !== null && NOT_RUNNING_STATES.has(instance.state)
        ? { kind: 'excluded', reason: 'stopped' }
        : { kind: 'couldnt_check', reason: 'unrecognized' };
    }
    const identity = ec2ResourceIdentity(input.region, instance.instanceId);
    if (input.idle.flagged.has(identity)) return { kind: 'excluded', reason: 'ec2_idle' };
    if (input.idle.unknown.has(identity)) return { kind: 'couldnt_check', reason: 'idle_unknown' };
    if (instance.autoScalingTag) return { kind: 'excluded', reason: 'auto_scaling_group' };
    if (input.read.state !== 'available') return { kind: 'couldnt_check', reason: 'no_aws_evidence' };

    if (errorIds.has(instance.instanceId)) return { kind: 'couldnt_check', reason: 'aws_resource_error' };
    const records = recordsById.get(instance.instanceId) ?? [];
    if (records.length === 0) {
      if (tooNew(instance)) return { kind: 'excluded', reason: 'too_new' };
      if (stillAnalysing) return { kind: 'couldnt_check', reason: 'still_analysing' };
      return { kind: 'not_flagged', reason: 'no_recommendation' };
    }
    if (records.some((r) => !sameRecord(r, records[0]))) return { kind: 'couldnt_check', reason: 'conflicting_records' };
    const record = records[0];

    // The finding first, before any savings or option field (runbook-confirmed).
    if (record.finding === null || record.finding === 'unrecognized') return { kind: 'couldnt_check', reason: 'unrecognized' };
    if (record.finding === 'under_provisioned') return { kind: 'not_flagged', reason: 'under_provisioned' };
    if (record.finding === 'optimized') return { kind: 'not_flagged', reason: 'optimized' };

    // OVER_PROVISIONED only from here.
    if (hasUnrecognised(record)) return { kind: 'couldnt_check', reason: 'unrecognized' };
    if (record.instanceState !== null && record.instanceState !== 'running') return { kind: 'excluded', reason: 'stopped' };
    if (record.idle === 'true') return { kind: 'excluded', reason: 'aws_idle' };
    if (record.sourceKinds.includes('auto_scaling_group')) return { kind: 'excluded', reason: 'auto_scaling_group' };
    if (record.sourceKinds.includes('other')) return { kind: 'couldnt_check', reason: 'unrecognized' };

    if (!record.currentInstanceType || record.currentInstanceType !== instance.instanceType) return { kind: 'couldnt_check', reason: 'stale_recommendation' };
    const option = rankOneOption(record);
    if (!option) return { kind: 'couldnt_check', reason: 'invalid_options' };

    if (membership !== 'assume_not_member') {
      if (!membership.ok) return { kind: 'couldnt_check', reason: 'asg_unreadable' };
      if (membership.memberIds.has(instance.instanceId)) return { kind: 'excluded', reason: 'auto_scaling_group' };
    }
    const otherOptions = record.options
      .filter((o) => o !== option && o.rank !== null && o.instanceType !== null)
      .map((o) => ({ rank: o.rank as number, instance_type: o.instanceType as string }))
      .sort((a, b) => a.rank - b.rank || a.instance_type.localeCompare(b.instance_type));
    return { kind: 'flag', candidate: { instance, record, option, otherOptions } };
  };

  for (const instance of input.inventory) {
    counts.evaluated += 1;
    const verdict = verdictFor(instance);
    switch (verdict.kind) {
      case 'not_flagged':
        counts.not_flagged[verdict.reason] += 1;
        break;
      case 'excluded':
        counts.excluded[verdict.reason] += 1;
        break;
      case 'couldnt_check':
        counts.couldnt_check[verdict.reason] += 1;
        unknownResourceIds.push(instance.instanceId);
        break;
      case 'flag': {
        const { candidate } = verdict;
        const estimate = ec2RightsizingDevControlEstimate({
          region: input.region,
          current_instance_type: candidate.record.currentInstanceType,
          recommended_instance_type: candidate.option.instanceType,
          operating_system: instance.platformDetails,
          tenancy: instance.tenancy,
          running: true,
        });
        counts.flagged += 1;
        counts.priced.no_devcontrol_estimate[estimate.reason] += 1;
        if (candidate.option.awsOnDemandMonthlySavings || candidate.option.awsAfterDiscountsMonthlySavings) counts.aws_estimate_present += 1;
        flagged.push({ ...candidate, estimate });
        break;
      }
    }
  }
  return { flagged, unknownResourceIds, counts };
}

/** The instances that would be flagged if none were an Auto Scaling group member: the only ones whose membership is read. */
export function rightsizingMembershipLookupIds(input: RightsizingInput): string[] {
  return judge(input, 'assume_not_member').flagged.map((c) => c.instance.instanceId);
}

/** The rule's verdict for every running instance of this scan. */
export function judgeEc2Rightsizing(input: RightsizingInput, membership: AutoScalingMembership): RightsizingJudgement {
  return judge(input, membership);
}

// ─── Evidence, description ──────────────────────────────────────────────────

const REASON_TEXT: Readonly<Record<string, string>> = Object.freeze({
  CPU: 'CPU', Memory: 'memory', EBSIOPS: 'EBS IOPS', EBSThroughput: 'EBS throughput', DiskIOPS: 'disk IOPS',
  DiskThroughput: 'disk throughput', NetworkBandwidth: 'network bandwidth', NetworkPPS: 'network packets per second',
  GPU: 'GPU', GPUMemory: 'GPU memory',
});

function reasonText(code: string): string {
  const match = /^(.*?)(Over|Under)provisioned$/.exec(code);
  if (!match) return code;
  return `${REASON_TEXT[match[1]] ?? match[1]} ${match[2] === 'Over' ? 'over-provisioned' : 'under-provisioned'}`;
}

const RISK_TEXT: Readonly<Record<string, string>> = Object.freeze({ VeryLow: 'very low', Low: 'low', Medium: 'medium', High: 'high' });

const SAVINGS_SOURCE_TEXT: Readonly<Record<string, string>> = Object.freeze({
  PublicPricing: 'public pricing',
  CostExplorerRightsizing: 'Cost Explorer data',
  CostOptimizationHub: 'Cost Optimization Hub data',
});

/** The label AWS's own figures always carry (J-1): never DevControl's estimate. */
export const AWS_ESTIMATE_LABEL = 'AWS Compute Optimizer estimate';
export const NO_DEVCONTROL_ESTIMATE = 'No DevControl estimate';
export const COMMITMENTS_DISCLOSURE = 'If Reserved Instances or Savings Plans cover this instance, actual savings may differ.';

/**
 * AWS's monthly figure as text: only a USD amount above $0; a genuine sub-cent
 * amount reads "less than $0.01" (its original amount is stored with the
 * finding). Anything else is no figure, never "$0".
 */
export function awsMonthlyAmountText(amount: ReportedAmount | null): string | null {
  if (!amount || amount.currency !== 'USD') return null;
  const monthly = amount.value;
  if (!(monthly > 0)) return null;
  if (monthly < 0.01) return `${LESS_THAN_ONE_CENT}/mo`;
  return `${formatSavingsCurrency(monthly)}/mo`;
}

function riskNumber(value: number): string {
  return String(Math.round(value * 100) / 100);
}

/**
 * The finding text, in provenance order (C4b): AWS evidence, AWS recommendation,
 * DevControl price calculation, AWS's own estimate (labelled), DevControl finding.
 */
export function ec2RightsizingDescription(candidate: RightsizingCandidate): string {
  const { record, option, estimate } = candidate;
  const reasons = record.reasonCodes.length > 0 ? ` (${record.reasonCodes.map(reasonText).join(', ')})` : '';
  const window = record.lookBackPeriodInDays !== null ? `from its last ${record.lookBackPeriodInDays} days of metrics` : "from AWS's lookback period";
  const refreshed = record.lastRefreshTimestamp ? `, last refreshed ${record.lastRefreshTimestamp.slice(0, 10)}` : '';
  const currentRisk = record.currentPerformanceRisk && record.currentPerformanceRisk !== 'unrecognized'
    ? ` AWS rates the current size's performance risk ${RISK_TEXT[record.currentPerformanceRisk]}.`
    : '';
  const memory = record.memoryAnalysed
    ? ' AWS analysed memory for this instance.'
    : ' AWS did not have memory data for this instance (that needs the CloudWatch agent).';
  const evidence = `AWS evidence: AWS Compute Optimizer finds this instance over-provisioned${reasons} ${window}${refreshed}.${currentRisk}${memory}`;

  const details = [
    'its top-ranked option',
    `AWS's predicted performance risk ${riskNumber(option.performanceRisk)} on a scale of 0 to 4`,
    ...(option.migrationEffort && option.migrationEffort !== 'unrecognized' ? [`migration effort ${RISK_TEXT[option.migrationEffort]}`] : []),
    ...(option.platformDifferences.length > 0 ? [`platform differences: ${option.platformDifferences.join(', ')}`] : []),
  ];
  const recommendation = `AWS recommendation: ${option.instanceType} instead of ${record.currentInstanceType} (${details.join('; ')}).`;

  const price = `DevControl price calculation: ${NO_DEVCONTROL_ESTIMATE}, because ${NO_ESTIMATE_TEXT[estimate.reason]}.`;

  const onDemand = awsMonthlyAmountText(option.awsOnDemandMonthlySavings);
  const afterDiscounts = awsMonthlyAmountText(option.awsAfterDiscountsMonthlySavings);
  const basis = record.savingsEstimationSource && record.savingsEstimationSource !== 'unrecognized'
    ? ` AWS based it on ${SAVINGS_SOURCE_TEXT[record.savingsEstimationSource]}.`
    : '';
  const awsFigures = [
    ...(onDemand ? [`${onDemand} at On-Demand rates`] : []),
    ...(afterDiscounts ? [`${afterDiscounts} after the discounts AWS applied`] : []),
  ];
  const awsEstimate = awsFigures.length > 0
    ? `${AWS_ESTIMATE_LABEL}: ${awsFigures.join('; ')}. This is AWS's figure, not a DevControl estimate, and not confirmed savings.${basis}`
    : `${AWS_ESTIMATE_LABEL}: AWS gave no savings figure for this recommendation.`;

  const finding = `DevControl finding: this instance may be larger than its workload needs. Check the workload before resizing. ${COMMITMENTS_DISCLOSURE}`;
  return [evidence, recommendation, price, awsEstimate, finding].join(' ');
}

function ruleSnapshot(): Record<string, unknown> {
  return JSON.parse(JSON.stringify(EC2_RIGHTSIZING_RULE)) as Record<string, unknown>;
}

const amount = (a: ReportedAmount | null) => (a ? { currency: a.currency, value: a.value } : null);

/** The rule identity, provenance and evidence stored on an EC2 rightsizing finding. No savings_basis: DevControl has no figure. */
export function ec2RightsizingFindingMetadata(candidate: RightsizingCandidate, evaluatedAt: Date): Record<string, unknown> {
  const { record, option, estimate } = candidate;
  return {
    rule_version: EC2_RIGHTSIZING_RULE.version,
    rule: ruleSnapshot(),
    provenance: ['aws_evidence', 'aws_recommendation', 'devcontrol_price_calculation', 'devcontrol_finding'],
    instance_type: record.currentInstanceType,
    ec2_rightsizing: {
      evaluated_at: evaluatedAt.toISOString(),
      source: EC2_RIGHTSIZING_RULE.source.provider,
      aws_evidence: {
        finding: 'OVER_PROVISIONED',
        reason_codes: record.reasonCodes,
        current_performance_risk: record.currentPerformanceRisk,
        look_back_period_days: record.lookBackPeriodInDays,
        last_refresh: record.lastRefreshTimestamp,
        memory_analysed: record.memoryAnalysed,
        instance_state: record.instanceState,
      },
      aws_recommendation: {
        current_instance_type: record.currentInstanceType,
        recommended_instance_type: option.instanceType,
        rank: 1,
        performance_risk: option.performanceRisk,
        migration_effort: option.migrationEffort,
        platform_differences: option.platformDifferences,
        other_options: candidate.otherOptions,
      },
      devcontrol_price_calculation: {
        outcome: 'no_devcontrol_estimate',
        reason: estimate.reason,
        dimensions: estimate.dimensions,
      },
      aws_compute_optimizer_estimate: {
        label: AWS_ESTIMATE_LABEL,
        on_demand_monthly: amount(option.awsOnDemandMonthlySavings),
        after_discounts_monthly: amount(option.awsAfterDiscountsMonthlySavings),
        savings_estimation_source: record.savingsEstimationSource,
        counted_in_totals: false,
      },
      disclosure: COMMITMENTS_DISCLOSURE,
    },
  };
}
