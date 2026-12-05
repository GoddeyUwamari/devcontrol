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
