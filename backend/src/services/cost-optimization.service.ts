import {
  CloudWatchClient,
  GetMetricStatisticsCommand,
  Statistic,
} from '@aws-sdk/client-cloudwatch';
import {
  EC2Client,
  DescribeInstancesCommand,
  DescribeAddressesCommand,
  DescribeReservedInstancesCommand,
  DescribeVolumesCommand,
  DescribeSnapshotsCommand,
  DescribeImagesCommand,
  DescribeLockedSnapshotsCommand,
  DescribeNatGatewaysCommand,
  DescribeRouteTablesCommand,
  Instance,
  NatGateway,
  RouteTable,
  Reservation,
  Snapshot,
  Image,
  LockedSnapshotsInfo,
  Volume,
} from '@aws-sdk/client-ec2';
import { DescribeDBInstancesCommand, DBInstance } from '@aws-sdk/client-rds';
import { ListBackupVaultsCommand, ListRecoveryPointsByBackupVaultCommand, BackupVaultListMember, RecoveryPointByBackupVault } from '@aws-sdk/client-backup';
import { S3Client, ListBucketsCommand, GetBucketLocationCommand } from '@aws-sdk/client-s3';
import { LambdaClient, ListFunctionsCommand } from '@aws-sdk/client-lambda';
import { DescribeLogGroupsCommand, DescribeLogStreamsCommand, LogGroup } from '@aws-sdk/client-cloudwatch-logs';
import { DescribeClusterCommand, DescribeClusterVersionsCommand, ListClustersCommand, type Cluster, type ClusterVersionInformation } from '@aws-sdk/client-eks';
import { projectLambdaFunction } from './aws-response-projections';
import { PoolClient } from 'pg';
import { CreateRecommendationRequest, RecommendationSeverity } from '../types';
import { AWSClientFactory, AWSClients, assumedRoleSourceOf, ec2RightsizingPlanIncludes, parseAccountIdFromArn } from './aws-client-factory.service';
import { awsConnectionIdentity } from '../repositories/aws-accounts.repository';
import type { ScanContext } from './scan-context';
import { ConnectionChangedError, connectionIdentityOfClients } from './aws-connection-fence';
import { fetchMetricDataBatchWithStatus, type BatchMetricQuery } from './cloudwatch-metric-batch.util';
import {
  emptyLowActivityCounts,
  judgeLowActivityMetrics,
  judgeLowActivityTopology,
  lowActivityDescription,
  lowActivityFindingMetadata,
  lowActivityWindow,
  type InstanceMetricReadings,
  type LowActivityCheckCounts,
  type LowActivityOutcome,
  type MetricReading,
} from './low-activity-evaluation';
import { readAutoScalingMembers, readLowActivityTopology } from './low-activity-topology';
import { LOW_ACTIVITY_RULE } from '../config/low-activity-rule';
import { RDS_IDLE_RULE } from '../config/rds-idle-rule';
import { EBS_OLD_SNAPSHOT_RULE, EBS_SNAPSHOT_RESOURCE_TYPE } from '../config/ebs-old-snapshot-rule';
import {
  RDS_IDLE_METRIC_NAMES,
  emptyRdsIdleCounts,
  judgeRdsIdleMetrics,
  judgeRdsIdleScope,
  rdsIdleDescription,
  rdsIdleFindingMetadata,
  rdsIdleSavings,
  rdsIdleSavingsBasis,
  rdsIdleSavingsMetadata,
  rdsIdleWindow,
  type RdsMetric,
  type RdsMetricReading,
  type RdsMetricReadings,
  type RdsIdleCheckCounts,
} from './rds-idle-evaluation';
import {
  countSnapshotExclusion,
  emptyOldSnapshotCounts,
  judgeOldSnapshot,
  lockPreventsDeletion,
  judgeSnapshotBasics,
  snapshotDescription,
  snapshotIdFromRecoveryPointArn,
  snapshotSeverity,
  snapshotUpperBound,
  type OldSnapshotCheckCounts,
  type SnapshotCouldntCheckReason,
} from './ebs-old-snapshot-evaluation';
import { NAT_GATEWAY_IDLE_RULE, NAT_GATEWAY_RESOURCE_TYPE } from '../config/nat-gateway-idle-rule';
import {
  NAT_METRICS,
  NAT_METRIC_DEFINITIONS,
  NAT_PRICE_EVIDENCE,
  emptyNatIdleCounts,
  judgeNatMetrics,
  judgeNatScope,
  natElasticIpCount,
  natGatewayRouteTables,
  natIdleDescription,
  natIdleFindingMetadata,
  natIdleSavings,
  natIdleSavingsBasis,
  natIdleWindow,
  type NatIdleCheckCounts,
  type NatMetric,
  type NatMetricReading,
  type NatMetricReadings,
} from './nat-gateway-idle-evaluation';
import { CLOUDWATCH_LOGS_UNUSED_RULE, CLOUDWATCH_LOG_GROUP_RESOURCE_TYPE } from '../config/cloudwatch-logs-unused-rule';
import {
  emptyCloudWatchLogsUnusedCounts,
  judgeIncomingBytes,
  judgeLogGroupScope,
  judgeNewestStream,
  logGroupUnusedDescription,
  logGroupUnusedFindingMetadata,
  logGroupUnusedWindow,
  neverExpires,
  type CloudWatchLogsUnusedCheckCounts,
  type NewestStreamRead,
} from './cloudwatch-logs-unused-evaluation';
import { CLOUDWATCH_LOGS_RETENTION_RULE } from '../config/cloudwatch-logs-retention-rule';
import {
  emptyCloudWatchLogsRetentionCounts,
  judgeLogGroupRetention,
  logGroupRetentionDescription,
  logGroupRetentionFindingMetadata,
  type CloudWatchLogsRetentionCheckCounts,
  type UnusedRuleOutcome,
} from './cloudwatch-logs-retention-evaluation';
import { EKS_RESOURCE_TYPE } from '../config/eks-extended-support-rule';
import {
  EKS_PRICE_EVIDENCE,
  eksExtendedSupportDescription,
  eksExtendedSupportFindingMetadata,
  eksExtendedSupportSavings,
  eksExtendedSupportSavingsBasis,
  eksVersionRowsByVersion,
  emptyEksExtendedSupportCounts,
  judgeEksCluster,
  judgeEksVersion,
  type EksCandidate,
  type EksExtendedSupportCheckCounts,
} from './eks-extended-support-evaluation';
import { pool } from '../config/database';
import {
  EC2_PRICE_SOURCE_DEFAULT,
  EC2_PRICE_SOURCE_LIST_TABLE,
  SEVERITY_BASIS_FIXED_LOW_UNKNOWN_PRICE,
  subCentSavingsMetadata,
  type EC2PriceSource,
} from './estimated-savings';
import {
  AwsCallPolicy,
  DEFAULT_AWS_CALL_POLICY,
  MAX_LIST_FUNCTIONS_PAGES,
  MAX_DESCRIBE_LOG_GROUPS_PAGES,
  mapWithConcurrency,
  listAllPages,
  isAccessDeniedError,
  withCallPolicyOnClients,
  type Listing,
} from '../utils/awsCallPolicy';
import {
  ISSUE_EC2_IDLE_INSTANCE,
  ISSUE_RDS_OVERSIZED_INSTANCE,
  ISSUE_EC2_UNUSED_ELASTIC_IP,
  ISSUE_EC2_RESERVED_INSTANCE_OPPORTUNITY,
  ISSUE_EBS_UNATTACHED_VOLUME,
  ISSUE_EBS_GP2_TO_GP3,
  ISSUE_S3_LIFECYCLE_OPTIMIZATION,
  ISSUE_LAMBDA_LOW_USAGE,
  ISSUE_DYNAMODB_CAPACITY,
  ISSUE_DYNAMODB_ON_DEMAND_VS_PROVISIONED,
  ISSUE_RDS_IDLE_INSTANCE,
  ISSUE_EBS_OLD_SNAPSHOT,
  ISSUE_NAT_GATEWAY_IDLE,
  ISSUE_CLOUDWATCH_LOG_GROUP_UNUSED,
  ISSUE_CLOUDWATCH_LOG_GROUP_NO_RETENTION,
  ISSUE_EC2_AWS_IDLE,
  ISSUE_EC2_RIGHTSIZING,
  ISSUE_EKS_EXTENDED_SUPPORT,
} from '../config/optimization-rules';
import { isEc2RightsizingEnabled } from '../config/ec2-rightsizing-rule';
import { ComputeOptimizerEc2Source } from './compute-optimizer-ec2-source';
import type { RightsizingSource, RightsizingSourceRead } from './rightsizing-source';
import {
  databaseRightsizingReadinessStore,
  readRightsizingForScan,
  type RightsizingConnection,
  type RightsizingReadinessStore,
} from './compute-optimizer-scan-read';
import {
  awsIdleDescription,
  awsIdleFindingMetadata,
  ec2ResourceIdentity,
  ec2RightsizingDescription,
  ec2RightsizingFindingMetadata,
  emptyEc2RightsizingCounts,
  inventoryFromInstances,
  judgeEc2Rightsizing,
  rightsizingMembershipLookupIds,
  storedFindingViolation,
  withAwsSignal,
  type AutoScalingMembership,
  type Ec2RightsizingCheckCounts,
} from './ec2-rightsizing-evaluation';
import { withServerIdentity } from './ec2-finding-family';
import {
  estimateEBSMonthlyCost,
  S3_STANDARD_PER_GB_MONTH_USD,
  S3_STANDARD_IA_PER_GB_MONTH_USD,
  estimateLambdaMonthlyCostFromUsage,
  estimateDynamoDBProvisionedMonthlyCost,
  estimateDynamoDBProvisionedCostFromUnitHours,
  estimateDynamoDBOnDemandCostFromRequestUnits,
  DYNAMODB_PROVISIONED_RCU_PER_HOUR_USD,
  DYNAMODB_PROVISIONED_WCU_PER_HOUR_USD,
  DYNAMODB_ON_DEMAND_RRU_PRICE_PER_MILLION_USD,
  DYNAMODB_ON_DEMAND_WRU_PRICE_PER_MILLION_USD,
} from '../config/aws-pricing';
import { getBucketLifecycleStatus, hasOnlyNonExpiringRules } from './s3-lifecycle.util';
import { regionFromLocationConstraint } from './s3-bucket-tags.util';
import { getLambdaUsageOverWindow, LAMBDA_USAGE_WINDOW_DAYS } from './lambda-usage.util';
import { OptimizationRuleConfigService, EffectiveOptimizationRuleConfig } from './optimization-rule-config.service';
import { describeDynamoDBTable, DynamoDBTableConfig } from './dynamodb-table.util';
import { describeDynamoDBAutoscaling } from './dynamodb-autoscaling.util';
import {
  fetchDynamoDBCapacityMetrics,
  analyzeDynamoDBCapacityDimension,
  DynamoDBCapacityDimensionAnalysis,
  analyzeDynamoDBModeComparisonDimension,
  DynamoDBModeComparisonDimensionAnalysis,
  DYNAMODB_CAPACITY_ANALYSIS_WINDOW_DAYS,
  DYNAMODB_CAPACITY_PERIOD_SECONDS,
} from './dynamodb-capacity-analysis.util';
import { classifyCheckFailure, type CheckFailureReason } from './cost-analysis-outcome';
import { centsText, modeledAdvantageBelowFloorReason, modeledCostDifferenceText, modeledOnDemandCostText, roundsToZeroCents } from './dynamodb-cost-text';
import { awsErrorForLog } from '../utils/aws-error-log';
import { workspaceTagSql } from '../config/aws-account-scope';

// Enterprise Workstream 3B: the low-usage threshold (default 10, same
// heuristic rationale this comment previously documented -- 30-day window,
// longer than idle EC2's 7-day window, because Lambda invocation patterns
// legitimately include weekly/monthly batch jobs a 7-day window would
// misclassify as unused) now lives as the canonical default in
// OPTIMIZATION_RULE_PARAMETERS (config/optimization-rules.ts), resolved
// per-organization by analyzeAllResources() before this detector runs. No
// hardcoded constant here anymore -- see detectLowUsageLambdaFunctions()'s
// `config` parameter.

// Phase 3E, dynamodb_capacity: locked v1 eligibility policy (see the
// methodology checkpoints -- do not change without a new methodology
// review). 20% is AWS's own documented reference investigation signal
// (https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/CostOptimization_RightSizedProvisioning.html),
// adopted as DevControl's v1 threshold -- NOT an AWS-mandated rule, and
// never described as one in evidence text. 85%/576 are DevControl policy
// choices (conservative, not AWS-derived): a table must show hourly-average
// utilization below 20% for at least 85% of its valid hourly intervals, over
// a real, non-sparse sample (>=576 of the nominal 720 hourly intervals in a
// 30-day window actually had both a consumed and a provisioned datapoint).
const DYNAMODB_CAPACITY_REFERENCE_UTILIZATION_THRESHOLD_PERCENT = 20;
const DYNAMODB_CAPACITY_MIN_LOW_UTILIZATION_INTERVAL_PERCENT = 85;
const DYNAMODB_CAPACITY_NOMINAL_INTERVALS = (DYNAMODB_CAPACITY_ANALYSIS_WINDOW_DAYS * 24 * 60 * 60) / DYNAMODB_CAPACITY_PERIOD_SECONDS; // 720
const DYNAMODB_CAPACITY_MIN_VALID_INTERVALS = Math.round(DYNAMODB_CAPACITY_NOMINAL_INTERVALS * 0.8); // 576 -- 80% of nominal

// Phase 3E, `dynamodb_on_demand_vs_provisioned`: locked v1 methodology, per
// the dedicated methodology-research checkpoint (kept deliberately separate
// from dynamodb_capacity's own constants above -- this rule answers a
// different question and is not bound by that rule's thresholds).
//
// Reuses dynamodb_capacity's window/period/completeness-floor shape for
// consistency and cache reuse (same 30-day/1-hour analysis basis, same
// 80%-of-nominal completeness bar), but every numeric value below is this
// rule's own, independently labeled decision -- never assume it matches the
// dynamodb_capacity constants above just because the shape is the same.
const DYNAMODB_MODE_COMPARISON_NOMINAL_INTERVALS = (DYNAMODB_CAPACITY_ANALYSIS_WINDOW_DAYS * 24 * 60 * 60) / DYNAMODB_CAPACITY_PERIOD_SECONDS; // 720
const DYNAMODB_MODE_COMPARISON_MIN_VALID_INTERVALS = Math.round(DYNAMODB_MODE_COMPARISON_NOMINAL_INTERVALS * 0.8); // 576 -- 80% of nominal, DevControl policy (data-completeness floor)

// AWS's own documented reference point (not a hard AWS requirement, not a
// DevControl guarantee): "On-demand mode costs less for workloads with
// average provisioned capacity utilization below approximately 35%."
// https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/CostOptimization_TableCapacityMode.html
// Evaluated independently per dimension (read, write) -- AWS does not
// publish a blended read/write figure, and this codebase must not invent one.
const DYNAMODB_MODE_COMPARISON_UTILIZATION_REFERENCE_PERCENT = 35;

// DevControl policy -- NOT AWS guidance. AWS's own guide describes
// on-demand-favorable workloads qualitatively ("drops to zero or below 30%
// of the peak for a given hour") but never states how often that must occur.
// 30% of peak is AWS's number; requiring it in >=40% of valid hourly
// intervals is DevControl's own frequency floor, chosen so a workload that
// is merely steadily low (peak approx. average, i.e. not bursty/variable at
// all) cannot qualify just because its average utilization happens to be low.
const DYNAMODB_MODE_COMPARISON_VARIABILITY_PEAK_FRACTION = 0.3;
const DYNAMODB_MODE_COMPARISON_MIN_PERCENT_INTERVALS_BELOW_PEAK_FRACTION = 40;

/**
 * DevControl's monthly list-price table for EC2 instance types (us-east-1,
 * on-demand), used for every region: the price lookup never reads the
 * instance's region. Exported so tests can add a type; nothing else writes to it.
 */
export const EC2_MONTHLY_LIST_PRICES: Record<string, number> = {
  't2.micro': 8.5,
  't2.small': 17,
  't2.medium': 34,
  't2.large': 68,
  't3.micro': 7.5,
  't3.small': 15,
  't3.medium': 30,
  't3.large': 60,
  't3.xlarge': 120,
  't3.2xlarge': 240,
  'm5.large': 70,
  'm5.xlarge': 140,
  'm5.2xlarge': 280,
  'm5.4xlarge': 560,
  'c5.large': 62,
  'c5.xlarge': 124,
  'c5.2xlarge': 248,
  'r5.large': 91,
  'r5.xlarge': 182,
  'r5.2xlarge': 364,
};

/** The figure used when an instance type is not in the table: its real price is unknown. */
export const EC2_UNLISTED_DEFAULT_MONTHLY_COST = 50;


// DevControl policy -- NOT AWS guidance. Both must hold before a modeled
// cost difference becomes an actual recommendation, to avoid a
// "switch modes to save $1.80/month"-shaped result: percentage guards
// against a small percentage difference on a low-cost table looking
// dramatic in relative terms, and the absolute floor guards against a large
// percentage difference on a tiny-dollar table.
const DYNAMODB_MODE_COMPARISON_MIN_PERCENTAGE_ADVANTAGE = 20;
const DYNAMODB_MODE_COMPARISON_MIN_ABSOLUTE_ADVANTAGE_USD = 15;

// AWS-published gp3 baseline performance included at no extra charge --
// exceeding either means real AWS charges for provisioned IOPS/throughput
// that this codebase does not price anywhere, so gp2_to_gp3 must not
// recommend migration for a volume that would need it.
const GP3_INCLUDED_BASELINE_IOPS = 3000;
const GP3_INCLUDED_BASELINE_THROUGHPUT_MIBPS = 125;
// AWS-published gp2 IOPS formula, used only as a fallback when AWS doesn't
// report a real Iops value on the volume itself.
const GP2_BASELINE_IOPS_PER_GB = 3;
const GP2_MIN_IOPS = 100;
const GP2_MAX_IOPS = 16000;

interface OptimizationIssue {
  resourceId: string;
  resourceName: string;
  resourceType: string;
  issue: string;
  description: string;
  potentialSavings: number;
  severity: RecommendationSeverity;
  awsRegion: string;
  metadata: Record<string, any>;
}

// success=false means the detector's AWS call(s) threw internally (auth
// failure, timeout, rate limit, etc.) or its listing stopped at its page limit
// (listAllPages) -- issues is always [] in that case, and MUST NOT be
// interpreted as "this detector found nothing." Only success=true means the
// returned issues array is the complete observation for that detector's scope
// this scan, apart from unknownResourceIds: resources the detector listed but
// could not evaluate this scan (a per-resource read failed, timed out or
// returned too little evidence). Their stored recommendations are neither
// deleted nor ended (multi-region plan M4, P-1). Reserved Instance
// Opportunities use the same success contract but stay outside the occurrence
// lifecycle -- see analyzeAllResources().
interface DetectorResult {
  success: boolean;
  issues: OptimizationIssue[];
  unknownResourceIds?: string[];
  /** See DetectorObservation.endActiveForUnknown. */
  endActiveForUnknown?: boolean;
  /** See DetectorObservation.lowActivity. */
  lowActivity?: LowActivityCheckCounts;
  /** See DetectorObservation.rdsIdle. */
  rdsIdle?: RdsIdleCheckCounts;
  /** See DetectorObservation.oldSnapshots. */
  oldSnapshots?: OldSnapshotCheckCounts;
  /** See DetectorObservation.failureReason. */
  failureReason?: CheckFailureReason;
  /** See DetectorObservation.natIdle. */
  natIdle?: NatIdleCheckCounts;
  /** See DetectorObservation.cloudwatchLogsUnused. */
  cloudwatchLogsUnused?: CloudWatchLogsUnusedCheckCounts;
  /** See DetectorObservation.cloudwatchLogsRetention. */
  cloudwatchLogsRetention?: CloudWatchLogsRetentionCheckCounts;
  /** See DetectorObservation.runUnknownCount. */
  runUnknownCount?: number;
  /**
   * The unused log group check only (C3a), on success: the log retention check's own result (C3b, Rule A),
   * judged from the same DescribeLogGroups listing and Rule B's verdicts. In memory only, never stored.
   */
  logGroupRetention?: DetectorResult;
  /** See DetectorObservation.ec2Rightsizing. */
  ec2Rightsizing?: Ec2RightsizingCheckCounts;
  /** See DetectorObservation.eksExtendedSupport. */
  eksExtendedSupport?: EksExtendedSupportCheckCounts;
  /**
   * The low-activity EC2 check only: its complete running-instance listing, which EC2
   * rightsizing (C4b) uses as this scan's own inventory. In memory only, never stored.
   */
  ec2Inventory?: Instance[];
  /** The low-activity EC2 check only: its outcome for every listed instance (C4b-on ON-5). In memory only. */
  lowActivityOutcomes?: ReadonlyMap<string, LowActivityOutcome>;
}

/** The EC2 rightsizing check's result (C4b-on ON-5): its two kinds of finding, and ec2_idle's findings with AWS's signal beside them. */
interface Ec2RightsizingResult {
  overProvisioned: DetectorResult;
  awsIdle: DetectorResult;
  lowActivityIssues: OptimizationIssue[];
}

// One entry per non-RI detector category, tagged with the fixed `issue`
// string that detector always emits (the same canonical, already-stored
// discriminator used as the identity tuple's third column) so the
// repository's reconciliation logic knows which existing rows a given
// category's success/failure applies to, without re-deriving that mapping.
export interface DetectorObservation {
  issue: string;
  success: boolean;
  recommendations: CreateRecommendationRequest[];
  /**
   * Resources this scan could not evaluate (see DetectorResult): reconciliation
   * leaves their rows as they are. Absent means none.
   */
  unknownResourceIds?: string[];
  /**
   * The low-activity rule (FP2b-Q12): an ACTIVE row for a resource this scan
   * could not check is removed like any other ACTIVE row instead of kept, so a
   * finding never outlives the evidence for it. Decisions (RESOLVED/DISMISSED
   * rows) of unknown resources are still left as they are.
   */
  endActiveForUnknown?: boolean;
  /** The low-activity rule's checked / couldn't-check counts by reason (no resource IDs). */
  lowActivity?: LowActivityCheckCounts;
  /** The idle RDS rule's counts by reason (no resource IDs). */
  rdsIdle?: RdsIdleCheckCounts;
  /** The old EBS snapshot rule's counts by reason (no resource IDs). */
  oldSnapshots?: OldSnapshotCheckCounts;
  /** A failed category only: why it couldn't run (a class, never error text). */
  failureReason?: CheckFailureReason;
  /** The idle NAT gateway rule's counts by reason (no resource IDs). */
  natIdle?: NatIdleCheckCounts;
  /** The unused CloudWatch log group rule's counts by reason, below-floor summary and skipped names (no names). */
  cloudwatchLogsUnused?: CloudWatchLogsUnusedCheckCounts;
  /** The CloudWatch log retention rule's counts by reason (C3b; no log group or policy names). */
  cloudwatchLogsRetention?: CloudWatchLogsRetentionCheckCounts;
  /**
   * How many of unknownResourceIds this check adds to the run's "couldn't be fully checked" total, when
   * that is fewer than all of them because another check of the same scan already counts the rest (C3b,
   * plan Q2: a log group neither CloudWatch check could evaluate is counted once), or because the account's
   * Compute Optimizer state left them undecided (C4b-on P-1: one message for the account). Absent: all of them.
   * unknownResourceIds itself stays complete: reconciliation and decisions' detection need every one.
   */
  runUnknownCount?: number;
  /** The EC2 rightsizing rule's state and counts by reason (C4b; no instance IDs). */
  ec2Rightsizing?: Ec2RightsizingCheckCounts;
  /** The EKS extended-support rule's counts by reason (no cluster names). */
  eksExtendedSupport?: EksExtendedSupportCheckCounts;
}

