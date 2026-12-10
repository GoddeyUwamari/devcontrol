/**
 * Multi-region default-on PR-1: what is counted while multi-region discovery is OFF
 * (founder rulings D5, OD-2, OD-4, OD-5), over the real routes and live Postgres.
 *
 * Four workspaces get the same inventory (home region us-east-1):
 *   home-ec2   EC2 in us-east-1 with a HIGH finding     counted, needs attention
 *   eu-ec2     EC2 in eu-west-1 with a HIGH finding     from an earlier scan
 *   ap-db      RDS in ap-south-1                        from an earlier scan
 *   gone       EC2 in eu-west-1, terminated             never listed
 *   bucket     S3 in us-west-2                          counted (S3 is checked everywhere)
 *   cdn        CloudFront, global                       counted
 * and three account findings: a security-group finding in eu-west-1 (from an earlier
 * scan), one in us-east-1, and an IAM finding with no region.
 *
 *   off     no workspace row: multi-region off (never on);
 *   killed  workspace row ON, the platform switch read OFF (the kill). The switch row is
 *           never written here: the resolver's one statement is answered with
 *           global_enabled = false for this workspace only, at the driver;
 *   on      workspace row ON, the switch as seeded: multi-region on, nothing filtered;
 *   moved   off, and its home region moved to us-west-2 (PR 3c): the former home us-east-1
 *           is out of every count too, flagged former_home, and keeps its own count.
 *
 * Checked: every in-scope count leaves the earlier-scan rows out (plan usage, coverage total,
 * Services stats and list counts, dashboard, legacy stats, AI inventory totals, open
 * account-finding counts); every row and finding stays listed, marked from_earlier_scan;
 * the home region's figures are unchanged; spend is never filtered by region; with
 * multi-region on no statement carries the scope predicate.
 *
 * Fix round 1 (review pr1-kill-switch-review.md):
 *   H-1 / FD-3, M-1 / FD-1  the list's counts.from_earlier_scan counts the marked rows of exactly
 *                           the set pagination.total counts, for every filter combination;
 *   M-2 / FD-2              coverage.multi_region_setting { stored: true, effective: false } only
 *                           when the stored setting is on and the effective one off (with or
 *                           without earlier-scan rows: `killedClean` has none); absent for a
 *                           stored-off workspace (`storedOff`, killed too), a never-on one, and on;
 *   M-3                     the AI config checks and resource types in the same scope as the
 *                           pages' counts;
 *   review RV03             the dashboard's healthy and unhealthy counts are in scope.
 */
import { Client } from 'pg';
import awsRoutes from '../aws.routes';
import servicesRoutes from '../services.routes';
import servicesCoverageRoutes from '../services-coverage.routes';
import platformRoutes from '../platform.routes';
import awsResourcesRoutes from '../awsResources.routes';
import accountSecurityFindingsRoutes from '../account-security-findings.routes';
import { AWSResourceDiscoveryService } from '../../services/awsResourceDiscovery';
import awsCostService from '../../services/aws-cost.service';
import { getResourceUsage } from '../../middleware/subscription.middleware';
import { billingSummaryOf } from '../../services/billing-summary.service';
import { createEvidenceBasis } from '../../services/ai/evidence/basis';
import { summarizeComplianceFindings } from '../../services/ai/evidence/providers/security';
import { AIChatContextRepository } from '../../repositories/ai-chat-context.repository';
import { MULTI_REGION_SWITCH_STATEMENT } from '../../repositories/multi-region-switch.repository';
import { createRoleGateHarness } from './role-gate-harness';
import { ensureSharedFixtureTable } from './shared-fixture-tables';
import { HOME_REGION_FIXTURE_TABLES, homeRegionRouteFixtures, type Org } from './home-region-route-fixtures';

const harness = createRoleGateHarness('mr-kill-switch-d5');
const { pool } = harness;
const { connectedOrg, put } = homeRegionRouteFixtures(harness);

