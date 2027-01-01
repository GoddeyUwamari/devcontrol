/**
 * C4b-on ON-2: what every reader of cost findings serves, end to end (real routes and
 * authentication over live Postgres; build plan §5 rules b and d, §4, FD-2, FD-4).
 *
 *   - Rule (b): for a plan without EC2 rightsizing (and for every plan while the gate is off)
 *     each reader answers exactly as if the gated rows did not exist, proven by deleting them
 *     and reading again. Every action on such a row is a 404 that changes nothing.
 *   - Rule (d): AWS's own evidence only with gate AND plan AND the connected account.
 *   - c4b_server_identity, f1_default and the stored AWS accounts are in no response, email
 *     facts, AI evidence or log, for anyone.
 *   - A row with none of the C4b-on keys is served byte for byte as it is stored.
 *
 *   - Audit history is not a reader of findings: it is served unfiltered (founder ruling, Dec 24 2026),
 *     and never holds a C4b-on metadata value.
 *
 * The gate is a test spy only (D6). No test reaches AWS. Placeholder accounts only.
 */
import path from 'path';
import { EC2Client, DescribeInstancesCommand } from '@aws-sdk/client-ec2';
import { STSClient } from '@aws-sdk/client-sts';
import { pool as appPool } from '../../config/database';
import * as rightsizingRule from '../../config/ec2-rightsizing-rule';
import {
  AWS_IDLE_ESTIMATE_KEY, AWS_RIGHTSIZING_SIGNAL_KEY, C4B_SERVER_IDENTITY_KEY, DETECTOR_METADATA_KEYS,
  F1_DEFAULT_KEY, RETIRED_DETECTOR_METADATA_KEYS,
} from '../../config/cost-finding-metadata';
import {
  ISSUE_EC2_AWS_IDLE, ISSUE_EC2_IDLE_INSTANCE, ISSUE_EC2_RIGHTSIZING, ISSUE_S3_LIFECYCLE_OPTIMIZATION,
  getImplementedOptimizationRules, getOptimizationRules,
} from '../../config/optimization-rules';
import * as subscriptionMiddleware from '../../middleware/subscription.middleware';
import { CostRecommendationsRepository } from '../../repositories/cost-recommendations.repository';
import { WeeklySummaryRepository } from '../../repositories/weekly-summary.repository';
import { ActivityFeedService } from '../../services/activity-feed.service';
import { defaultEvidenceRegistry } from '../../services/ai/evidence/providers';
import { collectEvidence } from '../../services/ai/evidence/registry';
import { AWSClientFactory } from '../../services/aws-client-factory.service';
import costOptimizationService from '../../services/cost-optimization.service';
import { composeWeeklyBrief } from '../../services/weekly-brief/rules';
import { lowActivityMetadata } from '../../services/__tests__/helpers/low-activity-fixture';
import auditLogsRoutes from '../auditLogs.routes';
import awsRoutes from '../aws.routes';
import costRecommendationsRoutes from '../cost-recommendations.routes';
import { createRemediationRoutes } from '../remediation.routes';
import servicesIntelligenceRoutes from '../services-intelligence.routes';
import servicesRoutes from '../services.routes';
import { configureSelfProtectionPlaceholders, standInForExecutionRole } from './remediation-test-env';
import { RoleGateOrg, createRoleGateHarness } from './role-gate-harness';
import { ensureSharedFixtureTable } from './shared-fixture-tables';

const ACCOUNT_A = '111122223333';
const ACCOUNT_B = '444455556666';
const harness = createRoleGateHarness('c4b-on-2-readers');
const { pool, sendAs } = harness;
const ORIGINAL_ENV = { ...process.env };

type Plan = 'free' | 'starter' | 'pro' | 'enterprise' | 'held-pro' | 'unreadable';
interface Viewer { gate: 'on' | 'off'; plan: Plan }
const HIDDEN: Viewer[] = [
  { gate: 'on', plan: 'free' }, { gate: 'on', plan: 'starter' }, { gate: 'on', plan: 'held-pro' }, { gate: 'on', plan: 'unreadable' },
  { gate: 'off', plan: 'pro' }, { gate: 'off', plan: 'enterprise' },
];
const VISIBLE: Viewer[] = [{ gate: 'on', plan: 'pro' }, { gate: 'on', plan: 'enterprise' }];
const named = (viewers: Viewer[]) => viewers.map((v) => [`gate ${v.gate}, ${v.plan}`, v] as const);

const AWS_KEYS = [AWS_IDLE_ESTIMATE_KEY, AWS_RIGHTSIZING_SIGNAL_KEY];
const NEVER = [C4B_SERVER_IDENTITY_KEY, F1_DEFAULT_KEY, ACCOUNT_A, ACCOUNT_B];

const identity = (account: string, resource: string) => ({
  [C4B_SERVER_IDENTITY_KEY]: { aws_account_id: account, identity: `EC2|${account}|us-east-1|${resource}`, fingerprint: { instance_type: 'm5.large' } },
});
const awsEvidence = {
  [AWS_IDLE_ESTIMATE_KEY]: { monthly: { currency: 'USD', value: 61.2 }, kind: 'after', source: null, counted_in_totals: false },
  [AWS_RIGHTSIZING_SIGNAL_KEY]: { recommended_instance_type: 'm5.medium' },
};
const f1 = { [F1_DEFAULT_KEY]: { potential_savings: 50, savings_basis: 'estimated: placeholder default' } };
const rightsizingMetadata = (account: string, resource: string) => ({
  rule_version: 1, provenance: ['aws_evidence'], instance_type: 'm5.large', ec2_rightsizing: { source: 'aws_compute_optimizer' },
  savings_basis: 'aws_estimate', ...identity(account, resource),
});

interface Rec { resource: string; issue: string; status?: string; savings?: number; severity?: string; type?: string; metadata?: unknown }

/** A decided row was decided an hour ago, before its detection (a minute ago): no seeded time falls inside a read. */
async function insertRec(orgId: string, rec: Rec): Promise<string> {
  const { rows } = await pool.query(
    `INSERT INTO cost_recommendations (organization_id, resource_id, resource_name, resource_type, issue, description, potential_savings, severity, aws_region, metadata, status, created_at, updated_at)
     SELECT $1, $2, $2, $3, $4, 'placeholder', $5, $6, 'us-east-1', $7, $8, seeded.at, seeded.at
       FROM (SELECT NOW() - CASE WHEN $8 = 'ACTIVE' THEN interval '0' ELSE interval '1 hour' END AS at) seeded RETURNING id`,
    [orgId, rec.resource, rec.type ?? 'EC2', rec.issue, rec.savings ?? 0, rec.severity ?? 'LOW',
      rec.metadata === undefined ? '{}' : JSON.stringify(rec.metadata), rec.status ?? 'ACTIVE']
  );
  return rows[0].id;
}

