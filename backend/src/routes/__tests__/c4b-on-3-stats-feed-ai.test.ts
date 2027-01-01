/**
 * C4b-on ON-3, end to end (real routes and services over live Postgres; build plan §4, §5):
 *
 *   - /stats aws_figure_findings: how many open findings show a USD figure of AWS's, under
 *     rule (b) (gate and plan) and rule (d) (the connected account). A count, never a sum.
 *   - AWS's figures and an aws_estimate finding's stored 0.00 are in no total, on any reader.
 *   - The activity feed's phrases, and "up to" kept for a genuine list price.
 *   - Rule (c): rightsizing and AWS-only idle findings are never AI evidence.
 *   - With the gate off nothing else changes: exact answers, pinned.
 *
 * The gate is a test spy only. No test reaches AWS. Placeholder accounts only.
 */
import * as rightsizingRule from '../../config/ec2-rightsizing-rule';
import {
  ISSUE_EC2_AWS_IDLE, ISSUE_EC2_IDLE_INSTANCE, ISSUE_EC2_RIGHTSIZING, ISSUE_S3_LIFECYCLE_OPTIMIZATION,
} from '../../config/optimization-rules';
import { register, updateBusinessMetrics } from '../../metrics';
import * as subscriptionMiddleware from '../../middleware/subscription.middleware';
import * as accounts from '../../repositories/aws-accounts.repository';
import { CostRecommendationsRepository } from '../../repositories/cost-recommendations.repository';
import { ActivityFeedService } from '../../services/activity-feed.service';
import { defaultEvidenceRegistry } from '../../services/ai/evidence/providers';
import { collectEvidence } from '../../services/ai/evidence/registry';
import * as analyticsEvents from '../../services/analyticsEvents';
import { AWSClientFactory } from '../../services/aws-client-factory.service';
import awsCostService from '../../services/aws-cost.service';
import costOptimizationService from '../../services/cost-optimization.service';
import { SystemIntelligenceService } from '../../services/system-intelligence.service';
import { lowActivityMetadata } from '../../services/__tests__/helpers/low-activity-fixture';
import costRecommendationsRoutes from '../cost-recommendations.routes';
import { RoleGateOrg, createRoleGateHarness } from './role-gate-harness';
import { ensureSharedFixtureTable } from './shared-fixture-tables';

// No platform AWS identity, as in CI: anything these stubs do not cover (the month's cost, say) is refused
// here instead of asking real STS. A module mock, so restoreAllMocks() never lifts it under a late call.
jest.mock('../../services/platform-sts', () => {
  const actual = jest.requireActual('../../services/platform-sts');
  return {
    ...actual,
    assumeRoleAsPlatform: async () => { throw new actual.PlatformAwsCredentialsUnavailableError(new Error('no AWS in this test')); },
  };
});

const A = '111122223333';
const B = '444455556666';
const harness = createRoleGateHarness('c4b-on-3');
const { pool, sendAs } = harness;

interface Rec { resource: string; issue: string; savings?: number; severity?: string; type?: string; status?: string; metadata: Record<string, unknown> }
type Money = { currency: string; value: number } | null;
const usd = (value: number): Money => ({ currency: 'USD', value });
const cny = (value: number): Money => ({ currency: 'CNY', value });

const from = (account: string | null, resource: string) =>
  (account ? { c4b_server_identity: { aws_account_id: account, identity: `EC2|${account}|us-east-1|${resource}` } } : {});
