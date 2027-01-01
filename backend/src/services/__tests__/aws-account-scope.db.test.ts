/**
 * M8 V1-A: the application's writers and readers under the database's account rule, run as
 * a role like devcontrol (row level security applies), against committed rows.
 *
 *   1. One connection, today's keys still there: every write path stamps the account, also over
 *      rows stored before the account was recorded, and no read returns the account.
 *   2. Two accounts in one workspace (as after V1-D): the same natural keys live in both, and a
 *      row of one is never returned, counted, changed or ended for the other.
 *   3. Static: one place writes the session settings; every INSERT into a stamped table is known.
 *
 * Serial (jest.serial-files.js): part 2 takes today's unique keys off and puts them back.
 */
const savedPgOptions = process.env.PGOPTIONS;
/** Stands in for devcontrol, which has no table grants in the CI bootstrap: the same grants, no bypass. */
const ROLE = `v1a_app_${process.pid}`;
process.env.PGOPTIONS = `-c role=${ROLE}`; // read by node-pg when config/database builds its pool

import { Pool, PoolClient } from 'pg';
import * as fs from 'fs';
import * as path from 'path';
import type { HeldLease } from '../scan-lease';
import type { ClaimableTable } from '../../repositories/aws-account-claim';
import type { CreateRecommendationRequest } from '../../types';
import type { DetectorObservation } from '../cost-optimization.service';

/* eslint-disable @typescript-eslint/no-require-imports */
const { pool } = require('../../config/database') as typeof import('../../config/database');
const { runWithAwsAccount, workspaceTagSql, chosenAwsAccountId } = require('../../config/aws-account-scope') as typeof import('../../config/aws-account-scope');
const { ensureSharedFixtureTable } = require('../../routes/__tests__/shared-fixture-tables') as typeof import('../../routes/__tests__/shared-fixture-tables');
const { currentConnectionIdentity, withConnectionFence } = require('../aws-connection-fence') as typeof import('../aws-connection-fence');
const { acquireScanLease, releaseLease, withFencedTransaction } = require('../scan-lease') as typeof import('../scan-lease');
const { SCAN_KIND_DISCOVERY } = require('../scan-session') as typeof import('../scan-session');
const { CostRecommendationsRepository } = require('../../repositories/cost-recommendations.repository');
const { CostAnalysisRunsRepository } = require('../../repositories/cost-analysis-runs.repository');
const { AccountSecurityFindingsRepository } = require('../../repositories/account-security-findings.repository');
const { SecurityHubFindingsRepository } = require('../../repositories/security-hub-findings.repository');
const { SecurityHubStateRepository } = require('../../repositories/security-hub-state.repository');
const { Soc2EvidenceRepository } = require('../../repositories/soc2-evidence.repository');
const { AWSResourcesRepository } = require('../../repositories/awsResources.repository');
const { ComplianceFrameworksRepository } = require('../../repositories/compliance-frameworks.repository');
const { startFrameworkRun, readFrameworkEvaluations } = require('../../repositories/framework-evaluations.repository') as typeof import('../../repositories/framework-evaluations.repository');
const { claimUnattributed } = require('../../repositories/aws-account-claim') as typeof import('../../repositories/aws-account-claim');
const { insertRun } = require('../../repositories/cost-anomalies.repository') as typeof import('../../repositories/cost-anomalies.repository');
const { RiskTrackingService } = require('../risk-tracking.service') as typeof import('../risk-tracking.service');
const { AWSResourceDiscoveryService } = require('../awsResourceDiscovery') as typeof import('../awsResourceDiscovery');
const { ActivityFeedService } = require('../activity-feed.service');
const { fetchServiceById } = require('../../routes/services.routes') as typeof import('../../routes/services.routes');
/* eslint-enable @typescript-eslint/no-require-imports */

const A = '111122223333';
const B = '123456789012';
const C = '444455556666';
const role = (account: string) => `arn:aws:iam::${account}:role/DevControlRole`;

const TABLES = [
  'account_security_findings', 'aws_resources', 'compliance_scans', 'cost_analysis_runs', 'cost_anomaly_runs', 'cost_finding_detections',
  'cost_recommendations', 'framework_evaluation_runs', 'organization_security_hub_state', 'resource_discovery_jobs', 'risk_score_history',
  'security_hub_findings', 'soc2_control_evaluations', 'soc2_evidence_observations',
];

