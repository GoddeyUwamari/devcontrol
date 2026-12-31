/**
 * C4b-on ON-6, criterion ON6-4 (plan §6a; FD-2): the AWS account identity matches rows on the
 * server and is in no answer. Real scans (AWS faked) before and after account B is connected write
 * the rows; every cost-row endpoint and action, the AI evidence and the weekly email are then read,
 * and the console is recorded throughout. Placeholder accounts only; no test reaches AWS.
 *
 * The application runs as a role that row level security applies to, with 12-digit accounts, so
 * V1-A's reference is on every row and its policies decide what is read. Three cases: a switch
 * that clears aws_account_ref, one that doesn't, and A and B connected side by side.
 *
 * Serial (jest.serial-files.js): the accounts are UNIQUE in aws_accounts, and the last case takes keys off.
 */
import path from 'path';
import { Pool } from 'pg';
import { STSClient } from '@aws-sdk/client-sts';
import { pool as appPool } from '../../config/database';
import { chosenAwsAccountId, runWithAwsAccount } from '../../config/aws-account-scope';
import * as rightsizingRule from '../../config/ec2-rightsizing-rule';
import { WeeklySummaryRepository } from '../../repositories/weekly-summary.repository';
import { ActivityFeedService } from '../../services/activity-feed.service';
import { defaultEvidenceRegistry } from '../../services/ai/evidence/providers';
import { collectEvidence } from '../../services/ai/evidence/registry';
import { renderEvidence } from '../../services/ai/evidence/render';
import { AWSClientFactory } from '../../services/aws-client-factory.service';
import { composeWeeklyBrief } from '../../services/weekly-brief/rules';
import { ACCOUNT_A, ACCOUNT_B, Ec2ScanWorld, type Ec2Seen } from '../../services/__tests__/helpers/c4b-on-6-scan';
import { allowTwoConnections, runAppAsRestrictedRole } from '../../services/__tests__/helpers/restricted-app-role';
import { hideAwsAccountIds } from '../../utils/awsAccountId';
import auditLogsRoutes from '../auditLogs.routes';
import costRecommendationsRoutes from '../cost-recommendations.routes';
import servicesIntelligenceRoutes from '../services-intelligence.routes';
import servicesRoutes from '../services.routes';
import { RoleGateOrg, createRoleGateHarness } from './role-gate-harness';
import { ensureSharedFixtureTable } from './shared-fixture-tables';

const harness = createRoleGateHarness('c4b-on-6-boundary');
const { pool, sendAs } = harness;
const world = new Ec2ScanWorld(pool);
/** Outlives the harness, which ends its own pool. */
const admin = new Pool({
  host: process.env.DB_HOST || 'localhost', port: parseInt(process.env.DB_PORT || '5432'), database: process.env.DB_NAME || 'platform_portal',
  user: process.env.DB_USER || 'postgres', password: process.env.DB_PASSWORD || 'postgres', max: 1,
});
const undo: Array<() => Promise<void>> = [];
jest.setTimeout(30_000);

/** An account's instances, by what the test needs each for. `first`: the digit after "i-". */
const instances = (first: string) => {
  const [OVER, IDLE, ENRICHED, SIGNAL, REOPENED, HELD] = ['a', 'b', 'c', 'd', 'e', 'f'].map((c) => `i-${first}${c.repeat(16)}`);
  /** Every form and every key C4b-on stores; m7i.large has only the default price, so ENRICHED keeps f1_default. */
  const FLEET: Record<string, Ec2Seen> = {
    [OVER]: { aws: { recommends: 'm5.large' } }, [IDLE]: { aws: 'idle' }, [ENRICHED]: { type: 'm7i.large', devcontrol: 'low', aws: 'idle' },
    [SIGNAL]: { devcontrol: 'low', aws: { recommends: 'm5.large' } }, [REOPENED]: { aws: { recommends: 'm5.large' } }, [HELD]: { aws: { recommends: 'm5.large' } },
  };
  return { OVER, IDLE, ENRICHED, SIGNAL, REOPENED, HELD, FLEET, changed: { ...FLEET, [REOPENED]: { aws: { recommends: 'm6i.large' } } } };
};
/** V1-A's references to the two accounts are added once the database has made them. */
const NEVER = [ACCOUNT_A, ACCOUNT_B, 'c4b_server_identity', 'f1_default', 'aws_account_id', 'aws_account_ref', 'evidence_hash'];
/** A stack trace names this checkout, whose folder could have a 12-digit name. */
const CHECKOUT = path.resolve(__dirname, '../../../..');

let logged: string[];
let requestAccount: string | undefined;
function expectClean(text: string, where: string) {
  for (const secret of NEVER) expect(`${where}: ${text.includes(secret) ? `contains ${secret}` : 'clean'}`).toBe(`${where}: clean`);
  const digits = text.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, 'uuid').match(/\b\d{12}\b/);
  expect({ where, digits }).toEqual({ where, digits: null });
}

