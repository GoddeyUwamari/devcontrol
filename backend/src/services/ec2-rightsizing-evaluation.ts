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
 *   2. DevControl's own low-activity finding (ec2_idle) wins: excluded here. What AWS
 *      says about the instance goes beside that finding (lowActivitySignals), never
 *      into a second one;
 *   3. AWS's idle verdict (B3): an instance the idle read lists under errors is
 *      couldn't check (FD-D), one AWS reports idle is the AWS-only idle finding,
 *      whatever AWS says of its size, whatever DevControl's low-activity check said,
 *      and in an Auto Scaling group too. Only AWS's `Idle` counts;
 *   4. an instance the low-activity check couldn't check: couldn't check (it might
 *      still be idle), then an Auto Scaling group tag: excluded (J-2, counted);
 *   5. the account-level state: without AWS evidence (not enrolled, not available
 *      in the region, connection needs updating, ...) every instance is couldn't
 *      check, never "no recommendation" and never "no savings". It is one state of
 *      the account, so the run counts no unknown resource for it (P-1);
 *   6. AWS's record: none -> no recommendation (not flagged), except (PR-2) an
 *      instance launched less than 30 hours ago (too new: excluded, counted) and,
 *      while AWS is still analysing a newly enrolled account (active_not_ready),
 *      couldn't check (still analysing), never "no recommendation"; an errors[]
 *      entry or conflicting duplicates -> couldn't check;
 *   7. the finding FIRST, before any savings or option field (runbook-confirmed):
 *      a missing or unrecognised finding -> couldn't check (J-9), never Optimized;
 *      UNDER_PROVISIONED and OPTIMIZED -> not flagged, whatever savings AWS
 *      attached (a real UNDER_PROVISIONED instance had a rank-1 saving);
 *   8. OVER_PROVISIONED only: any other value DevControl does not recognise ->
 *      couldn't check (J-9); AWS's state not running -> stopped; an ASG source
 *      -> excluded;
 *   9. AWS's current type must be the listed type, and exactly one valid rank-1
 *      option must exist (chosen by rank, never by which options carry savings);
 *  10. Auto Scaling membership read for the remaining candidates: a member is
 *      excluded, an unreadable membership is couldn't check;
 *  11. flagged.
 */
