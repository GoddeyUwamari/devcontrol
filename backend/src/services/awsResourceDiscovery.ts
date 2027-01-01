import { Pool } from 'pg';
import { requestContext } from '../config/database';
import { trackFunnelEventOnce } from './analyticsEvents';
import {
  EC2Client,
  DescribeInstancesCommand,
  DescribeSecurityGroupsCommand,
  DescribeVpcsCommand,
  Instance,
  Volume,
  DescribeVolumesCommand,
} from '@aws-sdk/client-ec2';
import {
  RDSClient,
  DescribeDBInstancesCommand,
  DBInstance,
} from '@aws-sdk/client-rds';
import {
  LambdaClient,
  ListFunctionsCommand,
  ListTagsCommand,
} from '@aws-sdk/client-lambda';
import {
  ElasticLoadBalancingV2Client,
  DescribeLoadBalancersCommand,
  DescribeTagsCommand as DescribeELBTagsCommand,
  LoadBalancer,
} from '@aws-sdk/client-elastic-load-balancing-v2';
import {
  S3Client,
  ListBucketsCommand,
  GetBucketLocationCommand,
  GetBucketEncryptionCommand,
  GetBucketAclCommand,
  Bucket,
} from '@aws-sdk/client-s3';
import {
  CloudFrontClient,
  ListDistributionsCommand,
} from '@aws-sdk/client-cloudfront';
import { CloudWatchClient } from '@aws-sdk/client-cloudwatch';
import {
  CloudFrontDistributionFields,
  LambdaFunctionFields,
  projectCloudFrontDistribution,
  projectLambdaFunction,
} from './aws-response-projections';
import { AWSClients, isComputeOptimizerEligible } from './aws-client-factory.service';
import { ScanContext } from './scan-context';
import { isPlatformAwsCredentialsUnavailable, PLATFORM_AWS_UNAVAILABLE_MESSAGE } from './platform-sts';
import { COST_NO_CHECK_COMPLETED, DISCOVERY_JOB_SURFACE, isWholeScanFailure } from './discovery-job-messages';
import { createAwsBackupEvidenceCache, checkEBSBackupCoverage, BackupEvidenceResult } from './aws-backup-evidence.util';
import {
  AWSResource,
  ComplianceIssue,
  FrameworkCheckEvaluation,
  CreateAWSResourceInput,
  ResourceType,
  ResourceStatus,
  DiscoveryResult,
  DiscoveryJobStatus,
  EC2InstanceMetadata,
  EBSVolumeMetadata,
  RDSInstanceMetadata,
  S3BucketMetadata,
  TagsState,
} from '../types/aws-resources.types';
import { SubscriptionTier, getOrganizationTier } from '../middleware/subscription.middleware';
import { ComplianceScannerService } from './complianceScanner';
import { getBucketTags, regionFromLocationConstraint } from './s3-bucket-tags.util';
import { NetworkExposure, SecurityGroupRules, evaluateNetworkExposure } from '../utils/adminPortExposure';
import { NOT_APPLICABLE_STATUS, UNKNOWN_STATUS, storedStatusFor } from '../utils/resourceLifecycle';
import {
  AwsCallPolicy,
  DEFAULT_AWS_CALL_POLICY,
  Listing,
  MAX_LIST_FUNCTIONS_PAGES,
  listAllPages,
  mapWithConcurrency,
  mapWithDynamicConcurrency,
  withCallPolicyOnClients,
} from '../utils/awsCallPolicy';
import { SourceOutcome, SourceStatus, authorizesCleanup, failedSourceStatus } from './source-outcome';
import { LeaseLossReason, LeaseLostError, isLeaseLost, linkScanLeaseJob } from './scan-lease';
import { describeAccountRegions } from './region-list';
import {
  listScanRegions,
  recordHomeRegionScanStatus,
  recordRegionList,
  recordRegionScanStatus,
} from '../repositories/multi-region-foundation.repository';
import { resolveMultiRegionDiscovery } from '../repositories/multi-region-switch.repository';

/**
 * Default-on PR-1 (D3): whether multi-region discovery was on when THIS process's scan
 * started, kept beside its result (never on it: the result object, its logs and every
 * caller's answer stay byte-identical). Absent for a joined scan's result (OD-9).
 */
const MULTI_REGION_AT_START = new WeakMap<DiscoveryResult, boolean>();
export function multiRegionAtStartOf(result: DiscoveryResult): boolean | undefined {
  return MULTI_REGION_AT_START.get(result);
}
/** Records a finished scan's start state beside its result, and returns the result. */
export function withMultiRegionAtStart(result: DiscoveryResult, on: boolean): DiscoveryResult {
  MULTI_REGION_AT_START.set(result, on);
  return result;
}
import { isActiveWorkspace, isWorkspaceNotActive, WorkspaceNotActiveError } from '../organizations/active-workspace';
import { errorNameOf, inRegionLogContext, regionSafe, sourceDiagnostic } from './region-log-context';
import {
  HOME_REGION_SOURCES,
  HomeRegionScanResult,
  RESOURCE_EXPLORER_SOURCE,
  homeRegionScanStatus,
  optionalResourceExplorerFailure,
  resourceExplorerFailureCode,
} from './region-scan-status';
import {
  NON_HOME_REGION_SOURCES,
  REGION_CODE_DEADLINE,
  REGION_CODE_THROTTLED,
  RegionRun,
  RegionSourceOutcome,
  SCAN_BUDGET_RESULT,
  SECURITY_GROUPS_SOURCE,
  CloudWatchCallCounter,
  CostPassCounts,
  ScanDeadline,
  RegionDeadlineError,
  ScanDeadlineError,
  StepLimiter,
  isScanDeadline,
  classifyRegionFailure,
  isRegionDeadline,
  NO_COST_PASS_CALLS,
  notStartedLogLine,
  regionFailed,
  regionScanResult,
  runRegionPool,
} from './region-run';
import { ScanObserver, jobStatusOf, type RegionListState } from './region-history';
import { AttemptSink, countAttempts } from '../utils/aws-attempt-counter';
import { REGION_DB_STEP_CONNECTIONS, REGION_DEADLINE_MS, SCAN_BUDGET_MS, SCAN_DEADLINE_MS, discoveryConcurrency } from '../config/discovery-concurrency';
import {
  SAVED_SCAN_SOURCES,
  logChecksWriteFailure,
  readConnectionChecksOrNull,
  savePolicyResult,
  saveScanSources,
  scanCompareDue,
} from '../repositories/aws-connection-checks.repository';
import { compareRolePolicies } from './connect-policy-compare';
import {
  DISCOVERY_INTERRUPTED_MESSAGE,
  DISCOVERY_LEASE_LOST_MESSAGE,
  LeaseSession,
  LeaseTiming,
  ScanAlreadyRunningError,
  ScanBusyError,
  SCAN_WAIT_CAP_MS,
  SCAN_WAIT_POLL_MS,
  isScanAlreadyRunning,
  leaseTargetFor,
  leaseTargetOf,
  onTaggedConnection,
  openScanSession,
  scanLeaseState,
  sleep,
} from './scan-session';
import {
  AwsAccountNotConnectedError,
  countEligibleAwsAccounts,
  hasEligibleAwsAccount,
  isAwsAccountAmbiguous,
  isAwsAccountNotConnected,
} from '../repositories/aws-accounts.repository';
import { readBuiltInFrameworkSettings } from '../repositories/compliance-frameworks.repository';
import { FrameworkApplicability, REGISTERED_FRAMEWORKS, resolveFrameworkApplicability } from '../utils/frameworkApplicability';
import { FRAMEWORK_EVALUATOR_VERSION } from './framework-checks';
import {
  FrameworkRun,
  failFrameworkRun,
  finishFrameworkRun,
  frameworkEvaluationStorageAvailable,
  heartbeatFrameworkRun,
  persistResourceEvaluation,
  recordReconciliationRequired,
  startFrameworkRun,
  writeBaselinePreservingFrameworkFindings,
} from '../repositories/framework-evaluations.repository';

/** One scan's framework evaluation: the runs it opened and how its resources fared. */
interface FrameworkEvaluationScan {
  /** False = frameworks are not evaluated this scan (see startFrameworkEvaluation). */
  storageAvailable: boolean;
  runs: FrameworkRun[];
  /** Resources whose evaluation was stored / could not be stored. */
  persisted: number;
  failed: number;
  /** Per framework, how many check outcomes of each state were stored. */
  stateCounts: Record<string, Record<string, number>>;
}
import { OrphanedResourceDetectorService } from './orphanedResourceDetector';
import costOptimizationService from './cost-optimization.service';
import { CostRecommendationsRepository } from '../repositories/cost-recommendations.repository';
import { CostAnalysisRunsRepository } from '../repositories/cost-analysis-runs.repository';
import { addReconcileCounts, summarizeDetectors } from './cost-analysis-outcome';
import { AccountSecurityFindingsRepository, AccountFindingCategory } from '../repositories/account-security-findings.repository';
import { securityAuditService } from './securityAudit.service';
import { auditErrorCode } from './audit-privacy';
import { PoolClient } from 'pg';
import {
  ResourceExplorerService,
  GENERIC_RESOURCE_TYPES,
  RE_RECONCILED_TYPES,
  NormalizedResourceEntry,
  SearchResult,
  isNoDefaultView,
  type ResourceExplorerOperation,
} from './resourceExplorer.service';
import { byOwner } from './aws-resource-owner';
import { ResourceReconciliationService } from './resourceReconciliation.service';
import { getBucketLifecycleStatus } from './s3-lifecycle.util';
import { estimateEBSMonthlyCost, estimateLambdaMonthlyCostFromUsage, RDS_INSTANCE_MONTHLY_USD_US_EAST_1_MYSQL_SINGLE_AZ } from '../config/aws-pricing';
import { getLambdaUsageOverWindow, LAMBDA_USAGE_WINDOW_DAYS } from './lambda-usage.util';
import { describeDynamoDBTable } from './dynamodb-table.util';
import { describeDynamoDBAutoscaling } from './dynamodb-autoscaling.util';
import { describeAuroraClusters } from './aurora-cluster.util';
import {
  DISCOVERY_WARNING_CONNECTION_CHANGED,
  DISCOVERY_WARNING_LISTING_TRUNCATED,
  DISCOVERY_WARNING_REGION_INCOMPLETE,
  DISCOVERY_WARNING_RESOURCE_EXPLORER_NO_INDEX,
  DISCOVERY_WARNING_RESOURCE_EXPLORER_NO_VIEW,
  DISCOVERY_WARNING_SCAN_BUDGET,
  DISCOVERY_WARNING_SCAN_DEADLINE,
  DISCOVERY_WARNING_MULTI_REGION_SWITCHED_OFF,
  DISCOVERY_WARNING_SCAN_LEASE_LOST,
  DISCOVERY_WARNING_TRUNCATED_INDEX,
  DiscoveryWarning,
  discoveryWarningsColumn,
  jobWarnings,
  joinDiscoveryMessage,
  splitDiscoveryMessage,
} from './discovery-warnings';
import {
  S3SecurityEvaluation,
  carryForwardUnverifiedS3Findings,
  unknownS3Evaluation,
  newS3EvaluationTally,
  addToS3EvaluationTally,
  formatS3EvaluationTally,
} from './s3-security-evaluation';
import { storedRunFailure } from './cost-run-failure';
import { publicErrorCode, publicErrorText, reportError, reportStoredStep } from './error-reference';
import { type PublicErrorCode } from '../config/public-error-messages';
import { awsErrorForLog, awsErrorLogFields, errorStackFrames } from '../utils/aws-error-log';
import { TIER_RESOURCE_TYPES } from '../config/plan-resource-types';
import { workspaceTagSql } from '../config/aws-account-scope';
import { claimUnattributed, type AccountKeySql } from '../repositories/aws-account-claim';

// The resource types each plan includes: defined in config/plan-resource-types.ts (PR-6a: the
// plan count reads them there too, without importing this service), exported here as before.
export { TIER_RESOURCE_TYPES };

/**
 * The user-safe error_message for a discovery run that failed before finishing: exactly
 * what the live answer says (PR-P2b), the code's fixed text and one reference (reportError
 * gives one error one reference). Unprefixed, so the readiness discovery gate still
 * treats it as an unrecognized failure (observability-readiness.service.ts).
 */
export function fatalDiscoveryErrorMessage(error: unknown, organizationId?: string): string {
  if (isPlatformAwsCredentialsUnavailable(error)) return PLATFORM_AWS_UNAVAILABLE_MESSAGE;
  return publicErrorText(reportError('discovery.run', error, { context: { org: organizationId } }));
}

/**
 * The job's text when not one region could be checked: the one cause every region shares,
 * or, for more than one, that no Region was checked (PR-P2b T6). `failures` holds, for each
 * region, what its steps met; `notStarted` regions ran out of the scan's time.
 */
export function allRegionsFailedMessage(failures: readonly (readonly unknown[])[], notStarted: number, organizationId: string): string {
  const errors = failures.flat();
  const causeOfFailure = (error: unknown) => (isPlatformAwsCredentialsUnavailable(error) ? 'platform' : publicErrorCode(error));
  const causes = new Set<string>(errors.map(causeOfFailure));
  if (failures.some((region) => region.length === 0)) causes.add('unknown');
  if (notStarted > 0) causes.add('aws_unavailable');
  if (causes.size === 1 && errors.length > 0) return fatalDiscoveryErrorMessage(errors[0], organizationId);
  const outOfTime = causes.size === 1 && causes.has('aws_unavailable');
  return publicErrorText(reportError('discovery.run', new ScanDeadlineError('regions'), {
    code: outOfTime ? 'aws_unavailable' : 'regions_not_checked',
    context: { org: organizationId, causes: [...causes].sort().join('+') },
  }));
}

/** A failed step's code, for the job's error text; what AWS answered goes to the server log only, redacted, under the job's reference. */
const stepCode = (jobId: string, organizationId: string, step: string, error: unknown): PublicErrorCode =>
  reportStoredStep(DISCOVERY_JOB_SURFACE, jobId, step, error, { org: organizationId });

/** stepCode for a region's inventory: only the steps whose errors reach the job's error text are logged under its reference. */
function inventoryStepCode(ctx: RegionInventory, step: string, error: unknown): PublicErrorCode {
  const reachesJob = !ctx.run || HOME_READINESS_PREFIXES.includes(`${step}: `);
  return ctx.jobId !== undefined && reachesJob ? stepCode(ctx.jobId, ctx.organizationId, step, error) : publicErrorCode(error);
}

/**
 * Told how each listing a discovery method made ended: a listing cut off at its page
 * limit (listAllPages) leaves the method's resources real but incomplete.
 */
type ListingObserver = (listing: Pick<Listing<unknown>, 'complete'>) => void;

/**
 * Runs a write step's database statements in one fenced transaction
 * (LeaseSession.fenced) on a connection it hands to `fn`: the scan's own connection
 * without the multi-region flag; with it, a connection checked out for this step
 * only and returned after it (multi-region PR 1b, review M-1: a region worker holds
 * no connection while it waits on AWS). Database statements only: every AWS call is
 * made before it (scan-lease.ts withFencedTransaction contract).
 */
type Fenced = <T>(fn: (client: PoolClient) => Promise<T>) => Promise<T>;

/** For a helper called on its own by a unit test, with no scan around it: statements run as they are, on `client`. */
const unfencedOn = (client: PoolClient): Fenced => (fn) => fn(client);

/** Resource upserts per fenced transaction (plan §5.1 F5): bounded, so no transaction holds its fence long. */
export const UPSERT_BATCH_SIZE = 200;

/** The own listings made in one region's endpoint (the rest are global: S3, CloudFront, IAM). */
type RegionalType = 'ec2' | 'ebs' | 'rds' | 'lambda' | 'load-balancer';
const REGIONAL_TYPES: RegionalType[] = ['ec2', 'ebs', 'rds', 'lambda', 'load-balancer'];
/**
 * The home region's listings whose errors a multi-region scan still writes into the
 * job's error text (R1): the types the Operational Health readiness gate checks
 * (observability-readiness.service.ts TYPE_ERROR_PREFIX).
 */
const HOME_READINESS_PREFIXES = ['EC2: ', 'RDS: '];

/** The job error segment of a failed Resource Explorer call (inventoryResourceExplorer); non-fatal since region-access PR (b). */
const RESOURCE_EXPLORER_CALL_ERROR_PREFIX = 'Resource Explorer: ';

/**
 * PR 1b, review L-4: the readiness text for a home region whose EC2 and RDS listings
 * never ran on a multi-region scan (never started: scan budget; or failed before them:
 * its fence probe, its clients). Without it the gate would read EC2 and RDS as usable
 * on an earlier scan's data. Fixed text, never an AWS message; the gate shows its own.
 */
export const HOME_REGION_NOT_LISTED = 'the home region was not listed on this scan';

/** Each regional listing's log label and error prefix (the job's error text, unchanged from before PR 1). */
const REGIONAL_LISTINGS: Record<RegionalType, { label: string; prefix: string }> = {
  ec2: { label: 'EC2 instances', prefix: 'EC2' },
  ebs: { label: 'EBS volumes', prefix: 'EBS' },
  rds: { label: 'RDS databases', prefix: 'RDS' },
  lambda: { label: 'Lambda functions', prefix: 'Lambda' },
  'load-balancer': { label: 'Load Balancers', prefix: 'Load Balancer' },
};

/**
 * PR-6a (D1): a region's complete DescribeVpcs (is-default) answer: the ids of its default
 * VPCs and when it was read. Only a complete answer is ever one (defaultVpcProof).
 */
export interface DefaultVpcProof {
  defaultIds: ReadonlySet<string>;
  checkedAt: string;
}

/** metadata.is_default_source of a VPC row's default-VPC proof. */
export const DEFAULT_VPC_PROOF_SOURCE = 'ec2:DescribeVpcs';

/**
 * One region's inventory (multi-region PR 1): what its listings, Resource Explorer
 * search and reconciles need, and where their results go. The scan without the
 * multi-region flag uses one, for the home region, with the scan's own connection
 * and the job's own error list; a multi-region scan uses one per region, each with
 * a connection per database step only (PR 1b, M-1), its RegionRun (deadline,
 * breaker, counts) and its own error list (a region's failure is the region's, never
 * the job's: MR-D6).
 */
interface RegionInventory {
  organizationId: string;
  region: string;
  clients: AWSClients;
  /**
   * Every database statement of the region's inventory runs through this, on the
   * connection it hands over (Fenced). No other connection is held: a multi-region
   * region worker holds none while it waits on AWS (review M-1).
   */
  fenced: Fenced;
  scan: LeaseSession;
  connection: string;
  /** The AWS account this scan runs in: only what AWS says is this account's is stored (aws-resource-owner.ts). */
  awsAccountId: string;
  tier: SubscriptionTier;
  allowedTypes: ResourceType[];
  totals: { created: number; updated: number };
  errors: string[];
  warnings: DiscoveryWarning[];
  outcomes: Record<RegionalType, RegionSourceOutcome>;
  /** EC2, RDS, Lambda and load-balancer ARNs this region's own listings returned (the presence union, M4 Q6). */
  ownListedArns: Set<string>;
  ebsArnsFound: Set<string>;
  checkBackupEvidence: (resourceArn: string) => Promise<BackupEvidenceResult>;
  /** Set in a multi-region scan only. */
  run?: RegionRun;
  /** The scan's job, for the home region only: the one region whose errors reach the job's error text. */
  jobId?: string;
}

/** How one region of a multi-region scan ended. */
interface RegionScanRecord {
  region: string;
  result: HomeRegionScanResult | null;
  outcomes: RegionSourceOutcome[];
  /** What its steps met (RegionRun.failures), for the job's text when every region failed. */
  failures: readonly unknown[];
}

/** The security groups the regions of a multi-region scan read, each in its own run (PR 1b, M-4). */
interface RegionalSecurity {
  /** The home region's security groups were read completely (only this reaches the job). */
  homeNetworkingComplete: boolean;
  active: number;
  resolved: number;
}

/**
 * Scans of this process that opened their job row and have not ended (multi-region
 * PR-3, D13 evidence in the scan summary). A process-wide gauge, never an attribution.
 */
let scansInProgress = 0;

/**
 * Multi-region PR-3 (review L-5): runs one measurement step of a scan (the scan observer).
 * Measurement never changes the scan: a throw is logged by the error's name only and
 * swallowed, so the heartbeat still stops, the lease is still released, and the scan's own
 * result or original error stands.
 */
function measureScan(organizationId: string, step: string, fn: () => void): void {
  try {
    fn();
  } catch (error: unknown) {
    console.warn(
      `⚠️  [Discovery] scan_measurement_failed: org ${organizationId} ${step} (${error instanceof Error ? error.name : 'unknown error'}); the scan is unchanged`
    );
  }
}

/**
 * Multi-region PR-3 (founder Q1 revert): the scan's AWS account could not be attributed
 * to its job row (not twelve digits). Thrown inside the job-opening fenced transaction,
 * so no job row is committed. A fixed message: never the value itself.
 */
export class DiscoveryJobAttributionError extends Error {
  constructor() {
    super('discovery job account attribution failed');
    this.name = 'DiscoveryJobAttributionError';
  }
}

/** Region pool, deadlines and clock of a multi-region scan; tests shorten them. */
export interface MultiRegionTiming {
  regionPool: number;
  regionDeadlineMs: number;
  scanBudgetMs: number;
  /** The whole scan's deadline, from the lease's acquisition (PR 1b, M-2). */
  scanDeadlineMs: number;
  now: () => number;
}

function regionalOutcomes(): Record<RegionalType, RegionSourceOutcome> {
  return Object.fromEntries(REGIONAL_TYPES.map((type) => [type, { source: type, status: 'skipped_tier' }])) as Record<RegionalType, RegionSourceOutcome>;
}

/**
 * A lost lease, or a second eligible AWS account seen by a fence, stops the scan:
 * a step's own catch passes it on instead of recording it as that step's error.
 */
function abortIfLeaseLost(error: unknown): void {
  if (isLeaseLost(error) || isAwsAccountAmbiguous(error)) throw error;
}

export class AWSResourceDiscoveryService {
  private resourceExplorer = new ResourceExplorerService();
  private reconciliation = new ResourceReconciliationService();
  // How the per-bucket, per-instance, per-volume and per-region AWS calls are made:
  // bounded concurrency, a time limit per call, throttled calls retried with backoff.
  private callPolicy: AwsCallPolicy = DEFAULT_AWS_CALL_POLICY;
  // How the scan lease is renewed and how a manual Sync waits for a running scan
  // (scan-session.ts). The defaults are production's; tests shorten them.
  private leaseTiming: LeaseTiming = {};
  // A multi-region scan's region pool, deadlines and clock (config/discovery-concurrency.ts).
  // The defaults are production's; tests shorten them.
  private multiRegionTiming: MultiRegionTiming = {
    regionPool: discoveryConcurrency().regionPool,
    regionDeadlineMs: REGION_DEADLINE_MS,
    scanBudgetMs: SCAN_BUDGET_MS,
    scanDeadlineMs: SCAN_DEADLINE_MS,
    now: Date.now,
  };

  constructor(private pool: Pool) {}

  /**
   * The clients discovery makes its calls with: every client, the regional ones
   * included, with each call under callPolicy (a time limit, and retries with
   * backoff when throttled). Regional clients are built once per region and reused.
   */
  private applyCallPolicy(clients: AWSClients): AWSClients {
    return withCallPolicyOnClients(clients, this.callPolicy);
  }

  /** Marks `outcome` truncated when a listing of its source stopped at its page limit. */
  private observeListing(outcome: SourceOutcome): ListingObserver {
    return (listing) => {
      if (!listing.complete) outcome.status = 'truncated';
    };
  }

  /**
   * Whether this organization's scans cover every enabled region (multi-region PR 1), as
   * the one resolver says (multi-region-switch.repository.ts, default-on PR-1): the platform
   * switch AND the workspace's own row AND, per MA-D19, the scan's account. OFF unless all
   * of them turn it on. A setting that cannot be read is OFF (logged once, the line as
   * before): the scan then runs exactly as it did before PR 1.
   */
  private async multiRegionEnabled(client: PoolClient, organizationId: string, scanContext: ScanContext): Promise<boolean> {
    const setting = await resolveMultiRegionDiscovery(client, organizationId, { awsAccountRowId: scanContext.awsAccountRowId }, {
      logLabel: '⚠️  [Discovery]',
      logSuffix: '; the home region is scanned as before',
    });
    return setting.effective;
  }

  /**
   * The regions a multi-region scan scans, home first, then the others by name: the
   * enabled regions of the account's latest stored region list
   * (listScanRegions; never a static list, never a region the account has not
   * enabled). No stored list, or one that cannot be read: the home region only
   * (Step 1 R-D1), logged once.
   */
  private async regionsToScan(client: PoolClient, scanContext: ScanContext, onList?: (state: RegionListState) => void): Promise<string[]> {
    const home = scanContext.region;
    let listed: string[] = [];
    let unreadable = false;
    try {
      listed = await listScanRegions(client, scanContext.organizationId, scanContext.awsAccountId);
    } catch (error: unknown) {
      unreadable = true;
      console.warn(
        `⚠️  [Discovery] region_list_unreadable: org ${scanContext.organizationId} (${error instanceof Error ? error.name : 'unknown error'}); scanning the home region only`
      );
    }
    if (listed.length === 0) {
      console.warn(`⚠️  [Discovery] region_list_unknown: org ${scanContext.organizationId} has no stored region list; scanning the home region only`);
    }
    // Multi-region PR-3: where the list came from (the scan's history says it).
    onList?.(unreadable ? 'unreadable' : listed.length === 0 ? 'unknown' : 'stored');
    return [home, ...listed.filter((region) => region !== home)];
  }

  /**
   * Runs the regional listings of `types` in that order for `ctx`'s region. A type
   * the organization's tier does not include is skipped, and logged and added to
   * `skippedTypes` when it is given (once per scan, not once per region).
   */
  private async listRegionTypes(ctx: RegionInventory, types: readonly RegionalType[], skippedTypes: string[] | null): Promise<void> {
    for (const type of types) {
      if (!this.isResourceTypeAllowed(type, ctx.allowedTypes)) {
        if (skippedTypes) {
          console.log(`⏭️  [Discovery] Skipping ${REGIONAL_LISTINGS[type].label} (not available in ${ctx.tier} tier)`);
          skippedTypes.push(type);
        }
        continue;
      }
      await this.runRegionalListing(ctx, type);
    }
  }

