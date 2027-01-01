/**
 * Execution-time guards (soft-delete PR 1): a workspace deleted AFTER a job picked
 * it gets no AWS call and no row. Each workspace here still has an 'active'
 * aws_accounts row, as one deleted before connections were retired does, so the
 * connection fence alone would let the work through. A live workspace is the
 * control. Also here: the role is never assumed again (a credential refresh included),
 * and a report generated meanwhile is not sent. The spend-anomaly job and the GitHub retry are tested beside their own
 * fixtures (cost-anomalies.db.test.ts, github-app-retry.db.test.ts); selection is
 * in job-demo-exclusion.test.ts. Placeholders only.
 */
import { ListBucketsCommand, S3Client } from '@aws-sdk/client-s3';
import { STSClient } from '@aws-sdk/client-sts';
import { Pool } from 'pg';
import { ResourceDiscoveryJob } from '../jobs/resourceDiscovery.job';
import { AWSClientFactory } from '../services/aws-client-factory.service';
import { AWSResourceDiscoveryService } from '../services/awsResourceDiscovery';
import { WorkspaceNotActiveError } from '../organizations/active-workspace';
import { AWSCostService } from '../services/aws-cost.service';
import costOptimizationService from '../services/cost-optimization.service';
import { isLeaseLost } from '../services/scan-lease';
import { organizationService } from '../services/organization.service';
import { RiskTrackingService } from '../services/risk-tracking.service';
import { ScheduledReportsService } from '../services/scheduled-reports.service';
import { connectPlaceholderAccount, removePlaceholderAccounts } from '../services/__tests__/helpers/scan-source';

const pool = new Pool({
  host: process.env.DB_HOST || 'localhost',
  port: parseInt(process.env.DB_PORT || '5432'),
  database: process.env.DB_NAME || 'platform_portal',
  user: process.env.DB_USER || 'postgres',
  password: process.env.DB_PASSWORD || 'postgres',
});
const orgIds: string[] = [];