/** A 12-digit AWS account ID: EC2 rightsizing matches records to it, so without one it makes no call. */
function isScanAccountId(accountId: string | undefined): accountId is string {
  return typeof accountId === 'string' && /^\d{12}$/.test(accountId);
}

/** Every private IPv4 and IPv6 address on an instance's network interfaces. */
export function instanceIpAddresses(instance: Instance): string[] {
  const ips = new Set<string>();
  if (instance.PrivateIpAddress) ips.add(instance.PrivateIpAddress);
  if (instance.Ipv6Address) ips.add(instance.Ipv6Address);
  for (const eni of instance.NetworkInterfaces ?? []) {
    if (eni.PrivateIpAddress) ips.add(eni.PrivateIpAddress);
    for (const address of eni.PrivateIpAddresses ?? []) if (address.PrivateIpAddress) ips.add(address.PrivateIpAddress);
    for (const address of eni.Ipv6Addresses ?? []) if (address.Ipv6Address) ips.add(address.Ipv6Address);
  }
  return [...ips];
}

class CostOptimizationService {
  // Enterprise Workstream 3B, Phase D: resolves per-organization overrides of
  // lambda_low_usage/max_invocations. (The low-activity EC2 rule's thresholds
  // are fixed, config/low-activity-rule.ts; stored ec2_idle overrides are kept
  // but no longer read.)
  // Instantiated once, reused across scans -- resolveEffectiveConfig() itself
  // does no caching (see optimization-rule-config.service.ts), so this is just
  // avoiding repeated object construction, not a data cache.
  private readonly optimizationRuleConfigService = new OptimizationRuleConfigService(pool);
  // Every detector AWS call is made under this policy: a time limit per call, and
  // throttled calls retried with backoff (utils/awsCallPolicy.ts), as in discovery.
  private callPolicy: AwsCallPolicy = DEFAULT_AWS_CALL_POLICY;
  /**
   * C4b: EC2 rightsizing runs only while the shared gate is on (isEc2RightsizingEnabled:
   * the catalog rule is 'implemented'; the post-connect permission check uses the same
   * gate). The rule stays 'planned' until C4b-on (switching rightsizing on and showing the
   * finding), not the role contract v2 publication (Option B, Dec 9: customers on v1 can't
   * run it and get no prompt) and not Compute Optimizer PR-2 (plumbing only, D1), so today
   * no Compute Optimizer call is made and no rightsizing check is recorded on any run.
   * Tests replace this seam to switch it on; no environment, config or flag can (D6).
   */
  private rightsizingEnabled: () => boolean = () => isEc2RightsizingEnabled();
  /**
   * C4b-on ON-1: whether the organization's plan includes EC2 rightsizing, failing closed
   * (ec2RightsizingPlanIncludes). Asked only by a scan without a scan context (the analyze route),
   * only while the gate is on, once, before its clients are built; a discovery scan's context
   * carries its own answer (ScanContext.rightsizingEligible). Tests replace it.
   */
  private rightsizingPlanIncludes: (organizationId: string) => Promise<boolean> = (organizationId) => ec2RightsizingPlanIncludes(organizationId);
  /** The rightsizing source for a scan's clients (Decision 1: AWS Compute Optimizer only, no fallback). */
  private rightsizingSourceFor: (clients: AWSClients) => RightsizingSource = (clients) => new ComputeOptimizerEc2Source(clients.computeOptimizer);
  /** PR-2: the saved compare and readiness the rightsizing read decides from (compute-optimizer-scan-read.ts). Tests replace it. */
  private rightsizingStore: RightsizingReadinessStore = databaseRightsizingReadinessStore();
  /**
   * PR-2: the connection a scan's rightsizing read decides for: the scan context's, or, for a
   * scan without one, the aws_accounts row its clients were built from. Null (no call) when
   * neither is known. Tests replace it.
   */
  private rightsizingConnectionFor: (scanContext: ScanContext | undefined, connectedClients: AWSClients) => RightsizingConnection | null = (scanContext, connectedClients) => {
    if (scanContext) {
      return { awsAccountRowId: scanContext.awsAccountRowId, identity: scanContext.connectionIdentity, roleArn: scanContext.roleArn, awsAccountId: scanContext.awsAccountId };
    }
    const account = assumedRoleSourceOf(connectedClients)?.account;
    const awsAccountId = account ? parseAccountIdFromArn(account.role_arn) : null;
    return account && awsAccountId
      ? { awsAccountRowId: account.id, identity: awsConnectionIdentity(account), roleArn: account.role_arn, awsAccountId }
      : null;
  };

  /**
   * Main analysis function - detects all cost optimization opportunities
   * for the given organization's connected AWS account.
   *
   * Returns the 3 resource-level detectors' output separately from Reserved
   * Instance Opportunities: RI findings use a synthetic, fleet-level
   * aggregate resource_id (`ri-opportunity-${instanceType}`), not a discrete
   * AWS resource, so they are explicitly excluded from the occurrence
   * lifecycle (resolve/dismiss suppression, disappearance/recurrence
   * tracking) applied to the other three -- see
   * CostRecommendationsRepository.reconcileActiveRecommendations() vs.
   * replaceReservedInstanceRecommendations() for how the two paths diverge.
   */
  async analyzeAllResources(
    organizationId: string,
    scanContext?: ScanContext,
    /**
     * The connection the caller's scan lease was taken for (AWS connect PR B). The
     * clients built here must come from that same aws_accounts row; otherwise
     * ConnectionChangedError is thrown before any detector's AWS call, so a lease
     * and clients from two different connections never meet.
     */
    {
      expectedConnection,
      signal,
      onCall,
      checkpoint,
    }: {
      expectedConnection?: string;
      /**
       * Multi-region PR 1b (review M-2): the discovery scan's deadline. Once aborted, no
       * detector call starts and one in flight is abandoned (utils/awsCallPolicy.ts).
       * Unset (every other caller, and a scan without the multi-region flag): no change.
       */
      signal?: AbortSignal;
      /** Multi-region PR 1b: told of every detector call's command (the cost pass's CloudWatch counts in the home region's log line). */
      onCall?: (command: unknown) => void;
      /**
       * Compute Optimizer PR-2 fix round (L-2): the caller's scan lease check
       * (LeaseSession.checkpoint; throws LeaseLostError once the lease is lost). The rightsizing
       * read calls it before each save, so a scan that lost its lease saves no compare and no
       * readiness. Soft-delete PR 1: it also runs before every detector call, so once the lease
       * is known lost no further AWS call of this pass is made. Both production callers pass theirs (the discovery scan, the analyze route);
       * absent only where there is no lease to check.
       */
      checkpoint?: () => void;
    } = {}
  ): Promise<{
    observations: DetectorObservation[];
    riRecommendations: CreateRecommendationRequest[];
    /**
     * Whether the RI check completed. Only then are riRecommendations this scan's
     * complete answer and may replace the stored RI rows; otherwise they are [] and
     * the stored rows must be left as they are.
     */
    riSucceeded: boolean;
    /** Why the RI check couldn't run (absent when it completed). */
    riFailureReason?: CheckFailureReason;
    /**
     * The region the home-listed detectors (idle EC2, Elastic IP, EBS, gp2, Lambda,
     * Reserved Instances) listed: their stale recommendations are reconciled in
     * this region only (CostRecommendationsRepository). Undefined when AWS is not
     * connected.
     */
    homeRegion?: string;
    /**
     * C4b-on ON-6: the 12-digit AWS account this scan read, for matching stored findings to it on
     * the server (CostReconcileScope). Never served and never logged (FD-2).
     */
    awsAccountId?: string;
  }> {
    // Inside a discovery scan, the scan's own account context (no second
    // AssumeRole); called on its own, the organization's one eligible account.
    if (scanContext && scanContext.organizationId !== organizationId) {
      throw new Error(`SCAN_CONTEXT_MISMATCH: scan context for org ${scanContext.organizationId} used for org ${organizationId}`);
    }
    // Every client, the regional ones included, under the call policy: no detector
    // call runs without a time limit.
    // C4b-on ON-1: EC2 rightsizing for this run is the gate AND the plan, decided once, before any
    // client is built, failing closed. A discovery scan's context already holds its answer (asked
    // before its clients were built; never asked again); the analyze route's scan asks here. Not
    // entitled: no Compute Optimizer client is built and none is called, no readiness is saved and
    // the run has no EC2 rightsizing check. Gate off: the plan is never read.
    const rightsizingOn = this.rightsizingEnabled()
      && (scanContext ? scanContext.rightsizingEligible === true : await this.rightsizingPlanIncludes(organizationId));
    const connectedClients = scanContext
      ? scanContext.clientsFor(scanContext.region)
      : rightsizingOn
        ? await AWSClientFactory.createClients(organizationId, { computeOptimizer: true })
        : await AWSClientFactory.createClients(organizationId);
    // The connection these clients were built from (AWS connect PR B): the usage
    // caches the detectors fill are keyed by it.
    const connection = scanContext ? scanContext.connectionIdentity : connectionIdentityOfClients(connectedClients);
    if (expectedConnection !== undefined && connection !== expectedConnection) {
      throw new ConnectionChangedError(organizationId);
    }
    const onEachCall = checkpoint ? (command: unknown) => { checkpoint(); onCall?.(command); } : onCall;
    const clients = withCallPolicyOnClients(
      connectedClients,
      signal || onEachCall ? { ...this.callPolicy, ...(signal ? { signal } : {}), ...(onEachCall ? { onCall: onEachCall } : {}) } : this.callPolicy
    );

    if (!clients.enabled) {
      console.log(`AWS not connected for org ${organizationId}, skipping cost analysis`);
      return { observations: [], riRecommendations: [], riSucceeded: false };
    }

    // Enterprise Workstream 3B: resolve both configurable rules' effective
    // thresholds ONCE per scan, before any detector runs -- never queried
    // from inside a detector, never resolved per-resource, never cached (see
    // optimization-rule-config.service.ts). A resolution failure (e.g. a
    // database error) is NOT the same thing as "no override exists" --
    // resolveEffectiveConfig() already handles "no override" internally by
    // returning the registry default and never throws for that case. If it
    // throws here, we genuinely do not know this organization's configured
    // threshold, so the corresponding detector below is skipped entirely and
    // reported as a failed category (success: false) via the existing
    // DetectorResult convention, exactly like any other detector's AWS-call
    // failure -- never silently run with the hardcoded default as if that
    // were a real, confirmed answer.
    const [lambdaLowUsageConfigResult] = await Promise.allSettled([
      this.optimizationRuleConfigService.resolveEffectiveConfig(organizationId, 'lambda_low_usage', 'max_invocations'),
    ]);

    if (lambdaLowUsageConfigResult.status === 'rejected') {
      console.error(`[CostOptimization] Failed to resolve lambda_low_usage configuration for org ${organizationId} -- skipping this scan's low-usage-Lambda detection:`, lambdaLowUsageConfigResult.reason);
    }

    try {
      // The scan's own AWS account: Compute Optimizer records are matched to it (aws_resources has no account column).
      const scanAccountId = scanContext?.awsAccountId ?? connectedClients.accountId;
      const idleEC2Promise = this.detectLowActivityEC2Instances(clients, clients.region);
      // C4b: Compute Optimizer is read after the idle check's listing, only when it listed a running
      // instance (no instances, no call) and the account is known; in parallel with the other detectors.
      // PR-2: and only for a v2-ready role, outside any hold (readRightsizingForScan, D2/D3/D5); home
      // region only, on the home clients (clients.region), whatever the multi-region state.
      const rightsizingNow = new Date();
      const rightsizingReadPromise: Promise<RightsizingSourceRead | null> = rightsizingOn
        ? idleEC2Promise.then((idle) =>
            idle.success && (idle.ec2Inventory?.length ?? 0) > 0 && isScanAccountId(scanAccountId)
              ? readRightsizingForScan({
                  organizationId,
                  region: clients.region,
                  now: rightsizingNow,
                  connection: this.rightsizingConnectionFor(scanContext, connectedClients),
                  iam: clients.iam,
                  source: this.rightsizingSourceFor(clients),
                  store: this.rightsizingStore,
                  checkpoint: checkpoint ?? (() => undefined),
                })
              : null)
        : Promise.resolve(null);
      const [idleEC2, unusedEIPs, unattachedEBS, gp2ToGp3, s3Lifecycle, lowUsageLambda, dynamoDBCapacity, dynamoDBModeComparison, riOpportunities, idleRDS, oldSnapshots, idleNat, unusedLogGroups, eksExtendedSupport, rightsizingRead] = await Promise.all([
        idleEC2Promise,
        this.detectUnusedElasticIPs(clients.ec2, clients.region),
        this.detectUnattachedEBSVolumes(clients.ec2, clients.region),
        this.detectGp2ToGp3Migrations(clients.ec2, clients.region),
        this.detectS3LifecycleOptimization(clients.s3, clients.cloudWatch, {
          s3ClientForRegion: clients.getS3ClientForRegion,
          cloudWatchClientForRegion: clients.getCloudWatchClientForRegion,
        }),
        lambdaLowUsageConfigResult.status === 'fulfilled'
          ? this.detectLowUsageLambdaFunctions(organizationId, clients.lambda, clients.cloudWatch, lambdaLowUsageConfigResult.value, clients.region, connection)
          : Promise.resolve<DetectorResult>({ success: false, issues: [], failureReason: 'error' }),
        // Home region only, like every other detector here (multi-region PR 1, FD-1 / H-1).
        this.detectDynamoDBCapacityOptimization(organizationId, clients, clients.region),
        this.detectDynamoDBOnDemandVsProvisionedOptimization(organizationId, clients, clients.region),
        this.detectReservedInstanceOpportunities(clients.ec2, clients.region),
        // C1, home region only like the rest.
        this.detectIdleRDSInstances(clients, clients.region),
        this.detectOldEBSSnapshots(clients, clients.region),
        // C2, home region only like the rest.
        this.detectIdleNatGateways(clients, clients.region),
        // C3a, home region only like the rest.
        this.detectUnusedLogGroups(clients, clients.region),
        // EKS extended support, home region only like the rest (clients.eks, never a regional client).
        this.detectEksExtendedSupport(clients, clients.region, scanAccountId),
        rightsizingReadPromise,
      ]);
      // A detector records a call refused by a lost lease as its own failure: the pass still stops
      // with the lease's error, never as "every check failed".
      checkpoint?.();
      // C3b (Rule A): judged inside the unused check from its own listing (one card per log group, Rule B wins).
      // A failed listing fails both checks with the same class; no result at all (never expected) fails it 'error'.
      const logRetention: DetectorResult = unusedLogGroups.logGroupRetention
        ?? { success: false, issues: [], failureReason: unusedLogGroups.success ? 'error' : (unusedLogGroups.failureReason ?? 'error') };
      // C4b, home region only like the rest; idle wins, decided before anything is persisted.
      const rightsizing = rightsizingOn
        ? await this.detectEc2Rightsizing(clients, clients.region, scanAccountId, idleEC2, rightsizingRead, rightsizingNow)
        : null;
      // C4b-on ON-5: ec2_idle's own findings, with AWS's signal beside them where the rightsizing check read one.
      const idleEC2Issues = rightsizing?.lowActivityIssues ?? idleEC2.issues;

      const toRequest = (issue: OptimizationIssue): CreateRecommendationRequest => ({
        resource_id: issue.resourceId,
        resource_name: issue.resourceName,
        resource_type: issue.resourceType,
        issue: issue.issue,
        description: issue.description,
        potential_savings: issue.potentialSavings,
        severity: issue.severity,
        aws_region: issue.awsRegion,
        metadata: issue.metadata,
      });

      const observations: DetectorObservation[] = [
        {
          issue: ISSUE_EC2_IDLE_INSTANCE,
          success: idleEC2.success, failureReason: idleEC2.failureReason,
          recommendations: idleEC2Issues.map(toRequest),
          unknownResourceIds: idleEC2.unknownResourceIds,
          endActiveForUnknown: idleEC2.endActiveForUnknown,
          lowActivity: idleEC2.lowActivity,
        },
        // Retired detector (rds_rightsizing is 'planned'): it matched dev/staging/
        // test in the name plus "large" in the class, with no utilisation data,
        // and priced unlisted classes at a flat default. A successful, empty
        // observation makes reconcileActiveRecommendations() delete the
        // category's existing ACTIVE rows on every scan, while RESOLVED/
        // DISMISSED rows stay as history. Never success: false -- that would
        // keep stale ACTIVE rows alive indefinitely.
        { issue: ISSUE_RDS_OVERSIZED_INSTANCE, success: true, recommendations: [] },
        { issue: ISSUE_EC2_UNUSED_ELASTIC_IP, success: unusedEIPs.success, failureReason: unusedEIPs.failureReason, recommendations: unusedEIPs.issues.map(toRequest) },
        { issue: ISSUE_EBS_UNATTACHED_VOLUME, success: unattachedEBS.success, failureReason: unattachedEBS.failureReason, recommendations: unattachedEBS.issues.map(toRequest) },
        { issue: ISSUE_EBS_GP2_TO_GP3, success: gp2ToGp3.success, failureReason: gp2ToGp3.failureReason, recommendations: gp2ToGp3.issues.map(toRequest) },
        { issue: ISSUE_S3_LIFECYCLE_OPTIMIZATION, success: s3Lifecycle.success, failureReason: s3Lifecycle.failureReason, recommendations: s3Lifecycle.issues.map(toRequest), unknownResourceIds: s3Lifecycle.unknownResourceIds },
        { issue: ISSUE_LAMBDA_LOW_USAGE, success: lowUsageLambda.success, failureReason: lowUsageLambda.failureReason, recommendations: lowUsageLambda.issues.map(toRequest), unknownResourceIds: lowUsageLambda.unknownResourceIds },
        { issue: ISSUE_DYNAMODB_CAPACITY, success: dynamoDBCapacity.success, failureReason: dynamoDBCapacity.failureReason, recommendations: dynamoDBCapacity.issues.map(toRequest), unknownResourceIds: dynamoDBCapacity.unknownResourceIds },
        { issue: ISSUE_DYNAMODB_ON_DEMAND_VS_PROVISIONED, success: dynamoDBModeComparison.success, failureReason: dynamoDBModeComparison.failureReason, recommendations: dynamoDBModeComparison.issues.map(toRequest), unknownResourceIds: dynamoDBModeComparison.unknownResourceIds },
        {
          issue: ISSUE_RDS_IDLE_INSTANCE,
          success: idleRDS.success, failureReason: idleRDS.failureReason,
          recommendations: idleRDS.issues.map(toRequest),
          unknownResourceIds: idleRDS.unknownResourceIds,
          endActiveForUnknown: idleRDS.endActiveForUnknown,
          rdsIdle: idleRDS.rdsIdle,
        },
        {
          issue: ISSUE_EBS_OLD_SNAPSHOT,
          success: oldSnapshots.success, failureReason: oldSnapshots.failureReason,
          recommendations: oldSnapshots.issues.map(toRequest),
          unknownResourceIds: oldSnapshots.unknownResourceIds,
          oldSnapshots: oldSnapshots.oldSnapshots,
        },
        {
          issue: ISSUE_NAT_GATEWAY_IDLE,
          success: idleNat.success, failureReason: idleNat.failureReason,
          recommendations: idleNat.issues.map(toRequest),
          unknownResourceIds: idleNat.unknownResourceIds,
          endActiveForUnknown: idleNat.endActiveForUnknown,
          natIdle: idleNat.natIdle,
        },
        {
          issue: ISSUE_CLOUDWATCH_LOG_GROUP_UNUSED,
          success: unusedLogGroups.success, failureReason: unusedLogGroups.failureReason,
          recommendations: unusedLogGroups.issues.map(toRequest),
          unknownResourceIds: unusedLogGroups.unknownResourceIds,
          endActiveForUnknown: unusedLogGroups.endActiveForUnknown,
          cloudwatchLogsUnused: unusedLogGroups.cloudwatchLogsUnused,
        },
        {
          issue: ISSUE_CLOUDWATCH_LOG_GROUP_NO_RETENTION,
          success: logRetention.success, failureReason: logRetention.failureReason,
          recommendations: logRetention.issues.map(toRequest),
          unknownResourceIds: logRetention.unknownResourceIds,
          endActiveForUnknown: logRetention.endActiveForUnknown,
          runUnknownCount: logRetention.runUnknownCount,
          cloudwatchLogsRetention: logRetention.cloudwatchLogsRetention,
        },
        {
          issue: ISSUE_EKS_EXTENDED_SUPPORT,
          success: eksExtendedSupport.success, failureReason: eksExtendedSupport.failureReason,
          recommendations: eksExtendedSupport.issues.map(toRequest),
          unknownResourceIds: eksExtendedSupport.unknownResourceIds,
          endActiveForUnknown: eksExtendedSupport.endActiveForUnknown,
          eksExtendedSupport: eksExtendedSupport.eksExtendedSupport,
        },
        // C4b-on ON-5: one check, two kinds of finding, each reconciled under its own issue (checkIssueFor).
        ...(rightsizing
          ? ([[ISSUE_EC2_RIGHTSIZING, rightsizing.overProvisioned], [ISSUE_EC2_AWS_IDLE, rightsizing.awsIdle]] as const).map(([issue, result]): DetectorObservation => ({
              issue,
              success: result.success, failureReason: result.failureReason,
              recommendations: result.issues.map(toRequest),
              unknownResourceIds: result.unknownResourceIds,
              endActiveForUnknown: result.endActiveForUnknown,
              runUnknownCount: result.runUnknownCount,
              ec2Rightsizing: result.ec2Rightsizing,
            }))
          : []),
      ];

      return {
        observations,
        riRecommendations: riOpportunities.issues.map(toRequest),
        riSucceeded: riOpportunities.success,
        riFailureReason: riOpportunities.failureReason,
        homeRegion: clients.region,
        ...(isScanAccountId(scanAccountId) ? { awsAccountId: scanAccountId } : {}),
      };
    } catch (error) {
      console.error('Error analyzing resources:', awsErrorForLog(error));
      throw error;
    }
  }

