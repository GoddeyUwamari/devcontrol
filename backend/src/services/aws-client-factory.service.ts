/**
 * AWS Client Factory
 * Creates AWS SDK clients via STS AssumeRole using the role ARN of the org's
 * one eligible account (repositories/aws-accounts.repository.ts).
 *
 * The platform's own identity -- whatever the SDK's default credential chain
 * resolves -- is used for exactly one thing here: as the caller identity for
 * sts:AssumeRole. Every client this factory returns
 * carries the temporary credentials of the organization's connected role. An
 * organization with no connected account gets AWS_NOT_CONNECTED and no
 * client, whatever the environment. When the platform's own identity is
 * unavailable, the caller gets PlatformAwsCredentialsUnavailableError
 * instead (see platform-sts.ts): the organization's connection is not at fault.
 */

import { CostExplorerClient } from '@aws-sdk/client-cost-explorer';
import { EC2Client } from '@aws-sdk/client-ec2';
import { RDSClient } from '@aws-sdk/client-rds';
import { S3Client } from '@aws-sdk/client-s3';
import { S3ControlClient } from '@aws-sdk/client-s3-control';
import { CloudWatchClient } from '@aws-sdk/client-cloudwatch';
import { CloudWatchLogsClient } from '@aws-sdk/client-cloudwatch-logs';
import { LambdaClient } from '@aws-sdk/client-lambda';
import { ECSClient } from '@aws-sdk/client-ecs';
import { ElasticLoadBalancingV2Client } from '@aws-sdk/client-elastic-load-balancing-v2';
import { ElasticLoadBalancingClient } from '@aws-sdk/client-elastic-load-balancing';
import { AutoScalingClient } from '@aws-sdk/client-auto-scaling';
import { EKSClient } from '@aws-sdk/client-eks';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { CloudFrontClient } from '@aws-sdk/client-cloudfront';
import { APIGatewayClient } from '@aws-sdk/client-api-gateway';
import { ElastiCacheClient } from '@aws-sdk/client-elasticache';
import { SQSClient } from '@aws-sdk/client-sqs';
import { SNSClient } from '@aws-sdk/client-sns';
import { IAMClient } from '@aws-sdk/client-iam';
import { ResourceExplorer2Client } from '@aws-sdk/client-resource-explorer-2';
import { ApplicationAutoScalingClient } from '@aws-sdk/client-application-auto-scaling';
import { BackupClient } from '@aws-sdk/client-backup';
import { SecurityHubClient } from '@aws-sdk/client-securityhub';
import { ComputeOptimizerClient } from '@aws-sdk/client-compute-optimizer';
import { isEc2RightsizingEnabled } from '../config/ec2-rightsizing-rule';
import { pool } from '../config/database';
import { organizationHasEntitlement } from '../middleware/subscription.middleware';
import { activeWorkspaceGuard, isWorkspaceGuardRefusal } from '../organizations/active-workspace';
import { assumeRoleAsPlatform, isPlatformAwsCredentialsUnavailable } from './platform-sts';
import { AwsConnectionIncompleteError, classifyAwsFailure, rememberCause, type AwsFailureClass } from './aws-connection-failure';
import { roleUniqueIdOf } from './connection-health';
import { inspect } from 'util';
import {
  AwsAccountNotConnectedError, awsConnectionIdentity, findEligibleAwsConnection, homeRegionOf, requireEligibleAwsAccount, type AwsAccountRow,
} from '../repositories/aws-accounts.repository';
import { parseAccountIdFromArn } from '../utils/awsAccountId';
import { awsErrorForLog } from '../utils/aws-error-log';
import { installAttemptCounter } from '../utils/aws-attempt-counter';