import type { Instance } from '@aws-sdk/client-ec2';
import {
  AWS_IDLE_ESTIMATE_KEY,
  AWS_RIGHTSIZING_SIGNAL_KEY,
  C4B_SERVER_IDENTITY_KEY,
  DEVCONTROL_LOW_ACTIVITY_KEY,
  F1_DEFAULT_KEY,
} from '../config/cost-finding-metadata';
import { EC2_RIGHTSIZING_RULE } from '../config/ec2-rightsizing-rule';
import { ISSUE_EC2_IDLE_INSTANCE } from '../config/optimization-rules';
import { formatSavingsCurrency } from '../utils/formatSavingsCurrency';
import { awsMonthlyFigure } from './aws-estimate-figure';
import { AWS_ESTIMATE_BASIS, EC2_PRICE_SOURCE_DEFAULT, LESS_THAN_ONE_CENT } from './estimated-savings';
import type { LowActivityOutcome } from './low-activity-evaluation';
import type {
  IdleRecord,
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
 * `flagged` is the over-provisioned findings; `excluded.ec2_idle` and
 * `excluded.aws_idle` are the instances an idle finding took instead (DevControl's
 * and the AWS-only one).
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
    /** Listed under the idle read's errors (FD-D): not known to be "not idle". */
    aws_idle_error: number;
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
      stale_recommendation: 0, invalid_options: 0, idle_unknown: 0, asg_unreadable: 0, still_analysing: 0, aws_idle_error: 0,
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

// ─── Judging ────────────────────────────────────────────────────────────────

export type AutoScalingMembership = { ok: true; memberIds: ReadonlySet<string> } | { ok: false };

export interface RightsizingInput {
  region: string;
  scanAccountId: string;
  inventory: readonly Ec2InventoryInstance[];
  /** The low-activity check's outcome this scan by ec2ResourceIdentity. An instance with none reads as one it couldn't check. */
  lowActivity: ReadonlyMap<string, LowActivityOutcome>;
  read: Exclude<RightsizingSourceRead, { state: 'couldnt_check' }>;
  /** The scan's clock (PR-2): instances launched less than TOO_NEW_MS before it are too new. Absent: none is. */
  now?: Date;
}

/** What both findings of the rule store about the instance besides AWS's evidence. */
interface FindingContext {
  instance: Ec2InventoryInstance;
  /** The scan's own AWS account: stored for matching on the server, never served (FD-2). */
  accountId: string;
  lowActivity: LowActivityOutcome;
}

/** AWS's idle verdict for one instance, from the idle read or, without a record there, from the EC2 record's own idle field (no figure). */
export interface AwsIdleEvidence {
  onDemand: ReportedAmount | null;
  afterDiscounts: ReportedAmount | null;
  lookBack: number | null;
  lastRefresh: string | null;
}

/** An instance only AWS reports idle. */
export interface AwsIdleCandidate extends FindingContext {
  idle: AwsIdleEvidence;
}

/** What AWS says about an instance DevControl's low-activity check flagged: idle, or else over-provisioned. */
export type LowActivitySignal =
  | { kind: 'aws_idle'; idle: AwsIdleEvidence }
  | { kind: 'aws_over_provisioned'; record: RightsizingRecord; option: RightsizingCandidate['option'] };

export interface RightsizingCandidate extends FindingContext {
  record: RightsizingRecord;
  option: RightsizingOption & { rank: 1; instanceType: string; performanceRisk: number };
  otherOptions: Array<{ rank: number; instance_type: string }>;
  estimate: DevControlEstimate;
}

export interface RightsizingJudgement {
  flagged: RightsizingCandidate[];
  awsIdle: AwsIdleCandidate[];
  /** By instance ID, for the instances of ec2_idle's findings AWS has a signal for. */
  lowActivitySignals: Map<string, LowActivitySignal>;
  /** Instances this scan could not decide: their earlier findings are not kept as fresh evidence, and decisions on them stay open. */
  unknownResourceIds: string[];
  /**
   * How many of them the run counts as unknown: none that only the account's state left undecided (P-1),
   * and none the low-activity check couldn't check either, which that check already counts (M-1).
   */
  runUnknownCount: number;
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

/** An instance the low-activity check reported nothing for (never expected): its metrics were not read. */
const NO_OUTCOME: LowActivityOutcome = { kind: 'couldnt_check', reason: 'cloudwatch_failed' };

const sameRecord = <T extends RightsizingRecord | IdleRecord>(a: T, b: T) => JSON.stringify(a) === JSON.stringify(b);

type Verdict =
  | { kind: 'flag'; candidate: Pick<RightsizingCandidate, 'record' | 'option' | 'otherOptions'> }
  | { kind: 'aws_idle'; idle: AwsIdleEvidence }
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
  const awsIdle: AwsIdleCandidate[] = [];
  const lowActivitySignals = new Map<string, LowActivitySignal>();
  const unknownResourceIds: string[] = [];
  let runUnknownCount = 0;
  const inventoryIds = new Set(input.inventory.map((i) => i.instanceId));

  // AWS's records for this scan's instances; everything else is ignored and counted.
  const recordsById = new Map<string, RightsizingRecord[]>();
  const idleRecordsById = new Map<string, IdleRecord[]>();
  let errorIds: ReadonlySet<string> = new Set();
  let idleErrorIds: ReadonlySet<string> = new Set();
  /** The instances of this scan a response's errors[] names, by ARN of this account and region or by bare instance ID. */
  const instancesNamed = (identifiers: readonly string[]): Set<string> => new Set(identifiers.flatMap((identifier) => {
    const arn = parseInstanceArn(identifier);
    const id = arn && arn.accountId === input.scanAccountId && arn.region === input.region ? arn.instanceId : identifier;
    return inventoryIds.has(id) ? [id] : [];
  }));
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
    // The idle records by the same mapping. `ignored` stays a count of the EC2 records.
    for (const record of input.read.idleRecords) {
      const arn = parseInstanceArn(record.instanceArn);
      if (!arn || arn.accountId !== input.scanAccountId || arn.region !== input.region || !inventoryIds.has(arn.instanceId)) continue;
      idleRecordsById.set(arn.instanceId, [...(idleRecordsById.get(arn.instanceId) ?? []), record]);
    }
    errorIds = instancesNamed(input.read.resourceErrorIdentifiers);
    idleErrorIds = instancesNamed(input.read.idleResourceErrorIdentifiers);
  }

  /** AWS's idle verdict for one instance: idle, undecided, or null (AWS doesn't report it idle). */
  const awsIdleVerdict = (instance: Ec2InventoryInstance): Exclude<Verdict, { kind: 'flag' | 'not_flagged' }> | null => {
    if (idleErrorIds.has(instance.instanceId)) return { kind: 'couldnt_check', reason: 'aws_idle_error' };
    const idleRecords = idleRecordsById.get(instance.instanceId) ?? [];
    if (idleRecords.length > 0) {
      const [record] = idleRecords;
      if (idleRecords.some((r) => !sameRecord(r, record))) return { kind: 'couldnt_check', reason: 'conflicting_records' };
      // Unattached and Unused are other resource types' findings: on an instance they are not understood, so not "not idle" either.
      if (record.finding !== 'idle') return { kind: 'couldnt_check', reason: 'unrecognized' };
      const { onDemand, afterDiscounts, lookBack, lastRefresh } = record;
      return { kind: 'aws_idle', idle: { onDemand, afterDiscounts, lookBack, lastRefresh } };
    }

    // No idle record: the EC2 record's own idle field still says it, with no figure. An unreadable record says nothing here.
    const records = recordsById.get(instance.instanceId) ?? [];
    if (errorIds.has(instance.instanceId) || records.length === 0 || records.some((r) => !sameRecord(r, records[0]))) return null;
    const [record] = records;
    if (record.idle !== 'true') return null;
    if (record.finding === null || record.finding === 'unrecognized' || hasUnrecognised(record)) return { kind: 'couldnt_check', reason: 'unrecognized' };
    if (record.instanceState !== null && record.instanceState !== 'running') return { kind: 'excluded', reason: 'stopped' };
    if (record.currentInstanceType !== instance.instanceType) return { kind: 'couldnt_check', reason: 'stale_recommendation' };
    return { kind: 'aws_idle', idle: { onDemand: null, afterDiscounts: null, lookBack: record.lookBackPeriodInDays, lastRefresh: record.lastRefreshTimestamp } };
  };

  /** Steps 6 to 11: AWS's sizing verdict for an instance it does not report idle. */
  const sizingVerdict = (instance: Ec2InventoryInstance, membership: AutoScalingMembership | 'assume_not_member'): Verdict => {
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
    return { kind: 'flag', candidate: { record, option, otherOptions } };
  };

  const outcomeOf = (instance: Ec2InventoryInstance) => input.lowActivity.get(ec2ResourceIdentity(input.region, instance.instanceId));

  const verdictFor = (instance: Ec2InventoryInstance): Verdict => {
    if (instance.lifecycle === 'spot') return { kind: 'excluded', reason: 'spot' };
    if (instance.lifecycle !== null && NON_ON_DEMAND_LIFECYCLES.has(instance.lifecycle)) return { kind: 'excluded', reason: 'other_purchase_option' };
    if (instance.lifecycle !== null) return { kind: 'couldnt_check', reason: 'unrecognized' };
    if (instance.state !== 'running') {
      return instance.state !== null && NOT_RUNNING_STATES.has(instance.state)
        ? { kind: 'excluded', reason: 'stopped' }
        : { kind: 'couldnt_check', reason: 'unrecognized' };
    }
    const outcome = outcomeOf(instance);
    if (outcome?.kind === 'low_activity') return { kind: 'excluded', reason: 'ec2_idle' };
    const idle = input.read.state === 'available' ? awsIdleVerdict(instance) : null;
    if (idle) return idle;
    if (outcome === undefined || outcome.kind === 'couldnt_check') return { kind: 'couldnt_check', reason: 'idle_unknown' };
    if (instance.autoScalingTag) return { kind: 'excluded', reason: 'auto_scaling_group' };
    if (input.read.state !== 'available') return { kind: 'couldnt_check', reason: 'no_aws_evidence' };
    return sizingVerdict(instance, membership);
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
        if (verdict.reason === 'ec2_idle' && input.read.state === 'available') {
          // Beside ec2_idle's finding: AWS's idle verdict, else its size recommendation. An idle verdict AWS left undecided adds neither.
          const idle = awsIdleVerdict(instance);
          // The low-activity check already found this instance in no Auto Scaling group.
          const sizing = idle ? null : sizingVerdict(instance, 'assume_not_member');
          if (idle?.kind === 'aws_idle') lowActivitySignals.set(instance.instanceId, idle);
          else if (sizing?.kind === 'flag') lowActivitySignals.set(instance.instanceId, { kind: 'aws_over_provisioned', record: sizing.candidate.record, option: sizing.candidate.option });
        }
        break;
      case 'aws_idle':
        counts.excluded.aws_idle += 1;
        awsIdle.push({ instance, accountId: input.scanAccountId, lowActivity: outcomeOf(instance) ?? NO_OUTCOME, idle: verdict.idle });
        break;
      case 'couldnt_check':
        counts.couldnt_check[verdict.reason] += 1;
        unknownResourceIds.push(instance.instanceId);
        // P-1: what the account's state leaves undecided is one message for the account, not N unknown instances.
        // M-1: and an instance the low-activity check couldn't check is in that check's own unknown count, whatever the reason here.
        if (input.read.state === 'available' && verdict.reason !== 'still_analysing' && outcomeOf(instance)?.kind !== 'couldnt_check') runUnknownCount += 1;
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
        flagged.push({ ...candidate, instance, accountId: input.scanAccountId, lowActivity: outcomeOf(instance) ?? NO_OUTCOME, estimate });
        break;
      }
    }
  }
  return { flagged, awsIdle, lowActivitySignals, unknownResourceIds, runUnknownCount, counts };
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