  /**
   * Low-activity EC2 instances (false-positives PR 2b; the rule and its
   * thresholds: config/low-activity-rule.ts, applied by
   * low-activity-evaluation.ts). Emits the existing 'Idle Instance' identity so
   * stored rows and decisions keep matching; only findings this rule produces
   * carry its identity (metadata.rule_version + metadata.rule).
   *
   * Reads, all before any database write: the running instances
   * (DescribeInstances, every page; an incomplete or failed listing fails the
   * category), 30 complete UTC days of hourly CPUUtilization Maximum and
   * NetworkIn/NetworkOut Sum for every one of them in GetMetricData batches,
   * and -- only for instances whose metrics pass -- the region's load balancer
   * and Auto Scaling membership. A failed metric or topology read makes the
   * affected instances "couldn't check" (unknownResourceIds), never the whole
   * category (FP2b-Q7), and never low-activity.
   */
  private async detectLowActivityEC2Instances(
    clients: Pick<AWSClients, 'ec2' | 'cloudWatch' | 'elb' | 'elbClassic' | 'autoScaling'>,
    region: string,
    now: Date = new Date()
  ): Promise<DetectorResult> {
    let listing: Listing<Reservation>;
    try {
      listing = await listAllPages('low activity EC2: DescribeInstances', async (token) => {
        const page = await clients.ec2.send(new DescribeInstancesCommand({
          Filters: [{ Name: 'instance-state-name', Values: ['running'] }],
          NextToken: token,
        }));
        return { items: page.Reservations || [], nextToken: page.NextToken };
      });
    } catch (error) {
      console.error('Error listing EC2 instances for the low-activity check:', (error as Error)?.name ?? 'Error');
      return { success: false, issues: [], failureReason: classifyCheckFailure(error) };
    }
    if (!listing.complete) return { success: false, issues: [], failureReason: 'too_many_resources' };

    const instances = listing.items.flatMap((reservation) => reservation.Instances ?? []).filter((i): i is Instance & { InstanceId: string } => !!i.InstanceId);
    const counts = emptyLowActivityCounts();
    counts.evaluated = instances.length;
    const issues: OptimizationIssue[] = [];
    const unknownResourceIds: string[] = [];
    const outcomes = new Map<string, LowActivityOutcome>();
    const done = (): DetectorResult => ({ success: true, issues, unknownResourceIds, endActiveForUnknown: true, lowActivity: counts, ec2Inventory: instances, lowActivityOutcomes: outcomes });
    if (instances.length === 0) return done();

    const window = lowActivityWindow(now);
    const dims = (instanceId: string) => [{ Name: 'InstanceId', Value: instanceId }];
    const queries: BatchMetricQuery[] = instances.flatMap((instance, i) => [
      { id: `c${i}`, namespace: LOW_ACTIVITY_RULE.cpu.namespace, metricName: LOW_ACTIVITY_RULE.cpu.metric, dimensions: dims(instance.InstanceId), period: LOW_ACTIVITY_RULE.cpu.period_seconds, stat: LOW_ACTIVITY_RULE.cpu.stat },
      { id: `n${i}`, namespace: LOW_ACTIVITY_RULE.network.namespace, metricName: LOW_ACTIVITY_RULE.network.metrics[0], dimensions: dims(instance.InstanceId), period: LOW_ACTIVITY_RULE.network.period_seconds, stat: LOW_ACTIVITY_RULE.network.stat },
      { id: `o${i}`, namespace: LOW_ACTIVITY_RULE.network.namespace, metricName: LOW_ACTIVITY_RULE.network.metrics[1], dimensions: dims(instance.InstanceId), period: LOW_ACTIVITY_RULE.network.period_seconds, stat: LOW_ACTIVITY_RULE.network.stat },
    ]);

    let fetched: Awaited<ReturnType<typeof fetchMetricDataBatchWithStatus>> | null = null;
    try {
      fetched = await fetchMetricDataBatchWithStatus(clients.cloudWatch, queries, window.start, window.end);
    } catch (error) {
      console.error('[LowActivity] CloudWatch read failed; every instance is reported as not checked:', (error as Error)?.name ?? 'Error');
    }
    const reading = (id: string): MetricReading => ({
      outcome: fetched?.statuses.get(id)?.outcome ?? 'query_failed',
      series: fetched?.results.get(id) ?? null,
    });

    const quiet: Array<{ instance: Instance & { InstanceId: string }; launchTime: Date; days: Parameters<typeof lowActivityFindingMetadata>[0]['days']; worst: Parameters<typeof lowActivityFindingMetadata>[0]['worst'] }> = [];
    instances.forEach((instance, i) => {
      const readings: InstanceMetricReadings = { cpu: reading(`c${i}`), networkIn: reading(`n${i}`), networkOut: reading(`o${i}`) };
      const verdict = judgeLowActivityMetrics(readings, instance.LaunchTime, window);
      if (verdict.kind !== 'quiet') outcomes.set(instance.InstanceId, verdict);
      if (verdict.kind === 'not_low_activity') counts.not_low_activity[verdict.reason] += 1;
      else if (verdict.kind === 'couldnt_check') {
        counts.couldnt_check[verdict.reason] += 1;
        unknownResourceIds.push(instance.InstanceId);
      } else quiet.push({ instance, launchTime: instance.LaunchTime as Date, days: verdict.days, worst: verdict.worst });
    });
    if (quiet.length === 0) return done();

    const topology = await readLowActivityTopology(clients, quiet.map((q) => q.instance.InstanceId));
    for (const { instance, launchTime, days, worst } of quiet) {
      const verdict = judgeLowActivityTopology(
        {
          instanceId: instance.InstanceId,
          ipAddresses: instanceIpAddresses(instance),
          autoScalingTag: (instance.Tags ?? []).some((tag) => tag.Key === 'aws:autoscaling:groupName'),
        },
        topology
      );
      outcomes.set(instance.InstanceId, verdict.kind === 'clear' ? { kind: 'low_activity', reason: null } : verdict);
      if (verdict.kind === 'not_low_activity') {
        counts.not_low_activity[verdict.reason] += 1;
        continue;
      }
      if (verdict.kind === 'couldnt_check') {
        counts.couldnt_check[verdict.reason] += 1;
        unknownResourceIds.push(instance.InstanceId);
        continue;
      }

      counts.low_activity += 1;
      const nameTag = instance.Tags?.find((tag) => tag.Key === 'Name');
      const { monthlyCost, priceSource } = this.estimateEC2Cost(instance.InstanceType || '');
      const unknownPrice = priceSource === EC2_PRICE_SOURCE_DEFAULT;
      issues.push({
        resourceId: instance.InstanceId,
        resourceName: nameTag?.Value || instance.InstanceId,
        resourceType: 'EC2',
        issue: ISSUE_EC2_IDLE_INSTANCE,
        description: lowActivityDescription(worst),
        potentialSavings: monthlyCost,
        // The default figure is not a price, so it never sets severity:
        // fixed LOW (founder decision Q7, interim until "not assessed").
        severity: unknownPrice ? 'LOW' : this.calculateSeverity(monthlyCost),
        awsRegion: region,
        metadata: {
          ...lowActivityFindingMetadata({ window, evaluatedAt: now, launchTime, days, worst, topology: verdict.evidence }),
          instance_type: instance.InstanceType,
          price_source: priceSource,
          ...(unknownPrice ? { severity_basis: SEVERITY_BASIS_FIXED_LOW_UNKNOWN_PRICE } : {}),
          savings_basis: 'estimated: compute cost from DevControl\'s list-price table (a default estimate for unlisted instance types); not billed cost or guaranteed savings',
          savings_claim: { kind: 'full_resource_cost', resource_ids: [instance.InstanceId] },
        },
      });
    }
    return done();
  }

  /**
   * EC2 rightsizing (C4b; the rule: config/ec2-rightsizing-rule.ts, applied by
   * ec2-rightsizing-evaluation.ts). Home region only.
   *
   * Its inventory is the low-activity check's running-instance listing from this
   * scan; when that listing failed, this check fails with the same reason (there is
   * nothing to map AWS's records to). The idle check's outcome for every instance is
   * passed in, so one instance has at most one finding, decided before anything is
   * persisted: ec2_idle's, else the AWS-only idle one, else over-provisioned (B3).
   *
   * Reads: the source's records (already read by analyzeAllResources) and, only for
   * the remaining candidates, their Auto Scaling membership. Without AWS evidence (not
   * enrolled, not available in the region, connection needs updating, ...) the check
   * completes with every undecided instance counted as couldn't check, and the state
   * recorded; an unknown failure fails the check ("Couldn't check").
   *
   * No DevControl dollar figure: stored at 0 with savings_basis 'aws_estimate' ("No
   * dollar estimate"), fixed Low severity. AWS's own figures are labelled evidence in
   * metadata, never counted in any total. ec2_idle's findings come back with AWS's
   * signal beside them (withAwsSignal); a check that failed returns them as they were.
   */
  private async detectEc2Rightsizing(
    clients: Pick<AWSClients, 'autoScaling'>,
    region: string,
    accountId: string | undefined,
    idle: DetectorResult,
    read: RightsizingSourceRead | null,
    now: Date = new Date()
  ): Promise<Ec2RightsizingResult> {
    const failed = (failureReason: CheckFailureReason): Ec2RightsizingResult => {
      const result: DetectorResult = { success: false, issues: [], failureReason };
      return { overProvisioned: result, awsIdle: result, lowActivityIssues: idle.issues };
    };
    if (!idle.success || !idle.ec2Inventory) return failed(idle.failureReason ?? 'error');
    if (!isScanAccountId(accountId)) return failed('error');
    const inventory = inventoryFromInstances(idle.ec2Inventory);
    if (inventory.length === 0) {
      const none: DetectorResult = { success: true, issues: [], unknownResourceIds: [], endActiveForUnknown: true };
      return { overProvisioned: { ...none, ec2Rightsizing: emptyEc2RightsizingCounts('no_instances') }, awsIdle: none, lowActivityIssues: idle.issues };
    }
    if (!read) return failed('error');
    if (read.state === 'couldnt_check') return failed(read.reason);

    const input = {
      region,
      scanAccountId: accountId,
      inventory,
      lowActivity: new Map([...(idle.lowActivityOutcomes ?? [])].map(([id, outcome]) => [ec2ResourceIdentity(region, id), outcome])),
      read,
      now,
    };
    const lookup = rightsizingMembershipLookupIds(input);
    const membership: AutoScalingMembership = lookup.length > 0 ? await readAutoScalingMembers(clients.autoScaling, lookup) : { ok: true, memberIds: new Set() };
    const judgement = judgeEc2Rightsizing(input, membership);

    const overProvisioned = judgement.flagged.map((candidate): OptimizationIssue => ({
      resourceId: candidate.instance.instanceId,
      resourceName: candidate.instance.name || candidate.instance.instanceId,
      resourceType: 'EC2',
      issue: ISSUE_EC2_RIGHTSIZING,
      description: ec2RightsizingDescription(candidate),
      potentialSavings: 0,
      severity: 'LOW',
      awsRegion: region,
      metadata: {
        ...ec2RightsizingFindingMetadata(candidate, now),
        savings_note: candidate.estimate.reason,
        severity_basis: SEVERITY_BASIS_FIXED_LOW_UNKNOWN_PRICE,
      },
    })).map((issue) => withServerIdentity(issue, region));
    const awsIdle = judgement.awsIdle.map((candidate): OptimizationIssue => ({
      resourceId: candidate.instance.instanceId,
      resourceName: candidate.instance.name || candidate.instance.instanceId,
      resourceType: 'EC2',
      issue: ISSUE_EC2_AWS_IDLE,
      description: awsIdleDescription(candidate),
      potentialSavings: 0,
      severity: 'LOW',
      awsRegion: region,
      metadata: {
        ...awsIdleFindingMetadata(candidate, now),
        severity_basis: SEVERITY_BASIS_FIXED_LOW_UNKNOWN_PRICE,
      },
    })).map((issue) => withServerIdentity(issue, region));
    const lowActivityIssues = idle.issues.map((issue) => {
      const signal = judgement.lowActivitySignals.get(issue.resourceId);
      return signal ? withServerIdentity(withAwsSignal(issue, signal, accountId), region) : issue;
    });

    // A finding that would serve the account ID, or an amount rule (d) couldn't withhold, is a defect: store none of them.
    for (const issue of [...overProvisioned, ...awsIdle, ...lowActivityIssues]) {
      const violation = storedFindingViolation(issue, accountId);
      if (violation) {
        console.error(`[EC2Rightsizing] a finding would store ${violation} where it is served; the check is reported as failed`);
        return failed('error');
      }
    }

    const { unknownResourceIds, runUnknownCount } = judgement;
    const checked = { success: true, unknownResourceIds, runUnknownCount, endActiveForUnknown: true };
    return {
      overProvisioned: { ...checked, issues: overProvisioned, ec2Rightsizing: judgement.counts },
      awsIdle: { ...checked, issues: awsIdle },
      lowActivityIssues,
    };
  }

  /**
   * Idle RDS instances (C1; the rule: config/rds-idle-rule.ts, applied by
   * rds-idle-evaluation.ts). Home region only.
   *
   * Reads, all before any database write: the region's DB instances
   * (DescribeDBInstances, every page; an incomplete or failed listing fails the
   * category) and, for the in-scope ones, 30 complete UTC days of hourly
   * DatabaseConnections, CPUUtilization, ReadIOPS and WriteIOPS Maximum in
   * GetMetricData batches. A failed or partial metric read makes the affected
   * instances "couldn't check" (unknownResourceIds, never idle), and, as for the
   * low-activity EC2 rule, an earlier finding for them is removed
   * (endActiveForUnknown) so no finding outlives its evidence.
   *
   * Savings (C1b): an estimate of instance hours only (savings_basis
   * 'estimated:'), the exact on-demand price for the instance's region, engine,
   * licence model, class and deployment x 730 hours (rdsIdleSavings). Severity
   * from the estimate, by calculateSeverity -- the idle NAT gateway rule's
   * policy. No exact price: stored at 0 with no savings_basis ("No dollar
   * estimate"), the reason in savings_note, and a fixed Low severity. The run's
   * counts say how many flagged instances were priced, and why the rest weren't.
   */
  private async detectIdleRDSInstances(
    clients: Pick<AWSClients, 'rds' | 'cloudWatch'>,
    region: string,
    now: Date = new Date()
  ): Promise<DetectorResult> {
    let listing: Listing<DBInstance>;
    try {
      listing = await listAllPages('idle RDS: DescribeDBInstances', async (token) => {
        const page = await clients.rds.send(new DescribeDBInstancesCommand({ Marker: token }));
        return { items: page.DBInstances || [], nextToken: page.Marker };
      });
    } catch (error) {
      console.error('Error listing RDS instances for the idle check:', (error as Error)?.name ?? 'Error');
      return { success: false, issues: [], failureReason: classifyCheckFailure(error) };
    }
    if (!listing.complete) return { success: false, issues: [], failureReason: 'too_many_resources' };

    const issues: OptimizationIssue[] = [];
    const unknownResourceIds: string[] = [];
    const counts = emptyRdsIdleCounts();
    const done = (): DetectorResult => ({ success: true, issues, unknownResourceIds, endActiveForUnknown: true, rdsIdle: counts });

    const candidates: Array<DBInstance & { DBInstanceIdentifier: string }> = [];
    for (const db of listing.items) {
      if (!db.DBInstanceIdentifier) continue;
      counts.evaluated += 1;
      const scope = judgeRdsIdleScope(db);
      if (scope.kind === 'excluded') {
        counts.excluded[scope.reason] += 1;
        continue;
      }
      if (scope.kind === 'couldnt_check') {
        counts.couldnt_check[scope.reason] += 1;
        unknownResourceIds.push(db.DBInstanceIdentifier);
        continue;
      }
      candidates.push(db as DBInstance & { DBInstanceIdentifier: string });
    }
    if (candidates.length === 0) return done();

    const window = rdsIdleWindow(now);
    const { namespace, dimension, stat, period_seconds } = RDS_IDLE_RULE.metrics;
    const metricKeys: Array<[RdsMetric, string]> = [['connections', 'k'], ['cpu', 'c'], ['readIops', 'r'], ['writeIops', 'w']];
    const queries: BatchMetricQuery[] = candidates.flatMap((db, i) =>
      metricKeys.map(([metric, prefix]) => ({
        id: `${prefix}${i}`,
        namespace,
        metricName: RDS_IDLE_METRIC_NAMES[metric],
        dimensions: [{ Name: dimension, Value: db.DBInstanceIdentifier }],
        period: period_seconds,
        stat,
      }))
    );

    let fetched: Awaited<ReturnType<typeof fetchMetricDataBatchWithStatus>> | null = null;
    try {
      fetched = await fetchMetricDataBatchWithStatus(clients.cloudWatch, queries, window.start, window.end);
    } catch (error) {
      console.error('[IdleRDS] CloudWatch read failed; every instance is reported as not checked:', (error as Error)?.name ?? 'Error');
    }
    const reading = (id: string): RdsMetricReading => ({
      outcome: fetched?.statuses.get(id)?.outcome ?? 'query_failed',
      series: fetched?.results.get(id) ?? null,
    });

    candidates.forEach((db, i) => {
      const readings = Object.fromEntries(metricKeys.map(([metric, prefix]) => [metric, reading(`${prefix}${i}`)])) as RdsMetricReadings;
      const verdict = judgeRdsIdleMetrics(readings, db.InstanceCreateTime, window);
      if (verdict.kind === 'not_idle') {
        counts.not_flagged[verdict.reason] += 1;
        return;
      }
      if (verdict.kind === 'couldnt_check') {
        counts.couldnt_check[verdict.reason] += 1;
        unknownResourceIds.push(db.DBInstanceIdentifier);
        return;
      }
      counts.flagged += 1;
      const savings = rdsIdleSavings(db, region);
      if (savings.kind === 'estimate') counts.priced += 1;
      else counts.no_price[savings.note] += 1;
      const nameTag = db.TagList?.find((tag) => tag.Key === 'Name');
      issues.push({
        resourceId: db.DBInstanceIdentifier,
        resourceName: nameTag?.Value || db.DBInstanceIdentifier,
        resourceType: 'RDS',
        issue: ISSUE_RDS_IDLE_INSTANCE,
        description: rdsIdleDescription(verdict.worst),
        // No exact price: no dollar figure (no savings_basis), fixed Low -- never $0 as a figure.
        potentialSavings: savings.kind === 'estimate' ? savings.monthly : 0,
        // The idle NAT gateway rule's severity policy (detectIdleNatGateways).
        severity: savings.kind === 'estimate' ? this.calculateSeverity(savings.monthly) : 'LOW',
        awsRegion: region,
        metadata: {
          ...rdsIdleFindingMetadata({ db, window, evaluatedAt: now, createTime: db.InstanceCreateTime as Date, days: verdict.days, worst: verdict.worst }),
          ...(savings.kind === 'estimate'
            ? { savings_basis: rdsIdleSavingsBasis(region, savings), ...rdsIdleSavingsMetadata(region, db.DBInstanceIdentifier, savings) }
            : { savings_note: savings.note, severity_basis: SEVERITY_BASIS_FIXED_LOW_UNKNOWN_PRICE }),
        },
      });
    });
    return done();
  }

  /**
   * Old EBS snapshots (C1; the rule: config/ebs-old-snapshot-rule.ts, applied by
   * ebs-old-snapshot-evaluation.ts). Home region only.
   *
   * Lists the account's own snapshots (DescribeSnapshots, OwnerIds ['self']
   * always, every page; an incomplete or failed listing fails the category).
   * Only when a snapshot passes the checks that need no other read (completed,
   * standard tier, older than 180 days, no DLM system tag) are the exclusion
   * reads made: the account's AMIs (DescribeImages, Owners ['self'], deprecated
   * and disabled included), AWS Backup's EBS recovery points in every vault of
   * the region, the region's snapshot locks (DescribeLockedSnapshots) and the
   * region's volumes. If any of those reads fails or is incomplete, every
   * remaining candidate is "couldn't check" -- never a finding. Rows of unknown
   * snapshots are kept as they are. The run's counts by reason go on the
   * result (oldSnapshots).
   *
   * Savings: an upper bound (savings_basis 'ceiling:'), volume size x the
   * region's standard snapshot price; no price for the region or no size: no
   * dollar figure. Severity from the upper bound, capped at Medium.
   */
  private async detectOldEBSSnapshots(
    clients: Pick<AWSClients, 'ec2' | 'backup'>,
    region: string,
    now: Date = new Date()
  ): Promise<DetectorResult> {
    let listing: Listing<Snapshot>;
    try {
      listing = await listAllPages('old EBS snapshots: DescribeSnapshots', async (token) => {
        const page = await clients.ec2.send(new DescribeSnapshotsCommand({
          OwnerIds: [...EBS_OLD_SNAPSHOT_RULE.owner_ids],
          MaxResults: 1000,
          NextToken: token,
        }));
        return { items: page.Snapshots || [], nextToken: page.NextToken };
      });
    } catch (error) {
      console.error('Error listing EBS snapshots for the old-snapshot check:', (error as Error)?.name ?? 'Error');
      return { success: false, issues: [], failureReason: classifyCheckFailure(error) };
    }
    if (!listing.complete) return { success: false, issues: [], failureReason: 'too_many_resources' };

    const issues: OptimizationIssue[] = [];
    const unknownResourceIds: string[] = [];
    const counts = emptyOldSnapshotCounts();
    const done = (): DetectorResult => ({ success: true, issues, unknownResourceIds, oldSnapshots: counts });

    const owned = listing.items.filter((snapshot): snapshot is Snapshot & { SnapshotId: string } => !!snapshot.SnapshotId);
    counts.evaluated = owned.length;
    const candidates: Array<Snapshot & { SnapshotId: string }> = [];
    for (const snapshot of owned) {
      const basics = judgeSnapshotBasics(snapshot, now);
      if (basics.kind === 'excluded') countSnapshotExclusion(counts, basics.reason);
      else candidates.push(snapshot);
    }
    if (candidates.length === 0) return done();

    const [amiSnapshotIds, backupSnapshotIds, lockedSnapshotIds, existingVolumeIds] = await Promise.all([
      this.readOwnAmiSnapshotIds(clients.ec2),
      this.readBackupSnapshotIds(clients.backup),
      this.readLockedSnapshotIds(clients.ec2),
      this.readVolumeIds(clients.ec2),
    ]);
    // Any exclusion read that could not answer: every candidate couldn't check
    // (counted under the first unreadable read, in this order), never a finding.
    if (amiSnapshotIds === null || backupSnapshotIds === null || lockedSnapshotIds === null || existingVolumeIds === null) {
      const unreadable: SnapshotCouldntCheckReason =
        amiSnapshotIds === null ? 'ami_unreadable'
        : backupSnapshotIds === null ? 'aws_backup_unreadable'
        : lockedSnapshotIds === null ? 'locks_unreadable'
        : 'volumes_unreadable';
      counts.couldnt_check[unreadable] += candidates.length;
      unknownResourceIds.push(...candidates.map((snapshot) => snapshot.SnapshotId));
      return done();
    }

    for (const snapshot of candidates) {
      const verdict = judgeOldSnapshot(snapshot, now, { amiSnapshotIds, backupSnapshotIds, lockedSnapshotIds, existingVolumeIds });
      if (verdict.kind !== 'old') {
        countSnapshotExclusion(counts, verdict.reason);
        continue;
      }
      counts.flagged += 1;

      const sizeGb = typeof snapshot.VolumeSize === 'number' && snapshot.VolumeSize > 0 ? snapshot.VolumeSize : null;
      const upperBound = snapshotUpperBound(snapshot.VolumeSize, region);
      const nameTag = snapshot.Tags?.find((tag) => tag.Key === 'Name');
      issues.push({
        resourceId: snapshot.SnapshotId,
        resourceName: nameTag?.Value || snapshot.SnapshotId,
        resourceType: EBS_SNAPSHOT_RESOURCE_TYPE,
        issue: ISSUE_EBS_OLD_SNAPSHOT,
        description: snapshotDescription({ ageDays: verdict.ageDays, sizeGb, sourceVolume: verdict.sourceVolume }),
        potentialSavings: upperBound ? upperBound.monthly : 0,
        severity: snapshotSeverity(upperBound ? upperBound.monthly : null),
        awsRegion: region,
        metadata: {
          rule_version: EBS_OLD_SNAPSHOT_RULE.version,
          rule: JSON.parse(JSON.stringify(EBS_OLD_SNAPSHOT_RULE)),
          ebs_old_snapshot: {
            evaluated_at: now.toISOString(),
            start_time: (snapshot.StartTime as Date).toISOString(),
            age_days: verdict.ageDays,
            threshold_days: EBS_OLD_SNAPSHOT_RULE.min_age_days,
            volume_id: snapshot.VolumeId ?? null,
            volume_size_gb: sizeGb,
            source_volume: verdict.sourceVolume,
            storage_tier: snapshot.StorageTier ?? null,
            encrypted: typeof snapshot.Encrypted === 'boolean' ? snapshot.Encrypted : null,
            exclusion_checks: { ami: 'checked', aws_backup: 'checked', dlm_tags: 'checked', locks: 'checked' },
          },
          ...(upperBound
            ? {
                price_per_gb_month: upperBound.pricePerGbMonth,
                price_region: region,
                severity_cap: EBS_OLD_SNAPSHOT_RULE.savings.severity_cap,
                savings_basis: `ceiling: volume size x the ${region} EBS snapshot standard storage list price; snapshots are incremental, so deleting one frees only the data no other snapshot shares and the real saving is usually far lower; not billed cost`,
              }
            : { savings_note: sizeGb === null ? 'no_volume_size' : 'no_price_for_region', severity_basis: SEVERITY_BASIS_FIXED_LOW_UNKNOWN_PRICE }),
        },
      });
    }
    return done();
  }

