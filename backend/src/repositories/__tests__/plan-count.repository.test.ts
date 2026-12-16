/**
 * Multi-region PR-6a: the plan-count helper (plan-count.repository.ts).
 *
 *   - the plan scope of every entitlement (Enterprise marks nothing; a hold makes every
 *     retained row billing_hold, never not_on_plan; a terminal or stored-free workspace
 *     makes them not_on_plan; default VPCs only on a plan with a resource limit; legacy elb
 *     is a load balancer, Q3);
 *   - the reason of a row (D9 order) and the JS / SQL parity over live Postgres;
 *   - T5: only resource_type = 'vpc' AND metadata->'is_default' = 'true'::jsonb is left out;
 *   - T6: the counts split every row once (an earlier-scan default VPC is an earlier-scan row);
 *   - literals only from TIER_RESOURCE_TYPES; the organization the only parameter, as a
 *     top-level conjunct (tenant predicate);
 *   - Q5: the conditions are always in the statement; FALSE where nothing can be marked.
 */
import { Pool } from 'pg';
import { TIER_RESOURCE_TYPES as DISCOVERY_TIER_RESOURCE_TYPES } from '../../services/awsResourceDiscovery';
import { TIER_RESOURCE_TYPES } from '../../config/plan-resource-types';
import { planCountScopeOf, TIER_LIMITS, type Entitlement } from '../../middleware/subscription.middleware';
import {
  NOTHING_MARKED,
  PLAN_TYPES,
  PLAN_TYPE_ALIASES,
  TYPE_LITERAL,
  countPlanResources,
  defaultVpcConditionOn,
  notCountedReasonOf,
  pageCounts,
  planCountFilterSql,
  planCountScopeFor,
  planPageFilterSql,
  type PlanCountScope,
} from '../plan-count.repository';
import { scopeForHome, type DiscoveryScope, type MultiRegionDiscoverySetting } from '../multi-region-switch.repository';
import { hasOrganizationPredicate } from './helpers/tenant-predicate';

const pool = new Pool({
  host: process.env.DB_HOST || 'localhost',
  port: parseInt(process.env.DB_PORT || '5432'),
  database: process.env.DB_NAME || 'platform_portal',
  user: process.env.DB_USER || 'postgres',
  password: process.env.DB_PASSWORD || 'postgres',
});

const ent = (storedTier: string, effectiveTier: string, hold: Entitlement['hold'] = null): Entitlement =>
  ({ storedTier, effectiveTier, hold }) as Entitlement;

const FREE_TYPES = ['ec2', 'ebs', 'rds', 's3'];
const PAID_ONLY = PLAN_TYPES.filter((t) => !FREE_TYPES.includes(t));
const PAID_ONLY_WITH_ELB = [...PAID_ONLY.flatMap((t) => (t === 'load-balancer' ? ['load-balancer', 'elb'] : [t]))];

const SCOPES = {
  enterprise: planCountScopeOf(ent('enterprise', 'enterprise')),
  pro: planCountScopeOf(ent('pro', 'pro')),
  starter: planCountScopeOf(ent('starter', 'starter')),
  free: planCountScopeOf(ent('free', 'free')),
  heldStarter: planCountScopeOf(ent('starter', 'free', 'payment')),
  inactivePro: planCountScopeOf(ent('pro', 'free', 'subscription_inactive')),
  terminalStarter: planCountScopeOf(ent('starter', 'free', null)),
  heldEnterprise: planCountScopeOf(ent('enterprise', 'free', 'payment')),
};