async function insertDetection(orgId: string, rec: Rec, runId: string): Promise<void> {
  await pool.query(
    `INSERT INTO cost_finding_detections (organization_id, resource_id, issue, run_id, outcome, observed_at, detected_at, resource_name, resource_type, aws_region, description, potential_savings, severity, metadata)
     VALUES ($1, $2, $3, $4, 'detected', NOW() - interval '1 minute', NOW() - interval '1 minute', $2, 'EC2', 'us-east-1', 'placeholder', $5, $6, $7)`,
    [orgId, rec.resource, rec.issue, runId, rec.savings ?? 0, rec.severity ?? 'LOW', JSON.stringify(rec.metadata ?? {})]
  );
}

async function setPlan(orgId: string, plan: Plan): Promise<void> {
  const tier = plan === 'held-pro' ? 'pro' : plan === 'unreadable' ? 'enterprise' : plan;
  await pool.query(
    `UPDATE organizations SET subscription_tier = $2, subscription_status = 'active', billing_lifecycle_state = $3 WHERE id = $1`,
    [orgId, tier, plan === 'held-pro' ? 'restricted' : 'healthy']
  );
}

/** Makes the next reads this viewer's: the plan in the database, the gate by spy. */
async function viewAs(org: RoleGateOrg, viewer: Viewer): Promise<void> {
  await setPlan(org.orgId, viewer.plan);
  jest.spyOn(rightsizingRule, 'isEc2RightsizingEnabled').mockReturnValue(viewer.gate === 'on');
  const real = subscriptionMiddleware.organizationHasEntitlement;
  if (viewer.plan === 'unreadable' && !jest.isMockFunction(real)) {
    jest.spyOn(subscriptionMiddleware, 'organizationHasEntitlement').mockImplementation(async (id, entitlement, executor) => {
      if (entitlement === 'ec2Rightsizing') throw new Error(`plan read failed for ${ACCOUNT_A}`);
      return real(id, entitlement, executor);
    });
  }
}

const CHECKS = [
  { rule_id: 'ec2_idle', issue: ISSUE_EC2_IDLE_INSTANCE, outcome: 'complete', detected: 4, unknown: 0 },
  { rule_id: 's3_lifecycle', issue: ISSUE_S3_LIFECYCLE_OPTIMIZATION, outcome: 'complete', detected: 1, unknown: 0 },
  { rule_id: 'ec2_rightsizing', issue: ISSUE_EC2_RIGHTSIZING, outcome: 'complete', detected: 1, unknown: 0, ec2_rightsizing: { state: 'checked' } },
];

interface Seeded {
  org: RoleGateOrg;
  runId: string;
  ids: Record<'idle' | 's3' | 'rightsizing' | 'awsIdle' | 'rightsizingDismissed' | 'rightsizingResolved' | 'sameAccount' | 'otherAccount' | 'noAccount' | 'enrichedDismissed', string>;
}

/** An organization connected to account A, with one finding of every kind. `figures` multiplies every saving. */
async function seeded({ connected = ACCOUNT_A as string | null, figures = 1 } = {}): Promise<Seeded> {
  const org = await harness.buildOrg();
  const id = org.orgId;
  if (connected) {
    await pool.query(
      `INSERT INTO aws_accounts (org_id, role_arn, account_id, external_id, region, connected_at, status)
       VALUES ($1, $2, $3, 'placeholder-external-id', 'us-east-1', NOW(), 'active')`,
      // The account is read from role_arn, as the scan does. account_id is UNIQUE across organizations, so it is a stand-in here.
      [id, `arn:aws:iam::${connected}:role/DevControlRole`, `on2-${id.slice(0, 8)}`]
    );
  }
  const run = await pool.query(
    `INSERT INTO cost_analysis_runs (organization_id, status, started_at, completed_at, lease_acquired_at, source, initiated_by_user_id, checks, new_count, open_count, unknown_resource_count)
     VALUES ($1, 'completed', NOW(), NOW(), NOW(), 'manual', $2, $3, 1, 5, 0) RETURNING id`,
    [id, org.owner, JSON.stringify(CHECKS)]
  );
  const runId = run.rows[0].id;
  for (const resource of ['i-idle', 'i-rs', 'i-aws']) {
    await pool.query(
      `INSERT INTO aws_resources (organization_id, resource_arn, resource_id, resource_name, resource_type, region, status, tags, metadata, last_synced_at)
       VALUES ($1, $2, $3, $3, 'ec2', 'us-east-1', 'running', '{}', '{}', NOW())`,
      [id, `arn:placeholder:${id}:${resource}`, resource]
    );
  }
  const dismissed: Rec = { resource: 'i-rs-dismissed', issue: ISSUE_EC2_RIGHTSIZING, status: 'DISMISSED', metadata: rightsizingMetadata(ACCOUNT_A, 'i-rs-dismissed') };
  const resolved: Rec = { resource: 'i-rs-resolved', issue: ISSUE_EC2_AWS_IDLE, status: 'RESOLVED', metadata: rightsizingMetadata(ACCOUNT_A, 'i-rs-resolved') };
  const enriched = (account: string | null, resource: string): Rec => ({
    resource, issue: ISSUE_EC2_IDLE_INSTANCE, savings: 0,
    metadata: lowActivityMetadata({ extra: { savings_basis: 'aws_estimate', price_source: 'default_unlisted_type', ...awsEvidence, ...f1, ...(account ? identity(account, resource) : {}) } }),
  });
  const enrichedDismissed: Rec = { ...enriched(ACCOUNT_A, 'i-enriched-dismissed'), status: 'DISMISSED' };
  const ids = {
    idle: await insertRec(id, { resource: 'i-idle', issue: ISSUE_EC2_IDLE_INSTANCE, savings: 8.5 * figures, metadata: lowActivityMetadata() }),
    s3: await insertRec(id, { resource: 'bucket-placeholder', type: 'S3', issue: ISSUE_S3_LIFECYCLE_OPTIMIZATION, savings: 3 * figures, metadata: { savings_basis: 'ceiling: placeholder' } }),
    // HIGH, with a counted figure, so a reader that let it through would show it in every number.
    rightsizing: await insertRec(id, { resource: 'i-rs', issue: ISSUE_EC2_RIGHTSIZING, savings: 900 * figures, severity: 'HIGH', metadata: { ...rightsizingMetadata(ACCOUNT_A, 'i-rs'), savings_basis: 'estimated: leak probe' } }),
    awsIdle: await insertRec(id, { resource: 'i-aws', issue: ISSUE_EC2_AWS_IDLE, savings: 700 * figures, severity: 'HIGH', metadata: { ...rightsizingMetadata(ACCOUNT_A, 'i-aws'), savings_basis: 'estimated: leak probe' } }),
    rightsizingDismissed: await insertRec(id, dismissed),
    rightsizingResolved: await insertRec(id, resolved),
    sameAccount: await insertRec(id, enriched(ACCOUNT_A, 'i-same')),
    otherAccount: await insertRec(id, enriched(ACCOUNT_B, 'i-other')),
    noAccount: await insertRec(id, enriched(null, 'i-none')),
    enrichedDismissed: await insertRec(id, enrichedDismissed),
  };
  for (const rec of [dismissed, resolved, enrichedDismissed]) await insertDetection(id, rec, runId);
  return { org, runId, ids };
}

