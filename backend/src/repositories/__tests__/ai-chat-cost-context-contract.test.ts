/**
 * The AI Assistant's cost-context contract: every cost figure the model sees
 * carries an explicit state, source, freshness, and scope, decided here --
 * never inferred by the model from a 0, an empty list, or a missing line.
 *
 *   - Cost Explorer success (including a real $0 or a net-negative total) is
 *     'actual' billing data, scoped to the connected role's billing scope:
 *     no linked-account filter, consolidation unknown, all regions.
 *   - Cost Explorer unavailable/failed falls back to the inventory estimate,
 *     which keeps its own inventory scope and coverage and never inherits
 *     Cost Explorer's.
 *   - Nothing at all is a null figure with state 'unavailable' or 'error' --
 *     never 0, never [], never "unchanged".
 *   - The month-over-month comparison has its own state and is never
 *     fabricated from the current figure.
 *
 * awsCostService is mocked (no real AWS call); aws_resources rows are real
 * Postgres, same pattern as ai-chat-context-provenance.test.ts. The connected
 * aws_accounts lookup is stubbed per test (getConnectedAccount) rather than
 * adding another test file that creates/drops the shared aws_accounts
 * fixture table; its own null-on-failure behavior is tested directly below.
 */
import { Pool } from 'pg';
import { AIChatContextRepository } from '../ai-chat-context.repository';
import awsCostService from '../../services/aws-cost.service';
import { AIChatService, ChatContext } from '../../services/ai-chat.service';
import systemIntelligenceService from '../../services/system-intelligence.service';
import { NLQueryExecutorService } from '../../services/nl-query-executor.service';
import type { NLQueryIntent } from '../../services/nl-query.service';
import { NOT_BROKEN, assumeRoleFailure, brokenConnectionError, noAccountError } from '../../__tests__/helpers/aws-connection-errors';

function dbConfig() {
  return {
    host: process.env.DB_HOST || 'localhost',
    port: parseInt(process.env.DB_PORT || '5432'),
    database: process.env.DB_NAME || 'platform_portal',
    user: process.env.DB_USER || 'postgres',
    password: process.env.DB_PASSWORD || 'postgres',
  };
}

const pool = new Pool(dbConfig());
const contextRepo = new AIChatContextRepository(pool);
const chatService = new AIChatService({} as Pool);
const createdOrgIds: string[] = [];

const ACCOUNT_ID = '111122223333';
const FETCHED_AT = '2026-09-24T09:30:00.000Z';

function uniqueSuffix(): string {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

async function insertOrg(): Promise<string> {
  const suffix = uniqueSuffix();
  const { rows } = await pool.query(
    `INSERT INTO organizations (name, slug, display_name, subscription_tier, subscription_status)
     VALUES ($1, $2, $3, 'starter', 'active') RETURNING id`,
    [`Cost Contract Org ${suffix}`, `cost-contract-org-${suffix}`, `Cost Contract Org ${suffix}`]
  );
  createdOrgIds.push(rows[0].id);
  return rows[0].id as string;
}

/**
 * A resource the shared pricing rule prices (placeholder-costs PR 1): a us-east-1 gp2 volume whose
 * list price is exactly `estimatedMonthlyCost` ($0.10/GB-month).
 */
async function insertResource(organizationId: string, estimatedMonthlyCost: number): Promise<void> {
  await pool.query(
    `INSERT INTO aws_resources (organization_id, resource_arn, resource_id, resource_type, region, status, estimated_monthly_cost, metadata)
     VALUES ($1, $2, $3, 'ebs', 'us-east-1', 'in-use', $4, $5)`,
    [organizationId, `arn:aws:ec2:us-east-1:${ACCOUNT_ID}:volume/vol-${uniqueSuffix()}`, `vol-${uniqueSuffix()}`, estimatedMonthlyCost,
      JSON.stringify({ volume_type: 'gp2', size_gb: estimatedMonthlyCost * 10 })]
  );
}

/** A legacy Resource Explorer row: an ECS service whose stored $9 is a flat placeholder (never a price). */
async function insertPlaceholder(organizationId: string): Promise<void> {
  await pool.query(
    `INSERT INTO aws_resources (organization_id, resource_arn, resource_id, resource_type, region, status, estimated_monthly_cost)
     VALUES ($1, $2, $3, 'ecs', 'us-east-1', 'active', 9)`,
    [organizationId, `arn:aws:ecs:us-east-1:${ACCOUNT_ID}:service/svc-${uniqueSuffix()}`, `svc-${uniqueSuffix()}`]
  );
}

/** Stubs the aws_accounts lookup as the section getConnectedAccount() returns: a row, or none connected. */
function stubConnectedAccount(account: { accountId: string | null; region: string | null } | null = { accountId: ACCOUNT_ID, region: 'us-east-1' }) {
  jest.spyOn(contextRepo as any, 'getConnectedAccount').mockResolvedValue(
    account
      ? { state: 'available', source: 'DevControl connected AWS account record', asOf: null, scope: null, coverage: null, reason: null, data: account }
      : { state: 'unavailable', source: 'DevControl connected AWS account record', asOf: null, scope: null, coverage: null, reason: 'no AWS account is connected', data: null }
  );
}

function mockCostExplorer(total: number, byService: Array<{ service: string; amount: number }>) {
  jest.spyOn(awsCostService, 'fetchMonthlyCosts').mockResolvedValue({
    total,
    byService,
    period: { start: '2026-09-01', end: '2026-09-25' },
    fetchedAt: FETCHED_AT,
  });
}

/**
 * A fixed UTC clock for this file: mid-month, so the finished-day windows
 * (day 1 through today minus 2, UTC) are non-empty whatever day the suite
 * runs. Only Date is faked -- the DB pool's timers stay real.
 */
const FIXED_NOW = new Date('2026-10-15T12:00:00.000Z');
beforeAll(() => {
  jest.useFakeTimers({ now: FIXED_NOW, doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'queueMicrotask', 'hrtime', 'performance'] });
});
afterAll(() => {
  jest.useRealTimers();
});