const rightsizing = (resource: string, after: Money, onDemand: Money = null, account: string | null = A): Rec => ({
  resource, issue: ISSUE_EC2_RIGHTSIZING,
  metadata: {
    savings_basis: 'aws_estimate', ...from(account, resource),
    ec2_rightsizing: { aws_compute_optimizer_estimate: { on_demand_monthly: onDemand, after_discounts_monthly: after, counted_in_totals: false } },
  },
});
const awsIdleEstimate = (monthly: Money) => ({ aws_idle_estimate: { monthly, kind: monthly && 'after', source: null, counted_in_totals: false } });
const awsIdle = (resource: string, monthly: Money, account: string | null = A): Rec => ({
  resource, issue: ISSUE_EC2_AWS_IDLE, metadata: { savings_basis: 'aws_estimate', ...awsIdleEstimate(monthly), ...from(account, resource) },
});
/** A low-activity finding with a genuine list price, and AWS's idle figure when given. */
const listPrice = (resource: string, savings: number, monthly?: Money, account: string | null = A): Rec => ({
  resource, issue: ISSUE_EC2_IDLE_INSTANCE, savings,
  metadata: lowActivityMetadata({ extra: { savings_claim: { kind: 'full_resource_cost', resource_ids: [resource] }, ...(monthly !== undefined ? { ...awsIdleEstimate(monthly), ...from(account, resource) } : {}) } }),
});
/** One whose $50 default AWS's figure replaced (F-1). */
const replacedDefault = (resource: string, monthly: Money, account: string | null = A): Rec => ({
  resource, issue: ISSUE_EC2_IDLE_INSTANCE, savings: 0,
  metadata: lowActivityMetadata({ extra: {
    savings_basis: 'aws_estimate', price_source: 'default_unlisted_type', savings_claim: { kind: 'full_resource_cost', resource_ids: [resource] },
    f1_default: { potential_savings: 50, savings_basis: 'estimated: placeholder default' }, ...awsIdleEstimate(monthly), ...from(account, resource),
  } }),
});
const defaultPrice = (resource: string): Rec => ({
  resource, issue: ISSUE_EC2_IDLE_INSTANCE, savings: 50, metadata: lowActivityMetadata({ extra: { price_source: 'default_unlisted_type' } }),
});
const bucket: Rec = { resource: 'bucket-placeholder', type: 'S3', issue: ISSUE_S3_LIFECYCLE_OPTIMIZATION, savings: 3, metadata: { savings_basis: 'ceiling: placeholder' } };

/** An organization connected to `connected`, holding `recs`: the first is the newest. */
async function orgWith(recs: Rec[], connected: string | null = A): Promise<RoleGateOrg> {
  const org = await harness.buildOrg();
  if (connected) {
    await pool.query(
      `INSERT INTO aws_accounts (org_id, role_arn, account_id, external_id, region, connected_at, status)
       VALUES ($1, $2, $3, 'placeholder-external-id', 'us-east-1', NOW(), 'active')`,
      [org.orgId, `arn:aws:iam::${connected}:role/DevControlRole`, `on3-${org.orgId.slice(0, 8)}`]
    );
  }
  for (const [i, rec] of recs.entries()) {
    await pool.query(
      `INSERT INTO cost_recommendations (organization_id, resource_id, resource_name, resource_type, issue, description, potential_savings, severity, aws_region, metadata, status, created_at)
       VALUES ($1, $2, $2, $3, $4, 'placeholder', $5, $6, 'us-east-1', $7, $8, NOW() - make_interval(mins => $9))`,
      [org.orgId, rec.resource, rec.type ?? 'EC2', rec.issue, rec.savings ?? 0, rec.severity ?? 'LOW', JSON.stringify(rec.metadata), rec.status ?? 'ACTIVE', i + 1]
    );
  }
  return org;
}

type Plan = 'free' | 'starter' | 'pro' | 'enterprise' | 'held-pro';
async function viewAs(org: RoleGateOrg, gate: 'on' | 'off', plan: Plan): Promise<void> {
  await pool.query(
    `UPDATE organizations SET subscription_tier = $2, subscription_status = 'active', billing_lifecycle_state = $3 WHERE id = $1`,
    [org.orgId, plan === 'held-pro' ? 'pro' : plan, plan === 'held-pro' ? 'restricted' : 'healthy']
  );
  jest.spyOn(rightsizingRule, 'isEc2RightsizingEnabled').mockReturnValue(gate === 'on');
}