  /**
   * One regional listing: list, then upsert what it read in fenced batches. A failed
   * listing is recorded on its source outcome and in `ctx.errors`; a lost lease or an
   * ambiguous account stops the scan. In a multi-region scan the region's deadline is
   * checked before the listing and again before its upsert (a listing that ran past
   * it stores nothing), and a failure is classified with its reason code
   * (region-run.ts) and logged by error name only.
   */
  private async runRegionalListing(ctx: RegionInventory, type: RegionalType): Promise<void> {
    const { label, prefix } = REGIONAL_LISTINGS[type];
    const { fenced } = ctx;
    const outcome = ctx.outcomes[type];
    console.log(`🔎 [Discovery] Discovering ${label}...`);
    try {
      ctx.scan.checkpoint();
      ctx.run?.checkDeadline();
      if (ctx.run) ctx.run.listings++;
      outcome.status = 'complete';
      const resources = await this.listRegional(ctx, type, this.observeListing(outcome));
      ctx.run?.checkDeadline();
      const listed = type === 'ebs' ? ctx.ebsArnsFound : ctx.ownListedArns;
      for (const resource of resources) listed.add(resource.resource_arn);
      await this.upsertFenced(fenced, ctx.organizationId, resources, (r) => r.resource_arn, (resource, client, key) => this.upsertResource(client, resource, key), ctx.totals, ctx.run);
      console.log(`✅ [Discovery] Found ${resources.length} ${label}`);
    } catch (error: any) {
      abortIfLeaseLost(error);
      if (ctx.run) {
        ctx.run.failures.push(error);
        const failure = classifyRegionFailure(error);
        outcome.status = failure.status;
        outcome.reason = failure.reason;
        console.error(`❌ [Discovery] ${prefix} discovery failed in ${ctx.region} (${failure.reason}, ${error?.name ?? 'Error'})`);
      } else {
        outcome.status = failedSourceStatus(error);
        console.error(`❌ [Discovery] ${prefix} discovery failed:`, awsErrorForLog(error));
      }
      ctx.errors.push(`${prefix}: ${inventoryStepCode(ctx, prefix, error)}`);
    }
  }

  private listRegional(ctx: RegionInventory, type: RegionalType, observe: ListingObserver): Promise<CreateAWSResourceInput[]> {
    const { clients, organizationId, region } = ctx;
    // A multi-region scan's per-resource work follows the region's throttle breaker.
    const concurrency = ctx.run?.concurrency;
    switch (type) {
      case 'ec2':
        return this.discoverEC2Instances(organizationId, clients.ec2!, region, clients.accountId, ctx.checkBackupEvidence, observe, concurrency);
      case 'ebs':
        return this.discoverEBSVolumes(organizationId, clients.ec2!, region, clients.accountId, ctx.checkBackupEvidence, observe, concurrency);
      case 'rds':
        return this.discoverRDSDatabases(organizationId, clients.rds!, region, observe);
      case 'lambda':
        return this.discoverLambdaFunctions(organizationId, clients.lambda, clients.cloudWatch, region, observe, ctx.connection);
      case 'load-balancer':
        return this.discoverLoadBalancers(organizationId, clients.elb, region, observe);
    }
  }

  /**
   * Generic resource inventory via AWS Resource Explorer (Phase 2B), in `ctx`'s
   * region: replaces the old Describe*-based discovery for every type that isn't
   * deep-monitored and doesn't have its own dedicated discovery (ecs, vpc, eks,
   * dynamodb, api-gateway, elasticache, aurora, sqs, sns). S3 and CloudFront are
   * deliberately excluded -- see their own discovery blocks. A single Search call both
   * populates these generic rows AND supplies the presence signal that reconciliation
   * uses to conservatively terminate stale rows for every type it's a valid signal for
   * (RE_RECONCILED_TYPES) -- see resourceReconciliation.service.ts for why a failed
   * Search must never advance any resource's missing_scan_count.
   *
   * Multi-region PR 1, with the flag on and off (founder decision Nov 14):
   *   - GetIndex first (A5). No active index: no Search (a Search could create an
   *     index in the customer's account), the warning resource_explorer_no_index, and
   *     no Resource Explorer outcome (the source is not counted in the region's
   *     status). A failed GetIndex fails the source as a failed Search does.
   *   - Region-access PR 1: then GetDefaultView. No default view: no Search, the
   *     warning resource_explorer_no_view and no outcome, exactly as the Search 401
   *     (review M-3). A default view: Search WITH its ViewArn, so a 403 is a real
   *     refusal. A failed GetDefaultView fails the source as a failed Search does
   *     (never "no view"). A failure records which call failed (outcome.diagnostic).
   *   - Only the region's own results are kept (A4, ResourceExplorerService.normalize),
   *     so they are reconciled in their own region, and only when that region's
   *     search was complete.
   *
   * Returns the source's outcome (null: not searched, no index), how many
   * resources its reconcile terminated, and the Resource Explorer warning it recorded
   * for this region, if any (multi-region PR 2, RR-M2: the region's own code).
   */
  private async inventoryResourceExplorer(
    ctx: RegionInventory,
    allowedGenericTypes: ResourceType[]
  ): Promise<{ outcome: RegionSourceOutcome | null; terminated: number; warning?: DiscoveryWarning }> {
    const { clients, fenced, organizationId, region } = ctx;
    let terminated = 0;
    console.log(`🔎 [Discovery] Searching AWS Resource Explorer for generic inventory + reconciliation...`);
    ctx.scan.checkpoint();
    ctx.run?.checkDeadline();
    if (ctx.run) ctx.run.listings++;

    const index = await this.resourceExplorer.indexState(clients.resourceExplorer);
    if (index.state === 'not_indexed') {
      console.warn(
        `⚠️  [Discovery] Resource Explorer has no active index in ${region}: no search was made there and nothing was created; ` +
          `the generic types were not listed or reconciled in this region`
      );
      ctx.warnings.push(DISCOVERY_WARNING_RESOURCE_EXPLORER_NO_INDEX);
      return { outcome: null, terminated, warning: DISCOVERY_WARNING_RESOURCE_EXPLORER_NO_INDEX };
    }
    // Region-access PR 1: an index, then the region's default view (GetDefaultView), and
    // a Search only WITH that view's ARN. A region with no default view is the existing
    // "no default view" state (no Search, no outcome, the region not denied); a failed
    // GetIndex or GetDefaultView fails the source as a failed Search does.
    const view = index.state === 'indexed' ? await this.resourceExplorer.defaultView(clients.resourceExplorer) : null;
    if (view?.state === 'no_view') {
      console.warn(
        `⚠️  [Discovery] Resource Explorer in ${region} has an index but no default view: no search was made there and nothing was created; ` +
          `the generic types were not listed or reconciled in this region`
      );
      ctx.warnings.push(DISCOVERY_WARNING_RESOURCE_EXPLORER_NO_VIEW);
      return { outcome: null, terminated, warning: DISCOVERY_WARNING_RESOURCE_EXPLORER_NO_VIEW };
    }
    const failedCall: { operation: ResourceExplorerOperation; error: unknown; status: SourceStatus } | null =
      index.state === 'failed'
        ? { operation: 'GetIndex', error: index.error, status: index.status }
        : view?.state === 'failed'
          ? { operation: 'GetDefaultView', error: view.error, status: view.status }
          : null;
    // Here the index is usable and the view known (every other case returned or failed above).
    const viewArn = view?.state === 'view' ? view.viewArn : null;
    const searchResult: SearchResult =
      failedCall
        ? {
            success: false,
            error: (failedCall.error as { message?: string } | undefined)?.message || 'Unknown Resource Explorer error',
            status: failedCall.status,
            cause: failedCall.error,
          }
        : viewArn
          ? await this.resourceExplorer.search(clients.resourceExplorer, region, viewArn)
          : { success: false, error: 'No Resource Explorer view to search', status: 'failed' };
    if (!searchResult.success && !failedCall && isNoDefaultView(searchResult.cause)) {
      // Review M-3: an index, but no default view the role can use (Search 401). Treated
      // as not indexed, with its own warning: no Resource Explorer outcome, no reconcile.
      console.warn(
        `⚠️  [Discovery] Resource Explorer in ${region} has no default view the role can use (Search refused, 401): ` +
          `the generic types were not listed or reconciled in this region`
      );
      ctx.warnings.push(DISCOVERY_WARNING_RESOURCE_EXPLORER_NO_VIEW);
      return { outcome: null, terminated, warning: DISCOVERY_WARNING_RESOURCE_EXPLORER_NO_VIEW };
    }
    // How the search fared, for the region's scan status only (M5b). Nothing below
    // reads it: the reconcile still follows searchResult.
    const outcome: RegionSourceOutcome = {
      source: RESOURCE_EXPLORER_SOURCE,
      // An AccessDenied is 'denied' (AWS connect PR D1, refused sources); any other failure 'failed'.
      status: !searchResult.success ? searchResult.status ?? 'failed' : searchResult.complete ? 'complete' : 'truncated',
    };
    if (!searchResult.success) {
      // Region-access PR 1 (c): which call failed, by source, operation and AWS error name only.
      outcome.diagnostic = sourceDiagnostic(RESOURCE_EXPLORER_SOURCE, failedCall?.operation ?? 'Search', searchResult.cause);
      // Region-access PR (b): the failed AWS call itself (GetIndex, GetDefaultView or
      // Search), which makes this failure optional for the region's status
      // (region-scan-status.ts) and names the refused call in the scan's saved sources.
      if (searchResult.cause !== undefined) outcome.operation = failedCall?.operation ?? 'Search';
      const failure = classifyRegionFailure(searchResult.cause);
      if (ctx.run) {
        outcome.status = failure.status;
        outcome.reason = failure.reason;
      } else {
        // Without the flag the source's status stays as it always was (failedSourceStatus,
        // what the scan's saved sources record); only the reason code is added, so the
        // home region's Resource Explorer code tells a throttle from another failure.
        outcome.reason = failure.reason;
      }
    }

    if (searchResult.success) {
      // M8 V1-B (D2, D3): another account's results leave both lists; a result with no
      // named owner stays present, and is stored only while the workspace has one account.
      const owned = byOwner(searchResult.resources, region, ctx.awsAccountId);
      const singleAccount = owned.unknown.length > 0 && (await this.hasOneAwsAccount(ctx));
      const { allArns } = this.resourceExplorer.normalize([...owned.own, ...owned.unknown], region);
      const { genericEntries } = this.resourceExplorer.normalize(singleAccount ? [...owned.own, ...owned.unknown] : owned.own, region);
      const { counts } = owned;
      console.log(
        `[Discovery] Resource Explorer owners org=${organizationId} region=${region}: returned=${counts.returned} kept=${counts.returned - counts.foreign} ` +
          `own=${counts.own} foreign=${counts.foreign} owner_from_arn=${counts.ownerFromArn} unknown=${counts.unknown} conflicting=${counts.conflicting} ` +
          `single_account_fallback=${singleAccount ? counts.unknown : 0} unknown_not_stored=${singleAccount ? 0 : counts.unknown}`
      );
      const allowedEntries = genericEntries.filter((e) => allowedGenericTypes.includes(e.resourceType));
      // PR-6a (D1, FD-3): which of the region's listed VPCs are its default VPC, asked of EC2
      // once, only when the search listed a VPC the plan includes (never on Free, never in a
      // region with none). Written only on success; a failure writes nothing.
      const defaultVpcs = allowedEntries.some((e) => e.resourceType === 'vpc') ? await this.defaultVpcProof(ctx) : null;

      try {
        await this.upsertFenced(fenced, organizationId, allowedEntries, (e) => e.arn, (entry, client, key) => this.upsertGenericResource(client, organizationId, entry, defaultVpcs, key), ctx.totals, ctx.run);
        console.log(`✅ [Discovery] Found ${allowedEntries.length} generic resources via Resource Explorer (${allArns.size} of this account indexed in ${region})`);
      } catch (error: any) {
        abortIfLeaseLost(error);
        // What the search read was not stored: the region was not inventoried
        // (m5-plan.md §13, Q-E). The status only; the job and the reconcile are unchanged.
        outcome.status = 'failed';
        if (ctx.run) {
          ctx.run.failures.push(error);
          outcome.reason = classifyRegionFailure(error).reason;
        }
        console.error(`❌ [Discovery] Resource Explorer generic upsert failed:`, ctx.run ? error?.name : awsErrorForLog(error));
        ctx.errors.push(`Resource Explorer inventory: ${inventoryStepCode(ctx, 'Resource Explorer inventory', error)}`);
      }

      try {
        const dynamoDbEntries = allowedEntries.filter((e) => e.resourceType === 'dynamodb');
        if (dynamoDbEntries.length > 0) {
          const enrichedCount = await this.enrichDynamoDBTables(organizationId, null, clients, dynamoDbEntries, fenced);
          console.log(`✅ [Discovery] Enriched ${enrichedCount} of ${dynamoDbEntries.length} DynamoDB table(s) with real configuration`);
        }
      } catch (error: any) {
        abortIfLeaseLost(error);
        console.error(`❌ [Discovery] DynamoDB enrichment failed:`, awsErrorForLog(error));
        ctx.errors.push(`DynamoDB enrichment: ${inventoryStepCode(ctx, 'DynamoDB enrichment', error)}`);
      }

      try {
        const auroraEntries = allowedEntries.filter((e) => e.resourceType === 'aurora');
        if (auroraEntries.length > 0) {
          const { confirmed, reclassified } = await this.enrichAuroraClusters(organizationId, null, clients.rds!, auroraEntries, fenced);
          console.log(`✅ [Discovery] Confirmed ${confirmed} Aurora cluster(s), reclassified ${reclassified} non-Aurora DB cluster(s) out of 'aurora'`);
        }
      } catch (error: any) {
        abortIfLeaseLost(error);
        console.error(`❌ [Discovery] Aurora cluster enrichment failed:`, awsErrorForLog(error));
        ctx.errors.push(`Aurora cluster enrichment: ${inventoryStepCode(ctx, 'Aurora cluster enrichment', error)}`);
      }

      if (!searchResult.complete) {
        // The search may have been cut off (see SearchResult): the resources it did return
        // are real and were upserted above, but a resource missing from it may simply be
        // past the cut-off. No row's missing_scan_count moves this cycle. A large account
        // always lands here, so it is a warning, not a failure: the inventory still refreshed.
        console.warn(
          `⚠️  [Discovery] Resource Explorer search may be truncated (${searchResult.resources.length} results), reconciliation skipped`
        );
        ctx.warnings.push(DISCOVERY_WARNING_TRUNCATED_INDEX);
      } else if (ctx.run?.deadlineHit) {
        // The region ran past its deadline (A2): nothing in it is reconciled.
        console.warn(`⚠️  [Discovery] ${region} ran past its deadline; Resource Explorer reconciliation skipped`);
      } else {
        try {
          const presentArns = new Set([...allArns, ...ctx.ownListedArns]);
          // F1: reset and increment in one fenced transaction.
          const reconciliation = await fenced((client) =>
            this.reconciliation.reconcile(client, organizationId, region, presentArns, RE_RECONCILED_TYPES)
          );
          console.log(
            `✅ [Discovery] Reconciliation complete (${reconciliation.resetCount} confirmed present, ` +
            `${reconciliation.incrementedCount} absent this scan, ${reconciliation.terminatedArns.length} newly terminated)`
          );
          terminated += reconciliation.terminatedArns.length;
        } catch (error: any) {
          abortIfLeaseLost(error);
          console.error(`❌ [Discovery] Reconciliation failed:`, ctx.run ? error?.name : awsErrorForLog(error));
          ctx.errors.push(`Reconciliation: ${inventoryStepCode(ctx, 'Reconciliation', error)}`);
        }
      }
    } else {
      // GetIndex or Search failed (throttling, permission error, etc.) -- this is "no data
      // this cycle", not "everything is gone". Skip both the generic upsert and
      // reconciliation entirely; every aws_resources row keeps its last-known-good state.
      // In a region run: the reason code and the failed call (source, operation and AWS
      // error name: GetIndex, GetDefaultView or Search), never AWS text (region-access PR 1).
      console.error(
        `❌ [Discovery] Resource Explorer search failed, skipping generic inventory + reconciliation:`,
        ctx.run ? `${region} (${outcome.reason}, ${outcome.diagnostic})` : awsErrorForLog(searchResult.cause)
      );
      if (outcome.operation && outcome.reason === REGION_CODE_THROTTLED) {
        // Region-access PR (b), B5: a throttle is never a refusal; said once, by call name only.
        console.warn(
          `⚠️  [Discovery] resource_explorer_throttled: ${region} (${outcome.operation}): AWS throttled Resource Explorer after the call policy's retries; ` +
            `the generic types were not listed or reconciled in this region this scan; not an access refusal`
        );
      }
      // Without the flag this is the job's error text (internal: the jobs API returns only
      // a fixed sentence for it, discovery-job-messages.ts). Region-access PR (b): it no
      // longer fails the job (runDiscovery's discoveryFailed); the job's warning says it.
      ctx.errors.push(`Resource Explorer: ${inventoryStepCode(ctx, 'Resource Explorer', searchResult.cause)}`);
    }
    return { outcome, terminated };
  }

  /**
   * Region-access PR (b): the job warning of a region's optional Resource Explorer
   * failure (region-scan-status.ts optionalResourceExplorerFailure), its code by cause;
   * nothing when Resource Explorer did not fail or a core listing failed too (the core
   * failure is the region's, as before).
   */
  private recordResourceExplorerWarning(warnings: DiscoveryWarning[], outcomes: readonly RegionSourceOutcome[], sources: readonly string[]): void {
    const optional = optionalResourceExplorerFailure(outcomes, sources);
    if (optional) warnings.push(resourceExplorerFailureCode(optional.outcome));
  }

  /**
   * EBS volumes' own reconcile() in `ctx`'s region (F4), only when the region's EBS
   * listing was complete, and in a multi-region scan only when the region did not run
   * past its deadline. Returns how many it terminated.
   */
  private async reconcileEbs(ctx: RegionInventory): Promise<number> {
    if (!authorizesCleanup(ctx.outcomes.ebs) || ctx.run?.deadlineHit) return 0;
    const { fenced } = ctx;
    try {
      // F4.
      const ebsReconciliation = await fenced((client) =>
        this.reconciliation.reconcile(client, ctx.organizationId, ctx.region, ctx.ebsArnsFound, ['ebs'])
      );
      console.log(
        `✅ [Discovery] EBS reconciliation complete (${ebsReconciliation.resetCount} confirmed present, ` +
        `${ebsReconciliation.incrementedCount} absent this scan, ${ebsReconciliation.terminatedArns.length} newly terminated)`
      );
      return ebsReconciliation.terminatedArns.length;
    } catch (error: any) {
      abortIfLeaseLost(error);
      console.error(`❌ [Discovery] EBS reconciliation failed:`, ctx.run ? error?.name : awsErrorForLog(error));
      ctx.errors.push(`EBS reconciliation: ${inventoryStepCode(ctx, 'EBS reconciliation', error)}`);
      return 0;
    }
  }

  /**
   * The regional part of a multi-region scan (MR-D1): every region in `regions` (home
   * first) through a bounded pool (A1), each with its own deadline, throttle breaker
   * and error list. A region holds no database connection while it waits on AWS
   * (PR 1b, M-1): each database step checks one out and returns it.
   *
   * Per region: a fence probe at its boundary (A6: a lost lease or a changed AWS
   * connection stops the scan before the region starts); its five own listings; its
   * Resource Explorer search (GetIndex-gated, its own results only); its Resource
   * Explorer and EBS reconciles, unless it ran past its deadline; then its status,
   * written once (recordRegionScanStatus) and one structured log line (A7).
   *
   * Once the scan budget has run out no region is started: every region not yet
   * started gets status timed_out with code scan_budget (A2), nothing in it is listed
   * or reconciled, and its earlier resources stay as they were.
   */
  private async scanRegions(args: {
    client: PoolClient;
    scan: LeaseSession;
    scanContext: ScanContext;
    jobId: string;
    organizationId: string;
    tier: SubscriptionTier;
    allowedTypes: ResourceType[];
    allowedGenericTypes: ResourceType[];
    regions: string[];
    totals: { created: number; updated: number };
    warnings: DiscoveryWarning[];
    scanStartedAt: number;
    scanDeadline: ScanDeadline;
    /** Multi-region PR-3: the scan's measurement (none: nothing is measured). */
    observer?: ScanObserver;
  }): Promise<{
    records: RegionScanRecord[];
    notStarted: string[];
    terminated: number;
    homeReadinessErrors: string[];
    security: RegionalSecurity;
    /** The home region's log line, written after the cost pass with its counts (PR 1b). */
    homeLogLine?: (costPass: CostPassCounts) => string;
  }> {
    const { scan, scanContext, organizationId, jobId } = args;
    const timing = this.multiRegionTiming;
    const records: RegionScanRecord[] = [];
    const notStarted: string[] = [];
    let terminated = 0;
    // R1 (founder decision Nov 14): the home region's own EC2 and RDS listing errors,
    // for the job's error text, which the Operational Health readiness gate reads.
    let homeReadinessErrors: string[] = [];
    // L-4: whether the home region's own listings ran at all.
    let homeListed = false;
    // Review M-4: the security groups of every region started, each read in its own run.
    // Only the home region's completeness reaches the job (compliance_scan_completed).
    const security: RegionalSecurity = { homeNetworkingComplete: false, active: 0, resolved: 0 };
    let homeLogLine: ((costPass: CostPassCounts) => string) | undefined;

    // Review M-1: a region worker holds no database connection. Each of its database
    // steps checks one out for that step only (regionDbStep), at most
    // REGION_DB_STEP_CONNECTIONS of this scan's steps at a time, and returns it before
    // the region's next AWS call. Ambient pool.query() calls stay on the scan's own
    // connection (discoverAllResources' requestContext), which is idle meanwhile.
    const steps = new StepLimiter(REGION_DB_STEP_CONNECTIONS);
    const onStepConnection = <T>(region: string, fn: (client: PoolClient) => Promise<T>): Promise<T> =>
      steps.run(() => this.regionDbStep(organizationId, region, fn));

    // Review L-3: everything a region's run calls logs AWS error names only and no
    // resource names (region-log-context.ts).
    // Multi-region PR-3: each region's AWS attempts are counted in its own sink.
    const scanOneRegion = (region: string) =>
      inRegionLogContext(region, () => (args.observer ? args.observer.inRegion(region, () => scanRegion(region)) : scanRegion(region)));
    const scanRegion = async (region: string) => {
      scan.checkpoint();
      args.observer?.markStarted(region);
      // A6: the fence probe at the region boundary. A lost lease or a changed AWS
      // connection stops the scan; any other failure (e.g. no pool connection within
      // its timeout) is this region's failure (code error), never the job's.
      // PR 2: in the same fenced transaction, the region is added to the job's regions
      // (the regions this scan has started), so the coverage API can tell a region
      // running from one still waiting. Nothing else is written.
      let probeFailure: unknown;
      try {
        await onStepConnection(region, (client) =>
          scan.fenced(client, async () => {
            await client.query(
              `UPDATE resource_discovery_jobs SET regions = array_append(regions, $1::varchar)
                WHERE id = $2 AND organization_id = $3 AND NOT ($1::varchar = ANY(COALESCE(regions, '{}')))`,
              [region, jobId, organizationId]
            );
          })
        );
      } catch (error: unknown) {
        abortIfLeaseLost(error);
        probeFailure = error;
      }
      // A region never runs past the whole scan's deadline (PR 1b, M-2).
      const deadlineMs = Math.min(timing.regionDeadlineMs, args.scanDeadline.remainingMs());
      const run = new RegionRun(region, { deadlineMs, resourcePool: this.callPolicy.concurrency, now: timing.now });
      let result: HomeRegionScanResult | null;
      let outcomes: RegionSourceOutcome[] = [];
      try {
        if (probeFailure !== undefined) throw probeFailure;
        const clients = withCallPolicyOnClients(scanContext.clientsFor(region), run.policy(this.callPolicy));
        const ctx: RegionInventory = {
          organizationId,
          region,
          clients,
          fenced: (fn) => {
            scan.checkpoint();
            return onStepConnection(region, (client) => scan.fenced(client, () => fn(client)));
          },
          scan,
          connection: scanContext.connectionIdentity,
          awsAccountId: scanContext.awsAccountId,
          tier: args.tier,
          allowedTypes: args.allowedTypes,
          totals: args.totals,
          errors: [],
          warnings: args.warnings,
          outcomes: regionalOutcomes(),
          ownListedArns: new Set<string>(),
          ebsArnsFound: new Set<string>(),
          checkBackupEvidence: createAwsBackupEvidenceCache(clients.backup!),
          run,
          jobId: region === scanContext.region ? jobId : undefined,
        };
        await this.listRegionTypes(ctx, REGIONAL_TYPES, null);
        if (region === scanContext.region) {
          homeReadinessErrors = ctx.errors.filter((message) => HOME_READINESS_PREFIXES.some((prefix) => message.startsWith(prefix)));
          homeListed = true;
        }
        let explorerOutcome: RegionSourceOutcome | null = null;
        let explorerWarning: DiscoveryWarning | undefined;
        try {
          const explored = await this.inventoryResourceExplorer(ctx, args.allowedGenericTypes);
          explorerOutcome = explored.outcome;
          explorerWarning = explored.warning;
          terminated += explored.terminated;
        } catch (error: unknown) {
          // The deadline passed before the search started: the region's status says so.
          if (!isRegionDeadline(error)) throw error;
        }
        // Awaited first, then added (review L-1): `terminated += await ...` reads the
        // total before the await and would lose another region's additions made meanwhile.
        const ebsTerminated = await this.reconcileEbs(ctx);
        terminated += ebsTerminated;
        const home = region === scanContext.region;
        const groups = await this.scanRegionSecurityGroups(ctx, home, (step) => steps.run(step));
        security.active += groups.active;
        security.resolved += groups.resolved;
        if (home) security.homeNetworkingComplete = groups.outcome.status === 'complete';
        // A non-home region's security-group listing counts in its status (M-4); the
        // home region's does not (M5b): its failure is the job's, as before.
        outcomes = [
          ...REGIONAL_TYPES.map((type) => ctx.outcomes[type]),
          ...(explorerOutcome ? [explorerOutcome] : []),
          ...(home ? [] : [groups.outcome]),
        ];
        if (outcomes.some((o) => o.status === 'truncated' && o.source !== RESOURCE_EXPLORER_SOURCE)) {
          args.warnings.push(DISCOVERY_WARNING_LISTING_TRUNCATED);
        }
        result = regionScanResult(outcomes, run.deadlineHit, home ? HOME_REGION_SOURCES : NON_HOME_REGION_SOURCES);
        // Region-access PR (b): an optional Resource Explorer failure is the job's warning
        // (its code), whatever code the region keeps (a cut-off core listing's wins, Q2).
        if (!run.deadlineHit) this.recordResourceExplorerWarning(args.warnings, outcomes, home ? HOME_REGION_SOURCES : NON_HOME_REGION_SOURCES);
        // RR-M2 (PR 2): the Resource Explorer warning is this region's. A region whose own
        // result is ok records it as its code, so the coverage API names the region it came
        // from. Any other result keeps its own code (the one column holds one code); the
        // API then says the warnings' regions may be incomplete (region_warnings_complete).
        if (explorerWarning && result?.status === 'ok' && result.errorCode === null) {
          result = { status: 'ok', errorCode: explorerWarning };
        }
      } catch (error: unknown) {
        abortIfLeaseLost(error);
        // Anything else that escaped the region's own steps is the region's failure only.
        console.error(`❌ [Discovery] Region ${region} could not be scanned (${error instanceof Error ? error.name : 'unknown error'})`);
        run.failures.push(error);
        result = run.deadlineHit ? regionScanResult([], true) : { status: 'failed', errorCode: classifyRegionFailure(error).reason };
      } finally {
        run.stop();
      }
      run.statusRecorded = await this.recordRegionStatus((fn) => onStepConnection(region, fn), scan, jobId, region, organizationId, result);
      // Multi-region PR-3: the region's bucket and counts, and the keys its line adds.
      args.observer?.record(region, result, run.counts());
      const extra = args.observer?.regionLineExtras(region);
      // The home region's line waits for the cost pass (PR 1b): its counts are the home region's too.
      if (region === scanContext.region) homeLogLine = (costPass) => run.logLine(organizationId, result, costPass, extra);
      else console.log(run.logLine(organizationId, result, NO_COST_PASS_CALLS, extra));
      // A region that ran out of time failed for that, whatever else its steps met.
      records.push({ region, result, outcomes, failures: run.deadlineHit ? [new RegionDeadlineError(region)] : run.failures });
    };

    args.observer?.regionsStarted();
    try {
      await runRegionPool(
        args.regions,
        timing.regionPool,
        scanOneRegion,
        () => timing.now() - args.scanStartedAt >= timing.scanBudgetMs || args.scanDeadline.expired(),
        (region) => notStarted.push(region)
      );
    } finally {
      args.observer?.regionsEnded();
    }

    // A2: the regions the scan budget left unstarted, each with its own status.
    for (const region of notStarted) {
      const recorded = await this.recordRegionStatus((fn) => fn(args.client), scan, jobId, region, organizationId, SCAN_BUDGET_RESULT);
      args.observer?.notStarted(region, SCAN_BUDGET_RESULT);
      const extra = args.observer?.regionLineExtras(region);
      if (region === scanContext.region) homeLogLine = (costPass) => notStartedLogLine(organizationId, region, costPass, recorded, extra);
      else console.log(notStartedLogLine(organizationId, region, NO_COST_PASS_CALLS, recorded, extra));
    }
    if (notStarted.length > 0) {
      console.warn(`⚠️  [Discovery] scan_budget: org ${organizationId}: ${notStarted.length} region(s) not started; their earlier results are kept`);
      args.warnings.push(DISCOVERY_WARNING_SCAN_BUDGET);
    }

    const order = new Map(args.regions.map((region, index) => [region, index]));
    records.sort((a, b) => (order.get(a.region) ?? 0) - (order.get(b.region) ?? 0));
    if (!homeListed) {
      // L-4: the home region's EC2 and RDS were not listed: each allowed one says so.
      homeReadinessErrors = (['ec2', 'rds'] as const)
        .filter((type) => this.isResourceTypeAllowed(type, args.allowedTypes))
        .map((type) => `${REGIONAL_LISTINGS[type].prefix}: ${HOME_REGION_NOT_LISTED}`);
      console.warn(`⚠️  [Discovery] home_region_not_listed: org ${organizationId}: the home region's own listings did not run on this scan`);
    }
    return { records, notStarted, terminated, homeReadinessErrors, security, homeLogLine };
  }