/**
 * Daily trend points in the same UTC terms computeMonthOverMonthComparison()
 * uses: every day of this month through today (including the provisional
 * days the comparison leaves out) and the previous month's matching days.
 * currentDays/previousDays are the finished-day windows' lengths.
 */
function dailyTrend(currentDaily: number, previousDaily: number | null) {
  const now = new Date();
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth();
  const day = now.getUTCDate();
  const finishedDay = day - 2;
  const lastMonth = month === 0 ? 11 : month - 1;
  const lastMonthYear = month === 0 ? year - 1 : year;
  const previousDays = Math.min(finishedDay, new Date(Date.UTC(year, month, 0)).getUTCDate());
  const iso = (y: number, m: number, d: number) => `${y}-${String(m + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  // byService carries the day's amount: the comparison sums the real net (PR B1), Σ byService.
  const point = (date: string, total: number) => ({
    date, total, compute: total, storage: 0, database: 0, network: 0, other: 0, byService: [{ service: 'AWS Lambda', amount: total }],
  });

  const points = [];
  if (previousDaily !== null) {
    for (let d = 1; d <= previousDays; d++) points.push(point(iso(lastMonthYear, lastMonth, d), previousDaily));
  }
  for (let d = 1; d <= day; d++) points.push(point(iso(year, month, d), currentDaily));
  return { points: points as any, currentDays: finishedDay, previousDays };
}

function format(context: ChatContext): string {
  return (chatService as any).formatContext(context);
}

afterAll(async () => {
  if (createdOrgIds.length > 0) {
    await pool.query('DELETE FROM aws_resources WHERE organization_id = ANY($1)', [createdOrgIds]);
    await pool.query('DELETE FROM organizations WHERE id = ANY($1)', [createdOrgIds]);
  }
  await pool.end();
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('Cost Explorer success', () => {
  it('is state "available", source "actual", with its own asOf, period, and top services intact', async () => {
    const orgId = await insertOrg();
    stubConnectedAccount();
    mockCostExplorer(300, [
      { service: 'AWS Lambda', amount: 20 },
      { service: 'Amazon Elastic Compute Cloud - Compute', amount: 250 },
      { service: 'Amazon Simple Storage Service', amount: 30 },
    ]);
    jest.spyOn(awsCostService, 'fetchCostTrend').mockResolvedValue([]);

    const { costs } = await contextRepo.gatherContext(orgId);

    expect(costs.state).toBe('available');
    expect(costs.provenance).toBe('actual');
    expect(costs.classification).toBe('billed');
    expect(costs.data!.current).toBe(300);
    expect(costs.asOf).toBe(FETCHED_AT);
    expect(costs.period).toEqual({ kind: 'range', start: '2026-09-01', endExclusive: '2026-09-25' });
    expect(costs.costExplorer).toEqual({ state: 'available', reason: null, code: null });
    expect(costs.data!.topSpenders!.map((s: { service: string }) => s.service)).toEqual([
      'Amazon Elastic Compute Cloud - Compute', 'Amazon Simple Storage Service', 'AWS Lambda',
    ]);
    expect(costs.data!.topSpenders![0].percentage).toBeCloseTo(83.33, 2);
  });

  it('scope is the connected role\'s billing scope: no linked-account filter, consolidation unknown, all regions', async () => {
    const orgId = await insertOrg();
    stubConnectedAccount();
    mockCostExplorer(300, [{ service: 'AWS Lambda', amount: 300 }]);
    jest.spyOn(awsCostService, 'fetchCostTrend').mockResolvedValue([]);

    const context = await contextRepo.gatherContext(orgId);

    expect(context.costs.scope).toEqual({
      kind: 'cost_explorer',
      connectedAccountId: ACCOUNT_ID,
      linkedAccountFilter: 'none',
      consolidatedBilling: 'unknown',
      regions: 'all',
    });

    const formatted = format(context);
    expect(formatted).toMatch(/Scope: the AWS Cost Explorer billing scope of the connected IAM role/);
    expect(formatted).toMatch(/Linked-account filter: none/);
    expect(formatted).toMatch(/Consolidated billing: unknown/);
    expect(formatted).toMatch(/Regions: all/);
    // Never asserts an account type that DevControl hasn't verified.
    expect(formatted).not.toMatch(/member account|single (AWS )?account|account-wide spend/i);
    expect(formatted).not.toMatch(/is a (management|payer) account/i);
  });

  it('a real $0 total stays $0.00, available and actual -- never replaced by an existing inventory estimate', async () => {
    const orgId = await insertOrg();
    await insertResource(orgId, 80);
    stubConnectedAccount();
    mockCostExplorer(0, []);
    jest.spyOn(awsCostService, 'fetchCostTrend').mockResolvedValue([]);

    const context = await contextRepo.gatherContext(orgId);

    expect(context.costs.state).toBe('available');
    expect(context.costs.provenance).toBe('actual');
    expect(context.costs.data!.current).toBe(0);
    expect(context.costs.data!.topSpenders).toEqual([]); // a real, empty breakdown -- not a stand-in for "unknown"
    const formatted = format(context);
    expect(formatted).toMatch(/Month-to-date spend: \$0\.00/);
    expect(formatted).toMatch(/Cost Explorer returned no billed service line items/);
    expect(formatted).not.toMatch(/\$80/);
  });

  it('a net-negative (credit) total stays actual data, and service shares of it are null rather than a fake percentage', async () => {
    const orgId = await insertOrg();
    stubConnectedAccount();
    mockCostExplorer(-12.34, [
      { service: 'Amazon Elastic Compute Cloud - Compute', amount: 7.66 },
      { service: 'Credits', amount: -20 },
    ]);
    jest.spyOn(awsCostService, 'fetchCostTrend').mockResolvedValue([]);

    const context = await contextRepo.gatherContext(orgId);

    expect(context.costs.state).toBe('available');
    expect(context.costs.provenance).toBe('actual');
    expect(context.costs.data!.current).toBe(-12.34);
    expect(context.costs.data!.topSpenders!.every((s: { percentage: number | null }) => s.percentage === null)).toBe(true);
    expect(format(context)).toMatch(/Month-to-date spend: -\$12\.34 \(net negative/);
  });

  it('a sub-dollar total keeps its cents rather than rounding to a "$0" that reads as no spend', async () => {
    const orgId = await insertOrg();
    stubConnectedAccount();
    mockCostExplorer(0.4, [{ service: 'Amazon Simple Storage Service', amount: 0.4 }]);
    jest.spyOn(awsCostService, 'fetchCostTrend').mockResolvedValue([]);

    const context = await contextRepo.gatherContext(orgId);

    expect(context.costs.data!.current).toBe(0.4);
    expect(format(context)).toMatch(/Month-to-date spend: \$0\.40/);
  });
});

describe('Cost Explorer failure', () => {
  it('a failed request with no estimate is state "error" with a null figure -- not 0, not [], not "none"', async () => {
    const orgId = await insertOrg();
    stubConnectedAccount();
    jest.spyOn(awsCostService, 'fetchMonthlyCosts').mockRejectedValue(new Error('ThrottlingException: Rate exceeded'));
    const trendSpy = jest.spyOn(awsCostService, 'fetchCostTrend').mockResolvedValue([]);
    // The System Intelligence score makes its own trailing-30-day trend read (F-13 as amended); it
    // is stubbed here, so every trend request left is the chat cost path's own.
    jest.spyOn(systemIntelligenceService, 'getSystemIntelligence').mockResolvedValue({ system_score: null } as never);

    const context = await contextRepo.gatherContext(orgId);

    expect(context.costs.state).toBe('error');
    expect(context.costs.provenance).toBeNull();
    expect(context.costs.data).toBeNull();
    expect(context.costs.costExplorer).toEqual({ state: 'error', reason: 'the Cost Explorer request failed', code: 'cost_explorer_failed' });
    expect(context.costs.data?.current ?? null).toBeNull();
    expect(context.costs.data?.topSpenders ?? null).toBeNull();
    expect(context.costs.scope).toBeNull();
    expect(context.costs.comparison.state).toBe('unavailable');
    expect(context.costs.comparison.previousWindowTotal).toBeNull();
    expect(context.costs.comparison.changePercent).toBeNull();
    // No month-over-month request of any range after the Cost Explorer failure (review fix round N-1:
    // a '30d' or any other range would be caught too).
    expect(trendSpy).not.toHaveBeenCalled();

    const formatted = format(context);
    expect(formatted).toMatch(/- Status: Could not be retrieved/);
    expect(formatted).toMatch(/AWS Cost Explorer status: Could not be retrieved/);
    expect(formatted).toMatch(/Spend: not available .*not a zero amount/);
    expect(formatted).not.toMatch(/\$0\.00/);
  });

  it('no connected AWS account is "unavailable" (nothing to query), distinct from a failed query', async () => {
    const orgId = await insertOrg();
    stubConnectedAccount(null);
    jest.spyOn(awsCostService, 'fetchMonthlyCosts').mockRejectedValue(noAccountError());
    jest.spyOn(awsCostService, 'fetchCostTrend').mockResolvedValue([]);

    const context = await contextRepo.gatherContext(orgId);

    expect(context.costs.state).toBe('unavailable');
    expect(context.costs.costExplorer).toEqual({ state: 'unavailable', reason: 'no connected AWS account', code: 'not_connected' });
    expect(context.costs.data?.current ?? null).toBeNull();
  });

  it('PR-P2b T14: a broken connection is "error" with that reason, never "no connected AWS account"', async () => {
    const orgId = await insertOrg();
    stubConnectedAccount(null);
    jest.spyOn(awsCostService, 'fetchMonthlyCosts').mockRejectedValue(brokenConnectionError(orgId));
    jest.spyOn(awsCostService, 'fetchCostTrend').mockResolvedValue([]);
    const context = await contextRepo.gatherContext(orgId);
    expect(context.costs.costExplorer).toEqual({ state: 'error', reason: "DevControl couldn't use its role in your AWS account", code: 'cost_explorer_failed' });
  });

  it.each(NOT_BROKEN)('PR-P2b: %s is a failed read, never about the connection', async (_label, _code, fields) => {
    const orgId = await insertOrg();
    stubConnectedAccount(null);
    jest.spyOn(awsCostService, 'fetchMonthlyCosts').mockRejectedValue(assumeRoleFailure(fields, orgId));
    jest.spyOn(awsCostService, 'fetchCostTrend').mockResolvedValue([]);
    const { costExplorer } = (await contextRepo.gatherContext(orgId)).costs;
    expect(costExplorer).toMatchObject({ state: 'error', code: 'cost_explorer_failed' });
    expect(costExplorer.reason).not.toMatch(/connected|couldn't use its role/);
  });

  it('a failed estimate query is "error", not an unavailable-looking empty result', async () => {
    const throwingPool = { query: jest.fn().mockRejectedValue(new Error('connection terminated')) } as unknown as Pool;
    const repo = new AIChatContextRepository(throwingPool);
    jest.spyOn(awsCostService, 'fetchMonthlyCosts').mockRejectedValue(noAccountError());

    const costs: ChatContext['costs'] = await repo.collectCosts(
      'org-id', null, null, { kind: 'resource_inventory', connectedAccountId: null, discoveryRegion: null }
    );

    expect(costs.costExplorer.state).toBe('unavailable');
    expect(costs.state).toBe('error');
    expect(costs.data?.current ?? null).toBeNull();
  });
});

describe('Inventory estimate fallback', () => {
  it('is explicitly "estimated", keeps inventory scope (not Cost Explorer scope), and records why Cost Explorer was not used', async () => {
    const orgId = await insertOrg();
    await insertResource(orgId, 40);
    await insertResource(orgId, 2.5);
    stubConnectedAccount();
    jest.spyOn(awsCostService, 'fetchMonthlyCosts').mockRejectedValue(new Error('AccessDeniedException'));
    jest.spyOn(awsCostService, 'fetchCostTrend').mockResolvedValue([]);

    const context = await contextRepo.gatherContext(orgId);

    expect(context.costs.state).toBe('available');
    expect(context.costs.provenance).toBe('estimated');
    expect(context.costs.classification).toBe('estimated');
    expect(context.costs.data!.current).toBe(42.5);
    expect(context.costs.period).toEqual({ kind: 'point_in_time' });
    expect(context.costs.data?.topSpenders ?? null).toBeNull();
    expect(context.costs.costExplorer.state).toBe('error');
    expect(context.costs.data!.estimateCoverage).toEqual({ pricedResources: 2, totalResources: 2, excludedResources: 0, pricedLambdaResources: 0 });
    expect(context.costs.scope).toEqual({ kind: 'resource_inventory', connectedAccountId: ACCOUNT_ID, discoveryRegion: 'us-east-1' });
    expect(context.costs.scope).not.toHaveProperty('regions');
    expect(context.costs.scope).not.toHaveProperty('linkedAccountFilter');
    expect(context.costs.comparison.state).toBe('unavailable');

    const formatted = format(context);
    expect(formatted).toMatch(/Source: DevControl inventory estimate .*NOT AWS billing data/);
    expect(formatted).toMatch(/Scope: AWS resources DevControl discovered under the connected IAM role/);
    expect(formatted).toMatch(/Regions: us-east-1 only/);
    expect(formatted).toMatch(/Estimated monthly cost of priced resources: \$42\.50/);
    expect(formatted).toContain('Coverage: Estimated from 2 of 2 priced');
    expect(formatted).not.toMatch(/- month_to_date_spend:/);
    expect(formatted).not.toMatch(/scope\.kind: cost_explorer/);
  });

  it('an unpriced resource (a flat placeholder) makes the estimate "partial" with K of N, and is never summed', async () => {
    const orgId = await insertOrg();
    await insertResource(orgId, 40);
    await insertPlaceholder(orgId);
    stubConnectedAccount();
    jest.spyOn(awsCostService, 'fetchMonthlyCosts').mockRejectedValue(noAccountError());
    jest.spyOn(awsCostService, 'fetchCostTrend').mockResolvedValue([]);

    const context = await contextRepo.gatherContext(orgId);

    expect(context.costs.state).toBe('partial');
    expect(context.costs.data!.estimateCoverage).toEqual({ pricedResources: 1, totalResources: 2, excludedResources: 0, pricedLambdaResources: 0 });
    expect(context.costs.data!.current).toBe(40);
    expect(context.costs.reason).toBe('Estimated from 1 of 2 priced; the other 1 have no price and are not included');
    expect(format(context)).toContain('Coverage: Estimated from 1 of 2 priced; the other 1 have no price -- not $0, and not included');
    expect(format(context)).not.toMatch(/\$49/);
  });
});

/**
 * Placeholder-costs PR 2 (PR 1 review RC-N1): a priced us-east-1 x86_64 Lambda row read through
 * the repository's real database path. Its usage (1,000,000 invocations, 100 ms, 128 MB) prices
 * at $0.41 before the free tier; the stored 999 is never the amount.
 */
async function insertPricedLambda(organizationId: string): Promise<void> {
  await pool.query(
    `INSERT INTO aws_resources (organization_id, resource_arn, resource_id, resource_type, region, status, estimated_monthly_cost, metadata)
     VALUES ($1, $2, $3, 'lambda', 'us-east-1', 'active', 999, $4)`,
    [organizationId, `arn:aws:lambda:us-east-1:${ACCOUNT_ID}:function:fn-${uniqueSuffix()}`, `fn-${uniqueSuffix()}`,
      JSON.stringify({ architecture: 'x86_64', cost_basis: 'usage_based: CloudWatch 30-day usage', usage_state: 'normal_usage', invocations_30d: 1000000, avg_duration_ms: 100, memory: 128 })]
  );
}

describe('Inventory estimate fallback with a priced Lambda (PR 1 review RC-N1)', () => {
  it('counts the Lambda figure (pricedLambdaResources 1) and the Source/Basis lines say "Lambda before free tier"', async () => {
    const orgId = await insertOrg();
    await insertResource(orgId, 40);
    await insertPricedLambda(orgId);
    stubConnectedAccount();
    jest.spyOn(awsCostService, 'fetchMonthlyCosts').mockRejectedValue(new Error('AccessDeniedException'));
    jest.spyOn(awsCostService, 'fetchCostTrend').mockResolvedValue([]);

    const context = await contextRepo.gatherContext(orgId);

    expect(context.costs.state).toBe('available');
    expect(context.costs.data!.estimateCoverage).toEqual({ pricedResources: 2, totalResources: 2, excludedResources: 0, pricedLambdaResources: 1 });
    expect(context.costs.data!.current).toBeCloseTo(40.41, 2);
    const formatted = format(context);
    expect(formatted).toContain('us-east-1 list-price estimates; Lambda before free tier');
    expect(formatted).toMatch(/Estimated monthly cost of priced resources: \$40\.41/);
    expect(formatted).not.toMatch(/\$999|\$1,039/);
  });
});

/**
 * Placeholder-costs PR 2 review N-7: a lone priced Lambda under half a cent. 10,000 invocations at
 * 100 ms and 128 MB price at about $0.0041/month before the free tier; the repository rounds the
 * total to cents (0), and the command palette's run-rate answer still never reads "$0.00/month".
 */
describe('Inventory estimate fallback: a lone sub-cent Lambda (PR 2 review N-7)', () => {
  it('the palette run-rate reads "<$0.01/month" with "Lambda before free tier", never "$0.00/month"', async () => {
    const orgId = await insertOrg();
    await pool.query(
      `INSERT INTO aws_resources (organization_id, resource_arn, resource_id, resource_type, region, status, estimated_monthly_cost, metadata)
       VALUES ($1, $2, $3, 'lambda', 'us-east-1', 'active', 999, $4)`,
      [orgId, `arn:aws:lambda:us-east-1:${ACCOUNT_ID}:function:fn-${uniqueSuffix()}`, `fn-${uniqueSuffix()}`,
        JSON.stringify({ architecture: 'x86_64', cost_basis: 'usage_based: CloudWatch 30-day usage', usage_state: 'normal_usage', invocations_30d: 10000, avg_duration_ms: 100, memory: 128 })]
    );
    stubConnectedAccount();
    jest.spyOn(awsCostService, 'fetchMonthlyCosts').mockRejectedValue(new Error('AccessDeniedException'));
    jest.spyOn(awsCostService, 'fetchCostTrend').mockResolvedValue([]);

    const { costs } = await contextRepo.gatherCostContext(orgId);
    expect(costs.data!.current).toBe(0);
    expect(costs.data!.estimateCoverage).toEqual({ pricedResources: 1, totalResources: 1, excludedResources: 0, pricedLambdaResources: 1 });

    const intent = { target: 'costs', action: 'filter', explanation: 'x', confidence: 'high', period: 'none' } as unknown as NLQueryIntent;
    const result = await new NLQueryExecutorService(pool).execute(intent, orgId);
    expect(result.data.outcome).toBe('answered');
    expect(result.data.summary).toContain('Inventory-derived estimated monthly run-rate: approximately <$0.01/month -- DevControl us-east-1 list-price estimates; Lambda before free tier for the discovered resources it can price, not AWS billed spend.');
    expect(result.data.summary).not.toMatch(/\$0\.00|\$999/);
  });
});

describe('Inventory estimate fallback: nothing priced (placeholder-costs F-5)', () => {
  it('only flat placeholders: no estimate at all -- "unavailable" with a null figure, never $0.00 or $18', async () => {
    const orgId = await insertOrg();
    await insertPlaceholder(orgId);
    await insertPlaceholder(orgId);
    stubConnectedAccount();
    jest.spyOn(awsCostService, 'fetchMonthlyCosts').mockRejectedValue(new Error('AccessDeniedException'));
    jest.spyOn(awsCostService, 'fetchCostTrend').mockResolvedValue([]);

    const context = await contextRepo.gatherContext(orgId);

    expect(context.costs.provenance).toBeNull();
    expect(context.costs.data).toBeNull();
    expect(context.costs.state).toBe('error'); // Cost Explorer failed; no estimate to fall back on
    const formatted = format(context);
    expect(formatted).toContain('Spend: not available (no Cost Explorer result and no inventory estimate)');
    expect(formatted).not.toMatch(/\$0\.00|\$18|\$9\b/);
  });
});

describe('Month-over-month comparison', () => {
  it('both windows available: deterministic totals, change, and percentage', async () => {
    const orgId = await insertOrg();
    stubConnectedAccount();
    mockCostExplorer(500, [{ service: 'AWS Lambda', amount: 500 }]);
    const trend = dailyTrend(10, 5);
    jest.spyOn(awsCostService, 'fetchCostTrend').mockResolvedValue(trend.points);

    const { costs } = await contextRepo.gatherContext(orgId);
    const current = 10 * trend.currentDays;
    const previous = 5 * trend.previousDays;

    expect(costs.comparison.state).toBe('available');
    expect(costs.comparison.currentWindowTotal).toBe(current);
    expect(costs.comparison.previousWindowTotal).toBe(previous);
    expect(costs.comparison.changeAmount).toBe(current - previous);
    expect(costs.comparison.changePercent).toBe(Math.round(((current - previous) / previous) * 1000) / 10);
    expect(costs.comparison.coverage).toEqual({
      currentDays: trend.currentDays, previousDays: trend.previousDays,
      expectedCurrentDays: trend.currentDays, expectedPreviousDays: trend.previousDays,
    });
  });

  it('previous window missing: no previous figure, no change, no percentage -- never "same as current"', async () => {
    const orgId = await insertOrg();
    stubConnectedAccount();
    mockCostExplorer(500, [{ service: 'AWS Lambda', amount: 500 }]);
    jest.spyOn(awsCostService, 'fetchCostTrend').mockResolvedValue(dailyTrend(10, null).points);

    const context = await contextRepo.gatherContext(orgId);
    const { comparison } = context.costs;

    expect(comparison.state).toBe('unavailable');
    expect(comparison.previousWindowTotal).toBeNull();
    expect(comparison.currentWindowTotal).toBeNull();
    expect(comparison.changeAmount).toBeNull();
    expect(comparison.changePercent).toBeNull();
    expect(comparison.previousWindowTotal).not.toBe(context.costs.data!.current);

    const formatted = format(context);
    expect(formatted).toMatch(/Previous period: not available -- do not assume spend was unchanged/);
    expect(formatted).not.toMatch(/previous_window:/);
    expect(formatted).not.toMatch(/- Change: /);
  });

  it('a failed trend request makes the comparison "error" while the current figure stays available', async () => {
    const orgId = await insertOrg();
    stubConnectedAccount();
    mockCostExplorer(500, [{ service: 'AWS Lambda', amount: 500 }]);
    jest.spyOn(awsCostService, 'fetchCostTrend').mockRejectedValue(new Error('ThrottlingException'));

    const { costs } = await contextRepo.gatherContext(orgId);

    expect(costs.state).toBe('available');
    expect(costs.data!.current).toBe(500);
    expect(costs.comparison.state).toBe('error');
    expect(costs.comparison.previousWindowTotal).toBeNull();
    expect(costs.comparison.changePercent).toBeNull();
  });

  it('a previous window that really totals $0 is a real comparison whose percentage is undefined (null), not 0', async () => {
    const orgId = await insertOrg();
    stubConnectedAccount();
    mockCostExplorer(500, [{ service: 'AWS Lambda', amount: 500 }]);
    const trend = dailyTrend(10, 0);
    jest.spyOn(awsCostService, 'fetchCostTrend').mockResolvedValue(trend.points);

    const context = await contextRepo.gatherContext(orgId);

    expect(context.costs.comparison.state).toBe('available');
    expect(context.costs.comparison.previousWindowTotal).toBe(0);
    expect(context.costs.comparison.changeAmount).toBe(10 * trend.currentDays);
    expect(context.costs.comparison.changePercent).toBeNull();
    expect(format(context)).toMatch(/percentage undefined: previous window total is \$0\.00/);
  });
});

describe('Inventory scope', () => {
  it('context.inventoryScope states the connected account and the single discovery region, separately from cost scope', async () => {
    const orgId = await insertOrg();
    stubConnectedAccount({ accountId: ACCOUNT_ID, region: 'eu-west-1' });
    mockCostExplorer(10, [{ service: 'AWS Lambda', amount: 10 }]);
    jest.spyOn(awsCostService, 'fetchCostTrend').mockResolvedValue([]);

    const context = await contextRepo.gatherContext(orgId);

    expect(context.inventoryScope).toEqual({ kind: 'resource_inventory', connectedAccountId: ACCOUNT_ID, discoveryRegion: 'eu-west-1' });
    const formatted = format(context);
    expect(formatted).toMatch(/Regions: all/); // cost
    expect(formatted).toMatch(/Regions: eu-west-1 only/); // inventory
  });

  it('a null stored region is the us-east-1 that discovery itself falls back to (AWSClientFactory.createClients)', async () => {
    const orgId = await insertOrg();
    stubConnectedAccount({ accountId: ACCOUNT_ID, region: null });
    jest.spyOn(awsCostService, 'fetchMonthlyCosts').mockRejectedValue(noAccountError());
    jest.spyOn(awsCostService, 'fetchCostTrend').mockResolvedValue([]);

    const context = await contextRepo.gatherContext(orgId);

    expect(context.inventoryScope.discoveryRegion).toBe('us-east-1');
  });

  it('no connected account (or a failed lookup) is an unknown scope -- never a guessed account ID or region', async () => {
    const throwingPool = { query: jest.fn().mockRejectedValue(new Error('relation "aws_accounts" does not exist')) } as unknown as Pool;
    const repo = new AIChatContextRepository(throwingPool);

    // A failed lookup is 'error' -- distinguishable from "no account connected" -- and carries no guessed row.
    await expect((repo as any).getConnectedAccount('org-id')).resolves.toMatchObject({ state: 'error', data: null });

    const orgId = await insertOrg();
    stubConnectedAccount(null);
    jest.spyOn(awsCostService, 'fetchMonthlyCosts').mockRejectedValue(noAccountError());
    jest.spyOn(awsCostService, 'fetchCostTrend').mockResolvedValue([]);
    const context = await contextRepo.gatherContext(orgId);

    expect(context.inventoryScope).toEqual({ kind: 'resource_inventory', connectedAccountId: null, discoveryRegion: null });
    expect(format(context)).toMatch(/Connected AWS account: unknown/);
  });
});

/**
 * A full-coverage daily trend whose windows sum to exactly the given totals:
 * the whole amount on each window's first day, $0 on the rest (a $0 day is
 * still a day of data, so coverage stays complete).
 */
function trendWithTotals(currentTotal: number, previousTotal: number) {
  const { points } = dailyTrend(0, 0);
  const now = new Date();
  const currentPrefix = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}-`;
  const firstCurrent = points.find((p: any) => p.date.startsWith(currentPrefix));
  const firstPrevious = points.find((p: any) => !p.date.startsWith(currentPrefix));
  firstCurrent.total = currentTotal;
  firstCurrent.byService = [{ service: 'AWS Lambda', amount: currentTotal }];
  firstPrevious.total = previousTotal;
  firstPrevious.byService = [{ service: 'AWS Lambda', amount: previousTotal }];
  return points;
}