const send = async (org: RoleGateOrg, method: string, route: string) => {
  const res = await sendAs(org.orgId, org.owner, method, route);
  const text = await res.text();
  expect({ route, status: res.status, text: res.status === 200 ? '' : text }).toEqual({ route, status: 200, text: '' });
  return text;
};
const stats = async (org: RoleGateOrg) => JSON.parse(await send(org, 'GET', '/cost-recommendations/stats')).data;
const count = async (org: RoleGateOrg) => (await stats(org)).aws_figure_findings;
const feed = async (org: RoleGateOrg) => (await new ActivityFeedService().getActivityFeed(org.orgId)).filter((e) => e.type === 'optimization').map((e) => e.message);
async function evidence(org: RoleGateOrg, provider = 'cost.findings') {
  const bundle = await collectEvidence(defaultEvidenceRegistry(), { organizationId: org.orgId, consumer: 'test', select: { providerIds: [provider] }, budgetTokens: 20_000 });
  const section = bundle.results.find((r) => r.id === provider)!.section as any;
  // A section that failed to load (Postgres out of connections, say) would hold no finding to find.
  expect({ provider, loaded: Boolean(section.data), why: section.data ? null : section.reason }).toEqual({ provider, loaded: true, why: null });
  return section;
}

beforeAll(async () => {
  await ensureSharedFixtureTable(pool, 'aws_accounts');
  await harness.listen((app) => { app.use('/api/cost-recommendations', costRecommendationsRoutes); });
});
beforeEach(() => {
  for (const level of ['log', 'info', 'warn', 'error'] as const) jest.spyOn(console, level).mockImplementation(() => undefined);
  jest.spyOn(AWSClientFactory, 'createClients').mockRejectedValue(new Error('no AWS in this test'));
});
afterEach(() => jest.restoreAllMocks());
afterAll(async () => {
  await harness.close(async (orgIds) => {
    for (const table of ['cost_finding_detections', 'cost_recommendations', 'cost_analysis_runs']) await pool.query(`DELETE FROM ${table} WHERE organization_id = ANY($1)`, [orgIds]);
    await pool.query('DELETE FROM aws_accounts WHERE org_id = ANY($1)', [orgIds]);
  });
});

/** Every kind of finding, with a figure of AWS's from account A, from account B, and with none. */
const EVERY_KIND: Rec[] = [
  rightsizing('i-rs-after', usd(41.5), usd(58)),
  rightsizing('i-rs-ondemand', null, usd(58)),
  rightsizing('i-rs-none', null),
  rightsizing('i-rs-cny', cny(300), cny(400)),
  rightsizing('i-rs-other', usd(58), null, B),
  awsIdle('i-aws', usd(34)),
  awsIdle('i-aws-none', null),
  awsIdle('i-aws-other', usd(34), B),
  listPrice('i-list', 30, usd(28)),
  replacedDefault('i-default', usd(61)),
  replacedDefault('i-default-other', usd(61), B),
  replacedDefault('i-default-unmarked', usd(61), null),
  replacedDefault('i-default-cny', cny(400)),
  defaultPrice('i-plain-default'),
  bucket,
];