  /**
   * One region's security groups, inside its own run (PR 1b, review M-4, M-2): under
   * the region's deadline and throttle breaker, its calls counted in its log line.
   * Its findings are upserted (in a region database step), and that region's networking
   * findings are resolved only when the listing was complete; findings with no region
   * are resolved with the home region's (MR-D9). The outcome says how it ended: a
   * refusal or failure is classified like a listing's (region-run.ts), a listing cut
   * off at its page limit is truncated, and a region past its deadline reads nothing
   * more and stores nothing (timed_out, region_deadline).
   */
  private async scanRegionSecurityGroups(
    ctx: RegionInventory,
    home: boolean,
    step: <T>(fn: () => Promise<T>) => Promise<T>
  ): Promise<{ outcome: RegionSourceOutcome; active: number; resolved: number }> {
    const outcome: RegionSourceOutcome = { source: SECURITY_GROUPS_SOURCE, status: 'complete' };
    const pastDeadline = () => {
      outcome.status = 'timed_out';
      outcome.reason = REGION_CODE_DEADLINE;
      return { outcome, active: 0, resolved: 0 };
    };
    if (ctx.run?.deadlineHit) return pastDeadline();
    ctx.scan.checkpoint();
    if (ctx.run) ctx.run.listings++;
    const startedAt = new Date();
    const observation = await new ComplianceScannerService().checkSecurityGroups(ctx.clients.ec2!, ctx.region, ctx.clients.accountId);
    if (ctx.run?.deadlineHit) return pastDeadline();
    if (observation.failure !== undefined) {
      // The home region's security groups don't count in its status (M-4), so not in its cause either.
      if (!home) ctx.run?.failures.push(observation.failure);
      const failure = classifyRegionFailure(observation.failure);
      outcome.status = failure.status;
      outcome.reason = failure.reason;
      console.error(
        `❌ [Discovery] Security group scan failed in ${ctx.region} (${failure.reason}, ${(observation.failure as { name?: string } | null)?.name ?? 'Error'})`
      );
    } else if (!observation.complete) {
      outcome.status = 'truncated';
    }
    const { scan } = ctx;
    try {
      scan.checkpoint();
      const findingsRepo = new AccountSecurityFindingsRepository();
      const findings = AccountSecurityFindingsRepository.fromComplianceIssues(observation.issues, ctx.region);
      const counts = await step(() =>
        scan.watch(() =>
          findingsRepo.reconcileScan(ctx.organizationId, startedAt, findings, outcome.status === 'complete' ? ['networking'] : [], ctx.region, scan.lease, {
            unregioned: home,
          })
        )
      );
      return { outcome, ...counts };
    } catch (error: unknown) {
      abortIfLeaseLost(error);
      console.error(`❌ [Discovery] Security group findings could not be stored for ${ctx.region} (${error instanceof Error ? error.name : 'unknown error'})`);
      if (!home) ctx.run?.failures.push(error);
      outcome.status = 'failed';
      outcome.reason = classifyRegionFailure(error).reason;
      return { outcome, active: 0, resolved: 0 };
    }
  }

  /**
   * One database step of a region worker (review M-1): a connection of its own,
   * tagged with the organization, for `fn` only, returned (untagged) when it ends.
   * A test replaces it to see or refuse a region's checkouts.
   */
  private regionDbStep<T>(organizationId: string, _region: string, fn: (client: PoolClient) => Promise<T>): Promise<T> {
    return onTaggedConnection(this.pool, organizationId, fn);
  }

  /**
   * One region's status in a multi-region scan, in one fenced write (A6), on the
   * connection `onConnection` hands over (a region's step connection, PR 1b M-1, or
   * the scan's own for a region never started). Fail-soft as the home region's
   * (recordHomeRegionStatus): a failed write, or a connection that could not be
   * checked out for it, is logged (organization id, job id, region and error type only)
   * and the scan goes on; a lost lease or an ambiguous account still stops it.
   *
   * Region-access PR (b), B3: returns whether the status was stored (true), not stored
   * (false: the write failed, or wrote no row), or null when there was nothing to write,
   * for the region's log line (status_recorded). Never reports a failed write as stored.
   */
  private async recordRegionStatus(
    onConnection: <T>(fn: (client: PoolClient) => Promise<T>) => Promise<T>,
    scan: LeaseSession,
    jobId: string,
    region: string,
    organizationId: string,
    result: HomeRegionScanResult | null
  ): Promise<boolean | null> {
    if (!result) return null;
    let written: number;
    try {
      scan.checkpoint();
      written = await onConnection((client) => scan.watch(() => recordRegionScanStatus(client, scan.lease, { region, jobId, result })));
    } catch (error: unknown) {
      abortIfLeaseLost(error);
      console.warn(
        `⚠️  [Discovery] region_status_write_failed: org ${organizationId} job ${jobId} region ${region} (${error instanceof Error ? error.name : 'unknown error'}); the scan continues`
      );
      return false;
    }
    if (written === 0) {
      console.warn(`⚠️  [Discovery] region_status_not_recorded: org ${organizationId} job ${jobId} region ${region} (no row, or a newer scan's status); the scan continues`);
      return false;
    }
    return true;
  }

  /**
   * The account-level security step of a multi-region scan: IAM once (global, MR-D9
   * leaves it as it was), with the security groups each region read in its own run
   * (scanRegions, PR 1b M-4). Networking is complete for the job when the HOME region's
   * security groups were read completely; another region's failure is that region's
   * (its status, region_incomplete), never the job's.
   */
  private async multiRegionSecurityScan(args: {
    jobId: string;
    organizationId: string;
    scan: LeaseSession;
    scanContext: ScanContext;
    homeClients: AWSClients;
    regional: RegionalSecurity;
    errors: string[];
    scanDeadline: ScanDeadline;
  }): Promise<{ networkingComplete: boolean; iamComplete: boolean; active: number; resolved: number }> {
    const { organizationId, scan, scanContext, homeClients, scanDeadline } = args;
    const scanner = new ComplianceScannerService();
    const findingsRepo = new AccountSecurityFindingsRepository();
    const { homeNetworkingComplete: networkingComplete, active, resolved } = args.regional;

    // PR 1b, M-2: IAM is a step after the regions. Past the scan deadline it is not
    // started, or (stopped while it ran) what it read is not stored: not an error.
    if (!scanDeadline.mayStart('iam')) {
      console.warn(`⚠️  [Discovery] scan_deadline: IAM security scan not started`);
      return { networkingComplete, iamComplete: false, active, resolved };
    }
    const iamStartedAt = new Date();
    const iamObservation = await scanner.checkIAMSecurity(homeClients.iam!).catch((error: any) => {
      if (isScanDeadline(error)) return { category: 'iam' as const, complete: false, issues: [] };
      console.error(`❌ [Discovery] IAM security scan failed:`, awsErrorForLog(error));
      args.errors.push(`IAM security scan: ${stepCode(args.jobId, organizationId, 'IAM security scan', error)}`);
      return { category: 'iam' as const, complete: false, issues: [] };
    });
    if (scanDeadline.stoppedDuring('iam')) {
      console.warn(`⚠️  [Discovery] scan_deadline: IAM security scan stopped; nothing it read was stored`);
      return { networkingComplete, iamComplete: false, active, resolved };
    }
    scan.checkpoint();
    const iamCounts = await scan.watch(() =>
      findingsRepo.reconcileScan(
        organizationId,
        iamStartedAt,
        AccountSecurityFindingsRepository.fromComplianceIssues(iamObservation.issues, scanContext.region),
        iamObservation.complete ? ['iam'] : [],
        scanContext.region,
        scan.lease,
        { unregioned: false }
      )
    );
    return { networkingComplete, iamComplete: iamObservation.complete, active: active + iamCounts.active, resolved: resolved + iamCounts.resolved };
  }

  /**
   * Get organization's subscription tier
   */
  /**
   * The organization's framework applicability for this scan. A failed settings
   * read is reported as 'unavailable' for every framework and logged; it is not
   * rethrown, because the baseline checks do not depend on it, and it is never
   * resolved to enabled or to disabled.
   */
  private async resolveFrameworkApplicability(client: PoolClient, organizationId: string): Promise<FrameworkApplicability[]> {
    try {
      const rows = await readBuiltInFrameworkSettings(client, organizationId);
      return resolveFrameworkApplicability({ status: 'ok', rows });
    } catch (error: any) {
      console.error(`❌ [Discovery] Framework settings could not be read; framework checks not evaluated:`, awsErrorForLog(error));
      return resolveFrameworkApplicability({ status: 'unavailable' });
    }
  }

  /**
   * Opens one run per registered framework, or establishes that there is nowhere
   * to store an evaluation.
   *
   * STORAGE UNAVAILABLE (the evaluation tables do not exist, or a run cannot be
   * written). For this scan: no framework check is evaluated; nothing is written
   * to the evaluation tables; each resource's baseline findings are refreshed and
   * its existing framework findings are left exactly as they are. One error line
   * with the token FRAMEWORK_EVAL_STORAGE_UNAVAILABLE is logged per scan, and the
   * API reports the storage as unavailable instead of describing those findings
   * as current. The first scan after the storage exists opens a run and rebuilds
   * every resource's framework findings from what it then stores.
   */
  private async startFrameworkEvaluation(
    client: PoolClient,
    organizationId: string,
    jobId: string,
    applicability: FrameworkApplicability[],
    fenced: Fenced
  ): Promise<FrameworkEvaluationScan> {
    const scan: FrameworkEvaluationScan = { storageAvailable: false, runs: [], persisted: 0, failed: 0, stateCounts: {} };
    try {
      if (!(await frameworkEvaluationStorageAvailable(client))) {
        console.error(
          `❌ [Discovery] FRAMEWORK_EVAL_STORAGE_UNAVAILABLE: the framework evaluation tables do not exist; ` +
          `frameworks were not evaluated and existing framework findings were kept unverified.`
        );
        return scan;
      }
      // Only registered frameworks get a run: a setting that names anything else is
      // reported in the applicability log line and evaluated by nothing.
      const registered = new Set(REGISTERED_FRAMEWORKS.map((f) => f.key));
      for (const framework of applicability.filter((a) => registered.has(a.framework))) {
        // F9: closing abandoned runs, pruning and the insert, in one fenced transaction.
        scan.runs.push(
          await fenced(() =>
            startFrameworkRun(client, {
              organizationId,
              framework: framework.framework,
              applicability: framework.state,
              reasonCode: framework.reason_code,
              discoveryJobId: jobId,
              evaluatorVersion: FRAMEWORK_EVALUATOR_VERSION,
            })
          )
        );
      }
      scan.storageAvailable = true;
      return scan;
    } catch (error: any) {
      if (isLeaseLost(error) || isAwsAccountAmbiguous(error)) {
        await this.failFrameworkEvaluation(client, organizationId, scan);
        throw error;
      }
      console.error(
        `❌ [Discovery] FRAMEWORK_EVAL_STORAGE_UNAVAILABLE: a framework evaluation run could not be started; ` +
        `frameworks were not evaluated and existing framework findings were kept unverified:`,
        awsErrorForLog(error)
      );
      // Runs opened before the failure are closed: a run that will store nothing must
      // not be left looking as though it is in progress.
      await this.failFrameworkEvaluation(client, organizationId, scan);
      return { ...scan, storageAvailable: false, runs: [] };
    }
  }

  /**
   * Stores one resource's framework evaluation and writes its findings.
   *
   *   stored (one transaction)   compliance_issues = baseline + the stored failures.
   *   resource gone              nothing to write.
   *   lock timeout               another scan holds the resource and is writing it;
   *                              this scan writes nothing for it.
   *   any other failure          the transaction rolled back, so the check rows and the
   *                              framework findings are both still what they were. The
   *                              baseline findings are then written on their own, with
   *                              the framework findings left untouched.
   *
   * In both failure cases the resource counts as failed (the run ends 'partial'),
   * its check rows keep their older generation (so they read as stale once this
   * run finishes), and a reconciliation marker is recorded. The next scan retries
   * the resource; nothing here retries in a loop.
   */
  private async persistResourceCompliance(
    client: PoolClient,
    organizationId: string,
    scanner: ComplianceScannerService,
    resource: AWSResource,
    baselineIssues: ComplianceIssue[],
    frameworkEvaluations: FrameworkCheckEvaluation[],
    scan: FrameworkEvaluationScan,
    session: LeaseSession
  ): Promise<void> {
    const fenced: Fenced = (fn) => session.fenced(client, () => fn(client));
    if (!scan.storageAvailable) {
      await fenced(() => writeBaselinePreservingFrameworkFindings(client, { organizationId, resourceId: resource.id, baselineIssues }));
      return;
    }

    // F7: fenced inside persistResourceEvaluation, right after its BEGIN.
    session.checkpoint();
    const result = await session.watch(() => persistResourceEvaluation(client, {
      lease: session.lease,
      organizationId,
      resourceId: resource.id,
      evaluatorVersion: FRAMEWORK_EVALUATOR_VERSION,
      baselineIssues,
      frameworks: scan.runs.map((run) => ({
        run,
        evaluations: frameworkEvaluations.filter((e) => e.framework === run.framework && e.check !== null),
        registeredCheckKeys: scanner.registeredCheckKeys(run.framework),
      })),
      project: (failures) =>
        failures.map((failure) => scanner.frameworkFinding(resource, failure.framework, failure.check, failure)),
    }));

    if (result.outcome === 'resource_missing') return;

    if (result.outcome === 'persisted') {
      scan.persisted++;
      for (const evaluation of frameworkEvaluations) {
        if (evaluation.check === null) continue;
        const counts = (scan.stateCounts[evaluation.framework] ??= {});
        counts[evaluation.evaluation_state] = (counts[evaluation.evaluation_state] ?? 0) + 1;
      }
      return;
    }

    scan.failed++;
    console.error(
      `[Discovery] Framework evaluation for ${resource.resource_arn} could not be stored (${result.failureCode}); ` +
      `previous framework findings kept.`
    );
    // Each of the two statements below is independent of the other and of the scan:
    // a failure of either is logged and the scan goes on to the next resource.
    // F8: each fenced on its own. A lost lease is passed on: the scan stops.
    const newestGeneration = scan.runs.reduce((max, run) => (BigInt(run.generation) > BigInt(max) ? run.generation : max), '0');
    await fenced(() =>
      recordReconciliationRequired(client, {
        organizationId,
        resourceId: resource.id,
        failureCode: result.failureCode,
        generation: newestGeneration,
      })
    ).catch((error: any) => {
      abortIfLeaseLost(error);
      console.error(`[Discovery] Could not record the reconciliation marker for resource ${resource.id}:`, awsErrorForLog(error));
    });
    if (result.failureCode !== 'lock_timeout') {
      await fenced(() => writeBaselinePreservingFrameworkFindings(client, { organizationId, resourceId: resource.id, baselineIssues })).catch(
        (error: any) => {
          abortIfLeaseLost(error);
          console.error(`[Discovery] Could not write baseline findings for resource ${resource.id}:`, awsErrorForLog(error));
        }
      );
    }
  }

  /** F9: fenced, so a worker that lost its lease cannot keep its runs looking 'running'. */
  private async heartbeatFrameworkEvaluation(client: PoolClient, organizationId: string, scan: FrameworkEvaluationScan, fenced: Fenced): Promise<void> {
    for (const run of scan.runs) {
      await fenced(() => heartbeatFrameworkRun(client, organizationId, run.id)).catch(abortIfLeaseLost);
    }
  }

  /** complete when every resource was stored, partial otherwise -- the same count the stale rule follows from. */
  private async finishFrameworkEvaluation(
    client: PoolClient,
    organizationId: string,
    scan: FrameworkEvaluationScan,
    inScope: number,
    fenced: Fenced
  ): Promise<void> {
    for (const run of scan.runs) {
      // F9: fenced.
      const finished = await fenced(() =>
        finishFrameworkRun(client, organizationId, run.id, {
          inScope,
          persisted: scan.persisted,
          failed: scan.failed,
          stateCounts: scan.stateCounts[run.framework] ?? {},
        })
      );
      if (!finished) {
        console.error(`[Discovery] Framework evaluation run for ${run.framework} was closed before it finished; its stored results stand.`);
      }
    }
  }

  /** Best effort: the scan is already failing, and a run left 'running' is closed as abandoned by a later scan. */
  private async failFrameworkEvaluation(client: PoolClient, organizationId: string, scan: FrameworkEvaluationScan): Promise<void> {
    for (const run of scan.runs) {
      await failFrameworkRun(client, organizationId, run.id, 'unexpected').catch(() => {});
    }
  }

  /**
   * The organization's effective tier (subscription.middleware
   * getOrganizationTier: lowered by a billing hold or a terminal
   * subscription; 'free' if not found), which decides the resource types a
   * scan discovers. Never the stored tier.
   */
  private async getOrganizationTier(organizationId: string, executor?: PoolClient): Promise<SubscriptionTier> {
    return getOrganizationTier(organizationId, executor ?? this.pool);
  }

  /**
   * Get allowed resource types for a subscription tier
   */
  private getAllowedResourceTypes(tier: SubscriptionTier): ResourceType[] {
    return TIER_RESOURCE_TYPES[tier] || TIER_RESOURCE_TYPES.free;
  }

  /**
   * Check if a resource type is allowed for the organization's tier
   */
  private isResourceTypeAllowed(resourceType: ResourceType, allowedTypes: ResourceType[]): boolean {
    return allowedTypes.includes(resourceType);
  }

  /**
   * Discover all AWS resources for an organization
   * Creates a discovery job and scans resources based on subscription tier
   *
   * Takes the scan lease for (organization, AWS account) first (multi-region plan
   * M4b, §4.2). When another worker holds it -- in this process or any other --
   * nothing is written and ScanAlreadyRunningError is thrown: the caller skips
   * (cron, legacy discover, connect) or joins the running scan (discoverOrJoin).
   *
   * `onLeaseOutcome` (home region review L-6), told once whether this scan took the
   * lease ('started') or found it held ('skipped'), so a caller that does not await
   * the whole scan can say truthfully whether it started. Never called when the
   * scan fails before it reaches the lease (e.g. AssumeRole): the returned promise
   * rejects then.
   */
  async discoverAllResources(
    organizationId: string,
    options: { onLeaseOutcome?: (outcome: 'started' | 'skipped') => void } = {}
  ): Promise<DiscoveryResult> {
    console.log(`\n🔍 [Discovery] Starting AWS resource discovery for organization: ${organizationId}`);

    // Discovery always runs on its own connection and binds it as the ambient
    // requestContext for its whole duration. Callers like POST /api/aws/accounts
    // start this fire-and-forget from inside an authenticated request, whose
    // requestContext client is released as soon as the response is sent --
    // without this rebinding, every ambient pool.query() below (e.g.
    // AWSClientFactory) would keep running on that released connection,
    // which the pool may by then have handed to another org's request.
    const client = await this.pool.connect();
    // Multi-region PR-3 (ruling Q4): every AWS attempt of this scan is counted in its own
    // sink (utils/aws-attempt-counter.ts). Counting adds, changes and retries no call.
    const attempts = new AttemptSink();
    return requestContext.run(client, () => countAttempts(attempts, () => this.runDiscovery(organizationId, client, options.onLeaseOutcome, attempts)));
  }

  /**
   * Manual Sync (plan §4.6, Q1): runs discovery, or, when a scan for this account
   * is already running, JOINS it: the lease and the running job's row are read
   * every SCAN_WAIT_POLL_MS, and once that job has finished its totals are
   * returned in the same shape. A lease held with no job of its own (a cost
   * Analyze) is waited out, then this scan runs. After SCAN_WAIT_CAP_MS,
   * ScanBusyError (answered 409 with SCAN_BUSY_MESSAGE). Everything is read from
   * the database, so it joins a scan running in any process or on any host.
   */
  async discoverOrJoin(organizationId: string): Promise<DiscoveryResult> {
    const pollMs = this.leaseTiming.pollMs ?? SCAN_WAIT_POLL_MS;
    const capMs = this.leaseTiming.capMs ?? SCAN_WAIT_CAP_MS;
    const wait = this.leaseTiming.sleep ?? sleep;
    const started = Date.now();
    for (;;) {
      let running: ScanAlreadyRunningError;
      try {
        return await this.discoverAllResources(organizationId);
      } catch (error: unknown) {
        if (!isScanAlreadyRunning(error)) throw error;
        running = error;
      }
      console.log(`[Discovery] A scan for org ${organizationId} is already running; joining it`);
      for (;;) {
        if (Date.now() - started + pollMs > capMs) throw new ScanBusyError(organizationId);
        await wait(pollMs);
        const state = await scanLeaseState(this.pool, organizationId, running.awsAccountId);
        if (state.jobId) {
          const joined = await this.finishedJobResult(organizationId, state.jobId);
          if (joined) return joined;
        }
        if (!state.held) break; // free again (an Analyze ended, or the holder stopped): run this scan
      }
    }
  }

  /**
   * A finished job's totals in DiscoveryResult's shape; null while it is still running.
   * `failed` exactly when the scan's own answer was a failure (PR-P2b M1).
   */
  private async finishedJobResult(organizationId: string, jobId: string): Promise<DiscoveryResult | null> {
    const { rows } = await this.pool.query(
      `SELECT j.*, to_jsonb(j) -> 'warnings' AS warnings_column
         FROM resource_discovery_jobs j WHERE j.id = $1 AND j.organization_id = $2`,
      [jobId, organizationId]
    );
    const job = rows[0];
    if (!job || job.status === 'running' || job.status === 'pending') return null;
    const { errorMessage } = splitDiscoveryMessage(job.error_message);
    return {
      job_id: job.id,
      resources_discovered: job.resources_discovered ?? 0,
      resources_updated: job.resources_updated ?? 0,
      resources_deleted: job.resources_deleted ?? 0,
      errors: errorMessage ? errorMessage.split('; ') : [],
      warnings: jobWarnings(job.warnings_column, job.error_message),
      ...(job.status === 'failed' && isWholeScanFailure(errorMessage) ? { failed: true } : {}),
    };
  }

  /**
   * Race-safe recovery (plan §4.2, AC-1, F16). Runs only right after this worker
   * ACQUIRED the scan lease, which the M3 contract allows only when the previous
   * lease was released or has expired, and before this scan's own job row exists:
   * every job row of the organization still 'running' or 'pending' that was
   * created before this lease was acquired belongs to a worker that is gone. They
   * are closed in one fenced transaction with the approved recovery text. A job row
   * is never closed on its age alone, and never while a live lease exists (the
   * acquisition would have failed).
   *
   * ORG-SCOPED until MA-1: resource_discovery_jobs has no aws_account_id column yet,
   * so this closes the organization's interrupted jobs whatever account they
   * scanned. That is exact only while an organization has one eligible account,
   * which every fence enforces (a second one aborts the scan). MA-1 adds the
   * column; recovery then becomes account-scoped (plan §2.4, MA-1 scope).
   */
  private async recoverInterruptedJobs(client: PoolClient, session: LeaseSession, organizationId: string): Promise<number> {
    const recovered = await session.fenced(client, async () => {
      const result = await client.query(
        `UPDATE resource_discovery_jobs
            SET status = 'failed', completed_at = NOW(), error_message = $3
          WHERE organization_id = $1 AND status IN ('running', 'pending') AND created_at < $2`,
        [organizationId, session.lease.acquiredAt, DISCOVERY_INTERRUPTED_MESSAGE]
      );
      return result.rowCount ?? 0;
    });
    if (recovered > 0) console.warn(`[Discovery] Closed ${recovered} interrupted discovery job(s) for org ${organizationId}`);
    return recovered;
  }