describe('the plan scope of an entitlement', () => {
  it('Enterprise: nothing marked, nothing left out', () => {
    expect(SCOPES.enterprise).toEqual({ holdTypes: [], notOnPlanTypes: [], defaultVpcExcluded: false });
  });

  it('Starter and Pro: every type on the plan; only proven default VPCs left out of the plan count', () => {
    for (const scope of [SCOPES.starter, SCOPES.pro]) expect(scope).toEqual({ holdTypes: [], notOnPlanTypes: [], defaultVpcExcluded: true });
  });

  it('Free (stored free): every paid-only type not on the plan, elb with load-balancer (Q3); VPCs are off the plan', () => {
    expect(SCOPES.free).toEqual({ holdTypes: [], notOnPlanTypes: PAID_ONLY_WITH_ELB, defaultVpcExcluded: false });
  });

  it('a hold: every type the stored plan has and free lacks is billing_hold, never not_on_plan', () => {
    for (const scope of [SCOPES.heldStarter, SCOPES.inactivePro, SCOPES.heldEnterprise]) {
      expect(scope).toEqual({ holdTypes: PAID_ONLY_WITH_ELB, notOnPlanTypes: [], defaultVpcExcluded: false });
    }
  });

  it('a terminal subscription (no hold, effective free): not_on_plan', () => {
    expect(SCOPES.terminalStarter).toEqual({ holdTypes: [], notOnPlanTypes: PAID_ONLY_WITH_ELB, defaultVpcExcluded: false });
  });

  it('no organization or an unknown effective plan: nothing marked', () => {
    expect(planCountScopeOf(null)).toBe(NOTHING_MARKED);
    expect(planCountScopeFor(ent('platinum', 'platinum'), 10)).toBe(NOTHING_MARKED);
  });

  it('default VPCs follow the effective plan\'s resource limit, not the plan name', () => {
    expect(planCountScopeFor(ent('enterprise', 'enterprise'), 100).defaultVpcExcluded).toBe(true);
    expect(planCountScopeFor(ent('starter', 'starter'), -1).defaultVpcExcluded).toBe(false);
    expect(TIER_LIMITS.enterprise.maxResources).toBe(-1);
  });

  it('literals: only TIER_RESOURCE_TYPES and their aliases, each a plain type literal', () => {
    const allowed = new Set([...PLAN_TYPES, ...Object.values(PLAN_TYPE_ALIASES).flat()]);
    for (const scope of Object.values(SCOPES)) {
      for (const type of [...scope.holdTypes, ...scope.notOnPlanTypes]) {
        expect(allowed.has(type)).toBe(true);
        expect(type).toMatch(TYPE_LITERAL);
      }
    }
  });

  it('Q9: discovery still exports the same TIER_RESOURCE_TYPES object', () => {
    expect(DISCOVERY_TIER_RESOURCE_TYPES).toBe(TIER_RESOURCE_TYPES);
    expect(TIER_RESOURCE_TYPES.free).toEqual(FREE_TYPES);
    expect(PLAN_TYPES).toHaveLength(16);
  });
});

describe('the reason of a row (D9 order)', () => {
  const vpc = (metadata: unknown) => ({ type: 'vpc', metadata });
  it('billing_hold before not_on_plan before default_vpc; one reason', () => {
    expect(notCountedReasonOf(SCOPES.heldStarter, vpc({ is_default: true }))).toBe('billing_hold');
    expect(notCountedReasonOf(SCOPES.heldStarter, { type: 'lambda' })).toBe('billing_hold');
    expect(notCountedReasonOf(SCOPES.terminalStarter, vpc({ is_default: true }))).toBe('not_on_plan');
    expect(notCountedReasonOf(SCOPES.starter, vpc({ is_default: true }))).toBe('default_vpc');
    expect(notCountedReasonOf(SCOPES.heldStarter, { type: 'ec2' })).toBeNull();
  });

  it('T5: only a VPC whose is_default is the JSON boolean true', () => {
    expect(notCountedReasonOf(SCOPES.starter, vpc({ is_default: 'true' }))).toBeNull();
    expect(notCountedReasonOf(SCOPES.starter, vpc({ is_default: false }))).toBeNull();
    expect(notCountedReasonOf(SCOPES.starter, vpc({}))).toBeNull();
    expect(notCountedReasonOf(SCOPES.starter, vpc(null))).toBeNull();
    expect(notCountedReasonOf(SCOPES.starter, { type: 'ec2', metadata: { is_default: true } })).toBeNull();
  });

  it('Enterprise: a proven default VPC has no reason', () => {
    expect(notCountedReasonOf(SCOPES.enterprise, vpc({ is_default: true }))).toBeNull();
  });

  it('Q3: legacy elb is not on Free, on Starter', () => {
    expect(notCountedReasonOf(SCOPES.free, { type: 'elb' })).toBe('not_on_plan');
    expect(notCountedReasonOf(SCOPES.heldStarter, { resource_type: 'elb' })).toBe('billing_hold');
    expect(notCountedReasonOf(SCOPES.starter, { type: 'elb' })).toBeNull();
  });

  it('page totals keep default VPCs (D2), leave out hold and not on plan', () => {
    expect([pageCounts(null), pageCounts('default_vpc'), pageCounts('not_on_plan'), pageCounts('billing_hold')]).toEqual([true, true, false, false]);
  });
});

