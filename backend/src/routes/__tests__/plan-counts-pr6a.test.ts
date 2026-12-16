/**
 * Multi-region PR-6a: the plan count and the page totals, over the real routes and live
 * Postgres (the multi-region-kill-switch-d5 pattern).
 *
 * Workspaces (home region us-east-1):
 *   starterVpc      Starter: a proven default VPC, an unproven one, a custom (false) one, one
 *                   with NULL metadata, Lambda, EC2. Plan count leaves the default VPC out;
 *                   page totals keep it (D2); the row is marked default_vpc.
 *   enterprise      the same rows on Enterprise: nothing marked or left out (FD-3).
 *   freeTerminal    canceled Starter subscription (effective Free, no hold), multi-region on:
 *                   Lambda, a proven default VPC, legacy elb (Q3) and a Lambda alone in
 *                   ap-south-1 are not_on_plan; the region stays a /stats ?region value.
 *   heldStarter     incomplete subscription (hold): Lambda, VPC, SQS are billing_hold, never
 *                   not_on_plan.
 *   heldOffEarlier  paused subscription (hold), multi-region off: eu-west-1 rows are earlier-
 *                   scan rows only (a default VPC and a Lambda among them); T6 each row left
 *                   out once in Billing, the 402 count and coverage.
 *   heldOnlyEarlier paused subscription (hold), multi-region off, every held-type row in an
 *                   earlier-scan region (eu-west-1): nothing is marked billing_hold, so
 *                   counts carries no billing_hold key (Q6 presence is outside earlier scans).
 *   underByPlan     Free (terminal): 18 EC2 + 5 Lambda: over the limit by row count, under by
 *                   the plan count: no 402 on any of the four checkDiscoveryLimit routes.
 *   overByPlan      Free: 21 EC2: 402 with the body exactly as before (count 21).
 *   clean*          nothing to mark (Starter with D5 earlier-scan rows, Free, a held Starter
 *                   holding only Free types, Enterprise with a proven default VPC):
 *                   every response byte-identical to the pre-PR-6a computation (Q5).
 *   otherOrg        tenant isolation.
 */
import { Client } from 'pg';
import servicesRoutes from '../services.routes';
import servicesCoverageRoutes from '../services-coverage.routes';
import platformRoutes from '../platform.routes';
import awsResourcesRoutes from '../awsResources.routes';
import infrastructureRoutes from '../infrastructure.routes';
import { AWSResourceDiscoveryService } from '../../services/awsResourceDiscovery';
import type { NormalizedResourceEntry } from '../../services/resourceExplorer.service';
import awsCostService from '../../services/aws-cost.service';
import stripeService from '../../services/stripe.service';
import { getResourceUsage } from '../../middleware/subscription.middleware';
import { billingSummaryOf } from '../../services/billing-summary.service';
import * as planCount from '../../repositories/plan-count.repository';
import { resourceInScopeSql, resourceOutOfScopeSql, type DiscoveryScope } from '../../repositories/multi-region-switch.repository';
import { createRoleGateHarness } from './role-gate-harness';
import { ensureSharedFixtureTable } from './shared-fixture-tables';
import { HOME_REGION_FIXTURE_TABLES, homeRegionRouteFixtures, type Org } from './home-region-route-fixtures';

const harness = createRoleGateHarness('mr-pr6a-plan-counts');
const { pool } = harness;
const { connectedOrg } = homeRegionRouteFixtures(harness);

const HIGH = [{ severity: 'high', category: 'public_access', issue: 'Placeholder finding', recommendation: 'r', provenance: 'OBSERVED' }];
const SPEND = { amount: 12.5, source: 'cost_explorer' as const, estimateCoverage: null };
const PROVEN = { is_default: true, is_default_source: 'ec2:DescribeVpcs', is_default_checked_at: '2026-12-15T00:00:00.000Z' };

const originalQuery = Client.prototype.query;
const recorded: Array<{ text: string; values?: unknown[] }> = [];
/** L-2: when set and it returns a value for a statement, that statement is answered with it (rows, or a thrown error) instead of Postgres. */
let cannedAnswer: ((text: string) => { rows: unknown[] } | Error | undefined) | null = null;

let seq = 0;
async function resource(org: Org, name: string, type: string, region: string, opts: { status?: string; metadata?: object | null; issues?: unknown[] } = {}) {
  seq += 1;
  const id = `${name}-${seq}-${org.orgId.slice(0, 8)}`;
  await pool.query(
    `INSERT INTO aws_resources (organization_id, resource_arn, resource_id, resource_name, resource_type, region, status, tags, metadata, compliance_issues)
     VALUES ($1, $2, $3, $3, $4, $5, $6, '{}', $7::jsonb, $8::jsonb)`,
    [org.orgId, `arn:aws:ec2:${region}:${org.accountId}:thing/${id}`, id, type, region, opts.status ?? 'running',
      opts.metadata === null ? null : JSON.stringify(opts.metadata ?? {}), JSON.stringify(opts.issues ?? [])]
  );
}

async function plan(org: Org, tier: string, subscription: { id: string; status: string } | null = null) {
  await pool.query(
    `UPDATE organizations SET subscription_tier = $2, stripe_subscription_id = $3, subscription_status = $4 WHERE id = $1`,
    [org.orgId, tier, subscription?.id ?? null, subscription?.status ?? 'active']
  );
}

async function workspaceOn(org: Org) {
  await pool.query(
    `INSERT INTO organization_feature_flags (organization_id, flag, enabled, set_by, note) VALUES ($1, 'multi_region_discovery', true, 'test', 'test')`,
    [org.orgId]
  );
}