/** The owner: seeds and reads past the rule. */
let admin: Pool;
const orgs: string[] = [];
const frameworkOf = new Map<string, string>();

async function workspace(...accounts: string[]): Promise<string> {
  const name = `v1a-app-${process.pid}-${Date.now()}-${orgs.length}`;
  const { rows } = await admin.query(`INSERT INTO organizations (name, slug, display_name) VALUES ($1, $1, $1) RETURNING id::text AS id`, [name]);
  orgs.push(rows[0].id);
  const framework = await admin.query(`INSERT INTO compliance_frameworks (organization_id, name, framework_type) VALUES ($1, 'v1a', 'custom') RETURNING id::text AS id`, [rows[0].id]);
  frameworkOf.set(rows[0].id, framework.rows[0].id);
  for (const account of accounts) await connect(rows[0].id, account);
  return rows[0].id;
}
const connect = (org: string, account: string) =>
  admin.query(`INSERT INTO aws_accounts (org_id, role_arn, account_id, status, region, connected_at) VALUES ($1, $2, $3, 'active', 'us-east-1', NOW())`, [org, role(account), account]);

async function tagged<T>(org: string, fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query(workspaceTagSql(), [org]);
    return await fn(client);
  } finally {
    client.release();
  }
}

/** The column that says whose a row is: the older tables hold the ID, V1-A's a reference. */
const accountColumn = (table: string) => (['cost_anomaly_runs', 'resource_discovery_jobs'].includes(table) ? 'aws_account_id' : 'aws_account_ref');
/** What that column holds for an account. */
const held = async (table: string, account: string): Promise<string> =>
  accountColumn(table) === 'aws_account_id' ? account : (await admin.query('SELECT aws_account_ref($1) AS r', [account])).rows[0].r;
/** The workspace's rows as before the migration's backfill, or as it leaves a workspace alone. */
const unattribute = async (org: string, tables: string[]): Promise<void> => {
  for (const table of tables) await admin.query(`UPDATE ${table} SET ${accountColumn(table)} = NULL WHERE organization_id = $1`, [org]);
};

/** Per table, how many rows each account has in the workspace, read past the rule by the owner. */
async function stamped(org: string, tables: string[] = TABLES): Promise<Record<string, Record<string, number>>> {
  const out: Record<string, Record<string, number>> = {};
  for (const table of tables) {
    const { rows } = await admin.query(`SELECT COALESCE(${accountColumn(table)}, 'none') AS a, count(*)::int AS n FROM ${table} WHERE organization_id = $1 GROUP BY 1`, [org]);
    const accountOf = new Map(await Promise.all([A, B, C].map(async (a) => [await held(table, a), a] as const)));
    out[table] = Object.fromEntries(rows.map((r) => [r.a === 'none' ? 'none' : accountOf.get(r.a) ?? 'unknown', r.n]));
  }
  return out;
}

const identityOf = (org: string, account: string): Promise<string> =>
  tagged(org, async (client) => (await currentConnectionIdentity(client, org, account))!);

async function withLease<T>(org: string, account: string, fn: (lease: HeldLease) => Promise<T>): Promise<T> {
  const connection = await identityOf(org, account);
  const lease = (await tagged(org, (c) => acquireScanLease(c, { organizationId: org, awsAccountId: account, scanKind: SCAN_KIND_DISCOVERY, connection }, 'v1a')))!;
  try {
    return await fn(lease);
  } finally {
    await tagged(org, (c) => releaseLease(c, lease));
  }
}

const rec = (id: string): CreateRecommendationRequest => ({
  resource_id: id, resource_name: id, resource_type: 'EC2', issue: 'EC2 instance idle v1a', description: 'd', potential_savings: 10, severity: 'LOW', aws_region: 'us-east-1',
});
const detected = (...ids: string[]): DetectorObservation => ({ issue: 'EC2 instance idle v1a', success: true, recommendations: ids.map(rec) });

/**
 * Every write path of a scan or job for one account, with the same natural keys whichever the
 * account. None names the account to the database: the fence takes it from the connection.
 */