export interface AWSClients {
  costExplorer: CostExplorerClient;
  ec2: EC2Client;
  rds: RDSClient;
  s3: S3Client;
  // Account-level S3 settings (Block Public Access). Optional so callers and mocks that
  // never read account-level settings need not provide it.
  s3Control?: S3ControlClient;
  cloudWatch: CloudWatchClient;
  /**
   * CloudWatch Logs (C3a: the unused log group check lists log groups and reads
   * each candidate's newest log stream; never log events). Optional so mocks
   * that never reach that check need not provide it; a missing client makes
   * the check fail ('error'), never "nothing found".
   */
  cloudWatchLogs?: CloudWatchLogsClient;
  lambda: LambdaClient;
  ecs: ECSClient;
  elb: ElasticLoadBalancingV2Client;
  /**
   * Classic Load Balancers and EC2 Auto Scaling, read by the low-activity rule's
   * topology checks. Optional so mocks that never reach those checks need not
   * provide them; a missing client makes the check "couldn't check", never "none".
   */
  elbClassic?: ElasticLoadBalancingClient;
  autoScaling?: AutoScalingClient;
  eks: EKSClient;
  dynamodb: DynamoDBClient;
  cloudFront: CloudFrontClient;
  apiGateway: APIGatewayClient;
  elastiCache: ElastiCacheClient;
  sqs: SQSClient;
  sns: SNSClient;
  iam: IAMClient;
  resourceExplorer: ResourceExplorer2Client;
  backup: BackupClient;
  securityHub: SecurityHubClient;
  /**
   * C4b: AWS Compute Optimizer in the home region (EC2 rightsizing). Its reads are in role
   * contract v2 only, and only a v2-ready role is ever called (PR-2, computeOptimizerCallDecision).
   * Built only while the EC2 rightsizing gate is on (PR-2, RC-N1): absent today. And
   * (C4b-on ON-1) only for a caller that asks for it (CreateClientsOptions.computeOptimizer),
   * which only the scan does, for an organization whose plan includes EC2 rightsizing.
   * Optional so the many test client sets that predate it stay valid.
   */
  computeOptimizer?: ComputeOptimizerClient;
  region: string;
  enabled: boolean;
  // 12-digit account ID parsed from role_arn, when available — lets account-level
  // checks (e.g. security group findings) build a real resource ARN instead of '*'.
  accountId?: string;
  /**
   * Additive, regional escape hatch: builds a DynamoDBClient for a specific
   * region using the SAME credentials already resolved for this call (the
   * `dynamodb` client above is scoped only to `region`, the org's single
   * configured/primary region). Needed because a DynamoDB table's real
   * region (from Resource Explorer's per-resource Region field -- see
   * resourceExplorer.service.ts) is not guaranteed to match the org's
   * primary region, and every other client on this object intentionally
   * keeps that single-region assumption unchanged. Costs zero additional
   * AssumeRole calls -- it's a plain client construction, not a new
   * credentials fetch.
   */
  getDynamoDBClientForRegion: (region: string) => DynamoDBClient;
  /**
   * Same additive, regional escape hatch as getDynamoDBClientForRegion above,
   * for Application Auto Scaling (Phase 3E, Checkpoint C) -- a table's
   * autoscaling configuration must be queried in the table's own region, not
   * necessarily the org's primary region. Same reused credentials, zero
   * additional AssumeRole calls.
   */
  getApplicationAutoScalingClientForRegion: (region: string) => ApplicationAutoScalingClient;
  /**
   * Same additive, regional escape hatch as getDynamoDBClientForRegion above,
   * for CloudWatch (Phase 3E, Checkpoint C) -- a table's telemetry must be
   * queried in the table's own region. Does NOT change the existing
   * `cloudWatch` client's behavior (still scoped to the org's primary
   * region) and is not wired into any consumer by this change -- callers
   * opt in explicitly. Same reused credentials, zero additional AssumeRole
   * calls.
   */
  getCloudWatchClientForRegion: (region: string) => CloudWatchClient;
  /**
   * Same regional escape hatch, for S3: a bucket's tags are answered by the bucket's
   * own region, which can differ from the org's primary region. Optional so mocks
   * that never read a bucket outside the primary region need not provide it.
   */
  getS3ClientForRegion?: (region: string) => S3Client;
  /**
   * Multi-region PR 1b (review RR-M1): the same regional escape hatch for the control
   * planes the Monitoring page reads per resource (EBS volume status, Aurora clusters,
   * ECS services, EKS clusters), so a resource outside the primary region is read in
   * its own region. Optional so mocks that never read another region need not provide
   * them; without one, the primary region's client is used, as before.
   */
  getEC2ClientForRegion?: (region: string) => EC2Client;
  getRDSClientForRegion?: (region: string) => RDSClient;
  getECSClientForRegion?: (region: string) => ECSClient;
  getEKSClientForRegion?: (region: string) => EKSClient;
}