async function vpcSet(org: Org) {
  await resource(org, 'default-vpc', 'vpc', 'us-east-1', { status: 'available', metadata: PROVEN });
  await resource(org, 'unproven-vpc', 'vpc', 'us-east-1', { status: 'available', metadata: {} });
  await resource(org, 'custom-vpc', 'vpc', 'us-east-1', { status: 'available', metadata: { ...PROVEN, is_default: false } });
  await resource(org, 'null-meta-vpc', 'vpc', 'us-east-1', { status: 'available', metadata: null });
}

async function get(org: Org, route: string) {
  const res = await harness.sendAs(org.orgId, org.viewer, 'GET', route);
  expect(res.status).toBe(200);
  return res.json();
}

let starterVpc: Org;
let enterprise: Org;
let freeTerminal: Org;
let heldStarter: Org;
let heldOffEarlier: Org;
let heldOnlyEarlier: Org;
let underByPlan: Org;
let overByPlan: Org;
let cleanStarter: Org;
let cleanFree: Org;
let cleanHeld: Org;
let cleanEnterprise: Org;
let otherOrg: Org;

beforeAll(async () => {
  Client.prototype.query = function (this: Client, ...args: unknown[]) {
    const arg = args[0] as string | { text?: string; values?: unknown[] };
    const text = typeof arg === 'string' ? arg : arg?.text ?? '';
    recorded.push({ text, values: (typeof arg === 'string' ? args[1] : arg?.values) as unknown[] | undefined });
    const canned = cannedAnswer?.(text);
    if (canned !== undefined) {
      const callback = args.find((a): a is (err: Error | null, res?: unknown) => void => typeof a === 'function');
      const result = canned instanceof Error ? canned : { command: 'SELECT', rowCount: canned.rows.length, rows: canned.rows, fields: [] };
      if (callback) {
        process.nextTick(() => (result instanceof Error ? callback(result) : callback(null, result)));
        return undefined;
      }
      return result instanceof Error ? Promise.reject(result) : Promise.resolve(result);
    }
    return (originalQuery as (...a: unknown[]) => any).apply(this, args);
  } as typeof Client.prototype.query;
  await ensureSharedFixtureTable(pool, 'aws_accounts');
  await harness.listen((app) => {
    app.use('/api/services/coverage', servicesCoverageRoutes);
    app.use('/api/services', servicesRoutes);
    app.use('/api/platform', platformRoutes);
    app.use('/api/aws-resources', awsResourcesRoutes);
    app.use('/api/infrastructure', infrastructureRoutes);
  });

  starterVpc = await connectedOrg();
  enterprise = await connectedOrg();
  for (const org of [starterVpc, enterprise]) {
    await vpcSet(org);
    await resource(org, 'fn', 'lambda', 'us-east-1', { status: 'active' });
    await resource(org, 'web', 'ec2', 'us-east-1', { issues: HIGH });
    await resource(org, 'gone', 'vpc', 'us-east-1', { status: 'terminated', metadata: PROVEN });
  }
  await plan(starterVpc, 'starter');

  freeTerminal = await connectedOrg();
  await plan(freeTerminal, 'starter', { id: 'sub_pr6a_terminal', status: 'canceled' });
  await workspaceOn(freeTerminal);
  await resource(freeTerminal, 'web', 'ec2', 'us-east-1', { issues: HIGH });
  await resource(freeTerminal, 'bucket', 's3', 'us-east-1', { status: 'active' });
  await resource(freeTerminal, 'fn', 'lambda', 'us-east-1', { status: 'active', issues: HIGH });
  await resource(freeTerminal, 'default-vpc', 'vpc', 'us-east-1', { status: 'available', metadata: PROVEN });
  await resource(freeTerminal, 'classic-lb', 'elb', 'us-east-1', { status: 'active' });
  await resource(freeTerminal, 'far-fn', 'lambda', 'ap-south-1', { status: 'active' });

  heldStarter = await connectedOrg();
  await plan(heldStarter, 'starter', { id: 'sub_pr6a_incomplete', status: 'incomplete' });
  await resource(heldStarter, 'web', 'ec2', 'us-east-1');
  await resource(heldStarter, 'fn', 'lambda', 'us-east-1', { status: 'active' });
  await resource(heldStarter, 'default-vpc', 'vpc', 'us-east-1', { status: 'available', metadata: PROVEN });
  await resource(heldStarter, 'queue', 'sqs', 'us-east-1', { status: 'active' });

  heldOffEarlier = await connectedOrg();
  await plan(heldOffEarlier, 'pro', { id: 'sub_pr6a_paused', status: 'paused' });
  await resource(heldOffEarlier, 'web', 'ec2', 'us-east-1');
  await resource(heldOffEarlier, 'fn', 'lambda', 'us-east-1', { status: 'active' });
  await resource(heldOffEarlier, 'eu-fn', 'lambda', 'eu-west-1', { status: 'active' });
  await resource(heldOffEarlier, 'eu-default-vpc', 'vpc', 'eu-west-1', { status: 'available', metadata: PROVEN });
  await resource(heldOffEarlier, 'eu-web', 'ec2', 'eu-west-1');

  heldOnlyEarlier = await connectedOrg();
  await plan(heldOnlyEarlier, 'pro', { id: 'sub_pr6a_paused_only_earlier', status: 'paused' });
  await resource(heldOnlyEarlier, 'web', 'ec2', 'us-east-1');
  await resource(heldOnlyEarlier, 'eu-fn', 'lambda', 'eu-west-1', { status: 'active' });
  await resource(heldOnlyEarlier, 'eu-queue', 'sqs', 'eu-west-1', { status: 'active' });

  underByPlan = await connectedOrg();
  await plan(underByPlan, 'starter', { id: 'sub_pr6a_under', status: 'canceled' });
  for (let i = 0; i < 18; i += 1) await resource(underByPlan, `web${i}`, 'ec2', 'us-east-1');
  for (let i = 0; i < 5; i += 1) await resource(underByPlan, `fn${i}`, 'lambda', 'us-east-1', { status: 'active' });

  overByPlan = await connectedOrg();
  await plan(overByPlan, 'free');
  for (let i = 0; i < 21; i += 1) await resource(overByPlan, `web${i}`, 'ec2', 'us-east-1');

  cleanStarter = await connectedOrg();
  await plan(cleanStarter, 'starter');
  await resource(cleanStarter, 'web', 'ec2', 'us-east-1', { issues: HIGH });
  await resource(cleanStarter, 'unproven-vpc', 'vpc', 'us-east-1', { status: 'available', metadata: {} });
  await resource(cleanStarter, 'custom-vpc', 'vpc', 'us-east-1', { status: 'available', metadata: { ...PROVEN, is_default: false } });
  await resource(cleanStarter, 'string-vpc', 'vpc', 'us-east-1', { status: 'available', metadata: { is_default: 'true' } });
  await resource(cleanStarter, 'null-meta-vpc', 'vpc', 'us-east-1', { status: 'available', metadata: null });
  await resource(cleanStarter, 'fn', 'lambda', 'us-east-1', { status: 'active' });
  await resource(cleanStarter, 'eu-web', 'ec2', 'eu-west-1', { issues: HIGH }); // D5 earlier-scan row: the scope is limited
  await resource(cleanStarter, 'eu-default-vpc', 'vpc', 'eu-west-1', { status: 'available', metadata: PROVEN }); // earlier scan wins

  cleanFree = await connectedOrg();
  await plan(cleanFree, 'free');
  await resource(cleanFree, 'web', 'ec2', 'us-east-1', { issues: HIGH });
  await resource(cleanFree, 'db', 'rds', 'us-east-1', { status: 'available' });
  await resource(cleanFree, 'bucket', 's3', 'eu-west-1', { status: 'active' });

  cleanHeld = await connectedOrg();
  await plan(cleanHeld, 'starter', { id: 'sub_pr6a_clean_held', status: 'incomplete' });
  await resource(cleanHeld, 'web', 'ec2', 'us-east-1');
  await resource(cleanHeld, 'vol', 'ebs', 'us-east-1', { status: 'available' });

  cleanEnterprise = await connectedOrg();
  await vpcSet(cleanEnterprise);
  await resource(cleanEnterprise, 'fn', 'lambda', 'us-east-1', { status: 'active', issues: HIGH });

  otherOrg = await connectedOrg();
  await plan(otherOrg, 'starter');
  await resource(otherOrg, 'web', 'ec2', 'us-east-1');
});