async function writeEverything(org: string, account: string): Promise<void> {
  const connection = await identityOf(org, account);
  const discovery = new AWSResourceDiscoveryService(pool) as any;
  await withLease(org, account, async (lease) => {
    await tagged(org, async (client) => {
      const fenced = (fn: (c: PoolClient) => Promise<unknown>) => withFencedTransaction(client, lease, () => fn(client));
      const totals = { created: 0, updated: 0 };
      const resource = {
        organization_id: org, resource_arn: 'arn:aws:s3:::shared', resource_id: 'shared', resource_name: 'shared', resource_type: 's3', region: 'us-east-1',
        status: 'active', metadata: { object_count: 0 }, compliance_issues: [], estimated_monthly_cost: 1,
      };
      await discovery.upsertFenced(fenced, org, [resource], (r: any) => r.resource_arn, (r: any, c: PoolClient, key: string) => discovery.upsertResource(c, r, key), totals);
      const entry = { arn: 'arn:aws:sqs:us-east-1:*:q', resourceType: 'sqs', region: 'us-east-1', tags: {}, tagsState: 'read', service: 'sqs' };
      await discovery.upsertFenced(fenced, org, [entry], (e: any) => e.arn, (e: any, c: PoolClient, key: string) => discovery.upsertGenericResource(c, org, e, null, key), totals);
      await fenced((c) => discovery.insertFailedJob(c, org, ['s3'], 'x'));
      await fenced((c) => startFrameworkRun(c, { organizationId: org, framework: 'cis', applicability: 'enabled', reasonCode: 'x', discoveryJobId: null, evaluatorVersion: '1' } as any));
      await fenced((c) => insertRun(c, org, {
        awsAccountId: account, kind: 'detection', trigger: 'daily', utcDay: '2026-12-30', startedAt: new Date(), finishedAt: new Date(), outcome: 'failed', errorCode: 'x', ruleVersion: '1',
      }));
      await fenced((c) => new ComplianceFrameworksRepository(pool).createScan({ organization_id: org, framework_id: frameworkOf.get(org), scan_type: 'manual' }, c));
    });
    const costs = new CostRecommendationsRepository();
    await costs.reconcileActiveRecommendations(org, [detected('i-shared', 'i-hidden')], undefined, lease);
    await new AccountSecurityFindingsRepository().reconcileScan(org, new Date(), [
      { findingKey: 'root-mfa', category: 'iam', severity: 'high', title: 't', recommendation: 'r', resourceIdentifier: 'root' },
    ], ['iam'], 'us-east-1', lease);
    await new CostAnalysisRunsRepository().createFenced(org, { source: 'manual' }, { lease });
    await new Soc2EvidenceRepository(pool).persistComputation(org, [{
      organization_id: org, criterion_id: 'CC6.1', resource_arn: null, resource_type: 's3', provenance: 'OBSERVED', result: 'SUPPORTS',
      observed_at: new Date(), collected_at: new Date(), source: { kind: 'x' } as any, explanation: 'e',
    }], [], [{
      organization_id: org, criterion_id: 'CC6.1', disposition_class: 'A_OBSERVABLE', evidence_summary: { supports: 1, contradicts: 0, unknown: 0 }, customer_evidence_ids: [], computed_at: new Date(),
    }], lease);
  });
  await new SecurityHubFindingsRepository().upsertFindings(org, [{
    findingId: 'hub-1', productArn: 'p', region: 'us-east-1', title: 't', severity: 'high', complianceStatus: 'FAILED', recordState: 'ACTIVE', workflowStatus: 'NEW',
    securityControlId: 'IAM.5', associatedStandardIds: [], relatedRequirements: [], resourceType: null, resourceId: null,
    securityHubCreatedAt: new Date().toISOString(), securityHubUpdatedAt: new Date().toISOString(),
  }], connection);
  await new SecurityHubStateRepository().markSyncStarted(org, connection);
  // The one writer that finds its connection itself: about the chosen account, or the only one.
  const snapshot = () => new RiskTrackingService(pool).storeDailySnapshot(org);
  expect(await (chosenAwsAccountId() === undefined ? runWithAwsAccount(account, snapshot) : snapshot())).toBe(true);
}