  /** Every snapshot id the account's own AMIs use (deprecated and disabled AMIs too), or null when the listing is not complete. */
  private async readOwnAmiSnapshotIds(ec2Client: EC2Client): Promise<Set<string> | null> {
    const { owners, include_deprecated, include_disabled } = EBS_OLD_SNAPSHOT_RULE.exclusions.ami;
    try {
      const listing = await listAllPages('old EBS snapshots: DescribeImages', async (token) => {
        const page = await ec2Client.send(new DescribeImagesCommand({
          Owners: [...owners],
          IncludeDeprecated: include_deprecated,
          IncludeDisabled: include_disabled,
          MaxResults: 1000,
          NextToken: token,
        }));
        return { items: page.Images || [], nextToken: page.NextToken };
      });
      if (!listing.complete) return null;
      const ids = new Set<string>();
      for (const image of listing.items as Image[]) {
        for (const mapping of image.BlockDeviceMappings ?? []) if (mapping.Ebs?.SnapshotId) ids.add(mapping.Ebs.SnapshotId);
      }
      return ids;
    } catch (error) {
      console.error('[OldSnapshots] DescribeImages failed; candidates are reported as not checked:', (error as Error)?.name ?? 'Error');
      return null;
    }
  }

  /**
   * The snapshot id of every AWS Backup EBS recovery point in the region's backup
   * vaults, or null when any vault listing or recovery-point listing is not complete.
   */
  private async readBackupSnapshotIds(backupClient: AWSClients['backup'] | undefined): Promise<Set<string> | null> {
    if (!backupClient) return null;
    try {
      const vaults = await listAllPages('old EBS snapshots: ListBackupVaults', async (token) => {
        const page = await backupClient.send(new ListBackupVaultsCommand({ NextToken: token }));
        return { items: page.BackupVaultList || [], nextToken: page.NextToken };
      });
      if (!vaults.complete) return null;
      const ids = new Set<string>();
      for (const vault of vaults.items as BackupVaultListMember[]) {
        if (!vault.BackupVaultName) return null;
        const points = await listAllPages('old EBS snapshots: ListRecoveryPointsByBackupVault', async (token) => {
          const page = await backupClient.send(new ListRecoveryPointsByBackupVaultCommand({
            BackupVaultName: vault.BackupVaultName,
            ByResourceType: EBS_OLD_SNAPSHOT_RULE.exclusions.aws_backup.resource_type,
            NextToken: token,
          }));
          return { items: page.RecoveryPoints || [], nextToken: page.NextToken };
        });
        if (!points.complete) return null;
        for (const point of points.items as RecoveryPointByBackupVault[]) {
          const snapshotId = snapshotIdFromRecoveryPointArn(point.RecoveryPointArn);
          if (snapshotId) ids.add(snapshotId);
        }
      }
      return ids;
    } catch (error) {
      console.error('[OldSnapshots] AWS Backup read failed; candidates are reported as not checked:', (error as Error)?.name ?? 'Error');
      return null;
    }
  }

  /**
   * Every own snapshot id under a lock that still prevents deletion (any lock
   * state but `expired`, see lockPreventsDeletion), or null when the listing is
   * not complete or fails.
   */
  private async readLockedSnapshotIds(ec2Client: EC2Client): Promise<Set<string> | null> {
    try {
      const listing = await listAllPages('old EBS snapshots: DescribeLockedSnapshots', async (token) => {
        const page = await ec2Client.send(new DescribeLockedSnapshotsCommand({ MaxResults: 1000, NextToken: token }));
        return { items: page.Snapshots || [], nextToken: page.NextToken };
      });
      if (!listing.complete) return null;
      return new Set((listing.items as LockedSnapshotsInfo[]).flatMap((lock) => (lock.SnapshotId && lockPreventsDeletion(lock.LockState) ? [lock.SnapshotId] : [])));
    } catch (error) {
      console.error('[OldSnapshots] DescribeLockedSnapshots failed; candidates are reported as not checked:', (error as Error)?.name ?? 'Error');
      return null;
    }
  }

  /** Every volume id in the region, or null when the listing is not complete. */
  private async readVolumeIds(ec2Client: EC2Client): Promise<Set<string> | null> {
    try {
      const listing = await listAllPages('old EBS snapshots: DescribeVolumes', async (token) => {
        const page = await ec2Client.send(new DescribeVolumesCommand({ NextToken: token }));
        return { items: page.Volumes || [], nextToken: page.NextToken };
      });
      if (!listing.complete) return null;
      return new Set((listing.items as Volume[]).flatMap((volume) => (volume.VolumeId ? [volume.VolumeId] : [])));
    } catch (error) {
      console.error('[OldSnapshots] DescribeVolumes failed; candidates are reported as not checked:', (error as Error)?.name ?? 'Error');
      return null;
    }
  }

  /**
   * Idle NAT gateways (C2; the rule: config/nat-gateway-idle-rule.ts, applied by
   * nat-gateway-idle-evaluation.ts). Home region only.
   *
   * Lists the region's NAT gateways (DescribeNatGateways, every page; an
   * incomplete or failed listing fails the category). Only when a gateway is in
   * scope (available, zonal) are the other reads made, in parallel: the region's
   * route tables (DescribeRouteTables, every page) and 32 complete UTC days of
   * hourly ActiveConnectionCount (Maximum) and PacketsIn/BytesIn from source and
   * destination (Sum) for every candidate, in GetMetricData batches. A failed
   * metric read makes the affected gateways "couldn't check"; a failed or
   * incomplete route listing makes every candidate "couldn't check" -- never
   * idle. Couldn't-check gateways go in unknownResourceIds with
   * endActiveForUnknown (traffic can resume, so a finding never outlives its
   * evidence; decisions stay open). The run's counts by reason go on the result
   * (natIdle).
   *
   * Savings: an estimate (savings_basis 'estimated:'), the region's hourly list
   * price x 730 hours. No price for the region, or provisioned bandwidth: no
   * dollar figure and a fixed Low severity.
   */
  private async detectIdleNatGateways(
    clients: Pick<AWSClients, 'ec2' | 'cloudWatch'>,
    region: string,
    now: Date = new Date()
  ): Promise<DetectorResult> {
    let listing: Listing<NatGateway>;
    try {
      listing = await listAllPages('idle NAT gateways: DescribeNatGateways', async (token) => {
        const page = await clients.ec2.send(new DescribeNatGatewaysCommand({ MaxResults: 1000, NextToken: token }));
        return { items: page.NatGateways || [], nextToken: page.NextToken };
      });
    } catch (error) {
      console.error('Error listing NAT gateways for the idle check:', (error as Error)?.name ?? 'Error');
      return { success: false, issues: [], failureReason: classifyCheckFailure(error) };
    }
    if (!listing.complete) return { success: false, issues: [], failureReason: 'too_many_resources' };

    const issues: OptimizationIssue[] = [];
    const unknownResourceIds: string[] = [];
    const counts = emptyNatIdleCounts();
    const done = (): DetectorResult => ({ success: true, issues, unknownResourceIds, endActiveForUnknown: true, natIdle: counts });

    const candidates: Array<NatGateway & { NatGatewayId: string }> = [];
    for (const gateway of listing.items) {
      if (!gateway.NatGatewayId) continue;
      counts.evaluated += 1;
      const scope = judgeNatScope(gateway);
      if (scope.kind === 'excluded') {
        counts.excluded[scope.reason] += 1;
        continue;
      }
      if (scope.kind === 'couldnt_check') {
        counts.couldnt_check[scope.reason] += 1;
        unknownResourceIds.push(gateway.NatGatewayId);
        continue;
      }
      candidates.push(gateway as NatGateway & { NatGatewayId: string });
    }
    if (candidates.length === 0) return done();

    const window = natIdleWindow(now);
    const { namespace, dimension, period_seconds } = NAT_GATEWAY_IDLE_RULE.metrics;
    const prefixes: Record<NatMetric, string> = { connections: 'nc', packetsFromSource: 'ps', packetsFromDestination: 'pd', bytesFromSource: 'bs', bytesFromDestination: 'bd' };
    const queries: BatchMetricQuery[] = candidates.flatMap((gateway, i) =>
      NAT_METRICS.map((metric) => ({
        id: `${prefixes[metric]}${i}`,
        namespace,
        metricName: NAT_METRIC_DEFINITIONS[metric].metric,
        dimensions: [{ Name: dimension, Value: gateway.NatGatewayId }],
        period: period_seconds,
        stat: NAT_METRIC_DEFINITIONS[metric].stat,
      }))
    );

    const [routeTables, fetched] = await Promise.all([
      this.readRouteTables(clients.ec2),
      fetchMetricDataBatchWithStatus(clients.cloudWatch, queries, window.start, window.end).catch((error) => {
        console.error('[IdleNAT] CloudWatch read failed; every gateway is reported as not checked:', (error as Error)?.name ?? 'Error');
        return null;
      }),
    ]);
    const reading = (id: string): NatMetricReading => ({
      outcome: fetched?.statuses.get(id)?.outcome ?? 'query_failed',
      series: fetched?.results.get(id) ?? null,
    });

    candidates.forEach((gateway, i) => {
      const readings = Object.fromEntries(NAT_METRICS.map((metric) => [metric, reading(`${prefixes[metric]}${i}`)])) as NatMetricReadings;
      const verdict = judgeNatMetrics(readings, gateway.CreateTime, window);
      if (verdict.kind === 'not_idle') {
        counts.not_flagged[verdict.reason] += 1;
        return;
      }
      if (verdict.kind === 'couldnt_check') {
        counts.couldnt_check[verdict.reason] += 1;
        unknownResourceIds.push(gateway.NatGatewayId);
        return;
      }
      const tables = routeTables === null ? null : natGatewayRouteTables(routeTables, gateway.NatGatewayId);
      if (tables === null) {
        counts.couldnt_check.routes_unreadable += 1;
        unknownResourceIds.push(gateway.NatGatewayId);
        return;
      }

      counts.flagged += 1;
      const elasticIpCount = natElasticIpCount(gateway);
      const savings = natIdleSavings(gateway, region);
      const nameTag = gateway.Tags?.find((tag) => tag.Key === 'Name');
      issues.push({
        resourceId: gateway.NatGatewayId,
        resourceName: nameTag?.Value || gateway.NatGatewayId,
        resourceType: NAT_GATEWAY_RESOURCE_TYPE,
        issue: ISSUE_NAT_GATEWAY_IDLE,
        description: natIdleDescription({ routeTables: tables, elasticIpCount }),
        potentialSavings: savings.kind === 'estimate' ? savings.monthly : 0,
        severity: savings.kind === 'estimate' ? this.calculateSeverity(savings.monthly) : 'LOW',
        awsRegion: region,
        metadata: {
          ...natIdleFindingMetadata({ gateway, window, evaluatedAt: now, createTime: gateway.CreateTime as Date, routeTables: tables }),
          ...(savings.kind === 'estimate'
            ? {
                savings_basis: natIdleSavingsBasis(region, savings.pricePerHour, elasticIpCount > 0),
                price_per_hour: savings.pricePerHour,
                price_region: region,
                ...NAT_PRICE_EVIDENCE,
              }
            : { savings_note: savings.note, severity_basis: SEVERITY_BASIS_FIXED_LOW_UNKNOWN_PRICE }),
        },
      });
    });
    return done();
  }

  /**
   * EKS extended support (the rule: config/eks-extended-support-rule.ts, applied
   * by eks-extended-support-evaluation.ts). Home region only: clients.eks, never
   * a regional client.
   *
   * Reads, all before any database write: the region's cluster names
   * (ListClusters, every page, de-duplicated; an incomplete or failed listing
   * fails the category), each cluster (DescribeCluster; every one denied fails
   * the category with "permissions", one failing makes that cluster "couldn't
   * check", NotFound excludes it), and -- only when a cluster passed those
   * checks -- every Kubernetes version AWS lists (DescribeClusterVersions with
   * includeAll, every page; a failed or incomplete answer fails the category,
   * never "all standard"). No clusters: complete, and no version call.
   *
   * The scan's own 12-digit account is required: a cluster's ARN must name it.
   * Couldn't-check clusters go in unknownResourceIds with endActiveForUnknown
   * (a finding never outlives its evidence; decisions stay). Counts by reason go
   * on the result (eksExtendedSupport).
   *
   * Savings: an estimate (savings_basis 'estimated:'), the region's
   * extended-support surcharge x 730 hours; severity by calculateSeverity. No
   * price for the region: no dollar figure and a fixed Low severity.
   */
  private async detectEksExtendedSupport(
    clients: Pick<AWSClients, 'eks'>,
    region: string,
    accountId: string | undefined,
    now: Date = new Date()
  ): Promise<DetectorResult> {
    const eks = clients.eks;
    if (!eks || typeof eks.send !== 'function') {
      console.error('[EksExtendedSupport] no EKS client; the check is reported as failed');
      return { success: false, issues: [], failureReason: 'error' };
    }
    if (!isScanAccountId(accountId)) {
      console.error('[EksExtendedSupport] the scan\'s AWS account is not known; the check is reported as failed');
      return { success: false, issues: [], failureReason: 'error' };
    }

    let listing: Listing<string>;
    try {
      listing = await listAllPages('EKS extended support: ListClusters', async (token) => {
        const page = await eks.send(new ListClustersCommand({ maxResults: 100, nextToken: token }));
        return { items: page.clusters || [], nextToken: page.nextToken };
      });
    } catch (error) {
      console.error('Error listing EKS clusters for the extended-support check:', (error as Error)?.name ?? 'Error');
      return { success: false, issues: [], failureReason: classifyCheckFailure(error) };
    }
    if (!listing.complete) return { success: false, issues: [], failureReason: 'too_many_resources' };

    const names = [...new Set(listing.items.filter((name): name is string => typeof name === 'string' && name.length > 0))];
    const issues: OptimizationIssue[] = [];
    const unknownResourceIds: string[] = [];
    const counts = emptyEksExtendedSupportCounts();
    const done = (): DetectorResult => ({ success: true, issues, unknownResourceIds, endActiveForUnknown: true, eksExtendedSupport: counts });
    counts.evaluated = names.length;
    if (names.length === 0) return done();

    const described = await mapWithConcurrency(names, this.callPolicy.concurrency, async (name) => {
      try {
        const answer = await eks.send(new DescribeClusterCommand({ name }));
        return { name, cluster: answer.cluster as Cluster | undefined, error: undefined as unknown };
      } catch (error) {
        return { name, cluster: undefined, error: error ?? new Error('DescribeCluster failed') };
      }
    });
    if (described.every((d) => d.error !== undefined && isAccessDeniedError(d.error))) {
      console.error('[EksExtendedSupport] every DescribeCluster was denied; the check is reported as failed');
      return { success: false, issues: [], failureReason: 'permissions' };
    }

    const candidates: EksCandidate[] = [];
    for (const d of described) {
      if (d.error !== undefined) {
        if ((d.error as { name?: unknown })?.name === 'ResourceNotFoundException') {
          counts.excluded.not_found += 1;
        } else {
          console.error('[EksExtendedSupport] DescribeCluster failed; the cluster is reported as not checked:', (d.error as Error)?.name ?? 'Error');
          counts.couldnt_check.describe_failed += 1;
          unknownResourceIds.push(d.name);
        }
        continue;
      }
      const verdict = judgeEksCluster(d.cluster, d.name, { region, accountId });
      if (verdict.kind === 'excluded') {
        counts.excluded[verdict.reason] += 1;
        continue;
      }
      if (verdict.kind === 'couldnt_check') {
        counts.couldnt_check[verdict.reason] += 1;
        unknownResourceIds.push(d.name);
        continue;
      }
      candidates.push(verdict.candidate);
    }
    if (candidates.length === 0) return done();

    let versions: Listing<ClusterVersionInformation>;
    try {
      versions = await listAllPages('EKS extended support: DescribeClusterVersions', async (token) => {
        const page = await eks.send(new DescribeClusterVersionsCommand({ includeAll: true, maxResults: 100, nextToken: token }));
        return { items: page.clusterVersions || [], nextToken: page.nextToken };
      });
    } catch (error) {
      console.error('Error reading EKS versions for the extended-support check:', (error as Error)?.name ?? 'Error');
      return { success: false, issues: [], failureReason: classifyCheckFailure(error) };
    }
    if (!versions.complete) return { success: false, issues: [], failureReason: 'too_many_resources' };
    const rows = eksVersionRowsByVersion(versions.items);

    for (const candidate of candidates) {
      const verdict = judgeEksVersion(candidate, rows, now);
      if (verdict.kind === 'not_flagged') {
        counts.not_flagged[verdict.reason] += 1;
        continue;
      }
      if (verdict.kind === 'couldnt_check') {
        counts.couldnt_check[verdict.reason] += 1;
        unknownResourceIds.push(candidate.name);
        continue;
      }
      counts.flagged += 1;
      const savings = eksExtendedSupportSavings(region);
      issues.push({
        resourceId: candidate.name,
        resourceName: candidate.name,
        resourceType: EKS_RESOURCE_TYPE,
        issue: ISSUE_EKS_EXTENDED_SUPPORT,
        description: eksExtendedSupportDescription(candidate.version, verdict.row),
        // No price for the region: no dollar figure (no savings_basis), fixed Low -- never $0 as a figure.
        potentialSavings: savings.kind === 'estimate' ? savings.monthly : 0,
        severity: savings.kind === 'estimate' ? this.calculateSeverity(savings.monthly) : 'LOW',
        awsRegion: region,
        metadata: {
          ...eksExtendedSupportFindingMetadata({ region, candidate, row: verdict.row, evaluatedAt: now }),
          ...(savings.kind === 'estimate'
            ? {
                savings_basis: eksExtendedSupportSavingsBasis(region, savings.pricePerHour),
                price_per_hour: savings.pricePerHour,
                price_region: region,
                ...EKS_PRICE_EVIDENCE,
              }
            : { savings_note: savings.note, severity_basis: SEVERITY_BASIS_FIXED_LOW_UNKNOWN_PRICE }),
        },
      });
    }
    return done();
  }

  /** Every route table in the region, or null when the listing is not complete or fails. */
  private async readRouteTables(ec2Client: EC2Client): Promise<RouteTable[] | null> {
    try {
      const listing = await listAllPages('idle NAT gateways: DescribeRouteTables', async (token) => {
        const page = await ec2Client.send(new DescribeRouteTablesCommand({ MaxResults: 100, NextToken: token }));
        return { items: page.RouteTables || [], nextToken: page.NextToken };
      });
      if (!listing.complete) return null;
      return listing.items as RouteTable[];
    } catch (error) {
      console.error('[IdleNAT] DescribeRouteTables failed; candidates are reported as not checked:', (error as Error)?.name ?? 'Error');
      return null;
    }
  }

  /**
   * Unused CloudWatch log groups (C3a, Rule B; the rule:
   * config/cloudwatch-logs-unused-rule.ts, applied by
   * cloudwatch-logs-unused-evaluation.ts). Home region only. Never reads log
   * events.
   *
   * Lists the region's log groups (DescribeLogGroups, every page, no name
   * filter: logGroupNamePattern would drop storedBytes from the answer; an
   * incomplete or failed listing fails the category). Groups below the stored
   * size floor are only counted (the run's below-floor summary line); longer
   * names than the finding identity holds are skipped and counted (ruling D10).
   * For the remaining candidates: 90 complete UTC days of daily IncomingBytes
   * (Sum, by LogGroupName) in GetMetricData batches, then, for each candidate
   * with no ingestion in the metric, its newest log stream (DescribeLogStreams,
   * newest event first, limit 1; ruling D5, required). A failed or partial read
   * of either, or no stream, makes the group "couldn't check" -- never unused.
   * Couldn't-check and skipped groups go in unknownResourceIds with
   * endActiveForUnknown (writing can resume, so a finding never outlives its
   * evidence; decisions stay open).
   *
   * No dollar figure (ruling D3): potentialSavings 0, no savings_basis ("No
   * dollar estimate"); severity is the shared calculateSeverity of no saving,
   * Low (ruling D4).
   *
   * C3b: a compatibility wrapper over detectLogGroups(). Rule B's result is
   * exactly what it was; on success it also carries the log retention check's
   * result (logGroupRetention, in memory only) for analyzeAllResources.
   */
  private async detectUnusedLogGroups(
    clients: Pick<AWSClients, 'cloudWatchLogs' | 'cloudWatch'>,
    region: string,
    now: Date = new Date()
  ): Promise<DetectorResult> {
    const { unused, retention } = await this.detectLogGroups(clients, region, now);
    return unused.success ? { ...unused, logGroupRetention: retention } : unused;
  }