function compare(currentTotal: number, previousTotal: number) {
  return (contextRepo as any).computeMonthOverMonthComparison(trendWithTotals(currentTotal, previousTotal));
}

describe('Comparison arithmetic is done on the displayed cents', () => {
  it('$14.83 vs $14.33 is a $0.50 change, even when the unrounded sums differ by $0.508', () => {
    // Production 2026-09-25: sums like these produced "$14.83 vs $14.33, +$0.51".
    const comparison = compare(14.834, 14.326);

    expect(comparison.currentWindowTotal).toBe(14.83);
    expect(comparison.previousWindowTotal).toBe(14.33);
    expect(comparison.changeAmount).toBe(0.5);
    expect(comparison.changePercent).toBe(3.5); // 50 / 1433 cents
  });

  it('the change always equals the difference of the two displayed totals', () => {
    for (const [current, previous] of [[15.074, 14.326], [0.3, 0.1], [100.005, 99.994], [7.777, 3.333]]) {
      const comparison = compare(current, previous);
      expect(Math.round(comparison.changeAmount * 100))
        .toBe(Math.round(comparison.currentWindowTotal * 100) - Math.round(comparison.previousWindowTotal * 100));
    }
  });

  it('a zero difference is $0.00 and 0% -- a real, measured "unchanged"', () => {
    const comparison = compare(12.34, 12.34);

    expect(comparison.changeAmount).toBe(0);
    expect(comparison.changePercent).toBe(0);
  });

  it('a decrease keeps its negative sign and cents', () => {
    const comparison = compare(9.99, 12.5);

    expect(comparison.changeAmount).toBe(-2.51);
    expect(comparison.changePercent).toBe(-20.1);
    const formatted = (chatService as any).formatComparisonSection(comparison);
    expect(formatted).toMatch(/- Change: -\$2\.51 \(-20\.1%\)/);
  });

  it('sub-dollar windows keep their cents rather than rounding to $0', () => {
    const comparison = compare(0.07, 0.03);

    expect(comparison.currentWindowTotal).toBe(0.07);
    expect(comparison.previousWindowTotal).toBe(0.03);
    expect(comparison.changeAmount).toBe(0.04);
    expect(comparison.changePercent).toBe(133.3);
  });

  it('a previous window that displays as $0.00 has no percentage, even if its unrounded sum is a fraction of a cent', () => {
    const comparison = compare(0.42, 0.004);

    expect(comparison.previousWindowTotal).toBe(0);
    expect(comparison.changeAmount).toBe(0.42);
    expect(comparison.changePercent).toBeNull();
  });

  it('a net-negative previous window gets no percentage rather than a sign-flipped one', () => {
    const comparison = compare(5, -1);

    expect(comparison.changeAmount).toBe(6);
    expect(comparison.changePercent).toBeNull();
  });
});