beforeEach(() => {
  jest.spyOn(AWSResourceDiscoveryService.prototype, 'discoverAllResources').mockResolvedValue({
    job_id: 'stub-job', resources_discovered: 0, resources_updated: 0, resources_deleted: 0, errors: [], warnings: [],
  } as any);
  jest.spyOn(awsCostService, 'getMonthlySpendWithFallback').mockResolvedValue(SPEND as any);
  jest.spyOn(stripeService, 'getSubscription').mockRejectedValue(Object.assign(new Error('no stripe in tests'), { name: 'StripeConnectionError' }));
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  cannedAnswer = null;
  jest.restoreAllMocks();
});

afterAll(async () => {
  Client.prototype.query = originalQuery;
  await harness.close(async (orgIds) => {
    for (const table of [...HOME_REGION_FIXTURE_TABLES, 'organization_feature_flags', 'resource_discovery_jobs']) {
      await pool.query(`DELETE FROM ${table} WHERE organization_id = ANY($1)`, [orgIds]);
    }
    await pool.query('DELETE FROM aws_accounts WHERE org_id = ANY($1)', [orgIds]);
  });
});

const reasonsOf = (list: { services: Array<{ name: string; not_counted_reason?: string; from_earlier_scan?: true }> }) =>
  Object.fromEntries(list.services.filter((s) => s.not_counted_reason || s.from_earlier_scan).map((s) => [s.name.replace(/-\d+-[0-9a-f]{8}$/, ''), s.not_counted_reason ?? 'from_earlier_scan']));

describe('starterVpc: a proven default VPC is out of the plan count, in every page total (D2)', () => {
  it('Billing, usage and the 402 count', async () => {
    const usage = (await getResourceUsage(starterVpc.orgId)).usage;
    expect(usage.awsResources).toBe(5);
    expect(usage).toMatchObject({ awsResourcesNotCountedDefaultVpcs: 1 });
    expect(usage).not.toHaveProperty('awsResourcesNotCounted');
    expect(usage).not.toHaveProperty('awsResourcesNotCountedNotOnPlan');
    expect(usage).not.toHaveProperty('awsResourcesNotCountedBillingHold');
    expect((await billingSummaryOf(starterVpc.orgId))!.usage.awsResources).toEqual({ used: 5, limit: 60, notCountedDefaultVpcs: 1 });
  });

  it('coverage, list, /stats and Dashboard keep it; only the proven row is marked', async () => {
    expect((await get(starterVpc, '/services/coverage')).coverage.total).toBe(6);
    const list = await get(starterVpc, '/services?page=1&limit=50');
    expect(list.pagination.total).toBe(6);
    expect(list.counts).toEqual({ needs_attention: 1, no_flagged_issues: 5 });
    expect(reasonsOf(list)).toEqual({ 'default-vpc': 'default_vpc' });
    expect((await get(starterVpc, '/services/stats')).stats.total).toBe(6);
    const dashboard = (await get(starterVpc, '/platform/stats/dashboard')).data;
    expect(dashboard.total_services).toBe(6);
    expect(dashboard).not.toHaveProperty('listed_resources');
  });
});

