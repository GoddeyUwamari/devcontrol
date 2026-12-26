/**
 * AWS Compute Optimizer as the EC2 rightsizing source (C4b; Decision 1).
 *
 * Three read-only calls, all in role contract v2 only (the inline policy
 * DevControlComputeOptimizerRead, lib/aws/customer-role-co-policy.json), in this order:
 *   - GetEnrollmentStatus, once per scan in the home region;
 *   - GetEC2InstanceRecommendations, every page, only when the account is Active;
 *   - GetIdleRecommendations (C4b-on ON-4), every page, EC2 instances only, and only
 *     after the EC2 listing was read in full. If it fails, the whole read fails with the
 *     same states and holds (FD-3): never the EC2 records without the idle ones.
 * It never constructs UpdateEnrollmentStatus, a preferences write or an export
 * (customer-role-iam-coverage.static.test.ts), never passes accountIds (the
 * management-account parameter) and never asks for enhanced metrics or a longer
 * lookback.
 *
 * States, in the order they are decided:
 *   - home region without a Compute Optimizer endpoint -> not_available_in_region,
 *     no call;
 *   - OptInRequiredException, or enrollment Inactive -> not_enrolled. Classified
 *     before the generic classifier, which would call it an 'error';
 *   - Pending / Failed -> enrollment_pending / enrollment_failed;
 *   - Active, updated by AWS less than 24 hours ago -> available, enrollment
 *     active_not_ready (PR-2: "AWS is still analysing"); otherwise active;
 *   - AccessDenied (by error name only) -> couldnt_check, marked accessDenied
 *     (PR-2, G-2 and D7). The source is called only for a v2-ready role
 *     (computeOptimizerCallDecision), so a refusal is an SCP, a boundary or an
 *     explicit deny: "update your connection" would be false. A known v1 role is
 *     never called (update_connection is decided from the saved compare only);
 *   - anything else -> couldnt_check with its class; an unrecognised enrollment
 *     status or an incomplete listing too. Never 'permissions' (J-6).
 *
 * Parsing is strict: each enum is one of the values DevControl knows, or
 * 'unrecognized'. The finding is known only in the spelling the live API
 * returned in the founder's runbook (runbook-confirmed, c4b-build.md):
 * OVER_PROVISIONED, UNDER_PROVISIONED, OPTIMIZED. Any other value (the SDK
 * documentation's camel case included) is unrecognized: skipped and counted. Nothing AWS writes as free text (statusReason, errors[].message,
 * an exception's message) is read, logged or returned.
 */
import { GetEC2InstanceRecommendationsCommand, GetEnrollmentStatusCommand, GetIdleRecommendationsCommand } from '@aws-sdk/client-compute-optimizer';
import { COMPUTE_OPTIMIZER_UNAVAILABLE_REGIONS } from '../config/ec2-rightsizing-rule';
import { listAllPages } from '../utils/awsCallPolicy';
import { classifyCheckFailure } from './cost-analysis-outcome';
import type {
  ActiveEnrollment,
  IdleFinding,
  IdleRecord,
  MigrationEffort,
  PerformanceRiskLevel,
  RecommendationSourceKind,
  RecordedInstanceState,
  ReportedAmount,
  RightsizingFinding,
  RightsizingOption,
  RightsizingRecord,
  RightsizingSource,
  RightsizingSourceRead,
  SavingsEstimationSource,
  Unrecognized,
} from './rightsizing-source';

/** A client that can send one command: the scan's Compute Optimizer client, under the call policy. */
export type ComputeOptimizerSender = { send: (command: any, options?: { abortSignal?: AbortSignal }) => Promise<any> };

/** At most 1000 per page (AWS documented maximum). */
export const RECOMMENDATIONS_PAGE_SIZE = 1000;

/**
 * At most 100 per page: GetIdleRecommendations has its own documented maximum, not the EC2 call's
 * 1000 (https://docs.aws.amazon.com/compute-optimizer/latest/APIReference/API_GetIdleRecommendations.html,
 * maxResults, read 2026-12-25). Sandbox gate G17 confirms it live.
 */