const HIGH = [{ severity: 'high', category: 'public_access', issue: 'Placeholder finding', recommendation: 'r', provenance: 'OBSERVED' }];
const SCOPE_PREDICATE = "IN ('s3', 'cloudfront') OR";
const SPEND = { amount: 123.45, source: 'cost_explorer' as const, estimateCoverage: null };

// The driver-level kill: the resolver's statement, for the killed workspace only.
const originalQuery = Client.prototype.query;
const killedOrgs = new Set<string>();
const recorded: string[] = [];

let seq = 0;
async function resource(org: Org, name: string, type: string, region: string, status = 'running', issues: unknown[] = []) {
  seq += 1;
  const id = `${name}-${seq}-${org.orgId.slice(0, 8)}`;
  await pool.query(
    `INSERT INTO aws_resources (organization_id, resource_arn, resource_id, resource_name, resource_type, region, status, tags, metadata, compliance_issues)
     VALUES ($1, $2, $3, $3, $4, $5, $6, '{}', '{}', $7::jsonb)`,
    [org.orgId, `arn:aws:${type}:${region}:${org.accountId}:thing/${id}`, id, type, region, status, JSON.stringify(issues)]
  );
}

async function finding(org: Org, key: string, category: 'networking' | 'iam', region: string | null) {
  await pool.query(
    `INSERT INTO account_security_findings (organization_id, finding_key, category, severity, title, recommendation, resource_identifier, region)
     VALUES ($1, $2, $3, 'high', 'Placeholder', 'r', $5, $4)`,
    [org.orgId, `${key}-${org.orgId.slice(0, 8)}`, category, region, `${key}-${org.orgId.slice(0, 8)}`]
  );
}

async function seed(org: Org) {
  await resource(org, 'home-ec2', 'ec2', 'us-east-1', 'running', HIGH);
  await resource(org, 'eu-ec2', 'ec2', 'eu-west-1', 'running', HIGH);
  await resource(org, 'ap-db', 'rds', 'ap-south-1', 'available');
  await resource(org, 'gone', 'ec2', 'eu-west-1', 'terminated');
  await resource(org, 'bucket', 's3', 'us-west-2', 'active');
  await resource(org, 'cdn', 'cloudfront', 'global', 'active');
  await finding(org, 'sg-eu', 'networking', 'eu-west-1');
  await finding(org, 'sg-home', 'networking', 'us-east-1');
  await finding(org, 'iam', 'iam', null);
}

async function workspaceOn(org: Org, enabled = true) {
  await pool.query(
    `INSERT INTO organization_feature_flags (organization_id, flag, enabled, set_by, note) VALUES ($1, 'multi_region_discovery', $2, 'test', 'test')`,
    [org.orgId, enabled]
  );
}

/** No resource from an earlier scan: the home region's EC2, an S3 bucket in another region, CloudFront. */
async function seedClean(org: Org) {
  await resource(org, 'home-ec2', 'ec2', 'us-east-1', 'running', HIGH);
  await resource(org, 'bucket', 's3', 'us-west-2', 'active');
  await resource(org, 'cdn', 'cloudfront', 'global', 'active');
}

async function get(org: Org, route: string) {
  const res = await harness.sendAs(org.orgId, org.viewer, 'GET', route);
  expect(res.status).toBe(200);
  return res.json();
}

let off: Org;
let killed: Org;
let on: Org;
let moved: Org;
let killedClean: Org;
let storedOff: Org;
let neverOnClean: Org;

