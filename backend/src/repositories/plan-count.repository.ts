/**
 * Multi-region PR-6a: the one decision of which AWS resource rows count toward the plan,
 * and why a row does not. Every count site reads it: the plan count (Billing `used` and
 * every resource-limit 402, through getOrganizationLimits), the coverage total, the
 * Services list's counts and row markers, /stats and the Dashboard.
 *
 * One reason per row, in this order (locked ruling D9):
 *   1. from an earlier scan (D5, multi-region-switch.repository): marked from_earlier_scan
 *      as before, never given a reason here;
 *   2. 'billing_hold': a billing hold lowers the plan, the stored plan includes the type and
 *      the effective plan does not;
 *   3. 'not_on_plan': the effective plan does not include the type (and no hold explains it);
 *   4. 'default_vpc': a VPC proven to be its region's default VPC
 *      (resource_type = 'vpc' AND metadata->'is_default' = 'true'::jsonb, written only by
 *      ec2:DescribeVpcs), only while the effective plan has a resource limit.
 *
 * The plan count leaves out all four. Page totals leave out 1-3 and keep default VPCs (D2).
 * Enterprise (no limit, every type) marks and leaves out nothing.
 *
 * Founder ruling Q5 (PR-6a plan): one always-on count path, no probe. The conditions below
 * are always in the statement; where a plan can mark nothing they are the literal FALSE, so
 * every row is kept and every response is as before. Each condition is wrapped as
 * `(...) IS NOT TRUE` / `IS TRUE`, so a NULL type or metadata is never left out.
 *
 * Every type literal comes from TIER_RESOURCE_TYPES (config/plan-resource-types.ts) and
 * passes TYPE_LITERAL; no value is added as a parameter and no organization is named here:
 * each caller's own statement keeps its organization predicate.
 */
import type { Entitlement } from '../middleware/subscription.middleware';
import { TIER_RESOURCE_TYPES } from '../config/plan-resource-types';
import { DiscoveryScope, resourceInScopeSql, resourceOutOfScopeSql } from './multi-region-switch.repository';

export type NotCountedReason = 'default_vpc' | 'not_on_plan' | 'billing_hold';

export interface PlanCountScope {
  /** Row types a billing hold keeps out (with their legacy aliases). */
  holdTypes: readonly string[];
  /** Row types on no plan the organization is entitled to (with their legacy aliases). */
  notOnPlanTypes: readonly string[];
  /** Whether a proven default VPC is left out of the plan count. */
  defaultVpcExcluded: boolean;
}

/** Nothing marked, nothing left out: Enterprise, an unknown plan, or no organization. */
export const NOTHING_MARKED: PlanCountScope = Object.freeze({ holdTypes: [], notOnPlanTypes: [], defaultVpcExcluded: false });

/** Only such a string is ever written into a statement. */
export const TYPE_LITERAL = /^[a-z0-9-]+$/;

/** Every type some plan includes. */
export const PLAN_TYPES: readonly string[] = [...new Set(Object.values(TIER_RESOURCE_TYPES).flat())];

/**
 * Founder ruling Q3: a legacy 'elb' row is a load balancer (as the Services list's type
 * filter already treats it), so it is on a plan exactly when 'load-balancer' is.
 */
export const PLAN_TYPE_ALIASES: Readonly<Record<string, readonly string[]>> = { 'load-balancer': ['elb'] };

function withAliases(types: readonly string[]): string[] {
  return types.flatMap((type) => [type, ...(PLAN_TYPE_ALIASES[type] ?? [])]).filter((type) => TYPE_LITERAL.test(type));
}

/**
 * The plan scope of an entitlement (entitlementOf). `resourceLimit` is the effective plan's
 * maxResources (-1: no limit). No organization, or an effective plan with no type list:
 * nothing marked.
 */
export function planCountScopeFor(
  entitlement: Pick<Entitlement, 'storedTier' | 'effectiveTier' | 'hold'> | null,
  resourceLimit: number
): PlanCountScope {
  if (!entitlement) return NOTHING_MARKED;
  const effective = TIER_RESOURCE_TYPES[entitlement.effectiveTier] as readonly string[] | undefined;
  if (!effective) return NOTHING_MARKED;
  const stored = (TIER_RESOURCE_TYPES[entitlement.storedTier] ?? []) as readonly string[];
  const outside = PLAN_TYPES.filter((type) => !effective.includes(type));
  const held = entitlement.hold !== null ? outside.filter((type) => stored.includes(type)) : [];
  return {
    holdTypes: withAliases(held),
    notOnPlanTypes: withAliases(outside.filter((type) => !held.includes(type))),
    defaultVpcExcluded: resourceLimit !== -1 && effective.includes('vpc'),
  };
}

const quoted = (types: readonly string[]) => types.filter((type) => TYPE_LITERAL.test(type)).map((type) => `'${type}'`);

function typeInSql(typeColumn: string, types: readonly string[]): string {
  const literals = quoted(types);
  return literals.length === 0 ? 'FALSE' : `${typeColumn} IN (${literals.join(', ')})`;
}

/** A billing-hold row, over a named type column (a CTE's own names). */
export function holdConditionOn(scope: PlanCountScope, typeColumn: string): string {
  return typeInSql(typeColumn, scope.holdTypes);
}