const get = async (org: RoleGateOrg, route: string): Promise<string> => {
  const res = await sendAs(org.orgId, org.owner, 'GET', route);
  const text = await res.text();
  if (res.status !== 200) throw new Error(`GET ${route} answered ${res.status}: ${text}\n${logged.slice(-3).join('\n')}`);
  return text;
};
const json = async (org: RoleGateOrg, route: string) => JSON.parse(await get(org, route));

/** One moment for every weekly summary, so two of them can be compared. */
const WEEKLY_NOW = new Date();

/** Every reader of §5 that ON-2 owns, by name, as the text it serves. */
const READERS: Record<string, (org: RoleGateOrg) => Promise<string>> = {
  list: (org) => get(org, '/cost-recommendations'),
  'list, active': (org) => get(org, '/cost-recommendations?status=ACTIVE&limit=3'),
  stats: (org) => get(org, '/cost-recommendations/stats'),
  hidden: (org) => get(org, '/cost-recommendations/hidden'),
  'analysis runs': (org) => get(org, '/cost-recommendations/analysis-runs'),
  'my run result': (org) => get(org, '/cost-recommendations/analysis-runs/my-result'),
  'services list': (org) => get(org, '/services'),
  'services stats': (org) => get(org, '/services/stats'),
  'services intelligence': (org) => get(org, '/services/intelligence'),
  'home region preview': (org) => get(org, '/aws/accounts/home-region?region=us-west-2'),
  'activity feed': async (org) => JSON.stringify(await new ActivityFeedService().getActivityFeed(org.orgId)),
  'AI evidence': async (org) => {
    const bundle = await collectEvidence(defaultEvidenceRegistry(), { organizationId: org.orgId, consumer: 'test', select: { providerIds: ['cost.findings'] }, budgetTokens: 20_000 });
    return JSON.stringify(bundle.results.map((r) => r.section));
  },
  // As jobs/weekly-ai-summary.job.ts composes each owner's email.
  'weekly email facts and wording': async (org) => {
    const repository = new WeeklySummaryRepository(appPool);
    // The email is about the primary account, which must have 12 digits (M8 V1-B): only while it is
    // read, so no other reader here ever sees a 12-digit number.
    const setAccount = (value: string) => pool.query('UPDATE aws_accounts SET account_id = $2 WHERE org_id = $1', [org.orgId, value]);
    await setAccount(parseInt(org.orgId.slice(0, 8), 16).toString().padStart(12, '0'));
    const facts = await repository.withOrganizationClient(org.orgId, (client) => repository.buildWeeklyFacts(org.orgId, WEEKLY_NOW, client))
      .finally(() => setAccount(`on2-${org.orgId.slice(0, 8)}`));
    return JSON.stringify({ facts, brief: composeWeeklyBrief(facts, { organizationName: 'Placeholder', planName: 'Placeholder' }) });
  },
  'savings breakdown': async (org) => JSON.stringify(await new CostRecommendationsRepository().getActiveSavingsBreakdown(org.orgId)),
  'active count': async (org) => JSON.stringify(await new CostRecommendationsRepository().getActiveCount(org.orgId)),
};

/** Times and durations taken at the moment of the read (`since` on) are the only thing two reads may differ in. */
const settled = (text: string, since: number) => text
  .replace(/"\d{4}-\d{2}-\d{2}T[\d:.]+Z"/g, (time) => (Date.parse(time.slice(1, -1)) >= since ? '"<now>"' : time))
  .replace(/"(durationMs|elapsedMs|latencyMs|ageMs|ageSeconds|age_seconds)":[\d.]+/g, '"$1":0');

async function readAll(org: RoleGateOrg): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const since = Date.now();
  for (const [name, read] of Object.entries(READERS)) out[name] = settled(await read(org), since);
  for (const [name, text] of Object.entries(out)) expectNoAccountRef(text, name);
  return out;
}

/** Everything an action could change. */
async function stateOf(org: RoleGateOrg) {
  const of = async (sql: string) => (await pool.query(sql, [org.orgId])).rows;
  return {
    recs: await of('SELECT * FROM cost_recommendations WHERE organization_id = $1 ORDER BY id'),
    detections: await of('SELECT * FROM cost_finding_detections WHERE organization_id = $1 ORDER BY resource_id, issue'),
    audit: await of('SELECT id FROM audit_logs WHERE organization_id = $1 ORDER BY id'),
    workflows: await of('SELECT id FROM remediation_workflows WHERE organization_id = $1 ORDER BY id'),
  };
}

/** Two enabled regions, so the home region can change. */
const listRegions = (org: RoleGateOrg) => pool.query(
  `INSERT INTO aws_account_regions (organization_id, aws_account_id, region, opt_in_status, enabled, scan_enabled, last_listed_at)
   VALUES ($1, $2, 'us-east-1', 'opt-in-not-required', true, true, NOW()), ($1, $2, 'us-west-2', 'opt-in-not-required', true, true, NOW())`,
  [org.orgId, ACCOUNT_A]
);