beforeAll(async () => {
  Client.prototype.query = function (this: Client, ...args: unknown[]) {
    const arg = args[0] as string | { text?: string; values?: unknown[] };
    const text = typeof arg === 'string' ? arg : arg?.text ?? '';
    const values = (typeof arg === 'string' ? args[1] : arg?.values) as unknown[] | undefined;
    recorded.push(text);
    const run = originalQuery as (...a: unknown[]) => any;
    if (text !== MULTI_REGION_SWITCH_STATEMENT || !killedOrgs.has(values?.[0] as string)) return run.apply(this, args);
    const killed = (r: { rows: Array<Record<string, unknown>> }) => ({ ...r, rows: r.rows.map((row) => ({ ...row, global_enabled: false })) });
    // pg-pool's pool.query passes a callback; a client's own query returns a promise.
    const last = args[args.length - 1];
    if (typeof last === 'function') {
      const callback = last as (err: Error | null, r?: { rows: Array<Record<string, unknown>> }) => void;
      return run.apply(this, [...args.slice(0, -1), (err: Error | null, r?: { rows: Array<Record<string, unknown>> }) => callback(err, r && killed(r))]);
    }
    return run.apply(this, args).then(killed);
  } as typeof Client.prototype.query;
  await ensureSharedFixtureTable(pool, 'aws_accounts');
  await harness.listen((app) => {
    app.use('/api/aws', awsRoutes);
    app.use('/api/services/coverage', servicesCoverageRoutes);
    app.use('/api/services', servicesRoutes);
    app.use('/api/platform', platformRoutes);
    app.use('/api/aws-resources', awsResourcesRoutes);
    app.use('/api/security/account-findings', accountSecurityFindingsRoutes);
  });
  off = await connectedOrg();
  killed = await connectedOrg();
  on = await connectedOrg();
  moved = await connectedOrg();
  for (const org of [off, killed, on, moved]) await seed(org);
  await workspaceOn(killed);
  await workspaceOn(on);
  killedOrgs.add(killed.orgId);
  // FD-2: stored on + killed, with no earlier-scan row; stored off (killed too); never on.
  killedClean = await connectedOrg();
  storedOff = await connectedOrg();
  neverOnClean = await connectedOrg();
  for (const org of [killedClean, storedOff, neverOnClean]) await seedClean(org);
  await workspaceOn(killedClean);
  await workspaceOn(storedOff, false);
  killedOrgs.add(killedClean.orgId);
  killedOrgs.add(storedOff.orgId);
});

