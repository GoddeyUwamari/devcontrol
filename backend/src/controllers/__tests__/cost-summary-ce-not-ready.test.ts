/**
 * Cost Explorer not-ready fix (F2, F3, F6): the month to date failing because Cost Explorer isn't
 * enabled (AWS's exact "not enabled" phrase) or its data isn't ready (DataUnavailableException /
 * BillingViewHealthStatusException) is told apart on the cost path:
 *
 *   - the cost context: costExplorer { state 'unavailable', the F6 reason, code
 *     cost_explorer_not_enabled | cost_explorer_not_ready }, and the month state's reason code;
 *   - GET /api/platform/costs/summary: costExplorerCode, only in those two cases (with or without
 *     an inventory estimate), so every other response is what it was;
 *   - the AI context and its no-model reply carry the reason, never the AWS message.
 * Every other failure (an IAM/SCP denial, the fail-safe, throttling) keeps today's code and text.
 * Cost Explorer, STS and the database are stubs: no AWS, database or model call.
 */
const mockCostExplorerSend = jest.fn();

jest.mock('@aws-sdk/client-sts', () => ({
  ...jest.requireActual('@aws-sdk/client-sts'),
  STSClient: class {
    send = jest.fn(async () => ({ Credentials: { AccessKeyId: 'ASIATESTTEMP', SecretAccessKey: 'test-secret', SessionToken: 'test-session' } }));
  },
}));
jest.mock('@aws-sdk/client-cost-explorer', () => ({
  ...jest.requireActual('@aws-sdk/client-cost-explorer'),
  CostExplorerClient: class {
    send = (...args: unknown[]) => mockCostExplorerSend(...args);
  },
}));
jest.mock('../../config/database', () => ({ pool: { query: jest.fn() } }));

import type { Pool } from 'pg';
import { DataUnavailableException } from '@aws-sdk/client-cost-explorer';
import * as database from '../../config/database';
import awsCostService from '../../services/aws-cost.service';
import { StatsController } from '../stats.controller';
import { AIChatContextRepository } from '../../repositories/ai-chat-context.repository';
import { AIChatService } from '../../services/ai-chat.service';
import { collectSection } from '../../services/ai-context-contract';
import { ACCOUNT_ROW } from './dashboard-money-fixtures';

const ORG = ACCOUNT_ROW.org_id;
const ambientPool = database.pool as unknown as { query: jest.Mock };
const NOT_READY_REASON = "AWS Cost Explorer isn't enabled or its data isn't ready yet";
const SCP_DENIAL = 'User: arn:aws:sts::111122223333:assumed-role/DevControlRole/DevControlCostSession is not authorized to perform: ce:GetCostAndUsage with an explicit deny in a service control policy';

const awsError = (name: string, message: string, status = 400) => Object.assign(new Error(message), { name, $metadata: { httpStatusCode: status } });
const ERRORS = {
  notEnabled: () => awsError('AccessDeniedException', 'User not enabled for cost explorer access'),
  dataUnavailable: () => new DataUnavailableException({ $metadata: { httpStatusCode: 400 }, message: 'The requested data is unavailable.' }),
  billingViewHealth: () => awsError('BillingViewHealthStatusException', 'The billing view status must be HEALTHY to perform this action.'),
  scpDenial: () => awsError('AccessDeniedException', SCP_DENIAL, 403),
  reworded: () => awsError('AccessDeniedException', 'Cost Explorer is disabled'),
  throttled: () => awsError('ThrottlingException', 'Rate exceeded'),
};

/** One defensibly priced gp2 volume (880 GB x $0.10 = $88): an inventory estimate exists. */
const PRICED = [{ resource_type: 'ebs', region: 'us-east-1', status: 'in-use', metadata: { volume_type: 'gp2', size_gb: 880 }, stored_monthly_cost: '88.00', last_synced_at: null }];