/** Lets execute-remediation stop the finding's instance: the real route and service, with AWS stubbed. */
async function allowStop(id: string): Promise<void> {
  // The self-protection guard only accepts an instance-shaped id.
  await pool.query('UPDATE cost_recommendations SET resource_id = $2 WHERE id = $1', [id, 'i-0aaaaaaaaaaaaaaaa']);
  process.env.ENABLE_AUTOMATED_REMEDIATION = 'true';
  configureSelfProtectionPlaceholders();
  standInForExecutionRole();
  jest.spyOn(STSClient.prototype, 'send').mockImplementation(async () => ({ Credentials: { AccessKeyId: 'stub', SecretAccessKey: 'stub', SessionToken: 'stub' } }) as never);
  jest.spyOn(EC2Client.prototype, 'send').mockImplementation(async (command: unknown) =>
    (command instanceof DescribeInstancesCommand ? { Reservations: [{ Instances: [{ Tags: [] }] }] } : {}) as never);
}

let logged: string[];

/** This checkout's own path is not part of what is logged: a stack trace names it, and a folder can have a 12-digit name. */
const CHECKOUT = path.resolve(__dirname, '../../../..');
const withoutCheckoutPath = (text: string) => text.split(CHECKOUT).join('<checkout>');

/** The account reference on a stored row (M8 V1-A) is the server's: served by no reader, to anyone. */
function expectNoAccountRef(text: string, where: string) {
  expect(`${where}: ${text.includes('aws_account_ref') ? 'contains aws_account_ref' : 'clean'}`).toBe(`${where}: clean`);
}

function expectNothingServerOnly(text: string, where: string) {
  for (const secret of NEVER) expect(`${where}: ${text.includes(secret) ? `contains ${secret}` : 'clean'}`).toBe(`${where}: clean`);
  expectNoAccountRef(text, where);
  // No other 12-digit number either (UUIDs aside: a segment can be all digits).
  const digits = text.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, 'uuid').match(/\b\d{12}\b/);
  expect({ where, digits }).toEqual({ where, digits: null });
}

beforeAll(async () => {
  for (const table of ['aws_accounts', 'remediation_workflows', 'remediation_audit_log'] as const) await ensureSharedFixtureTable(pool, table);
  await harness.listen((app) => {
    app.use('/api/cost-recommendations', costRecommendationsRoutes);
    app.use('/api/services/intelligence', servicesIntelligenceRoutes);
    app.use('/api/services', servicesRoutes);
    app.use('/api/aws', awsRoutes);
    app.use('/api/audit-logs', auditLogsRoutes);
    app.use('/api/remediation', createRemediationRoutes(appPool));
  });
});

beforeEach(() => {
  logged = [];
  for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    jest.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      logged.push(withoutCheckoutPath(args.map((a) => (a instanceof Error ? `${a.stack}` : typeof a === 'string' ? a : JSON.stringify(a))).join(' ')));
    });
  }
  // No AWS: every client build and every STS or EC2 send refuses.
  jest.spyOn(AWSClientFactory, 'createClients').mockRejectedValue(new Error('no AWS in this test'));
  jest.spyOn(STSClient.prototype, 'send').mockImplementation(async () => { throw new Error('no AWS in this test'); });
  jest.spyOn(EC2Client.prototype, 'send').mockImplementation(async () => { throw new Error('no AWS in this test'); });
});

afterEach(() => {
  process.env = { ...ORIGINAL_ENV };
  jest.restoreAllMocks();
});

afterAll(async () => {
  await harness.close(async (orgIds) => {
    for (const table of ['remediation_workflows', 'cost_finding_detections', 'cost_recommendations', 'cost_analysis_runs', 'aws_resources', 'aws_scan_leases']) {
      await pool.query(`DELETE FROM ${table} WHERE organization_id = ANY($1)`, [orgIds]);
    }
    await pool.query('DELETE FROM aws_accounts WHERE org_id = ANY($1)', [orgIds]);
  });
});

