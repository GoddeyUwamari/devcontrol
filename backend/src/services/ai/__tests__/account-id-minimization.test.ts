/**
 * No full AWS account ID reaches the model (MA-D13). The real call sites run
 * on real evidence (the evidence suites' database fixture) with a recording
 * model client, and the ENTIRE outbound body is searched: system prompt,
 * messages, tools, output schema, metadata. The account is named
 * "ending 8888" on its own and "…8888" inside an ARN or a resource name.
 *
 * The fixture plants the ID everywhere AWS or the customer can put it: the
 * connection, an IAM finding's ARN, a finding title, a resource name (a CDK
 * bucket), an alarm's name and resource, and the conversation. One ARN names
 * another account, which DevControl doesn't hold. An account in no list, in a
 * plain name, is in ai-account-ids-by-route.test.ts.
 */
import type { Pool } from 'pg';

const mockPools: { app?: Pool } = {};
jest.mock('../../../config/database', () => {
  const actual = jest.requireActual('../../../config/database');
  return {
    ...actual,
    get pool() {
      return mockPools.app;
    },
  };
});
jest.mock('../../aws-cost.service', () => ({
  __esModule: true,
  default: {
    fetchMonthlyCosts: jest.fn(async () => { throw new Error('AWS_NOT_CONNECTED: fixture'); }),
    fetchCostTrend: jest.fn(),
    getCostTrendFetchedAt: jest.fn(),
  },
}));

import { EvidenceDb, type OrgSeed } from '../evidence/__tests__/db-fixture';
import { operationsSources } from '../evidence/providers/operations';
import systemIntelligenceService from '../../system-intelligence.service';
import { AIChatContextRepository } from '../../../repositories/ai-chat-context.repository';
import { AIChatService } from '../../ai-chat.service';
import { AIReportGeneratorService } from '../../ai-report-generator.service';
import { AISummaryService } from '../../ai-summary.service';
import { AnomalyAIService } from '../../anomaly-ai.service';
import { NLQueryService } from '../../nl-query.service';
import { setAccountReaderForTests } from '../account-id-guard';
import { setModelClientForTests } from '../model-client';
import { fakeModel, type RecordedRequest } from './fake-model';

const OTHER_ACCOUNT = '111122223333';
const db = new EvidenceDb();
let org: OrgSeed;

async function setAccountId(accountId: string): Promise<void> {
  await db.admin.query('UPDATE aws_accounts SET account_id = $2 WHERE org_id = $1', [org.id, accountId]);
}

beforeAll(async () => {
  await db.setUp();
  org = await db.seedOrg('acct-min', 2, '8');
  await db.admin.query(
    `UPDATE account_security_findings SET resource_identifier = $2, title = $3 WHERE organization_id = $1`,
    [org.id, `arn:aws:iam::${org.accountId}:user/fixture-user`, `IAM user in ${org.accountId} has no MFA`]
  );
  await db.admin.query('UPDATE aws_resources SET resource_name = $2 WHERE organization_id = $1', [org.id, `fixture-cdk-assets-${org.accountId}-us-east-1`]);
  await db.admin.query('UPDATE cost_recommendations SET resource_name = $2 WHERE organization_id = $1', [org.id, `fixture-cdk-assets-${org.accountId}-us-east-1`]);
});
afterAll(async () => { await db.tearDown(); });

let requests: RecordedRequest[];
beforeEach(() => {
  mockPools.app = db.roleApp;
  const failed = { error: new Error('fixture: no model') };
  const fake = fakeModel([failed, failed]);
  requests = fake.requests;
  setModelClientForTests(fake.client);
  for (const method of ['log', 'warn', 'error'] as const) jest.spyOn(console, method).mockImplementation(() => undefined);
  jest.spyOn(systemIntelligenceService, 'getSystemIntelligence').mockResolvedValue({ system_score: null } as never);
  jest.spyOn(operationsSources, 'alarms').mockImplementation(async () => ({
    status: 'ok', reason: null, checked_at: new Date().toISOString(), region: 'us-east-1',
    in_alarm: [{
      name: `fixture-alarm-${org.accountId} arn:aws:sns:us-east-1:${OTHER_ACCOUNT}:fixture`, type: 'metric', namespace: 'AWS/EC2', metric: 'CPUUtilization',
      comparison: 'GreaterThanThreshold', threshold: 80, state_since: null, resource: { type: 'sqs', id: `https://sqs.us-east-1.amazonaws.com/${org.accountId}/fixture` },
    }],
    in_alarm_complete: true, configured_count: 1, configured_count_complete: true, truncated: false,
  }));
  jest.spyOn(operationsSources, 'peekEvaluation').mockImplementation(() => null as never);
});
afterEach(() => {
  setModelClientForTests(undefined);
  jest.restoreAllMocks();
});