// Defined in utils/awsAccountId.ts (no imports, so the coverage route can use it); re-exported for existing importers.
export { parseAccountIdFromArn };

/** The assumed role's temporary credentials, as every client is built with them. */
export interface TemporaryCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken: string;
}

/**
 * How a set of clients from createClients() was obtained, so a scan context
 * (scan-context.ts) can assume the same role again before the credentials
 * expire. `credentials` is the one object every client was built with: the
 * SDK signs each request with that object's current values, so replacing its
 * values refreshes every client at once.
 */
export interface AssumedRoleSource {
  organizationId: string;
  account: AwsAccountRow;
  region: string;
  credentials: TemporaryCredentials;
  expiration: Date | undefined;
  /**
   * When the AssumeRole behind these clients was started (AWS connect PR D1: health).
   * createClients always sets it; a source without it (a test stub) is never recorded.
   */
  attemptedAt?: Date;
  /** The role's unique ID from that AssumeRole's response, or null (connection-health.ts roleUniqueIdOf). */
  roleUniqueId?: string | null;
}

/** The connection an AssumeRole was made for, as the health recorder fences on it (never the row itself). */
export interface AssumeFailureTarget {
  /** aws_accounts.id */
  rowId: string;
  /** aws_accounts.org_id */
  organizationId: string;
  /** awsConnectionIdentity() of that row: the fence compares it with the current connection. */
  identity: string;
}

/**
 * Held beside the error, never on it (AWS connect D1a review H-1): callers log
 * these errors raw (cloudwatch.service.ts, services.routes.ts), and util.inspect
 * prints an Error's own properties. The fence identity embeds the role ARN, so it
 * lives in this module-private map, which no logger or serializer can reach.
 */
const assumeFailureTargets = new WeakMap<AwsAssumeRoleFailedError, AssumeFailureTarget>();

/**
 * An AssumeRole into the organization's role that AWS refused or that failed
 * (AWS connect PR D1). Its message is the AWS_NOT_CONNECTED text this failure has
 * always had, but no caller reads it: classifyAwsFailure (aws-connection-failure.ts)
 * classes it by what AWS answered (`cause`), which stays beside the error. It carries
 * only that class and when the attempt started; the connection it was made for is
 * reachable through assumeFailureTargetOf() alone. Logged, inspected
 * or serialized, it shows the message, class and time: never an External ID, a
 * role ARN, an AWS account ID, an AWS message or a credential.
 */
export class AwsAssumeRoleFailedError extends Error {
  readonly kind: AwsFailureClass;

  constructor(
    organizationId: string,
    cause: unknown,
    readonly attemptedAt: Date,
    account: Partial<Pick<AwsAccountRow, 'id' | 'org_id' | 'account_id' | 'role_arn' | 'region'>>
  ) {
    super(`AWS_NOT_CONNECTED: org ${organizationId} has not connected an AWS account`);
    this.name = 'Error';
    rememberCause(this, cause);
    this.kind = classifyAwsFailure(this).class;
    if (account.id && account.org_id && account.role_arn) {
      assumeFailureTargets.set(this, {
        rowId: account.id,
        organizationId: account.org_id,
        identity: awsConnectionIdentity({ id: account.id, account_id: account.account_id ?? null, role_arn: account.role_arn, region: account.region ?? null }),
      });
    }
  }