describe('rule (b): a viewer without EC2 rightsizing', () => {
  it.each(named(HIDDEN))('%s: every reader answers as if the gated rows did not exist', async (_name, viewer) => {
    const { org, ids } = await seeded();
    await viewAs(org, viewer);
    const before = await stateOf(org);
    const withRows = await readAll(org);
    for (const [name, text] of Object.entries(withRows)) {
      for (const trace of [ISSUE_EC2_RIGHTSIZING, ISSUE_EC2_AWS_IDLE, ids.rightsizing, ids.awsIdle, 'leak probe', ...AWS_KEYS]) {
        expect(`${name}: ${text.includes(trace) ? `contains ${trace}` : 'clean'}`).toBe(`${name}: clean`);
      }
    }
    expect((await stateOf(org)).recs).toEqual(before.recs);

    await pool.query(
      `DELETE FROM cost_recommendations WHERE organization_id = $1 AND issue = ANY($2)`,
      [org.orgId, [ISSUE_EC2_RIGHTSIZING, ISSUE_EC2_AWS_IDLE]]
    );
    const without = await readAll(org);
    // ON-7, founder ruling 9: the one thing said of them is that hidden findings exist, yes or no, in /stats and only with the gate on.
    // A plan that can't be read is unknown (ON-7 review, L-2): nothing is said of it, and the two must then be equal as they are.
    const flag = (value: boolean) => `"hiddenFindings":${value}`;
    const said = viewer.gate === 'on' && viewer.plan !== 'unreadable';
    expect([withRows.stats.includes(flag(true)), without.stats.includes(flag(false))]).toEqual([said, said]);
    expect(withRows.stats.includes('ec2_rightsizing')).toBe(said);
    withRows.stats = withRows.stats.replace(flag(true), flag(false));
    for (const name of Object.keys(READERS)) expect({ [name]: JSON.parse(withRows[name]) }).toEqual({ [name]: JSON.parse(without[name]) });
    expect(withRows).toEqual(without);
  });

  it.each(named(VISIBLE))('%s: every reader shows them', async (_name, viewer) => {
    const { org, ids } = await seeded();
    await viewAs(org, viewer);
    const list = await json(org, '/cost-recommendations');
    expect(list.data.map((r: { id: string }) => r.id).sort()).toEqual(Object.values(ids).sort());
    expect((await json(org, '/cost-recommendations/stats')).data).toMatchObject({ total_recommendations: 10, active_recommendations: 7, by_severity: { high: 2, medium: 0, low: 5 } });
    expect((await json(org, '/cost-recommendations/hidden')).data.items).toHaveLength(3);
    const all = await readAll(org);
    for (const name of ['services list', 'home region preview', 'activity feed', 'services intelligence', 'analysis runs']) {
      expect(`${name}: ${all[name].includes(ISSUE_EC2_RIGHTSIZING)}`).toBe(`${name}: true`);
    }
    // ON-3, rule (c): never AI evidence, on any plan.
    expect(all['AI evidence']).not.toContain(ISSUE_EC2_RIGHTSIZING);
    expect(JSON.parse(all['active count'])).toBe(7);
    expect(JSON.parse(all['savings breakdown']).active).toBe(7);
  });

  it('downgrade then upgrade: hidden, then back unchanged', async () => {
    const { org } = await seeded();
    await viewAs(org, { gate: 'on', plan: 'pro' });
    const [pro, rows] = [await get(org, '/cost-recommendations'), (await stateOf(org)).recs];
    await setPlan(org.orgId, 'starter');
    expect(await get(org, '/cost-recommendations')).not.toBe(pro);
    await setPlan(org.orgId, 'pro');
    expect(await get(org, '/cost-recommendations')).toBe(pro);
    expect((await stateOf(org)).recs).toEqual(rows);
  });

  const ACTIONS: Array<[string, string, (id: string) => string]> = [
    ['detail', 'GET', (id) => `/cost-recommendations/${id}`],
    ['resolve', 'PATCH', (id) => `/cost-recommendations/${id}/resolve`],
    ['dismiss', 'PATCH', (id) => `/cost-recommendations/${id}/dismiss`],
    ['reopen', 'POST', (id) => `/cost-recommendations/${id}/reopen`],
    ['delete', 'DELETE', (id) => `/cost-recommendations/${id}`],
  ];

  it.each(named(HIDDEN))('%s: detail, resolve, dismiss, reopen and delete answer 404 and change nothing', async (_name, viewer) => {
    const { org, ids } = await seeded();
    await viewAs(org, viewer);
    const before = await stateOf(org);
    for (const [action, method, route] of ACTIONS) {
      for (const id of [ids.rightsizing, ids.awsIdle, ids.rightsizingDismissed, ids.rightsizingResolved]) {
        const res = await sendAs(org.orgId, org.owner, method, route(id));
        expect({ action, status: res.status, body: await res.json() }).toEqual({ action, status: 404, body: { success: false, error: 'Recommendation not found' } });
      }
    }
    expect(await stateOf(org)).toEqual(before);
  });

  it('execute-remediation and a remediation draft on a hidden row: 404, nothing created (Enterprise, gate off)', async () => {
    const { org, ids } = await seeded();
    await viewAs(org, { gate: 'off', plan: 'enterprise' });
    const before = await stateOf(org);
    for (const id of [ids.rightsizing, ids.awsIdle]) {
      const execute = await sendAs(org.orgId, org.owner, 'POST', `/cost-recommendations/${id}/execute-remediation`);
      expect({ status: execute.status, body: await execute.json() }).toEqual({ status: 404, body: { success: false, error: 'Recommendation not found' } });
    }
    const draft = await sendAs(org.orgId, org.owner, 'POST', '/remediation', {
      recommendationId: ids.rightsizing, resourceId: 'i-rs', resourceType: 'EC2', actionType: 'stop_instance', riskLevel: 'low',
    });
    expect(draft.status).toBe(404);
    expect(await stateOf(org)).toEqual(before);
  });

  it('gate on, Pro: the same actions work on those rows', async () => {
    const { org, ids } = await seeded();
    await viewAs(org, { gate: 'on', plan: 'pro' });
    expect((await sendAs(org.orgId, org.owner, 'GET', `/cost-recommendations/${ids.rightsizing}`)).status).toBe(200);
    expect((await sendAs(org.orgId, org.owner, 'PATCH', `/cost-recommendations/${ids.rightsizing}/dismiss`)).status).toBe(200);
    expect((await sendAs(org.orgId, org.owner, 'PATCH', `/cost-recommendations/${ids.awsIdle}/resolve`)).status).toBe(200);
    expect((await sendAs(org.orgId, org.owner, 'POST', `/cost-recommendations/${ids.rightsizingDismissed}/reopen`)).status).toBe(200);
    expect((await sendAs(org.orgId, org.owner, 'DELETE', `/cost-recommendations/${ids.rightsizingResolved}`)).status).toBe(200);
  });

  it('a home region change: the answer counts what the viewer sees, the audit event every finding removed', async () => {
    // Home-scoped here: four low-activity findings, one rightsizing finding and one AWS-only idle finding (ON-5).
    for (const [viewer, seen] of [[{ gate: 'on', plan: 'starter' }, 4], [{ gate: 'on', plan: 'pro' }, 6]] as Array<[Viewer, number]>) {
      const { org } = await seeded();
      await listRegions(org);
      await viewAs(org, viewer);
      const preview = await json(org, '/aws/accounts/home-region?region=us-west-2');
      expect(preview.data.target.cost_findings_leaving.total).toBe(seen);
      const { changeHomeRegion } = await import('../../services/home-region.service');
      const changed = await changeHomeRegion({ organizationId: org.orgId, actorId: org.owner, to: 'us-west-2', request: null });
      expect(changed.cost_findings_removed).toEqual(preview.data.target.cost_findings_leaving);
      const audit = await pool.query(`SELECT metadata FROM audit_logs WHERE organization_id = $1 AND action = 'aws_account.home_region_changed'`, [org.orgId]);
      expect(audit.rows[0].metadata.cost_findings_removed.total).toBe(6);
      await pool.query('DELETE FROM aws_account_regions WHERE organization_id = $1', [org.orgId]);
    }
  });
});