/** The one request sent, searched whole. */
function outbound(): string {
  expect(requests).toHaveLength(1);
  return JSON.stringify(requests[0].body);
}

function expectNoFullId(body: string): void {
  expect(body).not.toContain(org.accountId);
  expect(body).not.toContain(OTHER_ACCOUNT);
}

const asOrg = <T>(fn: () => Promise<T>) => db.asRequest(db.rolePool, org.id, fn);
const range = () => ({
  from: new Date(Date.now() - 7 * 86_400_000).toISOString().slice(0, 10),
  to: new Date(Date.now() + 86_400_000).toISOString().slice(0, 10),
});
const QUESTION = 'What security risks and alarms need attention, which idle resources cost the most, and which regions of my account are scanned?';

let reply: string;
async function askChat(messages: Array<{ role: 'user' | 'assistant'; content: string }>) {
  const context = await asOrg(() => new AIChatContextRepository(db.roleApp).gatherContext(org.id, messages));
  const before = JSON.stringify(context);
  reply = await new AIChatService(db.roleApp).chatSync(messages, context, org.id);
  // What DevControl itself works from keeps the full ID.
  expect(JSON.stringify(context)).toBe(before);
  return context;
}

describe('AI assistant', () => {
  it('names the account "ending 8888" and never sends a full account ID', async () => {
    const context = await askChat([{ role: 'user', content: QUESTION }]);
    expect(context.account.data?.accountId).toBe(org.accountId);

    const body = outbound();
    expectNoFullId(body);
    expect(body).toContain('- Connected AWS account: ending 8888');
    expect(body).toContain('connected AWS account ending 8888');
    // The planted text was really there: an IAM ARN, a title, names, an alarm.
    expect(body).toContain('arn:aws:iam::…8888:user/fixture-user');
    expect(body).toContain('IAM user in ending 8888 has no MFA');
    expect(body).toContain('fixture-cdk-assets-…8888-us-east-1');
    expect(body).toContain('fixture-alarm-…8888 arn:aws:sns:us-east-1:…3333:fixture');
  });

  it('hides the ID in every turn of the conversation too', async () => {
    await askChat([
      { role: 'user', content: `Is account ${org.accountId} scanned?` },
      { role: 'assistant', content: `Yes, ${org.accountId} is scanned.` },
      { role: 'user', content: `And arn:aws:iam::${org.accountId}:role/x?` },
    ]);
    const body = outbound();
    expectNoFullId(body);
    expect(requests[0].body.messages[0].content).toContain('User question: Is account ending 8888 scanned?');
    expect(requests[0].body.messages.slice(1).map((m: { content: string }) => m.content))
      .toEqual(['Yes, ending 8888 is scanned.', 'And arn:aws:iam::…8888:role/x?']);
  });
});

describe('AI reports', () => {
  it.each(['weekly_summary', 'executive_summary', 'security_insights', 'cost_analysis', 'infrastructure_health'])(
    '%s: the request never carries a full account ID', async (reportType) => {
      const service = new AIReportGeneratorService(db.roleApp);
      const data = await asOrg(() => service.fetchReportData(org.id, range(), reportType));
      const before = JSON.stringify(data);
      expect(before).toContain(org.accountId);
      await service.generateWeeklyReport(data, reportType);
      expect(JSON.stringify(data)).toBe(before);

      const body = outbound();
      expectNoFullId(body);
      expect(body).toContain('ending 8888');
    });

  it('the scope and the findings name the account by its last four digits', async () => {
    const service = new AIReportGeneratorService(db.roleApp);
    const data = await asOrg(() => service.fetchReportData(org.id, range(), 'executive_summary'));
    await service.generateWeeklyReport(data, 'executive_summary');
    const content: string = requests[0].body.messages[0].content;
    expect(content).toContain('"connectedAccountId":"ending 8888"');
    expect(content).toContain('arn:aws:iam::…8888:user/fixture-user');
  });
});

describe('Dashboard AI summary', () => {
  it('never sends a full account ID; the Dashboard keeps its own Top Risk text', async () => {
    const result = await asOrg(() => new AISummaryService().getSummary(org.id));
    const body = outbound();
    expect(requests[0].body.tools).toHaveLength(1);
    expectNoFullId(body);
    expect(body).toContain('IAM user in ending 8888 has no MFA');
    // Deterministic, customer-visible: unchanged.
    expect(result.topRisk).toContain(`IAM user in ${org.accountId} has no MFA`);
  });
});