describe('/stats aws_figure_findings', () => {
  it.each([
    ['on', 'pro', A, 5], ['on', 'enterprise', A, 5],
    // Only the connected account's own rows, rightsizing included (founder ruling on rule d, Dec 24 2026).
    ['on', 'pro', B, 3], ['on', 'pro', null, 0],
    ['on', 'free', A, 0], ['on', 'starter', A, 0], ['on', 'held-pro', A, 0],
    ['off', 'pro', A, 0], ['off', 'enterprise', A, 0], ['off', 'free', A, 0],
  ] as const)('gate %s, %s, connected to %s: %i', async (gate, plan, connected, expected) => {
    const org = await orgWith(EVERY_KIND, connected);
    await viewAs(org, gate, plan);
    expect(await count(org)).toBe(expected);
  });

  it.each([
    ['rightsizing, after discounts', rightsizing('i', usd(41.5)), 1],
    ['rightsizing, On-Demand', rightsizing('i', null, usd(58)), 1],
    ['rightsizing, none', rightsizing('i', null), 0],
    ['rightsizing, not USD', rightsizing('i', cny(300)), 0],
    ['rightsizing, another account', rightsizing('i', usd(41.5), usd(58), B), 0],
    ['rightsizing, no stored account', rightsizing('i', usd(41.5), usd(58), null), 0],
    ['AWS-only idle', awsIdle('i', usd(34)), 1],
    ['AWS-only idle, none', awsIdle('i', null), 0],
    ['AWS-only idle, $0', awsIdle('i', usd(0)), 0],
    ['AWS-only idle, another account', awsIdle('i', usd(34), B), 0],
    ['AWS-only idle, no stored account', awsIdle('i', usd(34), null), 0],
    ['idle at a list price, with one', listPrice('i', 30, usd(28)), 1],
    ['idle at a list price, another account', listPrice('i', 30, usd(28), B), 0],
    ['idle at a list price, without one', listPrice('i', 30), 0],
    ['idle, default replaced', replacedDefault('i', usd(61)), 1],
    ['idle, default replaced, not USD', replacedDefault('i', cny(400)), 0],
    ['idle, default kept', defaultPrice('i'), 0],
    ['dismissed', { ...rightsizing('i', usd(58)), status: 'DISMISSED' }, 0],
    ['resolved', { ...awsIdle('i', usd(34)), status: 'RESOLVED' }, 0],
  ] as Array<[string, Rec, number]>)('one finding, %s', async (_name, rec, expected) => {
    const org = await orgWith([rec]);
    await viewAs(org, 'on', 'pro');
    expect(await count(org)).toBe(expected);
  });

  it('a connection that cannot be read: figures under rule (d) are not counted', async () => {
    const org = await orgWith([rightsizing('i-rs', usd(58)), awsIdle('i-aws', usd(34))]);
    await viewAs(org, 'on', 'pro');
    jest.spyOn(accounts, 'findEligibleAwsAccount').mockRejectedValue(new Error('boom'));
    expect(await count(org)).toBe(0);
  });

  it('reads the plan once and the connection once, however many findings carry a figure', async () => {
    const org = await orgWith(EVERY_KIND);
    await viewAs(org, 'on', 'pro');
    const plan = jest.spyOn(subscriptionMiddleware, 'organizationHasEntitlement');
    const connection = jest.spyOn(accounts, 'findEligibleAwsAccount');
    expect((await new CostRecommendationsRepository().getStats(org.orgId)).aws_figure_findings).toBe(5);
    expect([plan.mock.calls.length, connection.mock.calls.length]).toEqual([1, 1]);
  });

  it('after an account switch, before the next scan: the old account\'s rows are not counted and no figure of AWS\'s on them is served', async () => {
    const FIGURE = 987.65;
    const org = await orgWith([
      rightsizing('i-rs', usd(FIGURE), usd(FIGURE)), awsIdle('i-aws', usd(FIGURE)), listPrice('i-list', 30, usd(FIGURE)), replacedDefault('i-default', usd(FIGURE)),
    ]);
    await viewAs(org, 'on', 'pro');
    const { rows } = await pool.query('SELECT id, resource_id FROM cost_recommendations WHERE organization_id = $1', [org.orgId]);
    const read = async () => {
      const texts = [await send(org, 'GET', '/cost-recommendations'), JSON.stringify(await feed(org))];
      for (const { id } of rows) texts.push(await send(org, 'GET', `/cost-recommendations/${id}`));
      return texts;
    };
    expect(await count(org)).toBe(4);
    for (const text of await read()) expect(text).toContain('987.65');

    await pool.query('UPDATE aws_accounts SET role_arn = $2 WHERE org_id = $1', [org.orgId, `arn:aws:iam::${B}:role/DevControlRole`]);
    expect(await count(org)).toBe(0);
    for (const text of await read()) expect(text).not.toMatch(/987\.65|aws_compute_optimizer_estimate|aws_idle_estimate/);
    expect(await feed(org)).toEqual([
      'Cost optimization found · EC2 Rightsizing — no AWS figure',
      'Cost optimization found · Idle instance, reported by AWS — no AWS figure',
      'Cost optimization found · Low-activity instance — up to $30.00/month',
      'Cost optimization found · Low-activity instance — no dollar estimate',
    ]);
    const { id } = rows.find((row) => row.resource_id === 'i-rs');
    const dismissed = await send(org, 'PATCH', `/cost-recommendations/${id}/dismiss`);
    expect(JSON.parse(dismissed).data).toMatchObject({ status: 'DISMISSED', metadata: { savings_basis: 'aws_estimate', ec2_rightsizing: {} } });
    expect(dismissed).not.toMatch(/987\.65|aws_compute_optimizer_estimate/);
  });

  it('counts the findings the list shows a figure on, and no response carries the stored account', async () => {
    const org = await orgWith(EVERY_KIND);
    await viewAs(org, 'on', 'pro');
    const list = await send(org, 'GET', '/cost-recommendations?status=ACTIVE');
    const shown = (JSON.parse(list).data as Array<{ metadata: any }>).filter(({ metadata }) => {
      const estimate = metadata.ec2_rightsizing?.aws_compute_optimizer_estimate;
      const amount = estimate ? estimate.after_discounts_monthly ?? estimate.on_demand_monthly : metadata.aws_idle_estimate?.monthly;
      return amount?.currency === 'USD';
    });
    expect(shown).toHaveLength(await count(org));
    for (const text of [list, JSON.stringify(await stats(org)), JSON.stringify(await feed(org)), JSON.stringify((await evidence(org)).data)]) {
      for (const secret of [A, B, 'c4b_server_identity', 'f1_default']) expect(text).not.toContain(secret);
    }
  });
});

