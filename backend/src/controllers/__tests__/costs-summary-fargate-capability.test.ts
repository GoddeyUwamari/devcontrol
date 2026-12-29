/**
 * Fargate spend UI (review L-4, founder ruling 9): GET /api/platform/costs/summary tells the Costs page
 * whether the Fargate breakdown is available, without any Cost Explorer request of its own.
 *
 *   - flag on (exactly "true"): data.fargateSpendBreakdown === true;
 *   - flag off (unset, empty, "1", "TRUE", " true"): the key is absent, and the body is otherwise identical;
 *   - reading the flag adds no Cost Explorer request and no database query.
 * The cost context and its sections are stubs: no AWS, database or model call.
 */
const mockCostExplorerSend = jest.fn();
jest.mock('@aws-sdk/client-cost-explorer', () => ({
  ...jest.requireActual('@aws-sdk/client-cost-explorer'),
  CostExplorerClient: class {
    send = (...args: unknown[]) => mockCostExplorerSend(...args);
  },
}));
jest.mock('../../config/database', () => ({ pool: { query: jest.fn() } }));
jest.mock('../../services/cost-context-sections', () => ({
  spendSection: jest.fn(async () => ({ state: 'available', source: 'AWS Cost Explorer', provenance: 'actual', asOf: null, coverage: null, reason: null, data: { amount: 12.34 } })),
  monthOverMonthSection: jest.fn(async () => ({ state: 'unavailable', source: 'DevControl', provenance: 'derived', asOf: null, coverage: null, reason: 'placeholder', data: null })),
}));

import type { Pool } from 'pg';
import { StatsController } from '../stats.controller';
import { AIChatContextRepository } from '../../repositories/ai-chat-context.repository';
import { FARGATE_SPEND_BREAKDOWN_ENABLED_ENV } from '../../config/fargate-spend';
import awsCostService from '../../services/aws-cost.service';

const ORG = '00000000-0000-4000-8000-000000000001';
const query = jest.fn();

type Body = { success: boolean; data: Record<string, unknown> };
async function costSummary(): Promise<Body> {
  const json = jest.fn();
  await new StatsController({ query } as unknown as Pool).getCostSummary({ user: { organizationId: ORG } } as never, { json, status: jest.fn(() => ({ json })) } as never);
  return json.mock.calls[0][0];
}

beforeEach(() => {
  jest.clearAllMocks();
  delete process.env[FARGATE_SPEND_BREAKDOWN_ENABLED_ENV];
  jest.spyOn(AIChatContextRepository.prototype, 'gatherCostContext').mockResolvedValue({ costs: { monthState: { reason: null } } } as never);
});
afterAll(() => { delete process.env[FARGATE_SPEND_BREAKDOWN_ENABLED_ENV]; });

describe('GET /costs/summary: the Fargate breakdown capability bit (L-4)', () => {
  it('flag on: data.fargateSpendBreakdown is true', async () => {
    process.env[FARGATE_SPEND_BREAKDOWN_ENABLED_ENV] = 'true';
    const body = await costSummary();
    expect(body.success).toBe(true);
    expect(body.data.fargateSpendBreakdown).toBe(true);
  });

  it.each([[undefined], [''], ['1'], ['TRUE'], [' true'], ['false']])('flag %p: the key is absent', async (value) => {
    if (value !== undefined) process.env[FARGATE_SPEND_BREAKDOWN_ENABLED_ENV] = value;
    const body = await costSummary();
    expect(body.success).toBe(true);
    expect('fargateSpendBreakdown' in body.data).toBe(false);
  });

  it('flag off: the body is exactly the flag-on body without the key (nothing else changes)', async () => {
    const off = await costSummary();
    process.env[FARGATE_SPEND_BREAKDOWN_ENABLED_ENV] = 'true';
    const on = await costSummary();
    const { fargateSpendBreakdown, ...rest } = on.data;
    expect(fargateSpendBreakdown).toBe(true);
    expect(JSON.stringify({ ...on, data: rest })).toBe(JSON.stringify(off));
  });

  it('reading the capability makes no Cost Explorer request and no database query', async () => {
    process.env[FARGATE_SPEND_BREAKDOWN_ENABLED_ENV] = 'true';
    await costSummary();
    expect(mockCostExplorerSend).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
  });
});