describe('counts (locked mock, row 85)', () => {
  /** The catalog as ON-10 will flip it. */
  const implemented = () => {
    const rule = getOptimizationRules().find((r) => r.id === 'ec2_rightsizing')!;
    jest.replaceProperty(rule, 'status', 'implemented');
  };

  it.each([['free', 15], ['starter', 15], ['held-pro', 15], ['unreadable', 15], ['pro', 16], ['enterprise', 16]] as const)(
    'gate on, %s: %i active checks in the catalog', async (plan, count) => {
      const { org } = await seeded();
      await viewAs(org, { gate: 'on', plan });
      implemented();
      const { rules, summary } = (await json(org, '/cost-recommendations/optimization-rules')).data;
      expect(summary.implementedCount).toBe(count);
      expect(rules.filter((r: { status: string }) => r.status === 'implemented')).toHaveLength(count);
      expect(rules.some((r: { id: string }) => r.id === 'ec2_rightsizing')).toBe(count === 16);
      expect(summary.totalRules).toBe(rules.length);
      expect(summary.implementedCount + summary.plannedCount).toBe(summary.totalRules);
      expect(summary.services.find((s: { service: string }) => s.service === 'EC2').totalCount).toBe(rules.filter((r: { service: string }) => r.service === 'EC2').length);
    }
  );

  it('gate off: the whole registry for every plan, rightsizing still planned, and no plan read', async () => {
    const { org } = await seeded();
    await viewAs(org, { gate: 'off', plan: 'starter' });
    const read = jest.spyOn(subscriptionMiddleware, 'organizationHasEntitlement');
    const { rules, summary } = (await json(org, '/cost-recommendations/optimization-rules')).data;
    expect(rules).toHaveLength(getOptimizationRules().length);
    expect(rules.find((r: { id: string }) => r.id === 'ec2_rightsizing').status).toBe('planned');
    expect(summary.implementedCount).toBe(getImplementedOptimizationRules().length);
    expect(read).not.toHaveBeenCalled();
  });

  it('a run recorded on Pro: after a downgrade its checks leave rightsizing out, in the history, the banner and the weekly email', async () => {
    const { org } = await seeded();
    // The email names the checks only when nothing is open.
    await pool.query('DELETE FROM cost_recommendations WHERE organization_id = $1', [org.orgId]);
    for (const [viewer, total] of [[{ gate: 'on', plan: 'pro' }, 3], [{ gate: 'on', plan: 'starter' }, 2]] as Array<[Viewer, number]>) {
      await viewAs(org, viewer);
      expect((await json(org, '/cost-recommendations/analysis-runs')).data[0].checks).toEqual(CHECKS.slice(0, total));
      expect((await json(org, '/cost-recommendations/analysis-runs/my-result')).data).toMatchObject({ checksTotal: total, checksRan: total });
      const weekly = await READERS['weekly email facts and wording'](org);
      expect(weekly).toContain(`"checks":{"total":${total},"complete":${total}}`);
      expect(weekly).toContain(`all ${total} active checks ran`);
    }
  });

  it.each([['starter', 5], ['pro', 7]] as const)('%s: a new run records an open count of %i', async (plan, open) => {
    const { org } = await seeded();
    await viewAs(org, { gate: 'on', plan });
    jest.spyOn(costOptimizationService, 'analyzeAllResources').mockResolvedValue({
      observations: [{ issue: ISSUE_S3_LIFECYCLE_OPTIMIZATION, success: true, recommendations: [{
        resource_id: 'bucket-placeholder', resource_name: 'bucket-placeholder', resource_type: 'S3', issue: ISSUE_S3_LIFECYCLE_OPTIMIZATION,
        description: 'placeholder', potential_savings: 3, severity: 'LOW', aws_region: 'us-east-1', metadata: { savings_basis: 'ceiling: placeholder' },
      }] }],
      riRecommendations: [], riSucceeded: true, homeRegion: 'us-east-1',
    } as Awaited<ReturnType<typeof costOptimizationService.analyzeAllResources>>);
    const res = await sendAs(org.orgId, org.owner, 'POST', '/cost-recommendations/analyze');
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.data.result.openCount).toBe(open);
    const { rows } = await pool.query('SELECT open_count FROM cost_analysis_runs WHERE id = $1', [body.data.runId]);
    expect(rows[0].open_count).toBe(open);
  });
});

describe('rule (d): AWS evidence on a low-activity finding', () => {
  const servedKeys = (metadata: Record<string, unknown>) => AWS_KEYS.filter((key) => key in metadata);

  it.each([
    ['on', 'pro', ACCOUNT_A, ['sameAccount']],
    ['on', 'enterprise', ACCOUNT_A, ['sameAccount']],
    ['on', 'pro', ACCOUNT_B, ['otherAccount']],
    ['on', 'pro', null, []],
    ['on', 'starter', ACCOUNT_A, []],
    ['on', 'free', ACCOUNT_A, []],
    ['on', 'held-pro', ACCOUNT_A, []],
    ['on', 'unreadable', ACCOUNT_A, []],
    ['off', 'pro', ACCOUNT_A, []],
    ['off', 'enterprise', ACCOUNT_A, []],
    ['off', 'starter', ACCOUNT_B, []],
  ] as const)('gate %s, %s, connected to %s: served on %j, in the list, the detail and an action', async (gate, plan, connected, served) => {
    const { org, ids } = await seeded({ connected });
    await viewAs(org, { gate, plan });
    const list = (await json(org, '/cost-recommendations')).data as Array<{ id: string; metadata: Record<string, unknown> }>;
    for (const name of ['sameAccount', 'otherAccount', 'noAccount'] as const) {
      const expected = (served as readonly string[]).includes(name) ? AWS_KEYS : [];
      const row = list.find((r) => r.id === ids[name])!;
      const detail = await json(org, `/cost-recommendations/${ids[name]}`);
      const acted = await (await sendAs(org.orgId, org.owner, 'PATCH', `/cost-recommendations/${ids[name]}/dismiss`)).json();
      expect({ name, list: servedKeys(row.metadata), detail: servedKeys(detail.data.metadata), acted: servedKeys(acted.data.metadata) })
        .toEqual({ name, list: expected, detail: expected, acted: expected });
      // Everything else on the row stays, the basis an AWS figure left included.
      expect(row.metadata).toMatchObject({ savings_basis: 'aws_estimate', price_source: 'default_unlisted_type', rule_version: 2 });
    }
  });

  it('a connection that cannot be read: omitted, and the log names no account', async () => {
    const { org, ids } = await seeded();
    await viewAs(org, { gate: 'on', plan: 'pro' });
    const accounts = await import('../../repositories/aws-accounts.repository');
    jest.spyOn(accounts, 'findEligibleAwsAccount').mockRejectedValue(new Error(`boom ${ACCOUNT_A}`));
    const detail = await json(org, `/cost-recommendations/${ids.sameAccount}`);
    expect(servedKeys(detail.data.metadata)).toEqual([]);
    expect(logged.join('\n')).toContain('connected AWS account unreadable');
    expect(logged.join('\n')).not.toContain(ACCOUNT_A);
  });
});