export const IDLE_RECOMMENDATIONS_PAGE_SIZE = 100;

const UNRECOGNIZED: Unrecognized = 'unrecognized';

/** The finding values the live API returned (runbook-confirmed): upper snake case only. Anything else is unrecognized. */
const FINDINGS: Readonly<Record<string, RightsizingFinding>> = Object.freeze({
  OVER_PROVISIONED: 'over_provisioned',
  UNDER_PROVISIONED: 'under_provisioned',
  OPTIMIZED: 'optimized',
});

/**
 * The idle finding values AWS documents (SDK IdleFinding). Not yet seen from the live API: the EC2
 * finding above came back in another spelling than its documentation, so these are matched in any
 * letter case (keys are lower case; founder decision FD-B) and G17 records the live spelling. Any
 * other value is unrecognized, never idle.
 */
const IDLE_FINDINGS: Readonly<Record<string, IdleFinding>> = Object.freeze({
  idle: 'idle',
  unattached: 'unattached',
  unused: 'unused',
});

/** The 20 EC2 finding reason codes (SDK InstanceRecommendationFindingReasonCode). */
export const KNOWN_REASON_CODES: ReadonlySet<string> = new Set([
  'CPUOverprovisioned', 'CPUUnderprovisioned',
  'DiskIOPSOverprovisioned', 'DiskIOPSUnderprovisioned',
  'DiskThroughputOverprovisioned', 'DiskThroughputUnderprovisioned',
  'EBSIOPSOverprovisioned', 'EBSIOPSUnderprovisioned',
  'EBSThroughputOverprovisioned', 'EBSThroughputUnderprovisioned',
  'GPUMemoryOverprovisioned', 'GPUMemoryUnderprovisioned',
  'GPUOverprovisioned', 'GPUUnderprovisioned',
  'MemoryOverprovisioned', 'MemoryUnderprovisioned',
  'NetworkBandwidthOverprovisioned', 'NetworkBandwidthUnderprovisioned',
  'NetworkPPSOverprovisioned', 'NetworkPPSUnderprovisioned',
]);

/** SDK PlatformDifference. */
export const KNOWN_PLATFORM_DIFFERENCES: ReadonlySet<string> = new Set([
  'Architecture', 'Hypervisor', 'InstanceStoreAvailability', 'NetworkInterface', 'StorageInterface', 'VirtualizationType',
]);

const INSTANCE_STATES: ReadonlySet<string> = new Set(['pending', 'running', 'shutting-down', 'terminated', 'stopping', 'stopped']);
const RISK_LEVELS: ReadonlySet<string> = new Set(['VeryLow', 'Low', 'Medium', 'High']);
const SAVINGS_SOURCES: ReadonlySet<string> = new Set(['PublicPricing', 'CostExplorerRightsizing', 'CostOptimizationHub']);
const SOURCE_KINDS: Readonly<Record<string, RecommendationSourceKind>> = Object.freeze({
  Ec2Instance: 'ec2_instance',
  AutoScalingGroup: 'auto_scaling_group',
});
/** The other source types the SDK defines: known, but not an EC2 instance. */
const OTHER_SOURCE_TYPES: ReadonlySet<string> = new Set([
  'AuroraDBClusterStorage', 'DocumentDBCluster', 'DynamoDBTable', 'EbsVolume', 'EcsService', 'ElastiCacheCluster',
  'LambdaFunction', 'License', 'MemoryDBCluster', 'NatGateway', 'RdsDBInstance', 'RdsDBInstanceStorage', 'SageMakerEndpoint', 'WorkSpaces',
]);

const str = (value: unknown): string | null => (typeof value === 'string' && value !== '' ? value : null);

function known<T extends string>(value: unknown, allowed: ReadonlySet<string>): T | Unrecognized | null {
  if (value === undefined || value === null) return null;
  return typeof value === 'string' && allowed.has(value) ? (value as T) : UNRECOGNIZED;
}