// Rebase onto #417 (billing-scope-build.md §16): the summary carries two independent optional bits,
// fargateSpendBreakdown (this file) and billingScopePending (billing-scope review N-3 follow-up). Each is
// present only when true; with both on, both keys are there and nothing else changes.
describe('GET /costs/summary: fargateSpendBreakdown and billingScopePending together', () => {
  /** Live Cost Explorer spend whose billing-scope read is (or is not) still running: the pending lookup is stubbed. */
  function liveCosts(pending: boolean) {
    jest.spyOn(AIChatContextRepository.prototype, 'gatherCostContext').mockResolvedValue({
      costs: {
        state: 'available',
        costExplorer: { state: 'available', reason: null, code: null },
        scope: { kind: 'cost_explorer', connectedAccountId: null, linkedAccountFilter: 'none', consolidatedBilling: 'unknown', regions: 'all' },
        monthState: { reason: null },
      },
    } as never);
    return jest.spyOn(awsCostService, 'billingScopePending').mockResolvedValue(pending);
  }

  it('both on: both keys are present and true, after the existing fields; nothing else changes', async () => {
    liveCosts(false);
    const neither = await costSummary();
    expect('fargateSpendBreakdown' in neither.data).toBe(false);
    expect('billingScopePending' in neither.data).toBe(false);

    process.env[FARGATE_SPEND_BREAKDOWN_ENABLED_ENV] = 'true';
    const lookup = liveCosts(true);
    const both = await costSummary();
    expect(both.success).toBe(true);
    expect(both.data.fargateSpendBreakdown).toBe(true);
    expect(both.data.billingScopePending).toBe(true);
    expect(lookup).toHaveBeenCalledWith(ORG, 'unknown');
    expect(Object.keys(both.data)).toEqual([...Object.keys(neither.data), 'fargateSpendBreakdown', 'billingScopePending']);
    const { fargateSpendBreakdown, billingScopePending, ...rest } = both.data;
    expect(JSON.stringify({ ...both, data: rest })).toBe(JSON.stringify(neither));
    expect(mockCostExplorerSend).not.toHaveBeenCalled();
  });

  it.each([[false, false], [true, false], [false, true], [true, true]])(
    'fargate %p, pending %p: each key only when its bit is on; without them the body is byte-identical', async (fargate, pending) => {
      liveCosts(false);
      const baseline = await costSummary();
      if (fargate) process.env[FARGATE_SPEND_BREAKDOWN_ENABLED_ENV] = 'true';
      liveCosts(pending);
      const body = await costSummary();
      expect('fargateSpendBreakdown' in body.data).toBe(fargate);
      expect('billingScopePending' in body.data).toBe(pending);
      const { fargateSpendBreakdown: _f, billingScopePending: _p, ...rest } = body.data;
      expect(JSON.stringify({ ...body, data: rest })).toBe(JSON.stringify(baseline));
    });
});

// MA-D13 copy (founder ruling 4, 2026-12-25): the consolidated count's own date, for the Costs CSV.
describe('GET /costs/summary: billingScopeAsOf', () => {
  const AS_OF = '2026-12-07T08:00:00.000Z';
  function summaryWith(scope: Record<string, unknown>, bill: { accountCount: number; asOf: string } | null | Error) {
    jest.spyOn(AIChatContextRepository.prototype, 'gatherCostContext').mockResolvedValue({
      costs: {
        state: 'available', costExplorer: { state: 'available', reason: null, code: null }, monthState: { reason: null },
        scope: { kind: 'cost_explorer', connectedAccountId: null, linkedAccountFilter: 'none', regions: 'all', ...scope },
      },
    } as never);
    jest.spyOn(awsCostService, 'billingScopePending').mockResolvedValue(false);
    const lookup = jest.spyOn(awsCostService, 'currentConsolidatedBill');
    if (bill instanceof Error) lookup.mockRejectedValue(bill); else lookup.mockResolvedValue(bill);
    return lookup;
  }
  const payer = { consolidatedBilling: true, linkedAccountCount: 2 };

  it('a consolidated bill whose scope is current: when it was read, and no Cost Explorer request', async () => {
    summaryWith(payer, { accountCount: 3, asOf: AS_OF });
    expect((await costSummary()).data.billingScopeAsOf).toBe(AS_OF);
    expect(mockCostExplorerSend).not.toHaveBeenCalled();
  });

  it.each<[string, Record<string, unknown>, { accountCount: number; asOf: string } | null | Error]>([
    ['out of date or being read again', payer, null],
    ['a count that changed since', payer, { accountCount: 4, asOf: AS_OF }],
    ['a failed lookup', payer, new Error('x')],
    ['one account', { consolidatedBilling: false }, { accountCount: 3, asOf: AS_OF }],
    ['unknown', { consolidatedBilling: 'unknown' }, { accountCount: 3, asOf: AS_OF }],
  ])('absent: %s', async (_name, scope, bill) => {
    summaryWith(scope, bill);
    expect('billingScopeAsOf' in (await costSummary()).data).toBe(false);
  });
});