async function connectedOrg(): Promise<{ id: string; name: string }> {
  const name = `deleted-ws-jobs-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const { rows } = await pool.query(
    `INSERT INTO organizations (name, slug, display_name, subscription_tier, subscription_status) VALUES ($1, $1, $1, 'enterprise', 'active') RETURNING id, name`, [name]);
  orgIds.push(rows[0].id);
  await connectPlaceholderAccount(pool, rows[0].id, { twelveDigits: true }); // the jobs choose the account by it (M8 V1-B)
  return rows[0];
}
const markDeleted = (id: string) => pool.query('UPDATE organizations SET deleted_at = NOW() WHERE id = $1', [id]);
const count = async (table: string, id: string) =>
  (await pool.query(`SELECT count(*)::int AS n FROM ${table} WHERE organization_id = $1`, [id])).rows[0].n as number;

beforeEach(() => {
  for (const level of ['log', 'warn', 'error'] as const) jest.spyOn(console, level).mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());
afterAll(async () => {
  await removePlaceholderAccounts(pool, orgIds);
  await pool.query('DELETE FROM organizations WHERE id = ANY($1)', [orgIds]);
  await pool.end();
});

describe('discovery', () => {
  it('a workspace deleted after selection is skipped: no AWS client, no job row, no cost run; a live one reaches AWS', async () => {
    const deleted = await connectedOrg();
    const live = await connectedOrg();
    await markDeleted(deleted.id);
    const createClients = jest.spyOn(AWSClientFactory, 'createClients').mockRejectedValue(new Error('no AWS in tests'));
    const job = new ResourceDiscoveryJob(pool);
    expect(await job.scanOrganizations([deleted])).toMatchObject({ scanned: 0, skipped: 1, inactive: 0, failed: 0, platformFailed: 0 });
    expect(createClients).not.toHaveBeenCalled();
    for (const table of ['resource_discovery_jobs', 'cost_analysis_runs']) expect(await count(table, deleted.id)).toBe(0);

    expect(await job.scanOrganizations([live])).toMatchObject({ skipped: 0, failed: 1 });
    expect(createClients).toHaveBeenCalledTimes(1);
  });

  it('every way to start a scan is refused the same way (Scan now joins through discoverOrJoin)', async () => {
    const org = await connectedOrg();
    await markDeleted(org.id);
    const service = new AWSResourceDiscoveryService(pool);
    await expect(service.discoverAllResources(org.id)).rejects.toBeInstanceOf(WorkspaceNotActiveError);
    await expect(service.discoverOrJoin(org.id)).rejects.toBeInstanceOf(WorkspaceNotActiveError);
    expect(await count('resource_discovery_jobs', org.id)).toBe(0);
  });
});

it('risk snapshot: a deleted workspace records nothing; the same workspace live records one', async () => {
  const org = await connectedOrg();
  await pool.query(
    `INSERT INTO aws_resources (organization_id, resource_arn, resource_id, resource_name, resource_type, region, status)
     VALUES ($1, 'arn:aws:ec2:us-east-1:123456789012:instance/i-1234567890abcdef0', 'i-1234567890abcdef0', 'x', 'ec2', 'us-east-1', 'running')`, [org.id]);
  const risk = new RiskTrackingService(pool);
  await markDeleted(org.id);
  expect(await risk.storeDailySnapshot(org.id)).toBe(false);
  expect(await count('risk_score_history', org.id)).toBe(0);
  await pool.query('UPDATE organizations SET deleted_at = NULL WHERE id = $1', [org.id]);
  expect(await risk.storeDailySnapshot(org.id)).toBe(true);
  expect(await count('risk_score_history', org.id)).toBe(1);
});

it('scheduled report: due, then the workspace is deleted: nothing generated or logged, and the schedule stays exactly as it was', async () => {
  const org = await connectedOrg();
  const { rows } = await pool.query(
    `INSERT INTO scheduled_reports (organization_id, name, report_type, schedule_type, schedule_time, delivery_email, enabled, next_run_at)
     VALUES ($1, 'probe', 'cost_summary', 'daily', '09:00', true, true, NOW() - interval '1 minute') RETURNING *`, [org.id]);
  const service = new ScheduledReportsService(pool);
  const internals = service as unknown as { repository: { findDueReports: () => Promise<unknown[]> }; generateReport: () => Promise<unknown> };
  jest.spyOn(internals.repository, 'findDueReports').mockResolvedValue(rows);
  const generate = jest.spyOn(internals, 'generateReport').mockRejectedValue(new Error('not expected'));
  await markDeleted(org.id);
  await service.processScheduledReports();
  expect(generate).not.toHaveBeenCalled();
  expect((await pool.query('SELECT * FROM scheduled_reports WHERE id = $1', [rows[0].id])).rows).toEqual(rows);
  expect((await pool.query('SELECT count(*)::int AS n FROM scheduled_report_executions WHERE scheduled_report_id = $1', [rows[0].id])).rows[0].n).toBe(0);
});

it.each([
  ['stays live', 'succeeds', false, false], ['is deleted', 'succeeds', true, false],
  ['stays live', 'fails', false, true], ['is deleted', 'fails', true, true],
])('scheduled report: the workspace %s while the report is generated, and generation %s', async (_label, _outcome, deleted, fails) => {
  const org = await connectedOrg();
  const { rows } = await pool.query(
    `INSERT INTO scheduled_reports (organization_id, name, report_type, schedule_type, schedule_time, delivery_email, email_recipients, delivery_slack, slack_channels, enabled, next_run_at)
     VALUES ($1, 'probe', 'cost_summary', 'daily', '09:00', true, '{reports@example.com}', true, '{#reports}', true, NOW() - interval '1 minute') RETURNING *`, [org.id]);
  const service = new ScheduledReportsService(pool);
  const internals = service as any;
  jest.spyOn(internals.repository, 'findDueReports').mockResolvedValue(rows);
  jest.spyOn(internals, 'generateReport').mockImplementation(async () => {
    if (deleted) await organizationService.deleteOrganization(org.id, '00000000-0000-4000-8000-0000000000b1');
    if (fails) throw new Error('generation failed');
    return { pdf: Buffer.from('x'), recordsProcessed: 1, fileSizeBytes: 1 };
  });
  const email = jest.spyOn(internals, 'deliverViaEmail').mockResolvedValue(undefined);
  const slack = jest.spyOn(internals, 'deliverViaSlack').mockResolvedValue('sent');
  await service.processScheduledReports();
  const sent = deleted || fails ? 0 : 1;
  const status = fails ? 'failed' : 'success';
  expect(email).toHaveBeenCalledTimes(sent);
  expect(slack).toHaveBeenCalledTimes(sent);
  expect((await pool.query('SELECT status, email_sent, slack_sent FROM scheduled_report_executions WHERE scheduled_report_id = $1', [rows[0].id])).rows)
    .toEqual(deleted ? [] : [{ status, email_sent: !fails, slack_sent: !fails }]);
  const after = (await pool.query('SELECT * FROM scheduled_reports WHERE id = $1', [rows[0].id])).rows;
  if (deleted) expect(after).toEqual(rows);
  else expect(after[0].last_run_status).toBe(status);
});

describe('the customer role is never assumed for a deleted workspace (founder ruling L1)', () => {
  const HOUR = 60 * 60 * 1000;
  const remove = (id: string) => organizationService.deleteOrganization(id, '00000000-0000-4000-8000-0000000000b1');
  const sts = () => jest.spyOn(STSClient.prototype, 'send').mockImplementation(async () => ({
    Credentials: { AccessKeyId: 'ASIAEXAMPLE', SecretAccessKey: 'secret-example', SessionToken: 'token-example', Expiration: new Date(Date.now() + HOUR) } }));

  /** Real S3 clients, no network: a request that gets as far as being signed is counted and stopped. */
  const realS3Client = () => {
    const requests = { signed: 0 };
    jest.spyOn(AWSClientFactory, 'buildClients').mockImplementation((region: string, credentials: any) => {
      const s3 = new S3Client({ region, credentials });
      s3.middlewareStack.add(() => async () => { requests.signed += 1; throw new Error('stopped before the network'); }, { step: 'finalizeRequest', priority: 'low', name: 'testStop' });
      return { enabled: true, region, ec2: {}, rds: {}, s3, cloudWatch: {}, lambda: {}, elb: {}, cloudFront: {}, iam: {}, resourceExplorer: {} } as any;
    });
    return requests;
  };

  it('clients and Cost Explorer reads: refused before STS while the account row is still active; a live workspace assumes it', async () => {
    const send = sts();
    const live = await connectedOrg();
    const deleted = await connectedOrg();
    await markDeleted(deleted.id);
    await expect(AWSClientFactory.createClients(deleted.id)).rejects.toBeInstanceOf(WorkspaceNotActiveError);
    await expect(AWSCostService.createForOrg(deleted.id, pool)).rejects.toBeInstanceOf(WorkspaceNotActiveError);
    expect(send).not.toHaveBeenCalled();
    await AWSClientFactory.createClients(live.id);
    await AWSCostService.createForOrg(live.id, pool);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it.each([['stays live', false], ['is deleted', true]])('a running scan whose credentials need a refresh when its workspace %s', async (_label, deleted) => {
    const send = sts();
    const org = await connectedOrg();
    const requests = realS3Client();
    let outcome: unknown;
    let before = -1;
    jest.spyOn(costOptimizationService, 'analyzeAllResources').mockImplementation(async (_org, scanContext) => {
      if (deleted) await remove(org.id);
      before = requests.signed;
      const now = Date.now();
      const clock = jest.spyOn(Date, 'now').mockReturnValue(now + HOUR - 60_000);
      outcome = await scanContext!.clientsFor('us-east-1').s3.send(new ListBucketsCommand({})).catch((e: unknown) => e);
      clock.mockRestore();
      return { observations: [], riRecommendations: [], riSucceeded: false, homeRegion: 'us-east-1' };
    });
    const scan = new AWSResourceDiscoveryService(pool).discoverAllResources(org.id);
    if (deleted) await expect(scan).rejects.toMatchObject({ reason: 'account_changed' });
    else await scan;
    expect(before).toBeGreaterThanOrEqual(0);
    expect(send).toHaveBeenCalledTimes(deleted ? 1 : 2);
    expect(requests.signed - before).toBe(deleted ? 0 : 1);
    if (deleted) expect(outcome).toBeInstanceOf(WorkspaceNotActiveError);
    else expect(outcome).toMatchObject({ message: 'stopped before the network' });
  });

  it('inside a phase: once the heartbeat has noticed the delete, the scan sends no further request', async () => {
    sts();
    const requests = realS3Client();
    const org = await connectedOrg();
    const service = new AWSResourceDiscoveryService(pool);
    (service as any).leaseTiming = { heartbeat: { intervalMs: 50 } };
    let refused: unknown;
    let sentAfter = -1;
    jest.spyOn(costOptimizationService, 'analyzeAllResources').mockImplementation(async (_org, scanContext) => {
      const s3 = scanContext!.clientsFor('us-east-1').s3;
      const request = () => s3.send(new ListBucketsCommand({})).catch((e: unknown) => e);
      await remove(org.id);
      for (const until = Date.now() + 10_000; Date.now() < until && !isLeaseLost(refused); ) {
        await new Promise((resolve) => setTimeout(resolve, 25));
        refused = await request();
      }
      const before = requests.signed;
      await request();
      sentAfter = requests.signed - before;
      return { observations: [], riRecommendations: [], riSucceeded: false, homeRegion: 'us-east-1' };
    });
    await expect(service.discoverAllResources(org.id)).rejects.toMatchObject({ reason: 'account_changed' });
    expect(refused).toMatchObject({ code: 'SCAN_LEASE_LOST', reason: 'account_changed' });
    expect(sentAfter).toBe(0);
  }, 20_000);

  it('cost pass: once the lease check throws, no detector call is sent', async () => {
    const org = await connectedOrg();
    const calls: string[] = [];
    const client = { send: jest.fn(async (command: object) => { calls.push(command.constructor.name); return {}; }) };
    jest.spyOn(AWSClientFactory, 'createClients').mockResolvedValue({
      enabled: true, region: 'us-east-1', ec2: client, rds: client, s3: client, cloudWatch: client, cloudWatchLogs: client, lambda: client, eks: client, iam: client,
      getDynamoDBClientForRegion: () => client, getApplicationAutoScalingClientForRegion: () => client, getCloudWatchClientForRegion: () => client,
    } as any);
    await costOptimizationService.analyzeAllResources(org.id, undefined, { checkpoint: () => { throw new Error('lease lost'); } }).catch(() => undefined);
    expect(calls).toEqual([]);
    await costOptimizationService.analyzeAllResources(org.id, undefined, { checkpoint: () => undefined }).catch(() => undefined);
    expect(calls.length).toBeGreaterThan(0);
  });
});