describe('Comparison partial-day semantics', () => {
  it('ends the current window at the last finished day (today minus 2, UTC), so no provisional day is compared', () => {
    const comparison = compare(14.83, 14.33);

    expect(comparison.currentWindow).toEqual({ start: '2026-10-01', end: '2026-10-13' });
    expect(comparison.previousWindow).toEqual({ start: '2026-09-01', end: '2026-09-13' });
    expect(comparison.finishedThrough).toBe('2026-10-13');
    expect(comparison.currentWindowIncludesToday).toBe(false);
    expect((chatService as any).formatComparisonSection(comparison)).not.toMatch(/Partial day/);
  });

  it('before any day of this month has finished (Oct 2), the model is told there is no comparison and why -- never a percentage', () => {
    jest.setSystemTime(new Date('2026-10-02T12:00:00.000Z'));
    try {
      const point = (date: string, total: number) => ({ date, total, compute: total, storage: 0, database: 0, network: 0, other: 0, byService: [{ service: 'AWS Lambda', amount: total }] });
      const comparison = (contextRepo as any).computeMonthOverMonthComparison([
        point('2026-09-01', 14.33), point('2026-09-02', 14.33), point('2026-10-01', 0.19), point('2026-10-02', 0.01),
      ]);
      expect(comparison).toMatchObject({ state: 'unavailable', currentWindow: null, changePercent: null, finishedThrough: '2026-09-30' });
      const formatted = (chatService as any).formatComparisonSection(comparison);
      expect(formatted).toMatch(/Note: no day of this month has finished reporting in AWS Cost Explorer yet/);
      expect(formatted).toMatch(/Previous period: not available/);
      expect(formatted).not.toMatch(/- Change: /);
    } finally {
      jest.setSystemTime(FIXED_NOW);
    }
  });

  it('a comparison with no windows makes no partial-day claim', () => {
    const comparison = (contextRepo as any).computeMonthOverMonthComparison([]);

    expect(comparison.state).toBe('unavailable');
    expect((chatService as any).formatComparisonSection(comparison)).not.toMatch(/partial_day/);
  });
});

