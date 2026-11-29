/**
 * Ask AI executor (nl-query-executor.service.ts) with a recording fake pool
 * and a mocked cost context: SQL placeholders vs bindings, outcome states
 * (answered / no_results / unavailable / not_supported / error), and cost
 * provenance. The live-DB counterpart (nl-query-executor.live.test.ts)
 * proves the SQL runs against the real schema and stays tenant-scoped.
 */
const mockGatherCostContext = jest.fn();
jest.mock('../../repositories/ai-chat-context.repository', () => ({
  AIChatContextRepository: jest.fn().mockImplementation(() => ({ gatherCostContext: mockGatherCostContext })),
}));

import { Pool } from 'pg';
import { NLQueryExecutorService, costFilterExcludedText, runRateFigureText } from '../nl-query-executor.service';
import type { NLQueryIntent } from '../nl-query.service';

const ORG = '11111111-1111-4111-8111-111111111111';

const intent = (target: string, filters?: Record<string, unknown>): NLQueryIntent =>
  ({ target, action: 'filter', filters, explanation: 'MODEL-WRITTEN TEXT', confidence: 'high', period: 'none' } as unknown as NLQueryIntent);

type Responder = (sql: string, params: unknown[]) => { rows: any[] } | Error;

function fakePool(respond: Responder) {
  const calls: Array<{ sql: string; params: unknown[] }> = [];
  const query = jest.fn(async (sql: string, params: unknown[] = []) => {
    calls.push({ sql, params });
    const r = respond(sql, params);
    if (r instanceof Error) throw r;
    return r;
  });
  return { pool: { query } as unknown as Pool, calls };
}

/** Every $n in the SQL is bound, and every bound value is referenced. */
function expectPlaceholdersMatchBindings(sql: string, params: unknown[]) {
  const used = new Set((sql.match(/\$(\d+)/g) ?? []).map(m => Number(m.slice(1))));
  const max = used.size ? Math.max(...used) : 0;
  expect(max).toBe(params.length);
  for (let i = 1; i <= params.length; i++) expect(used.has(i)).toBe(true);
  // No bare numeric comparison left behind by a missing "$" (the old `status = 2` bug).
  expect(sql).not.toMatch(/=\s*\d+\b(?!\s*\))/);
}

/** A ChatContext['costs'] fixture -- only the fields spendSection() reads. */
import { chatCosts, type LegacyChatCosts } from './chat-context-fixtures';

function costs(overrides: Record<string, unknown>) {
  return {
    costs: chatCosts({
      state: 'available',
      source: 'actual',
      current: 0,
      asOf: '2026-09-27T08:00:00.000Z',
      period: { start: '2026-09-01', endExclusive: '2026-09-28' },
      scope: { kind: 'cost_explorer', connectedAccountId: null, linkedAccountFilter: 'none', consolidatedBilling: 'unknown', regions: 'all' },
      topSpenders: [],
      costExplorer: { state: 'available', reason: null },
      estimateCoverage: null,
      comparison: { state: 'unavailable' },
      ...overrides,
    } as unknown as LegacyChatCosts),
  };
}

