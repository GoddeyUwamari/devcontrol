/**
 * C4b-on ON-6, criterion ON6-4 (plan §6a; FD-2): the AWS account identity matches rows on the
 * server and is in no answer. Real scans (AWS faked) before and after a switch from account A to B
 * write the rows; every cost-row endpoint and action, the AI evidence and the weekly email are then
 * read, and the console is recorded throughout. Placeholder accounts only; no test reaches AWS.
 */
import path from 'path';
import { STSClient } from '@aws-sdk/client-sts';
import { pool as appPool } from '../../config/database';
import * as rightsizingRule from '../../config/ec2-rightsizing-rule';
import { WeeklySummaryRepository } from '../../repositories/weekly-summary.repository';
import { ActivityFeedService } from '../../services/activity-feed.service';
import { defaultEvidenceRegistry } from '../../services/ai/evidence/providers';
import { collectEvidence } from '../../services/ai/evidence/registry';
import { AWSClientFactory } from '../../services/aws-client-factory.service';
import { composeWeeklyBrief } from '../../services/weekly-brief/rules';
import { ACCOUNT_A, ACCOUNT_B, Ec2ScanWorld, type Ec2Seen } from '../../services/__tests__/helpers/c4b-on-6-scan';
import auditLogsRoutes from '../auditLogs.routes';
import costRecommendationsRoutes from '../cost-recommendations.routes';
import servicesIntelligenceRoutes from '../services-intelligence.routes';
import servicesRoutes from '../services.routes';
import { RoleGateOrg, createRoleGateHarness } from './role-gate-harness';
import { ensureSharedFixtureTable } from './shared-fixture-tables';

const harness = createRoleGateHarness('c4b-on-6-boundary');
const { pool, sendAs } = harness;
const world = new Ec2ScanWorld(pool);

const [OVER, IDLE, ENRICHED, SIGNAL, REOPENED, HELD] = ['a', 'b', 'c', 'd', 'e', 'f'].map((c) => `i-0${c.repeat(16)}`);
/** Every form and every key C4b-on stores; m7i.large has only the default price, so ENRICHED keeps f1_default. */
const FLEET: Record<string, Ec2Seen> = {
  [OVER]: { aws: { recommends: 'm5.large' } }, [IDLE]: { aws: 'idle' }, [ENRICHED]: { type: 'm7i.large', devcontrol: 'low', aws: 'idle' },
  [SIGNAL]: { devcontrol: 'low', aws: { recommends: 'm5.large' } }, [REOPENED]: { aws: { recommends: 'm5.large' } }, [HELD]: { aws: { recommends: 'm5.large' } },
};
const NEVER = [ACCOUNT_A, ACCOUNT_B, 'c4b_server_identity', 'f1_default', 'aws_account_id', 'evidence_hash'];
/** A stack trace names this checkout, whose folder could have a 12-digit name. */
const CHECKOUT = path.resolve(__dirname, '../../../..');

let logged: string[];
function expectClean(text: string, where: string) {
  for (const secret of NEVER) expect(`${where}: ${text.includes(secret) ? `contains ${secret}` : 'clean'}`).toBe(`${where}: clean`);
  const digits = text.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, 'uuid').match(/\b\d{12}\b/);
  expect({ where, digits }).toEqual({ where, digits: null });
}

async function send(org: RoleGateOrg, method: string, route: string): Promise<string> {
  const res = await sendAs(org.orgId, org.owner, method, route);
  const text = await res.text();
  if (res.status !== 200) throw new Error(`${method} ${route} answered ${res.status}: ${text}`);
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
  for (const { id } of await world.rows(org.orgId)) out[`detail ${id}`] = await send(org, 'GET', `/cost-recommendations/${id}`);
  out.activity = JSON.stringify(await new ActivityFeedService().getActivityFeed(org.orgId));
  const evidence = await collectEvidence(defaultEvidenceRegistry(), { organizationId: org.orgId, consumer: 'test', select: { providerIds: ['cost.findings'] }, budgetTokens: 20_000 });
  out['AI evidence'] = JSON.stringify(evidence);
  const weekly = new WeeklySummaryRepository(appPool);
  const facts = await weekly.withOrganizationClient(org.orgId, (client) => weekly.buildWeeklyFacts(org.orgId, new Date(), client));
  out['weekly email'] = JSON.stringify({ facts, brief: composeWeeklyBrief(facts, { organizationName: 'Placeholder', planName: 'Placeholder' }) });
  return out;
}

beforeAll(async () => {
  for (const table of ['aws_accounts', 'remediation_workflows', 'remediation_audit_log'] as const) await ensureSharedFixtureTable(pool, table);
  await harness.listen((app) => {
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
});

it.each([['A\'s home region', 'us-east-1'], ['another home region', 'eu-west-1']])('ON6-4: a switch to B in %s: the identity is in no answer, AI payload, email or log', async (_name, homeB) => {
  const org = await harness.buildOrg();
  const id = org.orgId;
  const changed = { ...FLEET, [REOPENED]: { aws: { recommends: 'm6i.large' } } };
  const clean = async (moment: string) => { for (const [name, text] of Object.entries(await readEverything(org))) expectClean(text, `${moment}: ${name}`); };

  await world.connect(id, ACCOUNT_A, 'us-east-1');
  await world.scan(id, FLEET);
  await world.decide(id, 'DISMISSED', REOPENED, HELD);
  await world.scan(id, changed);
  await clean('under A');
  // B is connected and nothing is scanned yet: A's rows are still there.
  await world.connect(id, ACCOUNT_B, homeB);
  await clean('switched, not scanned');

  await world.scan(id, FLEET);
  await world.decide(id, 'DISMISSED', REOPENED, HELD);
  await world.scan(id, changed);
  await clean('under B');

  // Not because there was nothing to hide, or nothing was served.
  const stored = await world.active(id);
  const of = (resource: string) => stored.find((row) => row.resource_id === resource)!;
  expect(of(ENRICHED).metadata).toMatchObject({ f1_default: expect.anything(), c4b_server_identity: { aws_account_id: ACCOUNT_B } });
  const { data: [served] } = { data: (JSON.parse(await send(org, 'GET', '/cost-recommendations?status=ACTIVE')).data as any[]).filter((row) => row.resource_id === REOPENED) };
  expect(served.metadata.ec2_rightsizing).toMatchObject({ first_found_at: expect.any(String), reopened: { kind: 'recommended_type', from: 'm5.large', at: expect.any(String) } });

  // Every action's own answer.
  const hidden = (await world.rows(id)).find((row) => row.resource_id === HELD && row.status === 'DISMISSED' && row.occurrence_ended_at === null)!;
  const reopened = await send(org, 'POST', `/cost-recommendations/${hidden.id}/reopen`);
  expect(JSON.parse(reopened).data).toMatchObject({ activeNow: true, recommendation: { resource_id: HELD } });
  expectClean(reopened, 'reopen');
  for (const [method, action, resource] of [['PATCH', '/dismiss', OVER], ['PATCH', '/resolve', IDLE], ['PATCH', '/dismiss', ENRICHED], ['DELETE', '', SIGNAL]]) {
    expectClean(await send(org, method, `/cost-recommendations/${of(resource).id}${action}`), `${method} ${action}`);
  }
  await clean('after the actions');
  expectClean(logged.join('\n'), 'logs');
  expect(AWSClientFactory.createClients).toHaveBeenCalled();
});