  /**
   * The scan's own job row and the lease's link to it (F15, so a manual Sync can
   * join it), in ONE fenced transaction (AWS connect PR C). The fence
   * (scan-lease.ts fence()) runs first: a worker whose lease is lost, or whose
   * connection is no longer the organization's active one, creates no row.
   * Returns the new job's id.
   */
  private async openDiscoveryJob(
    client: PoolClient,
    session: LeaseSession,
    organizationId: string,
    allowedTypes: ResourceType[],
    regions: string[],
    awsAccountId: string | null
  ): Promise<string> {
    // The regions this scan lists resources in: the home region only until
    // multi-region fan-out (M7). S3 and CloudFront are account-wide listings.
    //
    // Multi-region PR-3 (ruling Q1, founder Q1 revert): the AWS account the job scans is
    // written by the job-creation INSERT itself, on new jobs only. `awsAccountId` null:
    // the column does not exist yet (before admin migration 202612091400), the INSERT
    // is the one it always was. Otherwise it must be twelve digits, or the transaction
    // rolls back and no job row is committed. Never returned by the API
    // (discovery-job-dto.ts) and never logged.
    return session.fenced(client, async () => {
      if (awsAccountId !== null && !/^[0-9]{12}$/.test(awsAccountId)) throw new DiscoveryJobAttributionError();
      const jobResult =
        awsAccountId === null
          ? await client.query(
              `INSERT INTO resource_discovery_jobs (organization_id, status, started_at, resource_types, regions)
               VALUES ($1, $2, NOW(), $3, $4)
               RETURNING id`,
              [organizationId, 'running' as DiscoveryJobStatus, allowedTypes, regions]
            )
          : await client.query(
              `INSERT INTO resource_discovery_jobs (organization_id, status, started_at, resource_types, regions, aws_account_id)
               VALUES ($1, $2, NOW(), $3, $4, $5)
               RETURNING id`,
              [organizationId, 'running' as DiscoveryJobStatus, allowedTypes, regions, awsAccountId]
            );
      const id: string = jobResult.rows[0].id;
      if (!(await linkScanLeaseJob(client, session.lease, id))) throw new LeaseLostError('lease_lost', session.lease.key);
      return id;
    });
  }

  /**
   * Whether this workspace has exactly one active AWS account, so a resource whose owner
   * AWS doesn't name can only be that account's (D2). Asked at the write, not when the
   * scan starts: an account connected meanwhile counts. A failed read stores nothing.
   */
  private async hasOneAwsAccount(ctx: RegionInventory): Promise<boolean> {
    try {
      return (await ctx.fenced((client) => countEligibleAwsAccounts(client, ctx.organizationId))) === 1;
    } catch (error: unknown) {
      abortIfLeaseLost(error);
      console.error(`❌ [Discovery] The workspace's AWS accounts could not be counted; resources with no named owner are not stored:`, awsErrorForLog(error));
      return false;
    }
  }

  /**
   * The same recovery for cost_analysis_runs. Bookkeeping, so it never stops the scan,
   * and needs no fence: it only closes rows whose lease is strictly older than this
   * scan's, which a worker that lost its lease cannot get wrong.
   */
  private async recoverInterruptedCostRuns(session: LeaseSession, organizationId: string): Promise<void> {
    try {
      const recovered = await new CostAnalysisRunsRepository().recoverInterrupted(organizationId, session.lease.acquiredAt);
      if (recovered > 0) console.warn(`[Discovery] Closed ${recovered} interrupted cost analysis run(s) for org ${organizationId}`);
    } catch (error: any) {
      console.error(`[Discovery] Could not recover interrupted cost analysis runs (non-fatal):`, awsErrorForLog(error));
    }
  }