beforeEach(() => {
  mockGatherCostContext.mockReset();
  jest.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => jest.restoreAllMocks());

describe('placeholders equal bindings for every supported filter', () => {
  const cases: Array<[string, Record<string, unknown>]> = [
    ['infrastructure', {}],
    ['infrastructure', { resourceType: 'ec2' }],
    ['infrastructure', { status: 'stopped' }],
    ['infrastructure', { awsRegion: 'us-west-2' }],
    ['infrastructure', { costMin: 100 }],
    ['infrastructure', { costMax: 50 }],
    ['infrastructure', { encrypted: true }],
    ['infrastructure', { encrypted: false }],
    ['infrastructure', { hasBackup: false }],
    ['infrastructure', { publicAccess: true }],
    ['infrastructure', { resourceType: 'rds', status: 'running', awsRegion: 'us-east-1', costMin: 10, costMax: 900, encrypted: false, hasBackup: false, publicAccess: true }],
    ['services', {}],
    ['services', { status: 'failed' }],
    ['services', { template: 'api' }],
    ['services', { status: 'active', template: 'api' }],
    ['deployments', {}],
    ['deployments', { status: 'failed' }],
    ['deployments', { environment: 'production' }],
    ['deployments', { dateRange: '7d' }],
    ['deployments', { status: 'failed', environment: 'staging', dateRange: '90d' }],
  ];

  // Two rows the shared pricing rule prices (us-east-1 gp2: 2,000 GB = $200, 200 GB = $20), so every
  // cost filter below matches something; the rule, not the SQL, applies cost filters (PR 2, D5).
  const pricedVolume = (name: string, sizeGb: number) => ({
    id: name, resource_name: name, resource_type: 'ebs', region: 'us-east-1', status: 'in-use',
    metadata: { volume_type: 'gp2', size_gb: sizeGb }, stored_monthly_cost: '1.00', name,
  });
  it.each(cases)('%s %j', async (target, filters) => {
    const { pool, calls } = fakePool(() => ({ rows: [pricedVolume('x', 2000), pricedVolume('y', 200)] }));
    const result = await new NLQueryExecutorService(pool).execute(intent(target, filters), ORG);

    expect(result.data.outcome).toBe('answered');
    const main = calls[0];
    expectPlaceholdersMatchBindings(main.sql, main.params);
    // The organization is always the first binding, from the argument.
    expect(main.params[0]).toBe(ORG);
    expect(main.sql).toMatch(/organization_id = \$1/);
    // PR 2 (D5): the stored figure is never filtered or ordered on in SQL.
    expect(main.sql).not.toMatch(/estimated_monthly_cost\s*(>=|<=|DESC|ASC)|ORDER BY estimated_monthly_cost/);
  });

  it('never interpolates a date range into SQL text', async () => {
    const { pool, calls } = fakePool(() => ({ rows: [] }));
    await new NLQueryExecutorService(pool).execute(intent('deployments', { dateRange: '30d' }), ORG);
    expect(calls[0].sql).not.toMatch(/INTERVAL '30/);
    expect(calls[0].params).toContain(30);
  });
});

describe('empty vs unavailable vs error', () => {
  it('successful query + zero rows over an existing inventory is no_results', async () => {
    const { pool } = fakePool(sql => (sql.includes('COUNT(*) AS count') ? { rows: [{ count: '12' }] } : { rows: [] }));
    const result = await new NLQueryExecutorService(pool).execute(intent('infrastructure', { resourceType: 'ec2' }), ORG);
    expect(result.data.outcome).toBe('no_results');
    expect(result.data.summary).toBe('No resources in your current inventory matched this query.');
    expect(result.data.evidence.state).toBe('available');
  });

  it('zero rows because nothing was ever discovered is unavailable, not "none"', async () => {
    const { pool } = fakePool(sql => (sql.includes('COUNT(*) AS count') ? { rows: [{ count: '0' }] } : { rows: [] }));
    const result = await new NLQueryExecutorService(pool).execute(intent('infrastructure', { resourceType: 'ec2' }), ORG);
    expect(result.data.outcome).toBe('unavailable');
    expect(result.data.summary).toMatch(/no resources have been discovered/);
    expect(result.data.summary).not.toMatch(/No resources .* matched/);
  });

  it.each(['infrastructure', 'services', 'deployments'])('a %s query failure is error with a sanitized message, never no_results', async target => {
    const { pool } = fakePool(() => new Error('column "secret_col" does not exist at host db-prod-1.internal'));
    const result = await new NLQueryExecutorService(pool).execute(intent(target), ORG);
    expect(result.data.outcome).toBe('error');
    expect(result.data.evidence.state).toBe('error');
    expect(result.data.rows).toEqual([]);
    expect(JSON.stringify(result)).not.toMatch(/secret_col|db-prod-1|does not exist/);
    expect(result.data.summary).toMatch(/could not be retrieved/);
    expect(result.data.summary).not.toMatch(/no data|no .* matched/i);
  });

  it('services and deployments with zero rows are no_results', async () => {
    const { pool } = fakePool(() => ({ rows: [] }));
    const exec = new NLQueryExecutorService(pool);
    expect((await exec.execute(intent('services'), ORG)).data.outcome).toBe('no_results');
    expect((await exec.execute(intent('deployments'), ORG)).data.outcome).toBe('no_results');
  });

  it('an invalid or unsupported intent is not_supported and runs no query', async () => {
    const { pool, calls } = fakePool(() => ({ rows: [] }));
    const exec = new NLQueryExecutorService(pool);
    for (const bad of [intent('alerts', { severity: 'critical' }), intent('teams'), intent('infrastructure', { organization_id: 'other' })]) {
      const result = await exec.execute(bad, ORG);
      expect(result.data.outcome).toBe('not_supported');
    }
    expect(calls).toHaveLength(0);
  });
});

describe('the displayed explanation is never model-written', () => {
  it('uses the deterministic description of the validated intent', async () => {
    const { pool } = fakePool(() => ({ rows: [] }));
    const result = await new NLQueryExecutorService(pool).execute(intent('services', { status: 'failed' }), ORG);
    expect(result.intent.explanation).toBe('Services with status failed');
    expect(JSON.stringify(result)).not.toContain('MODEL-WRITTEN TEXT');
  });
});

describe('resource costs are labeled as inventory estimates', () => {
  // PR 2 (D5): every row through the shared pricing rule; the stored figure is never a price.
  const rds = { id: 'r1', resource_name: 'a', resource_type: 'rds', region: 'us-east-1', status: 'available', metadata: { engine: 'mysql', multi_az: false, db_instance_class: 'db.m5.large' }, stored_monthly_cost: '120.50' };
  const ec2 = { id: 'r2', resource_name: 'b', resource_type: 'ec2', region: 'us-east-1', status: 'running', metadata: {}, stored_monthly_cost: '50.00' };
  const vpc = { id: 'r3', resource_name: 'c', resource_type: 'vpc', region: 'us-east-1', status: 'not_applicable', metadata: {}, stored_monthly_cost: '0.00' };
  const lambda = {
    id: 'r4', resource_name: 'd', resource_type: 'lambda', region: 'us-east-1', status: 'active', stored_monthly_cost: '0.21',
    metadata: { architecture: 'x86_64', cost_basis: 'usage_based: x', usage_state: 'normal_usage', invocations_30d: 1000000, avg_duration_ms: 100, memory: 128 },
  };

  it('never presents the estimate total as AWS billing; sums priced rows only with K of N', async () => {
    const { pool } = fakePool(() => ({ rows: [ec2, rds] }));
    const result = await new NLQueryExecutorService(pool).execute(intent('infrastructure', {}), ORG);
    expect(result.data.summary).toBe(
      'Found 2 matching resources. Estimated monthly cost of the priced resources shown: $124.83/mo (us-east-1 list-price estimate, not AWS billing; 1 of 2 priced).'
    );
    expect(result.data.columns).toContain('Est. Monthly Cost');
    expect(result.data.summary).not.toMatch(/Total cost|120\.50|50\.00/);
    // Priced first; the EC2 placeholder reads "No price" and is never $50.
    expect(result.data.rows.map((r: any) => [r.resource_name, r.cost, r.cost_kind])).toEqual([
      ['a', '$124.83/mo (us-east-1 list-price estimate)', 'priced'],
      ['b', 'No price', 'no_price'],
    ]);
    for (const r of result.data.rows) {
      expect(r).not.toHaveProperty('estimated_monthly_cost');
      expect(r).not.toHaveProperty('stored_monthly_cost');
      expect(r).not.toHaveProperty('_cost');
    }
  });

  it('a VPC reads "No direct charge" with the separate-charges line, never $0', async () => {
    const { pool } = fakePool(() => ({ rows: [vpc] }));
    const result = await new NLQueryExecutorService(pool).execute(intent('infrastructure', {}), ORG);
    expect(result.data.rows[0].cost).toBe('No direct charge. NAT gateways, endpoints and data transfer are charged separately.');
    expect(result.data.summary).toBe('Found 1 matching resource. None of these has a defensible price, so no cost estimate is given (0 of 0 priced · 1 not running, with no direct charge, or with no billable usage).');
    expect(JSON.stringify(result.data)).not.toMatch(/\$0(\.00)?\b/);
  });

  it('nothing priced: no figure, never $0.00', async () => {
    const { pool } = fakePool(() => ({ rows: [ec2] }));
    const result = await new NLQueryExecutorService(pool).execute(intent('infrastructure', {}), ORG);
    expect(result.data.summary).toBe('Found 1 matching resource. None of these has a defensible price, so no cost estimate is given (0 of 1 priced).');
    expect(result.data.summary).not.toMatch(/\$0/);
  });

  it('a total that sums a Lambda figure says "Lambda before free tier"', async () => {
    const { pool } = fakePool(() => ({ rows: [rds, lambda] }));
    const result = await new NLQueryExecutorService(pool).execute(intent('infrastructure', {}), ORG);
    expect(result.data.summary).toContain('(us-east-1 list-price estimates; Lambda before free tier, not AWS billing; 2 of 2 priced)');
    expect(result.data.rows[1].cost).toMatch(/^\$\d+\.\d{2}\/mo \(us-east-1 list price, before free tier\)$/);
  });

  it('cost filters match the priced figure, never the stored one, and say so', async () => {
    const { pool } = fakePool(() => ({ rows: [rds, ec2] }));
    // The EC2 row's stored 50.00 is inside 40..60, the RDS row's priced 124.83 is not: nothing matches.
    const none = await new NLQueryExecutorService(pool).execute(intent('infrastructure', { costMin: 40, costMax: 60 }), ORG);
    expect(none.data.rows).toEqual([]);
    const some = await new NLQueryExecutorService(pool).execute(intent('infrastructure', { costMin: 100 }), ORG);
    expect(some.data.rows.map((r: any) => r.resource_name)).toEqual(['a']);
    expect(some.data.summary).toContain('Cost filters match priced resources only; 1 excluded: 1 no price.');
  });

  it('review N-4: the filter note names each left-out kind in the rule\'s terms, never all "with no price"', async () => {
    const stopped = { id: 'r5', resource_name: 'e', resource_type: 'ec2', region: 'us-east-1', status: 'stopped', metadata: { instance_state: 'stopped' }, stored_monthly_cost: '50.00' };
    const ec2b = { ...ec2, id: 'r6', resource_name: 'f' };
    const { pool } = fakePool(() => ({ rows: [rds, ec2, ec2b, stopped, vpc] }));
    const result = await new NLQueryExecutorService(pool).execute(intent('infrastructure', { costMin: 100 }), ORG);
    expect(result.data.rows.map((r) => (r as { resource_name: string }).resource_name)).toEqual(['a']);
    expect(result.data.summary).toContain('Cost filters match priced resources only; 4 excluded: 2 no price, 1 not running, 1 no direct charge.');
    expect(result.data.summary).not.toMatch(/with no price/);
  });

  it('review N-4: costFilterExcludedText counts each kind, in the rule\'s order', () => {
    expect(costFilterExcludedText([{ kind: 'priced', amount: 1, basis: 'us-east-1 list-price estimate', detail: 'x' }])).toBe('');
    expect(costFilterExcludedText([])).toBe('');
    expect(costFilterExcludedText([
      { kind: 'no_billable_usage', reason: 'x' }, { kind: 'no_direct_charge', reason: 'x' }, { kind: 'not_running', reason: 'x' }, { kind: 'no_price', reason: 'x' },
    ])).toBe('; 4 excluded: 1 no price, 1 not running, 1 no direct charge, 1 no billable usage');
  });
});

describe('costs: the PR #135 evidence-aware cost path', () => {
  const run = async () => {
    const { pool, calls } = fakePool(() => ({ rows: [] }));
    const result = await new NLQueryExecutorService(pool).execute(intent('costs', undefined), ORG);
    return { result, calls };
  };

  it('uses gatherCostContext for the authenticated org and never aws_resources', async () => {
    mockGatherCostContext.mockResolvedValue(costs({ current: 1234.5 }));
    const { calls } = await run();
    expect(mockGatherCostContext).toHaveBeenCalledWith(ORG);
    expect(calls).toHaveLength(0);
  });

  it('actual $0 stays actual $0 -- answered, not "no data"', async () => {
    mockGatherCostContext.mockResolvedValue(costs({ current: 0 }));
    const { result } = await run();
    expect(result.data.outcome).toBe('answered');
    expect(result.data.evidence.provenance).toBe('actual');
    // asOf falls on the period's last day, so the in-progress day is disclosed.
    expect(result.data.summary).toBe(
      'AWS Cost Explorer month-to-date spend (2026-09-01 through 2026-09-27): $0.00. The current day is still being billed.'
    );
    expect(result.data.summary).not.toMatch(/no (cost )?data|not available/i);
  });

  it('a net-negative (credit) actual stays actual and is labeled', async () => {
    mockGatherCostContext.mockResolvedValue(costs({ current: -12.34 }));
    const { result } = await run();
    expect(result.data.evidence.provenance).toBe('actual');
    expect(result.data.summary).toContain('-$12.34 (net negative: credits and refunds exceed charges)');
  });

  it('a sub-dollar actual keeps its cents', async () => {
    mockGatherCostContext.mockResolvedValue(costs({ current: 0.42, topSpenders: [{ service: 'Amazon S3', cost: 0.42, percentage: 100 }] }));
    const { result } = await run();
    expect(result.data.summary).toContain(': $0.42.');
    expect(result.data.rows).toEqual([{ service: 'Amazon S3', month_to_date_spend: '$0.42', share: '100.0%' }]);
  });

  it('the inventory estimate is labeled estimated and never AWS billed spend', async () => {
    mockGatherCostContext.mockResolvedValue(costs({
      source: 'estimated', current: 812.2, period: null, topSpenders: null,
      scope: { kind: 'resource_inventory', connectedAccountId: null, discoveryRegion: 'us-east-1' },
      costExplorer: { state: 'unavailable', reason: 'no AWS account is connected' },
      estimateCoverage: { pricedResources: 8, totalResources: 10, excludedResources: 0, pricedLambdaResources: 0 },
    }));
    const { result } = await run();
    expect(result.data.outcome).toBe('answered');
    expect(result.data.evidence.provenance).toBe('estimated');
    expect(result.data.summary).toContain('AWS Cost Explorer billing data is not available for this organization.');
    expect(result.data.summary).toContain('Inventory-derived estimated monthly run-rate: approximately $812.20/month -- DevControl us-east-1 list-price estimate for the discovered resources it can price');
    expect(result.data.summary).toContain('not AWS billed spend');
    expect(result.data.summary).toContain('Estimated from 8 of 10 priced; the others have no price and are not included.');
    expect(result.data.summary).not.toContain('Lambda');
  });

  it('PR 1 review RC-N2: a run-rate that sums a Lambda figure carries "Lambda before free tier"', async () => {
    mockGatherCostContext.mockResolvedValue(costs({
      source: 'estimated', current: 50.4, period: null, topSpenders: null,
      scope: { kind: 'resource_inventory', connectedAccountId: null, discoveryRegion: 'us-east-1' },
      costExplorer: { state: 'unavailable', reason: 'no AWS account is connected' },
      estimateCoverage: { pricedResources: 2, totalResources: 2, excludedResources: 1, pricedLambdaResources: 1 },
    }));
    const { result } = await run();
    expect(result.data.summary).toContain('approximately $50.40/month -- DevControl us-east-1 list-price estimates; Lambda before free tier for the discovered resources it can price, not AWS billed spend.');
    expect(result.data.summary).toContain('Estimated from 2 of 2 priced · 1 not running, with no direct charge, or with no billable usage.');
  });

  // Review N-7: the repository rounds the priced total to cents (roundCents), so a lone $0.004
  // Lambda arrives as current 0 with 1 priced. It reads "<$0.01", never "$0.00".
  const runRate = (current: number | null, estimateCoverage: unknown) => costs({
    source: 'estimated', current, period: null, topSpenders: null,
    scope: { kind: 'resource_inventory', connectedAccountId: null, discoveryRegion: 'us-east-1' },
    costExplorer: { state: 'unavailable', reason: 'no AWS account is connected' },
    estimateCoverage,
  });

  it('review N-7: a lone sub-cent Lambda run-rate reads "<$0.01/month" with its Lambda qualifier, never "$0.00/month"', async () => {
    mockGatherCostContext.mockResolvedValue(runRate(0, { pricedResources: 1, totalResources: 1, excludedResources: 0, pricedLambdaResources: 1 }));
    const { result } = await run();
    expect(result.data.summary).toContain('approximately <$0.01/month -- DevControl us-east-1 list-price estimates; Lambda before free tier for the discovered resources it can price, not AWS billed spend.');
    expect(result.data.summary).not.toMatch(/\$0\.00/);
  });

  it('review N-7: a normal amount is unchanged; a zero over no priced resource keeps its figure', async () => {
    mockGatherCostContext.mockResolvedValue(runRate(40.41, { pricedResources: 1, totalResources: 2, excludedResources: 0, pricedLambdaResources: 1 }));
    expect((await run()).result.data.summary).toContain('approximately $40.41/month -- DevControl us-east-1 list-price estimates; Lambda before free tier');
    expect(runRateFigureText(1234.5, 3)).toBe('$1,234.50');
    expect(runRateFigureText(0.42, 1)).toBe('$0.42');
    expect(runRateFigureText(0, 1)).toBe('<$0.01');
    expect(runRateFigureText(0, 0)).toBe('$0.00');
    expect(runRateFigureText(0, null)).toBe('$0.00');
  });

  it('no billing data and no estimate is unavailable -- never $0', async () => {
    mockGatherCostContext.mockResolvedValue(costs({
      state: 'unavailable', source: 'unavailable', current: null, period: null, topSpenders: null, scope: null,
      costExplorer: { state: 'unavailable', reason: 'no AWS account is connected' },
    }));
    const { result } = await run();
    expect(result.data.outcome).toBe('unavailable');
    expect(result.data.summary).toMatch(/Cost data is not available/);
    expect(result.data.summary).toMatch(/not a \$0 spend/);
    expect(result.data.summary).not.toMatch(/: \$0/);
  });

  it('a cost context failure is error, sanitized -- never $0 or empty', async () => {
    mockGatherCostContext.mockRejectedValue(new Error('AccessDeniedException: arn:aws:iam::123456789012:role/x'));
    const { result } = await run();
    expect(result.data.outcome).toBe('error');
    expect(JSON.stringify(result)).not.toMatch(/AccessDenied|arn:aws|123456789012/);
    expect(result.data.summary).toBe('Cost data could not be retrieved. Please try again.');
  });
});