  /**
   * Both CloudWatch log group checks from ONE DescribeLogGroups listing: the
   * unused rule (C3a, Rule B, above; unchanged) and then the log retention rule
   * (C3b, Rule A: config/cloudwatch-logs-retention-rule.ts, applied by
   * cloudwatch-logs-retention-evaluation.ts), which reads Rule B's verdict for
   * each group: one card per group, Rule B wins (ruling D8); Rule B undecided
   * -> Rule A couldn't check (plan Q1). Rule A makes no AWS call of its own. A
   * failed, incomplete or missing listing fails both checks with the same
   * class.
   */
  private async detectLogGroups(
    clients: Pick<AWSClients, 'cloudWatchLogs' | 'cloudWatch'>,
    region: string,
    now: Date = new Date()
  ): Promise<{ unused: DetectorResult; retention: DetectorResult }> {
    const failBoth = (failureReason: CheckFailureReason): { unused: DetectorResult; retention: DetectorResult } => ({
      unused: { success: false, issues: [], failureReason },
      retention: { success: false, issues: [], failureReason },
    });
    const logs = clients.cloudWatchLogs;
    if (!logs) {
      console.error('[UnusedLogGroups] no CloudWatch Logs client; the check is reported as failed');
      return failBoth('error');
    }
    let listing: Listing<LogGroup>;
    try {
      listing = await listAllPages('unused log groups: DescribeLogGroups', async (token) => {
        const page = await logs.send(new DescribeLogGroupsCommand({ limit: CLOUDWATCH_LOGS_UNUSED_RULE.listing.page_size, nextToken: token }));
        return { items: page.logGroups || [], nextToken: page.nextToken };
      }, MAX_DESCRIBE_LOG_GROUPS_PAGES);
    } catch (error) {
      console.error('Error listing log groups for the unused check:', (error as Error)?.name ?? 'Error');
      return failBoth(classifyCheckFailure(error));
    }
    if (!listing.complete) return failBoth('too_many_resources');

    const window = logGroupUnusedWindow(now);
    const issues: OptimizationIssue[] = [];
    const unknownResourceIds: string[] = [];
    const counts = emptyCloudWatchLogsUnusedCounts();
    const done = (): DetectorResult => ({ success: true, issues, unknownResourceIds, endActiveForUnknown: true, cloudwatchLogsUnused: counts });
    // C3b: Rule B's verdict per log group name, for Rule A's precedence (review L-1, ruling D8).
    // - Rule B flagged ANY entry of the name: its card stands for the log group, so Rule A yields
    //   (a name listed twice, e.g. a group recreated mid-listing, never gets two cards).
    // - Otherwise only the verdict on the first listing entry of the name is kept (by identity, not by
    //   when Rule B decides it), because Rule A judges that same entry: a later duplicate decided
    //   earlier must not stand in, and Rule A's evidence never mixes two entries.
    const unusedOutcome = new Map<string, UnusedRuleOutcome>();
    const firstEntry = new Map<string, LogGroup>();
    const recordOutcome = (group: LogGroup & { logGroupName: string }, outcome: UnusedRuleOutcome) => {
      if (outcome === 'flagged') unusedOutcome.set(group.logGroupName, 'flagged');
      else if (firstEntry.get(group.logGroupName) === group && !unusedOutcome.has(group.logGroupName)) unusedOutcome.set(group.logGroupName, outcome);
    };

    const candidates: Array<{ group: LogGroup & { logGroupName: string }; storedBytes: number; createdAt: Date }> = [];
    for (const group of listing.items) {
      if (typeof group.logGroupName !== 'string' || group.logGroupName === '') continue;
      const named = group as LogGroup & { logGroupName: string };
      if (!firstEntry.has(named.logGroupName)) firstEntry.set(named.logGroupName, named);
      counts.evaluated += 1;
      const scope = judgeLogGroupScope(named, window);
      if (scope.kind === 'excluded') {
        counts.excluded[scope.reason] += 1;
        recordOutcome(named, scope.reason);
      } else if (scope.kind === 'below_floor') {
        counts.below_floor.count += 1;
        counts.below_floor.stored_bytes += scope.storedBytes;
        recordOutcome(named, 'below_floor');
      } else if (scope.kind === 'couldnt_check') {
        counts.couldnt_check[scope.reason] += 1;
        unknownResourceIds.push(named.logGroupName);
        recordOutcome(named, 'couldnt_check');
      } else if (scope.kind === 'skipped') {
        counts.skipped[scope.reason] += 1;
        unknownResourceIds.push(named.logGroupName);
        recordOutcome(named, scope.reason);
      } else {
        candidates.push({ group: named, storedBytes: scope.storedBytes, createdAt: scope.createdAt });
      }
    }
    if (candidates.length > 0) await this.judgeUnusedCandidates(clients.cloudWatch, logs, candidates, window, region, now, { issues, unknownResourceIds, counts, recordOutcome });
    const unused = done();
    return { unused, retention: this.judgeLogRetention(listing.items, unusedOutcome, unknownResourceIds, region, now) };
  }

  /** Rule B's metric and newest-stream steps for its candidates (C3a, unchanged; moved out of detectLogGroups for C3b). */
  private async judgeUnusedCandidates(
    cloudWatch: AWSClients['cloudWatch'],
    logs: NonNullable<AWSClients['cloudWatchLogs']>,
    candidates: Array<{ group: LogGroup & { logGroupName: string }; storedBytes: number; createdAt: Date }>,
    window: ReturnType<typeof logGroupUnusedWindow>,
    region: string,
    now: Date,
    out: { issues: OptimizationIssue[]; unknownResourceIds: string[]; counts: CloudWatchLogsUnusedCheckCounts; recordOutcome: (group: LogGroup & { logGroupName: string }, outcome: UnusedRuleOutcome) => void },
  ): Promise<void> {
    const { issues, unknownResourceIds, counts, recordOutcome } = out;
    const { namespace, metric, dimension, stat, period_seconds } = CLOUDWATCH_LOGS_UNUSED_RULE.metric;
    const queries: BatchMetricQuery[] = candidates.map((candidate, i) => ({
      id: `ib${i}`,
      namespace,
      metricName: metric,
      dimensions: [{ Name: dimension, Value: candidate.group.logGroupName }],
      period: period_seconds,
      stat,
    }));
    const fetched = await fetchMetricDataBatchWithStatus(cloudWatch, queries, window.start, window.end).catch((error) => {
      console.error('[UnusedLogGroups] CloudWatch read failed; every candidate is reported as not checked:', (error as Error)?.name ?? 'Error');
      return null;
    });

    const quiet: Array<{ candidate: (typeof candidates)[number]; observed: 'empty' | 'zeros' }> = [];
    candidates.forEach((candidate, i) => {
      const id = `ib${i}`;
      const verdict = judgeIncomingBytes({ outcome: fetched?.statuses.get(id)?.outcome ?? 'query_failed', series: fetched?.results.get(id) ?? null }, window);
      if (verdict.kind === 'not_unused') {
        counts.not_flagged.ingested_metric += 1;
        recordOutcome(candidate.group, 'not_unused');
      } else if (verdict.kind === 'couldnt_check') {
        counts.couldnt_check.cloudwatch_failed += 1;
        unknownResourceIds.push(candidate.group.logGroupName);
        recordOutcome(candidate.group, 'couldnt_check');
      } else {
        quiet.push({ candidate, observed: verdict.observed });
      }
    });

    // At most the policy's concurrency at once (DescribeLogStreams: 25 TPS per account and region).
    const streams = await mapWithConcurrency(quiet, this.callPolicy.concurrency, ({ candidate }) => this.readNewestLogStream(logs, candidate.group.logGroupName));
    quiet.forEach(({ candidate, observed }, i) => {
      const verdict = judgeNewestStream(streams[i], window);
      const name = candidate.group.logGroupName;
      if (verdict.kind === 'not_unused') {
        counts.not_flagged.ingested_stream += 1;
        recordOutcome(candidate.group, 'not_unused');
        return;
      }
      if (verdict.kind === 'couldnt_check') {
        counts.couldnt_check[verdict.reason] += 1;
        unknownResourceIds.push(name);
        recordOutcome(candidate.group, 'couldnt_check');
        return;
      }

      counts.flagged += 1;
      recordOutcome(candidate.group, 'flagged');
      // No dollar figure (ruling D3): the shared severity of no saving is Low (ruling D4).
      const severity = this.calculateSeverity(0);
      issues.push({
        resourceId: name,
        resourceName: name,
        resourceType: CLOUDWATCH_LOG_GROUP_RESOURCE_TYPE,
        issue: ISSUE_CLOUDWATCH_LOG_GROUP_UNUSED,
        description: logGroupUnusedDescription({
          storedBytes: candidate.storedBytes,
          neverExpire: neverExpires(candidate.group),
          deletionProtection: candidate.group.deletionProtectionEnabled === true,
        }),
        potentialSavings: 0,
        severity,
        awsRegion: region,
        metadata: {
          ...logGroupUnusedFindingMetadata({
            group: candidate.group,
            storedBytes: candidate.storedBytes,
            createdAt: candidate.createdAt,
            window,
            evaluatedAt: now,
            metricObserved: observed,
            lastEventTime: verdict.lastEventTime,
            lastIngestionTime: verdict.lastIngestionTime,
          }),
          savings_note: CLOUDWATCH_LOGS_UNUSED_RULE.savings.reason,
          severity_basis: SEVERITY_BASIS_FIXED_LOW_UNKNOWN_PRICE,
        },
      });
    });
  }

  /**
   * The log retention rule (C3b, Rule A) over the unused check's own listing and
   * its verdicts: no AWS call. Each log group name is judged once (the first
   * listing entry of a name). No dollar figure, fixed Low (rulings D3/D4 and
   * binding condition 1). Couldn't-check and skipped groups go in
   * unknownResourceIds (complete, for reconciliation and decisions) with
   * endActiveForUnknown; runUnknownCount leaves out the ones the unused check
   * already counts, so the run counts each log group once (plan Q2).
   */
  private judgeLogRetention(
    groups: readonly LogGroup[],
    unusedOutcome: ReadonlyMap<string, UnusedRuleOutcome>,
    unusedUnknownIds: readonly string[],
    region: string,
    now: Date,
  ): DetectorResult {
    const issues: OptimizationIssue[] = [];
    const unknownResourceIds: string[] = [];
    const counts = emptyCloudWatchLogsRetentionCounts();
    const seen = new Set<string>();
    for (const group of groups) {
      if (typeof group.logGroupName !== 'string' || group.logGroupName === '' || seen.has(group.logGroupName)) continue;
      seen.add(group.logGroupName);
      const named = group as LogGroup & { logGroupName: string };
      const unused = unusedOutcome.get(named.logGroupName) ?? 'couldnt_check';
      counts.evaluated += 1;
      const verdict = judgeLogGroupRetention(named, unused);
      switch (verdict.kind) {
        case 'below_floor':
          counts.below_floor.count += 1;
          counts.below_floor.stored_bytes += verdict.storedBytes;
          break;
        case 'excluded':
          counts.excluded[verdict.reason] += 1;
          break;
        case 'not_flagged':
          counts.not_flagged[verdict.reason] += 1;
          break;
        case 'yielded':
          counts.yielded[verdict.to] += 1;
          break;
        case 'couldnt_check':
          counts.couldnt_check[verdict.reason] += 1;
          unknownResourceIds.push(named.logGroupName);
          break;
        case 'skipped':
          counts.skipped[verdict.reason] += 1;
          if (unused !== 'name_too_long') counts.name_too_long_not_in_unused += 1;
          unknownResourceIds.push(named.logGroupName);
          break;
        case 'flagged': {
          counts.flagged += 1;
          if (verdict.retentionPolicyName !== null) counts.flagged_account_policy += 1;
          // No dollar figure (rulings D3/D4): the shared severity of no saving is Low.
          const severity = this.calculateSeverity(0);
          issues.push({
            resourceId: named.logGroupName,
            resourceName: named.logGroupName,
            resourceType: CLOUDWATCH_LOG_GROUP_RESOURCE_TYPE,
            issue: ISSUE_CLOUDWATCH_LOG_GROUP_NO_RETENTION,
            description: logGroupRetentionDescription({ storedBytes: verdict.storedBytes, retentionPolicyName: verdict.retentionPolicyName }),
            potentialSavings: 0,
            severity,
            awsRegion: region,
            metadata: {
              ...logGroupRetentionFindingMetadata({
                group: named,
                storedBytes: verdict.storedBytes,
                retentionPolicyName: verdict.retentionPolicyName,
                unusedCheck: verdict.unusedCheck,
                evaluatedAt: now,
              }),
              savings_note: CLOUDWATCH_LOGS_RETENTION_RULE.savings.reason,
              severity_basis: SEVERITY_BASIS_FIXED_LOW_UNKNOWN_PRICE,
            },
          });
          break;
        }
      }
    }
    const alreadyCounted = new Set(unusedUnknownIds);
    const runUnknownCount = new Set(unknownResourceIds.filter((id) => !alreadyCounted.has(id))).size;
    return { success: true, issues, unknownResourceIds, endActiveForUnknown: true, runUnknownCount, cloudwatchLogsRetention: counts };
  }

  /** A log group's newest log stream (newest event first, one stream); 'failed' on any error, never "none". */
  private async readNewestLogStream(logs: NonNullable<AWSClients['cloudWatchLogs']>, logGroupName: string): Promise<NewestStreamRead> {
    const { order_by, descending, limit } = CLOUDWATCH_LOGS_UNUSED_RULE.newest_stream;
    try {
      const page = await logs.send(new DescribeLogStreamsCommand({ logGroupName, orderBy: order_by, descending, limit }));
      const stream = page.logStreams?.[0];
      return stream ? { kind: 'stream', stream } : { kind: 'none' };
    } catch (error) {
      console.error('[UnusedLogGroups] DescribeLogStreams failed; the group is reported as not checked:', (error as Error)?.name ?? 'Error');
      return { kind: 'failed' };
    }
  }

  /**
   * Detect unused Elastic IPs
   */
  private async detectUnusedElasticIPs(ec2Client: EC2Client, region: string): Promise<DetectorResult> {
    try {
      // DescribeAddresses has no pages: one call is the whole listing.
      const listing = await listAllPages('unused Elastic IPs: DescribeAddresses', async () => {
        const page = await ec2Client.send(new DescribeAddressesCommand({}));
        return { items: page.Addresses || [] };
      });
      const issues: OptimizationIssue[] = [];

      for (const address of listing.items) {
        // Elastic IPs not attached to an instance are charged
        if (!address.InstanceId && !address.NetworkInterfaceId) {
          const monthlyCost = 3.6; // $0.005/hour * 24 * 30 = $3.6/month

          issues.push({
            resourceId: address.AllocationId || address.PublicIp || 'unknown',
            resourceName: address.PublicIp || 'Unknown EIP',
            resourceType: 'EIP',
            issue: ISSUE_EC2_UNUSED_ELASTIC_IP,
            description: `Elastic IP ${address.PublicIp} is not attached to any instance. Unattached Elastic IPs incur charges.`,
            potentialSavings: monthlyCost,
            severity: 'LOW',
            awsRegion: region,
            metadata: {
              public_ip: address.PublicIp,
              allocation_id: address.AllocationId,
              savings_basis: 'estimated: AWS public IPv4 list price ($0.005/hour, 720 hours) for an address that is allocated but not associated; not billed cost',
            },
          });
        }
      }

      return { success: true, issues };
    } catch (error) {
      console.error('Error detecting unused Elastic IPs:', awsErrorForLog(error));
      return { success: false, issues: [], failureReason: classifyCheckFailure(error) };
    }
  }

  /**
   * Detect unattached EBS volumes.
   *
   * "Available" is AWS's own volume-state value for a volume that exists but
   * is not attached to any instance -- this is read directly from the
   * DescribeVolumes response, never inferred from missing tags/metadata (an
   * untagged-but-attached volume must not be flagged).
   */
  private async detectUnattachedEBSVolumes(ec2Client: EC2Client, region: string): Promise<DetectorResult> {
    try {
      const listing = await listAllPages('unattached EBS: DescribeVolumes', async (token) => {
        const page = await ec2Client.send(new DescribeVolumesCommand({
          Filters: [
            {
              Name: 'status',
              Values: ['available'],
            },
          ],
          NextToken: token,
        }));
        return { items: page.Volumes || [], nextToken: page.NextToken };
      });
      if (!listing.complete) return { success: false, issues: [], failureReason: 'too_many_resources' };

      const issues: OptimizationIssue[] = [];

      for (const volume of listing.items) {
        if (!volume.VolumeId) continue;

        const nameTag = volume.Tags?.find((tag) => tag.Key === 'Name');
        const sizeGB = volume.Size || 0;
        const volumeType = volume.VolumeType || 'unknown';
        const monthlyCost = estimateEBSMonthlyCost(volumeType, sizeGB);

        issues.push({
          resourceId: volume.VolumeId,
          resourceName: nameTag?.Value || volume.VolumeId,
          resourceType: 'EBS',
          issue: ISSUE_EBS_UNATTACHED_VOLUME,
          description: `This ${sizeGB}GB ${volumeType} volume is not attached to any instance. Unattached EBS volumes continue to incur storage charges.`,
          potentialSavings: monthlyCost,
          severity: this.calculateSeverity(monthlyCost),
          awsRegion: region,
          metadata: {
            volume_type: volumeType,
            size_gb: sizeGB,
            availability_zone: volume.AvailabilityZone,
            encrypted: volume.Encrypted || false,
            savings_basis: 'estimated: provisioned size x DevControl\'s us-east-1 EBS list-price table for the volume type (gp2 rate for unlisted types), whatever region the volume is in; excludes snapshots and any provisioned IOPS/throughput; not billed cost',
          },
        });
      }

      return { success: true, issues };
    } catch (error) {
      console.error('Error detecting unattached EBS volumes:', awsErrorForLog(error));
      return { success: false, issues: [], failureReason: classifyCheckFailure(error) };
    }
  }

  /**
   * Detect gp2 volumes that would cost less on gp3 at the same provisioned
   * size, with no performance regression.
   *
   * Savings is the storage-rate delta only (estimateEBSMonthlyCost('gp2', ...)
   * minus estimateEBSMonthlyCost('gp3', ...), the same shared pricing helper
   * discovery and ebs_unattached already use -- never a second EBS pricing
   * calculation). This is a real, non-speculative saving *only* for volumes
   * whose performance profile stays within gp3's included baseline (3,000
   * IOPS / 125 MiB/s) -- gp3's provisioned-IOPS/throughput pricing above
   * that baseline is not implemented anywhere in this codebase, so a volume
   * that would need it is skipped entirely rather than understating its
   * true post-migration cost.
   *
   * gp2's IOPS is either the value AWS itself reports on the volume, or (if
   * that's absent) derived from AWS's published gp2 formula: baseline
   * 100 IOPS, +3 IOPS per provisioned GB, capped at 16,000 IOPS. Either way,
   * exceeding gp3's 3,000-IOPS free baseline is a hard exclusion, not a
   * lower-confidence recommendation -- there is no partial-credit savings
   * figure to offer once that line is crossed. gp2 has no independently
   * configurable throughput (unlike gp3/io1/io2), so no separate throughput
   * gate is evaluated; the IOPS gate is the sole, conservative eligibility
   * check.
   *
   * Missing/invalid VolumeId, size, or a volume type other than gp2 all
   * result in the volume being skipped -- never a fabricated or zero
   * savings figure.
   */
  private async detectGp2ToGp3Migrations(ec2Client: EC2Client, region: string): Promise<DetectorResult> {
    try {
      const listing = await listAllPages('gp2 volumes: DescribeVolumes', async (token) => {
        const page = await ec2Client.send(new DescribeVolumesCommand({
          Filters: [
            {
              Name: 'volume-type',
              Values: ['gp2'],
            },
          ],
          NextToken: token,
        }));
        return { items: page.Volumes || [], nextToken: page.NextToken };
      });
      if (!listing.complete) return { success: false, issues: [], failureReason: 'too_many_resources' };

      const issues: OptimizationIssue[] = [];

      for (const volume of listing.items) {
        if (!volume.VolumeId) continue;
        if (volume.VolumeType !== 'gp2') continue; // defensive -- the API filter already guarantees this

        const sizeGB = volume.Size;
        if (typeof sizeGB !== 'number' || !Number.isFinite(sizeGB) || sizeGB <= 0) continue; // insufficient evidence -- skip, never assume a size

        const currentIops = this.resolveGp2Iops(volume.Iops, sizeGB);
        if (currentIops === null || currentIops > GP3_INCLUDED_BASELINE_IOPS) continue; // exceeds gp3's free baseline -- cannot defensibly price, skip

        const currentMonthlyCost = estimateEBSMonthlyCost('gp2', sizeGB);
        const proposedMonthlyCost = estimateEBSMonthlyCost('gp3', sizeGB);
        const monthlySavings = currentMonthlyCost - proposedMonthlyCost;
        if (!(monthlySavings > 0)) continue; // no real saving to report (also guards against pricing-table drift)

        const nameTag = volume.Tags?.find((tag) => tag.Key === 'Name');

        issues.push({
          resourceId: volume.VolumeId,
          resourceName: nameTag?.Value || volume.VolumeId,
          resourceType: 'EBS',
          issue: ISSUE_EBS_GP2_TO_GP3,
          description: `This ${sizeGB}GB gp2 volume (~${currentIops} IOPS) can migrate to gp3 at the same size for a lower storage rate, with no performance change -- it stays within gp3's included ${GP3_INCLUDED_BASELINE_IOPS.toLocaleString()} IOPS / ${GP3_INCLUDED_BASELINE_THROUGHPUT_MIBPS} MiB/s baseline, so no paid provisioned performance is required.`,
          potentialSavings: monthlySavings,
          severity: this.calculateSeverity(monthlySavings),
          awsRegion: region,
          metadata: {
            volume_type: 'gp2',
            recommended_volume_type: 'gp3',
            size_gb: sizeGB,
            current_iops: currentIops,
            gp3_included_baseline_iops: GP3_INCLUDED_BASELINE_IOPS,
            gp3_included_baseline_throughput_mibps: GP3_INCLUDED_BASELINE_THROUGHPUT_MIBPS,
            current_monthly_cost: currentMonthlyCost,
            proposed_monthly_cost: proposedMonthlyCost,
            savings_basis: 'estimated: gp2-to-gp3 storage-rate difference at the same provisioned size; limited to volumes whose IOPS stays within gp3\'s included baseline; does not model paid gp3 provisioned IOPS/throughput above that baseline',
            availability_zone: volume.AvailabilityZone,
            encrypted: volume.Encrypted || false,
          },
        });
      }

      return { success: true, issues };
    } catch (error) {
      console.error('Error detecting gp2-to-gp3 migration opportunities:', awsErrorForLog(error));
      return { success: false, issues: [], failureReason: classifyCheckFailure(error) };
    }
  }

  /**
   * gp2's real, AWS-reported IOPS value when present; otherwise AWS's
   * published gp2 formula (baseline 100, +3 per GB, capped at 16,000) as a
   * fallback derived strictly from already-discovered size. Returns null
   * only when neither a real value nor a valid size is available -- the
   * caller must treat that as "cannot evaluate the safety gate" and skip
   * the volume, never assume it's within baseline.
   */
  private resolveGp2Iops(reportedIops: number | undefined, sizeGB: number): number | null {
    if (typeof reportedIops === 'number' && Number.isFinite(reportedIops) && reportedIops > 0) {
      return reportedIops;
    }
    if (typeof sizeGB !== 'number' || !Number.isFinite(sizeGB) || sizeGB <= 0) return null;
    return Math.min(GP2_MAX_IOPS, Math.max(GP2_MIN_IOPS, GP2_BASELINE_IOPS_PER_GB * sizeGB));
  }