function finite(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function isoTime(value: unknown): string | null {
  return value instanceof Date && Number.isFinite(value.getTime()) ? value.toISOString() : null;
}

/** AWS's monthly savings estimate, or null when AWS sent none. A malformed amount is no amount, never 0. */
function reportedAmount(value: unknown): ReportedAmount | null {
  const estimated = (value as { estimatedMonthlySavings?: { currency?: unknown; value?: unknown } } | null | undefined)?.estimatedMonthlySavings;
  if (!estimated) return null;
  const amount = finite(estimated.value);
  if (amount === null) return null;
  const currency = estimated.currency === 'USD' || estimated.currency === 'CNY' ? estimated.currency : UNRECOGNIZED;
  return { currency, value: amount };
}

function parseOption(raw: unknown): RightsizingOption {
  const o = (raw ?? {}) as Record<string, unknown>;
  const differences = Array.isArray(o.platformDifferences) ? o.platformDifferences : [];
  return {
    rank: finite(o.rank),
    instanceType: str(o.instanceType),
    performanceRisk: finite(o.performanceRisk),
    migrationEffort: known<MigrationEffort>(o.migrationEffort, RISK_LEVELS),
    platformDifferences: differences.filter((d): d is string => typeof d === 'string' && KNOWN_PLATFORM_DIFFERENCES.has(d)),
    unrecognizedPlatformDifferences: differences.filter((d) => !(typeof d === 'string' && KNOWN_PLATFORM_DIFFERENCES.has(d))).length,
    awsOnDemandMonthlySavings: reportedAmount(o.savingsOpportunity),
    awsAfterDiscountsMonthlySavings: reportedAmount(o.savingsOpportunityAfterDiscounts),
  };
}

/** One InstanceRecommendation, normalised. Pure. */
export function parseInstanceRecommendation(raw: unknown): RightsizingRecord {
  const r = (raw ?? {}) as Record<string, unknown>;
  const reasons = Array.isArray(r.findingReasonCodes) ? r.findingReasonCodes : [];
  const sources = Array.isArray(r.recommendationSources) ? r.recommendationSources : [];
  const metrics = Array.isArray(r.utilizationMetrics) ? r.utilizationMetrics : [];
  const preferences = (r.effectiveRecommendationPreferences ?? {}) as { savingsEstimationMode?: { source?: unknown } };
  const finding = r.finding === undefined || r.finding === null
    ? null
    : (typeof r.finding === 'string' && Object.prototype.hasOwnProperty.call(FINDINGS, r.finding) && FINDINGS[r.finding]) || UNRECOGNIZED;
  const idle = r.idle === undefined || r.idle === null ? null : r.idle === 'True' ? 'true' : r.idle === 'False' ? 'false' : UNRECOGNIZED;
  return {
    instanceArn: str(r.instanceArn),
    accountId: str(r.accountId),
    currentInstanceType: str(r.currentInstanceType),
    finding,
    reasonCodes: reasons.filter((c): c is string => typeof c === 'string' && KNOWN_REASON_CODES.has(c)),
    unrecognizedReasonCodes: reasons.filter((c) => !(typeof c === 'string' && KNOWN_REASON_CODES.has(c))).length,
    instanceState: known<RecordedInstanceState>(r.instanceState, INSTANCE_STATES),
    idle,
    sourceKinds: sources.map((s) => {
      const type = (s as { recommendationSourceType?: unknown } | null)?.recommendationSourceType;
      if (typeof type !== 'string') return UNRECOGNIZED;
      return SOURCE_KINDS[type] ?? (OTHER_SOURCE_TYPES.has(type) ? 'other' : UNRECOGNIZED);
    }),
    currentPerformanceRisk: known<PerformanceRiskLevel>(r.currentPerformanceRisk, RISK_LEVELS),
    lookBackPeriodInDays: finite(r.lookBackPeriodInDays),
    lastRefreshTimestamp: isoTime(r.lastRefreshTimestamp),
    memoryAnalysed: metrics.some((m) => (m as { name?: unknown } | null)?.name === 'Memory'),
    savingsEstimationSource: known<SavingsEstimationSource>(preferences.savingsEstimationMode?.source, SAVINGS_SOURCES),
    options: (Array.isArray(r.recommendationOptions) ? r.recommendationOptions : []).map(parseOption),
  };
}

/** An idle record's amount: as reportedAmount, but a currency DevControl does not know is no figure (plan section 4). CNY is kept as CNY, never converted. */
function idleAmount(value: unknown): ReportedAmount | null {
  const amount = reportedAmount(value);
  return amount && amount.currency !== UNRECOGNIZED ? amount : null;
}

/** One IdleRecommendation, normalised. Pure. AWS's findingDescription is free text: never read. */
export function parseIdleRecommendation(raw: unknown): IdleRecord {
  const r = (raw ?? {}) as Record<string, unknown>;
  const spelling = typeof r.finding === 'string' ? r.finding.toLowerCase() : '';
  const finding = r.finding === undefined || r.finding === null
    ? null
    : Object.prototype.hasOwnProperty.call(IDLE_FINDINGS, spelling) ? IDLE_FINDINGS[spelling] : UNRECOGNIZED;
  return {
    instanceArn: str(r.resourceArn),
    finding,
    onDemand: idleAmount(r.savingsOpportunity),
    afterDiscounts: idleAmount(r.savingsOpportunityAfterDiscounts),
    lookBack: finite(r.lookBackPeriodInDays),
    lastRefresh: isoTime(r.lastRefreshTimestamp),
  };
}

/** The identifiers in a successful response's errors[]: never AWS's code or message text. */
function errorIdentifiers(errors: unknown): string[] {
  return (Array.isArray(errors) ? errors : [])
    .map((e) => str((e as { identifier?: unknown } | null)?.identifier))
    .filter((identifier): identifier is string => identifier !== null);
}

/** Error names AWS uses for "your permissions do not allow this" (the permission check's narrow rule). */
const DENIED_NAMES: ReadonlySet<string> = new Set(['AccessDenied', 'AccessDeniedException', 'UnauthorizedOperation']);

const errorName = (error: unknown): string | null => {
  const e = (error ?? {}) as { name?: unknown; Code?: unknown; code?: unknown };
  for (const n of [e.name, e.Code, e.code]) if (typeof n === 'string') return n;
  return null;
};

/**
 * A failed Compute Optimizer call's state. Reads the error's name/code only, never its message.
 * Never update_connection (PR-2, G-2 and D7): an AccessDenied is "Couldn't check", marked
 * accessDenied so the caller can hold it (D5).
 */
export function classifyComputeOptimizerError(error: unknown): { state: 'not_enrolled' } | Extract<RightsizingSourceRead, { state: 'couldnt_check' }> {
  const e = (error ?? {}) as { name?: unknown; Code?: unknown; code?: unknown };
  const names = [e.name, e.Code, e.code].filter((n): n is string => typeof n === 'string');
  // Before the generic classifier, which files OptInRequiredException under 'error' (Stage A §C.2-A).
  if (names.includes('OptInRequiredException')) return { state: 'not_enrolled' };
  if (names.some((n) => DENIED_NAMES.has(n))) return { state: 'couldnt_check', reason: 'error', accessDenied: true };
  const reason = classifyCheckFailure(error);
  // J-6: anything not named as a permission refusal is "Couldn't check", never "access denied".
  return { state: 'couldnt_check', reason: reason === 'permissions' ? 'error' : reason };
}

/** AWS's "up to 24 hours" to analyse a newly enrolled account (Stage A §2.2, R-7: DevControl's inference). */
export const ENROLLMENT_SETTLE_MS = 24 * 60 * 60 * 1000;

/** The enrollment value GetEnrollmentStatus gave, normalised. Pure; `now` from the caller. */
export type EnrollmentValue = ActiveEnrollment | 'inactive' | 'pending' | 'failed' | 'unrecognized';

export function enrollmentValueOf(response: unknown, now: Date): EnrollmentValue {
  const r = (response ?? {}) as { status?: unknown; lastUpdatedTimestamp?: unknown };
  if (r.status === 'Inactive') return 'inactive';
  if (r.status === 'Pending') return 'pending';
  if (r.status === 'Failed') return 'failed';
  if (r.status !== 'Active') return 'unrecognized';
  const updated = r.lastUpdatedTimestamp;
  // An Active account without a usable update time is read as settled: never "still analysing" forever.
  if (!(updated instanceof Date) || !Number.isFinite(updated.getTime())) return 'active';
  return now.getTime() - updated.getTime() < ENROLLMENT_SETTLE_MS ? 'active_not_ready' : 'active';
}

export function computeOptimizerAvailableIn(region: string): boolean {
  return !COMPUTE_OPTIMIZER_UNAVAILABLE_REGIONS.includes(region);
}

export class ComputeOptimizerEc2Source implements RightsizingSource {
  readonly provider = 'aws_compute_optimizer' as const;

  constructor(private readonly client: ComputeOptimizerSender | undefined) {}

  async read({ region, now = new Date() }: { region: string; now?: Date }): Promise<RightsizingSourceRead> {
    if (!computeOptimizerAvailableIn(region)) return { state: 'not_available_in_region' };
    if (!this.client) return { state: 'couldnt_check', reason: 'error' };

    let enrollment: EnrollmentValue;
    try {
      enrollment = enrollmentValueOf(await this.client.send(new GetEnrollmentStatusCommand({})), now);
    } catch (error) {
      console.warn(`[EC2Rightsizing] GetEnrollmentStatus did not succeed (${errorName(error)?.slice(0, 64) ?? 'unknown error'})`);
      return classifyComputeOptimizerError(error);
    }
    if (enrollment === 'inactive') return { state: 'not_enrolled' };
    if (enrollment === 'pending') return { state: 'enrollment_pending' };
    if (enrollment === 'failed') return { state: 'enrollment_failed' };
    if (enrollment === 'unrecognized') return { state: 'couldnt_check', reason: 'error' };

    const resourceErrorIdentifiers: string[] = [];
    let records: RightsizingRecord[];
    try {
      const listing = await listAllPages<unknown>('EC2 rightsizing: GetEC2InstanceRecommendations', async (token) => {
        const page = await this.client!.send(new GetEC2InstanceRecommendationsCommand({ maxResults: RECOMMENDATIONS_PAGE_SIZE, nextToken: token }));
        resourceErrorIdentifiers.push(...errorIdentifiers(page?.errors));
        return { items: page?.instanceRecommendations ?? [], nextToken: page?.nextToken };
      });
      if (!listing.complete) return { state: 'couldnt_check', reason: 'too_many_resources' };
      records = listing.items.map(parseInstanceRecommendation);
    } catch (error) {
      console.warn(`[EC2Rightsizing] GetEC2InstanceRecommendations did not succeed (${errorName(error)?.slice(0, 64) ?? 'unknown error'})`);
      return classifyComputeOptimizerError(error);
    }

    // Only after the EC2 listing was read in full (C4b-on ON-4). A failure here fails the whole read (FD-3).
    const idleResourceErrorIdentifiers: string[] = [];
    try {
      const idle = await listAllPages<unknown>('EC2 rightsizing: GetIdleRecommendations', async (token) => {
        const page = await this.client!.send(new GetIdleRecommendationsCommand({
          filters: [{ name: 'ResourceType', values: ['EC2Instance'] }],
          maxResults: IDLE_RECOMMENDATIONS_PAGE_SIZE,
          nextToken: token,
        }));
        idleResourceErrorIdentifiers.push(...errorIdentifiers(page?.errors));
        return { items: page?.idleRecommendations ?? [], nextToken: page?.nextToken };
      });
      if (!idle.complete) return { state: 'couldnt_check', reason: 'too_many_resources' };
      return {
        state: 'available', enrollment, records, idleRecords: idle.items.map(parseIdleRecommendation),
        resourceErrorIdentifiers, idleResourceErrorIdentifiers,
      };
    } catch (error) {
      console.warn(`[EC2Rightsizing] GetIdleRecommendations did not succeed (${errorName(error)?.slice(0, 64) ?? 'unknown error'})`);
      return classifyComputeOptimizerError(error);
    }
  }
}
