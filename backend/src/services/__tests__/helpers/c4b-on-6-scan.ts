/**
 * Test helper (C4b-on ON-6): whole EC2 cost scans of an organization whose AWS account can change.
 * The real analyzeAllResources(), reconciliation, scan lease, connection fence and readiness store
 * run on the live database; the AWS clients are fakes and every other detector is stubbed. No
 * network. Not a test file itself.
 *
 * Documentation placeholder accounts only.
 */
import { Client, type Pool, type PoolClient } from 'pg';
import { pool as appPool } from '../../../config/database';
import { ISSUE_EBS_UNATTACHED_VOLUME } from '../../../config/optimization-rules';
import * as rightsizingRule from '../../../config/ec2-rightsizing-rule';
import { awsConnectionIdentity, type AwsAccountRow } from '../../../repositories/aws-accounts.repository';
import { CostRecommendationsRepository } from '../../../repositories/cost-recommendations.repository';
import { ensureSharedFixtureTable } from '../../../routes/__tests__/shared-fixture-tables';
import { AWSClientFactory } from '../../aws-client-factory.service';
import { databaseRightsizingReadinessStore, type RightsizingConnection } from '../../compute-optimizer-scan-read';
import { summarizeDetectors } from '../../cost-analysis-outcome';
import costOptimizationService from '../../cost-optimization.service';
import { OptimizationRuleConfigService } from '../../optimization-rule-config.service';
import { acquireScanLease, type HeldLease } from '../../scan-lease';
import { SCAN_KIND_DISCOVERY, onTaggedConnection } from '../../scan-session';
import { fakeAutoScaling, fakeClassicElb, fakeCloudWatch, fakeEc2, fakeElb } from './low-activity-aws';

export const ACCOUNT_A = '111122223333';
export const ACCOUNT_B = '444455556666';

const service = costOptimizationService as any;
const LAUNCHED = new Date(Date.now() - 60 * 24 * 60 * 60 * 1000);
const OTHER_DETECTORS = [
  'detectUnusedElasticIPs', 'detectUnattachedEBSVolumes', 'detectGp2ToGp3Migrations', 'detectS3LifecycleOptimization',
  'detectLowUsageLambdaFunctions', 'detectDynamoDBCapacityOptimization', 'detectDynamoDBOnDemandVsProvisionedOptimization',
  'detectReservedInstanceOpportunities', 'detectIdleRDSInstances', 'detectOldEBSSnapshots', 'detectIdleNatGateways', 'detectUnusedLogGroups', 'detectEksExtendedSupport',
];
const V2_COMPARE = {
  unreadable: false, securityAudit: 'attached', viewOnlyAccess: 'attached', readExtras: 'matches', readOnlyAccess: false,
  otherAwsManaged: [], otherCount: 0, contractVersion: 1, computeOptimizerRead: 'matches', denyExtras: 'matches',
} as any;

/** One instance as DevControl and AWS see it. Default: busy m5.xlarge, nothing from AWS. */
export interface Ec2Seen {
  type?: string;
  /** DevControl's low-activity check: low, or active (default), or its metrics can't be read. */
  devcontrol?: 'low' | 'active' | 'unreadable';
  /** AWS: idle, over-provisioned (recommending this type), its idle read errored, or nothing. */
  aws?: 'idle' | 'idle_error' | { recommends: string };
  /** AWS's monthly figure, USD. */
  saving?: number;
}
export interface ScanOptions {
  gate?: 'on' | 'off';
  enrollment?: 'Active' | 'Inactive';
  /** The idle read fails, so the whole rightsizing check does (FD-3). */
  readFails?: boolean;
  /** The EC2 listing fails, so both EC2 checks do. */
  listingFails?: boolean;
  /** Unattached EBS volumes the scan finds: an issue C4b-on has nothing to do with. */
  volumes?: string[];
}
export interface StoredRow {
  id: string; resource_id: string; issue: string; status: string; aws_region: string; potential_savings: string;
  description: string; metadata: any; occurrence_ended_at: Date | null; created_at: Date;
}

interface Connected { row: AwsAccountRow; accountId: string; region: string; lease: HeldLease }

/** Every statement run from now on, on the application's pool (whose clients keep their own query function) and on any other. */
export function recordStatements(): Array<{ sql: string; values: unknown[] }> {
  const statements: Array<{ sql: string; values: unknown[] }> = [];
  const record = (args: unknown[]) => { if (typeof args[0] === 'string') statements.push({ sql: args[0], values: Array.isArray(args[1]) ? args[1] : [] }); };
  const connect = appPool.connect.bind(appPool) as () => Promise<PoolClient>;
  jest.spyOn(appPool, 'connect').mockImplementation(((callback?: unknown) => {
    if (typeof callback === 'function') return (connect as any)(callback);
    return connect().then((client) => {
      const { query, release } = client;
      client.query = ((...args: unknown[]) => { record(args); return (query as any).apply(client, args); }) as any;
      client.release = ((error?: Error | boolean) => { client.query = query; client.release = release; return release.call(client, error); }) as any;
      return client;
    });
  }) as any);
  const query = Client.prototype.query as any;
  jest.spyOn(Client.prototype, 'query').mockImplementation(function (this: Client, ...args: unknown[]) { record(args); return query.apply(this, args); } as any);
  return statements;
}