async function send(org: RoleGateOrg, method: string, route: string, expected = 200): Promise<string> {
  const res = await sendAs(org.orgId, org.owner, method, route);
  const text = await res.text();
  if (res.status !== expected) throw new Error(`${method} ${route} answered ${res.status}, not ${expected}: ${text}`);
  return text;
}

const ROUTES = [
  '/cost-recommendations', '/cost-recommendations?status=ACTIVE', '/cost-recommendations?status=DISMISSED', '/cost-recommendations/stats', '/cost-recommendations/hidden',
  '/cost-recommendations/analysis-runs', '/cost-recommendations/analysis-runs/my-result', '/services', '/services/stats', '/services/intelligence', '/audit-logs',
];

/** Everything a customer, the model or an inbox gets of the findings now, by name. */
async function readEverything(org: RoleGateOrg): Promise<Record<string, string>> {
  jest.spyOn(rightsizingRule, 'isEc2RightsizingEnabled').mockReturnValue(true);
  const out: Record<string, string> = {};
  for (const route of ROUTES) out[route] = await send(org, 'GET', route);
  // A row the database hides from the account in scope is not found by its id either.
  const seen = new Set((await world.seen(org.orgId)).map(({ id }) => id));
  for (const { id } of await world.rows(org.orgId)) out[`detail ${id}`] = await send(org, 'GET', `/cost-recommendations/${id}`, seen.has(id) ? 200 : 404);
  out.activity = JSON.stringify(await new ActivityFeedService().getActivityFeed(org.orgId));
  const evidence = await collectEvidence(defaultEvidenceRegistry(), { organizationId: org.orgId, consumer: 'test', select: { providerIds: ['cost.findings'] }, budgetTokens: 20_000 });
  // The connected account is in the evidence's own scope field, which every AI route shortens before it
  // renders: checked as rendered. Everything else is checked as it is, so nothing is shortened out of sight.
  out['AI evidence'] = JSON.stringify(evidence, (key, value) => (key === 'connectedAccountId' ? undefined : value));
  for (const style of ['json', 'prose'] as const) out[`AI payload, ${style}`] = renderEvidence(hideAwsAccountIds(evidence), { style });
  const weekly = new WeeklySummaryRepository(appPool);
  const facts = await weekly.withOrganizationClient(org.orgId, (client) => weekly.buildWeeklyFacts(org.orgId, new Date(), client));
  out['weekly email'] = JSON.stringify({ facts, brief: composeWeeklyBrief(facts, { organizationName: 'Placeholder', planName: 'Placeholder' }) });
  return out;
}

beforeAll(async () => {
  for (const table of ['aws_accounts', 'remediation_workflows', 'remediation_audit_log'] as const) await ensureSharedFixtureTable(pool, table);
  undo.push(await runAppAsRestrictedRole(admin, 'on6_boundary'));
  NEVER.push(await world.referenceTo(ACCOUNT_A), await world.referenceTo(ACCOUNT_B));
  await harness.listen((app) => {
    // Which of two accounts a request is about is V1-D's to add to the routes; until then this stands in for it.
    app.use((_req, _res, next) => (requestAccount === undefined ? next() : runWithAwsAccount(requestAccount, next)));
    app.use('/api/cost-recommendations', costRecommendationsRoutes);
    app.use('/api/services/intelligence', servicesIntelligenceRoutes);
    app.use('/api/services', servicesRoutes);
    app.use('/api/audit-logs', auditLogsRoutes);
  });
});
beforeEach(() => {
  jest.spyOn(STSClient.prototype, 'send').mockImplementation(async () => { throw new Error('no AWS in this test'); });
  logged = [];
  for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    jest.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      logged.push(args.map((a) => (a instanceof Error ? `${a.stack}` : typeof a === 'string' ? a : JSON.stringify(a))).join(' ').split(CHECKOUT).join('<checkout>'));
    });
  }
});
afterEach(() => jest.restoreAllMocks());
afterAll(async () => {
  await harness.close(async (orgIds) => {
    for (const table of ['cost_finding_detections', 'cost_recommendations']) await pool.query(`DELETE FROM ${table} WHERE organization_id = ANY($1)`, [orgIds]);
    await world.cleanup(orgIds);
  });
  for (const step of undo.reverse()) await step();
  await admin.end();
});