describe('Q5: one always-on statement shape', () => {
  it('nothing can be marked: the condition is the literal FALSE (every row kept)', () => {
    expect(planPageFilterSql(SCOPES.enterprise, 'r')).toBe(' AND (FALSE) IS NOT TRUE');
    expect(planCountFilterSql(SCOPES.enterprise)).toBe(' AND (FALSE OR FALSE) IS NOT TRUE');
    expect(planPageFilterSql(SCOPES.starter)).toBe(' AND (FALSE) IS NOT TRUE');
  });

  it('T5: the default-VPC test is exactly resource_type = \'vpc\' AND metadata->\'is_default\' = \'true\'::jsonb', () => {
    expect(defaultVpcConditionOn(SCOPES.starter, 'resource_type', 'metadata')).toBe("(resource_type = 'vpc' AND metadata->'is_default' = 'true'::jsonb)");
    expect(planCountFilterSql(SCOPES.starter, 'r')).toBe(" AND (FALSE OR (r.resource_type = 'vpc' AND r.metadata->'is_default' = 'true'::jsonb)) IS NOT TRUE");
  });
});

// ─── Live Postgres ───────────────────────────────────────────────────────────

const ACCOUNT = '123456789012';
const HOME = 'us-east-1';
const SETTING_OFF = { effective: false } as unknown as MultiRegionDiscoverySetting;
const LIMITED: DiscoveryScope = scopeForHome(SETTING_OFF, HOME);
const UNLIMITED: DiscoveryScope = scopeForHome(SETTING_OFF, null);

/** Every kind of row the rules tell apart, in the home region and in an earlier-scan region. */
const ROWS: Array<{ type: string; region: string; status: string | null; metadata: string | null }> = [];
for (const region of [HOME, 'eu-west-1']) {
  ROWS.push(
    { type: 'ec2', region, status: 'running', metadata: '{}' },
    { type: 'ec2', region, status: 'running', metadata: '{"is_default": true}' },
    { type: 'lambda', region, status: 'active', metadata: '{}' },
    { type: 'elb', region, status: 'active', metadata: '{}' },
    { type: 'vpc', region, status: 'available', metadata: '{"is_default": true, "is_default_source": "ec2:DescribeVpcs"}' },
    { type: 'vpc', region, status: 'available', metadata: '{"is_default": "true"}' },
    { type: 'vpc', region, status: 'available', metadata: '{"is_default": false}' },
    { type: 'vpc', region, status: 'available', metadata: '{}' },
    { type: 'vpc', region, status: 'available', metadata: null },
    { type: 's3', region, status: 'active', metadata: '{}' },
    { type: 'unknown-kind', region, status: 'active', metadata: '{}' },
    { type: 'vpc', region, status: 'terminated', metadata: '{"is_default": true}' },
    { type: 'ec2', region, status: null, metadata: '{}' },
  );
}

let orgId: string;
let otherOrgId: string;

async function insertOrg(label: string): Promise<string> {
  const { rows } = await pool.query(`INSERT INTO organizations (name, slug, display_name) VALUES ($1, $1, $1) RETURNING id`, [`${label}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`]);
  return rows[0].id;
}

beforeAll(async () => {
  orgId = await insertOrg('plan-count-test');
  otherOrgId = await insertOrg('plan-count-other');
  let n = 0;
  for (const row of ROWS) {
    n += 1;
    await pool.query(
      `INSERT INTO aws_resources (organization_id, resource_arn, resource_id, resource_name, resource_type, region, status, metadata)
       VALUES ($1, $2, $3, $3, $4, $5, $6, $7::jsonb)`,
      [orgId, `arn:aws:ec2:${row.region}:${ACCOUNT}:thing/r-${n}`, `r-${n}`, row.type, row.region, row.status, row.metadata]
    );
  }
  // The other organization holds only proven default VPCs and Lambda: never counted into ours.
  for (let i = 0; i < 3; i += 1) {
    for (const [type, metadata] of [['vpc', '{"is_default": true}'], ['lambda', '{}']]) {
      await pool.query(
        `INSERT INTO aws_resources (organization_id, resource_arn, resource_id, resource_name, resource_type, region, status, metadata)
         VALUES ($1, $2, $3, $3, $4, $5, 'active', $6::jsonb)`,
        [otherOrgId, `arn:aws:ec2:${HOME}:${ACCOUNT}:thing/o-${type}-${i}`, `o-${type}-${i}`, type, HOME, metadata]
      );
    }
  }
});