describe('enterprise: the same rows, nothing marked or left out (FD-3)', () => {
  it('every count includes every row; no marker; no new key', async () => {
    const usage = (await getResourceUsage(enterprise.orgId)).usage;
    expect(usage.awsResources).toBe(6);
    expect(Object.keys(usage).filter((k) => k.startsWith('awsResourcesNotCounted'))).toEqual([]);
    expect((await billingSummaryOf(enterprise.orgId))!.usage.awsResources).toEqual({ used: 6, limit: null });
    const list = await get(enterprise, '/services?page=1&limit=50');
    expect(reasonsOf(list)).toEqual({});
    expect(list.counts).toEqual({ needs_attention: 1, no_flagged_issues: 5 });
  });
});

describe('freeTerminal: not on plan (canceled subscription, no hold), multi-region on', () => {
  it('Billing: not_on_plan only (a VPC off the plan is never default_vpc)', async () => {
    expect((await billingSummaryOf(freeTerminal.orgId))!.usage.awsResources).toEqual({ used: 2, limit: 20, notCountedNotOnPlan: 4 });
  });

  it('list markers, counts.not_on_plan under filters (present, 0 when none), page totals', async () => {
    const list = await get(freeTerminal, '/services?page=1&limit=50');
    expect(reasonsOf(list)).toEqual({ fn: 'not_on_plan', 'default-vpc': 'not_on_plan', 'classic-lb': 'not_on_plan', 'far-fn': 'not_on_plan' });
    expect(list.pagination.total).toBe(6);
    // The Lambda's finding is in neither count: the rows left out are in no page total.
    expect(list.counts).toEqual({ needs_attention: 1, no_flagged_issues: 1, not_on_plan: 4 });
    expect((await get(freeTerminal, '/services?page=1&limit=50&type=ec2')).counts).toEqual({ needs_attention: 1, no_flagged_issues: 0, not_on_plan: 0 });
    expect((await get(freeTerminal, '/services?page=1&limit=50&type=load%20balancer')).counts).toEqual({ needs_attention: 0, no_flagged_issues: 0, not_on_plan: 1 });
    expect((await get(freeTerminal, '/services?page=1&limit=50&needs_attention=true')).counts.not_on_plan).toBe(1);
    // A filter no row passes: the counts are 0 and Q6's presence is still answered (on its own statement).
    const none = await get(freeTerminal, '/services?page=1&limit=50&type=sqs');
    expect(none.pagination.total).toBe(0);
    expect(none.counts).toEqual({ needs_attention: 0, no_flagged_issues: 0, not_on_plan: 0 });
    expect((await get(cleanFree, '/services?page=1&limit=50&type=sqs')).counts).toEqual({ needs_attention: 0, no_flagged_issues: 0 });
    expect((await get(freeTerminal, '/services/coverage')).coverage.total).toBe(2);
    const dashboard = (await get(freeTerminal, '/platform/stats/dashboard')).data;
    expect(dashboard).toMatchObject({ total_services: 2, listed_resources: 6 });
  });

  it('the list still reads the inventory in one statement: rows, total, counts and Q6 presence share one snapshot', async () => {
    const start = recorded.length;
    expect((await get(freeTerminal, '/services?page=1&limit=50&type=ec2')).counts.not_on_plan).toBe(0);
    expect(recorded.slice(start).filter((r) => /FROM aws_resources/.test(r.text))).toHaveLength(1);
  });

  it('/stats: totals leave them out; a region whose only rows are not on plan stays a ?region value (PR-1 exception)', async () => {
    const { stats } = await get(freeTerminal, '/services/stats');
    expect(stats.total).toBe(2);
    expect(stats.needs_attention).toBe(1);
    expect(stats.regions).toEqual([{ region: 'us-east-1', count: 5 }, { region: 'ap-south-1', count: 1 }]);
    expect((await get(freeTerminal, '/services?page=1&limit=50&region=ap-south-1')).pagination.total).toBe(1);
  });
});

describe('heldStarter: billing hold, never not_on_plan', () => {
  it('Billing, markers and counts', async () => {
    expect((await billingSummaryOf(heldStarter.orgId))!.usage.awsResources).toEqual({ used: 1, limit: 20, notCountedBillingHold: 3 });
    const list = await get(heldStarter, '/services?page=1&limit=50');
    expect(reasonsOf(list)).toEqual({ fn: 'billing_hold', 'default-vpc': 'billing_hold', queue: 'billing_hold' });
    expect(list.counts).toEqual({ needs_attention: 0, no_flagged_issues: 1, billing_hold: 3 });
    expect((await get(heldStarter, '/services/coverage')).coverage.total).toBe(1);
    expect((await get(heldStarter, '/services/stats')).stats.total).toBe(1);
    expect((await get(heldStarter, '/platform/stats/dashboard')).data).toMatchObject({ total_services: 1, listed_resources: 4 });
  });

  it('/stats: the regions facet includes the held rows (PR-6b "anything listed?", review N-6): sum 4 = the unfiltered list total, total 1', async () => {
    const { stats } = await get(heldStarter, '/services/stats');
    expect(stats.total).toBe(1);
    expect(stats.regions).toEqual([{ region: 'us-east-1', count: 4 }]);
    const sum = stats.regions.reduce((n: number, r: { count: number }) => n + r.count, 0);
    expect(sum).toBe((await get(heldStarter, '/services?page=1&limit=50')).pagination.total);
  });
});