beforeEach(() => {
  jest.spyOn(AWSResourceDiscoveryService.prototype, 'discoverAllResources').mockResolvedValue({
    job_id: 'stub-job', resources_discovered: 0, resources_updated: 0, resources_deleted: 0, errors: [], warnings: [],
  } as any);
  jest.spyOn(awsCostService, 'getMonthlySpendWithFallback').mockResolvedValue(SPEND as any);
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => jest.restoreAllMocks());

afterAll(async () => {
  Client.prototype.query = originalQuery;
  await harness.close(async (orgIds) => {
    for (const table of [...HOME_REGION_FIXTURE_TABLES, 'account_security_findings', 'resource_discovery_jobs']) {
      await pool.query(`DELETE FROM ${table} WHERE organization_id = ANY($1)`, [orgIds]);
    }
    await pool.query('DELETE FROM aws_accounts WHERE org_id = ANY($1)', [orgIds]);
  });
});

const EARLIER = [
  { region: 'ap-south-1', resources: 1, last_success_at: null, former_home: false },
  { region: 'eu-west-1', resources: 1, last_success_at: null, former_home: false },
];

describe.each([
  ['multi-region off (no workspace row)', () => off],
  ['the kill (workspace row on, platform switch off)', () => killed],
])('%s', (_label, orgOf) => {
  it('coverage: total leaves the earlier-scan rows out, earlier_regions lists them, every region is still listed, no multi_region key', async () => {
    const { coverage } = await get(orgOf(), '/services/coverage');
    expect(coverage.total).toBe(3);
    expect(coverage.earlier_regions).toEqual(EARLIER);
    expect('multi_region' in coverage).toBe(false);
    expect(coverage.regions.map((r: { region: string }) => r.region).sort()).toEqual(['ap-south-1', 'eu-west-1', 'global', 'us-east-1', 'us-west-2']);
    expect(coverage.scope.home_region).toEqual({ region: 'us-east-1', count: 1 });
  });

  it('Services: stats and list counts leave them out; the list still lists them, marked; the region facet keeps them', async () => {
    const { stats } = await get(orgOf(), '/services/stats');
    expect(stats).toMatchObject({ total: 3, healthy: 2, needs_attention: 1 });
    expect(stats.findings_by_severity.high).toBe(1);
    expect(stats.regions).toEqual(expect.arrayContaining([{ region: 'eu-west-1', count: 1 }, { region: 'ap-south-1', count: 1 }]));
    const list = await get(orgOf(), '/services?page=1&limit=50');
    expect(list.pagination.total).toBe(5);
    // FD-3: of the 5 listed, 2 are from an earlier scan; the two counts leave them out.
    expect(list.counts).toEqual({ needs_attention: 1, no_flagged_issues: 2, from_earlier_scan: 2 });
    const marked = list.services.filter((s: { from_earlier_scan?: true }) => s.from_earlier_scan === true).map((s: { aws_region: string }) => s.aws_region).sort();
    expect(marked).toEqual(['ap-south-1', 'eu-west-1']);
    const attention = await get(orgOf(), '/services?needs_attention=true&page=1&limit=50');
    expect(attention.services.map((s: { aws_region: string }) => s.aws_region).sort()).toEqual(['eu-west-1', 'us-east-1']);
  });

  it('plan usage and Billing: 3 counted, 2 not counted from earlier scans', async () => {
    const usage = await getResourceUsage(orgOf().orgId);
    expect(usage.usage.awsResources).toBe(3);
    expect(usage.usage.awsResourcesNotCounted).toBe(2);
    const summary = await billingSummaryOf(orgOf().orgId);
    expect(summary?.usage.awsResources).toMatchObject({ used: 3, notCountedFromEarlierScans: 2 });
  });

  it('dashboard: counts leave them out; spend is the whole bill, read exactly as with multi-region on', async () => {
    const { data } = await get(orgOf(), '/platform/stats/dashboard');
    expect(data.total_services).toBe(3);
    // In scope: the home EC2 and CloudFront (healthy) and the S3 bucket (no lifecycle state). The
    // earlier-scan EC2 and RDS (running, available) are in neither health count (review RV03).
    expect(data.service_health).toEqual({ healthy: 2, unhealthy: 0 });
    expect(data.total_infrastructure_cost).toBe(SPEND.amount);
    expect(awsCostService.getMonthlySpendWithFallback).toHaveBeenCalledWith(orgOf().orgId);
  });

  it('legacy stats, compliance list, account findings, AI inventory totals', async () => {
    const { data: stats } = await get(orgOf(), '/aws-resources/stats');
    expect(stats.total_resources).toBe(3);
    expect(stats.by_region).toMatchObject({ 'eu-west-1': 1, 'ap-south-1': 1 });
    expect(stats.compliance_stats.by_severity.high).toBe(1);
    const { data: issues } = await get(orgOf(), '/aws-resources/compliance');
    expect(issues.map((r: { region: string; from_earlier_scan?: true }) => [r.region, r.from_earlier_scan ?? false]).sort())
      .toEqual([['eu-west-1', true], ['us-east-1', false]]);
    const { data: findingStats } = await get(orgOf(), '/security/account-findings/stats');
    expect(findingStats).toMatchObject({ total: 2, byCategory: { networking: 1, iam: 1 } });
    const { data: findings } = await get(orgOf(), '/security/account-findings');
    expect(findings).toHaveLength(3);
    expect(findings.filter((f: { from_earlier_scan?: true }) => f.from_earlier_scan).map((f: { region: string }) => f.region)).toEqual(['eu-west-1']);
    expect((await createEvidenceBasis(orgOf().orgId).inventoryStats()).total_resources).toBe(3);
  });

  it('FD-3 / FD-1: counts.from_earlier_scan is the marked rows of exactly the listed set, for every filter combination', async () => {
    const combos = [
      '', 'region=eu-west-1', 'region=ap-south-1', 'region=us-east-1', 'region=us-west-2', 'region=global',
      'type=ec2', 'type=rds', 'type=s3', 'type=ec2&region=eu-west-1', 'search=eu-ec2', 'search=home',
      'needs_attention=true', 'needs_attention=true&region=eu-west-1', 'needs_attention=false',
      'needs_attention=false&type=rds', 'sort=attention', 'ownership=unowned',
    ];
    for (const q of combos) {
      const list = await get(orgOf(), `/services?page=1&limit=100${q ? `&${q}` : ''}`);
      const marked = list.services.filter((s: { from_earlier_scan?: true }) => s.from_earlier_scan === true).length;
      expect({ q, listed: list.services.length, total: list.pagination.total, k: list.counts.from_earlier_scan })
        .toEqual({ q, listed: list.pagination.total, total: list.pagination.total, k: marked });
    }
    // The reviewer's P1: Region = eu-west-1 lists one row, and says it is from an earlier scan.
    const eu = await get(orgOf(), '/services?page=1&limit=50&region=eu-west-1');
    expect({ total: eu.pagination.total, k: eu.counts.from_earlier_scan }).toEqual({ total: 1, k: 1 });
    // What needs attention's "View all": 2 listed, 1 of them from an earlier scan (FD-1).
    const attention = await get(orgOf(), '/services?needs_attention=true&page=1&limit=6');
    expect({ total: attention.pagination.total, k: attention.counts.from_earlier_scan }).toEqual({ total: 2, k: 1 });
    // A page smaller than the set: k still counts the whole listed set, never the page.
    const paged = await get(orgOf(), '/services?page=1&limit=1&sort=name');
    expect({ total: paged.pagination.total, k: paged.counts.from_earlier_scan }).toEqual({ total: 5, k: 2 });
  });

  it('M-3: the AI config checks and resource types are in the same scope as the pages\' counts', async () => {
    const org = orgOf();
    const { data: stats } = await get(org, '/aws-resources/stats');
    const { data: issues } = await get(org, '/aws-resources/compliance');
    const { stats: servicesStats } = await get(org, '/services/stats');
    // What the Security page counts: the compliance list's rows not marked from an earlier scan.
    const counted = issues.filter((r: { from_earlier_scan?: true }) => !r.from_earlier_scan);
    const ai = await summarizeComplianceFindings(org.orgId, (await createEvidenceBasis(org.orgId).inventoryStats()).total_resources);
    expect(ai.resourcesEvaluated).toBe(stats.total_resources);
    expect(ai.resourcesWithFindings).toBe(counted.length);
    expect(ai.findingsBySeverity).toEqual({ critical: 0, high: 1, medium: 0, low: 0 });
    expect(ai.findingsBySeverity.high).toBe(stats.compliance_stats.by_severity.high);
    expect(ai.findingsBySeverity.high).toBe(servicesStats.findings_by_severity.high);
    expect(ai.byCategory.flatMap((c) => c.resourceTypes).sort()).toEqual([...new Set(counted.map((r: { resource_type: string }) => r.resource_type))].sort());
    // The AI's resource types: the types the legacy stats count, never one only an earlier scan found (rds).
    const discovery = { state: 'available', source: 'test', asOf: null, scope: null, coverage: null, reason: null, data: { completedAt: new Date().toISOString() } };
    const scope = { kind: 'resource_inventory', connectedAccountId: null, discoveryRegion: 'us-east-1' };
    const types = await new AIChatContextRepository(pool).getServices(org.orgId, discovery as any, scope as any);
    expect(types.data).toEqual(Object.keys(stats.by_type).sort());
    expect(types.data).toEqual(['cloudfront', 'ec2', 's3']);
  });
});

describe('multi-region on: nothing is filtered or marked, and no statement carries the scope predicate', () => {
  it('every count includes every listed row; no marker; spend the same', async () => {
    const start = recorded.length;
    const { coverage } = await get(on, '/services/coverage');
    expect(coverage.total).toBe(5);
    expect('earlier_regions' in coverage).toBe(false);
    expect('multi_region' in coverage).toBe(true);
    expect(coverage.scope.home_region).toEqual({ region: 'us-east-1', count: 1 });
    expect((await get(on, '/services/stats')).stats).toMatchObject({ total: 5, needs_attention: 2 });
    expect('multi_region_setting' in coverage).toBe(false);
    const list = await get(on, '/services?page=1&limit=50');
    expect(list.counts).toEqual({ needs_attention: 2, no_flagged_issues: 3 });
    expect((await get(on, '/services?page=1&limit=50&region=eu-west-1')).counts).toEqual({ needs_attention: 1, no_flagged_issues: 0 });
    expect(list.services.some((s: object) => 'from_earlier_scan' in s)).toBe(false);
    expect((await get(on, '/platform/stats/dashboard')).data).toMatchObject({ total_services: 5, total_infrastructure_cost: SPEND.amount, service_health: { healthy: 4, unhealthy: 0 } });
    const ai = await summarizeComplianceFindings(on.orgId, 5);
    expect({ high: ai.findingsBySeverity.high, withFindings: ai.resourcesWithFindings }).toEqual({ high: 2, withFindings: 2 });
    expect((await get(on, '/aws-resources/stats')).data.total_resources).toBe(5);
    expect((await get(on, '/security/account-findings/stats')).data.total).toBe(3);
    const findings = (await get(on, '/security/account-findings')).data;
    expect(findings.some((f: object) => 'from_earlier_scan' in f)).toBe(false);
    const usage = await getResourceUsage(on.orgId);
    expect(usage.usage).not.toHaveProperty('awsResourcesNotCounted');
    expect(usage.usage.awsResources).toBe(5);
    expect(recorded.slice(start).filter((text) => text.includes(SCOPE_PREDICATE))).toEqual([]);
  });
});

describe('the former home region (OD-2b): out of every count, flagged former_home, its own count unchanged', () => {
  it('after the home region moves to us-west-2', async () => {
    const res = await put(moved, { region: 'us-west-2' });
    expect(res.status).toBe(200);
    const { coverage } = await get(moved, '/services/coverage');
    // Counted: the S3 bucket and CloudFront (no resource is in us-west-2 but the bucket).
    expect(coverage.total).toBe(2);
    expect(coverage.earlier_regions).toEqual([
      { region: 'ap-south-1', resources: 1, last_success_at: null, former_home: false },
      { region: 'eu-west-1', resources: 1, last_success_at: null, former_home: false },
      { region: 'us-east-1', resources: 1, last_success_at: null, former_home: true },
    ]);
    // PR 3c's count of the former home's listed non-S3 resources stays truthful.
    expect(coverage.account.previous_home_region_resources).toBe(1);
    expect((await getResourceUsage(moved.orgId)).usage).toMatchObject({ awsResources: 2, awsResourcesNotCounted: 3 });
  });
});

describe('FD-2: the stored setting and the effective one, from the resolver (coverage.multi_region_setting)', () => {
  it('stored on, effective off (killed), no earlier-scan row: present; no earlier_regions; counts unchanged', async () => {
    const { coverage } = await get(killedClean, '/services/coverage');
    expect(coverage.multi_region_setting).toEqual({ stored: true, effective: false });
    expect('multi_region' in coverage).toBe(false);
    expect('earlier_regions' in coverage).toBe(false);
    expect(coverage.total).toBe(3);
  });

  it('stored on, effective off, with earlier-scan rows (killed): present beside earlier_regions', async () => {
    const { coverage } = await get(killed, '/services/coverage');
    expect(coverage.multi_region_setting).toEqual({ stored: true, effective: false });
    expect(coverage.earlier_regions).toEqual(EARLIER);
  });

  it('stored off (even with the platform switch off), never on, and on: absent', async () => {
    for (const org of [storedOff, neverOnClean, off, on]) {
      const { coverage } = await get(org, '/services/coverage');
      expect('multi_region_setting' in coverage).toBe(false);
    }
    // Stored off / never on without earlier-scan rows: the same keys as each other (byte-identical shape).
    const a = (await get(storedOff, '/services/coverage')).coverage;
    const b = (await get(neverOnClean, '/services/coverage')).coverage;
    expect(Object.keys(a).sort()).toEqual(Object.keys(b).sort());
    expect('earlier_regions' in a).toBe(false);
  });
});