describe('anomaly explanation', () => {
  it('a resource named by its ARN is sent without its account ID', async () => {
    const anomaly = {
      id: 'a', organizationId: org.id, type: 'cost_spike', severity: 'warning', resourceType: 'sns', resourceName: `arn:aws:sns:us-east-1:${OTHER_ACCOUNT}:fixture`,
      metric: 'cost', currentValue: 2, expectedValue: 1, deviation: 100, historicalAverage: 1, historicalStdDev: 1, detectedAt: new Date(), timeWindow: '24h',
      region: 'us-east-1', title: 't', description: 'd', aiExplanation: '', impact: '', recommendation: '', confidence: 0, status: 'active',
    } as const;
    const [explained] = await new AnomalyAIService().explainAnomalies([{ ...anomaly }]);
    const body = outbound();
    expectNoFullId(body);
    expect(body).toContain('arn:aws:sns:us-east-1:…3333:fixture');
    expect(explained.resourceName).toBe(anomaly.resourceName);
  });
});

describe('a malformed or missing account ID gives no suffix', () => {
  afterEach(async () => { setAccountReaderForTests(undefined); await setAccountId(org.accountId); });

  it.each([['malformed', '88888888888'], ['missing', '']])('%s', async (_label, stored) => {
    await setAccountId(stored);
    // The guard can't trust a set with a connection whose account ID can't be told: nothing is sent.
    await askChat([{ role: 'user', content: QUESTION }]);
    expect(requests).toHaveLength(0);
    expect(reply).toMatch(/^AI answers are paused for this workspace because of a problem in DevControl's records of your connected AWS accounts\. Contact support with the reference\. Reference: DC-[A-Z]{12}\.$/);

    // What the call site itself built, had the guard known the account.
    setAccountReaderForTests(async () => ({ demo: false, connections: [], recorded: [org.accountId] }));
    await askChat([{ role: 'user', content: QUESTION }]);
    const content: string = requests[0].body.messages[0].content;
    expect(content).toContain('- Connected AWS account: unknown');
    expect(content).not.toMatch(/[Aa]ccount:? ending/);
    expect(content).not.toContain('account 88888888888');
    // The context names no ID to hide, so only the outbound guard can.
    expectNoFullId(outbound());
    expect(content).toContain('fixture-cdk-assets-…8888-us-east-1');
  });
});

describe('the outbound guard, on the real connection rows', () => {
  const setStatus = (status: string) => db.admin.query('UPDATE aws_accounts SET status = $2 WHERE org_id = $1', [org.id, status]);
  afterEach(async () => { await setStatus('active'); });

  it('a retired connection: its ID is hidden though the context no longer names an account', async () => {
    await setStatus('disconnected');
    const context = await askChat([{ role: 'user', content: QUESTION }]);
    expect(context.account.data).toBeNull();
    expect(JSON.stringify(context)).toContain(org.accountId);
    expectNoFullId(outbound());
  });

  it('Ask AI: an ID typed in any form is hidden, and the workspace ID is never sent', async () => {
    const typed = ['8888-8888-8888', '8888 8888 8888', org.accountId];
    await asOrg(() => new NLQueryService(db.roleApp).parseQuery(`buckets in ${typed.join(' or ')}`, org.id)).catch(() => undefined);
    const body = outbound();
    expectNoFullId(body);
    for (const form of typed) expect(body).not.toContain(form);
    expect(body).toContain('buckets in ending 8888 or ending 8888 or ending 8888');
    expect(body).not.toContain(org.id);
  });

  it("another workspace's request: this workspace's ID is not looked up, so only its shape hides it (RD-2)", async () => {
    const other = await db.seedOrg('acct-min-other', 1, '7');
    // In groups with spaces only a known ID is hidden: that tells the two apart.
    const spaced = (id: string) => id.replace(/(\d{4})(?=\d)/g, '$1 ');
    await asOrg(() => new NLQueryService(db.roleApp).parseQuery(`is ${org.accountId} or ${spaced(org.accountId)} or ${spaced(other.accountId)} mine`, other.id)).catch(() => undefined);
    const body = outbound();
    expect(body).toContain(`is ending 8888 or ${spaced(org.accountId)} or ending 7777 mine`);
  });
});