  toJSON(): { name: string; message: string; kind: AwsFailureClass; attemptedAt: string } {
    return { name: this.name, message: this.message, kind: this.kind, attemptedAt: this.attemptedAt.toISOString() };
  }

  [inspect.custom](): string {
    return `${this.stack ?? `${this.name}: ${this.message}`} { kind: '${this.kind}', attemptedAt: ${this.attemptedAt.toISOString()} }`;
  }
}

/** The connection a failed AssumeRole was made for (the health recorder's fence), or undefined. */
export function assumeFailureTargetOf(err: AwsAssumeRoleFailedError): AssumeFailureTarget | undefined {
  return assumeFailureTargets.get(err);
}

export function isAwsAssumeRoleFailed(err: unknown): err is AwsAssumeRoleFailedError {
  return err instanceof AwsAssumeRoleFailedError;
}

const assumedRoleSources = new WeakMap<AWSClients, AssumedRoleSource>();

/** The source of clients built by createClients(); undefined for any other object. */
export function assumedRoleSourceOf(clients: AWSClients): AssumedRoleSource | undefined {
  return assumedRoleSources.get(clients);
}

/**
 * The STS endpoint every AssumeRole into a customer's role is sent to (home region
 * HR-D10): us-east-1, whatever the account's home region. STS is called from
 * DevControl's own account, so a home region DevControl's account has not enabled
 * (an opt-in region) would otherwise make every AssumeRole fail, and the
 * connection's health would read as a role failure. Regional STS endpoints issue
 * session tokens valid in every enabled region, and us-east-1 is the region every
 * account's AssumeRole used before a home region could be chosen, so nothing
 * changes for an account in us-east-1. Remediation pins the same endpoint
 * (remediation.service.ts).
 */
export const ACCOUNT_STS_REGION = 'us-east-1';

/**
 * Multi-region PR-5b (founder D14): the one attempt the Operational Health sweep's and the SLO
 * checks' CloudWatch clients make per request. A client-level maxAttempts overrides AWS_MAX_ATTEMPTS,
 * the shared config's max_attempts and the SDK default (3): it is the EFFECTIVE setting.
 */
export const MONITORING_CLOUDWATCH_MAX_ATTEMPTS = 1;

export interface CreateClientsOptions {
  /**
   * 'monitoring' (PR-5b D14): `cloudWatch` and getCloudWatchClientForRegion's clients make one attempt
   * per request (MONITORING_CLOUDWATCH_MAX_ATTEMPTS). Passed ONLY by the sweep and the SLO check
   * (cloudwatch.service.ts MONITORING_CLIENT_OPTIONS), which build their own clients on every call;
   * every other client in the set, and every other caller's clients, are unchanged.
   */
  cloudWatchUse?: 'monitoring';
  /**
   * C4b-on ON-1: include the Compute Optimizer client. Honoured only while the EC2 rightsizing
   * gate is on; absent or false, none is built. Passed true ONLY by the scan
   * (ScanContext.forOrg, CostOptimizationService.analyzeAllResources), and only after
   * isComputeOptimizerEligible (or, for the analyze route, the scan's own gate and plan check)
   * answered true. Every other caller (CloudWatch, alarms, observability readiness, Security
   * Hub sync, and validateCredentials below) never passes it and never reads the client.
   */
  computeOptimizer?: boolean;
  /** Cancels the AssumeRole (Auto-Remediation PR-2, whose reads all have a time limit). Not given: unchanged. */
  abortSignal?: AbortSignal;
}