describe('never served: the stored account, the server identity and the replaced default', () => {
  it.each(named([...VISIBLE, ...HIDDEN]))('%s: in no reader, action or log', async (_name, viewer) => {
    const { org, ids } = await seeded();
    await viewAs(org, viewer);
    for (const [name, text] of Object.entries(await readAll(org))) expectNothingServerOnly(text, name);
    for (const id of Object.values(ids)) {
      const res = await sendAs(org.orgId, org.owner, 'GET', `/cost-recommendations/${id}`);
      expectNothingServerOnly(await res.text(), `detail ${res.status}`);
    }
    // A reopen of a finding still detected serves the row it puts back.
    const reopened = await sendAs(org.orgId, org.owner, 'POST', `/cost-recommendations/${ids.enrichedDismissed}/reopen`);
    const body = await reopened.text();
    expect(JSON.parse(body).data).toMatchObject({ reopened: true, activeNow: true, recommendation: { resource_id: 'i-enriched-dismissed', status: 'ACTIVE' } });
    expectNothingServerOnly(body, 'reopen');
    // The row itself keeps them, for the server's own matching.
    const stored = await pool.query('SELECT metadata FROM cost_recommendations WHERE id = $1', [JSON.parse(body).data.recommendation.id]);
    expect(Object.keys(stored.rows[0].metadata)).toEqual(expect.arrayContaining([C4B_SERVER_IDENTITY_KEY, F1_DEFAULT_KEY]));
    for (const [action, id] of [['dismiss', ids.sameAccount], ['resolve', ids.otherAccount]]) {
      const res = await sendAs(org.orgId, org.owner, 'PATCH', `/cost-recommendations/${id}/${action}`);
      expect(res.status).toBe(200);
      expectNothingServerOnly(await res.text(), action);
    }
    expectNothingServerOnly(logged.join('\n').replace(/plan read failed for \d+/g, ''), 'logs');
  });

  it('a completed execute-remediation serves the resolved row without them', async () => {
    const { org, ids } = await seeded();
    await viewAs(org, { gate: 'on', plan: 'enterprise' });
    await allowStop(ids.sameAccount);
    const res = await sendAs(org.orgId, org.owner, 'POST', `/cost-recommendations/${ids.sameAccount}/execute-remediation`);
    const text = await res.text();
    expect({ status: res.status, row: JSON.parse(text).data?.recommendation?.status }).toEqual({ status: 200, row: 'RESOLVED' });
    expect(Object.keys(JSON.parse(text).data.recommendation.metadata)).toEqual(expect.arrayContaining(AWS_KEYS));
    expectNothingServerOnly(text, 'execute-remediation');
  });
});

describe('audit history (founder ruling, Dec 24 2026: exempt from the plan rule)', () => {
  const C4B_KEYS = [...AWS_KEYS, C4B_SERVER_IDENTITY_KEY, F1_DEFAULT_KEY];
  // Values no audit event has a reason to hold: every leaf of the four keys is one of these.
  const PROBE = {
    [AWS_IDLE_ESTIMATE_KEY]: { monthly: { currency: 'probe-idle-currency', value: 61.23 } },
    [AWS_RIGHTSIZING_SIGNAL_KEY]: { recommended_instance_type: 'probe-signal-type' },
    [C4B_SERVER_IDENTITY_KEY]: { aws_account_id: ACCOUNT_A, identity: `EC2|${ACCOUNT_A}|probe-identity`, fingerprint: { instance_type: 'probe-fingerprint' } },
    [F1_DEFAULT_KEY]: { potential_savings: 57.31, savings_basis: 'probe-default-basis' },
  };
  const VALUES = ['probe-', '61.23', '57.31', ACCOUNT_A];

  it('every decision, a stop and a home region change on rows that carry all four keys: neither the stored entries nor GET /api/audit-logs hold a key or value, on any plan', async () => {
    const { org, ids } = await seeded();
    for (const table of ['cost_recommendations', 'cost_finding_detections']) {
      await pool.query(`UPDATE ${table} SET metadata = metadata || $2::jsonb WHERE organization_id = $1`, [org.orgId, JSON.stringify(PROBE)]);
    }
    await listRegions(org);
    await viewAs(org, { gate: 'on', plan: 'enterprise' });
    await allowStop(ids.sameAccount);
    for (const [method, route] of [
      ['PATCH', `${ids.awsIdle}/resolve`], ['PATCH', `${ids.otherAccount}/dismiss`], ['POST', `${ids.rightsizingDismissed}/reopen`],
      ['DELETE', ids.rightsizingResolved], ['POST', `${ids.sameAccount}/execute-remediation`], ['PATCH', `${ids.rightsizing}/dismiss`],
    ]) {
      const res = await sendAs(org.orgId, org.owner, method, `/cost-recommendations/${route}`);
      expect({ route, status: res.status }).toEqual({ route, status: 200 });
    }
    const { changeHomeRegion } = await import('../../services/home-region.service');
    await changeHomeRegion({ organizationId: org.orgId, actorId: org.owner, to: 'us-west-2', request: null });
    await pool.query('DELETE FROM aws_account_regions WHERE organization_id = $1', [org.orgId]);

    const stored = (await pool.query('SELECT * FROM audit_logs WHERE organization_id = $1', [org.orgId])).rows;
    const workflow = (await pool.query(
      'SELECT al.* FROM remediation_audit_log al JOIN remediation_workflows w ON w.id = al.workflow_id WHERE w.organization_id = $1', [org.orgId]
    )).rows;
    expect(workflow.length).toBeGreaterThan(0);
    const holds = (text: string) => [...C4B_KEYS, ...VALUES].filter((trace) => text.includes(trace));
    expect({ stored: holds(JSON.stringify(stored)), workflow: holds(JSON.stringify(workflow)) }).toEqual({ stored: [], workflow: [] });

    const answers: string[] = [];
    for (const viewer of [...VISIBLE, ...HIDDEN]) {
      await viewAs(org, viewer);
      const answer = await get(org, '/audit-logs');
      expect({ viewer, holds: holds(answer) }).toEqual({ viewer, holds: [] });
      answers.push(answer);
    }
    // The exemption: the same whole history for every plan, the decisions on findings it no longer sees included.
    expect(new Set(answers).size).toBe(1);
    const { data } = JSON.parse(answers[0]) as { data: Array<{ action: string; resource_id: string; metadata: Record<string, unknown> }> };
    expect(data).toHaveLength(stored.length);
    expect(data.map((entry) => entry.action)).toEqual(expect.arrayContaining([
      'cost_recommendation.resolved', 'cost_recommendation.dismissed', 'cost_recommendation.reopened', 'cost_recommendation.deleted', 'aws_account.home_region_changed',
    ]));
    expect(data.find((entry) => entry.resource_id === ids.rightsizing)!.metadata.issue).toBe(ISSUE_EC2_RIGHTSIZING);
    const change = data.find((entry) => entry.action === 'aws_account.home_region_changed')!;
    expect(change.metadata.removed_findings).toEqual(expect.arrayContaining([{ issue: ISSUE_EC2_RIGHTSIZING, resource_id: 'i-rs-dismissed', region: 'us-east-1' }]));
  });
});