export class Ec2ScanWorld {
  readonly repository = new CostRecommendationsRepository();
  private readonly connected = new Map<string, Connected>();
  private readonly original = { store: service.rightsizingStore, connectionFor: service.rightsizingConnectionFor };

  constructor(private readonly pool: Pool) {}

  /**
   * Connects the organization's one AWS account, replacing the one before it as a support-led
   * switch does: another aws_accounts row, so another connection. The role is v2-ready.
   */
  async connect(organizationId: string, accountId: string, region: string): Promise<void> {
    await ensureSharedFixtureTable(this.pool, 'aws_accounts');
    await this.pool.query('DELETE FROM aws_accounts WHERE org_id = $1', [organizationId]);
    const { rows } = await this.pool.query(
      `INSERT INTO aws_accounts (org_id, role_arn, account_id, external_id, region, connected_at, status)
       VALUES ($1, $2, $3, 'placeholder-external-id', $4, NOW(), 'active')
       RETURNING id, org_id, account_id, role_arn, external_id, region, nickname, status, connected_at`,
      // The account is read from role_arn; account_id is UNIQUE across organizations, so it is a stand-in.
      [organizationId, `arn:aws:iam::${accountId}:role/DevControlRole`, `on6-${organizationId.replace(/-/g, '').slice(0, 27)}`, region]
    );
    const row = rows[0] as AwsAccountRow;
    const lease = await onTaggedConnection(this.pool, organizationId, (client) => acquireScanLease(
      client, { organizationId, awsAccountId: accountId, scanKind: SCAN_KIND_DISCOVERY, connection: awsConnectionIdentity(row) }, 'on6-test', { ttlSeconds: 3600 }
    ));
    if (!lease) throw new Error('the scan lease of a test organization is already held');
    this.connected.set(organizationId, { row, accountId, region, lease });
    const connection = this.connectionOf(organizationId);
    if (!(await databaseRightsizingReadinessStore(this.pool).savePolicy(organizationId, connection, { result: V2_COMPARE, at: new Date(), trigger: 'connect' }))) {
      throw new Error('the test connection has no saved compare');
    }
  }

  connectionOf(organizationId: string): RightsizingConnection {
    const { row, accountId } = this.connected.get(organizationId)!;
    return { awsAccountRowId: row.id, identity: awsConnectionIdentity(row), roleArn: row.role_arn!, awsAccountId: accountId };
  }