describe('heldOffEarlier: earlier scan first, each row left out once (T6)', () => {
  it('Billing / usage', async () => {
    expect((await getResourceUsage(heldOffEarlier.orgId)).usage).toMatchObject({ awsResources: 1, awsResourcesNotCounted: 3, awsResourcesNotCountedBillingHold: 1 });
    expect((await billingSummaryOf(heldOffEarlier.orgId))!.usage.awsResources).toEqual({ used: 1, limit: 20, notCountedFromEarlierScans: 3, notCountedBillingHold: 1 });
  });

  it('coverage total, earlier_regions unchanged; list: earlier-scan rows keep their own flag and get no reason', async () => {
    const { coverage } = await get(heldOffEarlier, '/services/coverage');
    expect(coverage.total).toBe(1);
    expect(coverage.earlier_regions).toEqual([{ region: 'eu-west-1', resources: 3, last_success_at: null, former_home: false }]);
    const list = await get(heldOffEarlier, '/services?page=1&limit=50');
    expect(reasonsOf(list)).toEqual({ fn: 'billing_hold', 'eu-fn': 'from_earlier_scan', 'eu-default-vpc': 'from_earlier_scan', 'eu-web': 'from_earlier_scan' });
    expect(list.services.filter((s: object) => 'from_earlier_scan' in s && 'not_counted_reason' in s)).toEqual([]);
    expect(list.counts).toEqual({ needs_attention: 0, no_flagged_issues: 1, from_earlier_scan: 3, billing_hold: 1 });
    expect((await get(heldOffEarlier, '/services/stats')).stats.total).toBe(1);
  });

  it('heldOnlyEarlier: every held-type row is from an earlier scan, so counts has no billing_hold key (Q6, M16b)', async () => {
    const list = await get(heldOnlyEarlier, '/services?page=1&limit=50');
    expect(reasonsOf(list)).toEqual({ 'eu-fn': 'from_earlier_scan', 'eu-queue': 'from_earlier_scan' });
    expect(list.counts).toEqual({ needs_attention: 0, no_flagged_issues: 1, from_earlier_scan: 2 });
    expect((await get(heldOnlyEarlier, '/services?page=1&limit=50&type=ec2')).counts).not.toHaveProperty('billing_hold');
    expect((await billingSummaryOf(heldOnlyEarlier.orgId))!.usage.awsResources).toEqual({ used: 1, limit: 20, notCountedFromEarlierScans: 2 });
  });
});

describe('Dashboard service_health leaves marked rows out (L-1: stats.controller.ts healthy and no-lifecycle counts)', () => {
  // healthy = kept rows in a healthy state minus kept no-lifecycle rows among them;
  // unhealthy = total_services - healthy - kept rows without a lifecycle state.
  it('freeTerminal (not_on_plan rows): web (ec2, running) and bucket (s3, no lifecycle) only', async () => {
    const dashboard = (await get(freeTerminal, '/platform/stats/dashboard')).data;
    expect(dashboard).toMatchObject({ total_services: 2, listed_resources: 6 });
    expect(dashboard.service_health).toEqual({ healthy: 1, unhealthy: 0 });
  });

  it('heldStarter (billing_hold rows, a held VPC among them): web (ec2, running) only', async () => {
    const dashboard = (await get(heldStarter, '/platform/stats/dashboard')).data;
    expect(dashboard).toMatchObject({ total_services: 1, listed_resources: 4 });
    expect(dashboard.service_health).toEqual({ healthy: 1, unhealthy: 0 });
  });
});

describe('the 402s use the plan count (D2, Q1); body as before (FD-1 (d), G-4)', () => {
  const routes: Array<[string, string]> = [['GET', '/aws-resources'], ['GET', '/infrastructure'], ['POST', '/aws-resources/discover'], ['POST', '/services/discover']];

  it('underByPlan: 23 rows, 18 counted of 20: no 402 on any of the four checkDiscoveryLimit routes', async () => {
    expect((await getResourceUsage(underByPlan.orgId)).usage).toMatchObject({ awsResources: 18, awsResourcesNotCountedNotOnPlan: 5 });
    for (const [method, route] of routes) {
      const res = await harness.sendAs(underByPlan.orgId, underByPlan.owner, method, route);
      expect([method, route, res.status]).not.toEqual([method, route, 402]);
    }
  });

  it('overByPlan: 21 of 20: 402 on all four, the body exactly as before', async () => {
    for (const [method, route] of routes) {
      const res = await harness.sendAs(overByPlan.orgId, overByPlan.owner, method, route);
      expect(res.status).toBe(402);
      expect(await res.json()).toEqual({
        success: false,
        error: 'Resource limit reached',
        code: 'RESOURCE_LIMIT_REACHED',
        details: { resourceType: 'aws_resources', currentUsage: 21, maxLimit: 20, tier: 'free', message: 'You have reached your AWS resources limit (21/20). Upgrade to add more AWS resources.' },
        upgrade: expect.objectContaining({ currentLimit: 20, nextTier: 'starter', nextLimit: 60 }),
      });
    }
  });
});