function clearCostCaches(): void {
  for (const key of ['monthlyCostCache', 'monthlyCostInFlight', 'costTrendCache', 'costTrendInFlight', 'billingScopeCache', 'billingScopeFailures', 'billingScopeInFlight']) {
    ((awsCostService as unknown as Record<string, Map<string, unknown>>)[key]).clear();
  }
}

function scenario(error: () => Error, inventory: unknown[] = []): void {
  mockCostExplorerSend.mockImplementation(async () => { throw error(); });
  ambientPool.query.mockImplementation(async (sql: string) => (/aws_resources/.test(sql) ? { rows: inventory } : { rows: [ACCOUNT_ROW] }));
}

type Summary = { success: boolean; data: { spend: unknown; monthStateReason: unknown; costExplorerCode?: string } & Record<string, unknown> };
async function costSummary(): Promise<Summary> {
  const json = jest.fn();
  await new StatsController({ query: ambientPool.query } as unknown as Pool).getCostSummary({ user: { organizationId: ORG } } as never, { json, status: jest.fn(() => ({ json })) } as never);
  return json.mock.calls[0][0];
}
const costContext = async () => (await new AIChatContextRepository({ query: ambientPool.query } as unknown as Pool).gatherCostContext(ORG)).costs;

beforeEach(() => {
  jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'queueMicrotask'] });
  jest.setSystemTime(new Date('2026-12-02T18:00:00.000Z'));
  for (const m of ['log', 'error', 'warn'] as const) jest.spyOn(console, m).mockImplementation(() => {});
  clearCostCaches();
  mockCostExplorerSend.mockReset();
  ambientPool.query.mockReset();
  jest.spyOn(AIChatContextRepository.prototype, 'gatherInventoryBasis').mockImplementation(async () => ({
    discovery: await collectSection<{ completedAt: string }>({ source: 'DevControl resource discovery runs' }, async () => ({
      state: 'available', data: { completedAt: '2026-12-02T12:00:00.000Z' }, asOf: '2026-12-02T12:00:00.000Z',
    })),
    account: await collectSection<{ accountId: string | null; region: string | null }>({ source: 'DevControl connected AWS account record' }, async () => ({
      state: 'available', data: { accountId: '123456789012', region: 'us-east-1' },
    })),
    inventoryScope: { kind: 'resource_inventory', connectedAccountId: '123456789012', discoveryRegion: 'us-east-1' },
  }));
});
afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