/**
 * C4b-on ON-1: whether the organization's plan includes EC2 rightsizing
 * (PLAN_ENTITLEMENTS.ec2Rightsizing), resolved as every plan gate is
 * (organizationHasEntitlement: the effective tier, so a billing hold or a terminal
 * subscription is not entitled), never from a token or a request. Fails closed: a plan that
 * can't be read is not entitled (logged with the organization id and the error's name only).
 */
export async function ec2RightsizingPlanIncludes(organizationId: string): Promise<boolean> {
  try {
    return await organizationHasEntitlement(organizationId, 'ec2Rightsizing');
  } catch (error: unknown) {
    console.warn(`[ComputeOptimizer] plan unreadable for org ${organizationId} (${error instanceof Error ? error.name : 'unknown'}); EC2 rightsizing is off for this run`);
    return false;
  }
}

/**
 * C4b-on ON-1: may DevControl build a Compute Optimizer client and call Compute Optimizer for
 * this organization now? The EC2 rightsizing gate (isEc2RightsizingEnabled) AND the plan
 * (ec2RightsizingPlanIncludes, failing closed). With the gate off the plan is not read at all,
 * so nothing changes while it is off. Resolved once per run: the discovery scan before
 * ScanContext.forOrg (the context carries the answer to the cost pass), Connect and Check
 * again before their permission check.
 */
export async function isComputeOptimizerEligible(organizationId: string): Promise<boolean> {
  return isEc2RightsizingEnabled() && (await ec2RightsizingPlanIncludes(organizationId));
}

export class AWSClientFactory {
  static async createClients(organizationId: string, options?: CreateClientsOptions): Promise<AWSClients> {
    // The org's one eligible account (aws-accounts.repository.ts). None means no
    // clients, in every environment: nothing organization-scoped ever runs on
    // the platform's own credentials. More than one is refused, never guessed.
    return this.clientsOf(organizationId, await requireEligibleAwsAccount(pool, organizationId), options);
  }

  /**
   * The clients of one named connection, however many others the organization has:
   * only for a remediation run, which is tied to the connection it was approved for.
   * That connection not being eligible any more means no clients, never another's.
   */
  static async createClientsForConnection(organizationId: string, connectionId: string, options?: Pick<CreateClientsOptions, 'abortSignal'>): Promise<AWSClients> {
    const account = await findEligibleAwsConnection(pool, organizationId, connectionId);
    if (!account) throw new AwsAccountNotConnectedError(organizationId);
    return this.clientsOf(organizationId, account, options);
  }

  private static async clientsOf(organizationId: string, account: AwsAccountRow, options?: CreateClientsOptions): Promise<AWSClients> {
    const { role_arn, external_id } = account;

    if (!external_id) {
      throw new AwsConnectionIncompleteError(organizationId);
    }

    const awsRegion = homeRegionOf(account);
    const { credentials: tempCredentials, expiration, attemptedAt, roleUniqueId } = await this.assumeAccountRole(organizationId, account, options?.abortSignal);

    const config = {
      region: awsRegion,
      credentials: tempCredentials,
    };

    console.log(`✅ Using STS AssumeRole credentials for org ${organizationId} (region: ${awsRegion})`);

    const clients = this.buildClients(config.region, config.credentials, parseAccountIdFromArn(role_arn), options);
    assumedRoleSources.set(clients, { organizationId, account, region: awsRegion, credentials: tempCredentials, expiration, attemptedAt, roleUniqueId });
    return clients;
  }

  /**
   * Every client for `region`, signing with `credentials` (the one object of an
   * AssumeRole: no new AssumeRole is made). Cost Explorer, CloudFront and IAM are
   * global and always us-east-1. createClients() builds the home region's set with
   * it; a multi-region scan builds each other enabled region's set with it
   * (ScanContext.clientsFor, multi-region PR 1), from the same credentials object, so
   * a credential refresh reaches every region's clients at once.
   */
  static buildClients(region: string, credentials: TemporaryCredentials, accountId: string | undefined, options?: CreateClientsOptions): AWSClients {
    return withAttemptCounters(AWSClientFactory.buildUncountedClients(region, credentials, accountId, options));
  }