describe('an unreadable plan count keeps today\'s behaviour, never 0 (L-2: founder ruling 2; plan-count.repository.ts parseInt(row.count))', () => {
  /** The plan-count statement (countPlanResources): the only one that reads `AS default_vpcs`. */
  const isPlanCount = (text: string) => /AS default_vpcs/.test(text) && /FROM aws_resources/.test(text);

  it('a row without a readable count: used is NaN (Billing JSON null, never 0), no 402 on any of the four routes', async () => {
    // overByPlan holds 21 rows of a 20 limit: with a readable count every route below answers 402.
    for (const unreadable of [{}, { count: null, billing_hold: null, not_on_plan: null, default_vpcs: null }]) {
      cannedAnswer = (text) => (isPlanCount(text) ? { rows: [unreadable] } : undefined);
      const usage = (await getResourceUsage(overByPlan.orgId)).usage;
      expect(usage.awsResources).toBeNaN();
      expect(Object.keys(usage).filter((k) => k.startsWith('awsResourcesNotCounted'))).toEqual([]);
      const billing = (await billingSummaryOf(overByPlan.orgId))!.usage.awsResources!;
      expect(billing.used).toBeNaN();
      // What the Billing page receives (res.json): null, never 0.
      expect(JSON.parse(JSON.stringify(billing))).toEqual({ used: null, limit: 20 });
      for (const [method, route] of [['GET', '/aws-resources'], ['GET', '/infrastructure'], ['POST', '/aws-resources/discover'], ['POST', '/services/discover']]) {
        const res = await harness.sendAs(overByPlan.orgId, overByPlan.owner, method, route);
        expect([method, route, res.status]).not.toEqual([method, route, 402]);
        expect([method, route, res.status]).not.toEqual([method, route, 500]);
      }
    }
    expect(recorded.some((r) => isPlanCount(r.text))).toBe(true);
  });

  it('a count statement that throws: 500 "Failed to verify resource limits" on every route; Billing awsResources null (never 0)', async () => {
    cannedAnswer = (text) => (isPlanCount(text) ? Object.assign(new Error('plan count failed'), { code: '57014' }) : undefined);
    for (const [method, route] of [['GET', '/aws-resources'], ['GET', '/infrastructure'], ['POST', '/aws-resources/discover'], ['POST', '/services/discover']]) {
      const res = await harness.sendAs(overByPlan.orgId, overByPlan.owner, method, route);
      expect([method, route, res.status]).toEqual([method, route, 500]);
      expect(await res.json()).toEqual({ success: false, error: 'Failed to verify resource limits' });
    }
    await expect(getResourceUsage(overByPlan.orgId)).rejects.toThrow('plan count failed');
    expect((await billingSummaryOf(overByPlan.orgId))!.usage.awsResources).toBeNull();
  });
});

// ─── Q5: byte-identical to before when nothing is marked ─────────────────────

/** The pre-PR-6a count (subscription.middleware.ts at 38fcb01a, verbatim statements). */
async function countAsBefore(db: { query(t: string, v?: unknown[]): Promise<{ rows: any[] }> }, organizationId: string, scope: DiscoveryScope) {
  const total = await db.query(`SELECT COUNT(*) FROM aws_resources WHERE organization_id = $1 AND status != 'terminated'${resourceInScopeSql(scope)}`, [organizationId]);
  const notCounted = scope.limited
    ? Number((await db.query(`SELECT COUNT(*) FROM aws_resources WHERE organization_id = $1 AND status != 'terminated'${resourceOutOfScopeSql(scope)}`, [organizationId])).rows[0].count)
    : 0;
  return { used: parseInt(total.rows[0].count), notCountedFromEarlierScans: notCounted, notCountedBillingHold: 0, notCountedNotOnPlan: 0, notCountedDefaultVpcs: 0 };
}

/** Every PR-6a condition as it was before: no filter, no reason, the old count. */
function asBeforePr6a() {
  jest.spyOn(planCount, 'countPlanResources').mockImplementation((db, orgId, scope) => countAsBefore(db, orgId, scope));
  jest.spyOn(planCount, 'planPageFilterSql').mockReturnValue('');
  jest.spyOn(planCount, 'planCountFilterSql').mockReturnValue('');
  jest.spyOn(planCount, 'retainedConditionOn').mockReturnValue('FALSE');
  jest.spyOn(planCount, 'holdConditionOn').mockReturnValue('FALSE');
  jest.spyOn(planCount, 'notOnPlanConditionOn').mockReturnValue('FALSE');
  jest.spyOn(planCount, 'notCountedReasonOf').mockReturnValue(null);
}

const ROUTES = [
  '/services/coverage',
  '/services?page=1&limit=50',
  '/services?page=1&limit=50&type=vpc',
  '/services?page=1&limit=50&needs_attention=true',
  '/services?page=1&limit=50&region=eu-west-1',
  '/services/stats',
  '/platform/stats/dashboard',
];

async function everyResponse(org: Org): Promise<string> {
  const out: Record<string, unknown> = {
    usage: await getResourceUsage(org.orgId),
    billing: await billingSummaryOf(org.orgId),
  };
  for (const route of ROUTES) out[route] = await get(org, route);
  for (const [method, route] of [['GET', '/aws-resources'], ['GET', '/infrastructure']]) {
    const res = await harness.sendAs(org.orgId, org.owner, method, route);
    out[`${method} ${route}`] = res.status === 402 ? await res.json() : res.status;
  }
  // Volatile by nature, the same either way: the coverage read time.
  return JSON.stringify(out).replace(/"(checked_at|as_of|generated_at)":"[^"]*"/g, '"$1":"-"');
}