/** A not-on-plan row, over a named type column. */
export function notOnPlanConditionOn(scope: PlanCountScope, typeColumn: string): string {
  return typeInSql(typeColumn, scope.notOnPlanTypes);
}

/** A row left out of page totals: billing hold or not on plan (D6 (b)). */
export function retainedConditionOn(scope: PlanCountScope, typeColumn: string): string {
  return typeInSql(typeColumn, [...scope.holdTypes, ...scope.notOnPlanTypes]);
}

/** A proven default VPC left out of the plan count (T5: exactly this test), or FALSE. */
export function defaultVpcConditionOn(scope: PlanCountScope, typeColumn: string, metadataColumn: string): string {
  return scope.defaultVpcExcluded ? `(${typeColumn} = 'vpc' AND ${metadataColumn}->'is_default' = 'true'::jsonb)` : 'FALSE';
}

const col = (alias: string, name: string) => (alias ? `${alias}.${name}` : name);

/** ` AND (<billing hold or not on plan>) IS NOT TRUE`: an aws_resources row a page total keeps. */
export function planPageFilterSql(scope: PlanCountScope, alias = ''): string {
  return ` AND (${retainedConditionOn(scope, col(alias, 'resource_type'))}) IS NOT TRUE`;
}

/** ` AND (<billing hold, not on plan or proven default VPC>) IS NOT TRUE`: a row the plan count counts. */
export function planCountFilterSql(scope: PlanCountScope, alias = ''): string {
  const type = col(alias, 'resource_type');
  return ` AND (${retainedConditionOn(scope, type)} OR ${defaultVpcConditionOn(scope, type, col(alias, 'metadata'))}) IS NOT TRUE`;
}

/** The same rule for a row already read (not from an earlier scan): its reason, or null when it counts. */
export function notCountedReasonOf(
  scope: PlanCountScope,
  row: { type?: string | null; resource_type?: string | null; metadata?: unknown }
): NotCountedReason | null {
  const type = row.resource_type ?? row.type ?? null;
  if (type === null) return null;
  if (scope.holdTypes.includes(type)) return 'billing_hold';
  if (scope.notOnPlanTypes.includes(type)) return 'not_on_plan';
  const metadata = row.metadata;
  if (
    scope.defaultVpcExcluded && type === 'vpc' &&
    metadata !== null && typeof metadata === 'object' && (metadata as Record<string, unknown>).is_default === true
  ) {
    return 'default_vpc';
  }
  return null;
}

/** Whether a page total counts a row with this reason (default VPCs stay in, D2). */
export function pageCounts(reason: NotCountedReason | null): boolean {
  return reason !== 'billing_hold' && reason !== 'not_on_plan';
}

export interface PlanResourceCounts {
  /** The plan count: Billing `used` and every resource-limit 402. */
  used: number;
  notCountedFromEarlierScans: number;
  notCountedBillingHold: number;
  notCountedNotOnPlan: number;
  notCountedDefaultVpcs: number;
}

interface CountQueryable {
  query(text: string, values?: unknown[]): Promise<{ rows: any[] }>;
}

/**
 * The organization's non-terminated AWS resources, split once (T6): `used` plus the four
 * left out add up to every row. Earlier-scan rows are counted by D5's own statement, as
 * before (only while the discovery scope is limited); every other number is over the rows
 * in scope, so no row is left out twice.
 */
export async function countPlanResources(
  db: CountQueryable,
  organizationId: string,
  discoveryScope: DiscoveryScope,
  planScope: PlanCountScope
): Promise<PlanResourceCounts> {
  const type = 'resource_type';
  const [counts, earlier] = await Promise.all([
    db.query(
      `SELECT COUNT(*) FILTER (WHERE (${retainedConditionOn(planScope, type)} OR ${defaultVpcConditionOn(planScope, type, 'metadata')}) IS NOT TRUE) AS count,
              COUNT(*) FILTER (WHERE (${holdConditionOn(planScope, type)}) IS TRUE) AS billing_hold,
              COUNT(*) FILTER (WHERE (${notOnPlanConditionOn(planScope, type)}) IS TRUE) AS not_on_plan,
              COUNT(*) FILTER (WHERE (${defaultVpcConditionOn(planScope, type, 'metadata')}) IS TRUE) AS default_vpcs
         FROM aws_resources WHERE organization_id = $1 AND status != 'terminated'${resourceInScopeSql(discoveryScope)}`,
      [organizationId]
    ),
    discoveryScope.limited
      ? db.query(
          `SELECT COUNT(*) FROM aws_resources WHERE organization_id = $1 AND status != 'terminated'${resourceOutOfScopeSql(discoveryScope)}`,
          [organizationId]
        )
      : Promise.resolve(null),
  ]);
  // `used` is read exactly as the count it replaces was (subscription.middleware.ts at
  // 38fcb01a:763, parseInt of the row's `count`): an unreadable value is not made 0. A
  // missing row throws, as before; checkResourceLimit then answers 500.
  const row = counts.rows[0];
  return {
    used: parseInt(row.count),
    notCountedFromEarlierScans: earlier ? Number(earlier.rows[0].count) : 0,
    notCountedBillingHold: Number(row.billing_hold),
    notCountedNotOnPlan: Number(row.not_on_plan),
    notCountedDefaultVpcs: Number(row.default_vpcs),
  };
}