/** The label AWS's own figures always carry (J-1): never DevControl's estimate. */
export const AWS_ESTIMATE_LABEL = 'AWS Compute Optimizer estimate';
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
 * The rightsizing finding text (locked mock, rs-desc). It carries no dollar amount: a description is
 * served as stored, and AWS's figures only under §5 rule (d), from metadata.
 */
export function ec2RightsizingDescription(candidate: RightsizingCandidate): string {
  const { record, option } = candidate;
  const reasons = record.reasonCodes.length > 0 ? ` (${record.reasonCodes.map(reasonText).join(', ')})` : '';
  const window = record.lookBackPeriodInDays !== null ? `from its last ${record.lookBackPeriodInDays} days of metrics` : "from AWS's lookback period";
  const refreshed = record.lastRefreshTimestamp ? `, last refreshed ${record.lastRefreshTimestamp.slice(0, 10)}` : '';
  const currentRisk = record.currentPerformanceRisk && record.currentPerformanceRisk !== 'unrecognized'
    ? ` AWS rates the current size's performance risk ${RISK_TEXT[record.currentPerformanceRisk]}.`
    : '';
  const memory = record.memoryAnalysed
    ? ' AWS analysed memory for this instance.'
    : " AWS didn't have memory data for this instance (that needs the CloudWatch agent).";
  const effort = option.migrationEffort && option.migrationEffort !== 'unrecognized' ? `, with ${RISK_TEXT[option.migrationEffort]} migration effort` : '';
  const platform = option.platformDifferences.length > 0 ? ` AWS notes platform differences for the recommended type: ${option.platformDifferences.join(', ')}.` : '';
  return `AWS Compute Optimizer recommends ${option.instanceType} instead of ${record.currentInstanceType}. It finds this instance over-provisioned${reasons} ${window}${refreshed}.${currentRisk}${memory} AWS rates the recommended size's performance risk ${riskNumber(option.performanceRisk)} on a scale of 0 to 4${effort}.${platform} Check the workload before resizing.`;
}