describe('rows with none of the C4b-on keys are served byte for byte as stored', () => {
  it.each(named([{ gate: 'off', plan: 'free' }, { gate: 'off', plan: 'enterprise' }, { gate: 'on', plan: 'starter' }, { gate: 'on', plan: 'pro' }]))('%s', async (_name, viewer) => {
    const org = await harness.buildOrg();
    const everyKey = Object.fromEntries([...DETECTOR_METADATA_KEYS, ...RETIRED_DETECTOR_METADATA_KEYS].map((key, i) => [key, { nested: [i, null, `v${i}`] }]));
    const metadata: unknown[] = [everyKey, lowActivityMetadata(), {}, null, [], 'text', 7];
    const ids: string[] = [];
    for (const [i, m] of metadata.entries()) ids.push(await insertRec(org.orgId, { resource: `i-plain-${i}`, issue: ISSUE_EC2_IDLE_INSTANCE, savings: 20 - i, metadata: m }));
    await pool.query('UPDATE cost_recommendations SET metadata = NULL WHERE id = $1', [ids[3]]);
    await viewAs(org, viewer);

    // What main serves: the stored rows, serialized, without the account reference (M8 V1-A), which is never served.
    const stored = async (where: string, params: unknown[]) => (await pool.query(`SELECT * FROM cost_recommendations WHERE ${where} ORDER BY potential_savings DESC, created_at DESC`, params)).rows
      .map(({ aws_account_ref: _ref, ...row }) => row);
    const rows = await stored('organization_id = $1', [org.orgId]);
    expect(await get(org, '/cost-recommendations')).toBe(JSON.stringify({ success: true, data: rows, total: rows.length }));
    for (const row of rows) expect(await get(org, `/cost-recommendations/${row.id}`)).toBe(JSON.stringify({ success: true, data: row }));
    for (const [action, message] of [['resolve', 'Recommendation marked as resolved'], ['dismiss', 'Recommendation dismissed']]) {
      const res = await sendAs(org.orgId, org.owner, 'PATCH', `/cost-recommendations/${ids[0]}/${action}`);
      expect(await res.text()).toBe(JSON.stringify({ success: true, data: (await stored('id = $1', [ids[0]]))[0], message }));
    }
  });
});

describe('two organizations with the same resources', () => {
  // Most readers return no id, only figures, issues and severities, so a leak shows as a changed answer.
  it('no reader of one changes when the other gets the same resources with other figures', async () => {
    const one = await seeded();
    await viewAs(one.org, { gate: 'on', plan: 'enterprise' });
    const alone = await readAll(one.org);
    const two = await seeded({ connected: ACCOUNT_B, figures: 3 });
    // On each shared resource the other also has its worst finding, of an issue the first doesn't have there.
    for (const [resource, issue] of [['i-idle', ISSUE_EC2_AWS_IDLE], ['i-rs', ISSUE_EC2_AWS_IDLE], ['i-aws', ISSUE_EC2_RIGHTSIZING]]) {
      await insertRec(two.org.orgId, { resource, issue, savings: 5000, severity: 'HIGH' });
    }
    await setPlan(two.org.orgId, 'enterprise');
    const together = await readAll(one.org);
    expect(Object.keys(READERS).filter((name) => together[name] !== alone[name])).toEqual([]);

    // The services readers by name: each organization's own severity and reason, and its own counts.
    const attention = async (org: RoleGateOrg) => Object.fromEntries(((await json(org, '/services')).services as Array<{ name: string; priority_severity: string; reason: string }>)
      .map(({ name, priority_severity, reason }) => [name, [priority_severity, reason]]));
    const needing = async (org: RoleGateOrg) => (await json(org, '/services/stats')).stats.needs_attention;
    expect(await attention(one.org)).toEqual({ 'i-idle': ['low', expect.any(String)], 'i-rs': ['high', ISSUE_EC2_RIGHTSIZING], 'i-aws': ['high', ISSUE_EC2_AWS_IDLE] });
    expect(await attention(two.org)).toEqual({ 'i-idle': ['high', ISSUE_EC2_AWS_IDLE], 'i-rs': ['high', ISSUE_EC2_AWS_IDLE], 'i-aws': ['high', ISSUE_EC2_RIGHTSIZING] });
    expect([await needing(one.org), await needing(two.org)]).toEqual([2, 3]);
  });

  it('each sees and changes only its own findings, and rule (d) uses its own connection', async () => {
    const one = await seeded({ connected: ACCOUNT_A });
    const two = await seeded({ connected: ACCOUNT_B });
    await viewAs(one.org, { gate: 'on', plan: 'enterprise' });
    await viewAs(two.org, { gate: 'on', plan: 'enterprise' });
    const [readOne, readTwo] = [await readAll(one.org), await readAll(two.org)];
    for (const name of Object.keys(READERS)) {
      for (const id of [...Object.values(two.ids), two.runId, two.org.orgId]) expect(`${name}: ${readOne[name].includes(id)}`).toBe(`${name}: false`);
      for (const id of [...Object.values(one.ids), one.runId, one.org.orgId]) expect(`${name}: ${readTwo[name].includes(id)}`).toBe(`${name}: false`);
    }
    const evidenceOn = async (s: Seeded) => (await json(s.org, '/cost-recommendations')).data
      .filter((r: { metadata: Record<string, unknown> }) => AWS_IDLE_ESTIMATE_KEY in r.metadata).map((r: { resource_id: string }) => r.resource_id).sort();
    // Rows from account A for the organization connected to A; from B for the one connected to B.
    expect(await evidenceOn(one)).toEqual(['i-enriched-dismissed', 'i-same']);
    expect(await evidenceOn(two)).toEqual(['i-other']);

    const before = await stateOf(two.org);
    for (const [method, suffix] of [['GET', ''], ['PATCH', '/resolve'], ['PATCH', '/dismiss'], ['POST', '/reopen'], ['DELETE', ''], ['POST', '/execute-remediation']]) {
      for (const id of [two.ids.idle, two.ids.rightsizing]) {
        const res = await sendAs(one.org.orgId, one.org.owner, method, `/cost-recommendations/${id}${suffix}`);
        expect({ method, suffix, status: res.status }).toEqual({ method, suffix, status: 404 });
      }
    }
    expect(await stateOf(two.org)).toEqual(before);
  });
});