describe('DORA context labeling', () => {
  it('lead time and time to restore are passed as "Not tracked" with the reason, never as a number the model could restate', async () => {
    jest.spyOn((contextRepo as any).doraMetricsService, 'getComprehensiveMetrics').mockResolvedValue({
      deploymentFrequency: { tracked: true, value: 3.8, unit: 'per day', description: '114 successful deployments in 30 days' },
      leadTime: { tracked: false, reason: 'no change timestamp is recorded' },
      changeFailureRate: { tracked: true, value: 1.7, unit: 'percentage', description: '2 failed out of 116 finished deployments' },
      mttr: { tracked: false, reason: 'no incident records are collected' },
      deployments: { successful: 114, failed: 2, finished: 116 },
    });

    const dora = await (contextRepo as any).getDORAMetrics('org-id');

    expect(dora.state).toBe('available');
    expect(dora.data).toEqual({
      deploymentFrequency: '114 successful deployments in 30 days',
      changeFailureRate: '1.7% (2 failed out of 116 finished deployments)',
      leadTime: 'Not tracked (no change timestamp is recorded)',
      mttr: 'Not tracked (no incident records are collected)',
    });
    expect(`${dora.data.leadTime} ${dora.data.mttr}`).not.toMatch(/\d/);
  });
});