/** Why DevControl's own check did not flag the instance (locked mock, aws-idle-why-*). */
const AWS_IDLE_WHY: Readonly<Record<Exclude<LowActivityOutcome['reason'], null>, string>> = Object.freeze({
  cpu_peak: "DevControl's own low-activity check found it active: its CPU peaked above 10% in the last 30 days.",
  network: "DevControl's own low-activity check found it active: its network traffic was above 5 MB on some days in the last 30.",
  load_balancer: "DevControl's own low-activity check doesn't look at instances registered with a load balancer.",
  auto_scaling: "DevControl's own low-activity check doesn't look at instances in an Auto Scaling group.",
  too_new_or_restarted: "DevControl's own low-activity check needs 30 days of history, and this instance started or restarted more recently.",
  cloudwatch_failed: "DevControl's own low-activity check couldn't read this instance's CloudWatch metrics.",
  cloudwatch_incomplete: "DevControl's own low-activity check couldn't read this instance's CloudWatch metrics.",
  topology_unreadable: "DevControl's own low-activity check couldn't read whether this instance is behind a load balancer or in an Auto Scaling group.",
});

/** The AWS-only idle finding text (locked mock, aws-idle-desc). No dollar amount, as above. */
export function awsIdleDescription(candidate: AwsIdleCandidate): string {
  const why = candidate.lowActivity.reason === null ? '' : ` ${AWS_IDLE_WHY[candidate.lowActivity.reason]}`;
  return `AWS Compute Optimizer reports this instance idle.${why} Check with its owner before stopping it: an idle reading doesn't prove nothing depends on it.`;
}