  /**
   * Detect S3 buckets that would benefit from a lifecycle policy.
   *
   * Uses the same getBucketLifecycleStatus() helper as awsResourceDiscovery.ts
   * so the two never disagree about what "has a lifecycle policy" means. A
   * per-bucket AWS failure (AccessDenied/throttling on either the lifecycle
   * check or the size metric) skips that one bucket -- logged, never
   * escalated into a false "no lifecycle configuration" finding and never
   * failing the whole detector.
   *
   * Savings is a disclosed ceiling, not a guarantee: real current Standard
   * storage size (CloudWatch BucketSizeBytes) x the real published
   * Standard-vs-Standard-IA per-GB-month price difference, assuming 100% of
   * the bucket's current data would qualify for transition -- the same
   * "assumes full remediation" framing every other detector in this file
   * already uses. A bucket with no BucketSizeBytes datapoint (empty, or the
   * daily metric hasn't published yet) is skipped rather than assumed to be
   * 0 -- see getBucketStandardStorageGB().
   */
  private async detectS3LifecycleOptimization(
    s3Client: S3Client,
    cloudWatchClient: CloudWatchClient,
    regional: {
      s3ClientForRegion?: (region: string) => S3Client;
      cloudWatchClientForRegion?: (region: string) => CloudWatchClient;
    } = {}
  ): Promise<DetectorResult> {
    try {
      const listing = await listAllPages('S3 lifecycle: ListBuckets', async (token) => {
        const page = await s3Client.send(new ListBucketsCommand({ ContinuationToken: token }));
        return { items: page.Buckets || [], nextToken: page.ContinuationToken };
      });
      if (!listing.complete) return { success: false, issues: [], failureReason: 'too_many_resources' };

      const issues: OptimizationIssue[] = [];
      // Buckets listed but not evaluated this scan: a per-bucket read failed or gave no
      // answer. Their stored recommendations are kept (see DetectorResult).
      const unknownResourceIds: string[] = [];

      // A bucket's lifecycle configuration and its BucketSizeBytes metric are answered in
      // the bucket's own region. One client per region for the whole scan.
      const s3ByRegion = new Map<string, S3Client>();
      const cloudWatchByRegion = new Map<string, CloudWatchClient>();
      const inRegion = <T>(cache: Map<string, T>, build: ((region: string) => T) | undefined, fallback: T, region: string): T => {
        if (!build) return fallback;
        let client = cache.get(region);
        if (!client) {
          client = build(region);
          cache.set(region, client);
        }
        return client;
      };

      for (const bucket of listing.items) {
        if (!bucket.Name) continue;

        // Without the bucket's region its lifecycle and size cannot be read where they
        // live: the bucket is skipped (unknown), never guessed into the org's region.
        let bucketRegion: string;
        try {
          const location = await s3Client.send(new GetBucketLocationCommand({ Bucket: bucket.Name }));
          bucketRegion = regionFromLocationConstraint(location.LocationConstraint);
        } catch (error: any) {
          console.error(`Error reading the region of bucket ${bucket.Name}; skipped:`, awsErrorForLog(error));
          unknownResourceIds.push(bucket.Name);
          continue;
        }
        const bucketS3 = inRegion(s3ByRegion, regional.s3ClientForRegion, s3Client, bucketRegion);
        const bucketCloudWatch = inRegion(cloudWatchByRegion, regional.cloudWatchClientForRegion, cloudWatchClient, bucketRegion);

        const lifecycleStatus = await getBucketLifecycleStatus(bucketS3, bucket.Name);

        let lifecycleState: 'no_lifecycle_configuration' | 'incomplete_lifecycle_rules' | null = null;
        let enabledRuleCount: number | undefined;

        if (lifecycleStatus.state === 'no_lifecycle_configuration') {
          lifecycleState = 'no_lifecycle_configuration';
        } else if (lifecycleStatus.state === 'has_lifecycle_rules') {
          if (hasOnlyNonExpiringRules(lifecycleStatus.rules)) {
            lifecycleState = 'incomplete_lifecycle_rules';
            enabledRuleCount = lifecycleStatus.enabledRuleCount;
          }
          // else: has real expiring/transitioning rules -- sufficient, no finding
        }
        // lifecycleStatus.state === 'unavailable' -- skip, don't guess (unknown)
        if (lifecycleStatus.state === 'unavailable') {
          unknownResourceIds.push(bucket.Name);
          continue;
        }

        if (!lifecycleState) continue;

        const sizeGB = await this.getBucketStandardStorageGB(bucketCloudWatch, bucket.Name);
        if (sizeGB === null) {
          unknownResourceIds.push(bucket.Name); // no reliable size signal -- unknown, not "nothing to recommend"
          continue;
        }
        if (sizeGB <= 0) continue; // genuinely empty -- nothing to recommend

        const monthlySavingsCeiling = sizeGB * (S3_STANDARD_PER_GB_MONTH_USD - S3_STANDARD_IA_PER_GB_MONTH_USD);

        const description = lifecycleState === 'no_lifecycle_configuration'
          ? `This bucket has no lifecycle configuration. If all ${sizeGB.toFixed(1)}GB of its current Standard storage qualified for a transition to Standard-IA, the maximum possible saving is the Standard to Standard-IA price difference on that storage -- actual savings depend on how much of this data is genuinely infrequently accessed, since Standard-IA adds a retrieval fee.`
          : `This bucket has a lifecycle configuration, but its ${enabledRuleCount} enabled rule(s) only transition storage class and never expire objects or abort incomplete multipart uploads. Its maximum possible saving is the same storage-class-transition ceiling as a bucket with no configuration at all.`;

        issues.push({
          resourceId: bucket.Name,
          resourceName: bucket.Name,
          resourceType: 'S3',
          issue: ISSUE_S3_LIFECYCLE_OPTIMIZATION,
          description,
          potentialSavings: monthlySavingsCeiling,
          severity: this.calculateSeverity(monthlySavingsCeiling),
          awsRegion: bucketRegion,
          metadata: {
            lifecycle_state: lifecycleState,
            enabled_rule_count: enabledRuleCount,
            standard_storage_gb: sizeGB,
            savings_basis: 'ceiling: assumes 100% of current Standard storage transitions to Standard-IA; does not net out Standard-IA retrieval fees',
            // "Never show $0" Q2: a positive ceiling stored as 0.00 (under ~0.48 GB) keeps its real amount.
            ...subCentSavingsMetadata(monthlySavingsCeiling),
          },
        });
      }

      return { success: true, issues, unknownResourceIds };
    } catch (error) {
      console.error('Error detecting S3 lifecycle optimization opportunities:', awsErrorForLog(error));
      return { success: false, issues: [], failureReason: classifyCheckFailure(error) };
    }
  }

  /**
   * Real current Standard-storage size for a bucket, from CloudWatch's daily
   * BucketSizeBytes metric (free, always-on, no extra permission beyond
   * cloudwatch:GetMetricStatistics). Returns null -- never 0 -- when there is
   * no datapoint in the lookback window, since that's indistinguishable from
   * "hasn't published yet" and must not be treated as "confirmed empty".
   */
  private async getBucketStandardStorageGB(
    cloudWatchClient: CloudWatchClient,
    bucketName: string
  ): Promise<number | null> {
    try {
      const endTime = new Date();
      const startTime = new Date(endTime.getTime() - 2 * 24 * 60 * 60 * 1000); // BucketSizeBytes publishes once/day

      const response = await cloudWatchClient.send(
        new GetMetricStatisticsCommand({
          Namespace: 'AWS/S3',
          MetricName: 'BucketSizeBytes',
          Dimensions: [
            { Name: 'BucketName', Value: bucketName },
            { Name: 'StorageType', Value: 'StandardStorage' },
          ],
          StartTime: startTime,
          EndTime: endTime,
          Period: 86400,
          Statistics: [Statistic.Average],
        })
      );

      if (!response.Datapoints || response.Datapoints.length === 0) {
        return null;
      }

      const latest = response.Datapoints.sort(
        (a, b) => (b.Timestamp?.getTime() || 0) - (a.Timestamp?.getTime() || 0)
      )[0];

      return latest.Average != null ? latest.Average / (1024 * 1024 * 1024) : null;
    } catch (error) {
      console.error(`Error fetching BucketSizeBytes for ${bucketName}:`, awsErrorForLog(error));
      return null;
    }
  }

  /**
   * Detect low-usage/infrequently-invoked Lambda functions.
   *
   * A function's own single-bucket CloudWatch failure skips only that
   * function (logged), never fails the whole detector or is assumed zero.
   * Savings uses this function's REAL 30-day invocation count and average
   * duration through AWS's public Lambda pricing formula -- via the shared
   * getLambdaUsageOverWindow() (lambda-usage.util.ts), the same source
   * awsResourceDiscovery.ts now uses for `estimated_monthly_cost`, so
   * inventory and optimization can never disagree about a function's usage.
   *
   * Enterprise Workstream 3B: the qualifying threshold is a per-organization
   * EffectiveOptimizationRuleConfig, resolved once by the caller
   * (analyzeAllResources()) -- this method never queries Postgres itself and
   * must be able to assume `config` is already valid. getLambdaUsageOverWindow()
   * itself is untouched -- same shared 30-day source, same null-means-
   * CloudWatch-call-failed semantics, same zero-datapoints-means-genuine-zero
   * interpretation documented in its own header.
   */
  private async detectLowUsageLambdaFunctions(
    organizationId: string,
    lambdaClient: LambdaClient,
    cloudWatchClient: CloudWatchClient,
    config: EffectiveOptimizationRuleConfig,
    region: string,
    // The connection the clients were built from (AWS connect PR B): the usage cache
    // is keyed by it; null (a helper called on its own) reads and fills no cache.
    connection: string | null = null
  ): Promise<DetectorResult> {
    try {
      const listing = await listAllPages(
        'low-usage Lambda: ListFunctions',
        async (token) => {
          const page = await lambdaClient.send(new ListFunctionsCommand({ Marker: token }));
          return { items: (page.Functions ?? []).map(projectLambdaFunction), nextToken: page.NextMarker };
        },
        MAX_LIST_FUNCTIONS_PAGES
      );
      if (!listing.complete) return { success: false, issues: [], failureReason: 'too_many_resources' };

      const issues: OptimizationIssue[] = [];
      const unknownResourceIds: string[] = [];

      for (const func of listing.items) {
        if (!func.FunctionName) continue;

        const usage = await getLambdaUsageOverWindow(cloudWatchClient, organizationId, connection, func.FunctionName, LAMBDA_USAGE_WINDOW_DAYS, region);
        if (usage === null) {
          // CloudWatch call itself failed -- never assumed zero, and the function is
          // unknown this scan: a stored recommendation for it is kept.
          unknownResourceIds.push(func.FunctionName);
          continue;
        }

        const { invocations, avgDurationMs } = usage;
        if (invocations > config.value) continue; // normal usage

        const memoryMB = func.MemorySize || 128;
        const monthlyCost = estimateLambdaMonthlyCostFromUsage(invocations, avgDurationMs, memoryMB);

        issues.push({
          resourceId: func.FunctionName,
          resourceName: func.FunctionName,
          resourceType: 'Lambda',
          issue: ISSUE_LAMBDA_LOW_USAGE,
          description: invocations === 0
            ? `This function had zero invocations over the last ${LAMBDA_USAGE_WINDOW_DAYS} days.`
            : `This function was invoked only ${invocations} time(s) over the last ${LAMBDA_USAGE_WINDOW_DAYS} days. Its estimated cost is based on its actual invocation count and average duration in that window, not an assumed usage level.`,
          potentialSavings: monthlyCost,
          severity: this.calculateSeverity(monthlyCost),
          awsRegion: region,
          metadata: {
            invocations_30d: invocations,
            avg_duration_ms: avgDurationMs,
            memory_mb: memoryMB,
            usage_state: invocations === 0 ? 'zero_usage' : 'low_usage',
            savings_basis: `estimated: us-east-1 x86 request and duration list price for this function's observed ${LAMBDA_USAGE_WINDOW_DAYS}-day invocations and average duration at its configured memory, whatever its region or architecture; does not deduct the free tier; not billed cost`,
            // "Never show $0" Q2: a positive estimate stored as 0.00 (under half a cent) keeps its real amount.
            ...subCentSavingsMetadata(monthlyCost),
            configuration: {
              parameter: 'max_invocations',
              value: config.value,
              source: config.source,
            },
          },
        });
      }

      return { success: true, issues, unknownResourceIds };
    } catch (error) {
      console.error('Error detecting low-usage Lambda functions:', awsErrorForLog(error));
      return { success: false, issues: [], failureReason: classifyCheckFailure(error) };
    }
  }

  /**
   * Detect DynamoDB tables whose provisioned RCU/WCU has substantially
   * exceeded observed workload demand over a real, recent window (Phase 3E
   * `dynamodb_capacity`) -- foundation for this detector is PR #61/#62
   * (billing mode, real capacity, GSI/replica metadata, real Application
   * Auto Scaling state, capacity-change timestamps); methodology is locked
   * by three prior audit/design checkpoints and must not be changed here:
   *
   * - 30-day window, 3,600s (1-hour) period, `Sum` for consumed/throttle,
   *   `Average` for provisioned -- see dynamodb-capacity-analysis.util.ts.
   * - Reference investigation signal: 20% hourly-average utilization (AWS's
   *   own documented reference point, not an AWS-mandated rule).
   * - Eligibility: >=85% of a dimension's valid hourly intervals must be
   *   below 20%, over a real sample of >=576 (80% of the nominal 720)
   *   valid intervals -- read and write evaluated fully independently, and
   *   read OR write qualifying is sufficient (the occurrence identity is
   *   (organization_id, resource_id, issue), so at most one row per table).
   * - Any confirmed table-level provisioned-throughput throttling (Sum>0 in
   *   any valid throttle interval) disqualifies that dimension. Zero valid
   *   throttle datapoints also disqualifies -- "no throttling" can never be
   *   claimed from zero evidence. Evidence text says exactly "no table-level
   *   provisioned-throughput throttling observed," never the broader,
   *   unproven "no throttling occurred" (table-level metrics cannot see
   *   partition/key-range or account-level throttling).
   * - GSI-bearing and Global Table (replica) tables are excluded outright --
   *   AWS's own metrics reference confirms `TableName`-only queries (what
   *   this detector uses) are blind to GSI-scoped consumption AND GSI-scoped
   *   throttling; Global Tables have a separate, unmodeled replication-write
   *   cost this codebase's pricing does not account for.
   * - No exact recommended RCU/WCU is ever produced (Model B, evidence-only).
   *   The cost figure is an explicitly-labeled illustrative scenario --
   *   "modeled monthly savings if provisioned capacity matched the highest
   *   hourly-average demand observed" -- never "recommended," "safe," or
   *   "maximum required" capacity. That capacity has no safety margin, so any
   *   safe setting is at or above it and the real saving at or below the
   *   figure: `savings_basis` starts with `ceiling:` (an upper bound on the
   *   saving, never a statement about capacity), and the figure is kept out
   *   of estimated totals.
   *
   * Architecture: reads already-enriched `aws_resources` metadata (written
   * by awsResourceDiscovery.ts's enrichDynamoDBTables(), which already runs
   * every six hours) as a cheap initial filter -- never re-runs DescribeTable
   * for every table. Only candidates surviving that cheap filter get a
   * targeted, fresh live DescribeTable + DescribeScalableTargets
   * re-confirmation (via the table's own persisted region, using the
   * regional client getters -- never the org's default single-region
   * `clients.dynamodb`/`clients.cloudWatch`) before any CloudWatch call or
   * cost calculation; a live-verification failure, or the fresh data itself
   * failing any gate, fails that table closed rather than trusting stale
   * metadata. Never reads `aws_resources.estimated_monthly_cost` (the
   * unrelated flat `$3` generic placeholder) -- current and scenario cost
   * are always computed fresh via estimateDynamoDBProvisionedMonthlyCost().
   */
  private async detectDynamoDBCapacityOptimization(
    organizationId: string,
    awsClients: Pick<AWSClients, 'getDynamoDBClientForRegion' | 'getCloudWatchClientForRegion' | 'getApplicationAutoScalingClientForRegion'>,
    // Multi-region PR 1 (FD-1, review H-1): only the home region's tables. A table name
    // is unique within a region only, and a recommendation's identity is (organization,
    // resource_id = table name, issue), so another region's tables wait for a
    // region-safe identity.
    homeRegion: string
  ): Promise<DetectorResult> {
    let client: PoolClient | undefined;
    try {
      client = await pool.connect();
      // Session-scoped (is_local = false) -- this same client runs the one
      // aws_resources SELECT below, then is released immediately (never held
      // open across the AWS calls that follow). Same fix as a1f894b/3687608
      // (see system-intelligence.service.ts's computeSecurityScore()):
      // a `true` (local) value would revert before this RLS-protected query
      // ever ran, silently returning zero rows instead of erroring.
      await client.query(workspaceTagSql(), [organizationId]);

      const tablesResult = await client.query(
        `SELECT resource_id, resource_name, region, metadata
         FROM aws_resources
         WHERE organization_id = $1 AND resource_type = 'dynamodb' AND region = $2`,
        [organizationId, homeRegion]
      );
      client.release();
      client = undefined;

      const issues: OptimizationIssue[] = [];
      // Tables whose live re-confirmation or metrics could not be read this scan:
      // their stored recommendations are kept (see DetectorResult).
      const unknownResourceIds: string[] = [];
      const now = new Date();

      for (const row of tablesResult.rows) {
        const metadata = (row.metadata || {}) as Record<string, any>;
        const cheapGate = this.checkDynamoDBCapacityEligibilityGates(metadata, now);
        if (!cheapGate.eligible) continue;

        const tableName: string = row.resource_id;
        const region: string = row.region;

        const dynamoDBClient = awsClients.getDynamoDBClientForRegion(region);
        const autoscalingClient = awsClients.getApplicationAutoScalingClientForRegion(region);

        const tableResult = await describeDynamoDBTable(dynamoDBClient, tableName);
        if (tableResult.status !== 'described') {
          console.error(`[dynamodb_capacity] Live DescribeTable unavailable for ${tableName} (${region}): ${tableResult.reason}`);
          unknownResourceIds.push(tableName);
          continue; // fail closed -- never fall back to the stale metadata snapshot for the final decision
        }

        const autoscalingResult = await describeDynamoDBAutoscaling(autoscalingClient, tableName);
        if (autoscalingResult.status !== 'described') {
          console.error(`[dynamodb_capacity] Live Application Auto Scaling check unavailable for ${tableName} (${region}): ${autoscalingResult.reason}`);
          unknownResourceIds.push(tableName);
          continue; // fail closed -- never assume AUTOSCALING_DISABLED
        }

        const freshConfig: DynamoDBTableConfig = tableResult.config;
        const freshAutoscalingState = autoscalingResult.config.autoscaling_state;
        const freshGate = this.checkDynamoDBCapacityEligibilityGates(
          { ...freshConfig, autoscaling_state: freshAutoscalingState },
          now
        );
        if (!freshGate.eligible) continue;

        const currentReadCapacity = freshConfig.provisioned_read_capacity;
        const currentWriteCapacity = freshConfig.provisioned_write_capacity;
        if (currentReadCapacity === undefined || currentWriteCapacity === undefined) continue; // insufficient evidence, never assumed

        const cloudWatchClient = awsClients.getCloudWatchClientForRegion(region);
        const metricsResult = await fetchDynamoDBCapacityMetrics(cloudWatchClient, tableName);
        if (metricsResult.status !== 'fetched') {
          console.error(`[dynamodb_capacity] CloudWatch capacity metrics unavailable for ${tableName} (${region}): ${metricsResult.reason}`);
          unknownResourceIds.push(tableName);
          continue;
        }
        const series = metricsResult.series;

        const readAnalysis = analyzeDynamoDBCapacityDimension(
          series.consumedReadPerSecond,
          series.provisionedRead,
          series.readThrottleEvents,
          DYNAMODB_CAPACITY_REFERENCE_UTILIZATION_THRESHOLD_PERCENT
        );
        const writeAnalysis = analyzeDynamoDBCapacityDimension(
          series.consumedWritePerSecond,
          series.provisionedWrite,
          series.writeThrottleEvents,
          DYNAMODB_CAPACITY_REFERENCE_UTILIZATION_THRESHOLD_PERCENT
        );

        const readOutcome = this.classifyDynamoDBCapacityDimension(readAnalysis);
        const writeOutcome = this.classifyDynamoDBCapacityDimension(writeAnalysis);
        const readQualifies = readOutcome === 'qualifies';
        const writeQualifies = writeOutcome === 'qualifies';
        if (!readQualifies && !writeQualifies) {
          // No defensible review opportunity on either dimension. Only when the data
          // shows that for both is it an answer; a dimension with too little data
          // leaves the table unknown this scan (its stored recommendation is kept).
          if (readOutcome === 'insufficient_evidence' || writeOutcome === 'insufficient_evidence') {
            unknownResourceIds.push(tableName);
          }
          continue;
        }

        const tableClass = freshConfig.table_class;
        const currentMonthlyCost = estimateDynamoDBProvisionedMonthlyCost(currentReadCapacity, currentWriteCapacity, tableClass);

        // Scenario capacity per dimension: only a qualifying dimension is
        // ever moved away from its real current value -- a non-qualifying
        // dimension contributes its own current (unchanged) capacity, never
        // a fabricated reduction.
        const scenarioReadCapacity =
          readQualifies && readAnalysis.highestHourlyAverageThroughputPerSecond !== null
            ? Math.ceil(readAnalysis.highestHourlyAverageThroughputPerSecond)
            : currentReadCapacity;
        const scenarioWriteCapacity =
          writeQualifies && writeAnalysis.highestHourlyAverageThroughputPerSecond !== null
            ? Math.ceil(writeAnalysis.highestHourlyAverageThroughputPerSecond)
            : currentWriteCapacity;

        const scenarioMonthlyCost = estimateDynamoDBProvisionedMonthlyCost(scenarioReadCapacity, scenarioWriteCapacity, tableClass);
        const modeledMonthlySavings = Math.max(0, currentMonthlyCost - scenarioMonthlyCost);

        const tableAgeDays = Math.floor((now.getTime() - Date.parse(freshConfig.creation_date_time!)) / (24 * 60 * 60 * 1000));

        const description = this.buildDynamoDBCapacityDescription({
          currentReadCapacity,
          currentWriteCapacity,
          readAnalysis,
          writeAnalysis,
          readQualifies,
          writeQualifies,
          billingMode: freshConfig.billing_mode,
          autoscalingState: freshAutoscalingState,
          tableAgeDays,
          currentMonthlyCost,
          modeledMonthlySavings,
        });

        const savingsBasis =
          'ceiling: highest_observed_hourly_average — upper bound on the monthly saving: modeled cost difference if ' +
          'provisioned capacity were cut to the single highest hourly-average RCU/WCU observed in the 30-day analysis ' +
          'window, with no safety margin; any safe setting is at or above that capacity, so the real saving is at or ' +
          'below this figure. Not a recommended capacity setting; does not account for sub-hour spikes hidden by hourly ' +
          'averaging, traffic growth, or burst capacity';

        issues.push({
          resourceId: tableName,
          resourceName: row.resource_name || tableName,
          resourceType: 'DynamoDB',
          issue: ISSUE_DYNAMODB_CAPACITY,
          description,
          potentialSavings: modeledMonthlySavings,
          severity: this.calculateSeverity(modeledMonthlySavings),
          awsRegion: region,
          metadata: {
            billing_mode: freshConfig.billing_mode,
            autoscaling_state: freshAutoscalingState,
            table_class: tableClass,
            table_age_days: tableAgeDays,
            analysis_window_days: DYNAMODB_CAPACITY_ANALYSIS_WINDOW_DAYS,
            period_seconds: DYNAMODB_CAPACITY_PERIOD_SECONDS,
            reference_utilization_threshold_percent: DYNAMODB_CAPACITY_REFERENCE_UTILIZATION_THRESHOLD_PERCENT,
            min_low_utilization_interval_percent: DYNAMODB_CAPACITY_MIN_LOW_UTILIZATION_INTERVAL_PERCENT,
            min_valid_intervals: DYNAMODB_CAPACITY_MIN_VALID_INTERVALS,
            nominal_intervals: DYNAMODB_CAPACITY_NOMINAL_INTERVALS,
            read: {
              qualifies: readQualifies,
              provisioned_read_capacity: currentReadCapacity,
              valid_intervals: readAnalysis.validUtilizationIntervals,
              total_intervals: readAnalysis.totalIntervals,
              low_utilization_interval_percentage: readAnalysis.lowUtilizationPercentage,
              highest_hourly_average_utilization_percent: readAnalysis.highestHourlyAverageUtilizationPercent,
              throttle_valid_intervals: readAnalysis.throttleValidIntervals,
              throttle_confirmed_intervals: readAnalysis.throttleConfirmedIntervals,
            },
            write: {
              qualifies: writeQualifies,
              provisioned_write_capacity: currentWriteCapacity,
              valid_intervals: writeAnalysis.validUtilizationIntervals,
              total_intervals: writeAnalysis.totalIntervals,
              low_utilization_interval_percentage: writeAnalysis.lowUtilizationPercentage,
              highest_hourly_average_utilization_percent: writeAnalysis.highestHourlyAverageUtilizationPercent,
              throttle_valid_intervals: writeAnalysis.throttleValidIntervals,
              throttle_confirmed_intervals: writeAnalysis.throttleConfirmedIntervals,
            },
            current_monthly_cost: currentMonthlyCost,
            scenario_monthly_cost: scenarioMonthlyCost,
            savings_basis: savingsBasis,
          },
        });
      }

      return { success: true, issues, unknownResourceIds };
    } catch (error) {
      console.error('Error detecting DynamoDB capacity optimization opportunities:', awsErrorForLog(error));
      return { success: false, issues: [], failureReason: classifyCheckFailure(error) };
    } finally {
      if (client) client.release();
    }
  }