  private async runDiscovery(
    organizationId: string,
    client: PoolClient,
    onLeaseOutcome?: (outcome: 'started' | 'skipped') => void,
    attempts: AttemptSink = new AttemptSink()
  ): Promise<DiscoveryResult> {
    let jobId: string;
    // Multi-region PR-3: this scan's measurement (region-history.ts), from its job row on,
    // and whether the job table has the columns admin migration 202612091400 adds.
    let observer: ScanObserver | undefined;
    let pr3Columns = { regionHistory: false, awsAccountId: false };
    let session: LeaseSession | undefined;
    // The framework runs this scan opened, so a lost lease can close them (own rows).
    let openFrameworkScan: FrameworkEvaluationScan | undefined;
    // A multi-region scan's whole-scan deadline (PR 1b, M-2); none without the flag.
    let scanDeadline: ScanDeadline | undefined;
    // A multi-region scan's home region log line, written once the cost pass's counts are known (PR 1b).
    let homeLogLine: ((costPass: CostPassCounts) => string) | undefined;

    try {
      // NOTE: must be session-scoped (is_local = false), not transaction-local.
      // This method issues many separate statements on `client` with no wrapping
      // BEGIN/COMMIT, so each one auto-commits its own implicit transaction — a
      // `true` (local) setting reverts the instant this SELECT's transaction ends,
      // leaving every later statement (including the resource_discovery_jobs INSERT)
      // without the org context RLS requires.
      await client.query(
        workspaceTagSql(),
        [organizationId]
      );

      // The active-workspace guard (soft-delete PR 1), first: a deleted or inactive
      // workspace is never scanned, whoever started the scan and however long ago it was
      // queued. Refused before any AWS call and before anything is written, like the
      // no-account guard below. A workspace deleted later than this, while the scan runs,
      // has its AWS connection retired by the delete. From then on (D3, the bound):
      //   - every fenced write is refused, and the role is never assumed again, also not to
      //     refresh credentials (platform-sts.ts); an AssumeRole already sent can finish;
      //   - no region and no phase of AWS calls starts: each region's fence probe and
      //     scan.recheck() before each phase read the connection first (a read that fails
      //     leaves it to the heartbeat below);
      //   - inside a phase, calls stop when the lease heartbeat notices (stopWhen below):
      //     normally within about a minute, LEASE_HEARTBEAT_INTERVAL_MS plus one renewal, and
      //     one more interval at most if a renewal fails. A call already sent can finish.
      if (!(await isActiveWorkspace(client, organizationId))) {
        throw new WorkspaceNotActiveError(organizationId);
      }

      // The no-account guard (PR1): with no eligible (status 'active') AWS account
      // the scan is refused here, before any AWS call and before anything is
      // written (no job row, no lease). Every scan path comes through here: Scan now,
      // the legacy discover, the cron, connect, a home region change, a join's retry.
      // Only "none" is refused: more than one eligible account goes on to ScanContext
      // and is recorded as a failed scan, as before.
      if (!(await hasEligibleAwsAccount(client, organizationId))) {
        throw new AwsAccountNotConnectedError(organizationId);
      }

      // Get organization's subscription tier
      const tier = await this.getOrganizationTier(organizationId, client);
      const allowedTypes = this.getAllowedResourceTypes(tier);

      console.log(`🎫 [Discovery] Subscription tier: ${tier}`);
      console.log(`📦 [Discovery] Allowed resource types: ${allowedTypes.join(', ')}`);

      // The scan's account context: one AssumeRole for discovery and the cost
      // detectors, refreshed before it expires (scan-context.ts). It names the AWS
      // account the scan leases. A failure here is recorded as a failed job, as it
      // always was, under the scan lease (recordAccountContextFailure); nothing
      // else is written. An account gone since the guard above records nothing.
      // C4b-on ON-1: may this scan call Compute Optimizer (the EC2 rightsizing gate and the plan,
      // failing closed)? Asked once per run, here, before any client is built; the context builds
      // a Compute Optimizer client only when it is true and carries the answer to the cost pass,
      // which never asks again. Gate off: the plan is not read and nothing changes.
      const rightsizingEligible = await isComputeOptimizerEligible(organizationId);
      let scanContext: ScanContext;
      try {
        scanContext = await ScanContext.forOrg(organizationId, { rightsizingEligible });
      } catch (error: unknown) {
        await this.recordAccountContextFailure(client, organizationId, allowedTypes, error);
        throw error;
      }

      // The scan lease for (organization, AWS account), before anything is written
      // (plan §4.2), heartbeated from now on. Held by another worker: nothing is
      // written, not even a job row.
      // Its lease carries the scan's connection identity (AWS connect PR B), from the
      // row the context's clients were built from: every fence compares it.
      // The multi-region scan's clock starts before the lease is acquired, so its
      // deadlines (PR 1b, M-2) are never later than the lease's own age (database clock).
      const scanStartedAt = this.multiRegionTiming.now();
      session = (await openScanSession(this.pool, client, organizationId, leaseTargetOf(scanContext), this.leaseTiming)) ?? undefined;
      if (!session) {
        onLeaseOutcome?.('skipped');
        throw new ScanAlreadyRunningError(organizationId, scanContext.awsAccountId);
      }
      onLeaseOutcome?.('started');
      console.log(`🔒 [Discovery] Scan lease acquired (token ${session.lease.fencingToken})`);
      const scan = session;
      scanContext.stopWhen(() => scan.checkpoint());
      const fenced: Fenced = (fn) => scan.fenced(client, () => fn(client));
      await this.recoverInterruptedJobs(client, scan, organizationId);
      await this.recoverInterruptedCostRuns(scan, organizationId);

      // This scan's job row and the lease's link to it, in one fenced transaction
      // (AWS connect PR C): a worker whose lease or connection is no longer current
      // creates no job row at all.
      pr3Columns = await this.discoveryJobPr3Columns(client);
      jobId = await this.openDiscoveryJob(client, scan, organizationId, allowedTypes, [scanContext.region], pr3Columns.awsAccountId ? scanContext.awsAccountId : null);
      console.log(`📋 [Discovery] Created discovery job: ${jobId}`);
      scansInProgress++;
      observer = new ScanObserver({
        organizationId,
        jobId,
        connectionId: scanContext.awsAccountRowId,
        homeRegion: scanContext.region,
        scanStartedAt,
        regionPool: this.multiRegionTiming.regionPool,
        regionDeadlineMs: this.multiRegionTiming.regionDeadlineMs,
        scanBudgetMs: this.multiRegionTiming.scanBudgetMs,
        scanSink: attempts,
        process: {
          concurrent_scans_at_start: scansInProgress,
          db_pool_total_at_start: typeof this.pool.totalCount === 'number' ? this.pool.totalCount : null,
          db_pool_idle_at_start: typeof this.pool.idleCount === 'number' ? this.pool.idleCount : null,
          db_pool_waiting_at_start: typeof this.pool.waitingCount === 'number' ? this.pool.waitingCount : null,
        },
        now: this.multiRegionTiming.now,
      });
      const connectedClients = scanContext.clientsFor(scanContext.region);

      if (!connectedClients.enabled) {
        throw new Error('AWS credentials not configured for this organization');
      }
      const awsClients = this.applyCallPolicy(connectedClients);

      console.log(`✅ [Discovery] AWS clients created successfully`);
      console.log(`🌍 [Discovery] Target region: ${awsClients.region}`);

      // The account's region list (multi-region M5a): recorded only, nothing more is
      // scanned because of it. When it cannot be read the scan goes on exactly as
      // before and the last stored list is kept; the server log is the only trace.
      await scan.recheck();
      await this.recordAccountRegions(client, scan, awsClients.ec2!, awsClients.region, organizationId);

      // Security Truthfulness #41: one shared per-run AWS Backup evidence cache, so an
      // EC2 instance's own has_backup lookup and every attached EBS volume's
      // parent-instance fallback lookup reuse a single AWS call per unique ARN instead of
      // re-querying AWS Backup for the same instance multiple times. AWS Backup has no
      // multi-ARN batch API -- this cache is the only available N+1 mitigation.
      const checkBackupEvidence = createAwsBackupEvidenceCache(awsClients.backup!);

      const errors: string[] = [];
      // Checks deliberately not run this cycle; they do not fail the job (see discovery-warnings.ts).
      const warnings: DiscoveryWarning[] = [];
      // Upserts counted once each fenced batch has committed.
      const totals = { created: 0, updated: 0 };
      let resourcesTerminated = 0;
      const skippedTypes: string[] = [];
      // How each own listing fared (source-outcome.ts). Only a complete one may drive a
      // reconcile; what any of them read is still upserted.
      const sourceOutcome = (source: string): SourceOutcome => ({ source, status: 'skipped_tier' });
      const s3Outcome = sourceOutcome('s3');
      const cloudFrontOutcome = sourceOutcome('cloudfront');

      // Multi-region PR 1: with the organization's flag on, every enabled region is
      // scanned (scanRegions below); with it off, the home region only, as before.
      const multiRegion = await this.multiRegionEnabled(client, organizationId, scanContext);
      console.log(`🌍 [Discovery] Multi-region discovery: ${multiRegion ? 'on' : 'off'}`);
      if (multiRegion) {
        // PR 2 (scan progress): a multi-region job's regions are the regions it has
        // STARTED, as the column already says at the job's end. Emptied here, before any
        // region starts (the job opens with the home region), and extended by each
        // region's fence probe. Fail-soft: progress is never worth a scan; a lost lease
        // still stops it.
        try {
          await fenced(async (c) => {
            await c.query(`UPDATE resource_discovery_jobs SET regions = '{}' WHERE id = $1 AND organization_id = $2`, [jobId, organizationId]);
          });
        } catch (error: unknown) {
          abortIfLeaseLost(error);
          console.warn(
            `⚠️  [Discovery] scan_progress_not_recorded: org ${organizationId} (${error instanceof Error ? error.name : 'unknown error'}); the scan continues`
          );
        }
      }
      // PR 1b, M-2: a multi-region scan's whole-scan deadline (SCAN_DEADLINE_MS), and the
      // clients its steps after the regions use: their calls stop when it passes. Without
      // the flag there is none, and those steps use the scan's clients as before.
      if (multiRegion) scanDeadline = new ScanDeadline(this.multiRegionTiming.scanDeadlineMs, scanStartedAt, this.multiRegionTiming.now);
      const postRegionClients = scanDeadline ? withCallPolicyOnClients(connectedClients, scanDeadline.policy(this.callPolicy)) : awsClients;
      // Multi-region PR-3: the mode as this scan read its flag above (measurement only).
      observer?.setMode(multiRegion ? 'multi_region' : 'home_only');

      // The home region's inventory, as every scan without the flag has always made it:
      // the scan's own connection, its errors are the job's. Every EC2, RDS, Lambda and
      // load-balancer ARN its own listings return (ownListedArns) is present for the
      // Resource Explorer reconcile, whatever the index says yet (multi-region plan M4,
      // Q6): it only adds presence, so it can only prevent a termination, never cause one.
      const home: RegionInventory = {
        organizationId,
        region: awsClients.region,
        clients: awsClients,
        fenced,
        scan,
        connection: scanContext.connectionIdentity,
        awsAccountId: scanContext.awsAccountId,
        tier,
        allowedTypes,
        totals,
        errors,
        warnings,
        outcomes: regionalOutcomes(),
        ownListedArns: new Set<string>(),
        ebsArnsFound: new Set<string>(),
        checkBackupEvidence,
        jobId,
      };

      if (!multiRegion) {
        await scan.recheck();
        await this.listRegionTypes(home, ['ec2', 'ebs', 'rds'], skippedTypes);
      } else {
        for (const type of REGIONAL_TYPES) {
          if (this.isResourceTypeAllowed(type, allowedTypes)) continue;
          console.log(`⏭️  [Discovery] Skipping ${REGIONAL_LISTINGS[type].label} (not available in ${tier} tier)`);
          skippedTypes.push(type);
        }
      }

      // Discover S3 buckets. Kept as its own dedicated discovery (not folded into the
      // generic Resource Explorer path) because ListBuckets is account-wide and
      // region-independent, while Resource Explorer's Search is scoped to a single
      // region's LOCAL index — see resourceExplorer.service.ts's OWN_DISCOVERY_CFN_TYPES
      // doc comment. s3ArnsFound feeds S3's own reconcile() call below instead of relying
      // on the (region-limited) Resource Explorer search for S3 presence.
      const s3ArnsFound = new Set<string>();
      if (this.isResourceTypeAllowed('s3', allowedTypes)) {
        console.log(`🔎 [Discovery] Discovering S3 buckets...`);
        try {
          await scan.recheck();
          s3Outcome.status = 'complete';
          const unlocatedBucketArns = new Set<string>();
          const s3Resources = await this.discoverS3Buckets(
            organizationId, awsClients.s3!, awsClients.region, awsClients.getS3ClientForRegion, unlocatedBucketArns, this.observeListing(s3Outcome)
          );
          // Listed, so present: never counted missing.
          for (const resource of s3Resources) s3ArnsFound.add(resource.resource_arn);
          await this.upsertFenced(
            fenced,
            organizationId,
            s3Resources,
            (r) => r.resource_arn,
            async (resource, _client, key) => {
              // Its region is unknown, though. A stored row keeps its stored region (the
              // upsert never changes it); no new row is written with a guessed region.
              if (unlocatedBucketArns.has(resource.resource_arn) && !(await this.resourceStored(client, organizationId, resource.resource_arn))) {
                return 'skipped';
              }
              return this.upsertResource(client, resource, key);
            },
            totals
          );
          console.log(`✅ [Discovery] Found ${s3Resources.length} S3 buckets`);
        } catch (error: any) {
          abortIfLeaseLost(error);
          s3Outcome.status = failedSourceStatus(error);
          console.error(`❌ [Discovery] S3 discovery failed:`, awsErrorForLog(error));
          errors.push(`S3: ${stepCode(jobId, organizationId, 'S3', error)}`);
        }
      } else {
        console.log(`⏭️  [Discovery] Skipping S3 buckets (not available in ${tier} tier)`);
        skippedTypes.push('s3');
      }

      if (!multiRegion) {
        await scan.recheck();
        await this.listRegionTypes(home, ['lambda', 'load-balancer'], skippedTypes);
      }

      // Discover CloudFront distributions. Kept as its own dedicated discovery, pinned to
      // us-east-1 regardless of the org's configured region — CloudFront is a global service
      // and live-testing confirmed Resource Explorer only indexes global-service resources
      // via the us-east-1 index (a truly-global IAM resource appeared in a us-east-1 search
      // but not in an ap-southeast-1 search of the same account). A generic search scoped to
      // the org's own region would silently find zero CloudFront distributions for any org
      // whose configured region isn't us-east-1. See OWN_DISCOVERY_CFN_TYPES.
      const cloudFrontArnsFound = new Set<string>();
      if (this.isResourceTypeAllowed('cloudfront', allowedTypes)) {
        console.log(`🔎 [Discovery] Discovering CloudFront distributions...`);
        try {
          await scan.recheck();
          cloudFrontOutcome.status = 'complete';
          const cfResources = await this.discoverCloudFrontDistributions(organizationId, awsClients.cloudFront, this.observeListing(cloudFrontOutcome));
          for (const resource of cfResources) cloudFrontArnsFound.add(resource.resource_arn);
          await this.upsertFenced(fenced, organizationId, cfResources, (r) => r.resource_arn, (resource, _client, key) => this.upsertResource(client, resource, key), totals);
          console.log(`✅ [Discovery] Found ${cfResources.length} CloudFront distributions`);
        } catch (error: any) {
          abortIfLeaseLost(error);
          cloudFrontOutcome.status = failedSourceStatus(error);
          console.error(`❌ [Discovery] CloudFront discovery failed:`, awsErrorForLog(error));
          errors.push(`CloudFront: ${stepCode(jobId, organizationId, 'CloudFront', error)}`);
        }
      } else {
        console.log(`⏭️  [Discovery] Skipping CloudFront distributions (not available in ${tier} tier)`);
        skippedTypes.push('cloudfront');
      }

      // An own listing cut off at its page limit: what it read was stored, but its
      // source is not reconciled this cycle. Like a truncated index, a warning, not an
      // error (an internal code, stored in the warnings column only).
      // (A multi-region scan checks its regions' own listings in scanRegions.)
      const ownOutcomes: SourceOutcome[] = multiRegion
        ? [s3Outcome, cloudFrontOutcome]
        : [home.outcomes.ec2, home.outcomes.ebs, home.outcomes.rds, s3Outcome, home.outcomes.lambda, home.outcomes['load-balancer'], cloudFrontOutcome];
      const truncatedSources = ownOutcomes.filter((outcome) => outcome.status === 'truncated').map((outcome) => outcome.source);
      if (truncatedSources.length > 0) {
        console.warn(`⚠️  [Discovery] Listing stopped at its page limit for: ${truncatedSources.join(', ')}; not reconciled this cycle`);
        warnings.push(DISCOVERY_WARNING_LISTING_TRUNCATED);
      }

      // Generic resource inventory via AWS Resource Explorer (Phase 2B): replaces the old
      // Describe*-based discovery for every type that isn't deep-monitored and doesn't have
      // its own dedicated discovery (ecs, vpc, eks, dynamodb, api-gateway, elasticache, aurora,
      // sqs, sns). S3 and CloudFront are deliberately excluded — see their own discovery blocks
      // above. A single Search call both populates these generic rows AND supplies the presence
      // signal that reconciliation uses to conservatively terminate stale rows for every type
      // it's a valid signal for (RE_RECONCILED_TYPES) — see resourceReconciliation.service.ts
      // for why a failed Search here must never advance any resource's missing_scan_count.
      const allowedGenericTypes = GENERIC_RESOURCE_TYPES.filter((t) => this.isResourceTypeAllowed(t, allowedTypes));
      const skippedGenericTypes = GENERIC_RESOURCE_TYPES.filter((t) => !allowedGenericTypes.includes(t));
      skippedGenericTypes.forEach((t) => {
        console.log(`⏭️  [Discovery] Skipping ${t} (not available in ${tier} tier)`);
        skippedTypes.push(t);
      });

      // The home region's Resource Explorer inventory (inventoryResourceExplorer), or,
      // with the multi-region flag on, every enabled region's whole inventory.
      let resourceExplorerOutcome: RegionSourceOutcome | null = null;
      let multi:
        | { regions: string[]; records: RegionScanRecord[]; notStarted: string[]; homeReadinessErrors: string[]; security: RegionalSecurity }
        | undefined;
      if (!multiRegion) {
        await scan.recheck();
        const explored = await this.inventoryResourceExplorer(home, allowedGenericTypes);
        resourceExplorerOutcome = explored.outcome;
        resourcesTerminated += explored.terminated;
        // Region-access PR (b), B2: an optional Resource Explorer failure is a warning of
        // the job (which completes), not a failure of it.
        if (explored.outcome) this.recordResourceExplorerWarning(warnings, [...ownOutcomes, explored.outcome], HOME_REGION_SOURCES);
      } else {
        let regionList: RegionListState = 'stored';
        const regions = await this.regionsToScan(client, scanContext, (state) => (regionList = state));
        observer?.setRequested(regions, regionList);
        scanContext.allowRegions(regions);
        console.log(`🌍 [Discovery] Scanning ${regions.length} enabled region(s), ${this.multiRegionTiming.regionPool} at a time`);
        const scanned = await this.scanRegions({
          client,
          scan,
          scanContext,
          jobId,
          organizationId,
          tier,
          allowedTypes,
          allowedGenericTypes,
          regions,
          totals,
          warnings,
          scanStartedAt,
          scanDeadline: scanDeadline!,
          observer,
        });
        resourcesTerminated += scanned.terminated;
        homeLogLine = scanned.homeLogLine;
        multi = {
          regions,
          records: scanned.records,
          notStarted: scanned.notStarted,
          homeReadinessErrors: scanned.homeReadinessErrors,
          security: scanned.security,
        };
        if (scanned.notStarted.length > 0 || scanned.records.some((record) => regionFailed(record.result))) {
          warnings.push(DISCOVERY_WARNING_REGION_INCOMPLETE);
        }
      }

      // S3 and CloudFront each get their own independent reconcile() call using their own
      // dedicated discovery's ARN list — see the doc comments on their discovery blocks above
      // for why the Resource Explorer search above isn't a valid presence signal for them.
      // region: null because S3 buckets can each live in a different region than the org's
      // configured region, and CloudFront rows are always stored with region='global'.
      if (authorizesCleanup(s3Outcome)) {
        try {
          // F2.
          const s3Reconciliation = await fenced(() => this.reconciliation.reconcile(client, organizationId, null, s3ArnsFound, ['s3']));
          console.log(
            `✅ [Discovery] S3 reconciliation complete (${s3Reconciliation.resetCount} confirmed present, ` +
            `${s3Reconciliation.incrementedCount} absent this scan, ${s3Reconciliation.terminatedArns.length} newly terminated)`
          );
          resourcesTerminated += s3Reconciliation.terminatedArns.length;
        } catch (error: any) {
          abortIfLeaseLost(error);
          console.error(`❌ [Discovery] S3 reconciliation failed:`, awsErrorForLog(error));
          errors.push(`S3 reconciliation: ${stepCode(jobId, organizationId, 'S3 reconciliation', error)}`);
        }
      }

      if (authorizesCleanup(cloudFrontOutcome)) {
        try {
          // F3.
          const cfReconciliation = await fenced(() => this.reconciliation.reconcile(client, organizationId, null, cloudFrontArnsFound, ['cloudfront']));
          console.log(
            `✅ [Discovery] CloudFront reconciliation complete (${cfReconciliation.resetCount} confirmed present, ` +
            `${cfReconciliation.incrementedCount} absent this scan, ${cfReconciliation.terminatedArns.length} newly terminated)`
          );
          resourcesTerminated += cfReconciliation.terminatedArns.length;
        } catch (error: any) {
          abortIfLeaseLost(error);
          console.error(`❌ [Discovery] CloudFront reconciliation failed:`, awsErrorForLog(error));
          errors.push(`CloudFront reconciliation: ${stepCode(jobId, organizationId, 'CloudFront reconciliation', error)}`);
        }
      }

      // EBS volumes have their own reconcile (EBS needs real per-volume metadata for the
      // ebs_unattached analyzer, which the generic path's ARN-only presence signal can't
      // provide). A multi-region scan made each region's in scanRegions.
      if (!multiRegion) {
        const ebsTerminated = await this.reconcileEbs(home);
        resourcesTerminated += ebsTerminated;
      }

      // Compliance scan: evaluate every currently-known resource for this org against
      // real encryption/public-access/backup/tag checks, plus the checks of any framework
      // the organization has explicitly enabled, persisting genuine
      // compliance_issues instead of the stubbed always-[] value. Excludes soft-terminated
      // rows (see resourceReconciliation.service.ts / ResourceReconciliationService, NOT
      // touched by this line) — a resource AWS no longer has can't be re-scanned for real
      // encryption/public-access state, and doing so would waste AWS API calls and could
      // overwrite its last-known compliance_issues with a scan against a gone resource.
      let complianceScanCompleted = false;
      try {
        if (scanDeadline && !scanDeadline.mayStart('compliance')) throw new ScanDeadlineError('compliance');
        console.log(`🔎 [Discovery] Running compliance scan...`);
        scan.checkpoint();
        const scanner = new ComplianceScannerService();
        const { rows: allResources } = await client.query(
          `SELECT * FROM aws_resources WHERE organization_id = $1 AND status != 'terminated'`,
          [organizationId]
        );

        // Framework checks run only for a framework this organization has explicitly
        // enabled. Settings that are missing, unreadable or uninterpretable are each
        // their own state, and none of them is treated as enabled.
        const frameworkApplicability = await this.resolveFrameworkApplicability(client, organizationId);
        console.log(
          `🧭 [Discovery] Framework applicability: ` +
          frameworkApplicability.map((f) => `${f.framework}=${f.state} (${f.reason_code})`).join(', ')
        );
        // Framework outcomes are stored in their own tables, and the framework findings
        // in compliance_issues are rebuilt from what is stored. When there is nowhere to
        // store them, frameworks are NOT evaluated this scan: see the storage-unavailable
        // branch below.
        const evaluation = await this.startFrameworkEvaluation(client, organizationId, jobId, frameworkApplicability, fenced);
        openFrameworkScan = evaluation;

        // Each bucket's S3 security evaluation is several AWS calls. They are made
        // ahead of the loop below, a bounded number of buckets at a time, so the loop
        // (which writes to the database one resource after another) does not wait on
        // AWS bucket by bucket. A bucket whose evaluation throws is settled here as an
        // error for that bucket alone.
        type S3Outcome = { result: Awaited<ReturnType<ComplianceScannerService['evaluateS3Security']>> } | { error: any };
        const s3Resources = (allResources as AWSResource[]).filter((resource) => resource.resource_type === 's3');
        const s3Outcomes = new Map<string, S3Outcome>();
        await scan.recheck();
        await mapWithConcurrency(s3Resources, this.callPolicy.concurrency, async (resource) => {
          try {
            // Read in the bucket's own region (its stored region, normalized for rows
            // written before 'EU' was mapped to eu-west-1).
            const bucketClient = this.s3ClientInRegion(
              postRegionClients.s3!,
              postRegionClients.region,
              postRegionClients.getS3ClientForRegion,
              regionFromLocationConstraint(resource.region)
            );
            const result = await scanner.evaluateS3Security(resource, bucketClient, {
              s3Control: postRegionClients.s3Control,
              accountId: postRegionClients.accountId,
            });
            s3Outcomes.set(resource.id, { result });
          } catch (error: any) {
            s3Outcomes.set(resource.id, { error });
          }
        });

        const s3Tally = newS3EvaluationTally();
        let scanned = 0;
        try {
          // Stopped while its bucket checks ran (PR 1b, M-2): nothing of it is stored.
          if (scanDeadline?.stoppedDuring('compliance')) throw new ScanDeadlineError('compliance');
          for (const resource of allResources as AWSResource[]) {
            const evaluated = evaluation.storageAvailable
              ? await scanner.evaluateResource(resource, frameworkApplicability)
              : { baselineIssues: scanner.evaluateBaseline(resource), frameworkEvaluations: [] };
            const baselineIssues = [...evaluated.baselineIssues];

            if (resource.resource_type === 's3') {
              let s3Evaluation: S3SecurityEvaluation;
              try {
                const outcome = s3Outcomes.get(resource.id)!;
                if ('error' in outcome) throw outcome.error;
                const result = outcome.result;
                s3Evaluation = result!.evaluation;
                baselineIssues.push(...result!.issues);
              } catch (error: any) {
                console.error(`[Discovery] S3 security evaluation failed for resource ${resource.id}:`, awsErrorForLog(error));
                s3Evaluation = unknownS3Evaluation('evaluation failed');
                baselineIssues.push(...carryForwardUnverifiedS3Findings(resource.compliance_issues, s3Evaluation, 'exception'));
              }
              addToS3EvaluationTally(s3Tally, s3Evaluation);
            }

            await this.persistResourceCompliance(client, organizationId, scanner, resource, baselineIssues, evaluated.frameworkEvaluations, evaluation, scan);

            scanned++;
            // Checkpoint (plan §4.2): every 25 resources, with the run heartbeat.
            if (scanned % 25 === 0) {
              scan.checkpoint();
              if (scanDeadline?.stoppedDuring('compliance')) throw new ScanDeadlineError('compliance');
              await this.heartbeatFrameworkEvaluation(client, organizationId, evaluation, fenced);
            }
          }
        } catch (error) {
          await this.failFrameworkEvaluation(client, organizationId, evaluation);
          throw error;
        }
        await this.finishFrameworkEvaluation(client, organizationId, evaluation, allResources.length, fenced);
        openFrameworkScan = undefined;

        if (s3Tally.buckets > 0) {
          console.log(`🪣 [Discovery] S3 security evaluation: ${formatS3EvaluationTally(s3Tally)}`);
        }
        if (Object.keys(evaluation.stateCounts).length > 0) {
          console.log(
            `🧭 [Discovery] Framework check outcomes: ` +
            Object.entries(evaluation.stateCounts)
              .flatMap(([framework, counts]) => Object.entries(counts).map(([state, count]) => `${framework} ${state}=${count}`))
              .join(', ')
          );
        }
        if (evaluation.failed > 0) {
          console.error(
            `❌ [Discovery] FRAMEWORK_EVAL_RECONCILIATION_REQUIRED: the framework evaluation of ${evaluation.failed} ` +
            `resource(s) could not be stored; their previous findings were kept and are reported as not re-verified.`
          );
        }
        console.log(`✅ [Discovery] Compliance scan complete (${allResources.length} resources scanned)`);
        complianceScanCompleted = true;
      } catch (error: any) {
        abortIfLeaseLost(error);
        if (isScanDeadline(error)) {
          // PR 1b, M-2: not a failure; compliance_scan_completed stays false.
          console.warn(`⚠️  [Discovery] scan_deadline: compliance scan ${scanDeadline?.timeouts.at(-1)?.phase ?? 'not finished'}`);
        } else {
          console.error(`❌ [Discovery] Compliance scan failed:`, awsErrorForLog(error));
          errors.push(`Compliance scan: ${stepCode(jobId, organizationId, 'Compliance scan', error)}`);
        }
      }

      // Account-level security findings: security groups and IAM users aren't rows in
      // aws_resources, so these run once per org (not per-resource) against the same
      // org-scoped AWS clients, persisting into account_security_findings instead.
      //
      // Networking (checkSecurityGroups) and IAM (checkIAMSecurity) are scanned and
      // caught independently — deliberately not a combined Promise.all/try-catch —
      // so an unrelated IAM failure (e.g. AccessDenied on ListUsers) can't discard
      // otherwise-valid, already-collected security-group findings, and vice versa.
      // Only a category whose scan actually completed is allowed to resolve that
      // category's stale findings; a partial/failed scan's findings are still
      // upserted (real evidence is real evidence) but can never imply absence.
      securityAuditService
        .record({ organizationId, action: 'security.scan.started' })
        .catch(() => {});

      try {
        console.log(`🔎 [Discovery] Running account-level security scan (security groups + IAM)...`);
        await scan.recheck();
        let networkingComplete: boolean;
        let iamComplete: boolean;
        let active: number;
        let resolved: number;
        if (multi) {
          // Security groups in every region the scan started; IAM once (multi-region PR 1).
          ({ networkingComplete, iamComplete, active, resolved } = await this.multiRegionSecurityScan({
            jobId,
            organizationId,
            scan,
            scanContext,
            homeClients: postRegionClients,
            regional: multi.security,
            errors,
            scanDeadline: scanDeadline!,
          }));
        } else {
          const scanner = new ComplianceScannerService();
          const scanStartedAt = new Date();

          const networkingObservation = await scanner
            .checkSecurityGroups(awsClients.ec2!, awsClients.region, awsClients.accountId)
            .catch((error: any) => {
              console.error(`❌ [Discovery] Security group scan failed:`, awsErrorForLog(error));
              errors.push(`Security group scan: ${stepCode(jobId, organizationId, 'Security group scan', error)}`);
              return { category: 'networking' as const, complete: false, issues: [] };
            });

          // checkIAMSecurity now returns the same CategoryObservation shape as
          // checkSecurityGroups (previously it threw on any per-user failure,
          // discarding findings from users already successfully processed
          // earlier in that same call — see complianceScanner.ts). `.complete`
          // is the honest completeness signal now; "didn't throw" is no longer
          // how success is defined here.
          await scan.recheck();
          const iamObservation = await scanner
            .checkIAMSecurity(awsClients.iam!)
            .catch((error: any) => {
              console.error(`❌ [Discovery] IAM security scan failed:`, awsErrorForLog(error));
              errors.push(`IAM security scan: ${stepCode(jobId, organizationId, 'IAM security scan', error)}`);
              return { category: 'iam' as const, complete: false, issues: [] };
            });

          const findingsRepo = new AccountSecurityFindingsRepository();
          const findings = AccountSecurityFindingsRepository.fromComplianceIssues(
            [...networkingObservation.issues, ...iamObservation.issues],
            awsClients.region
          );
          const completeCategories: AccountFindingCategory[] = [
            ...(networkingObservation.complete ? (['networking'] as const) : []),
            ...(iamObservation.complete ? (['iam'] as const) : []),
          ];
          // Networking findings are resolved in the region the security groups were
          // listed in only (the repository's region limit). F10: fenced inside, on the
          // repository's own connection; both AWS scans above are done before it.
          scan.checkpoint();
          ({ active, resolved } = await scan.watch(() =>
            findingsRepo.reconcileScan(organizationId, scanStartedAt, findings, completeCategories, awsClients.region, scan.lease)
          ));
          networkingComplete = networkingObservation.complete;
          iamComplete = iamObservation.complete;
        }

        const fullyComplete = networkingComplete && iamComplete;
        if (!fullyComplete) {
          complianceScanCompleted = false;
        }
        securityAuditService
          .record({
            organizationId,
            action: fullyComplete ? 'security.scan.completed' : 'security.scan.partial',
            metadata: { active, resolved, networkingComplete, iamComplete },
          })
          .catch(() => {});

        console.log(
          `✅ [Discovery] Account-level security scan ${fullyComplete ? 'complete' : 'partial'} (${active} active, ${resolved} resolved)`
        );
      } catch (error: any) {
        abortIfLeaseLost(error);
        console.error(`❌ [Discovery] Account-level security scan failed:`, awsErrorForLog(error));
        errors.push(`Account-level security scan: ${stepCode(jobId, organizationId, 'Account-level security scan', error)}`);
        complianceScanCompleted = false;
        securityAuditService
          .record({ organizationId, action: 'security.scan.failed', metadata: { error_code: auditErrorCode(error) } })
          .catch(() => {});
      }

      // Orphaned-resource detection: identify stopped/unused resources from what's
      // already synced, persisting real is_orphaned / orphaned_monthly_savings instead
      // of the stubbed always-0 orphaned_count.
      try {
        if (scanDeadline && !scanDeadline.mayStart('orphans')) throw new ScanDeadlineError('orphans');
        console.log(`🔎 [Discovery] Running orphaned-resource detection...`);
        scan.checkpoint();
        const detector = new OrphanedResourceDetectorService(client);
        const orphaned = await detector.detectOrphaned(organizationId);

        // One statement for the whole organization (multi-region plan M4, P-4): every
        // row's flag and savings are set together, so no reader ever sees them all
        // cleared, and a failure leaves every row as it was. F11: fenced.
        await fenced(() => this.writeOrphanFlags(client, organizationId, orphaned));

        console.log(`✅ [Discovery] Orphaned-resource detection complete (${orphaned.length} found)`);
      } catch (error: any) {
        abortIfLeaseLost(error);
        if (isScanDeadline(error)) {
          console.warn(`⚠️  [Discovery] scan_deadline: orphaned-resource detection not started`);
        } else {
          console.error(`❌ [Discovery] Orphaned-resource detection failed:`, awsErrorForLog(error));
          errors.push(`Orphaned detection: ${stepCode(jobId, organizationId, 'Orphaned detection', error)}`);
        }
        complianceScanCompleted = false;
      }

      // Cost optimization analysis: run the same CloudWatch/EC2/RDS checks the manual
      // "Analyze Costs" button triggers, persisting real cost_recommendations instead
      // of leaving the table permanently empty (it previously had no automatic trigger).
      let costAnalysisCompleted = false;
      const costRuns = new CostAnalysisRunsRepository();
      let costRunId: string | undefined;
      let costPassCalls: CloudWatchCallCounter | undefined;
      // PR 1b, M-2: past the scan deadline the cost analysis is not started (no run row).
      const costMayStart = !scanDeadline || scanDeadline.mayStart('cost');
      if (costMayStart) try {
        // Created under the scan lease's fence (AWS connect PR C): a stale worker creates no run row.
        costRunId = (await costRuns.createFenced(organizationId, { source: 'discovery', discoveryJobId: jobId, leaseAcquiredAt: scan.lease.acquiredAt }, { lease: scan.lease })).id;
      } catch (trackingError: any) {
        abortIfLeaseLost(trackingError);
        console.error(`[Discovery] Could not create the cost analysis run record (non-fatal):`, awsErrorForLog(trackingError));
      }
      try {
        if (!costMayStart) throw new ScanDeadlineError('cost');
        console.log(`🔎 [Discovery] Running cost optimization analysis...`);
        await scan.recheck();
        // PR 1b: a multi-region scan counts the cost pass's CloudWatch calls (home region's log line).
        if (scanDeadline) costPassCalls = new CloudWatchCallCounter();
        // Multi-region PR-3: the cost pass's AWS attempts in a sink of their own (both modes).
        const analyze = () =>
          scanDeadline
            ? costOptimizationService.analyzeAllResources(organizationId, scanContext, { signal: scanDeadline.signal, onCall: costPassCalls!.onCall, checkpoint: () => scan.checkpoint() })
            : costOptimizationService.analyzeAllResources(organizationId, scanContext, { checkpoint: () => scan.checkpoint() });
        const { observations, riRecommendations, riSucceeded, riFailureReason, homeRegion, awsAccountId } = await (observer ? observer.inCostPass(analyze) : analyze());
        // Stopped while it ran (PR 1b, M-2): its answers are incomplete, nothing of it is stored.
        if (scanDeadline?.stoppedDuring('cost')) throw new ScanDeadlineError('cost');
        // The home-listed detectors' rows are reconciled in the region they listed.
        const costScope = { homeRegion: homeRegion ?? awsClients.region, awsAccountId };

        const recommendationsRepo = new CostRecommendationsRepository();

        // Occurrence-lifecycle reconciliation for the 3 resource-level
        // detectors -- mirrors the manual /api/cost-recommendations/analyze
        // path (cost-recommendations.controller.ts): suppresses an unchanged
        // Resolve/Dismiss'd finding instead of resurrecting it every scan.
        // F12: fenced inside, after the detectors' AWS calls above.
        scan.checkpoint();
        const reconciled = await scan.watch(() =>
          recommendationsRepo.reconcileActiveRecommendations(organizationId, observations, costScope, scan.lease, costRunId ?? null)
        );
        const nonRIInsertedCount = reconciled.insertedCount;
        let costCounts = reconciled.counts;

        // Reserved Instance Opportunities stay on delete+recreate -- excluded from
        // the occurrence lifecycle, see cost-optimization.service.ts -- but only
        // when the RI check completed: a failed check is no answer, and the stored
        // RI rows stay as they are. Delete and insert share one transaction.
        let riInsertedCount = 0;
        if (riSucceeded) {
          // F13: fenced inside.
          const replaced = await scan.watch(() =>
            recommendationsRepo.replaceReservedInstanceRecommendations(organizationId, costScope, riRecommendations, scan.lease)
          );
          riInsertedCount = replaced.insertedCount;
          costCounts = costCounts && replaced.counts ? addReconcileCounts(costCounts, replaced.counts) : undefined;
        }

        const insertedCount = nonRIInsertedCount + riInsertedCount;
        const totalFound = observations.reduce((sum, o) => sum + o.recommendations.length, 0) + riRecommendations.length;

        // first_insight_generated: mirrors the manual /api/cost-recommendations/analyze
        // path (cost-recommendations.controller.ts) so an org whose first-ever
        // recommendations arrive from this scheduled scan -- not a manual click --
        // still fires the funnel event. Guarded once-per-org by trackFunnelEventOnce,
        // so a later scan (manual or scheduled) for the same org never re-fires it.
        if (insertedCount > 0) {
          const stats = await recommendationsRepo.getStats(organizationId);
          await trackFunnelEventOnce({
            organizationId,
            eventName: 'first_insight_generated',
            properties: {
              recommendationCount: insertedCount,
              totalMonthlySavings: stats.total_potential_savings,
            },
          });
        }

        const costSummary = summarizeDetectors(observations, riSucceeded, riRecommendations, riFailureReason);
        const costDetail = { summary: costSummary, counts: costCounts ?? null };

        if (costSummary.state === 'failed') {
          // No detector completed: a failure, never "found nothing".
          console.error(`❌ [Discovery] Cost optimization analysis failed: no check completed`);
          errors.push(`Cost analysis: ${COST_NO_CHECK_COMPLETED}`);
          if (costRunId) {
            await costRuns.markFailed(costRunId, organizationId, 'COST_CHECKS_FAILED: no cost check completed', costDetail).catch((trackingError: any) => {
              console.error(`[Discovery] Could not record the failed cost analysis run (non-fatal):`, awsErrorForLog(trackingError));
            });
          }
        } else {
          console.log(`✅ [Discovery] Cost optimization analysis complete (${totalFound} opportunities found)`);
          console.log(
            `[Discovery] Cost analysis ${costSummary.state}: detected ${costCounts?.detected ?? 'unrecorded'}, persisted ${costCounts?.persisted ?? 'unrecorded'}, ` +
            `suppressed ${costCounts ? costCounts.suppressedResolved + costCounts.suppressedDismissed : 'unrecorded'}, ` +
            `failed checks ${costSummary.failedDetectorCount}, unknown resources ${costSummary.unknownResourceCount}`
          );
          costAnalysisCompleted = true;
          if (costRunId) {
            try {
              const stats = await recommendationsRepo.getStats(organizationId);
              // Fenced with the scan lease (AWS connect PR B): a lost lease or a changed
              // connection records nothing here and stops the scan (the catch below
              // closes this run's own row as interrupted).
              await scan.watch(() =>
                costRuns.markFinished(costRunId!, organizationId, {
                  recommendationsFound: insertedCount,
                  totalPotentialSavings: stats.total_potential_savings,
                  ...costDetail,
                }, scan.lease)
              );
            } catch (trackingError: any) {
              abortIfLeaseLost(trackingError);
              console.error(`[Discovery] Could not record the finished cost analysis run (non-fatal):`, awsErrorForLog(trackingError));
            }
          }
        }
      } catch (error: any) {
        if (costRunId) {
          const closed = isLeaseLost(error) || isScanDeadline(error)
            ? costRuns.markInterrupted(costRunId, organizationId)
            : costRuns.markFailed(costRunId, organizationId, storedRunFailure(error, organizationId));
          await closed.catch((trackingError: any) => {
            console.error(`[Discovery] Could not record the failed cost analysis run (non-fatal):`, awsErrorForLog(trackingError));
          });
        }
        abortIfLeaseLost(error);
        if (isScanDeadline(error)) {
          // PR 1b, M-2: not a failure; cost_analysis_completed stays false.
          console.warn(`⚠️  [Discovery] scan_deadline: cost optimization analysis ${costMayStart ? 'stopped; nothing it found was stored' : 'not started'}`);
        } else {
          console.error(`❌ [Discovery] Cost optimization analysis failed:`, awsErrorForLog(error));
          errors.push(`Cost analysis: ${stepCode(jobId, organizationId, 'Cost analysis', error)}`);
        }
      }

      observer?.costPassSends(costPassCalls?.calls ?? null);
      // PR 1b: the home region's line, with the cost pass's own CloudWatch counts (null: it did not run).
      if (homeLogLine) {
        console.log(homeLogLine(costPassCalls ?? null));
        homeLogLine = undefined;
      }

      observer?.setPostRegionTimeouts(scanDeadline?.timeouts ?? []);
      // PR 1b, M-2: the steps after the regions the scan deadline did not let start or finish.
      if (scanDeadline && scanDeadline.timeouts.length > 0) {
        const phase = (wanted: string) => scanDeadline!.timeouts.filter((t) => t.phase === wanted).map((t) => t.step).join(', ') || 'none';
        console.warn(
          `⚠️  [Discovery] scan_deadline: org ${organizationId}: not started: ${phase('not_started')}; stopped: ${phase('not_finished')}; the regions' results are kept`
        );
        warnings.push(DISCOVERY_WARNING_SCAN_DEADLINE);
      }

      // A multi-region scan fails only when a global step failed (below, as before) or
      // when not one region could be checked (MR-D6, A3). A region's own failure is
      // recorded on its region row and as region_incomplete, never as a job error.
      const allRegionsFailed = !!multi && [...multi.records.map((record) => regionFailed(record.result)), ...multi.notStarted.map(() => true)].every(Boolean);
      if (allRegionsFailed) {
        console.error(`❌ [Discovery] No enabled region could be checked for org ${organizationId}`);
        errors.push(allRegionsFailedMessage(multi!.records.map((record) => record.failures), multi!.notStarted.length, organizationId));
      }
      // Default-on PR-1, D3 (founder ruling OD-3): the setting is read once, at the scan's
      // start, so a scan that started with multi-region on finishes the regions it started.
      // When it now reads OFF, the job records that with an internal code (no schema change,
      // no log line); the coverage and discover answers read the setting as it is now, so
      // such a scan is never presented as a complete multi-region scan.
      if (multiRegion) {
        const atEnd = await resolveMultiRegionDiscovery(client, organizationId, { awsAccountRowId: scanContext.awsAccountRowId }, { logLabel: null });
        if (!atEnd.effective) warnings.push(DISCOVERY_WARNING_MULTI_REGION_SWITCHED_OFF);
      }
      // A multi-region scan's regions can each report the same warning: each once.
      const jobWarningCodes: DiscoveryWarning[] = multi ? [...new Set(warnings)] : warnings;

      // A cost failure says the cost step failed, never that discovery did: it stays in
      // the job's error text, but does not set the job's status, which other pages read
      // as discovery's own. cost_analysis_completed and the run record carry it.
      // Region-access PR (b), B2: a failed Resource Explorer call ("Resource Explorer: ...",
      // without the flag) is an optional source's failure: kept in the job's internal error
      // text, said by the job's warning, and it no longer fails the job. Every other
      // failure (the own listings, storing, reconciling) still does.
      const discoveryFailed = errors.some(
        (message) => !message.startsWith('Cost analysis: ') && !message.startsWith(RESOURCE_EXPLORER_CALL_ERROR_PREFIX)
      );
      // The job's error text (R1, founder decision Nov 14): with the multi-region flag on,
      // the home region's EC2 and RDS listing errors are added, in the format the
      // Operational Health readiness gate reads ("EC2: ...", "RDS: ..."), so a home-region
      // failure blocks that type's readiness as it does without the flag. They do not
      // fail the job (A3; discoveryFailed above is decided without them). Another region's
      // errors are never written here.
      const jobErrors: string[] = multi ? [...errors, ...multi.homeReadinessErrors] : errors;

      // Update job status
      console.log(`\n📊 [Discovery] Discovery Summary:`);
      console.log(`  - Subscription tier: ${tier}`);
      console.log(`  - Total resources discovered (new): ${totals.created}`);
      console.log(`  - Total resources updated: ${totals.updated}`);
      console.log(`  - Total resources: ${totals.created + totals.updated}`);
      console.log(`  - Resources newly terminated (reconciliation): ${resourcesTerminated}`);

      if (skippedTypes.length > 0) {
        console.log(`  - ⏭️  Resource types skipped (tier limitation): ${skippedTypes.join(', ')}`);
        console.log(`  - 💡 Upgrade to access: ${skippedTypes.join(', ')}`);
      }

      if (errors.length > 0) {
        console.log(`  - Errors encountered: ${errors.length}`);
        errors.forEach((err, idx) => {
          // The step label only ("S3", "Cost analysis", ...): the text after it can be AWS's message (S-1).
          console.log(`    ${idx + 1}. ${err.split(':', 1)[0]}`);
        });
      }
      if (jobWarningCodes.length > 0) {
        console.log(`  - Warnings: ${jobWarningCodes.join(', ')}`);
      }

      if (!multi) {
        // No Resource Explorer outcome: the home region has no index, so no search was made.
        const homeOutcomes = resourceExplorerOutcome ? [...ownOutcomes, resourceExplorerOutcome] : ownOutcomes;
        // Every home-region listing has finished: its scan status (M5b, F18).
        await this.recordHomeRegionStatus(client, scan, jobId, awsClients.region, organizationId, homeOutcomes);
        // The same listings, saved per source for the connection, and the policy compare
        // when one was refused (AWS connect PR D1, CP-D11, D1-D9). Fail-soft.
        await this.recordScanSources(client, scan, jobId, scanContext, awsClients, organizationId, homeOutcomes);
      } else {
        // Each region's status was written when it finished (scanRegions). The connection's
        // saved sources stay what they were: the home region's listings, S3 and CloudFront.
        const homeRecord = multi.records.find((record) => record.region === scanContext.region);
        await this.recordScanSources(client, scan, jobId, scanContext, awsClients, organizationId, [...(homeRecord?.outcomes ?? []), ...ownOutcomes]);
      }

      // The job's final status, in one fenced transaction (AWS connect PR B): a worker
      // whose lease or AWS connection is no longer current never marks its job
      // completed; the lease-lost path below closes it instead. Only a row still
      // 'running' is finished, so a newer scan's recovery is never overwritten.
      // The warnings column (multi-region M3) holds every code; error_message still
      // carries the legacy ones for one release (discovery-warnings.ts). A database
      // without the column keeps working from error_message alone.
      const warningsColumn = await this.discoveryWarningsColumnExists(client);
      // Multi-region PR-3: whether this UPDATE closed the job row (none: a newer scan's recovery did).
      let closedRows = 0;
      scan.checkpoint();
      await fenced(async () => {
        const finished = await client.query(
          `UPDATE resource_discovery_jobs
           SET status = $1, completed_at = NOW(), resources_discovered = $2, resources_updated = $3, resources_deleted = $4, error_message = $5, compliance_scan_completed = $6, cost_analysis_completed = $7
           WHERE id = $8 AND status = 'running'`,
          [
            discoveryFailed ? 'failed' : 'completed',
            totals.created,
            totals.updated,
            resourcesTerminated,
            joinDiscoveryMessage(jobErrors, jobWarningCodes),
            complianceScanCompleted,
            costAnalysisCompleted,
            jobId
          ]
        );
        if (warningsColumn && (finished.rowCount ?? 0) > 0) {
          await client.query(
            `UPDATE resource_discovery_jobs SET warnings = $1::jsonb WHERE id = $2`,
            [discoveryWarningsColumn(jobWarningCodes), jobId]
          );
        }
        // A multi-region scan's job lists the regions it scanned (those it started).
        if (multi && (finished.rowCount ?? 0) > 0) {
          await client.query(`UPDATE resource_discovery_jobs SET regions = $1 WHERE id = $2`, [multi.records.map((record) => record.region), jobId]);
        }
        closedRows = finished.rowCount ?? 0;
      });

      // Multi-region PR-3 (rulings Q2, Q8): the outcome as the job row now says it (its status
      // and its region_incomplete warning), then the region history: once, in its own
      // statement after the final status, only on the row this scan closed. Fail-soft: it
      // never changes the job.
      if (observer) {
        observer.jobRowClosed = closedRows > 0;
        measureScan(organizationId, 'finish', () =>
          observer!.finish(ScanObserver.completedOutcome(jobWarningCodes.includes(DISCOVERY_WARNING_REGION_INCOMPLETE), discoveryFailed, allRegionsFailed))
        );
        if (observer.jobRowClosed) await this.recordRegionHistory(client, observer, jobId, organizationId, pr3Columns);
      }

      if (errors.length > 0) {
        console.log(`⚠️  [Discovery] Completed with errors`);
      } else {
        console.log(`🎉 [Discovery] AWS resource discovery completed successfully!\n`);
      }

      // Funnel: "resources actually persisted" is the correct completion
      // signal here, not this job's own status column -- errors.length > 0
      // marks the whole job 'failed' even when the core resource scans
      // succeeded (e.g. a missing peripheral IAM permission for the
      // compliance/security sub-scans), the exact reason onboarding.service
      // .ts already checks aws_resources existence directly instead of
      // trusting this status. aws_resources remains the authoritative
      // product state; this only decides whether the one-time funnel event
      // fires, guarded per-org so rescans/retries never re-fire it.
      if (totals.created > 0 || totals.updated > 0) {
        await trackFunnelEventOnce({
          organizationId,
          eventName: 'discovery_completed',
          properties: { resourcesDiscovered: totals.created, resourcesUpdated: totals.updated },
        });
      }

      const result: DiscoveryResult = {
        job_id: jobId,
        resources_discovered: totals.created,
        resources_updated: totals.updated,
        resources_deleted: resourcesTerminated,
        errors: jobErrors,
        warnings: jobWarningCodes,
        ...(allRegionsFailed ? { failed: true } : {})
      };
      return withMultiRegionAtStart(result, multiRegion);
    } catch (error: any) {
      if (isScanAlreadyRunning(error)) {
        // Nothing was written: no job row, no lease. The caller skips or joins.
        console.log(`⏭️  [Discovery] A scan for org ${organizationId} is already running; this one did not start`);
        throw error;
      }
      if (isAwsAccountNotConnected(error)) {
        // Refused (PR1): nothing was written. The caller answers 409 NOT_CONNECTED.
        console.log(`⏭️  [Discovery] Org ${organizationId} has no connected AWS account; the scan was not started, nothing written`);
        throw error;
      }
      if (isWorkspaceNotActive(error)) {
        // Refused (soft-delete PR 1): nothing was written.
        console.log(`⏭️  [Discovery] Org ${organizationId} is not an active workspace; the scan was not started, nothing written`);
        throw error;
      }
      if (isLeaseLost(error)) {
        // Another scan took over (or the lease expired, aged out, or the account
        // changed): nothing more is written. The scan's own rows record why.
        console.error(`⚠️  [Discovery] Scan lease lost (${error.reason}); stopped, nothing more written`);
        if (openFrameworkScan) await this.failFrameworkEvaluation(client, organizationId, openFrameworkScan);
        if (jobId!) await this.recordLeaseLost(client, jobId, error.reason).catch((recordError: any) => {
          console.error(`[Discovery] Could not record the lost lease on job ${jobId}:`, awsErrorForLog(recordError));
        });
        // Multi-region PR-3: a region running when the lease went is interrupted, one never
        // started not attempted. The history is written only on a row now 'failed': a worker
        // that lost its lease never records a completed scan.
        if (observer) {
          const stop = error.reason === 'account_changed' ? 'account_changed' : 'lease_lost';
          measureScan(organizationId, 'finish', () => observer!.finish(stop, stop));
          if (jobId!) await this.recordRegionHistory(client, observer, jobId, organizationId, pr3Columns);
        }
        throw error;
      }
      // The error's name and its stack frames only: never its message (S-1).
      console.error(`\n❌ [Discovery] Fatal error during discovery:`, awsErrorForLog(error));
      console.error(`Stack trace:`, errorStackFrames(error));

      // Update job as failed. error_message is shown to the organization
      // (GET /api/aws-resources/discovery/jobs), so it carries a fixed message,
      // never error.message: that can hold internal tags, ARNs, account IDs or
      // raw AWS text. The full error is logged above.
      if (jobId!) {
        // Its own row, only while still running: a newer scan's recovery stands.
        await client.query(
          `UPDATE resource_discovery_jobs
           SET status = $1, completed_at = NOW(), error_message = $2
           WHERE id = $3 AND status = 'running'`,
          ['failed', fatalDiscoveryErrorMessage(error, organizationId), jobId]
        );
        // Multi-region PR-3: the regions as they ended, the others stopped; only on a 'failed' row.
        if (observer) {
          measureScan(organizationId, 'finish', () => observer!.finish('failed'));
          await this.recordRegionHistory(client, observer, jobId, organizationId, pr3Columns);
        }
      }
      throw error;
    } finally {
      // A scan that stopped before its cost pass still logs its home region (no cost counts).
      if (homeLogLine) console.log(homeLogLine(null));
      // Multi-region PR-3 (ruling Q3): one summary line per scan that opened its job row, both modes.
      if (observer) {
        scansInProgress--;
        // Review L-5: guarded, so neither can keep the lease below from being released or
        // replace the scan's own error.
        measureScan(organizationId, 'finish', () => observer!.finish('failed')); // no-op: every path above finished it already
        measureScan(organizationId, 'summary', () => console.log(observer!.summaryLine()));
      }
      scanDeadline?.stop();
      // Every path: the heartbeat stops and the lease is released (or expires).
      await session?.end();
      client.release();
    }
  }