  /** One scan of the connected account, recorded as a run. Returns the Compute Optimizer calls it made. */
  async scan(organizationId: string, fleet: Record<string, Ec2Seen>, options: ScanOptions = {}): Promise<string[]> {
    const { accountId, region, lease } = this.connected.get(organizationId)!;
    const calls: string[] = [];
    const arn = (id: string) => `arn:aws:ec2:${region}:${accountId}:instance/${id}`;
    const typeOf = (id: string) => fleet[id].type ?? 'm5.xlarge';
    const ids = Object.keys(fleet);
    const money = (value: number) => ({ estimatedMonthlySavings: { currency: 'USD', value } });
    const computeOptimizer = {
      send: async (command: any) => {
        const name = command.constructor.name as string;
        calls.push(name);
        if (name === 'GetEnrollmentStatusCommand') return { status: options.enrollment ?? 'Active' };
        if (name === 'GetIdleRecommendationsCommand') {
          if (options.readFails) throw new Error('placeholder');
          return {
            idleRecommendations: ids.filter((id) => fleet[id].aws === 'idle').map((id) => ({ resourceArn: arn(id), finding: 'Idle', savingsOpportunityAfterDiscounts: money(fleet[id].saving ?? 28) })),
            errors: ids.filter((id) => fleet[id].aws === 'idle_error').map((id) => ({ identifier: arn(id), code: 'placeholder', message: 'placeholder' })),
          };
        }
        return {
          instanceRecommendations: ids.flatMap((id) => {
            const { aws, saving } = fleet[id];
            return typeof aws === 'object' ? [{
              instanceArn: arn(id), accountId, currentInstanceType: typeOf(id), instanceState: 'running', finding: 'OVER_PROVISIONED', findingReasonCodes: ['CPUOverprovisioned'],
              lookBackPeriodInDays: 14, recommendationSources: [{ recommendationSourceType: 'Ec2Instance' }],
              recommendationOptions: [{ rank: 1, instanceType: aws.recommends, performanceRisk: 1, savingsOpportunity: money(saving ?? 70.08) }],
            }] : [];
          }),
        };
      },
    };
    service.rightsizingStore = databaseRightsizingReadinessStore(this.pool);
    service.rightsizingConnectionFor = () => this.connectionOf(organizationId);
    jest.spyOn(rightsizingRule, 'isEc2RightsizingEnabled').mockReturnValue(options.gate !== 'off');
    jest.spyOn(AWSClientFactory, 'createClients').mockResolvedValue({
      enabled: true, region, accountId,
      ec2: fakeEc2(options.listingFails ? new Error('placeholder') : ids.map((id) => ({
        InstanceId: id, InstanceType: typeOf(id), LaunchTime: LAUNCHED, State: { Name: 'running' }, Placement: { Tenancy: 'default' }, PlatformDetails: 'Linux/UNIX',
      })) as any),
      cloudWatch: fakeCloudWatch(new Date(), Object.fromEntries(ids.map((id) => [id,
        fleet[id].devcontrol === 'low' ? {} : fleet[id].devcontrol === 'unreadable' ? { status: 'InternalError' as const } : { cpu: () => 55 }]))),
      elb: fakeElb({}), elbClassic: fakeClassicElb({}), autoScaling: fakeAutoScaling({}), computeOptimizer,
    } as any);
    jest.spyOn(OptimizationRuleConfigService.prototype, 'resolveEffectiveConfig').mockResolvedValue({ ruleId: 'lambda_low_usage', parameterId: 'max_invocations', value: 10, source: 'default' } as any);
    for (const detector of OTHER_DETECTORS) {
      jest.spyOn(service, detector).mockResolvedValue({
        success: true,
        issues: detector !== 'detectUnattachedEBSVolumes' ? [] : (options.volumes ?? []).map((id) => ({
          resourceId: id, resourceName: id, resourceType: 'EBS', issue: ISSUE_EBS_UNATTACHED_VOLUME, description: 'placeholder', potentialSavings: 5, severity: 'LOW', awsRegion: region, metadata: { size_gb: 50 },
        })),
        ...(detector === 'detectUnusedLogGroups' ? { logGroupRetention: { success: true, issues: [] } } : {}),
      });
    }
    try {
      const { observations, riRecommendations, riSucceeded, homeRegion, awsAccountId } = await costOptimizationService.analyzeAllResources(organizationId);
      const { state, checks } = summarizeDetectors(observations, riSucceeded, riRecommendations);
      const run = await this.pool.query(
        `INSERT INTO cost_analysis_runs (organization_id, status, started_at, completed_at, lease_acquired_at, source, checks)
         VALUES ($1, $2, clock_timestamp(), clock_timestamp(), clock_timestamp(), 'manual', $3) RETURNING id`,
        [organizationId, state, JSON.stringify(checks)]
      );
      await this.repository.reconcileActiveRecommendations(organizationId, observations, { homeRegion: homeRegion!, awsAccountId }, lease, run.rows[0].id);
      // A failed read holds the next one back for 30 minutes (D5): the next scan of a test is after that.
      if (options.readFails) await this.pool.query('UPDATE aws_connection_checks SET compute_optimizer_readiness = NULL WHERE organization_id = $1', [organizationId]);
    } finally {
      service.rightsizingStore = this.original.store;
      service.rightsizingConnectionFor = this.original.connectionFor;
    }
    return calls;
  }

  async rows(organizationId: string): Promise<StoredRow[]> {
    return (await this.pool.query('SELECT * FROM cost_recommendations WHERE organization_id = $1 ORDER BY resource_id, issue, created_at, id', [organizationId])).rows;
  }

  async active(organizationId: string): Promise<StoredRow[]> {
    return (await this.rows(organizationId)).filter((row) => row.status === 'ACTIVE');
  }

  /** Decides every ACTIVE finding of these instances, as a customer does. */
  async decide(organizationId: string, status: 'DISMISSED' | 'RESOLVED', ...resourceIds: string[]): Promise<void> {
    const { rowCount } = await this.pool.query(
      `UPDATE cost_recommendations SET status = $2, updated_at = clock_timestamp() WHERE organization_id = $1 AND status = 'ACTIVE' AND resource_id = ANY($3)`,
      [organizationId, status, resourceIds]
    );
    if (rowCount !== resourceIds.length) throw new Error(`decided ${rowCount} findings of ${resourceIds.length} instances`);
  }

  async cleanup(organizationIds: string[]): Promise<void> {
    for (const table of ['aws_connection_checks', 'aws_scan_leases', 'cost_analysis_runs']) {
      await this.pool.query(`DELETE FROM ${table} WHERE organization_id = ANY($1)`, [organizationIds]);
    }
    await this.pool.query('DELETE FROM aws_accounts WHERE org_id = ANY($1)', [organizationIds]);
  }
}
