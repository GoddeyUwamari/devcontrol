/**
 * Execution-time guards (soft-delete PR 1): a workspace deleted AFTER a job picked
 * it gets no AWS call and no row. Each workspace here still has an 'active'
 * aws_accounts row, as one deleted before connections were retired does, so the
 * connection fence alone would let the work through. A live workspace is the
 * control. The spend-anomaly job and the GitHub retry are tested beside their own
 * fixtures (cost-anomalies.db.test.ts, github-app-retry.db.test.ts); selection is
 * in job-demo-exclusion.test.ts. Placeholders only.
 */
import { Pool } from 'pg';
import { ResourceDiscoveryJob } from '../jobs/resourceDiscovery.job';
import { AWSClientFactory } from '../services/aws-client-factory.service';
import { AWSResourceDiscoveryService } from '../services/awsResourceDiscovery';
import { WorkspaceNotActiveError } from '../organizations/active-workspace';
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
  await connectPlaceholderAccount(pool, rows[0].id);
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