describe('AWS\'s figures are in no total', () => {
  /** Each total reader of §5, by name. */
  const TOTALS: Record<string, (org: RoleGateOrg) => Promise<unknown>> = {
    'stats (tile, Summary, Dashboard, Infrastructure)': stats,
    'weekly breakdown': (org) => new CostRecommendationsRepository().getActiveSavingsBreakdown(org.orgId),
    'hidden aggregate': async (org) => (await new CostRecommendationsRepository().getHiddenFindings(org.orgId)).summary,
    'AI totals': async (org) => { const { data } = await evidence(org); return [data.totalEstimatedMonthlySavings, data.totalSavingsCeiling, data.activeIdleEstimates]; },
    'health score': async (org) => {
      // $100 of spend and $30 of savings: 100 / 130.
      jest.spyOn(awsCostService, 'fetchCostTrend').mockResolvedValue([{ total: 100 }] as unknown as Awaited<ReturnType<typeof awsCostService.fetchCostTrend>>);
      const score = await (new SystemIntelligenceService() as any).computeCostScore(org.orgId);
      expect(score.score).toBe(77);
      return score;
    },
    Prometheus: async (org) => {
      // The platform-wide gauge, read for this organization only.
      await updateBusinessMetrics({ query: async (sql: string) => (/total_savings/.test(sql) ? pool.query(`${sql} AND organization_id = '${org.orgId}'`) : { rows: [] }) });
      return (await register.getSingleMetric('cost_optimization_potential_savings_total')!.get()).values[0].value;
    },
  };
  const at = (figure: number): Rec[] => [
    rightsizing('i-rs', usd(figure), usd(figure)), awsIdle('i-aws', usd(figure)), listPrice('i-list', 30, usd(figure)), replacedDefault('i-default', usd(figure)), bucket,
    { ...replacedDefault('i-dismissed', usd(figure)), status: 'DISMISSED' }, { ...rightsizing('i-resolved', usd(figure)), status: 'RESOLVED' },
  ];

  it.each(Object.keys(TOTALS))('%s: the same whatever AWS\'s figures are', async (name) => {
    const [small, large] = [await orgWith(at(1)), await orgWith(at(98_765))];
    for (const org of [small, large]) await viewAs(org, 'on', 'pro');
    const [one, other] = [await TOTALS[name](small), await TOTALS[name](large)];
    expect(JSON.stringify(one)).toMatch(/\d/);
    expect(other).toEqual(one);
    expect(JSON.stringify(other)).not.toMatch(/98,?765/);
  });

  it('only the list price counts: $30, one estimate, one upper bound, three with no DevControl figure', async () => {
    const org = await orgWith(at(98_765));
    await viewAs(org, 'on', 'pro');
    // ec2_rightsizing (ON-7) is the account's state, not a total: c4b-on-7-account-state.test.ts.
    const { ec2_rightsizing: _account, ...totals } = await stats(org);
    expect(totals).toEqual({
      total_recommendations: 7, active_recommendations: 5, total_potential_savings: 30, potential_savings_by_resource_type: { EC2: 30 },
      potential_savings_ceiling: 3, potential_savings_ceiling_by_resource_type: { S3: 3 }, estimated_findings: 1, unestimated_findings: 3,
      by_severity: { high: 0, medium: 0, low: 5 }, aws_figure_findings: 4,
    });
    expect(await TOTALS['weekly breakdown'](org)).toEqual({ active: 5, estimatedMonthlySavings: 30, estimatedFindings: 1, ceilingByResourceType: { S3: 3 }, unestimatedFindings: 3 });
    expect(await TOTALS.Prometheus(org)).toBe(30);
  });

  it('Analyze message, run total and the "value seen" event: no figure when only AWS has one', async () => {
    const org = await orgWith([rightsizing('i-rs', usd(58)), awsIdle('i-aws', usd(34)), replacedDefault('i-default', usd(61))]);
    await viewAs(org, 'on', 'pro');
    jest.spyOn(costOptimizationService, 'analyzeAllResources').mockResolvedValue({
      observations: [], riRecommendations: [], riSucceeded: true, homeRegion: 'us-east-1',
    } as unknown as Awaited<ReturnType<typeof costOptimizationService.analyzeAllResources>>);
    const seen = jest.spyOn(analyticsEvents, 'trackFunnelEventOnce').mockResolvedValue(true);
    await send(org, 'GET', '/cost-recommendations?status=ACTIVE');
    expect(seen.mock.calls.filter(([event]) => event.eventName === 'first_value_viewed')).toEqual([]);

    const res = JSON.parse(await (await sendAs(org.orgId, org.owner, 'POST', '/cost-recommendations/analyze')).text());
    expect(res.message).toBe('Analysis complete. Found 0 optimization opportunities with no dollar estimate.');
    expect(res.data.totalPotentialSavings).toBe(0);
    const { rows } = await pool.query('SELECT total_potential_savings FROM cost_analysis_runs WHERE organization_id = $1', [org.orgId]);
    expect(rows.map((r) => Number(r.total_potential_savings))).toEqual([0]);
  });
});