/** Hides i-hidden behind a decision, so the next scan records a detection instead of a finding. */
async function dismissHidden(org: string): Promise<void> {
  await admin.query(`UPDATE cost_recommendations SET status = 'DISMISSED' WHERE organization_id = $1 AND resource_id = 'i-hidden'`, [org]);
}

/** What the readers of pages, exports and the AI return for the workspace. */
async function readEverything(org: string): Promise<Record<string, any>> {
  const resources = new AWSResourcesRepository(pool);
  const costs = new CostRecommendationsRepository();
  const findings = new AccountSecurityFindingsRepository();
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { requestContext } = require('../../config/database');
  return tagged(org, (client) => requestContext.run(client, async () => {
    const list = await resources.findAll(org, {});
    const costList = await costs.findAll(org);
    const active = await findings.getActive(org);
    const scans = await new ComplianceFrameworksRepository(pool).findScansByOrganization(org);
    return {
      resources: list, resource: await resources.findById(list.resources[0].id, org), service: await fetchServiceById(org, list.resources[0].id),
      orphaned: await resources.getOrphaned(org), stats: await resources.getStats(org),
      costs: costList, cost: await costs.findById(costList[0].id, org), costStats: await costs.getStats(org), hidden: await costs.getHiddenFindings(org),
      findings: active, finding: await findings.getById(org, active[0].id),
      scans, scan: await new ComplianceFrameworksRepository(pool).findScanById(scans[0].id),
      runs: await new CostAnalysisRunsRepository().getLatest(org), jobs: await resources.getDiscoveryJobs(org),
      hub: await new SecurityHubFindingsRepository().getFreshActiveFindingsForControl(org, 'IAM.5', new Date(0)),
      hubState: await new SecurityHubStateRepository().get(org),
      observations: await new Soc2EvidenceRepository(pool).getObservations(org), evaluations: await new Soc2EvidenceRepository(pool).getControlEvaluations(org),
      trend: await new RiskTrackingService(pool).getRiskScoreTrend(org), frameworks: await readFrameworkEvaluations(client, org),
    };
  }));
}

const ONE_EACH = (account: string): Record<string, Record<string, number>> => ({
  ...Object.fromEntries(TABLES.map((t) => [t, { [account]: 1 }])), aws_resources: { [account]: 2 }, cost_recommendations: { [account]: 2 }, cost_finding_detections: {},
});