  private static buildUncountedClients(region: string, credentials: TemporaryCredentials, accountId: string | undefined, options?: CreateClientsOptions): AWSClients {
    const config = { region, credentials };
    // PR-5b (D14): only the CloudWatch clients, and only when asked; nothing else in the set changes.
    const cloudWatchRetry = options?.cloudWatchUse === 'monitoring' ? { maxAttempts: MONITORING_CLOUDWATCH_MAX_ATTEMPTS } : {};
    return {
      costExplorer: new CostExplorerClient({ ...config, region: 'us-east-1' }), // Cost Explorer is global
      ec2: new EC2Client(config),
      rds: new RDSClient(config),
      s3: new S3Client(config),
      s3Control: new S3ControlClient(config),
      cloudWatch: new CloudWatchClient({ ...config, ...cloudWatchRetry }),
      cloudWatchLogs: new CloudWatchLogsClient(config),
      lambda: new LambdaClient(config),
      ecs: new ECSClient(config),
      elb: new ElasticLoadBalancingV2Client(config),
      elbClassic: new ElasticLoadBalancingClient(config),
      autoScaling: new AutoScalingClient(config),
      eks: new EKSClient(config),
      dynamodb: new DynamoDBClient(config),
      cloudFront: new CloudFrontClient({ ...config, region: 'us-east-1' }),
      apiGateway: new APIGatewayClient(config),
      elastiCache: new ElastiCacheClient(config),
      sqs: new SQSClient(config),
      sns: new SNSClient(config),
      iam: new IAMClient({ ...config, region: 'us-east-1' }), // IAM is global
      resourceExplorer: new ResourceExplorer2Client(config),
      backup: new BackupClient(config),
      securityHub: new SecurityHubClient(config),
      // RC-N1 (PR-2): never constructed while the gate is off, the shared gate the scan and the
      // post-connect check use (config/ec2-rightsizing-rule.ts). ON-1: and only when the caller
      // asks for it (an entitled organization's scan); no other caller ever does.
      ...(isEc2RightsizingEnabled() && options?.computeOptimizer === true ? { computeOptimizer: new ComputeOptimizerClient(config) } : {}),
      region,
      enabled: true,
      accountId,
      getDynamoDBClientForRegion: (r: string) => new DynamoDBClient({ region: r, credentials }),
      getApplicationAutoScalingClientForRegion: (r: string) => new ApplicationAutoScalingClient({ region: r, credentials }),
      getCloudWatchClientForRegion: (r: string) => new CloudWatchClient({ region: r, credentials, ...cloudWatchRetry }),
      getS3ClientForRegion: (r: string) => new S3Client({ region: r, credentials }),
      getEC2ClientForRegion: (r: string) => new EC2Client({ region: r, credentials }),
      getRDSClientForRegion: (r: string) => new RDSClient({ region: r, credentials }),
      getECSClientForRegion: (r: string) => new ECSClient({ region: r, credentials }),
      getEKSClientForRegion: (r: string) => new EKSClient({ region: r, credentials }),
    };
  }