describe('activity feed', () => {
  it('gate on, Pro: AWS\'s figure attributed to AWS, "up to" for a list price, DevControl\'s own words otherwise', async () => {
    const org = await orgWith(EVERY_KIND);
    await viewAs(org, 'on', 'pro');
    expect(await feed(org)).toEqual([
      'Cost optimization found · EC2 Rightsizing — AWS estimate $41.50/mo',
      'Cost optimization found · EC2 Rightsizing — AWS estimate $58.00/mo',
      'Cost optimization found · EC2 Rightsizing — no AWS figure',
      'Cost optimization found · EC2 Rightsizing — no AWS figure',
      'Cost optimization found · EC2 Rightsizing — no AWS figure',
      'Cost optimization found · Idle instance, reported by AWS — AWS estimate $34.00/mo',
      'Cost optimization found · Idle instance, reported by AWS — no AWS figure',
      'Cost optimization found · Idle instance, reported by AWS — no AWS figure',
      'Cost optimization found · Low-activity instance — up to $30.00/month',
      'Cost optimization found · Low-activity instance — AWS estimate $61.00/mo',
      'Cost optimization found · Low-activity instance — no dollar estimate',
      'Cost optimization found · Low-activity instance — no dollar estimate',
      'Cost optimization found · Low-activity instance — no dollar estimate',
      'Cost optimization found · Low-activity instance — up to $50.00/month (default estimate, price unknown)',
      'Cost optimization found · S3 Lifecycle Optimization — up to $3.00/month opportunity',
    ]);
  });

  it.each([['off', 'pro'], ['off', 'enterprise'], ['on', 'starter'], ['on', 'held-pro']] as const)('gate %s, %s: no AWS phrase, even over stored AWS figures', async (gate, plan) => {
    const org = await orgWith(EVERY_KIND);
    await viewAs(org, gate, plan);
    const messages = await feed(org);
    expect(messages.join('\n')).not.toMatch(/AWS/);
    expect(messages).toEqual([
      'Cost optimization found · Low-activity instance — up to $30.00/month',
      ...Array(4).fill('Cost optimization found · Low-activity instance — no dollar estimate'),
      'Cost optimization found · Low-activity instance — up to $50.00/month (default estimate, price unknown)',
      'Cost optimization found · S3 Lifecycle Optimization — up to $3.00/month opportunity',
    ]);
  });
});