describe('the cost context and the cost summary', () => {
  it.each([
    ['not enabled', ERRORS.notEnabled, 'cost_explorer_not_enabled'],
    ['DataUnavailableException', ERRORS.dataUnavailable, 'cost_explorer_not_ready'],
    ['BillingViewHealthStatusException', ERRORS.billingViewHealth, 'cost_explorer_not_ready'],
  ])('%s, no estimate: unavailable with its own code; the summary carries costExplorerCode', async (_label, error, code) => {
    scenario(error);
    const costs = await costContext();
    expect(costs.costExplorer).toEqual({ state: 'unavailable', reason: NOT_READY_REASON, code });
    expect(costs.state).toBe('unavailable');
    expect(costs.data).toBeNull();
    expect(costs.monthState).toMatchObject({ state: 'unavailable', amount: null, amountUsable: false, reason: { code, text: `AWS Cost Explorer has no usable result (${NOT_READY_REASON})` } });

    const body = await costSummary();
    expect(body.data.costExplorerCode).toBe(code);
    expect(body.data.spend).toMatchObject({ state: 'unavailable', data: null });
    expect(body.data.monthStateReason).toEqual({ code, text: `AWS Cost Explorer has no usable result (${NOT_READY_REASON})` });
    expect(JSON.stringify(body)).not.toMatch(/not enabled for cost explorer|requested data is unavailable|HEALTHY/i);
  });

  it('not enabled with an inventory estimate: the estimate stands in, and the summary still carries costExplorerCode', async () => {
    scenario(ERRORS.notEnabled, PRICED);
    const costs = await costContext();
    expect(costs).toMatchObject({ provenance: 'estimated', costExplorer: { state: 'unavailable', reason: NOT_READY_REASON, code: 'cost_explorer_not_enabled' } });
    const body = await costSummary();
    expect(body.data.costExplorerCode).toBe('cost_explorer_not_enabled');
    expect(body.data.spend).toMatchObject({ provenance: 'estimated', data: { basis: 'estimated_monthly_run_rate', amount: 88 } });
    expect(body.data.monthStateReason).toMatchObject({ code: 'estimate_only' });
  });

  it.each([
    ['an SCP denial', ERRORS.scpDenial],
    ['the fail-safe (a reworded denial)', ERRORS.reworded],
    ['throttling (F6: today\'s text)', ERRORS.throttled],
  ])('%s keeps today\'s code and text, and the summary has no costExplorerCode', async (_label, error) => {
    scenario(error);
    const costs = await costContext();
    expect(costs.costExplorer).toEqual({ state: 'error', reason: 'the Cost Explorer request failed', code: 'cost_explorer_failed' });
    expect(costs.monthState).toMatchObject({ reason: { code: 'cost_explorer_failed' } });
    const body = await costSummary();
    expect(body.data).not.toHaveProperty('costExplorerCode');
    expect(Object.keys(body.data)).toEqual(['spend', 'monthOverMonth', 'monthStateReason']);
    expect(JSON.stringify(body)).not.toMatch(/not authorized|111122223333|Rate exceeded/);
  });

  it('a longer-range read keeps today\'s handling (F3): a DataUnavailableException on the 90-day trend is a failed comparison, not "not ready"', async () => {
    let calls = 0;
    ambientPool.query.mockImplementation(async (sql: string) => (/aws_resources/.test(sql) ? { rows: [] } : { rows: [ACCOUNT_ROW] }));
    mockCostExplorerSend.mockImplementation(async (command: { input: { Granularity?: string } }) => {
      calls++;
      if (command.input.Granularity === 'DAILY') throw ERRORS.dataUnavailable();
      return { ResultsByTime: [
        { TimePeriod: { Start: '2026-11-01', End: '2026-12-01' }, Groups: [{ Keys: ['AWS Lambda'], Metrics: { UnblendedCost: { Amount: '10', Unit: 'USD' } } }], Estimated: false },
        { TimePeriod: { Start: '2026-12-01', End: '2026-12-03' }, Groups: [{ Keys: ['AWS Lambda'], Metrics: { UnblendedCost: { Amount: '1', Unit: 'USD' } } }], Estimated: true },
      ] };
    });
    const costs = await costContext();
    expect(calls).toBeGreaterThan(1);
    expect(costs.costExplorer).toEqual({ state: 'available', reason: null, code: null });
    expect(costs.comparison).toMatchObject({ state: 'error', note: 'the Cost Explorer daily trend request failed' });
    expect((await costSummary()).data).not.toHaveProperty('costExplorerCode');
  });

  it('the AI context and its no-model reply say why, never the AWS message', async () => {
    scenario(ERRORS.notEnabled);
    const costs = await costContext();
    const chat = new AIChatService({ query: ambientPool.query } as unknown as Pool) as unknown as {
      formatCostSection: (c: unknown) => string;
      getFallbackResponse: (m: unknown, c: unknown) => string;
    };
    const section = chat.formatCostSection(costs);
    expect(section).toContain(`AWS Cost Explorer status: Not available (${NOT_READY_REASON})`);
    const reply = chat.getFallbackResponse([{ role: 'user', content: 'What is my AWS spend this month?' }], { costs });
    expect(reply).not.toMatch(/request failed/);
    expect(JSON.stringify([section, reply])).not.toMatch(/not enabled for cost explorer/i);
  });
});