beforeAll(async () => {
  admin = new Pool({
    max: 1,
    host: process.env.DB_HOST || 'localhost', port: parseInt(process.env.DB_PORT || '5432'), database: process.env.DB_NAME || 'platform_portal',
    user: process.env.DB_USER || 'postgres', password: process.env.DB_PASSWORD || 'postgres', options: '-c role=none',
  });
  await ensureSharedFixtureTable(admin, 'aws_accounts');
  await admin.query(`CREATE ROLE ${ROLE} NOLOGIN NOSUPERUSER NOBYPASSRLS`);
  await admin.query(`GRANT USAGE ON SCHEMA public TO ${ROLE}`);
  await admin.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${ROLE}`);
  await admin.query(`GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO ${ROLE}`);
  await admin.query(`GRANT EXECUTE ON FUNCTION current_aws_account_scope(), current_aws_account_ref(), aws_account_scope_is_sole(), aws_account_is_of_workspace(varchar) TO ${ROLE}`);
  await admin.query('DELETE FROM aws_accounts WHERE account_id = ANY($1)', [[A, B, C]]);
});

afterAll(async () => {
  await admin.query('DELETE FROM aws_accounts WHERE org_id = ANY($1)', [orgs]);
  await admin.query('DELETE FROM organizations WHERE id = ANY($1)', [orgs]);
  await pool.end();
  try {
    await admin.query(`DROP OWNED BY ${ROLE}`);
    await admin.query(`DROP ROLE ${ROLE}`);
  } finally {
    await admin.end();
  }
  if (savedPgOptions === undefined) delete process.env.PGOPTIONS;
  else process.env.PGOPTIONS = savedPgOptions;
});

describe('one connection, today\'s keys', () => {
  it('runs under row level security, so the rule applies', async () => {
    expect((await pool.query('SELECT current_user AS u')).rows[0].u).toBe(ROLE);
  });

  it('every write path stamps the account, and stamps it on rows stored before it was recorded, without a duplicate', async () => {
    const org = await workspace(A);
    await writeEverything(org, A);
    expect(await stamped(org)).toEqual(ONE_EACH(A));

    // As before the migration's backfill, or for a workspace it left alone.
    await unattribute(org, TABLES.filter((t) => t !== 'cost_anomaly_runs'));
    await dismissHidden(org);
    await writeEverything(org, A);
    const after = await stamped(org);
    for (const table of ['aws_resources', 'account_security_findings', 'security_hub_findings', 'organization_security_hub_state', 'soc2_evidence_observations', 'soc2_control_evaluations', 'risk_score_history']) {
      expect([table, after[table]]).toEqual([table, ONE_EACH(A)[table]]);
    }
    // The decision is not the scan's to claim: still there, still hiding its finding.
    expect(after.cost_recommendations).toEqual({ [A]: 1, none: 1 });
    expect(after.cost_finding_detections).toEqual({ [A]: 1 });
    // An unattributed detection is claimed too.
    await unattribute(org, ['cost_finding_detections']);
    await writeEverything(org, A);
    expect((await stamped(org, ['cost_finding_detections'])).cost_finding_detections).toEqual({ [A]: 1 });
  });

  it('reads return attributed and unattributed rows alike, and never the account', async () => {
    const org = await workspace(B);
    await writeEverything(org, B);
    await dismissHidden(org);
    await writeEverything(org, B);
    const attributed = await readEverything(org);
    expect(attributed.resources.total).toBe(2);
    expect(attributed.trend.history).toHaveLength(1);
    expect(JSON.stringify(attributed)).not.toMatch(new RegExp(`aws_account_(id|ref)|awsAccountId|${B}|${await held('aws_resources', B)}`));

    // The same workspace as the database held it before V1-A: the output is the same.
    await unattribute(org, TABLES.filter((t) => t !== 'cost_anomaly_runs'));
    const unattributed = await readEverything(org);
    const steady = (value: any) => JSON.stringify(value).replace(/"(updated_at|calculatedAt|generatedAt|timestamp)":"[^"]*"/g, '');
    expect(steady(unattributed)).toBe(steady(attributed));
  });
});

describe('two accounts in one workspace', () => {
  /** Today's keys, which V1-D drops: [table, name, whether a constraint, definition]. */
  let old: { t: string; name: string; constraint: boolean; def: string }[] = [];
  let org: string;
  let neighbour: string;

  beforeAll(async () => {
    await admin.query('DELETE FROM aws_accounts WHERE org_id = ANY($1)', [orgs]);
    old = (await admin.query(`
      SELECT i.indrelid::regclass::text AS t, i.indexrelid::regclass::text AS name, c.oid IS NOT NULL AS constraint,
             COALESCE(pg_get_constraintdef(c.oid), pg_get_indexdef(i.indexrelid)) AS def
        FROM pg_index i LEFT JOIN pg_constraint c ON c.conindid = i.indexrelid AND c.contype IN ('p', 'u') AND c.conrelid = i.indrelid
       WHERE i.indisunique AND pg_get_indexdef(i.indexrelid) !~ '\\((id|id, organization_id)\\)' AND pg_get_indexdef(i.indexrelid) !~ 'aws_account_ref'
         AND i.indrelid::regclass::text = ANY($1)`,
      [['aws_resources', 'cost_recommendations', 'cost_finding_detections', 'account_security_findings', 'security_hub_findings', 'organization_security_hub_state', 'soc2_evidence_observations', 'soc2_control_evaluations', 'risk_score_history']])).rows;
    expect(old.map((k) => k.t).sort()).toHaveLength(9);
    for (const key of old) await admin.query(key.constraint ? `ALTER TABLE ${key.t} DROP CONSTRAINT ${key.name}` : `DROP INDEX ${key.name}`);
    await admin.query('ALTER TABLE aws_accounts DROP CONSTRAINT aws_accounts_org_id_key');
    org = await workspace(A, B);
    neighbour = await workspace(C);
    await writeEverything(org, A);
    await writeEverything(org, B);
    await writeEverything(neighbour, C);
  }, 60_000);

  afterAll(async () => {
    await admin.query('DELETE FROM aws_accounts WHERE org_id = ANY($1)', [orgs]);
    await admin.query('DELETE FROM organizations WHERE id = ANY($1)', [orgs]);
    for (const key of old) await admin.query(key.constraint ? `ALTER TABLE ${key.t} ADD CONSTRAINT ${key.name} ${key.def}` : key.def);
    await admin.query('ALTER TABLE aws_accounts ADD CONSTRAINT aws_accounts_org_id_key UNIQUE (org_id)');
  });

  it('every write path stamped its own account, with the same natural keys in both', async () => {
    const both = await stamped(org);
    for (const table of TABLES) expect([table, both[table]]).toEqual([table, { ...ONE_EACH(A)[table], ...ONE_EACH(B)[table] }]);
    expect(await stamped(neighbour)).toEqual(ONE_EACH(C));
  });

  it('every read returns and counts the chosen account\'s rows only', async () => {
    const ids = async (account: string, table: string) =>
      (await admin.query(`SELECT id::text AS id FROM ${table} WHERE organization_id = $1 AND ${accountColumn(table)} = $2 ORDER BY 1`, [org, await held(table, account)])).rows.map((r) => r.id);
    for (const account of [A, B]) {
      const seen = await runWithAwsAccount(account, () => readEverything(org));
      const sorted = (rows: { id: string }[]) => rows.map((r) => r.id).sort();
      expect(sorted(seen.resources.resources)).toEqual(await ids(account, 'aws_resources'));
      expect([seen.resources.total, seen.stats.total_resources]).toEqual([2, 2]);
      expect(sorted(seen.costs)).toEqual(await ids(account, 'cost_recommendations'));
      expect(sorted(seen.findings)).toEqual(await ids(account, 'account_security_findings'));
      expect(sorted(seen.scans)).toEqual(await ids(account, 'compliance_scans'));
      expect(sorted(seen.runs)).toEqual(await ids(account, 'cost_analysis_runs'));
      expect(sorted(seen.jobs)).toEqual(await ids(account, 'resource_discovery_jobs'));
      expect([seen.hub.length, seen.observations.length, seen.evaluations.length, seen.trend.history.length]).toEqual([1, 1, 1, 1]);
      expect(JSON.stringify(seen)).not.toMatch(/aws_account_(id|ref)|111122223333|123456789012/);
    }
  });

  it('another account\'s resource is not found by its id', async () => {
    const other = (await admin.query('SELECT id::text AS id FROM aws_resources WHERE organization_id = $1 AND aws_account_ref = $2 LIMIT 1', [org, await held('aws_resources', B)])).rows[0].id;
    const find = () => tagged(org, async (client) => (await client.query('SELECT 1 FROM aws_resources WHERE id = $1', [other])).rowCount);
    expect(await runWithAwsAccount(A, find)).toBe(0);
    expect(await runWithAwsAccount(B, find)).toBe(1);
  });

  it('framework results follow their resource: checks and reconciliations of another account\'s are not read, changed or written', async () => {
    const { rows } = await admin.query('SELECT id::text AS id, aws_account_ref AS a FROM aws_resources WHERE organization_id = $1', [org]);
    const refA = await held('aws_resources', A);
    for (const r of rows) {
      await admin.query(`INSERT INTO framework_evaluation_reconciliations (organization_id, resource_id, first_failed_at, last_failed_at, failure_count, failure_code, last_run_generation) VALUES ($1, $2, now(), now(), 1, 'persist_failed', 1)`, [org, r.id]);
      await admin.query(`INSERT INTO compliance_check_evaluations (organization_id, resource_id, source_kind, source_key, check_key, evaluation_state, evidence_basis, reason_code, run_generation, evaluator_version)
        VALUES ($1, $2, 'framework', 'cis', 'c1', 'not_evaluated', 'none', 'x', 1, '1')`, [org, r.id]);
    }
    const own = rows.filter((r) => r.a === refA).map((r) => r.id).sort();
    expect([own.length, rows.length]).toEqual([2, 4]);
    const read = () => tagged(org, async (client) => {
      const { checks, reconciliations } = await readFrameworkEvaluations(client, org);
      return { checks: checks.map((r: any) => r.resource_id).sort(), reconciliations: reconciliations.map((r: any) => r.resource_id).sort() };
    });
    expect(await runWithAwsAccount(A, read)).toEqual({ checks: own, reconciliations: own });
    const other = rows.find((r) => r.a !== refA)!.id;
    for (const table of ['compliance_check_evaluations', 'framework_evaluation_reconciliations']) {
      const changed = () => tagged(org, async (c) => (await c.query(`UPDATE ${table} SET organization_id = organization_id WHERE organization_id = $1`, [org])).rowCount);
      expect([table, await runWithAwsAccount(A, changed)]).toEqual([table, 2]);
      const copy = () => tagged(org, (c) => c.query(table === 'compliance_check_evaluations'
        ? `INSERT INTO compliance_check_evaluations (organization_id, resource_id, source_kind, source_key, check_key, evaluation_state, evidence_basis, reason_code, run_generation, evaluator_version) VALUES ($1, $2, 'framework', 'cis', 'c2', 'not_evaluated', 'none', 'x', 1, '1')`
        : `INSERT INTO framework_evaluation_reconciliations (organization_id, resource_id, first_failed_at, last_failed_at, failure_count, failure_code, last_run_generation) VALUES ($1, $2, now(), now(), 1, 'x', 1)`, [org, other]));
      await expect(runWithAwsAccount(A, copy)).rejects.toMatchObject({ code: '42501' });
    }
  });

  it('the activity feed shows the security score of the chosen account only', async () => {
    for (const [account, score] of [[A, 11], [B, 22]] as const) {
      await admin.query('UPDATE risk_score_history SET overall_score = $3 WHERE organization_id = $1 AND aws_account_ref = $2', [org, await held('risk_score_history', account), score]);
    }
    const scores = async () => (await new ActivityFeedService(pool).getActivityFeed(org)).filter((e: any) => e.type === 'score').map((e: any) => e.message);
    expect(await runWithAwsAccount(A, scores)).toEqual(['Security score updated · 11/100']);
    expect(await runWithAwsAccount(B, scores)).toEqual(['Security score updated · 22/100']);
  });

  it('a risk snapshot is its connection\'s account\'s, also on a connection tagged with the workspace only', async () => {
    const ref = await held('risk_score_history', B);
    await admin.query('DELETE FROM risk_score_history WHERE organization_id = $1 AND aws_account_ref = $2', [org, ref]);
    // As the daily job: the caller's own connection, tagged before any account was chosen.
    const stored = await tagged(org, (client) => runWithAwsAccount(B, () => new RiskTrackingService(pool).storeDailySnapshot(org, client)));
    expect(stored).toBe(true);
    expect((await stamped(org, ['risk_score_history'])).risk_score_history).toEqual({ [A]: 1, [B]: 1 });
  });

  it('a scan of one account that finds nothing ends only that account\'s findings', async () => {
    await withLease(org, B, async (lease) => {
      await new CostRecommendationsRepository().reconcileActiveRecommendations(org, [detected()], undefined, lease);
      await new AccountSecurityFindingsRepository().reconcileScan(org, new Date(Date.now() + 1000), [], ['iam'], 'us-east-1', lease);
    });
    expect((await stamped(org, ['cost_recommendations'])).cost_recommendations).toEqual({ [A]: 2 });
    const { rows } = await admin.query('SELECT aws_account_ref AS a, status FROM account_security_findings WHERE organization_id = $1 ORDER BY status', [org]);
    expect(rows).toEqual([{ a: await held('account_security_findings', A), status: 'active' }, { a: await held('account_security_findings', B), status: 'resolved' }]);
  });

  it('no account chosen: refused, never both; the risk history and framework results too', async () => {
    await expect(tagged(org, (c) => c.query('SELECT count(*) FROM aws_resources'))).rejects.toMatchObject({ code: 'DC409' });
    await expect(new RiskTrackingService(pool).getRiskScoreTrend(org)).rejects.toMatchObject({ code: 'DC409' });
    for (const table of ['risk_score_history', 'compliance_check_evaluations', 'framework_evaluation_reconciliations']) {
      await expect(tagged(org, (c) => c.query(`SELECT count(*) FROM ${table}`))).rejects.toMatchObject({ code: 'DC409' });
    }
  });

  it('another workspace\'s account shows nothing of this one, and the choice does not outlive its connection', async () => {
    const foreign = () => tagged(neighbour, async (c) => (await c.query('SELECT count(*)::int AS n FROM aws_resources')).rows[0].n);
    expect(await runWithAwsAccount(A, foreign)).toBe(0);
    expect(await foreign()).toBe(2);
    await runWithAwsAccount(A, () => tagged(org, (c) => c.query('SELECT 1')));
    const clients = await Promise.all(Array.from({ length: 5 }, () => pool.connect()));
    for (const c of clients) {
      const { rows } = await c.query(`SELECT COALESCE(current_setting('app.current_organization_id', true), '') || COALESCE(current_setting('app.current_aws_account_id', true), '') AS left_over`);
      c.release();
      expect(rows[0].left_over).toBe('');
    }
  });

  it('work whose connection changed writes nothing', async () => {
    const connection = (await identityOf(org, B)).replace('us-east-1', 'eu-west-1');
    await expect(withConnectionFence(pool, org, connection, async () => 'written')).rejects.toThrow();
  });
});

describe('static', () => {
  const SRC = path.join(__dirname, '../..');
  const files = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? (e.name === '__tests__' ? [] : files(path.join(dir, e.name))) : e.name.endsWith('.ts') && !e.name.endsWith('.test.ts') ? [path.join(dir, e.name)] : []);
  const sources = files(SRC).map((f) => [path.relative(SRC, f), fs.readFileSync(f, 'utf8')] as const);

  it('a claim never reaches a GitHub App table, even if a caller names one', async () => {
    const sent: string[] = [];
    const client = { query: async (text: string) => { sent.push(text); return { rows: [{ there: true }] }; } };
    for (const table of ['github_installations', 'github_install_states', 'pipeline_repositories', 'pipeline_events', 'github_held_deliveries']) {
      expect(await claimUnattributed(client, table as ClaimableTable, 'x', 'true', [])).toBe('');
    }
    expect(sent).toEqual([]);
    await claimUnattributed(client, 'aws_resources', 'x', 'true', []);
    expect(sent.filter((s) => s.startsWith('UPDATE aws_resources SET'))).toHaveLength(1);
  });

  it('one module writes the session settings', () => {
    const writers = sources.filter(([, s]) => /set_config\(\s*'app\.current_/.test(s)).map(([f]) => f);
    // The seed of a new workspace's flags sets and restores the workspace tag around one call; it touches no AWS row.
    expect(writers).toEqual(['repositories/new-workspace-defaults.repository.ts']);
  });

  it('every INSERT into a stamped table is in a file this suite or the anomaly and telemetry suites run', () => {
    const inserts = [...new Set(sources.flatMap(([f, s]) => [...s.matchAll(/INSERT INTO (\w+)/g)].filter((m) => TABLES.includes(m[1])).map((m) => `${m[1]} ${f}`)))].sort();
    expect(inserts).toEqual([
      'account_security_findings repositories/account-security-findings.repository.ts',
      'aws_resources services/awsResourceDiscovery.ts',
      'compliance_scans repositories/compliance-frameworks.repository.ts',
      'cost_analysis_runs repositories/cost-analysis-runs.repository.ts',
      'cost_anomaly_runs repositories/cost-anomalies.repository.ts',
      'cost_finding_detections repositories/cost-recommendations.repository.ts',
      'cost_recommendations repositories/cost-recommendations.repository.ts',
      'framework_evaluation_runs repositories/framework-evaluations.repository.ts',
      'organization_security_hub_state repositories/security-hub-state.repository.ts',
      'resource_discovery_jobs services/awsResourceDiscovery.ts',
      'risk_score_history repositories/risk-score-history.repository.ts',
      'security_hub_findings repositories/security-hub-findings.repository.ts',
      'soc2_control_evaluations repositories/soc2-evidence.repository.ts',
      'soc2_evidence_observations repositories/soc2-evidence.repository.ts',
    ]);
  });
});
