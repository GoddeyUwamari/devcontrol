/**
 * What the AI provider gets on each of the six routes (multi-account S2-2a):
 * the WHOLE outbound request, searched, with two accounts planted in every kind
 * of text AWS or the customer can write:
 *   KNOWN  a linked account the daily bill read recorded (workspace_aws_accounts,
 *          billing_visible). Also in groups with spaces or dots, a form only a
 *          recorded ID is hidden in: that proves the recorded set was used;
 *   NEVER  an account DevControl has no record of anywhere: only its shape
 *          hides it (RD-2).
 * And the numbers beside them, 12 digits long too, arrive unchanged.
 *
 * Real call sites on real evidence (the evidence suites' database fixture), as a
 * role row security applies to. No network: a recording model client.
 */
import type { Pool } from 'pg';

const mockPools: { app?: Pool } = {};
jest.mock('../../../config/database', () => {
  const actual = jest.requireActual('../../../config/database');
  return { ...actual, get pool() { return mockPools.app; } };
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
import { recordBilledAccounts } from '../../../repositories/aws-accounts.repository';
import { AIChatService } from '../../ai-chat.service';
import { AIReportGeneratorService } from '../../ai-report-generator.service';
import { AISummaryService } from '../../ai-summary.service';
import { AnomalyAIService } from '../../anomaly-ai.service';
import { ForecastAIService } from '../../forecast-ai.service';
import { factsForPrompt, forecastFacts } from '../../forecast-ai-validation';
import { NLQueryService } from '../../nl-query.service';
import { setAccountReaderForTests } from '../account-id-guard';
import { ROUTE_CONFIG, setModelClientForTests } from '../model-client';
import { fakeModel, type RecordedRequest } from './fake-model';

const KNOWN = '444455556666';
const NEVER = '111122223333';
/** An amount, a threshold: 12 digits, and never an account here. */
const AMOUNT = 123456789012;
const spaced = (id: string) => id.replace(/(\d{4})(?=\d)/g, '$1 ');
const dotted = (id: string) => id.replace(/(\d{4})(?=\d)/g, '$1.');
const dashed = (id: string) => id.replace(/(\d{4})(?=\d)/g, '$1-');

const NAME = `logs-${NEVER}-${KNOWN}-prod${NEVER}`;
const TITLE = `Role shared with ${NEVER}, ${dashed(NEVER)}, ${KNOWN} and ${spaced(KNOWN)}`;
const ARN = `arn:aws:iam::${NEVER}:role/for-${KNOWN}`;
const QUESTION = `Which security risks, alarms and idle resources involve ${NEVER}, ${dashed(NEVER)}, ${ARN}, ${KNOWN} or ${dotted(KNOWN)}?`;

const db = new EvidenceDb();
let org: OrgSeed;
beforeAll(async () => {
  await db.setUp();
  org = await db.seedOrg('by-route', 2, '3');
  await recordBilledAccounts(db.admin, org.id, [KNOWN]);
  const plant = (sql: string, ...values: string[]) => db.admin.query(sql, [org.id, ...values]);
  await plant('UPDATE account_security_findings SET title = $2, resource_identifier = $3 WHERE organization_id = $1', TITLE, ARN);
  await plant('UPDATE security_hub_findings SET title = $2 WHERE organization_id = $1', TITLE);
  await plant('UPDATE aws_resources SET resource_name = $2 WHERE organization_id = $1', NAME);
  await plant('UPDATE cost_recommendations SET resource_name = $2, resource_id = $3 WHERE organization_id = $1', NAME, `queue/${NEVER}`);
  await plant('UPDATE compliance_frameworks SET name = $2 WHERE organization_id = $1', `Policy ${NEVER}`);
});
afterAll(async () => { await db.tearDown(); });

let requests: RecordedRequest[];
beforeEach(() => {
  mockPools.app = db.roleApp;
  const fake = fakeModel(Array.from({ length: 4 }, () => ({ error: new Error('fixture: no model') })));
  requests = fake.requests;
  setModelClientForTests(fake.client);
  for (const method of ['log', 'warn', 'error'] as const) jest.spyOn(console, method).mockImplementation(() => undefined);
  jest.spyOn(systemIntelligenceService, 'getSystemIntelligence').mockResolvedValue({ system_score: null } as never);
  jest.spyOn(operationsSources, 'alarms').mockImplementation(async () => ({
    status: 'ok', reason: null, checked_at: new Date().toISOString(), region: 'us-east-1',
    in_alarm: [{
      name: `alarm-${NEVER}`, type: 'metric', namespace: `Custom/${NEVER}`, metric: `errors_${NEVER}_${KNOWN}`,
      comparison: 'GreaterThanThreshold', threshold: AMOUNT, state_since: null, resource: { type: 'sqs', id: `https://sqs.us-east-1.amazonaws.com/${NEVER}/jobs` },
    }],
    in_alarm_complete: true, configured_count: 1, configured_count_complete: true, truncated: false,
  }));
  jest.spyOn(operationsSources, 'peekEvaluation').mockImplementation(() => null as never);
});
afterEach(() => {
  setModelClientForTests(undefined);
  setAccountReaderForTests(undefined);
  jest.restoreAllMocks();
});

const asOrg = <T>(fn: () => Promise<T>) => db.asRequest(db.rolePool, org.id, fn);
const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
const anomaly: any = {
  type: 'cost_spike', severity: 'warning', resourceType: 's3', resourceName: NAME, metric: `cost of ${spaced(KNOWN)}`, currentValue: AMOUNT, expectedValue: 0.123456789012,
  deviation: 100, historicalAverage: AMOUNT, historicalStdDev: 1, detectedAt: new Date(), timeWindow: '24h', region: 'us-east-1', id: 'a',
  title: 't', description: 'd', aiExplanation: '', impact: '', recommendation: '', confidence: 0, status: 'active',
};
const forecast: any = {
  id: 'f', historicalData: Array.from({ length: 40 }, (_, i) => ({ date: new Date(`${day(i - 40)}T00:00:00Z`), value: i === 20 ? AMOUNT : 100 })),
  predicted30Day: AMOUNT, predicted60Day: 2, predicted90Day: 3,
};

type Send = () => Promise<unknown>;
/** Each route: its request, the text that shows the planted places arrived, and the numbers that must arrive as they are. */
const ROUTES: Record<keyof typeof ROUTE_CONFIG, { send: Send; shown: string[]; numbers: string[] }> = {
  chat: {
    send: async () => {
      const messages = [
        { role: 'user' as const, content: QUESTION }, { role: 'assistant' as const, content: `About ${NEVER}: ${TITLE}` }, { role: 'user' as const, content: `And ${ARN}?` },
      ];
      const context = await asOrg(() => new AIChatContextRepository(db.roleApp).gatherContext(org.id, messages));
      await new AIChatService(db.roleApp).chatSync(messages, context, org.id);
    },
    shown: ['logs-…3333-…6666-prod…3333', 'Role shared with ending 3333, ending 3333, ending 6666 and ending 6666', 'alarm-…3333', 'Custom/…3333', 'errors_…3333_…6666',
      'amazonaws.com/…3333/jobs', 'arn:aws:iam::…3333:role/for-…6666', 'involve ending 3333, ending 3333', 'About ending 3333:'],
    numbers: [`threshold ${AMOUNT};`],
  },
  report: {
    send: async () => {
      const service = new AIReportGeneratorService(db.roleApp);
      const data = await asOrg(() => service.fetchReportData(org.id, { from: day(-7), to: day(1) }, 'executive_summary'));
      await service.generateWeeklyReport(data, 'executive_summary');
    },
    shown: ['Role shared with ending 3333, ending 3333, ending 6666 and ending 6666', 'logs-…3333-…6666-prod…3333', 'arn:aws:iam::…3333:role/for-…6666'],
    numbers: [`\\"threshold\\":${AMOUNT}`],
  },
  dashboard_summary: {
    send: () => asOrg(() => new AISummaryService().getSummary(org.id)),
    shown: ['Role shared with ending 3333, ending 3333, ending 6666 and ending 6666'],
    numbers: [],
  },
  nl_parse: {
    send: () => asOrg(() => new NLQueryService(db.roleApp).parseQuery(QUESTION, org.id)).catch(() => undefined),
    shown: ['involve ending 3333, ending 3333, arn:aws:iam::…3333:role/for-…6666, ending 6666 or ending 6666?'],
    numbers: [],
  },
  anomaly: {
    send: () => new AnomalyAIService().explainAnomalies([{ ...anomaly, organizationId: org.id }]),
    shown: ['Resource: logs-…3333-…6666-prod…3333 (s3)', 'Metric: cost of ending 6666'],
    numbers: [`Current Value: ${AMOUNT}.00`, 'Expected Value: 0.12', `Historical Average: ${AMOUNT}.00`],
  },
  forecast: {
    send: () => new ForecastAIService().analyzeForecast({ ...forecast, organizationId: org.id }),
    shown: [],
    // It carries dates and amounts only: every one of them exactly as the facts give it.
    numbers: [JSON.stringify(factsForPrompt(forecastFacts(forecast))).slice(1, -1)],
  },
};

/** Any whole account in the text, in any form these tests plant. */
const FORMS = [KNOWN, NEVER].flatMap((id) => [id, spaced(id), dotted(id), dashed(id)]);

describe.each(Object.entries(ROUTES))('route %s', (_route, { send, shown, numbers }) => {
  it('sends neither the recorded linked account nor the never-seen one, and every number as it is', async () => {
    await send();
    expect(requests).toHaveLength(1);
    const body = JSON.stringify(requests[0].body);
    expect(FORMS.filter((form) => body.includes(form))).toEqual([]);
    for (const text of [...shown, ...numbers]) expect(body).toContain(text);
    // Nothing else of 12 digits is there but the amounts.
    expect([...new Set(body.match(/(?<!\d)\d{12}(?!\d)/g) ?? [])].filter((run) => run !== String(AMOUNT))).toEqual([]);
  });

  it('before any bill read has recorded the linked account, plain and dashed IDs are hidden all the same', async () => {
    await db.admin.query("DELETE FROM workspace_aws_accounts WHERE organization_id = $1 AND state = 'billing_visible'", [org.id]);
    try {
      await send();
    } finally {
      await recordBilledAccounts(db.admin, org.id, [KNOWN]);
    }
    const body = JSON.stringify(requests[0].body);
    expect([KNOWN, NEVER, dashed(KNOWN), dashed(NEVER)].filter((form) => body.includes(form))).toEqual([]);
  });

  it.each([
    ['the recorded set cannot be read', async () => { throw new Error('down'); }],
    ['a recorded ID is malformed', async () => ({ demo: false, connections: [], recorded: [KNOWN, KNOWN.slice(1)] })],
    ['the set is not a list', async () => ({ demo: false, connections: [], recorded: null as never })],
  ])('%s: nothing is sent', async (_name, reader) => {
    setAccountReaderForTests(reader as never);
    await send();
    expect(requests).toHaveLength(0);
  });
});