describe('AI evidence (rule c)', () => {
  it.each(['pro', 'enterprise'] as const)('gate on, %s: rightsizing and AWS-only idle findings are in no item, total or count', async (plan) => {
    // HIGH, with a counted basis and amount: one that got through would show everywhere.
    const leak = (rec: Rec): Rec => ({ ...rec, savings: 900, severity: 'HIGH', metadata: { ...rec.metadata, savings_basis: 'estimated: leak probe' } });
    const own = [listPrice('i-list', 30, usd(28)), replacedDefault('i-default', usd(61))];
    const gated = [leak(rightsizing('i-rs', usd(58))), leak(awsIdle('i-aws', usd(34))), { ...rightsizing('i-old', usd(58)), status: 'DISMISSED' }];
    const org = await orgWith([...gated, ...own]);
    await viewAs(org, 'on', plan);
    const section = await evidence(org);
    expect(section.data).toMatchObject({
      outcome: 'found', lifecycle: { active: 2, resolved: 0, dismissed: 0 }, activeBySeverity: { high: 0, medium: 0, low: 2 },
      totalEstimatedMonthlySavings: 30, totalSavingsCeiling: 0, activeIdleEstimates: 1,
    });
    expect(section.data.items.map((i: any) => [i.resourceId, i.estimatedMonthlySavings, i.savingsBasis])).toEqual([['i-list', 30, 'estimate'], ['i-default', 0, 'unknown']]);
    // Nothing was cut from the list, so it isn't reported as cut.
    expect(section.truncation ?? null).toBeNull();
    // No figure of AWS's reaches the model. Times and ids aside: their digits can be any number.
    const text = JSON.stringify(section).replace(/\d{4}-\d{2}-\d{2}T[\d:.]+Z/g, '<time>').replace(/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, '<id>');
    expect(text).not.toMatch(/\b(58|34|28|61)\b|aws_idle_estimate|aws_estimate|Rightsizing|reported by AWS/);
  });

  it.each(['pro', 'enterprise'] as const)('gate on, %s: the CPU evidence names no gated finding, even one that carries average_cpu', async (plan) => {
    const withCpu = (rec: Rec): Rec => ({ ...rec, metadata: { ...rec.metadata, average_cpu: 1.25, days_analyzed: 7 } });
    const org = await orgWith([
      withCpu(rightsizing('i-rs-cpu', usd(58))), withCpu(awsIdle('i-aws-cpu', usd(34))), listPrice('i-list', 30, usd(28)),
      // The earlier CPU-only check's finding: the same key, and it is evidence.
      withCpu({ resource: 'i-earlier', issue: ISSUE_EC2_IDLE_INSTANCE, savings: 20, metadata: { savings_basis: 'estimated: placeholder' } }),
    ]);
    await viewAs(org, 'on', plan);
    const cpu = await evidence(org, 'telemetry.cpu');
    expect(cpu.data.items.map((i: any) => [i.instanceId, i.basis]).sort()).toEqual([['i-earlier', 'idle_finding_7_day_average'], ['i-list', 'low_activity_finding_30_day_peak']]);
    for (const section of [cpu, await evidence(org)]) expect(JSON.stringify(section)).not.toMatch(/i-rs-cpu|i-aws-cpu/);
  });
});