describe('Comparison provenance: asOf and basis', () => {
  it('carries when its daily trend was fetched, and states its basis (daily net amounts after credits and refunds, nothing floored)', async () => {
    const orgId = await insertOrg();
    stubConnectedAccount();
    mockCostExplorer(500, [{ service: 'AWS Lambda', amount: 500 }]);
    jest.spyOn(awsCostService, 'fetchCostTrend').mockResolvedValue(dailyTrend(10, 5).points);
    const fetchedAt = jest.spyOn(awsCostService, 'getCostTrendFetchedAt').mockResolvedValue('2026-09-25T15:17:36.123Z');

    const context = await contextRepo.gatherContext(orgId);
    const { comparison } = context.costs;

    expect(fetchedAt).toHaveBeenCalledWith(orgId, '90d');
    expect(comparison.asOf).toBe('2026-09-25T15:17:36.123Z');
    expect(comparison.basis).toMatch(/daily net amounts across all services, after credits and refunds, with nothing floored at zero/);
    const section = (chatService as any).formatComparisonSection(comparison);
    expect(section).toMatch(/- As of: 2026-09-25T15:17:36\.123Z/);
    expect(section).toMatch(/- Basis: sum of AWS Cost Explorer daily net amounts across all services/);
    // The calculation itself is unchanged -- only its provenance is new.
    expect(comparison.changeAmount).toBe(10 * dailyTrend(10, 5).currentDays - 5 * dailyTrend(10, 5).previousDays);
  });

  it('an unknown fetch time is null and stated as "unknown", never a guessed timestamp', () => {
    const comparison = compare(14.83, 14.33);

    expect(comparison.asOf).toBeNull();
    expect((chatService as any).formatComparisonSection(comparison)).toMatch(/- As of: unknown/);
  });

  it('a failed or impossible comparison still states its basis and claims no freshness', async () => {
    const orgId = await insertOrg();
    stubConnectedAccount();
    mockCostExplorer(500, [{ service: 'AWS Lambda', amount: 500 }]);
    jest.spyOn(awsCostService, 'fetchCostTrend').mockRejectedValue(new Error('ThrottlingException'));

    const { comparison } = (await contextRepo.gatherContext(orgId)).costs;

    expect(comparison).toMatchObject({ state: 'error', asOf: null, currentWindowTotal: null, previousWindowTotal: null, changeAmount: null, changePercent: null });
    expect(comparison.basis).toBe(dailyBasis());
  });
});