type Connect = (id: string, region: string) => Promise<void>;
const CASES: Array<[string, Connect, { idsOfB: string; ofAUnderB: 'ended' | 'hidden' }]> = [
  ['a switch that clears aws_account_ref', (id, region) => world.switchAccount(id, ACCOUNT_B, region, { cleared: true }), { idsOfB: '0', ofAUnderB: 'ended' }],
  // Other instances for B: for the same ones A's hidden rows still hold today's key (identity suite, "V1-A's known gap").
  ['a switch that does not', (id, region) => world.switchAccount(id, ACCOUNT_B, region, { cleared: false }), { idsOfB: '1', ofAUnderB: 'hidden' }],
  ['A and B side by side (as after V1-D)', async (id, region) => {
    if (undo.length === 1) undo.push(await allowTwoConnections(admin));
    await world.connectBeside(id, ACCOUNT_B, region);
  }, { idsOfB: '0', ofAUnderB: 'hidden' }],
];

describe.each(CASES)('ON6-4, %s', (_case, connectB, { idsOfB, ofAUnderB }) => {
  it.each([['A\'s home region', 'us-east-1'], ['another home region', 'eu-west-1']])('B in %s: the identity is in no answer, AI payload, email or log', async (_name, homeB) => {
    const org = await harness.buildOrg();
    const id = org.orgId;
    const ofA = instances('0');
    const b = instances(idsOfB);
    /** As the application answers now: about the only account, or about the chosen one of two. */
    const reading = <T>(fn: () => Promise<T>) => world.inScope(id, async () => {
      requestAccount = chosenAwsAccountId();
      try { return await fn(); } finally { requestAccount = undefined; }
    });
    const clean = async (moment: string) => {
      for (const [name, text] of Object.entries(await reading(() => readEverything(org)))) expectClean(text, `${moment}: ${name}`);
    };

    await world.connect(id, ACCOUNT_A, 'us-east-1');
    await world.scan(id, ofA.FLEET);
    await world.decide(id, 'DISMISSED', ofA.REOPENED, ofA.HELD);
    await world.scan(id, ofA.changed);
    await clean('under A');
    const rowsOfA = (await world.rows(id)).map((row) => row.id);
    // B is connected and nothing is scanned yet: A's rows are still stored.
    await connectB(id, homeB);
    await clean('B connected, not scanned');
    expect((await world.rows(id)).map((row) => row.id)).toEqual(rowsOfA);

    await world.scan(id, b.FLEET);
    await world.decide(id, 'DISMISSED', b.REOPENED, b.HELD);
    await world.scan(id, b.changed);
    await clean('under B');

    // Not because there was nothing to hide, or nothing was served.
    const seen = await world.seen(id);
    expect(seen.filter((row) => row.aws_account_ref !== null).map((row) => row.metadata.c4b_server_identity.aws_account_id)).toEqual(expect.not.arrayContaining([ACCOUNT_A]));
    const activeOfA = (await world.active(id)).filter((row) => row.metadata.c4b_server_identity?.aws_account_id === ACCOUNT_A);
    expect(activeOfA).toHaveLength(ofAUnderB === 'ended' ? 0 : 5);
    const of = (resource: string) => seen.find((row) => row.resource_id === resource && row.status === 'ACTIVE')!;
    expect(of(b.ENRICHED).metadata).toMatchObject({ f1_default: expect.anything(), c4b_server_identity: { aws_account_id: ACCOUNT_B } });
    const listed = JSON.parse(await reading(() => send(org, 'GET', '/cost-recommendations?status=ACTIVE'))).data as any[];
    expect(listed.map((row) => row.id).sort()).toEqual(seen.filter((row) => row.status === 'ACTIVE').map((row) => row.id).sort());
    expect(listed.find((row) => row.resource_id === b.REOPENED).metadata.ec2_rightsizing)
      .toMatchObject({ first_found_at: expect.any(String), reopened: { kind: 'recommended_type', from: 'm5.large', at: expect.any(String) } });

    // Every action's own answer.
    const hidden = seen.find((row) => row.resource_id === b.HELD && row.status === 'DISMISSED' && row.occurrence_ended_at === null)!;
    const reopened = await reading(() => send(org, 'POST', `/cost-recommendations/${hidden.id}/reopen`));
    expect(JSON.parse(reopened).data).toMatchObject({ activeNow: true, recommendation: { resource_id: b.HELD } });
    expectClean(reopened, 'reopen');
    for (const [method, action, resource] of [['PATCH', '/dismiss', b.OVER], ['PATCH', '/resolve', b.IDLE], ['PATCH', '/dismiss', b.ENRICHED], ['DELETE', '', b.SIGNAL]]) {
      expectClean(await reading(() => send(org, method, `/cost-recommendations/${of(resource).id}${action}`)), `${method} ${action}`);
    }
    // No action reaches a row of A's.
    for (const row of activeOfA) expectClean(await reading(() => send(org, 'PATCH', `/cost-recommendations/${row.id}/dismiss`, 404)), 'dismiss A\'s');
    await clean('after the actions');
    expectClean(logged.join('\n'), 'logs');
    expect(AWSClientFactory.createClients).toHaveBeenCalled();
  });
});