  /**
   * Shared eligibility-gate check for `dynamodb_capacity`, used identically
   * for the cheap pass over persisted `aws_resources.metadata` (a pure
   * performance filter -- deciding which tables are worth 2 live API calls)
   * and the authoritative final pass over freshly re-confirmed live data.
   * Loosely typed so it structurally accepts both the raw JSONB metadata
   * shape and a live `DynamoDBTableConfig` merged with a fresh autoscaling
   * state -- see the two call sites above.
   */
  private checkDynamoDBCapacityEligibilityGates(
    config: {
      billing_mode?: string;
      autoscaling_state?: string;
      global_secondary_indexes?: unknown[];
      replica_regions?: unknown[];
      creation_date_time?: string;
      last_increase_date_time?: string;
      last_decrease_date_time?: string;
    },
    now: Date
  ): { eligible: boolean; reason?: string } {
    if (config.billing_mode !== 'PROVISIONED') {
      return { eligible: false, reason: `billing_mode is ${config.billing_mode ?? 'unknown'}, not PROVISIONED` };
    }
    if (config.autoscaling_state !== 'AUTOSCALING_DISABLED') {
      return { eligible: false, reason: `autoscaling_state is ${config.autoscaling_state ?? 'unknown'}, not AUTOSCALING_DISABLED` };
    }
    if (Array.isArray(config.global_secondary_indexes) && config.global_secondary_indexes.length > 0) {
      return { eligible: false, reason: 'table has one or more Global Secondary Indexes' };
    }
    if (Array.isArray(config.replica_regions) && config.replica_regions.length > 0) {
      return { eligible: false, reason: 'table is a Global Table with replica regions' };
    }

    const windowStartMs = now.getTime() - DYNAMODB_CAPACITY_ANALYSIS_WINDOW_DAYS * 24 * 60 * 60 * 1000;

    if (!config.creation_date_time) {
      return { eligible: false, reason: 'creation timestamp unavailable -- cannot confirm the table existed for the full analysis window' };
    }
    const creationMs = Date.parse(config.creation_date_time);
    if (!Number.isFinite(creationMs) || creationMs > windowStartMs) {
      return { eligible: false, reason: 'table has not existed for the full 30-day analysis window' };
    }

    const changeTimestamps: Array<[string, string | undefined]> = [
      ['last_increase_date_time', config.last_increase_date_time],
      ['last_decrease_date_time', config.last_decrease_date_time],
    ];
    for (const [label, ts] of changeTimestamps) {
      if (!ts) continue; // absence == no known change, per the locked methodology -- never invented
      const changeMs = Date.parse(ts);
      if (Number.isFinite(changeMs) && changeMs >= windowStartMs) {
        return { eligible: false, reason: `${label} falls inside the analysis window` };
      }
    }

    return { eligible: true };
  }

  /**
   * Locked v1 per-dimension eligibility policy -- see the class-level constants'
   * doc comment. A dimension qualifies exactly as before (enough valid intervals,
   * a low-utilization share at or above the threshold, throttle data present and
   * no throttling). It does not qualify only when the data shows that: throttling
   * was observed, or the valid sample's low-utilization share is under the
   * threshold. Too few valid utilization intervals, or no throttle data at all,
   * is insufficient evidence -- never an answer.
   */
  private classifyDynamoDBCapacityDimension(
    analysis: DynamoDBCapacityDimensionAnalysis
  ): 'qualifies' | 'does_not_qualify' | 'insufficient_evidence' {
    if (analysis.throttleConfirmedIntervals > 0) return 'does_not_qualify';
    if (analysis.validUtilizationIntervals < DYNAMODB_CAPACITY_MIN_VALID_INTERVALS) return 'insufficient_evidence';
    if (analysis.lowUtilizationPercentage < DYNAMODB_CAPACITY_MIN_LOW_UTILIZATION_INTERVAL_PERCENT) return 'does_not_qualify';
    if (analysis.throttleValidIntervals === 0) return 'insufficient_evidence';
    return 'qualifies';
  }

  private buildDynamoDBCapacityDescription(input: {
    currentReadCapacity: number;
    currentWriteCapacity: number;
    readAnalysis: DynamoDBCapacityDimensionAnalysis;
    writeAnalysis: DynamoDBCapacityDimensionAnalysis;
    readQualifies: boolean;
    writeQualifies: boolean;
    billingMode: string;
    autoscalingState: string;
    tableAgeDays: number;
    currentMonthlyCost: number;
    modeledMonthlySavings: number;
  }): string {
    const pct = (n: number) => `${Math.round(n)}%`;
    const dimensionBlock = (
      label: 'Read' | 'Write',
      unit: 'RCU' | 'WCU',
      provisioned: number,
      analysis: DynamoDBCapacityDimensionAnalysis,
      qualifies: boolean
    ): string =>
      `${label} capacity\n` +
      `- Provisioned: ${provisioned} ${unit}\n` +
      `- Valid intervals: ${analysis.validUtilizationIntervals}/${analysis.totalIntervals}\n` +
      `- Intervals below ${DYNAMODB_CAPACITY_REFERENCE_UTILIZATION_THRESHOLD_PERCENT}% hourly-average utilization: ${
        analysis.validUtilizationIntervals > 0 ? pct(analysis.lowUtilizationPercentage) : 'insufficient evidence'
      }\n` +
      `- Highest hourly-average utilization observed: ${
        analysis.highestHourlyAverageUtilizationPercent !== null ? pct(analysis.highestHourlyAverageUtilizationPercent) : 'insufficient evidence'
      }\n` +
      `- Table-level provisioned-throughput ${label.toLowerCase()} throttling: ${
        analysis.throttleValidIntervals > 0 ? (analysis.throttleConfirmedIntervals > 0 ? 'observed' : 'none observed') : 'insufficient evidence'
      }\n` +
      `- Qualifies for review: ${qualifies ? 'YES' : 'NO'}`;
    // F-1 (never-zero): a saving that prints as $0.00 (exactly 0, or float residue such as 2.2e-16)
    // gets no dollar figure. P-1 (placeholder-costs PR 2): the figure is printed with the shared
    // cents formatter, which rounds as the stored NUMERIC(10,2) and the card do (0.365 -> $0.37,
    // where toFixed(2) gave $0.36). Display only: the stored figure is input.modeledMonthlySavings.
    const modeledSavingsZero = roundsToZeroCents(input.modeledMonthlySavings);
    const modeledSavingsText = modeledSavingsZero
      ? `none, because matching that demand would not lower the modeled monthly cost`
      : `up to ${centsText(input.modeledMonthlySavings)}/month (an upper bound: a safe setting needs headroom above that demand, so the real saving is lower)`;

    return (
      `DynamoDB capacity review identified\n\n` +
      `${dimensionBlock('Read', 'RCU', input.currentReadCapacity, input.readAnalysis, input.readQualifies)}\n\n` +
      `${dimensionBlock('Write', 'WCU', input.currentWriteCapacity, input.writeAnalysis, input.writeQualifies)}\n\n` +
      `Table context\n` +
      `- Billing mode: ${input.billingMode}\n` +
      `- Autoscaling: ${input.autoscalingState}\n` +
      `- Global Secondary Indexes: none\n` +
      `- Global Table replicas: none\n` +
      `- Table age: ${input.tableAgeDays} days\n` +
      `- Capacity changes inside analysis window: none\n\n` +
      `Analysis\n` +
      `- Window: ${DYNAMODB_CAPACITY_ANALYSIS_WINDOW_DAYS} days\n` +
      `- Period: 1 hour\n` +
      `- Reference threshold: ${DYNAMODB_CAPACITY_REFERENCE_UTILIZATION_THRESHOLD_PERCENT}% hourly-average utilization -- ` +
      `AWS's own documented reference point for investigating possible over-provisioning, adopted by DevControl as its v1 ` +
      `investigation threshold. Not independently validated against DevControl's own customer base, and not an AWS-mandated rule.\n` +
      `- DevControl qualification policy: >=${DYNAMODB_CAPACITY_MIN_LOW_UTILIZATION_INTERVAL_PERCENT}% of valid intervals below ` +
      `threshold, >=${DYNAMODB_CAPACITY_MIN_VALID_INTERVALS}/${DYNAMODB_CAPACITY_NOMINAL_INTERVALS} valid utilization sample required\n\n` +
      `Potential cost scenario\n` +
      `- Current modeled monthly cost: $${input.currentMonthlyCost.toFixed(2)}/month\n` +
      `- Modeled monthly savings if provisioned capacity matched the highest hourly-average demand observed during the analysis window: ` +
      `${modeledSavingsText}\n\n` +
      `This is an illustrative cost scenario, not a recommended capacity setting. Short-lived spikes narrower than one hour, workload ` +
      `growth, burst capacity, and other DynamoDB capacity considerations are not fully modeled. Table-level throttle metrics confirm no ` +
      `provisioned-throughput throttling at the table level; they do not by themselves rule out partition-level or account-level throttling.`
    );
  }

  /**
   * Detect DynamoDB tables where an evidence-backed comparison of modeled
   * provisioned vs. on-demand cost from the table's own observed 30-day
   * workload suggests a mode switch (Phase 3E `dynamodb_on_demand_vs_provisioned`).
   * Methodology is locked by a dedicated methodology-research checkpoint
   * (separate from, and not bound by, `dynamodb_capacity`'s own thresholds
   * above) and must not be changed here without a new methodology review:
   *
   * - Same 30-day/1-hour analysis basis and 576/720 (80%) completeness floor
   *   as `dynamodb_capacity`, reused for consistency and cache-friendliness,
   *   but checked independently for all four series (Consumed/Provisioned x
   *   Read/Write) via analyzeDynamoDBModeComparisonDimension()'s
   *   validConsumedIntervals/validProvisionedIntervals -- never the
   *   validUtilizationIntervals used for the utilization mean.
   * - Two-tier eligibility, not one flat gate: PROVISIONED-only, no GSI, no
   *   Global Table replicas, full-window table age, and a recognized table
   *   class are HARD exclusions (checkDynamoDBModeComparisonHardGates()) --
   *   the underlying cost model itself is invalid for these, not just the
   *   recommendation, so no row is emitted at all, mirroring
   *   `dynamodb_capacity`'s own GSI/replica exclusion. Autoscaling state, a
   *   recent manual capacity change, and confirmed/unproven throttling are
   *   SOFT exclusions: Layers 1-2 (the observed-workload evidence and the
   *   modeled cost comparison) are still computed and emitted, only Layer 3
   *   (the recommendation) is withheld -- because none of those change
   *   whether the historical Consumed/Provisioned telemetry is trustworthy,
   *   only whether recommending action on it is safe this cycle.
   * - Utilization: AWS's own documented reference ("on-demand costs less
   *   for workloads with average provisioned capacity utilization below
   *   approximately 35%" --
   *   https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/CostOptimization_TableCapacityMode.html)
   *   evaluated as a true mean utilization per dimension, never a "% of
   *   hours below threshold" (that is `dynamodb_capacity`'s different
   *   question). 35% is AWS's own reference point, not an AWS-mandated rule
   *   and not a DevControl guarantee.
   * - Workload shape: AWS describes on-demand-favorable workloads as
   *   dropping "to zero or below 30% of the peak for a given hour" but never
   *   states a frequency. DevControl's own frequency floor -- >=40% of valid
   *   hourly intervals below 30% of the highest observed hourly-average
   *   throughput -- is a DevControl policy, evaluated fully independently
   *   for read and write; both dimensions must satisfy both the utilization
   *   and workload-shape checks (the conservative choice: a table's mode
   *   switch is a single whole-table action, so a steady/high-utilization
   *   pattern on either axis is treated as disqualifying even if the other
   *   axis looks favorable).
   * - Economics: modeled_provisioned_cost and modeled_on_demand_cost are
   *   both built from the *same* observed valid hours (never a synthetic
   *   full-month projection on one side only) via
   *   estimateDynamoDBProvisionedCostFromUnitHours()/
   *   estimateDynamoDBOnDemandCostFromRequestUnits() in aws-pricing.ts. A
   *   recommendation additionally requires >=20% modeled percentage
   *   advantage AND >=$15/month modeled absolute advantage -- both DevControl
   *   policy, chosen specifically to avoid a "switch to save $1.80/month"
   *   result; neither is AWS guidance.
   * - No free tier, Reserved Capacity, or Database Savings Plan discount is
   *   modeled (list price only, matching `dynamodb_capacity`'s and this
   *   codebase's established EC2/RDS convention of not modeling commitment
   *   discounts).
   * - Terminology: a comparison-only row (Layer 3 not satisfied) always has
   *   `potentialSavings = 0` and a `savings_basis` that never uses the word
   *   "savings" -- only a row that clears every Layer 3 gate gets a non-zero
   *   `potentialSavings`, described as an "estimated potential saving," never
   *   "guaranteed," "realized," or "confirmed."
   *
   * Architecture mirrors detectDynamoDBCapacityOptimization() exactly: reads
   * already-enriched `aws_resources` metadata as a cheap initial filter,
   * then a targeted, fresh live DescribeTable + DescribeScalableTargets
   * re-confirmation (via the table's own persisted region, using the
   * regional client getters) before any CloudWatch call or cost
   * calculation. Reuses fetchDynamoDBCapacityMetrics() as-is -- this rule
   * needs exactly the same six metrics `dynamodb_capacity` already fetches,
   * so no second CloudWatch implementation is introduced. Never reads
   * `aws_resources.estimated_monthly_cost` (the unrelated flat $3 generic
   * placeholder) -- both modeled costs are always computed fresh.
   */
  private async detectDynamoDBOnDemandVsProvisionedOptimization(
    organizationId: string,
    awsClients: Pick<AWSClients, 'getDynamoDBClientForRegion' | 'getCloudWatchClientForRegion' | 'getApplicationAutoScalingClientForRegion'>,
    // The home region's tables only (see detectDynamoDBCapacityOptimization).
    homeRegion: string
  ): Promise<DetectorResult> {
    let client: PoolClient | undefined;
    try {
      client = await pool.connect();
      // Session-scoped (is_local = false) -- same RLS-context discipline as
      // detectDynamoDBCapacityOptimization() above; the client is released
      // immediately after the one aws_resources SELECT, never held open
      // across the AWS calls that follow.
      await client.query(workspaceTagSql(), [organizationId]);

      const tablesResult = await client.query(
        `SELECT resource_id, resource_name, region, metadata
         FROM aws_resources
         WHERE organization_id = $1 AND resource_type = 'dynamodb' AND region = $2`,
        [organizationId, homeRegion]
      );
      client.release();
      client = undefined;

      const issues: OptimizationIssue[] = [];
      // Tables whose live re-confirmation or metrics could not be read this scan:
      // their stored recommendations are kept (see DetectorResult).
      const unknownResourceIds: string[] = [];
      const now = new Date();

      for (const row of tablesResult.rows) {
        const metadata = (row.metadata || {}) as Record<string, any>;
        const cheapGate = this.checkDynamoDBModeComparisonHardGates(metadata, now);
        if (!cheapGate.eligible) continue;

        const tableName: string = row.resource_id;
        const region: string = row.region;

        const dynamoDBClient = awsClients.getDynamoDBClientForRegion(region);
        const autoscalingClient = awsClients.getApplicationAutoScalingClientForRegion(region);

        const tableResult = await describeDynamoDBTable(dynamoDBClient, tableName);
        if (tableResult.status !== 'described') {
          console.error(`[dynamodb_on_demand_vs_provisioned] Live DescribeTable unavailable for ${tableName} (${region}): ${tableResult.reason}`);
          unknownResourceIds.push(tableName);
          continue; // fail closed -- the entire cost model depends on this call, never fall back to stale metadata
        }
        const freshConfig: DynamoDBTableConfig = tableResult.config;

        const freshGate = this.checkDynamoDBModeComparisonHardGates(freshConfig, now);
        if (!freshGate.eligible) continue;

        const currentReadCapacity = freshConfig.provisioned_read_capacity;
        const currentWriteCapacity = freshConfig.provisioned_write_capacity;
        if (currentReadCapacity === undefined || currentWriteCapacity === undefined) continue; // insufficient evidence, never assumed

        // Unlike the hard gates above, an Application Auto Scaling failure
        // here does not fail this row closed entirely -- it only removes the
        // table from Layer 3 (see checkDynamoDBModeComparisonRecommendationGate()
        // below). The observed-workload evidence and modeled cost comparison
        // (Layers 1-2) do not depend on knowing the autoscaling state.
        const autoscalingResult = await describeDynamoDBAutoscaling(autoscalingClient, tableName);
        let autoscalingState: string;
        if (autoscalingResult.status === 'described') {
          autoscalingState = autoscalingResult.config.autoscaling_state;
        } else {
          console.error(`[dynamodb_on_demand_vs_provisioned] Live Application Auto Scaling check unavailable for ${tableName} (${region}): ${autoscalingResult.reason}`);
          autoscalingState = 'AUTOSCALING_UNKNOWN';
        }

        const cloudWatchClient = awsClients.getCloudWatchClientForRegion(region);
        const metricsResult = await fetchDynamoDBCapacityMetrics(cloudWatchClient, tableName);
        if (metricsResult.status !== 'fetched') {
          console.error(`[dynamodb_on_demand_vs_provisioned] CloudWatch capacity metrics unavailable for ${tableName} (${region}): ${metricsResult.reason}`);
          unknownResourceIds.push(tableName);
          continue;
        }
        const series = metricsResult.series;

        const readAnalysis = analyzeDynamoDBModeComparisonDimension(
          series.consumedReadPerSecond,
          series.provisionedRead,
          series.readThrottleEvents,
          DYNAMODB_CAPACITY_PERIOD_SECONDS,
          DYNAMODB_MODE_COMPARISON_VARIABILITY_PEAK_FRACTION
        );
        const writeAnalysis = analyzeDynamoDBModeComparisonDimension(
          series.consumedWritePerSecond,
          series.provisionedWrite,
          series.writeThrottleEvents,
          DYNAMODB_CAPACITY_PERIOD_SECONDS,
          DYNAMODB_MODE_COMPARISON_VARIABILITY_PEAK_FRACTION
        );

        // Data-completeness gate: each of the four series must independently
        // clear the 576/720 floor. Layers 1-2 themselves cannot be
        // defensibly built below this -- never extrapolated, never partially
        // reported as if it were a full window. Below it the table is unknown
        // this scan, not "no comparison": its stored recommendation is kept.
        if (
          readAnalysis.validConsumedIntervals < DYNAMODB_MODE_COMPARISON_MIN_VALID_INTERVALS ||
          readAnalysis.validProvisionedIntervals < DYNAMODB_MODE_COMPARISON_MIN_VALID_INTERVALS ||
          writeAnalysis.validConsumedIntervals < DYNAMODB_MODE_COMPARISON_MIN_VALID_INTERVALS ||
          writeAnalysis.validProvisionedIntervals < DYNAMODB_MODE_COMPARISON_MIN_VALID_INTERVALS
        ) {
          unknownResourceIds.push(tableName);
          continue;
        }

        const tableClass = freshConfig.table_class;

        const modeledProvisionedCost = estimateDynamoDBProvisionedCostFromUnitHours(
          readAnalysis.sumProvisionedCapacityUnitHours!,
          writeAnalysis.sumProvisionedCapacityUnitHours!,
          tableClass
        );
        const modeledOnDemandCost = estimateDynamoDBOnDemandCostFromRequestUnits(
          readAnalysis.sumConsumedRequestUnits!,
          writeAnalysis.sumConsumedRequestUnits!,
          tableClass
        );
        const modeledCostDifference = modeledProvisionedCost - modeledOnDemandCost;
        const modeledPercentageDifference = modeledProvisionedCost > 0 ? (modeledCostDifference / modeledProvisionedCost) * 100 : 0;

        const tableAgeDays = Math.floor((now.getTime() - Date.parse(freshConfig.creation_date_time!)) / (24 * 60 * 60 * 1000));
        const capacityChangeContext = this.checkDynamoDBCapacityChangeContext(freshConfig, now);

        const recommendationGate = this.checkDynamoDBModeComparisonRecommendationGate({
          autoscalingState,
          capacityChangeSafeForRecommendation: capacityChangeContext.safeForRecommendation,
          capacityChangeReason: capacityChangeContext.reason,
          readAnalysis,
          writeAnalysis,
          modeledPercentageDifference,
          modeledCostDifference,
        });

        const potentialSavings = recommendationGate.recommend ? Math.max(0, modeledCostDifference) : 0;

        const resolvedPricingClass =
          tableClass && DYNAMODB_PROVISIONED_RCU_PER_HOUR_USD[tableClass] !== undefined ? tableClass : 'STANDARD';

        const description = this.buildDynamoDBModeComparisonDescription({
          currentReadCapacity,
          currentWriteCapacity,
          readAnalysis,
          writeAnalysis,
          billingMode: freshConfig.billing_mode,
          autoscalingState,
          tableAgeDays,
          capacityChangeSafeForRecommendation: capacityChangeContext.safeForRecommendation,
          capacityChangeContextReason: capacityChangeContext.reason,
          modeledProvisionedCost,
          modeledOnDemandCost,
          modeledCostDifference,
          modeledPercentageDifference,
          recommend: recommendationGate.recommend,
          blockedReasons: recommendationGate.reasons,
        });

        issues.push({
          resourceId: tableName,
          resourceName: row.resource_name || tableName,
          resourceType: 'DynamoDB',
          issue: ISSUE_DYNAMODB_ON_DEMAND_VS_PROVISIONED,
          description,
          potentialSavings,
          severity: this.calculateSeverity(potentialSavings),
          awsRegion: region,
          metadata: {
            current_capacity_mode: freshConfig.billing_mode,
            analysis_window_days: DYNAMODB_CAPACITY_ANALYSIS_WINDOW_DAYS,
            period_seconds: DYNAMODB_CAPACITY_PERIOD_SECONDS,
            nominal_intervals: DYNAMODB_MODE_COMPARISON_NOMINAL_INTERVALS,
            min_valid_intervals: DYNAMODB_MODE_COMPARISON_MIN_VALID_INTERVALS,
            utilization_reference_percent: DYNAMODB_MODE_COMPARISON_UTILIZATION_REFERENCE_PERCENT,
            variability_peak_fraction: DYNAMODB_MODE_COMPARISON_VARIABILITY_PEAK_FRACTION,
            variability_min_percent_below_peak: DYNAMODB_MODE_COMPARISON_MIN_PERCENT_INTERVALS_BELOW_PEAK_FRACTION,
            min_percentage_advantage: DYNAMODB_MODE_COMPARISON_MIN_PERCENTAGE_ADVANTAGE,
            min_absolute_advantage_usd: DYNAMODB_MODE_COMPARISON_MIN_ABSOLUTE_ADVANTAGE_USD,
            table_class: tableClass,
            autoscaling_state: autoscalingState,
            table_age_days: tableAgeDays,
            gsi_presence: false,
            replica_presence: false,
            capacity_change_context: capacityChangeContext.safeForRecommendation
              ? 'no manual capacity change confirmed inside the analysis window -- both last_increase_date_time and last_decrease_date_time are present and fall outside the window'
              : capacityChangeContext.reason,
            read: {
              provisioned_read_capacity: currentReadCapacity,
              consumed_valid_intervals: readAnalysis.validConsumedIntervals,
              provisioned_valid_intervals: readAnalysis.validProvisionedIntervals,
              utilization_valid_intervals: readAnalysis.validUtilizationIntervals,
              average_utilization_percent: readAnalysis.averageUtilizationPercent,
              highest_observed_hourly_average_throughput_per_second: readAnalysis.highestObservedHourlyAverageThroughputPerSecond,
              percent_hours_below_30_percent_peak: readAnalysis.percentIntervalsBelowPeakFraction,
              throttle_read_valid_intervals: readAnalysis.throttleValidIntervals,
              throttled_read_intervals: readAnalysis.throttleConfirmedIntervals,
            },
            write: {
              provisioned_write_capacity: currentWriteCapacity,
              consumed_valid_intervals: writeAnalysis.validConsumedIntervals,
              provisioned_valid_intervals: writeAnalysis.validProvisionedIntervals,
              utilization_valid_intervals: writeAnalysis.validUtilizationIntervals,
              average_utilization_percent: writeAnalysis.averageUtilizationPercent,
              highest_observed_hourly_average_throughput_per_second: writeAnalysis.highestObservedHourlyAverageThroughputPerSecond,
              percent_hours_below_30_percent_peak: writeAnalysis.percentIntervalsBelowPeakFraction,
              throttle_write_valid_intervals: writeAnalysis.throttleValidIntervals,
              throttled_write_intervals: writeAnalysis.throttleConfirmedIntervals,
            },
            modeled_provisioned_cost: modeledProvisionedCost,
            modeled_on_demand_cost: modeledOnDemandCost,
            modeled_cost_difference: modeledCostDifference,
            modeled_percentage_difference: modeledPercentageDifference,
            recommendation: {
              recommended: recommendationGate.recommend,
              blocked_reasons: recommendationGate.reasons,
            },
            pricing_assumptions: {
              table_class: resolvedPricingClass,
              provisioned_rcu_hour_usd: DYNAMODB_PROVISIONED_RCU_PER_HOUR_USD[resolvedPricingClass],
              provisioned_wcu_hour_usd: DYNAMODB_PROVISIONED_WCU_PER_HOUR_USD[resolvedPricingClass],
              on_demand_rru_per_million_usd: DYNAMODB_ON_DEMAND_RRU_PRICE_PER_MILLION_USD[resolvedPricingClass],
              on_demand_wru_per_million_usd: DYNAMODB_ON_DEMAND_WRU_PRICE_PER_MILLION_USD[resolvedPricingClass],
              free_tier_excluded: true,
              reserved_capacity_excluded: true,
              database_savings_plans_excluded: true,
              global_table_replicated_write_pricing_excluded: true,
            },
            savings_basis: recommendationGate.recommend
              ? 'comparison:on_demand_vs_provisioned_observed_workload — estimated potential saving: modeled monthly cost ' +
                'difference if the table\'s observed 30-day workload had been billed under on-demand capacity mode instead of ' +
                'provisioned, at current AWS list price; not a guaranteed or realized savings figure'
              : 'comparison:on_demand_vs_provisioned_observed_workload — modeled cost difference only; does not meet ' +
                'DevControl\'s confidence policy for a recommendation this cycle (see metadata.recommendation.blocked_reasons)',
          },
        });
      }

      return { success: true, issues, unknownResourceIds };
    } catch (error) {
      console.error('Error detecting DynamoDB on-demand vs provisioned optimization opportunities:', awsErrorForLog(error));
      return { success: false, issues: [], failureReason: classifyCheckFailure(error) };
    } finally {
      if (client) client.release();
    }
  }