  /**
   * Lists the account's regions and records them (multi-region plan M5a,
   * m5-plan.md §2-3): one DescribeRegions call on the home-region EC2 client,
   * then one fenced write (F17). Fail-soft: a denied, timed-out, failed or
   * invalid listing, or a failed write, is logged (organization id and error
   * type only) and the scan continues unchanged -- no job error, no warning
   * code, nothing written, the last stored list kept. A lost lease or an
   * ambiguous account still stops the scan, as at every other step.
   */
  private async recordAccountRegions(
    client: PoolClient,
    scan: LeaseSession,
    ec2: EC2Client,
    homeRegion: string,
    organizationId: string
  ): Promise<void> {
    const listed = await describeAccountRegions(ec2, homeRegion);
    if (!listed.ok) {
      console.warn(
        `⚠️  [Discovery] region_list_${listed.reason}: org ${organizationId} (${listed.detail}); the region list was not updated, the scan continues`
      );
      return;
    }
    if (listed.dropped > 0) {
      // The count only: names AWS supplied are never logged.
      console.warn(`⚠️  [Discovery] region_list_names_dropped: org ${organizationId}: ${listed.dropped} region name(s) not recorded`);
    }
    try {
      scan.checkpoint();
      const written = await scan.watch(() => recordRegionList(client, scan.lease, listed.regions));
      console.log(`🗺️  [Discovery] Region list recorded (${written} regions, ${listed.regions.filter((r) => r.enabled).length} enabled)`);
    } catch (error: unknown) {
      abortIfLeaseLost(error);
      console.warn(
        `⚠️  [Discovery] region_list_write_failed: org ${organizationId} (${error instanceof Error ? error.name : 'unknown error'}); the scan continues`
      );
    }
  }

  /**
   * Records the home region's scan status (multi-region plan M5b, m5-plan.md
   * §13) from the home region's listings, in one fenced write (F18). Nothing is
   * written when no listing counts or the home region has no row (its list was
   * never stored). Fail-soft: any other failed write is logged once (organization
   * id, job id, home region and error type only; region-access PR (b), B3) and the
   * scan goes on unchanged. A lost lease or an
   * ambiguous account still stops the scan, as at every other step.
   */
  private async recordHomeRegionStatus(
    client: PoolClient,
    scan: LeaseSession,
    jobId: string,
    homeRegion: string,
    organizationId: string,
    outcomes: readonly SourceOutcome[]
  ): Promise<void> {
    const result = homeRegionScanStatus(outcomes);
    if (!result) return;
    let written: number;
    try {
      scan.checkpoint();
      written = await scan.watch(() => recordHomeRegionScanStatus(client, scan.lease, { region: homeRegion, jobId, result }));
    } catch (error: unknown) {
      abortIfLeaseLost(error);
      console.warn(
        `⚠️  [Discovery] region_status_write_failed: org ${organizationId} job ${jobId} region ${homeRegion} (${error instanceof Error ? error.name : 'unknown error'}); the scan continues`
      );
      return;
    }
    if (written === 0) {
      console.warn(
        `⚠️  [Discovery] region_status_not_recorded: org ${organizationId} job ${jobId} region ${homeRegion} (no home-region row, or a newer scan's status); the scan continues`
      );
      return;
    }
    console.log(`🗺️  [Discovery] Home region scan status recorded (${result.status}${result.errorCode ? `, ${result.errorCode}` : ''})`);
  }

  /**
   * Saves how each of the 8 listing sources fared (AWS connect PR D1, CP-D11) in one
   * fenced write under the scan lease, then, when any of them was refused
   * (AccessDenied), compares the role's policies once with the scan's own IAM
   * client, unless the last compare is under an hour old (D1-D9). Never the
   * probes: they run only at connect and on Check again. Fail-soft: a failure is
   * logged by name and the scan goes on; a lost lease still stops it.
   */
  private async recordScanSources(
    client: PoolClient,
    scan: LeaseSession,
    jobId: string,
    scanContext: ScanContext,
    awsClients: AWSClients,
    organizationId: string,
    // Region-access PR (b): a Resource Explorer outcome carries its refused call (operation).
    outcomes: readonly RegionSourceOutcome[]
  ): Promise<void> {
    try {
      scan.checkpoint();
      await scan.fenced(client, () =>
        saveScanSources(client, organizationId, scanContext.awsAccountRowId, { outcomes, jobId, at: new Date() })
      );
    } catch (error: unknown) {
      abortIfLeaseLost(error);
      logChecksWriteFailure('scan sources', organizationId, error);
    }
    if (!outcomes.some((o) => o.source in SAVED_SCAN_SOURCES && o.status === 'denied')) return;
    try {
      const row = await readConnectionChecksOrNull(client, organizationId, scanContext.awsAccountRowId);
      if (!scanCompareDue(row, new Date()) || !awsClients.iam) return;
      const result = await compareRolePolicies({
        iam: awsClients.iam,
        roleArn: scanContext.roleArn,
        accountId: scanContext.awsAccountId,
        context: `Scan org ${organizationId}`,
      });
      scan.checkpoint();
      await savePolicyResult(organizationId, scanContext.connectionIdentity, scanContext.awsAccountRowId, {
        result,
        at: new Date(),
        trigger: 'scan_access_denied',
      });
    } catch (error: unknown) {
      abortIfLeaseLost(error);
      logChecksWriteFailure('policy compare after a refused listing', organizationId, error);
    }
  }

  /**
   * The job row of a scan that lost its lease (plan §4.2, Q3): failed, with the
   * approved lease-lost text and the unrendered scan_lease_lost warning (warnings
   * column only). When the reason is that the AWS connection changed (AWS connect
   * PR B, prB-plan.md D4), the approved interrupted text instead ("another scan
   * took over" would be false) and the unrendered connection_changed warning.
   * Unfenced: it is this worker's own row, created under its own connection, and
   * says something true. Only a row still 'running' is closed, so a newer scan's
   * recovery or status is never overwritten.
   */
  private async recordLeaseLost(client: PoolClient, jobId: string, reason: LeaseLossReason): Promise<void> {
    const connectionChanged = reason === 'account_changed';
    const closed = await client.query(
      `UPDATE resource_discovery_jobs SET status = 'failed', completed_at = NOW(), error_message = $1 WHERE id = $2 AND status = 'running'`,
      [connectionChanged ? DISCOVERY_INTERRUPTED_MESSAGE : DISCOVERY_LEASE_LOST_MESSAGE, jobId]
    );
    if ((closed.rowCount ?? 0) > 0 && (await this.discoveryWarningsColumnExists(client))) {
      await client.query(`UPDATE resource_discovery_jobs SET warnings = $1::jsonb WHERE id = $2`, [
        discoveryWarningsColumn([connectionChanged ? DISCOVERY_WARNING_CONNECTION_CHANGED : DISCOVERY_WARNING_SCAN_LEASE_LOST]),
        jobId,
      ]);
    }
  }

  /** The organization's orphan flags, in one statement (P-4); database statements only (F11 runs it fenced). */
  private async writeOrphanFlags(
    client: PoolClient,
    organizationId: string,
    orphaned: Array<{ resource: { id: string }; potential_savings: number }>
  ): Promise<void> {
    await client.query(
      `UPDATE aws_resources
          SET is_orphaned = (id = ANY($2::uuid[])),
              orphaned_monthly_savings = COALESCE(($3::numeric[])[array_position($2::uuid[], id)], 0)
        WHERE organization_id = $1`,
      [organizationId, orphaned.map((o) => o.resource.id), orphaned.map((o) => o.potential_savings)]
    );
  }

  /**
   * Per-resource work at the call policy's concurrency, or, in a multi-region scan, at
   * the region's pool, which its throttle breaker can lower while the work runs.
   */
  private mapPerResource<T, R>(items: readonly T[], concurrency: (() => number) | undefined, work: (item: T) => Promise<R>): Promise<R[]> {
    return concurrency ? mapWithDynamicConcurrency(items, concurrency, work) : mapWithConcurrency(items, this.callPolicy.concurrency, work);
  }

  /**
   * Upserts `items` in fenced transactions of UPSERT_BATCH_SIZE (F5). Each batch's
   * counts are added to `totals` once it has committed, so a later batch that fails
   * (and throws) leaves the earlier batches counted.
   *
   * Multi-region PR-3 (founder ruling Q7): with a region's `run`, the same committed
   * counts are also that region's resources added ('created': the row did not exist) and
   * updated (already present). `totals` is counted exactly as before.
   */
  private async upsertFenced<T>(
    fenced: Fenced,
    organizationId: string,
    items: readonly T[],
    arnOf: (item: T) => string,
    upsert: (item: T, client: PoolClient, accountKey: AccountKeySql) => Promise<'created' | 'updated' | 'skipped'>,
    totals: { created: number; updated: number },
    run?: { resourcesAdded: number; resourcesUpdated: number }
  ): Promise<void> {
    for (let start = 0; start < items.length; start += UPSERT_BATCH_SIZE) {
      const batch = items.slice(start, start + UPSERT_BATCH_SIZE);
      const batchCounts = await fenced(async (client) => {
        const c = { created: 0, updated: 0 };
        // Rows stored before the account was recorded become this account's: it just listed them.
        const accountKey = await claimUnattributed(client, 'aws_resources', organizationId, 'resource_arn = ANY($2::text[])', [batch.map(arnOf)]);
        for (const item of batch) {
          const result = await upsert(item, client, accountKey);
          if (result === 'created') c.created++;
          else if (result === 'updated') c.updated++;
        }
        return c;
      });
      totals.created += batchCounts.created;
      totals.updated += batchCounts.updated;
      if (run) {
        run.resourcesAdded += batchCounts.created;
        run.resourcesUpdated += batchCounts.updated;
      }
    }
  }

  /**
   * Discover EC2 instances
   */
  private async discoverEC2Instances(
    organizationId: string,
    ec2Client: EC2Client,
    region: string,
    accountId: string | undefined,
    checkBackupEvidence: (resourceArn: string) => Promise<BackupEvidenceResult>,
    onListing?: ListingObserver,
    // A multi-region scan's region pool (RegionRun.concurrency, its throttle breaker).
    concurrency?: () => number
  ): Promise<CreateAWSResourceInput[]> {
    const listing = await listAllPages('EC2 instances: DescribeInstances', async (token) => {
      const page = await ec2Client.send(new DescribeInstancesCommand({ NextToken: token }));
      return { items: (page.Reservations || []).flatMap((reservation) => reservation.Instances || []), nextToken: page.NextToken };
    });
    onListing?.(listing);
    const instances: Instance[] = listing.items;
    this.logIfPaginated('EC2 instances', listing.pages, instances.length);

    const volumeEncryptionMap = await this.getVolumeEncryptionMap(ec2Client, instances);
    // One read for the region, and only when an instance has a group to look up.
    const securityGroups = instances.some((instance) => (instance.SecurityGroups || []).length > 0)
      ? await this.readSecurityGroups(ec2Client, region)
      : new Map<string, SecurityGroupRules>();

    // One unit of work per instance, a bounded number at a time (utils/awsCallPolicy.ts).
    const resources = await this.mapPerResource(instances, concurrency, async (instance): Promise<CreateAWSResourceInput | null> => {
      if (!instance.InstanceId) return null;

      const tags = this.extractTags(instance.Tags);
      const name = tags.Name || instance.InstanceId;

      const metadata: EC2InstanceMetadata = {
        instance_type: instance.InstanceType || 'unknown',
        platform: instance.Platform,
        vpc_id: instance.VpcId,
        subnet_id: instance.SubnetId,
        public_ip: instance.PublicIpAddress,
        private_ip: instance.PrivateIpAddress,
        availability_zone: instance.Placement?.AvailabilityZone,
        launch_time: instance.LaunchTime?.toISOString(),
        // The state exactly as AWS reports it (status maps stopping and shutting-down to 'stopped'):
        // only "stopped" reads "Not running" in the inventory pricing rule (placeholder-costs ruling 8).
        instance_state: instance.State?.Name ?? null,
        tags_state: 'observed',
      };

      // What the instance's security groups show, read in the region it was listed in.
      // Recorded on every discovery, whether or not the instance has a public IP, and
      // graded by ComplianceScannerService.checkPublicAccess.
      const securityGroupIds = (instance.SecurityGroups || []).map((group) => group.GroupId).filter((id): id is string => !!id);
      const exposure: NetworkExposure = evaluateNetworkExposure(securityGroupIds, securityGroups);
      metadata.security_group_ids = securityGroupIds;
      metadata.network_exposure = exposure;

      // Security Truthfulness #41: has_backup is real AWS Backup recovery-point evidence,
      // never a hardcoded value. A real ARN (with the actual account ID) is required for
      // the AWS Backup API call -- resource_arn below uses a wildcard account segment and
      // is not usable for this lookup. Without a known account ID, the answer is
      // genuinely unknown -- never fabricated as false, and no AWS call is even attempted.
      const realInstanceArn = accountId ? `arn:aws:ec2:${region}:${accountId}:instance/${instance.InstanceId}` : null;
      const hasBackup: BackupEvidenceResult = realInstanceArn ? await checkBackupEvidence(realInstanceArn) : null;

      return {
        organization_id: organizationId,
        resource_arn: `arn:aws:ec2:${region}:*:instance/${instance.InstanceId}`,
        resource_id: instance.InstanceId,
        resource_name: name,
        resource_type: 'ec2',
        region,
        tags,
        metadata,
        status: this.mapEC2Status(instance.State?.Name),
        estimated_monthly_cost: this.estimateEC2Cost(instance.InstanceType || 'unknown'),
        is_encrypted: this.checkEC2Encryption(instance, volumeEncryptionMap),
        is_public: !!instance.PublicIpAddress,
        has_backup: hasBackup,
      };
    });

    return resources.filter((resource): resource is CreateAWSResourceInput => resource !== null);
  }

  /**
   * Discover EBS volumes (all states, not just unattached -- the
   * ebs_unattached analyzer in cost-optimization.service.ts filters for
   * State: 'available' itself via its own independent DescribeVolumes call,
   * same pattern as every other detector in that file. This discovery method
   * only populates aws_resources inventory).
   */
  private async discoverEBSVolumes(
    organizationId: string,
    ec2Client: EC2Client,
    region: string,
    accountId: string | undefined,
    checkBackupEvidence: (resourceArn: string) => Promise<BackupEvidenceResult>,
    onListing?: ListingObserver,
    // A multi-region scan's region pool (RegionRun.concurrency, its throttle breaker).
    concurrency?: () => number
  ): Promise<CreateAWSResourceInput[]> {
    const listing = await listAllPages('EBS volumes: DescribeVolumes', async (token) => {
      const page = await ec2Client.send(new DescribeVolumesCommand({ NextToken: token }));
      return { items: page.Volumes || [], nextToken: page.NextToken };
    });
    onListing?.(listing);
    const volumes: Volume[] = listing.items;
    this.logIfPaginated('EBS volumes', listing.pages, volumes.length);

    // One unit of work per volume, a bounded number at a time (utils/awsCallPolicy.ts).
    const resources = await this.mapPerResource(volumes, concurrency, async (volume): Promise<CreateAWSResourceInput | null> => {
      if (!volume.VolumeId) return null;

      const tags = this.extractTags(volume.Tags);
      const name = tags.Name || volume.VolumeId;
      const attachment = (volume.Attachments || [])[0];

      const metadata: EBSVolumeMetadata = {
        volume_type: volume.VolumeType || 'unknown',
        size_gb: volume.Size || 0,
        iops: volume.Iops,
        throughput: volume.Throughput,
        availability_zone: volume.AvailabilityZone,
        attached: !!attachment,
        attached_instance_id: attachment?.InstanceId,
        tags_state: 'observed',
      };

      // Security Truthfulness #41: same real AWS Backup evidence model as EC2, plus the
      // parent-instance fallback -- AWS Backup can protect an EC2 instance as a whole,
      // implicitly covering its attached volumes, without a separate per-volume
      // protected-resource entry existing. Checking only the volume's own ARN would
      // under-report that valid coverage. No known account ID -> unknown, no AWS call.
      const volumeRegion = volume.AvailabilityZone?.slice(0, -1) || region;
      const realVolumeArn = accountId ? `arn:aws:ec2:${volumeRegion}:${accountId}:volume/${volume.VolumeId}` : null;
      const realParentInstanceArn = accountId && attachment?.InstanceId
        ? `arn:aws:ec2:${volumeRegion}:${accountId}:instance/${attachment.InstanceId}`
        : null;
      const hasBackup: BackupEvidenceResult = realVolumeArn
        ? await checkEBSBackupCoverage(checkBackupEvidence, realVolumeArn, realParentInstanceArn)
        : null;

      return {
        organization_id: organizationId,
        resource_arn: `arn:aws:ec2:${volume.AvailabilityZone?.slice(0, -1) || region}:*:volume/${volume.VolumeId}`,
        resource_id: volume.VolumeId,
        resource_name: name,
        resource_type: 'ebs',
        region,
        tags,
        metadata,
        status: this.mapEBSStatus(volume.State),
        estimated_monthly_cost: this.estimateEBSCost(volume.VolumeType, volume.Size || 0),
        // As DescribeVolumes reports it. A volume it reports nothing for is unknown,
        // never "not encrypted".
        is_encrypted: typeof volume.Encrypted === 'boolean' ? volume.Encrypted : null,
        // A volume has no network address: not applicable, recorded as false.
        is_public: false,
        has_backup: hasBackup,
      };
    });

    return resources.filter((resource): resource is CreateAWSResourceInput => resource !== null);
  }

  /**
   * Discover RDS database instances
   */
  private async discoverRDSDatabases(
    organizationId: string,
    rdsClient: RDSClient,
    region: string,
    onListing?: ListingObserver
  ): Promise<CreateAWSResourceInput[]> {
    const listing = await listAllPages('RDS instances: DescribeDBInstances', async (token) => {
      const page = await rdsClient.send(new DescribeDBInstancesCommand({ Marker: token }));
      return { items: page.DBInstances || [], nextToken: page.Marker };
    });
    onListing?.(listing);
    const dbInstances: DBInstance[] = listing.items;
    this.logIfPaginated('RDS instances', listing.pages, dbInstances.length);

    const resources: CreateAWSResourceInput[] = [];

    for (const dbInstance of dbInstances) {
      if (!dbInstance.DBInstanceIdentifier) continue;

      const tags = this.extractTags(dbInstance.TagList);
      const name = tags.Name || dbInstance.DBInstanceIdentifier;

      const metadata: RDSInstanceMetadata = {
        db_instance_class: dbInstance.DBInstanceClass || 'unknown',
        engine: dbInstance.Engine || 'unknown',
        engine_version: dbInstance.EngineVersion || 'unknown',
        allocated_storage: dbInstance.AllocatedStorage,
        multi_az: dbInstance.MultiAZ,
        publicly_accessible: dbInstance.PubliclyAccessible,
        vpc_id: dbInstance.DBSubnetGroup?.VpcId,
        tags_state: 'observed',
      };

      resources.push({
        organization_id: organizationId,
        resource_arn: dbInstance.DBInstanceArn || `arn:aws:rds:${region}:*:db:${dbInstance.DBInstanceIdentifier}`,
        resource_id: dbInstance.DBInstanceIdentifier,
        resource_name: name,
        resource_type: 'rds',
        region,
        tags,
        metadata,
        status: this.mapRDSStatus(dbInstance.DBInstanceStatus),
        estimated_monthly_cost: this.estimateRDSCost(dbInstance.DBInstanceClass || 'unknown'),
        // As DescribeDBInstances reports them. A field it leaves out is unknown, never false.
        is_encrypted: dbInstance.StorageEncrypted ?? null,
        is_public: dbInstance.PubliclyAccessible ?? null,
        has_backup: typeof dbInstance.BackupRetentionPeriod === 'number' ? dbInstance.BackupRetentionPeriod > 0 : null,
      });
    }

    return resources;
  }