afterAll(async () => {
  await pool.query(`DELETE FROM aws_resources WHERE organization_id = ANY($1)`, [[orgId, otherOrgId]]);
  await pool.query(`DELETE FROM organizations WHERE id = ANY($1)`, [[orgId, otherOrgId]]);
  await pool.end();
});

/** The expected counts, from the JS twin over the fixture rows. */
function expectedCounts(planScope: PlanCountScope, discovery: DiscoveryScope) {
  const live = ROWS.filter((r) => r.status !== null && r.status !== 'terminated');
  const earlierRow = (r: (typeof ROWS)[number]) => discovery.limited && !(['s3', 'cloudfront'].includes(r.type) || r.region === HOME);
  const inScope = live.filter((r) => !earlierRow(r));
  const reasons = inScope.map((r) => notCountedReasonOf(planScope, { type: r.type, metadata: r.metadata === null ? null : JSON.parse(r.metadata) }));
  return {
    used: reasons.filter((r) => r === null).length,
    notCountedFromEarlierScans: live.length - inScope.length,
    notCountedBillingHold: reasons.filter((r) => r === 'billing_hold').length,
    notCountedNotOnPlan: reasons.filter((r) => r === 'not_on_plan').length,
    notCountedDefaultVpcs: reasons.filter((r) => r === 'default_vpc').length,
  };
}

describe('countPlanResources over live Postgres', () => {
  it.each(Object.keys(SCOPES))('%s, discovery scope unlimited and limited: SQL equals the JS twin, and the split adds up (T6)', async (name) => {
    const planScope = SCOPES[name as keyof typeof SCOPES];
    for (const discovery of [UNLIMITED, LIMITED]) {
      const counts = await countPlanResources(pool, orgId, discovery, planScope);
      expect(counts).toEqual(expectedCounts(planScope, discovery));
      const live = ROWS.filter((r) => r.status !== null && r.status !== 'terminated').length;
      expect(counts.used + counts.notCountedFromEarlierScans + counts.notCountedBillingHold + counts.notCountedNotOnPlan + counts.notCountedDefaultVpcs).toBe(live);
    }
  });

  it('T5 / T6 exactly: Starter, multi-region off: one proven default VPC left out; the eu-west-1 one is an earlier-scan row only', async () => {
    expect(await countPlanResources(pool, orgId, LIMITED, SCOPES.starter)).toEqual({
      used: 11, notCountedFromEarlierScans: 10, notCountedBillingHold: 0, notCountedNotOnPlan: 0, notCountedDefaultVpcs: 1,
    });
    expect(await countPlanResources(pool, orgId, UNLIMITED, SCOPES.starter)).toEqual({
      used: 20, notCountedFromEarlierScans: 0, notCountedBillingHold: 0, notCountedNotOnPlan: 0, notCountedDefaultVpcs: 2,
    });
  });

  it('Enterprise: every live row counted, as before PR-6a', async () => {
    const { rows } = await pool.query(`SELECT COUNT(*)::int AS n FROM aws_resources WHERE organization_id = $1 AND status != 'terminated'`, [orgId]);
    expect((await countPlanResources(pool, orgId, UNLIMITED, SCOPES.enterprise)).used).toBe(rows[0].n);
  });

  it('a held Starter: VPCs, Lambda and elb are billing_hold (never not_on_plan); no default VPC is singled out', async () => {
    expect(await countPlanResources(pool, orgId, UNLIMITED, SCOPES.heldStarter)).toEqual({
      used: 8, notCountedFromEarlierScans: 0, notCountedBillingHold: 14, notCountedNotOnPlan: 0, notCountedDefaultVpcs: 0,
    });
  });

  it('tenant isolation: another organization\'s rows never change ours; the organization is the only parameter, a top-level conjunct', async () => {
    const statements: Array<{ text: string; values?: unknown[] }> = [];
    const recording = { query: (text: string, values?: unknown[]) => { statements.push({ text, values }); return pool.query(text, values); } };
    const other = await countPlanResources(recording, otherOrgId, LIMITED, SCOPES.starter);
    expect(other).toEqual({ used: 3, notCountedFromEarlierScans: 0, notCountedBillingHold: 0, notCountedNotOnPlan: 0, notCountedDefaultVpcs: 3 });
    expect(statements).toHaveLength(2);
    for (const { text, values } of statements) {
      expect(values).toEqual([otherOrgId]);
      expect(hasOrganizationPredicate(text, 'aws_resources')).toBe(true);
    }
  });
});