function ruleSnapshot(): Record<string, unknown> {
  return JSON.parse(JSON.stringify(EC2_RIGHTSIZING_RULE)) as Record<string, unknown>;
}

const amount = (a: ReportedAmount | null) => (a ? { currency: a.currency, value: a.value } : null);

/**
 * AWS's figure as stored (build plan §4): the after-discounts amount when AWS sent one, else
 * On-Demand, in the currency AWS sent, and which of the two it is.
 */
function awsEstimate(onDemand: ReportedAmount | null, afterDiscounts: ReportedAmount | null, source: string | null) {
  const monthly = afterDiscounts ?? onDemand;
  return { monthly: amount(monthly), kind: afterDiscounts ? 'after' : onDemand ? 'ondemand' : null, source, counted_in_totals: false };
}
/** AWS sends no estimation source on idle records. */
const awsIdleEstimate = (idle: AwsIdleEvidence) => awsEstimate(idle.onDemand, idle.afterDiscounts, null);

/** The scan's account, for §5 rule (d) and for matching. Server-only: never served. The scan adds the identity and fingerprint (ec2-finding-family.ts). */
const serverIdentity = (accountId: string) => ({ aws_account_id: accountId });

/** The rule identity, provenance and evidence stored on an EC2 rightsizing finding. savings_basis says the only figure is AWS's: DevControl has none. */
export function ec2RightsizingFindingMetadata(candidate: RightsizingCandidate, evaluatedAt: Date): Record<string, unknown> {
  const { record, option, estimate } = candidate;
  return {
    rule_version: EC2_RIGHTSIZING_RULE.version,
    rule: ruleSnapshot(),
    provenance: ['aws_evidence', 'aws_recommendation', 'devcontrol_price_calculation', 'devcontrol_finding'],
    instance_type: record.currentInstanceType,
    savings_basis: AWS_ESTIMATE_BASIS,
    [DEVCONTROL_LOW_ACTIVITY_KEY]: candidate.lowActivity,
    [C4B_SERVER_IDENTITY_KEY]: serverIdentity(candidate.accountId),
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

/** The same for an AWS-only idle finding (rule ec2_rightsizing, ISSUE_EC2_AWS_IDLE). */
export function awsIdleFindingMetadata(candidate: AwsIdleCandidate, evaluatedAt: Date): Record<string, unknown> {
  const { instance, idle } = candidate;
  return {
    rule_version: EC2_RIGHTSIZING_RULE.version,
    rule: ruleSnapshot(),
    instance_type: instance.instanceType,
    savings_basis: AWS_ESTIMATE_BASIS,
    [AWS_IDLE_ESTIMATE_KEY]: awsIdleEstimate(idle),
    [DEVCONTROL_LOW_ACTIVITY_KEY]: candidate.lowActivity,
    [C4B_SERVER_IDENTITY_KEY]: serverIdentity(candidate.accountId),
    ec2_rightsizing: {
      evaluated_at: evaluatedAt.toISOString(),
      source: EC2_RIGHTSIZING_RULE.source.provider,
      aws_evidence: { finding: 'IDLE', look_back_period_days: idle.lookBack, last_refresh: idle.lastRefresh },
    },
  };
}

// ─── AWS's signal beside a low-activity finding ─────────────────────────────

interface FindingFigure {
  potentialSavings: number;
  metadata?: Record<string, unknown>;
}

/**
 * A low-activity (ec2_idle) finding with AWS's signal beside it (B3, R1). Its own evidence, rule
 * identity, severity and text are untouched, and AWS's figure is in no total. F-1: when DevControl
 * only has the default price and AWS sent a USD figure above $0, the finding is stored at 0 as an
 * AWS estimate, with the exact figure and basis it replaced kept in f1_default for a restore (§14a).
 */
export function withAwsSignal<T extends FindingFigure>(finding: T, signal: LowActivitySignal, accountId: string): T {
  const metadata: Record<string, unknown> = {
    ...finding.metadata,
    [DEVCONTROL_LOW_ACTIVITY_KEY]: { kind: 'low_activity', reason: null } satisfies LowActivityOutcome,
    [C4B_SERVER_IDENTITY_KEY]: serverIdentity(accountId),
  };
  if (signal.kind === 'aws_over_provisioned') {
    const { option, record } = signal;
    metadata[AWS_RIGHTSIZING_SIGNAL_KEY] = {
      finding: 'OVER_PROVISIONED',
      recommended_instance_type: option.instanceType,
      ...awsEstimate(option.awsOnDemandMonthlySavings, option.awsAfterDiscountsMonthlySavings, record.savingsEstimationSource),
    };
    return { ...finding, metadata };
  }

  metadata[AWS_IDLE_ESTIMATE_KEY] = awsIdleEstimate(signal.idle);
  if (metadata.price_source !== EC2_PRICE_SOURCE_DEFAULT || awsMonthlyFigure(ISSUE_EC2_IDLE_INSTANCE, metadata) === null) return { ...finding, metadata };
  metadata[F1_DEFAULT_KEY] = { potential_savings: finding.potentialSavings, savings_basis: metadata.savings_basis };
  metadata.savings_basis = AWS_ESTIMATE_BASIS;
  return { ...finding, potentialSavings: 0, metadata };
}

// ─── What a stored finding must not carry ───────────────────────────────────

/** An amount of money in text. */
const MONEY_AMOUNT = /[$¥€£]\s*\d|\b(?:USD|CNY)\b/;

/**
 * Descriptions, and whatever a served metadata key holds, are served as stored (public-cost-finding.ts
 * filters top-level keys only). So neither may carry the account ID, nor an amount of AWS's outside the
 * keys rule (d) withholds. Returns what broke the rule, or null; the scan stores no finding that breaks it.
 */
export function storedFindingViolation(finding: { description: string; metadata?: Record<string, unknown> }, accountId: string): 'account_id' | 'aws_amount' | null {
  const { [C4B_SERVER_IDENTITY_KEY]: _identity, [F1_DEFAULT_KEY]: _default, [AWS_IDLE_ESTIMATE_KEY]: idle, [AWS_RIGHTSIZING_SIGNAL_KEY]: signal, ...rest } = finding.metadata ?? {};
  // As a number of its own: not a run of digits inside a longer one, such as a metric's decimals.
  const names = new RegExp(`(?<![\\d.])${accountId}(?!\\d)`);
  if (names.test(finding.description) || names.test(JSON.stringify([rest, idle, signal]))) return 'account_id';
  if (MONEY_AMOUNT.test(finding.description)) return 'aws_amount';
  const { aws_compute_optimizer_estimate: _estimate, ...rightsizing } = (rest.ec2_rightsizing ?? {}) as Record<string, unknown>;
  return holdsAmount({ ...rest, ec2_rightsizing: rightsizing }) ? 'aws_amount' : null;
}

/** Whether a reported amount ({ currency, value }) sits anywhere inside. */
function holdsAmount(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) return false;
  return (Object.prototype.hasOwnProperty.call(value, 'currency') && Object.prototype.hasOwnProperty.call(value, 'value')) || Object.values(value).some(holdsAmount);
}