describe('Q5: with nothing to mark, every response is byte-identical to the pre-PR-6a computation', () => {
  it.each([
    ['cleanStarter (limited plan, D5 earlier-scan rows, unproven / false / "true" / NULL VPCs)', () => cleanStarter],
    ['cleanFree (Free, Free types only)', () => cleanFree],
    ['cleanHeld (a hold, Free types only)', () => cleanHeld],
    ['cleanEnterprise (Enterprise, a proven default VPC)', () => cleanEnterprise],
    ['overByPlan (the 402 body)', () => overByPlan],
  ])('%s', async (_label, orgOf) => {
    const org = orgOf();
    const now = await everyResponse(org);
    asBeforePr6a();
    const before = await everyResponse(org);
    jest.restoreAllMocks();
    expect(now).toBe(before);
    // Not vacuous: no PR-6a key anywhere, and the plan conditions were really in the statements.
    expect(now).not.toMatch(/not_counted_reason|not_on_plan|billing_hold|listed_resources|notCounted(DefaultVpcs|NotOnPlan|BillingHold)|awsResourcesNotCounted[A-Z]/);
  });

  it('not vacuous: the comparison tells a marked workspace apart', async () => {
    const now = await everyResponse(starterVpc);
    asBeforePr6a();
    const before = await everyResponse(starterVpc);
    expect(now).not.toBe(before);
  });

  it('the always-on conditions are in the statements of a workspace with nothing to mark (one count path)', async () => {
    const start = recorded.length;
    await getResourceUsage(cleanEnterprise.orgId);
    await get(cleanEnterprise, '/services/stats');
    await get(cleanEnterprise, '/platform/stats/dashboard');
    const texts = recorded.slice(start).map((r) => r.text);
    expect(texts.filter((t) => t.includes('IS NOT TRUE') && /FROM aws_resources/.test(t)).length).toBeGreaterThanOrEqual(4);
  });
});