  /**
   * HARD eligibility gates for `dynamodb_on_demand_vs_provisioned`, used
   * identically for the cheap pass over persisted `aws_resources.metadata`
   * and the authoritative final pass over freshly re-confirmed live data --
   * same two-pass pattern as checkDynamoDBCapacityEligibilityGates(), but a
   * genuinely separate gate list: these are the conditions under which the
   * cost MODEL ITSELF is invalid (GSI write amplification and Global Table
   * replicated-write pricing are both real, unmodeled costs; a
   * non-PROVISIONED or unrecognized-class table has no defensible
   * provisioned side to compare against at all), not merely conditions that
   * make a recommendation unsafe -- see
   * checkDynamoDBModeComparisonRecommendationGate() for that separate,
   * SOFT-exclusion layer (autoscaling, recent capacity changes, throttling),
   * which still allows Layers 1-2 (the comparison itself) to be emitted.
   *
   * An unrecognized (non-empty, non-STANDARD*) table_class deliberately
   * excludes here rather than silently defaulting to STANDARD pricing the
   * way estimateDynamoDBProvisionedMonthlyCost() does for `dynamodb_capacity`'s
   * lower-stakes illustrative scenario -- this rule's dollar figure can
   * become an actual recommendation, so an AWS table class this pricing
   * layer doesn't recognize must block eligibility rather than risk mispricing
   * it as Standard. `undefined` (AWS omitted TableClassSummary entirely) is
   * not "unrecognized" -- it is DynamoDB's own documented default meaning
   * Standard, exactly as this codebase already treats it everywhere else.
   */
  private checkDynamoDBModeComparisonHardGates(
    config: {
      billing_mode?: string;
      global_secondary_indexes?: unknown[];
      replica_regions?: unknown[];
      creation_date_time?: string;
      table_class?: string;
    },
    now: Date
  ): { eligible: boolean; reason?: string } {
    if (config.billing_mode !== 'PROVISIONED') {
      return { eligible: false, reason: `billing_mode is ${config.billing_mode ?? 'unknown'}, not PROVISIONED` };
    }
    if (Array.isArray(config.global_secondary_indexes) && config.global_secondary_indexes.length > 0) {
      return { eligible: false, reason: 'table has one or more Global Secondary Indexes' };
    }
    if (Array.isArray(config.replica_regions) && config.replica_regions.length > 0) {
      return { eligible: false, reason: 'table is a Global Table with replica regions' };
    }

    const windowStartMs = now.getTime() - DYNAMODB_CAPACITY_ANALYSIS_WINDOW_DAYS * 24 * 60 * 60 * 1000;
    if (!config.creation_date_time) {
      return { eligible: false, reason: 'creation timestamp unavailable -- cannot confirm the table existed for the full analysis window' };
    }
    const creationMs = Date.parse(config.creation_date_time);
    if (!Number.isFinite(creationMs) || creationMs > windowStartMs) {
      return { eligible: false, reason: 'table has not existed for the full 30-day analysis window' };
    }

    if (config.table_class !== undefined && DYNAMODB_PROVISIONED_RCU_PER_HOUR_USD[config.table_class] === undefined) {
      return { eligible: false, reason: `unrecognized table_class '${config.table_class}' -- no confident pricing available` };
    }

    return { eligible: true };
  }

  /**
   * Whether the recommendation gate can safely conclude that no manual
   * provisioned-capacity change occurred inside the analysis window, using
   * AWS's own `last_increase_date_time`/`last_decrease_date_time` (from
   * ProvisionedThroughputDescription, dynamodb-table.util.ts).
   *
   * Methodology correction (`dynamodb_on_demand_vs_provisioned` only -- does
   * NOT apply to the unrelated, already-shipped `dynamodb_capacity` rule,
   * whose own eligibility gate above is intentionally left as-is): AWS's
   * DescribeTable response cannot distinguish "this table has never had a
   * capacity change" from "we simply have no information either way" --
   * both produce the identical absent field (`string | undefined`), and
   * neither this codebase's metadata nor AWS's own API surfaces a third,
   * more informative state. Per this rule's locked methodology ("if the
   * required timestamp is unavailable: fail closed for the recommendation
   * layer"), an absent timestamp must NOT be read as an affirmative "no
   * known change" -- that would fabricate a fact this data cannot actually
   * support. A recommendation is only safe when BOTH timestamps are
   * genuinely present (proof AWS is tracking this table's capacity-change
   * history at all) AND both fall outside the window; an absent timestamp
   * blocks Layer 3 exactly like a confirmed in-window one does. Layers 1-2
   * (the observed-workload evidence and the modeled cost comparison) are
   * entirely unaffected by this function's result and still populate
   * normally regardless of which reason it returns.
   */
  private checkDynamoDBCapacityChangeContext(
    config: { last_increase_date_time?: string; last_decrease_date_time?: string },
    now: Date
  ): { safeForRecommendation: boolean; reason?: string } {
    const windowStartMs = now.getTime() - DYNAMODB_CAPACITY_ANALYSIS_WINDOW_DAYS * 24 * 60 * 60 * 1000;
    const timestamps: Array<[string, string | undefined]> = [
      ['last_increase_date_time', config.last_increase_date_time],
      ['last_decrease_date_time', config.last_decrease_date_time],
    ];
    for (const [label, ts] of timestamps) {
      if (!ts) {
        return {
          safeForRecommendation: false,
          reason: `${label} is unavailable -- cannot confirm no manual capacity change occurred inside the analysis window`,
        };
      }
      const changeMs = Date.parse(ts);
      if (Number.isFinite(changeMs) && changeMs >= windowStartMs) {
        return { safeForRecommendation: false, reason: `${label} falls inside the analysis window` };
      }
    }
    return { safeForRecommendation: true };
  }

  /**
   * Layer 3 (recommendation) gate for `dynamodb_on_demand_vs_provisioned`.
   *
   * Read/write combination policy -- DevControl policy, NOT AWS guidance:
   * DevControl evaluates read and write capacity independently (each has its
   * own utilization, workload-shape, and throttle evidence -- see
   * dimensionSatisfiesPolicy() below), but because switching a DynamoDB
   * table's capacity mode is a single table-level action, the recommendation
   * gate requires BOTH dimensions to satisfy the applicable recommendation
   * criteria (AND, not OR) when both dimensions have qualifying provisioned
   * capacity. This is the deliberately conservative choice for a whole-table,
   * binary switch decision: a steady/high-utilization or unconfirmed-throttle
   * pattern on either axis disqualifies the recommendation even if the other
   * axis looks on-demand-favorable. AWS's own capacity-mode guidance
   * evaluates workload shape qualitatively and does not itself prescribe how
   * a multi-dimension table should combine independent read/write signals
   * into one switch decision -- this combination rule is entirely
   * DevControl's own policy choice, not derived from AWS documentation.
   *
   * Returns every reason that failed, not just the first, so evidence can
   * show the customer (or a reviewer) exactly why a comparison did not
   * become a recommendation.
   */
  private checkDynamoDBModeComparisonRecommendationGate(input: {
    autoscalingState: string;
    capacityChangeSafeForRecommendation: boolean;
    capacityChangeReason?: string;
    readAnalysis: DynamoDBModeComparisonDimensionAnalysis;
    writeAnalysis: DynamoDBModeComparisonDimensionAnalysis;
    modeledPercentageDifference: number;
    modeledCostDifference: number;
  }): { recommend: boolean; reasons: string[] } {
    const reasons: string[] = [];

    if (input.autoscalingState !== 'AUTOSCALING_DISABLED') {
      reasons.push(`autoscaling_state is ${input.autoscalingState}, not AUTOSCALING_DISABLED`);
    }
    if (!input.capacityChangeSafeForRecommendation) {
      reasons.push(input.capacityChangeReason ?? 'capacity-change context could not be established for the recommendation gate');
    }

    const dimensionSatisfiesPolicy = (analysis: DynamoDBModeComparisonDimensionAnalysis, label: 'read' | 'write'): boolean => {
      let ok = true;
      if (analysis.averageUtilizationPercent === null) {
        reasons.push(`${label}: insufficient utilization evidence`);
        ok = false;
      } else if (analysis.averageUtilizationPercent >= DYNAMODB_MODE_COMPARISON_UTILIZATION_REFERENCE_PERCENT) {
        reasons.push(
          `${label}: average utilization ${analysis.averageUtilizationPercent.toFixed(1)}% is not below AWS's ${DYNAMODB_MODE_COMPARISON_UTILIZATION_REFERENCE_PERCENT}% reference`
        );
        ok = false;
      }
      if (
        analysis.percentIntervalsBelowPeakFraction === null ||
        analysis.percentIntervalsBelowPeakFraction < DYNAMODB_MODE_COMPARISON_MIN_PERCENT_INTERVALS_BELOW_PEAK_FRACTION
      ) {
        reasons.push(
          `${label}: workload-variability policy not met (` +
            (analysis.percentIntervalsBelowPeakFraction !== null
              ? `${analysis.percentIntervalsBelowPeakFraction.toFixed(1)}%`
              : 'insufficient evidence') +
            ` of hours below 30% of observed peak, need >=${DYNAMODB_MODE_COMPARISON_MIN_PERCENT_INTERVALS_BELOW_PEAK_FRACTION}%)`
        );
        ok = false;
      }
      if (analysis.throttleValidIntervals === 0) {
        reasons.push(`${label}: no valid throttle telemetry -- cannot confirm absence of throttling`);
        ok = false;
      } else if (analysis.throttleConfirmedIntervals > 0) {
        reasons.push(`${label}: confirmed table-level provisioned-throughput throttling observed`);
        ok = false;
      }
      return ok;
    };

    const readOk = dimensionSatisfiesPolicy(input.readAnalysis, 'read');
    const writeOk = dimensionSatisfiesPolicy(input.writeAnalysis, 'write');

    if (input.modeledPercentageDifference < DYNAMODB_MODE_COMPARISON_MIN_PERCENTAGE_ADVANTAGE) {
      reasons.push(
        `modeled percentage advantage ${input.modeledPercentageDifference.toFixed(1)}% is below the ${DYNAMODB_MODE_COMPARISON_MIN_PERCENTAGE_ADVANTAGE}% DevControl policy floor`
      );
    }
    if (input.modeledCostDifference < DYNAMODB_MODE_COMPARISON_MIN_ABSOLUTE_ADVANTAGE_USD) {
      // Never "$-3.20" or "$0.00" (placeholder-costs PR 2): direction and zero in words.
      reasons.push(modeledAdvantageBelowFloorReason(input.modeledCostDifference, DYNAMODB_MODE_COMPARISON_MIN_ABSOLUTE_ADVANTAGE_USD));
    }

    const recommend =
      readOk &&
      writeOk &&
      input.autoscalingState === 'AUTOSCALING_DISABLED' &&
      input.capacityChangeSafeForRecommendation &&
      input.modeledPercentageDifference >= DYNAMODB_MODE_COMPARISON_MIN_PERCENTAGE_ADVANTAGE &&
      input.modeledCostDifference >= DYNAMODB_MODE_COMPARISON_MIN_ABSOLUTE_ADVANTAGE_USD;

    return { recommend, reasons };
  }

  private buildDynamoDBModeComparisonDescription(input: {
    currentReadCapacity: number;
    currentWriteCapacity: number;
    readAnalysis: DynamoDBModeComparisonDimensionAnalysis;
    writeAnalysis: DynamoDBModeComparisonDimensionAnalysis;
    billingMode: string;
    autoscalingState: string;
    tableAgeDays: number;
    capacityChangeSafeForRecommendation: boolean;
    capacityChangeContextReason?: string;
    modeledProvisionedCost: number;
    modeledOnDemandCost: number;
    modeledCostDifference: number;
    modeledPercentageDifference: number;
    recommend: boolean;
    blockedReasons: string[];
  }): string {
    const pct = (n: number | null) => (n !== null ? `${n.toFixed(1)}%` : 'insufficient evidence');
    const dimensionBlock = (label: 'Read' | 'Write', unit: 'RCU' | 'WCU', provisioned: number, analysis: DynamoDBModeComparisonDimensionAnalysis): string =>
      `${label} capacity\n` +
      `- Provisioned: ${provisioned} ${unit}\n` +
      `- Average observed utilization: ${pct(analysis.averageUtilizationPercent)} (AWS reference: below ~${DYNAMODB_MODE_COMPARISON_UTILIZATION_REFERENCE_PERCENT}%)\n` +
      `- Hours below 30% of observed peak: ${pct(analysis.percentIntervalsBelowPeakFraction)} (DevControl policy floor: >=${DYNAMODB_MODE_COMPARISON_MIN_PERCENT_INTERVALS_BELOW_PEAK_FRACTION}%)\n` +
      `- Highest observed hourly-average throughput: ${
        analysis.highestObservedHourlyAverageThroughputPerSecond !== null ? analysis.highestObservedHourlyAverageThroughputPerSecond.toFixed(2) : 'insufficient evidence'
      } ${unit}/sec (an hourly average, not an instantaneous peak)\n` +
      `- Table-level provisioned-throughput ${label.toLowerCase()} throttling: ${
        analysis.throttleValidIntervals > 0 ? (analysis.throttleConfirmedIntervals > 0 ? 'observed' : 'none observed') : 'insufficient evidence'
      }`;

    return (
      `DynamoDB capacity mode comparison\n\n` +
      `${dimensionBlock('Read', 'RCU', input.currentReadCapacity, input.readAnalysis)}\n\n` +
      `${dimensionBlock('Write', 'WCU', input.currentWriteCapacity, input.writeAnalysis)}\n\n` +
      `Table context\n` +
      `- Billing mode: ${input.billingMode}\n` +
      `- Autoscaling: ${input.autoscalingState}\n` +
      `- Global Secondary Indexes: none\n` +
      `- Global Table replicas: none\n` +
      `- Table age: ${input.tableAgeDays} days\n` +
      `- Capacity-change context: ${input.capacityChangeSafeForRecommendation ? 'no manual change confirmed inside the analysis window' : input.capacityChangeContextReason}\n\n` +
      `Modeled economics (30-day observed workload, current AWS list price)\n` +
      `- Modeled provisioned cost: $${input.modeledProvisionedCost.toFixed(2)}/month equivalent\n` +
      `- Modeled on-demand cost: ${modeledOnDemandCostText(input.modeledOnDemandCost)}\n` +
      `- Modeled cost difference: ${modeledCostDifferenceText(input.modeledCostDifference, input.modeledPercentageDifference)}\n\n` +
      (input.recommend
        ? `This is an estimated potential saving based on the table's own observed workload, not a guaranteed or realized ` +
          `savings figure. Free tier, Reserved Capacity, and Database Savings Plan discounts are not modeled -- list price only.`
        : `This is a modeled cost comparison only -- DevControl's confidence policy for an actual recommendation was not met ` +
          `this cycle:\n- ${input.blockedReasons.join('\n- ')}`)
    );
  }

  /**
   * Reserved Instance coverage gaps: instance types with at least two running
   * instances not matched by an active Reserved Instance of the same type.
   *
   * No dollar figure (potentialSavings 0, no savings_basis): the discount
   * depends on term, payment option and instance-level pricing DevControl does
   * not model, and Savings Plans -- which may already cover these instances --
   * are not read at all. "Uncovered" means only "no matching RI", so the
   * finding says that and nothing more.
   */
  private async detectReservedInstanceOpportunities(
    ec2Client: EC2Client,
    region: string
  ): Promise<DetectorResult> {
    try {
      // Get running instances
      const instances = await listAllPages('RI: DescribeInstances', async (token) => {
        const page = await ec2Client.send(new DescribeInstancesCommand({
          Filters: [
            {
              Name: 'instance-state-name',
              Values: ['running'],
            },
          ],
          NextToken: token,
        }));
        return { items: page.Reservations || [], nextToken: page.NextToken };
      });
      if (!instances.complete) return { success: false, issues: [], failureReason: 'too_many_resources' };

      // Get existing Reserved Instances. DescribeReservedInstances has no pages: one
      // call is the whole listing.
      const reservedInstances = await listAllPages('RI: DescribeReservedInstances', async () => {
        const page = await ec2Client.send(new DescribeReservedInstancesCommand({
          Filters: [
            {
              Name: 'state',
              Values: ['active'],
            },
          ],
        }));
        return { items: page.ReservedInstances || [] };
      });

      // Count instances by type, keeping their IDs so the finding names the
      // instances it is about.
      const instanceCounts: Record<string, number> = {};
      const instanceIdsByType: Record<string, string[]> = {};
      for (const reservation of instances.items) {
        for (const instance of reservation.Instances || []) {
          const type = instance.InstanceType || 'unknown';
          instanceCounts[type] = (instanceCounts[type] || 0) + 1;
          if (instance.InstanceId) (instanceIdsByType[type] ??= []).push(instance.InstanceId);
        }
      }

      // Count reserved instances by type
      const riCounts: Record<string, number> = {};
      for (const ri of reservedInstances.items) {
        const type = ri.InstanceType || 'unknown';
        riCounts[type] = (riCounts[type] || 0) + (ri.InstanceCount || 0);
      }

      const issues: OptimizationIssue[] = [];

      for (const [instanceType, count] of Object.entries(instanceCounts)) {
        const reservedCount = riCounts[instanceType] || 0;
        const uncoveredCount = count - reservedCount;

        if (uncoveredCount >= 2) {
          issues.push({
            resourceId: `ri-opportunity-${instanceType}`,
            resourceName: `${uncoveredCount} uncovered × ${instanceType}`,
            resourceType: 'EC2',
            issue: ISSUE_EC2_RESERVED_INSTANCE_OPPORTUNITY,
            description: `${uncoveredCount} uncovered × ${instanceType}: ${count} running, ${reservedCount} covered by an active Reserved Instance of the same type. This does not account for Savings Plans, which may already cover these instances, so no dollar estimate is given.`,
            potentialSavings: 0,
            severity: 'LOW',
            awsRegion: region,
            metadata: {
              instance_type: instanceType,
              running_count: count,
              reserved_count: reservedCount,
              uncovered_count: uncoveredCount,
              instance_ids: instanceIdsByType[instanceType] ?? [],
              coverage_basis: 'Reserved Instances of the same instance type only; Savings Plans are not accounted for',
            },
          });
        }
      }

      return { success: true, issues };
    } catch (error) {
      console.error('Error detecting RI opportunities:', awsErrorForLog(error));
      return { success: false, issues: [], failureReason: classifyCheckFailure(error) };
    }
  }

  /**
   * Calculate severity based on potential savings
   */
  private calculateSeverity(monthlySavings: number): RecommendationSeverity {
    if (monthlySavings >= 100) return 'HIGH';
    if (monthlySavings >= 50) return 'MEDIUM';
    return 'LOW';
  }

  /**
   * Estimate EC2 monthly cost from the list-price table. An unlisted (or
   * missing) type gets the default figure, marked as such.
   */
  private estimateEC2Cost(instanceType: string): { monthlyCost: number; priceSource: EC2PriceSource } {
    if (instanceType && Object.prototype.hasOwnProperty.call(EC2_MONTHLY_LIST_PRICES, instanceType)) {
      return { monthlyCost: EC2_MONTHLY_LIST_PRICES[instanceType], priceSource: EC2_PRICE_SOURCE_LIST_TABLE };
    }
    return { monthlyCost: EC2_UNLISTED_DEFAULT_MONTHLY_COST, priceSource: EC2_PRICE_SOURCE_DEFAULT };
  }
}

export default new CostOptimizationService();