  /**
   * Discover S3 buckets
   */
  private async discoverS3Buckets(
    organizationId: string,
    s3Client: S3Client,
    defaultRegion: string,
    s3ClientForRegion?: (region: string) => S3Client,
    // Receives the ARN of every listed bucket whose GetBucketLocation failed: its
    // returned region is then the home region, a guess, not the bucket's region.
    unlocatedBucketArns?: Set<string>,
    onListing?: ListingObserver
  ): Promise<CreateAWSResourceInput[]> {
    // ContinuationToken pages (added along with S3's 2023 quota increase to
    // 10,000 buckets/account; older accounts never see a token and this reads
    // exactly one page, identical to the prior single call).
    const listing = await listAllPages('S3 buckets: ListBuckets', async (token) => {
      const page = await s3Client.send(new ListBucketsCommand({ ContinuationToken: token }));
      return { items: page.Buckets || [], nextToken: page.ContinuationToken };
    });
    onListing?.(listing);
    const buckets: Bucket[] = listing.items;
    this.logIfPaginated('S3 buckets', listing.pages, buckets.length);

    // One unit of work per bucket, a bounded number at a time (utils/awsCallPolicy.ts).
    const resources = await mapWithConcurrency(buckets, this.callPolicy.concurrency, async (bucket): Promise<CreateAWSResourceInput | null> => {
      if (!bucket.Name) return null;

      // Security Truthfulness #40 (extended to S3): null means unknown/unavailable
      // evidence -- never coerce a failed AWS call into a confirmed negative. Only a
      // verified, specific AWS signal may set these to `false`.
      let isEncrypted: boolean | null = null;
      let isPublic: boolean | null = null;
      // The bucket's region, stored and used for every per-bucket read below. The home
      // region until GetBucketLocation answers; getBucketTags follows S3's redirect if
      // that turns out to be wrong.
      let bucketRegion = defaultRegion;
      // The client for the bucket's own region: S3 answers a bucket's configuration
      // there, so reads through a client for another region do not get the answer.
      let bucketClient = s3Client;
      let located = false;

      try {
        // Get bucket region. A legacy eu-west-1 bucket reports 'EU', normalized here.
        const locationCommand = new GetBucketLocationCommand({ Bucket: bucket.Name });
        const locationResponse = await s3Client.send(locationCommand);
        bucketRegion = regionFromLocationConstraint(locationResponse.LocationConstraint);
        located = true;
        bucketClient = this.s3ClientInRegion(s3Client, defaultRegion, s3ClientForRegion, bucketRegion);

        // Check encryption. AWS's well-known signal for "no default encryption
        // configured" is a ServerSideEncryptionConfigurationNotFoundError -- the S3
        // equivalent of GetBucketPolicy's NoSuchBucketPolicy (see
        // s3-security-evaluation.ts). Only that specific, confirmed-negative
        // error may set isEncrypted = false; any other error (AccessDenied,
        // throttling, a transient failure) leaves it null/unknown rather than
        // fabricating a "not encrypted" finding.
        try {
          const encryptionCommand = new GetBucketEncryptionCommand({ Bucket: bucket.Name });
          await bucketClient.send(encryptionCommand);
          isEncrypted = true;
        } catch (error: any) {
          isEncrypted = error.name === 'ServerSideEncryptionConfigurationNotFoundError' ? false : null;
        }

        // Check public access via bucket ACL. Unlike encryption, GetBucketAcl has no
        // "confirmed absent" error -- every bucket has an ACL, so any failure here
        // (AccessDenied, throttling, etc.) is a genuine unknown, never a confirmed
        // "not public".
        try {
          const aclCommand = new GetBucketAclCommand({ Bucket: bucket.Name });
          const aclResponse = await bucketClient.send(aclCommand);
          isPublic = (aclResponse.Grants || []).some(
            grant => grant.Grantee?.URI === 'http://acs.amazonaws.com/groups/global/AllUsers'
          );
        } catch (error: any) {
          isPublic = null;
        }
      } catch (error: any) {
        console.error(`[S3 Discovery] Error processing bucket ${bucket.Name}:`, awsErrorForLog(error));
      }
      if (!located) unlocatedBucketArns?.add(`arn:aws:s3:::${bucket.Name}`);

      // Real lifecycle status from AWS (see s3-lifecycle.util.ts) -- replaces
      // the old `lifecycle_rules: 0` placeholder that was never actually
      // queried. An 'unavailable' read (AccessDenied/throttling/etc.) is
      // stored as such, not silently written as "no rules".
      const lifecycleStatus = await getBucketLifecycleStatus(bucketClient, bucket.Name);

      // The bucket's tags, read in its own region. 'unavailable' (denied, throttled)
      // is recorded as such: the tags are then unknown, and no tag finding is raised.
      const bucketTags = await getBucketTags(
        (target) => (target === bucketRegion ? bucketClient : this.s3ClientInRegion(s3Client, defaultRegion, s3ClientForRegion, target)),
        bucket.Name,
        bucketRegion
      );
      if (bucketTags.state === 'unavailable') {
        console.error(`[S3 Discovery] Tags of bucket ${bucket.Name} could not be read (${bucketTags.reason}); recorded as unknown`);
      }

      const metadata: S3BucketMetadata = {
        creation_date: bucket.CreationDate?.toISOString(),
        tags_state: bucketTags.state,
        lifecycle_status: lifecycleStatus.state,
        ...(lifecycleStatus.state === 'has_lifecycle_rules' ? { lifecycle_rules: lifecycleStatus.enabledRuleCount } : {}),
        ...(lifecycleStatus.state === 'no_lifecycle_configuration' ? { lifecycle_rules: 0 } : {}),
      };

      return {
        organization_id: organizationId,
        resource_arn: `arn:aws:s3:::${bucket.Name}`,
        resource_id: bucket.Name,
        resource_name: bucket.Name,
        resource_type: 's3',
        region: bucketRegion,
        tags: bucketTags.state === 'observed' ? bucketTags.tags : {},
        metadata,
        // A bucket has no lifecycle status: see utils/resourceLifecycle.ts.
        status: storedStatusFor('s3', UNKNOWN_STATUS) as ResourceStatus,
        estimated_monthly_cost: this.estimateS3Cost(),
        is_encrypted: isEncrypted,
        is_public: isPublic,
        // Nothing reads a bucket's versioning or backups, so this is unknown.
        has_backup: null,
      };
    });

    return resources.filter((resource): resource is CreateAWSResourceInput => resource !== null);
  }

  /**
   * A scan whose account context could not be set up (AssumeRole failed, plan
   * M4b F4) records its failed job row under the scan lease of the account the
   * database names (leaseTargetFor, the rule ScanContext uses), then releases
   * it. Another worker holding that lease is mid-scan: nothing is written, so
   * its job stays the latest. With no account to lease (ambiguous, or an ARN
   * that names none) no scan of this organization can hold a lease either, and
   * the row is recorded as before.
   *
   * No eligible account at all (AwsAccountNotConnectedError, by class: it went
   * between runDiscovery's guard and ScanContext.forOrg) records nothing (PR1):
   * a scan of no account is a refused request, not a failed scan.
   */
  private async recordAccountContextFailure(
    client: PoolClient,
    organizationId: string,
    allowedTypes: ResourceType[],
    error: unknown
  ): Promise<void> {
    if (isAwsAccountNotConnected(error) || isWorkspaceNotActive(error)) return;
    const message = fatalDiscoveryErrorMessage(error, organizationId);
    const target = await leaseTargetFor(client, organizationId);
    if (!target) {
      await this.insertFailedJob(client, organizationId, allowedTypes, message);
      return;
    }
    const session = await openScanSession(this.pool, client, organizationId, target, this.leaseTiming);
    if (!session) {
      console.log(`⏭️  [Discovery] A scan for org ${organizationId} is already running; this attempt's failure is not recorded`);
      return;
    }
    try {
      await session.fenced(client, () => this.insertFailedJob(client, organizationId, allowedTypes, message));
    } catch (error: unknown) {
      // Lost already: another worker has it, so nothing is written. The account
      // context failure, not this, is what the caller is told.
      if (!isLeaseLost(error)) throw error;
      console.log(`⏭️  [Discovery] Scan lease lost before this attempt's failure was recorded; nothing written`);
    } finally {
      await session.end();
    }
  }

  /**
   * A job row recording an attempt that failed before the scan started (its account
   * context could not be set up): what the 'running' row updated to 'failed' used
   * to record. The organization's own row, and true. Database statements only:
   * recordAccountContextFailure writes it inside a fenced transaction under the
   * scan lease, and without a lease only when there is no account to lease.
   */
  private async insertFailedJob(client: PoolClient, organizationId: string, allowedTypes: ResourceType[], message: string): Promise<void> {
    await client.query(
      `INSERT INTO resource_discovery_jobs (organization_id, status, started_at, completed_at, resource_types, regions, error_message)
       VALUES ($1, 'failed', NOW(), NOW(), $2, $3, $4)`,
      [organizationId, allowedTypes, [], message]
    );
  }

  /** Whether resource_discovery_jobs has the warnings column (added by the multi-region M3 admin migration). */
  /**
   * Multi-region PR-3: whether resource_discovery_jobs has the two columns admin migration
   * 202612091400 adds. Read once per scan; a read that fails is "no", and the scan runs
   * as before.
   */
  private async discoveryJobPr3Columns(client: PoolClient): Promise<{ regionHistory: boolean; awsAccountId: boolean }> {
    try {
      const { rows } = await client.query(
        `SELECT attname::text AS attname FROM pg_attribute
          WHERE attrelid = to_regclass('resource_discovery_jobs') AND attname IN ('region_history', 'aws_account_id') AND NOT attisdropped`
      );
      const names = new Set((rows as { attname: string }[]).map((row) => row.attname));
      return { regionHistory: names.has('region_history'), awsAccountId: names.has('aws_account_id') };
    } catch (error: unknown) {
      console.warn(`⚠️  [Discovery] job_columns_unreadable: (${error instanceof Error ? error.name : 'unknown error'}); the scan continues without them`);
      return { regionHistory: false, awsAccountId: false };
    }
  }

  /**
   * Multi-region PR-3 (rulings Q2, Q6, Q8, D16): a multi-region scan's region history,
   * written once, in its own statement, never inside a fenced transaction. Only on this
   * job's own row, only while the row's status is the one the history's outcome means
   * (jobStatusOf: a completed outcome on a 'completed' row, every other on a 'failed'
   * row) and no history is stored yet. So the history never contradicts the job, and a
   * worker that lost its lease never writes one as if it completed. Fail-soft: a failure
   * is logged (organization id, job id and error name only), never thrown, and changes
   * nothing else.
   */
  private async recordRegionHistory(
    client: PoolClient,
    observer: ScanObserver,
    jobId: string,
    organizationId: string,
    columns: { regionHistory: boolean }
  ): Promise<void> {
    if (observer.historyRecorded !== null) return;
    // Review L-5: building the history is inside the fail-soft block too, so it can never
    // replace the scan's own result or error.
    try {
      const history = observer.history();
      if (!history) return;
      if (!columns.regionHistory) {
        observer.historyRecorded = false;
        return;
      }
      const status = jobStatusOf(history.outcome);
      const written = await client.query(
        `UPDATE resource_discovery_jobs SET region_history = $1::jsonb
          WHERE id = $2 AND organization_id = $3 AND status = $4 AND region_history IS NULL`,
        [JSON.stringify(history), jobId, organizationId, status]
      );
      observer.historyRecorded = (written.rowCount ?? 0) > 0;
      if (!observer.historyRecorded) {
        console.warn(`⚠️  [Discovery] region_history_not_recorded: org ${organizationId} job ${jobId} (no ${status} row without a history); the job is unchanged`);
      }
    } catch (error: unknown) {
      observer.historyRecorded = false;
      console.warn(
        `⚠️  [Discovery] region_history_not_recorded: org ${organizationId} job ${jobId} (${error instanceof Error ? error.name : 'unknown error'}); the job is unchanged`
      );
    }
  }

  private async discoveryWarningsColumnExists(client: PoolClient): Promise<boolean> {
    const { rows } = await client.query(
      `SELECT EXISTS (
         SELECT 1 FROM pg_attribute
          WHERE attrelid = to_regclass('resource_discovery_jobs') AND attname = 'warnings' AND NOT attisdropped
       ) AS present`
    );
    return rows[0]?.present === true;
  }

  /** Whether this organization's inventory already holds a row for `resourceArn`. */
  private async resourceStored(client: PoolClient, organizationId: string, resourceArn: string): Promise<boolean> {
    const { rowCount } = await client.query(
      `SELECT 1 FROM aws_resources WHERE organization_id = $1 AND resource_arn = $2`,
      [organizationId, resourceArn]
    );
    return (rowCount ?? 0) > 0;
  }

  /**
   * The S3 client for `region`: the home client for the home region (or when no
   * regional factory is available), otherwise the regional client.
   */
  private s3ClientInRegion(
    homeClient: S3Client,
    homeRegion: string,
    s3ClientForRegion: ((region: string) => S3Client) | undefined,
    region: string
  ): S3Client {
    return region === homeRegion || !s3ClientForRegion ? homeClient : s3ClientForRegion(region);
  }

  /**
   * Estimate monthly cost for S3 bucket
   * Fixed estimate (actual cost depends on storage and requests)
   */
  private estimateS3Cost(): number {
    return 5; // $5/month baseline estimate
  }

  /**
   * Logs only when a paginated list call actually followed more than one page —
   * lets a multi-page run be confirmed from logs alone, without noise on the
   * single-page case every real org hits today.
   */
  private logIfPaginated(label: string, pageCount: number, itemCount: number): void {
    if (pageCount > 1) {
      console.log(`📄 [Discovery] ${label}: followed ${pageCount} pages (${itemCount} total items)`);
    }
  }

  /**
   * Upsert resource into database
   * Returns 'created' or 'updated'
   */
  private async upsertResource(
    client: any,
    resource: CreateAWSResourceInput,
    accountKey: AccountKeySql = ''
  ): Promise<'created' | 'updated'> {
    const result = await client.query(
      `INSERT INTO aws_resources (
        organization_id, resource_arn, resource_id, resource_name, resource_type, region,
        tags, metadata, status, estimated_monthly_cost, actual_monthly_cost,
        is_encrypted, is_public, has_backup, compliance_issues, last_synced_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, NOW())
      ON CONFLICT (organization_id, resource_arn)
      DO UPDATE SET
        resource_name = EXCLUDED.resource_name,
        -- The region is otherwise kept as first stored. The one correction: S3 buckets
        -- stored with GetBucketLocation's legacy 'EU' get the region it stands for.
        region = CASE WHEN aws_resources.region = 'EU' AND EXCLUDED.region = 'eu-west-1'
                      THEN EXCLUDED.region ELSE aws_resources.region END,
        tags = EXCLUDED.tags,
        metadata = EXCLUDED.metadata,
        status = EXCLUDED.status,
        -- COALESCE, not a plain overwrite: a NULL here means this cycle's
        -- calculation was unavailable (e.g. a Lambda function's CloudWatch
        -- usage lookup failed), not a confirmed $0 -- so the previously
        -- persisted value is preserved instead of being clobbered. See
        -- discoverLambdaFunctions()'s doc comment.
        estimated_monthly_cost = COALESCE(EXCLUDED.estimated_monthly_cost, aws_resources.estimated_monthly_cost),
        is_encrypted = EXCLUDED.is_encrypted,
        is_public = EXCLUDED.is_public,
        has_backup = EXCLUDED.has_backup,
        last_synced_at = NOW(),
        updated_at = NOW()
      RETURNING (xmax = 0) AS inserted`
        // On its account's key where the database has one.
        .replace('ON CONFLICT (organization_id, resource_arn)', `ON CONFLICT (organization_id, ${accountKey}resource_arn)`),
      [
        resource.organization_id,
        resource.resource_arn,
        resource.resource_id,
        resource.resource_name,
        resource.resource_type,
        resource.region,
        JSON.stringify(resource.tags || {}),
        JSON.stringify(resource.metadata || {}),
        resource.status,
        resource.estimated_monthly_cost ?? null,
        resource.actual_monthly_cost || 0,
        // Security Truthfulness #40/#41: each flag is stored as discovery determined
        // it. `null` (a lookup that came back indeterminate) and `undefined` (this
        // resource type's discovery does not read the field at all -- e.g. has_backup
        // for Lambda, load balancers and CloudFront) are both stored as NULL, unknown.
        // `undefined` used to be stored as `false`, which stated "not encrypted",
        // "not public" or "no backup" for a field nothing had read.
        resource.is_encrypted ?? null,
        resource.is_public ?? null,
        resource.has_backup ?? null,
        JSON.stringify(resource.compliance_issues || []),
      ]
    );

    return result.rows[0].inserted ? 'created' : 'updated';
  }

  /**
   * Flat monthly cost baselines for Resource Explorer-sourced generic types. The old
   * Describe*-based methods computed per-resource estimates from live capacity/usage data
   * (RCU/WCU, node type, task count, cluster member count) that Resource Explorer's
   * {arn, type, region, tags} shape doesn't provide — these are typical-case placeholders,
   * not per-resource calculations.
   */
  private static readonly GENERIC_COST_BASELINE: Partial<Record<ResourceType, number>> = {
    ecs: 9,
    vpc: 0,
    eks: 73,
    dynamodb: 3,
    'api-gateway': 3.5,
    elasticache: 25,
    aurora: 150,
    sqs: 0.4,
    sns: 0.5,
  };

  /**
   * PR-6a (D1, FD-3): the region's default VPC ids, from ec2:DescribeVpcs with the
   * is-default filter, every page (listAllPages), on the region's own EC2 client -- the call
   * policy's client, which carries PR-3's attempt counter, so the call is metered like every
   * other. null when there is no complete answer: any error (AccessDenied, a throttle after
   * the policy's retries, anything else) or a listing cut off at its page limit. Then
   * nothing is written and every VPC row keeps the proof it had. Logged by region and error
   * name only (never AWS text).
   */
  private async defaultVpcProof(ctx: RegionInventory): Promise<DefaultVpcProof | null> {
    try {
      const listing = await listAllPages('VPCs: DescribeVpcs (is-default)', async (token) => {
        const page = await ctx.clients.ec2.send(new DescribeVpcsCommand({ Filters: [{ Name: 'is-default', Values: ['true'] }], NextToken: token }));
        return {
          // The filter returns default VPCs only; one AWS reports as not default is never taken as one.
          items: (page.Vpcs || []).filter((vpc) => vpc.IsDefault !== false && typeof vpc.VpcId === 'string').map((vpc) => vpc.VpcId as string),
          nextToken: page.NextToken,
        };
      });
      if (!listing.complete) {
        console.warn(`[Discovery] default_vpc_check_failed: ${ctx.region} (incomplete listing)`);
        return null;
      }
      return { defaultIds: new Set(listing.items), checkedAt: new Date().toISOString() };
    } catch (error: unknown) {
      abortIfLeaseLost(error);
      console.warn(`[Discovery] default_vpc_check_failed: ${ctx.region} (${awsErrorLogFields(error).name})`);
      return null;
    }
  }

  /**
   * Upsert a Resource Explorer-sourced generic-inventory resource. Unlike upsertResource
   * (used by the Describe*-based deep-monitored discovery), this never overwrites
   * compliance_issues on conflict, and keeps a known status (see below).
   *
   * is_encrypted, is_public and has_backup are written as NULL (unknown), on insert
   * and again on every conflict: Resource Explorer's {arn, type, region, tags} data
   * says nothing about any of them. They used to be inserted as `false` and then
   * never rewritten, so rows written by an earlier release kept a "not encrypted"
   * that nothing had observed.
   *
   * GUARD: the per-discovery NULL rewrite is only safe while no enrichment step
   * (enrichDynamoDBTables, enrichAuroraClusters, or a new one) writes these three
   * columns for a generic type. One that starts to must stop this upsert from
   * clearing what it wrote, in the same change. awsResourceDiscovery.placeholder-
   * unknown.test.ts fails if an enrichment step writes them.
   *
   * A type with no lifecycle status (utils/resourceLifecycle.ts) is stored with
   * NOT_APPLICABLE_STATUS, on insert and on conflict, replacing the 'active' or
   * 'available' an earlier release stored for it. Termination is handled exclusively
   * by ResourceReconciliationService, never by this upsert — except for the one case
   * this upsert must undo: if the row was previously terminated and Resource Explorer
   * just found its ARN again (this method only runs for entries the scan returned),
   * status is reset to 'unknown' so it doesn't stay stuck at 'terminated' forever.
   * ResourceReconciliationService's reset query explicitly skips rows still marked
   * 'terminated' (see its `status != 'terminated'` guard), so this upsert — which
   * always runs before reconcile() in discoverAllResources — is what has to clear the
   * flag first; the same present-again ARN is what makes reconcile() zero out
   * missing_scan_count for it right after. This mirrors upsertResource's plain
   * `status = EXCLUDED.status`, just constrained to the one honest value this
   * thinner data source can assert.
   *
   * status is inserted as 'unknown', not 'active' — Resource Explorer doesn't report
   * operational state (a DynamoDB table stuck CREATING or an ECS service DRAINING would
   * be indistinguishable from a healthy one), so claiming 'active' would be fabricating
   * data DevControl doesn't actually have. 'unknown' is an existing ResourceStatus value
   * (see mapEC2Status/mapRDSStatus's fallback) — this generic path is honest about being
   * inventory-only, the same way cloudwatch.service.ts's rdsCapability is honest about
   * having no CloudWatch metrics wired up. Never overwritten on conflict, so a resource
   * whose status was previously known (e.g. from before it became generic-only) keeps it.
   */
  private async upsertGenericResource(
    client: any,
    organizationId: string,
    entry: NormalizedResourceEntry,
    defaultVpcs: DefaultVpcProof | null = null,
    accountKey: AccountKeySql = ''
  ): Promise<'created' | 'updated'> {
    const resourceId = this.resourceExplorer.extractResourceId(entry.arn);
    // PR-6a (D1): a VPC row's default-VPC proof, only when the region's DescribeVpcs answered
    // in full (defaultVpcProof). Otherwise no key is written, and the merge below keeps any
    // proof an earlier scan wrote. Never on another type.
    const proof = entry.resourceType === 'vpc' && defaultVpcs !== null
      ? { is_default: defaultVpcs.defaultIds.has(resourceId), is_default_source: DEFAULT_VPC_PROOF_SOURCE, is_default_checked_at: defaultVpcs.checkedAt }
      : {};
    const resourceName = entry.tags.Name || resourceId;
    const estimatedMonthlyCost = AWSResourceDiscoveryService.GENERIC_COST_BASELINE[entry.resourceType] ?? 0;

    const result = await client.query(
      `INSERT INTO aws_resources (
        organization_id, resource_arn, resource_id, resource_name, resource_type, region,
        tags, metadata, status, estimated_monthly_cost, actual_monthly_cost,
        is_encrypted, is_public, has_backup, compliance_issues, missing_scan_count, last_synced_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $10, $9, 0, NULL, NULL, NULL, '[]', 0, NOW())
      ON CONFLICT (organization_id, resource_arn)
      DO UPDATE SET
        resource_name = EXCLUDED.resource_name,
        tags = EXCLUDED.tags,
        -- Unknown, rewritten on every discovery: Resource Explorer reports none of the
        -- three, and nothing else writes them for a generic type (see the doc comment).
        -- This is what clears the 'false' an earlier release stored for these rows.
        is_encrypted = NULL,
        is_public = NULL,
        has_backup = NULL,
        -- Merge, not overwrite: a dedicated enrichment step (e.g.
        -- enrichDynamoDBTables()) can add real per-resource config on top of
        -- this generic {source, service} baseline in the same discovery run.
        -- An unconditional overwrite here would silently erase that
        -- enrichment on every subsequent cycle whose own enrichment attempt
        -- happens to fail transiently (AWS throttling, a permissions blip),
        -- even though nothing about the resource actually changed -- the
        -- same class of bug Phase 3B fixed for Lambda's estimated_monthly_cost
        -- via COALESCE. Behavior-preserving for every generic type that
        -- writes no metadata beyond {source, service} (every one of them,
        -- as of this change): EXCLUDED.metadata's keys still take precedence
        -- on overlap, so a changed service/source value still updates.
        metadata = aws_resources.metadata || EXCLUDED.metadata,
        region = EXCLUDED.region,
        status = CASE
          WHEN EXCLUDED.status = '${NOT_APPLICABLE_STATUS}' THEN EXCLUDED.status
          WHEN aws_resources.status = 'terminated' THEN '${UNKNOWN_STATUS}'
          ELSE aws_resources.status
        END,
        last_synced_at = NOW(),
        updated_at = NOW()
      RETURNING (xmax = 0) AS inserted`
        // On its account's key where the database has one.
        .replace('ON CONFLICT (organization_id, resource_arn)', `ON CONFLICT (organization_id, ${accountKey}resource_arn)`),
      [
        organizationId,
        entry.arn,
        resourceId,
        resourceName,
        entry.resourceType,
        entry.region,
        JSON.stringify(entry.tags || {}),
        JSON.stringify({ source: 'resource-explorer', service: entry.service, tags_state: entry.tagsState, ...proof }),
        estimatedMonthlyCost,
        storedStatusFor(entry.resourceType, UNKNOWN_STATUS),
      ]
    );

    return result.rows[0].inserted ? 'created' : 'updated';
  }