  /**
   * Assumes the account's role as the platform's own identity, resolved by
   * the SDK's default credential chain (the instance role in production).
   * The platform identity being unavailable is rethrown as is; any other
   * failure is an AwsAssumeRoleFailedError, classed by what AWS answered. Always at
   * ACCOUNT_STS_REGION, never the account's home region (HR-D10).
   */
  static async assumeAccountRole(
    organizationId: string,
    account: Pick<AwsAccountRow, 'role_arn' | 'external_id'> & Partial<AwsAccountRow>,
    abortSignal?: AbortSignal
  ): Promise<{ credentials: TemporaryCredentials; expiration: Date | undefined; attemptedAt: Date; roleUniqueId: string | null }> {
    const attemptedAt = new Date();
    try {
      const assumed = await assumeRoleAsPlatform(ACCOUNT_STS_REGION, {
        RoleArn: account.role_arn,
        RoleSessionName: `devcontrol-${organizationId.slice(0, 8)}`,
        ExternalId: account.external_id ?? undefined,
        DurationSeconds: 3600,
      }, `AWSClientFactory org ${organizationId}`, { assertWorkspaceActive: activeWorkspaceGuard(pool, organizationId), ...(abortSignal ? { abortSignal } : {}) });

      const creds = assumed.Credentials;
      // An answer without credentials: not a refusal, so never the role's fault.
      if (!creds) throw new TypeError('sts:AssumeRole answered without credentials');
      return {
        credentials: {
          accessKeyId: creds.AccessKeyId!,
          secretAccessKey: creds.SecretAccessKey!,
          sessionToken: creds.SessionToken!,
        },
        expiration: creds.Expiration,
        attemptedAt,
        roleUniqueId: roleUniqueIdOf(assumed.AssumedRoleUser?.AssumedRoleId),
      };
    } catch (err: unknown) {
      // The platform's own identity is unavailable: not the organization's
      // connection, so never reported as AWS_NOT_CONNECTED.
      if (isPlatformAwsCredentialsUnavailable(err)) throw err;
      // Deleted workspace (or its check failed): AWS was not asked, so not a role failure either.
      if (isWorkspaceGuardRefusal(err)) throw err;
      // The error's name only, never AWS's message: it names the role ARN and the account ID (S-1).
      console.error(`[AWSClientFactory] AssumeRole failed for org ${organizationId}:`, awsErrorForLog(err));
      // What AWS answered stays beside the error, as assumeFailureTargets does: for its customer code and reference line only.
      throw new AwsAssumeRoleFailedError(organizationId, err, attemptedAt, account);
    }
  }

  static async validateCredentials(organizationId: string): Promise<boolean> {
    try {
      const clients = await this.createClients(organizationId);
      if (!clients.enabled) return false;
      await clients.s3.send(new (await import('@aws-sdk/client-s3')).ListBucketsCommand({}));
      return true;
    } catch (error: unknown) {
      console.error(`AWS credential validation failed for org ${organizationId}:`, awsErrorForLog(error));
      return false;
    }
  }
}

/** The clients that are global and always signed for us-east-1 (see buildClients). */
const GLOBAL_CLIENTS: ReadonlySet<string> = new Set(['costExplorer', 'cloudFront', 'iam']);
const REGIONAL_CLIENT_FACTORY = /^get(\w+)ClientForRegion$/;

/**
 * Multi-region PR-3 (ruling Q4): every client of `clients`, and every client its regional
 * factories build, carries the attempt counter (utils/aws-attempt-counter.ts), keyed by
 * the client's service name and region. The counter counts only inside an explicit
 * counting context (a scan, a region run, a cost pass, a Monitoring sweep or an SLO
 * check); everywhere else it does nothing. It makes no request and changes none.
 */
function withAttemptCounters(clients: AWSClients): AWSClients {
  const counted: Record<string, unknown> = { ...(clients as unknown as Record<string, unknown>) };
  for (const [key, value] of Object.entries(clients)) {
    if (value && typeof value === 'object' && typeof (value as { send?: unknown }).send === 'function') {
      installAttemptCounter(value, key, GLOBAL_CLIENTS.has(key) ? 'us-east-1' : clients.region);
    } else if (typeof value === 'function' && REGIONAL_CLIENT_FACTORY.test(key)) {
      const service = key.replace(REGIONAL_CLIENT_FACTORY, (_m, name: string) => name.charAt(0).toLowerCase() + name.slice(1));
      const build = value as (region: string) => unknown;
      counted[key] = (r: string) => installAttemptCounter(build(r), service, r);
    }
  }
  return counted as unknown as AWSClients;
}