function dailyBasis() {
  return 'sum of AWS Cost Explorer daily net amounts across all services, after credits and refunds, with nothing floored at zero, so a window total can be negative; window totals cover finished days only and can differ from month-to-date spend';
}

describe('Credits: month-to-date spend vs the comparison window total', () => {
  it('when credits make them differ, both figures stay as calculated and are never presented as the same total', async () => {
    const orgId = await insertOrg();
    stubConnectedAccount();
    // Cost Explorer's month-to-date total nets a $5 credit: $15 charges - $5 = $10.
    mockCostExplorer(10, [
      { service: 'Amazon Elastic Compute Cloud - Compute', amount: 15 },
      { service: 'Credits', amount: -5 },
    ]);
    // The finished days of the daily trend sum to $15 (the month-to-date figure
    // also covers days the comparison leaves out), so the two figures differ.
    jest.spyOn(awsCostService, 'fetchCostTrend').mockResolvedValue(trendWithTotals(15, 12));

    const context = await contextRepo.gatherContext(orgId);

    // The existing calculations are unchanged: two different, correctly-sourced figures.
    expect(context.costs.data!.current).toBe(10);
    expect(context.costs.comparison.currentWindowTotal).toBe(15);
    expect(context.costs.comparison.changeAmount).toBe(3);

    const formatted = format(context);
    expect(formatted).toMatch(/- Month-to-date spend: \$10\.00 \(observed spend for the period above/);
    expect(formatted).toMatch(/- Current window: .* total \$15\.00/);
    expect(formatted).toMatch(/- Basis: .*after credits and refunds, with nothing floored at zero, so a window total can be negative; window totals cover finished days only and can differ from month-to-date spend/);
    expect(formatted).toMatch(/- Not the same total as month-to-date spend: this window's total \(\$15\.00\) and the month-to-date spend above \(\$10\.00\) are calculated differently \(see Basis\) -- present them as two different figures, never as the same total/);
  });

  it('when the two agree, no difference is claimed', () => {
    const section = (chatService as any).formatComparisonSection(compare(14.83, 14.33), 14.83);

    expect(section).not.toMatch(/Not the same total/);
  });

  it('with no actual month-to-date figure (estimate or unavailable), no comparison against it is made', async () => {
    const orgId = await insertOrg();
    stubConnectedAccount();
    jest.spyOn(awsCostService, 'fetchMonthlyCosts').mockRejectedValue(new Error('ThrottlingException'));
    jest.spyOn(console, 'error').mockImplementation(() => undefined);

    const formatted = format(await contextRepo.gatherContext(orgId));

    expect(formatted).not.toMatch(/Not the same total/);
  });
});