describe('two organizations, the same VPC ARN: the DescribeVpcs write and Q6 presence stay in each organization (L-3, N-5)', () => {
  const VPC_ID = 'vpc-0123456789abcdef0';
  const EARLIER_FALSE = { source: 'resource-explorer', service: 'ec2', tags_state: 'observed', is_default: false, is_default_source: 'ec2:DescribeVpcs', is_default_checked_at: '2026-12-01T00:00:00.000Z' };

  async function row(org: Org, arn: string, type: string, status: string, metadata: object) {
    await pool.query(
      `INSERT INTO aws_resources (organization_id, resource_arn, resource_id, resource_name, resource_type, region, status, tags, metadata, compliance_issues)
       VALUES ($1, $2, $3, $3, $4, 'us-east-1', $5, '{}', $6::jsonb, '[]')`,
      [org.orgId, arn, arn.split('/').pop(), type, status, JSON.stringify(metadata)]
    );
  }
  const rowsOf = async (org: Org) =>
    (await pool.query(`SELECT to_jsonb(r) AS r FROM aws_resources r WHERE organization_id = $1 ORDER BY resource_arn`, [org.orgId])).rows.map((x) => x.r);

  /** Org A's Resource Explorer pass in us-east-1, Resource Explorer listing the shared VPC, DescribeVpcs answering it is the default. */
  async function inventoryOrgA(orgA: Org, sharedArn: string) {
    const service = new AWSResourceDiscoveryService(pool);
    const explorer = (service as any).resourceExplorer;
    const entry: NormalizedResourceEntry = { arn: sharedArn, resourceType: 'vpc' as any, region: 'us-east-1', service: 'ec2', tags: {}, tagsState: 'observed' };
    explorer.indexState = jest.fn().mockResolvedValue({ state: 'indexed' });
    explorer.defaultView = jest.fn().mockResolvedValue({ state: 'view', viewArn: `arn:aws:resource-explorer-2:us-east-1:${orgA.accountId}:view/default/00000000-0000-0000-0000-000000000000` });
    explorer.search = jest.fn().mockResolvedValue({ success: true, complete: false, resources: [{ arn: sharedArn }] });
    explorer.normalize = jest.fn().mockReturnValue({ allArns: [sharedArn], genericEntries: [entry] });
    const ec2 = { send: jest.fn().mockResolvedValue({ Vpcs: [{ VpcId: VPC_ID, IsDefault: true }] }) };
    const client = await pool.connect();
    try {
      await (service as any).inventoryResourceExplorer({
        organizationId: orgA.orgId,
        region: 'us-east-1',
        clients: { ec2, resourceExplorer: {} },
        fenced: <T>(fn: (c: typeof client) => Promise<T>) => fn(client),
        scan: { checkpoint: () => undefined },
        connection: 'test',
        tier: 'starter',
        allowedTypes: [],
        totals: { created: 0, updated: 0 },
        errors: [] as string[],
        warnings: [] as string[],
        outcomes: {},
        ownListedArns: new Set<string>(),
        ebsArnsFound: new Set<string>(),
        checkBackupEvidence: async () => ({}),
      }, ['vpc', 'dynamodb', 'lambda']);
    } finally {
      client.release();
    }
    expect(ec2.send).toHaveBeenCalledTimes(1);
  }

  it('org A\'s proof is written on org A\'s row only; org B\'s row with the same ARN, its markers and its Q6 counts are untouched', async () => {
    // Two workspaces connected to the same AWS account: the same VPC ARN in both.
    const orgA = await connectedOrg();
    const orgB = await connectedOrg();
    const sharedArn = `arn:aws:ec2:us-east-1:${orgA.accountId}:vpc/${VPC_ID}`;
    await plan(orgA, 'starter');
    await row(orgA, sharedArn, 'vpc', 'available', { source: 'resource-explorer', service: 'ec2', tags_state: 'observed' });
    await row(orgA, `arn:aws:ec2:us-east-1:${orgA.accountId}:instance/i-1234567890abcdef0`, 'ec2', 'running', {});
    // Org B: effective Free (canceled Starter), so its VPC and Lambda are not_on_plan (marked rows,
    // Q6 presence true); its VPC carries its own earlier proof, false.
    await plan(orgB, 'starter', { id: 'sub_pr6a_two_orgs_b', status: 'canceled' });
    await row(orgB, sharedArn, 'vpc', 'available', EARLIER_FALSE);
    await row(orgB, `arn:aws:lambda:us-east-1:${orgA.accountId}:function/shared-fn`, 'lambda', 'active', {});
    await row(orgB, `arn:aws:ec2:us-east-1:${orgA.accountId}:instance/i-1234567890abcdef0`, 'ec2', 'running', {});

    const bRowsBefore = await rowsOf(orgB);
    const bListBefore = await get(orgB, '/services?page=1&limit=50');
    const bBillingBefore = (await billingSummaryOf(orgB.orgId))!.usage.awsResources;
    expect(reasonsOf(bListBefore)).toEqual({ [VPC_ID]: 'not_on_plan', 'shared-fn': 'not_on_plan' });
    expect(bListBefore.counts).toEqual({ needs_attention: 0, no_flagged_issues: 1, not_on_plan: 2 });
    expect(bBillingBefore).toEqual({ used: 1, limit: 20, notCountedNotOnPlan: 2 });
    // Org A before: nothing marked; B's marked rows give A no Q6 key.
    expect((await get(orgA, '/services?page=1&limit=50')).counts).toEqual({ needs_attention: 0, no_flagged_issues: 2 });

    const start = recorded.length;
    await inventoryOrgA(orgA, sharedArn);
    // No statement of org A's pass names org B.
    expect(recorded.slice(start).filter((r) => (r.values ?? []).includes(orgB.orgId))).toEqual([]);

    // Org A: the proof on its own row.
    const [aVpc] = (await pool.query(`SELECT metadata FROM aws_resources WHERE organization_id = $1 AND resource_arn = $2`, [orgA.orgId, sharedArn])).rows;
    expect(aVpc.metadata).toMatchObject({ is_default: true, is_default_source: 'ec2:DescribeVpcs' });
    expect((await billingSummaryOf(orgA.orgId))!.usage.awsResources).toEqual({ used: 1, limit: 60, notCountedDefaultVpcs: 1 });
    const aList = await get(orgA, '/services?page=1&limit=50');
    expect(reasonsOf(aList)).toEqual({ [VPC_ID]: 'default_vpc' });
    // Q6 across organizations: org B's not_on_plan rows never make org A's counts carry the key.
    expect(aList.counts).toEqual({ needs_attention: 0, no_flagged_issues: 2 });
    expect(aList.counts).not.toHaveProperty('billing_hold');

    // Org B: every row byte-for-byte as before (metadata, updated_at, last_synced_at), the same markers and counts.
    expect(await rowsOf(orgB)).toEqual(bRowsBefore);
    const bListAfter = await get(orgB, '/services?page=1&limit=50');
    expect(reasonsOf(bListAfter)).toEqual({ [VPC_ID]: 'not_on_plan', 'shared-fn': 'not_on_plan' });
    expect(bListAfter.counts).toEqual(bListBefore.counts);
    expect((await billingSummaryOf(orgB.orgId))!.usage.awsResources).toEqual(bBillingBefore);
  });
});

describe('tenant isolation', () => {
  it('otherOrg reads only its own rows; no statement during its requests names another organization', async () => {
    const start = recorded.length;
    expect((await getResourceUsage(otherOrg.orgId)).usage.awsResources).toBe(1);
    expect((await get(otherOrg, '/services?page=1&limit=50')).counts).toEqual({ needs_attention: 0, no_flagged_issues: 1 });
    expect((await get(otherOrg, '/services/coverage')).coverage.total).toBe(1);
    expect((await get(otherOrg, '/services/stats')).stats.total).toBe(1);
    expect((await get(otherOrg, '/platform/stats/dashboard')).data.total_services).toBe(1);
    // N-5: every other workspace, marked ones included (not only the first five).
    const others = [starterVpc, enterprise, freeTerminal, heldStarter, heldOffEarlier, heldOnlyEarlier, underByPlan, overByPlan, cleanStarter, cleanFree, cleanHeld, cleanEnterprise].map((o) => o.orgId);
    const leaked = recorded.slice(start).filter((r) => (r.values ?? []).some((v) => others.includes(v as string)));
    expect(leaked).toEqual([]);
    const planStatements = recorded.slice(start).filter((r) => r.text.includes('IS NOT TRUE') || r.text.includes('IS TRUE'));
    expect(planStatements.length).toBeGreaterThan(0);
    for (const statement of planStatements) expect(statement.values?.[0]).toBe(otherOrg.orgId);
  });
});
