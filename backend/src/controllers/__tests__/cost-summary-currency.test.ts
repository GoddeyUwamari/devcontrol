/**
 * Currency truth (FD-7) on GET /api/platform/costs/summary, from the Cost Explorer
 * response's own Unit: USD shows the amount as before; another currency, no unit,
 * or mixed units show the approved message, no amount, no $0 and no estimate.
 * Cost Explorer, STS and the database are stubs: no AWS or database call.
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
import * as database from '../../config/database';
import awsCostService from '../../services/aws-cost.service';
import { AIChatContextRepository } from '../../repositories/ai-chat-context.repository';
import { collectSection } from '../../services/ai-context-contract';
import { anyAmountNotUsd } from '../../services/cost-currency';
import { StatsController } from '../stats.controller';
import { ACCOUNT_ROW, ceLedgerResponse, type CeInput } from './dashboard-money-fixtures';

const MESSAGE = "Cost Explorer returned a currency that DevControl can't show here.";
const ORG = ACCOUNT_ROW.org_id;
const ambientPool = database.pool as unknown as { query: jest.Mock };
/** An inventory estimate exists, so a wrong fallback to it would show. */
const PRICED = [{ resource_type: 'ebs', region: 'us-east-1', status: 'in-use', metadata: { volume_type: 'gp2', size_gb: 880 }, stored_monthly_cost: '88.00', last_synced_at: null }];

/** The ledger with each group's unit replaced: (period start, group index) -> unit. */
function ledgerIn(unitOf: (start: string, index: number) => string | undefined): void {
  mockCostExplorerSend.mockImplementation(async ({ input }: { input: CeInput }) => {
    const response = ceLedgerResponse(input, '2026-12-14');
    return { ...response, ResultsByTime: response.ResultsByTime.map((r) => ({ ...r, Groups: r.Groups.map((g, i) => {
      const { Amount } = g.Metrics.UnblendedCost;
      const Unit = unitOf(r.TimePeriod.Start, i);
      return { ...g, Metrics: { UnblendedCost: Unit === undefined ? { Amount } : { Amount, Unit } } };
    }) })) };
  });
}

async function costSummary(): Promise<any> {
  const json = jest.fn();
  await new StatsController({ query: ambientPool.query } as unknown as Pool).getCostSummary({ user: { organizationId: ORG } } as never, { json, status: jest.fn(() => ({ json })) } as never);
  return json.mock.calls[0][0].data;
}

beforeEach(() => {
  jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'queueMicrotask'] });
  jest.setSystemTime(new Date('2026-12-15T18:00:00.000Z'));
  for (const m of ['log', 'error', 'warn'] as const) jest.spyOn(console, m).mockImplementation(() => {});
  for (const key of ['monthlyCostCache', 'monthlyCostInFlight', 'costTrendCache', 'costTrendInFlight', 'billingScopeCache', 'billingScopeFailures', 'billingScopeInFlight']) {
    ((awsCostService as unknown as Record<string, Map<string, unknown>>)[key]).clear();
  }
  mockCostExplorerSend.mockReset();
  ambientPool.query.mockReset();
  ambientPool.query.mockImplementation(async (sql: string) => (/aws_resources/.test(sql) ? { rows: PRICED } : { rows: [ACCOUNT_ROW] }));
  jest.spyOn(AIChatContextRepository.prototype, 'gatherInventoryBasis').mockImplementation(async () => ({
    discovery: await collectSection<{ completedAt: string }>({ source: 'x' }, async () => ({ state: 'available', data: { completedAt: '2026-12-15T12:00:00.000Z' }, asOf: '2026-12-15T12:00:00.000Z' })),
    account: await collectSection<{ accountId: string | null; region: string | null }>({ source: 'x' }, async () => ({ state: 'available', data: { accountId: ACCOUNT_ROW.account_id, region: 'us-east-1' } })),
    inventoryScope: { kind: 'resource_inventory', connectedAccountId: ACCOUNT_ROW.account_id, discoveryRegion: 'us-east-1' },
  }));
});
afterEach(async () => {
  await awsCostService.settleBillingScopeReads();
  jest.useRealTimers();
  jest.restoreAllMocks();
});

it('USD: the amount as before, and no trace of the currency rule in the summary or the trend', async () => {
  ledgerIn(() => 'USD');
  const data = await costSummary();
  // 14 days x (12.63 + 0.67)
  expect(data.spend.data).toMatchObject({ amount: 186.2, basis: 'billed_month_to_date', monthState: { state: 'month_to_date', amount: 186.2 } });
  expect(data.spend.data.topServices).toHaveLength(2);
  expect(JSON.stringify(data)).not.toMatch(/currency/i);
  expect(JSON.stringify(await awsCostService.fetchCostTrend(ORG, '30d'))).not.toMatch(/currency/i);
});

it.each<[string, (start: string, index: number) => string | undefined]>([
  ['EUR', () => 'EUR'],
  ['a missing unit', () => undefined],
  ['mixed units in the month', (_s, i) => (i === 1 ? 'EUR' : 'USD')],
  ['only the previous month not in USD', (s) => (s.startsWith('2026-11') ? 'EUR' : 'USD')],
])('%s: the message, no amount, no $0, no estimate', async (_label, unitOf) => {
  ledgerIn(unitOf);
  const { spend, monthStateReason } = await costSummary();
  expect(spend).toMatchObject({
    state: 'available', provenance: 'actual', reason: MESSAGE,
    data: { amount: null, basis: 'billed_month_to_date', topServices: null, previousMonth: null, monthState: { state: 'unavailable', amount: null, amountUsable: false, previousMonth: null, reason: { code: 'currency_not_usd', text: MESSAGE } } },
  });
  expect(monthStateReason).toEqual({ code: 'currency_not_usd', text: MESSAGE });
  // No figure of the read, or of the inventory estimate, is anywhere in the section.
  expect(JSON.stringify(spend)).not.toMatch(/186\.2|176\.82|9\.38|399|"amount":0|88/);
});

it('the trend marks only the days that are not in USD, in every range slice', async () => {
  ledgerIn((s) => (s === '2026-12-10' ? 'EUR' : 'USD'));
  for (const range of ['7d', '30d', '90d'] as const) {
    const points = await awsCostService.fetchCostTrend(ORG, range);
    expect(points.filter((p) => p.currencyNotUsd).map((p) => p.date)).toEqual(['2026-12-10']);
  }
});

it('anyAmountNotUsd: no groups is nothing to refuse; a group without the metric is not a currency answer', () => {
  expect(anyAmountNotUsd([])).toBe(false);
  expect(anyAmountNotUsd([{ Groups: [] }, {}])).toBe(false);
  expect(anyAmountNotUsd([{ Groups: [{ Metrics: {} }] }])).toBe(false);
  expect(anyAmountNotUsd([{ Groups: [{ Metrics: { UnblendedCost: { Unit: 'usd' } } }] }])).toBe(true);
});