  /**
   * Enriches already-upserted generic DynamoDB rows with real per-table
   * configuration from DescribeTable -- billing mode, provisioned capacity,
   * table class, GSIs, and Global Table replicas (see dynamodb-table.util.ts).
   * Foundation only: this never fetches CloudWatch telemetry, never touches
   * pricing/estimated_monthly_cost, and never creates a cost_recommendations
   * row -- see cost-optimization.service.ts's future dynamodb_* detectors
   * (not yet built) for that layer.
   *
   * A table whose DescribeTable call fails this cycle (permissions,
   * throttling, a deleted table) is left completely untouched -- no metadata
   * write at all for that one table, preserving whatever it already had from
   * a prior successful cycle (see upsertGenericResource's metadata-merge
   * comment for why an unconditional overwrite would be unsafe here). This
   * never fabricates a billing mode or any other field.
   *
   * Builds one DynamoDBClient and one ApplicationAutoScalingClient per
   * DISTINCT region actually reported for these tables (via
   * AWSClientFactory.getDynamoDBClientForRegion/
   * getApplicationAutoScalingClientForRegion), not the org's single
   * configured/primary region -- a table's real region, from Resource
   * Explorer's per-resource Region field, is not guaranteed to match it.
   * Reuses the same AssumeRole credentials already established for this
   * discovery run; costs zero additional AssumeRole calls.
   *
   * Autoscaling (Phase 3E, Checkpoint C): a table's autoscaling state comes
   * from a genuinely separate AWS API (Application Auto Scaling's
   * DescribeScalableTargets, see dynamodb-autoscaling.util.ts) than
   * DescribeTable. Its failure is NOT treated the same as a DescribeTable
   * failure: if DescribeTable succeeds but the autoscaling check fails, the
   * real DescribeTable-derived fields are still persisted, with
   * autoscaling_state explicitly recorded as AUTOSCALING_UNKNOWN -- never
   * silently omitted, and never collapsed into AUTOSCALING_DISABLED. Only a
   * DescribeTable failure skips the table entirely, as before.
   *
   * Every AWS call is made first; the writes then run in one fenced transaction
   * (multi-region plan M4b, F6), database statements only.
   */
  private async enrichDynamoDBTables(
    organizationId: string,
    // Only for a call with no fence (a unit test): the fence hands its own connection.
    client: PoolClient | null,
    awsClients: Pick<AWSClients, 'getDynamoDBClientForRegion' | 'getApplicationAutoScalingClientForRegion'>,
    entries: NormalizedResourceEntry[],
    fenced: Fenced = unfencedOn(client!)
  ): Promise<number> {
    const updates: Array<{ arn: string; metadata: Record<string, unknown> }> = [];
    const dynamoDbClientsByRegion = new Map<string, ReturnType<AWSClients['getDynamoDBClientForRegion']>>();
    const autoscalingClientsByRegion = new Map<string, ReturnType<AWSClients['getApplicationAutoScalingClientForRegion']>>();

    for (const entry of entries) {
      let regionalClient = dynamoDbClientsByRegion.get(entry.region);
      if (!regionalClient) {
        regionalClient = awsClients.getDynamoDBClientForRegion(entry.region);
        dynamoDbClientsByRegion.set(entry.region, regionalClient);
      }

      let regionalAutoscalingClient = autoscalingClientsByRegion.get(entry.region);
      if (!regionalAutoscalingClient) {
        regionalAutoscalingClient = awsClients.getApplicationAutoScalingClientForRegion(entry.region);
        autoscalingClientsByRegion.set(entry.region, regionalAutoscalingClient);
      }

      const tableName = this.resourceExplorer.extractResourceId(entry.arn);
      const result = await describeDynamoDBTable(regionalClient, tableName);

      if (result.status !== 'described') {
        console.error(`[Discovery] DynamoDB DescribeTable unavailable for ${regionSafe(tableName, 'a table')} (${entry.region}): ${regionSafe(result.reason, 'unavailable')}`);
        continue;
      }

      const autoscalingResult = await describeDynamoDBAutoscaling(regionalAutoscalingClient, tableName);
      const autoscaling_state =
        autoscalingResult.status === 'described' ? autoscalingResult.config.autoscaling_state : 'AUTOSCALING_UNKNOWN';
      if (autoscalingResult.status !== 'described') {
        console.error(
          `[Discovery] Application Auto Scaling DescribeScalableTargets unavailable for ${regionSafe(tableName, 'a table')} (${entry.region}): ${regionSafe(autoscalingResult.reason, 'unavailable')}`
        );
      }

      const metadata = {
        ...result.config,
        autoscaling_state,
        ...(autoscalingResult.status === 'described'
          ? {
              read_capacity_autoscaled: autoscalingResult.config.read_capacity_autoscaled,
              write_capacity_autoscaled: autoscalingResult.config.write_capacity_autoscaled,
            }
          : {}),
      };

      updates.push({ arn: entry.arn, metadata });
    }

    if (updates.length === 0) return 0;
    await fenced(async (client) => {
      for (const update of updates) {
        await client.query(
          `UPDATE aws_resources
           SET metadata = metadata || $1::jsonb, updated_at = NOW()
           WHERE organization_id = $2 AND resource_arn = $3`,
          [JSON.stringify(update.metadata), organizationId, update.arn]
        );
      }
    });
    return updates.length;
  }

  /**
   * Aurora Service Health: corrects the generic Resource Explorer
   * classification for AWS::RDS::DBCluster rows, which cannot distinguish a
   * real Aurora cluster from a non-Aurora RDS Multi-AZ DB cluster (both
   * surface identically -- see resourceExplorer.service.ts's own comment on
   * this). One unfiltered, paginated DescribeDBClusters call for the whole
   * region (see aurora-cluster.util.ts) -- never one call per cluster.
   *
   * A candidate not found in this cycle's DescribeDBClusters response
   * (transient Resource Explorer/RDS skew, a deletion in progress, or a
   * permissions gap) is left completely untouched -- same "no data this
   * cycle means no write at all" precedent as enrichDynamoDBTables(): never
   * reclassified away from 'aurora' on mere absence, and never guessed at.
   *
   * A candidate whose real Engine is confirmed NOT an Aurora engine is
   * reclassified into the existing 'rds' type (never a new type invented
   * for this) and flagged in metadata + a console warning for review --
   * approved policy. Its resource_arn/resource_id/identity are untouched;
   * only resource_type and metadata change, so the underlying AWS inventory
   * row is corrected, not corrupted or dropped.
   */
  private async enrichAuroraClusters(
    organizationId: string,
    // Only for a call with no fence (a unit test): the fence hands its own connection.
    client: PoolClient | null,
    rdsClient: RDSClient,
    entries: NormalizedResourceEntry[],
    fenced: Fenced = unfencedOn(client!)
  ): Promise<{ confirmed: number; reclassified: number }> {
    // The one AWS call first; the writes below run in one fenced transaction (F6).
    const result = await describeAuroraClusters(rdsClient);
    if (result.status === 'unavailable') {
      console.error(`[Discovery] Aurora cluster enrichment unavailable this cycle: ${regionSafe(result.reason, errorNameOf(result.error))}`);
      return { confirmed: 0, reclassified: 0 };
    }

    return fenced((client) => this.writeAuroraClusters(organizationId, client, entries, result.clustersById));
  }

  private async writeAuroraClusters(
    organizationId: string,
    client: PoolClient,
    entries: NormalizedResourceEntry[],
    clustersById: Map<string, { engine: string; engineMode?: string; status?: string; hasReader: boolean; isAuroraEngine: boolean }>
  ): Promise<{ confirmed: number; reclassified: number }> {
    let confirmed = 0;
    let reclassified = 0;

    for (const entry of entries) {
      const clusterId = this.resourceExplorer.extractResourceId(entry.arn);
      const cluster = clustersById.get(clusterId);

      if (!cluster) continue;

      if (!cluster.isAuroraEngine) {
        console.warn(
          `[Discovery] Reclassifying ${regionSafe(entry.arn, 'a DB cluster')} out of 'aurora': DescribeDBClusters reports Engine=${cluster.engine || 'unknown'}, not an Aurora engine`
        );
        await client.query(
          `UPDATE aws_resources
           SET resource_type = 'rds',
               metadata = metadata || $1::jsonb,
               updated_at = NOW()
           WHERE organization_id = $2 AND resource_arn = $3`,
          [
            JSON.stringify({
              engine: cluster.engine || 'unknown',
              reclassified_from: 'aurora',
              reclassification_reason: `DescribeDBClusters reported Engine=${cluster.engine || 'unknown'}, which is not an Aurora engine`,
            }),
            organizationId,
            entry.arn,
          ]
        );
        reclassified++;
        continue;
      }

      await client.query(
        `UPDATE aws_resources
         SET metadata = metadata || $1::jsonb, updated_at = NOW()
         WHERE organization_id = $2 AND resource_arn = $3`,
        [
          JSON.stringify({
            engine: cluster.engine,
            engine_mode: cluster.engineMode,
            cluster_status: cluster.status,
            has_reader: cluster.hasReader,
          }),
          organizationId,
          entry.arn,
        ]
      );
      confirmed++;
    }

    return { confirmed, reclassified };
  }

  /**
   * Extract tags from AWS tag format
   */
  private extractTags(tags: any[] | undefined): Record<string, string> {
    if (!tags) return {};
    return tags.reduce((acc, tag) => {
      if (tag.Key && tag.Value) {
        acc[tag.Key] = tag.Value;
      }
      return acc;
    }, {} as Record<string, string>);
  }

  /**
   * Map EC2 instance state to our status
   */
  private mapEC2Status(state: string | undefined): ResourceStatus {
    const mapping: Record<string, ResourceStatus> = {
      pending: 'pending',
      running: 'running',
      'shutting-down': 'stopped',
      terminated: 'terminated',
      stopping: 'stopped',
      stopped: 'stopped',
    };
    return mapping[state || ''] || 'unknown';
  }

  /**
   * Map RDS instance status to our status
   */
  private mapRDSStatus(status: string | undefined): ResourceStatus {
    return (status || 'unknown') as ResourceStatus;
  }

  /** A CloudFront distribution's Status as a stored status. */
  private mapCloudFrontStatus(status: string | undefined): ResourceStatus {
    if (status === 'Deployed') return 'active';
    if (status === 'InProgress') return 'in-progress';
    return UNKNOWN_STATUS as ResourceStatus;
  }

  /**
   * EBS volume State maps directly onto ResourceStatus's existing
   * 'available'/'unavailable' values -- no translation table needed, unlike
   * EC2/RDS whose AWS-side state names don't already match ResourceStatus.
   */
  private mapEBSStatus(state: string | undefined): ResourceStatus {
    return (state || 'unknown') as ResourceStatus;
  }

  /**
   * Approximate EBS monthly cost -- see config/aws-pricing.ts, shared with
   * cost-optimization.service.ts's ebs_unattached analyzer so both agree on
   * the same pricing assumption.
   */
  private estimateEBSCost(volumeType: string | undefined, sizeGB: number): number {
    return estimateEBSMonthlyCost(volumeType, sizeGB);
  }

  /**
   * Fetch real encryption status for every EBS volume attached to the given instances,
   * via a single batched DescribeVolumes call (chunked at 200 IDs, the API limit).
   * On a failed lookup, the affected volumes are simply absent from the map rather than
   * defaulted to unencrypted, so checkEC2Encryption doesn't fabricate a finding.
   */
  private async getVolumeEncryptionMap(
    ec2Client: EC2Client,
    instances: Instance[]
  ): Promise<Map<string, boolean>> {
    const volumeIds = Array.from(new Set(
      instances.flatMap(instance =>
        (instance.BlockDeviceMappings || [])
          .map(mapping => mapping.Ebs?.VolumeId)
          .filter((id): id is string => !!id)
      )
    ));

    const encryptionMap = new Map<string, boolean>();
    if (volumeIds.length === 0) return encryptionMap;

    const chunkSize = 200;
    for (let i = 0; i < volumeIds.length; i += chunkSize) {
      const chunk = volumeIds.slice(i, i + chunkSize);
      try {
        const { Volumes } = await ec2Client.send(new DescribeVolumesCommand({ VolumeIds: chunk }));
        for (const volume of Volumes || []) {
          if (volume.VolumeId) {
            // Only what AWS reported. A volume with no reported value stays out of
            // the map, i.e. unknown.
            if (typeof volume.Encrypted === 'boolean') encryptionMap.set(volume.VolumeId, volume.Encrypted);
          }
        }
      } catch (error: any) {
        console.error(`[Discovery] DescribeVolumes failed for ${chunk.length} volume(s):`, awsErrorForLog(error));
      }
    }

    return encryptionMap;
  }

  /**
   * Whether an EC2 instance's EBS volumes are encrypted, from DescribeVolumes.
   *
   *   false   a volume is confirmed unencrypted (whatever the others are).
   *   true    every volume is confirmed encrypted.
   *   null    unknown: a volume's lookup failed or reported nothing, or the instance
   *           has no EBS volume to speak of. Never "encrypted" by default.
   */
  private checkEC2Encryption(instance: Instance, volumeEncryptionMap: Map<string, boolean>): boolean | null {
    const volumeIds = (instance.BlockDeviceMappings || [])
      .map(mapping => mapping.Ebs?.VolumeId)
      .filter((id): id is string => !!id);

    if (volumeIds.length === 0) return null;

    const states = volumeIds.map(id => volumeEncryptionMap.get(id));
    if (states.some(state => state === false)) return false;
    return states.every(state => state === true) ? true : null;
  }

  /**
   * Every security group of the region the instances were listed in, by group id,
   * read with the client that listed them. null when the read fails (denied,
   * throttled, any error): the instances' exposure is then unknown, and what was read
   * before the failure is not used, because a partial read cannot show that a rule is
   * absent.
   *
   * The region is the listing region, never one derived from an instance's
   * availability zone: an instance in a Local Zone or Wavelength Zone (for example
   * us-west-2-lax-1a) belongs to, and has its security groups in, the parent region
   * it was listed in.
   */
  private async readSecurityGroups(ec2Client: EC2Client, region: string): Promise<Map<string, SecurityGroupRules> | null> {
    try {
      const listing = await listAllPages('security groups: DescribeSecurityGroups', async (token) => {
        const page = await ec2Client.send(new DescribeSecurityGroupsCommand({ NextToken: token }));
        return { items: page.SecurityGroups || [], nextToken: page.NextToken };
      });
      // A read cut off at its page limit cannot show that a rule is absent either.
      if (!listing.complete) return null;
      const groups = new Map<string, SecurityGroupRules>();
      for (const group of listing.items) {
        if (group.GroupId) groups.set(group.GroupId, group);
      }
      return groups;
    } catch (error: any) {
      console.error(`[Discovery] DescribeSecurityGroups failed in ${region}; instance exposure recorded as unknown:`, awsErrorForLog(error));
      return null;
    }
  }

  /**
   * Estimate monthly cost for EC2 instance
   * Hardcoded estimates based on instance type
   */
  private estimateEC2Cost(instanceType: string): number {
    const costs: Record<string, number> = {
      't2.micro': 8.5,
      't2.small': 17,
      't2.medium': 34,
      't2.large': 67,
      't2.xlarge': 134,
      't3.micro': 7.5,
      't3.small': 15,
      't3.medium': 30,
      't3.large': 60,
      't3.xlarge': 120,
      'm5.large': 70,
      'm5.xlarge': 140,
      'm5.2xlarge': 280,
      'c5.large': 62,
      'c5.xlarge': 124,
      'r5.large': 91,
      'r5.xlarge': 182,
    };
    return costs[instanceType] || 50; // Default estimate
  }

  /**
   * Estimate monthly cost for RDS instance
   * Hardcoded estimates based on instance class
   */
  private estimateRDSCost(instanceClass: string): number {
    // The shared table in config/aws-pricing.ts, which the inventory pricing rule reads too. Since fix
    // round 1 (ruling 2) it holds AWS list price x 730 h, so stored RDS values move to those figures on
    // the next deep scan; the unlisted-class fallback (75) is unchanged. PR 1 surfaces never show a
    // stored value (services/inventory-cost.ts recomputes the figure); PR 2 surfaces still do.
    const costs: Readonly<Record<string, number>> = RDS_INSTANCE_MONTHLY_USD_US_EAST_1_MYSQL_SINGLE_AZ;
    return costs[instanceClass] || 75; // Default estimate
  }

  /**
   * Discover Lambda functions.
   *
   * `estimated_monthly_cost` is now a real usage-based estimate -- real
   * 30-day CloudWatch Invocations/Duration (via the shared
   * getLambdaUsageOverWindow(), lambda-usage.util.ts) run through the same
   * published AWS pricing formula the lambda_low_usage optimization detector
   * already uses (estimateLambdaMonthlyCostFromUsage(), aws-pricing.ts) --
   * replacing the previous fabricated assumption of 100K invocations/month,
   * which never reflected any real account's actual usage. Discovery and
   * the optimization scan now share one implementation and cannot disagree.
   *
   * A per-function CloudWatch failure (throttling, permissions, network) is
   * never coerced into a $0 or fabricated estimate: `estimated_monthly_cost`
   * is left `null` for that function this cycle. upsertResource's
   * ON CONFLICT clause preserves whatever value was already persisted from a
   * prior successful discovery rather than overwriting it with a NULL, so a
   * transient failure never silently erases a previously-known-good
   * estimate; only a function whose very first discovery hits a CloudWatch
   * failure would show `null` (genuinely "not yet calculated", not "$0").
   *
   * Known limitations, disclosed rather than silently modeled: the pricing
   * formula does not account for AWS Lambda's free tier, Graviton/arm64's
   * ~20% lower per-GB-second price (the function's real Architectures value
   * is recorded in metadata but not yet priced differently), or Provisioned
   * Concurrency (which carries real cost independent of invocation count --
   * a zero-invocation function with provisioned concurrency is NOT actually
   * $0/month; this is a known follow-up, not something this estimate claims
   * to cover).
   */
  private async discoverLambdaFunctions(
    organizationId: string,
    lambdaClient: LambdaClient,
    cloudWatchClient: CloudWatchClient,
    region: string,
    onListing?: ListingObserver,
    // The scan's connection identity (ScanContext): the usage cache is keyed by it;
    // null (a helper called on its own) reads and fills no cache.
    connection: string | null = null
  ): Promise<CreateAWSResourceInput[]> {
    const resources: CreateAWSResourceInput[] = [];

    try {
      const listing = await listAllPages(
        'Lambda functions: ListFunctions',
        async (token) => {
          const page = await lambdaClient.send(new ListFunctionsCommand({ Marker: token }));
          return { items: (page.Functions ?? []).map(projectLambdaFunction), nextToken: page.NextMarker };
        },
        MAX_LIST_FUNCTIONS_PAGES
      );
      onListing?.(listing);
      const functions: LambdaFunctionFields[] = listing.items;
      this.logIfPaginated('Lambda functions', listing.pages, functions.length);

      for (const func of functions) {
        if (!func.FunctionArn || !func.FunctionName) continue;

        let tags: Record<string, string> = {};
        let tagsState: TagsState = 'unavailable';
        try {
          const { Tags } = await lambdaClient.send(
            new ListTagsCommand({ Resource: func.FunctionArn })
          );
          tags = Tags || {};
          tagsState = 'observed';
        } catch (error) {
          // The tags could not be read: unknown, not "no tags".
          tags = {};
        }

        const name = tags.Name || func.FunctionName;
        const memoryMB = func.MemorySize || 128;
        const usage = await getLambdaUsageOverWindow(cloudWatchClient, organizationId, connection, func.FunctionName, LAMBDA_USAGE_WINDOW_DAYS, region);

        resources.push({
          organization_id: organizationId,
          resource_arn: func.FunctionArn,
          resource_id: func.FunctionName,
          resource_name: name,
          resource_type: 'lambda',
          region,
          tags,
          metadata: {
            tags_state: tagsState,
            runtime: func.Runtime,
            memory: func.MemorySize,
            timeout: func.Timeout,
            last_modified: func.LastModified,
            code_size: func.CodeSize,
            handler: func.Handler,
            architecture: func.Architectures?.[0] || 'x86_64',
            ...(usage
              ? {
                  cost_basis: `usage_based: real ${LAMBDA_USAGE_WINDOW_DAYS}-day CloudWatch Invocations/Duration x published on-demand pricing; does not model the Lambda free tier, Provisioned Concurrency, or an arm64/Graviton price difference`,
                  invocations_30d: usage.invocations,
                  avg_duration_ms: usage.avgDurationMs,
                  usage_state: usage.invocations === 0 ? 'zero_usage' : 'normal_usage',
                }
              : { usage_state: 'unavailable' }),
          },
          // The function's State as AWS reported it. ListFunctions usually leaves State
          // out (GetFunction returns it), and a function with no reported state is
          // unknown: it used to be stored as 'Active'.
          status: (func.State || UNKNOWN_STATUS) as ResourceStatus,
          // Unknown, not `true`. Lambda does encrypt environment variables and the
          // deployment packages uploaded to it at rest, always ("Data encryption at
          // rest for AWS Lambda", Lambda Developer Guide). But the same page excepts
          // functions that use self-managed S3 code storage: their code stays in the
          // customer's bucket and "encryption at rest for your source code is managed
          // by your S3 bucket configuration". Discovery does not read which kind a
          // function is, so it cannot state `true` for every function. No finding
          // depends on this: 'lambda' is not in ENCRYPTION_EVIDENCE_TYPES, and the
          // presence or absence of environment variables says nothing either way.
          is_encrypted: null,
          // null (never 0) when CloudWatch usage couldn't be determined -- see
          // doc comment above and upsertResource's COALESCE-based merge.
          estimated_monthly_cost: usage
            ? estimateLambdaMonthlyCostFromUsage(usage.invocations, usage.avgDurationMs, memoryMB)
            : null,
        });
      }
    } catch (error: any) {
      // A failed or partial listing is not the account's list: rethrown so the caller
      // records the failure, upserts nothing from it, and never treats it as complete.
      console.error('[Lambda Discovery] Error:', awsErrorForLog(error));
      throw error;
    }

    return resources;
  }

  /**
   * Discover Application Load Balancers
   */
  private async discoverLoadBalancers(
    organizationId: string,
    elbClient: ElasticLoadBalancingV2Client,
    region: string,
    onListing?: ListingObserver
  ): Promise<CreateAWSResourceInput[]> {
    const resources: CreateAWSResourceInput[] = [];

    try {
      const listing = await listAllPages('Load Balancers: DescribeLoadBalancers', async (token) => {
        const page = await elbClient.send(new DescribeLoadBalancersCommand({ Marker: token }));
        return { items: page.LoadBalancers || [], nextToken: page.NextMarker };
      });
      onListing?.(listing);
      const loadBalancers: LoadBalancer[] = listing.items;
      this.logIfPaginated('Load Balancers', listing.pages, loadBalancers.length);

      for (const lb of loadBalancers) {
        if (!lb.LoadBalancerArn || !lb.LoadBalancerName) continue;

        let tags: Record<string, string> = {};
        let tagsState: TagsState = 'unavailable';
        try {
          const { TagDescriptions } = await elbClient.send(
            new DescribeELBTagsCommand({ ResourceArns: [lb.LoadBalancerArn] })
          );

          tags = (TagDescriptions?.[0]?.Tags || []).reduce((acc, tag) => {
            if (tag.Key && tag.Value) {
              acc[tag.Key] = tag.Value;
            }
            return acc;
          }, {} as Record<string, string>);
          tagsState = 'observed';
        } catch (error) {
          // The tags could not be read: unknown, not "no tags".
          tags = {};
        }

        const name = tags.Name || lb.LoadBalancerName;

        resources.push({
          organization_id: organizationId,
          resource_arn: lb.LoadBalancerArn,
          resource_id: lb.LoadBalancerName,
          resource_name: name,
          resource_type: 'load-balancer',
          region,
          tags,
          metadata: {
            tags_state: tagsState,
            type: lb.Type,
            scheme: lb.Scheme,
            vpc_id: lb.VpcId,
            dns_name: lb.DNSName,
            availability_zones: lb.AvailabilityZones,
          },
          status: (lb.State?.Code || 'unknown') as ResourceStatus,
          is_public: lb.Scheme === 'internet-facing',
          estimated_monthly_cost: this.estimateLBCost(lb),
        });
      }
    } catch (error: any) {
      // A failed or partial listing is not the account's list: rethrown so the caller
      // records the failure, upserts nothing from it, and never treats it as complete.
      console.error('[Load Balancer Discovery] Error:', awsErrorForLog(error));
      throw error;
    }

    return resources;
  }

  /**
   * Estimate monthly cost for Load Balancer
   */
  private estimateLBCost(lb: any): number {
    // ALB pricing: $0.0225 per hour + $0.008 per LCU-hour
    // Estimate: 1 ALB running 24/7, 10 LCUs
    const hours = 730;
    const fixedCost = 0.0225 * hours;
    const lcuCost = 0.008 * 10 * hours;

    return fixedCost + lcuCost;
  }

  /**
   * Discover CloudFront distributions
   * CloudFront is a global service — uses us-east-1 endpoint
   */
  private async discoverCloudFrontDistributions(
    organizationId: string,
    cfClient: CloudFrontClient,
    onListing?: ListingObserver
  ): Promise<CreateAWSResourceInput[]> {
    const resources: CreateAWSResourceInput[] = [];

    try {
      const listing = await listAllPages('CloudFront distributions: ListDistributions', async (token) => {
        const page = await cfClient.send(new ListDistributionsCommand({ Marker: token }));
        // A page that says more follow but gives no marker to read them by ends the
        // listing early: what was read is not the account's list.
        if (page.DistributionList?.IsTruncated && !page.DistributionList.NextMarker) {
          throw new Error('ListDistributions returned a truncated page with no NextMarker');
        }
        return { items: (page.DistributionList?.Items ?? []).map(projectCloudFrontDistribution), nextToken: page.DistributionList?.NextMarker };
      });
      onListing?.(listing);
      const distributions: CloudFrontDistributionFields[] = listing.items;
      this.logIfPaginated('CloudFront distributions', listing.pages, distributions.length);

      for (const dist of distributions) {
        if (!dist.ARN || !dist.Id) continue;

        resources.push({
          organization_id: organizationId,
          resource_arn: dist.ARN,
          resource_id: dist.Id,
          resource_name: dist.DomainName || dist.Id,
          resource_type: 'cloudfront',
          region: 'global',
          // A distribution's tags are not read (that takes ListTagsForResource per
          // distribution), so they are unknown rather than empty.
          tags: {},
          metadata: {
            tags_state: 'unavailable' as TagsState,
            domain_name: dist.DomainName,
            status: dist.Status,
            price_class: dist.PriceClass,
            origins: dist.OriginDomainNames,
            is_enabled: dist.Enabled,
            http_version: dist.HttpVersion,
            last_modified: dist.LastModifiedTime?.toISOString(),
          },
          // Deployed -> active; InProgress (a change is propagating) -> in-progress;
          // anything else, or nothing, is unknown. Never 'inactive' by default.
          status: this.mapCloudFrontStatus(dist.Status),
          // is_public is not set: a distribution is an internet endpoint by design,
          // which is not a public-access problem to report (see checkPublicAccess).
          estimated_monthly_cost: this.estimateCloudFrontCost(),
        });
      }
    } catch (error: any) {
      // A failed or partial listing is not the account's list: rethrown so the caller
      // records the failure, upserts nothing from it, and never reconciles from it.
      console.error('[CloudFront Discovery] Error:', awsErrorForLog(error));
      throw error;
    }

    return resources;
  }

  /**
   * Estimate monthly cost for CloudFront distribution
   */
  private estimateCloudFrontCost(): number {
    // $0.0085 per 10,000 HTTPS requests — estimate 10M requests/month
    return 8.5;
  }

}