describe('two organizations', () => {
  it('each counts, words and cites only its own findings, by its own connection and plan', async () => {
    const one = await orgWith([awsIdle('i-shared', usd(34)), listPrice('i-own', 30)], A);
    await viewAs(one, 'on', 'pro');
    const alone = [await stats(one), await feed(one), (await evidence(one)).data.items.length];
    const two = await orgWith([awsIdle('i-shared', usd(77), B), rightsizing('i-x', usd(88), null, B), replacedDefault('i-y', usd(99), B), awsIdle('i-z', usd(66), A)], B);
    await viewAs(two, 'on', 'enterprise');
    expect([await stats(one), await feed(one), (await evidence(one)).data.items.length]).toEqual(alone);
    expect([await count(one), await count(two)]).toEqual([1, 3]);
    expect((await feed(two)).map((m) => m.split(' — ')[1])).toEqual(['AWS estimate $77.00/mo', 'AWS estimate $88.00/mo', 'AWS estimate $99.00/mo', 'no AWS figure']);
  });
});

describe('gate off, no C4b-on data: everything as before, plus aws_figure_findings 0', () => {
  it.each(['free', 'starter', 'pro', 'enterprise'] as const)('%s', async (plan) => {
    const org = await orgWith([listPrice('i-list', 30), defaultPrice('i-default'), bucket]);
    await viewAs(org, 'off', plan);
    const connection = jest.spyOn(accounts, 'findEligibleAwsAccount');
    // The whole body, in order: the new field is last and the rest is as main serves it.
    expect(await send(org, 'GET', '/cost-recommendations/stats')).toBe(JSON.stringify({ success: true, data: {
      total_recommendations: 3, active_recommendations: 3, total_potential_savings: 80, potential_savings_by_resource_type: { EC2: 80 },
      potential_savings_ceiling: 3, potential_savings_ceiling_by_resource_type: { S3: 3 }, estimated_findings: 2, unestimated_findings: 0,
      by_severity: { high: 0, medium: 0, low: 3 }, aws_figure_findings: 0,
    } }));
    expect(await feed(org)).toEqual([
      'Cost optimization found · Low-activity instance — up to $30.00/month',
      'Cost optimization found · Low-activity instance — up to $50.00/month (default estimate, price unknown)',
      'Cost optimization found · S3 Lifecycle Optimization — up to $3.00/month opportunity',
    ]);
    // Neither reads the connection.
    expect(connection).not.toHaveBeenCalled();
    connection.mockRestore();
    const { data } = await evidence(org);
    expect(data).toMatchObject({ outcome: 'found', lifecycle: { active: 3, resolved: 0, dismissed: 0 }, activeBySeverity: { high: 0, medium: 0, low: 3 }, totalEstimatedMonthlySavings: 80, totalSavingsCeiling: 3, activeIdleEstimates: 2 });
    expect(data.items.map((i: any) => [i.resourceId, i.estimatedMonthlySavings, i.savingsBasis, i.priceKnown])).toEqual([
      ['i-default', 50, 'estimate', false], ['i-list', 30, 'estimate', true], ['bucket-placeholder', 3, 'ceiling', true],
    ]);
  });
});
