import { Router, Request, Response, NextFunction } from 'express';
import { pool } from '../config/database';
import { ServicesController } from '../controllers/services.controller';
import { validateBody, validateParams } from '../middleware/validation';
import { createServiceSchema, updateServiceSchema, uuidParamSchema } from '../validators/schemas';
import { authenticateToken } from '../middleware/auth.middleware';
import { requireMember } from '../middleware/rbac.middleware';
import { discoveryRateLimiter } from '../middleware/rateLimiter';
import { checkDiscoveryLimit, readPlanCountScope, serviceCapacityOf, serviceLimitMessage } from '../middleware/subscription.middleware';
import { PLAN_NAME } from '../config/plan-names';
import { isDemoOrganization } from '../demo/demo-workspace';
import { AWSResourceDiscoveryService, multiRegionAtStartOf } from '../services/awsResourceDiscovery';
import { SCAN_BUSY_MESSAGE, isScanBusy } from '../services/scan-session';
import { isPlatformAwsCredentialsUnavailable, PLATFORM_AWS_UNAVAILABLE_MESSAGE } from '../services/platform-sts';
import { OrganizationAccessError, requireCurrentRole } from '../services/organization-authorization';
import { activeComplianceFindings, isActiveComplianceFinding } from '../utils/frameworkApplicability';
import { lifecycleStateFor } from '../utils/resourceLifecycle';
import { countEligibleAwsAccounts } from '../repositories/aws-accounts.repository';
import { AWS_ACCOUNT_AMBIGUOUS_MESSAGE, isAwsAccountAmbiguous, isAwsAccountNotConnected } from '../repositories/aws-accounts.repository';
import { AWS_NOT_CONNECTED_CODE, SCAN_NOT_CONNECTED_MESSAGE } from '../services/aws-connection-messages';
import { ScanRegionsChecked, readScanRegionsChecked } from '../repositories/multi-region-coverage.repository';
import { readDiscoveryScope, resolveMultiRegionDiscovery, resourceInScope, resourceInScopeSql, type DiscoveryScope } from '../repositories/multi-region-switch.repository';
import { NOTHING_MARKED, holdConditionOn, notCountedReasonOf, notOnPlanConditionOn, pageCounts, planPageFilterSql, type NotCountedReason, type PlanCountScope } from '../repositories/plan-count.repository';
import { INLINE_TAG_TYPES } from '../services/complianceScanner';
import { displayIssue } from '../services/finding-display';
import { rightsizingVisibleFor, visibleCostFindingSql } from '../services/cost-finding-visibility';
import { inventoryCost, inventoryCostColumns } from '../services/inventory-cost';
import { awsErrorForLog } from '../utils/aws-error-log';
import { isConnectionBroken } from '../services/aws-connection-failure';
import { errorResponse, reportError, reportStoredRow } from '../services/error-reference';
import { publicErrorMessage } from '../config/public-error-messages';
import { DISCOVERY_JOB_SURFACE, DISCOVERY_STEPS_INCOMPLETE_MESSAGE, TEMPORARY_AWS_CODES, codedFailureText, publicDiscoveryErrorMessage } from '../services/discovery-job-messages';
import { withoutAwsAccount } from '../repositories/aws-account-claim';

const router = Router();
const controller = new ServicesController();
const discoveryService = new AWSResourceDiscoveryService(pool);

/**
 * Creating, changing, or deleting a service is limited to owners and admins,
 * checked against the caller's CURRENT membership (not their JWT role
 * claim). Runs before parameter validation and before any service lookup, so
 * the answer for other roles is the same for every service id.
 */
async function requireCurrentAdminOrOwner(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    if (!req.user) {
      res.status(401).json({ success: false, error: 'Authentication required' });
      return;
    }
    await requireCurrentRole(pool, req.user.organizationId, req.user.userId, ['owner', 'admin']);
    next();
  } catch (err: unknown) {
    if (err instanceof OrganizationAccessError && err.statusCode === 403) {
      res.status(403).json({ success: false, error: 'Only an organization owner or admin can manage services' });
      return;
    }
    console.error('[Services] role check error:', err);
    res.status(500).json({ success: false, error: 'Failed to verify permissions' });
  }
}

/**
 * The demo workspace creates no services (stage-a FQ6), with the same answer
 * as the GitHub routes' refuseDemo. A demo status that cannot be read fails
 * closed (isDemoOrganization throws; the error handler answers 500).
 */
async function refuseDemoWorkspace(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    if (await isDemoOrganization(pool, req.organizationId as string)) {
      res.status(403).json({ success: false, error: 'not_available_in_demo' });
      return;
    }
    next();
  } catch (error) {
    next(error);
  }
}

// ─── Status mapping ───────────────────────────────────────────────────────────

/**
 * The operational status a resource's stored lifecycle state stands for.
 *
 * 'unknown' is not a milder warning: it means there is no lifecycle state to judge.
 * Either the resource type has none (S3, SNS, VPC: see utils/resourceLifecycle.ts)
 * or it was not read ('unknown', as Resource Explorer-sourced rows are stored).
 * Neither says the resource is stopped or degraded, so neither raises a status
 * signal (see statusSeverity). Both used to map to 'warning'.
 */
export type OperationalStatus = 'healthy' | 'warning' | 'critical' | 'unknown';

export function mapStatus(resourceType: string, rawStatus: string | null): OperationalStatus {
  const lifecycleState = lifecycleStateFor(resourceType, rawStatus);
  if (lifecycleState === null) return 'unknown';
  const s = lifecycleState.toLowerCase();

  switch (resourceType) {
    case 'cloudfront':
      // Deployed, or a change still propagating: either way the distribution is serving.
      if (s === 'active' || s === 'in-progress') return 'healthy';
      return 'warning';

    case 'ebs':
      // 'in-use' (attached) and 'available' (unattached) are a volume's two normal states.
      if (s === 'in-use' || s === 'available') return 'healthy';
      if (s === 'error') return 'critical';
      return 'warning';

    case 'ec2':
      if (s === 'running') return 'healthy';
      if (s === 'stopped') return 'warning';
      if (s === 'terminated') return 'critical';
      return 'warning';

    case 'ecs':
      if (s === 'active') return 'healthy';
      if (s === 'draining') return 'warning';
      if (s === 'inactive') return 'critical';
      return 'warning';

    case 'lambda':
      return 'healthy';

    case 'rds':
    case 'aurora':
      if (s === 'available') return 'healthy';
      if (['modifying', 'backing-up', 'upgrading', 'maintenance'].includes(s)) return 'warning';
      if (['stopped', 'failed', 'deleting'].includes(s)) return 'critical';
      return 'warning';

    case 'eks':
      if (s === 'active') return 'healthy';
      if (['creating', 'updating'].includes(s)) return 'warning';
      if (['failed', 'deleting'].includes(s)) return 'critical';
      return 'warning';

    default:
      if (['active', 'available', 'enabled', 'running'].includes(s)) return 'healthy';
      return 'warning';
  }
}

// ─── Severity taxonomy merge ────────────────────────────────────────────────
// Three incompatible severity schemes exist in this codebase: resource
// operational status (healthy/warning/critical, derived above from raw AWS
// state), ComplianceSeverity (critical/high/medium/low, from
// aws_resources.compliance_issues / account_security_findings), and
// RecommendationSeverity (LOW/MEDIUM/HIGH, no critical, from
// cost_recommendations' dollar thresholds). This merges all three into one
// `priority_severity` per resource so sorting/grouping logic for the
// services list lives here, not scattered across frontend components.
//
// Product decision: compliance is authoritative over cost when a resource has
// both — a security gap is categorically more urgent than a spend
// inefficiency, so cost severity is only consulted when there's no
// compliance issue for that resource. Operational status is folded in as an
// independent signal (a stopped/terminated resource is worth surfacing even
// with zero compliance/cost findings): critical status -> critical severity,
// warning status -> medium severity (worth a look, not security-grade
// urgent), healthy status -> no contribution. The final priority_severity is
// the worse of (compliance-or-cost) and (status-derived) severity.

type PrioritySeverity = 'critical' | 'high' | 'medium' | 'low';
type SeverityFinding = { severity: PrioritySeverity; reason: string };

const SEVERITY_RANK: Record<PrioritySeverity, number> = { critical: 0, high: 1, medium: 2, low: 3 };
const COST_SEVERITY_MAP: Record<string, PrioritySeverity> = { HIGH: 'high', MEDIUM: 'medium', LOW: 'low' };

function worseSeverity(a: SeverityFinding | null, b: SeverityFinding | null): SeverityFinding | null {
  if (!a) return b;
  if (!b) return a;
  return SEVERITY_RANK[a.severity] <= SEVERITY_RANK[b.severity] ? a : b;
}

// Current findings only (see isActiveComplianceFinding): an entry's severity is
// consulted only once the entry is known to be a finding.
function worstComplianceIssue(allIssues: any[] | null): SeverityFinding | null {
  const issues = Array.isArray(allIssues) ? allIssues.filter((issue) => isActiveComplianceFinding(issue)) : [];
  if (issues.length === 0) return null;
  let worst = issues[0];
  for (const issue of issues) {
    if (SEVERITY_RANK[issue.severity as PrioritySeverity] < SEVERITY_RANK[worst.severity as PrioritySeverity]) worst = issue;
  }
  return { severity: worst.severity, reason: worst.issue };
}

function worstCostRecommendation(recs: any[] | null): SeverityFinding | null {
  if (!recs || recs.length === 0) return null;
  const rank: Record<string, number> = { HIGH: 0, MEDIUM: 1, LOW: 2 };
  let worst = recs[0];
  for (const r of recs) {
    if (
      rank[r.severity] < rank[worst.severity] ||
      (rank[r.severity] === rank[worst.severity] && Number(r.potential_savings) > Number(worst.potential_savings))
    ) {
      worst = r;
    }
  }
  return { severity: COST_SEVERITY_MAP[worst.severity], reason: displayIssue(worst.issue, worst.rule_identity) };
}

function statusSeverity(status: OperationalStatus): SeverityFinding | null {
  if (status === 'critical') return { severity: 'critical', reason: 'Resource in a failed or terminated state' };
  if (status === 'warning')  return { severity: 'medium',   reason: 'Resource is stopped or degraded' };
  return null;
}

// Below this rank, a compliance/cost finding is real but not urgent enough to
// pull a resource out of the collapsed "healthy" group in the services list —
// priority_severity still reflects it (for a future resource-detail view),
// it just doesn't set needs_attention. Confirmed floor: high/critical only.
// 'medium' was considered and rejected — this scanner's actual output makes
// it too broad to use as the floor: the generic "not encrypted" fallback
// (hits VPCs and any resource type without a specific rule) is 'medium' and
// applies to most resources regardless of real risk, which would defeat the
// point of collapsing the boring majority. (The former "change-management
// tags" signal was the other 'medium' example that motivated this floor —
// it has since been retired outright rather than just excluded here. The two
// other tag-only signals of that group are now SOC 2 framework checks, which
// run only for an enabled framework and cannot fail on a tag: see
// framework-checks.ts SOC2_CHECKS.)
//
// This floor applies to compliance/cost findings only, not to operational
// status — a stopped/terminated resource keeps surfacing at its existing
// critical/medium mapping unchanged, since "this resource isn't running" is
// an operational fact, not a compliance-finding severity level, and wasn't
// part of what this floor was scoped to address.
const NEEDS_ATTENTION_FLOOR: PrioritySeverity = 'high';

export function derivePrioritySeverity(
  status: OperationalStatus,
  complianceIssues: any[] | null,
  costRecommendations: any[] | null
): { priority_severity: PrioritySeverity | null; reason: string | null; needs_attention: boolean } {
  const { priority_severity, reason, needs_attention } = deriveAttention(status, complianceIssues, costRecommendations);
  return { priority_severity, reason, needs_attention };
}

/** Why a resource needs attention. More than one can hold at once. */
export interface AttentionCauses {
  /** A current Critical or High compliance finding. */
  finding: boolean;
  /** A HIGH cost recommendation, on a resource with no current compliance finding. */
  cost_recommendation: boolean;
  /** Its operational status: 'warning' (stopped or degraded) or 'critical' (failed). */
  status: 'warning' | 'critical' | null;
}

/** Where a resource's reason (and priority_severity) comes from. */
export type ReasonSource = 'finding' | 'cost_recommendation' | 'status';

/**
 * derivePrioritySeverity's result plus the causes behind needs_attention. One
 * computation, so a count of resources needing attention and an account of why
 * can never disagree. reason_source says which signal the reason is taken from.
 */
export function deriveAttention(
  status: OperationalStatus,
  complianceIssues: any[] | null,
  costRecommendations: any[] | null
): {
  priority_severity: PrioritySeverity | null;
  reason: string | null;
  reason_source: ReasonSource | null;
  needs_attention: boolean;
  causes: AttentionCauses;
} {
  const complianceFinding = worstComplianceIssue(complianceIssues);
  const flagged = complianceFinding ?? worstCostRecommendation(costRecommendations);
  const statusFinding = statusSeverity(status);
  const combined = worseSeverity(flagged, statusFinding);
  const reasonSource: ReasonSource | null = !combined ? null
    : combined === statusFinding ? 'status'
    : complianceFinding ? 'finding'
    : 'cost_recommendation';

  const flaggedMeetsFloor = !!flagged && SEVERITY_RANK[flagged.severity] <= SEVERITY_RANK[NEEDS_ATTENTION_FLOOR];
  const needsAttention = flaggedMeetsFloor || !!statusFinding;

  return {
    priority_severity: combined?.severity ?? null,
    reason: combined?.reason ?? null,
    reason_source: reasonSource,
    needs_attention: needsAttention,
    causes: {
      finding: flaggedMeetsFloor && !!complianceFinding,
      cost_recommendation: flaggedMeetsFloor && !complianceFinding,
      status: statusFinding ? (status === 'critical' ? 'critical' : 'warning') : null,
    },
  };
}

/** Why a listed resource needs attention, for the page's per-row action. */
export type AttentionCause = ReasonSource;

/**
 * The attention cause of a row, from deriveAttention().causes: null unless it
 * needs attention; otherwise a cause that holds. When more than one holds, the
 * one the reason comes from is preferred, so the cause and the reason shown agree;
 * a reason from a signal that is not a cause (a MEDIUM cost recommendation beside
 * a stopped instance: the recommendation is below the floor) is never the cause.
 */
export function attentionCauseOf(attention: Pick<ReturnType<typeof deriveAttention>, 'needs_attention' | 'reason_source' | 'causes'>): AttentionCause | null {
  if (!attention.needs_attention) return null;
  const holds: Record<AttentionCause, boolean> = {
    finding: attention.causes.finding,
    cost_recommendation: attention.causes.cost_recommendation,
    status: attention.causes.status !== null,
  };
  if (attention.reason_source && holds[attention.reason_source]) return attention.reason_source;
  return holds.finding ? 'finding' : holds.cost_recommendation ? 'cost_recommendation' : holds.status ? 'status' : null;
}

// ─── Shared inventory read — single source of truth for both /stats and / ────
// Both endpoints read the same rows (this organization, not terminated) with
// the same joins, and decide needs_attention with the same predicate
// (attentionOf below); duplicating either would let them drift (exactly what
// happened before — /stats used a separate, cruder status-only query and
// disagreed with the list once compliance/cost data existed).

/** Whose a resource is, from its tags: the rule in INVENTORY_FROM. */
export type Ownership = 'owned' | 'unowned' | 'unknown';
export const OWNERSHIPS: readonly Ownership[] = ['owned', 'unowned', 'unknown'];

type ServiceListFilters = {
  type?: string;
  env?: string;
  search?: string;
  /** Also match the search against tag keys and values. */
  searchTags?: boolean;
  /** aws_resources.region, exactly ('global' for CloudFront). */
  region?: string;
  ownership?: Ownership;
  /** The Team tag value, compared case-insensitively. */
  team?: string;
  /** true: only resources whose tags could be read; false: only those whose tags could not. */
  tagsKnown?: boolean;
};

// Tags keep the key case they have in AWS, and AWS convention is capitalised
// (Environment, Owner, Team), so a tag is read whatever the case of its key.
// A blank value counts as no tag, and never hides a non-blank one under
// another case of the same key.
function tagValue(key: 'environment' | 'owner' | 'team'): string {
  return `(SELECT NULLIF(BTRIM(t.value), '')
             FROM jsonb_each_text(CASE WHEN jsonb_typeof(r.tags) = 'object' THEN r.tags ELSE '{}'::jsonb END) t
            WHERE LOWER(t.key) = '${key}' AND BTRIM(t.value) <> ''
            ORDER BY t.key
            LIMIT 1)`;
}

// No environment tag means the environment is unknown: null, shown as
// "Untagged", never assumed to be production.
const ENVIRONMENT_SQL = `COALESCE(${tagValue('environment')}, NULLIF(BTRIM(r.metadata->>'environment'), ''))`;

/** A SQL text[] literal of fixed resource-type identifiers, never of request input. */
function sqlIdentifierArray(values: readonly string[]): string {
  for (const value of values) {
    if (!/^[a-z0-9-]+$/.test(value)) throw new Error(`Not a resource type identifier: ${value}`);
  }
  return `ARRAY[${values.map((v) => `'${v}'`).join(', ')}]::text[]`;
}

// The tags could not be read: the owner is unknown, not missing. The negation of
// complianceScanner's tagsObserved(), the one definition of "these tags are what
// AWS reported": a recorded 'unavailable' is decisive for every type; otherwise a
// type whose tags come inline with its Describe call (INLINE_TAG_TYPES) is read,
// and any other type only with a recorded 'observed'. IS [NOT] DISTINCT FROM keeps
// a missing tags_state from turning the test into NULL.
const TAGS_UNKNOWN_SQL = `NOT ((r.metadata->>'tags_state') IS DISTINCT FROM 'unavailable'
        AND (r.resource_type = ANY(${sqlIdentifierArray(INLINE_TAG_TYPES)})
             OR (r.metadata->>'tags_state') IS NOT DISTINCT FROM 'observed'))`;

/**
 * Every inventory read's FROM clause. tg holds the Owner and Team tag values
 * (read once per row); os.ownership is the one ownership rule:
 *   unknown  the tags could not be read (TAGS_UNKNOWN_SQL), whatever they hold;
 *   owned    an Owner tag or a Team tag (a Team tag alone is that team's);
 *   unowned  neither.
 * The list's rows, its ?ownership filter and /stats' counts all read os.ownership.
 */
export const INVENTORY_FROM = `aws_resources r
       CROSS JOIN LATERAL (SELECT ${tagValue('owner')} AS owner_tag, ${tagValue('team')} AS team_tag) tg
       CROSS JOIN LATERAL (
         SELECT CASE WHEN ${TAGS_UNKNOWN_SQL} THEN 'unknown'
                     WHEN tg.owner_tag IS NOT NULL OR tg.team_tag IS NOT NULL THEN 'owned'
                     ELSE 'unowned' END AS ownership
       ) os`;

// A resource's active cost recommendations, scoped by the row's own organization.
// Only the rule identity of the metadata is read (the label of a low-activity
// finding, FP2b C-12), never its evidence. EC2 rightsizing only for a plan that
// includes it (C4b-on ON-2, rightsizingVisibleFor).
const costRecommendationsSql = (rightsizingVisible: boolean) => `(SELECT json_agg(json_build_object('issue', cr.issue, 'severity', cr.severity, 'potential_savings', cr.potential_savings,
                                         'rule_identity', json_build_object('rule_version', cr.metadata->'rule_version',
                                                                            'rule', json_build_object('id', cr.metadata->'rule'->'id', 'version', cr.metadata->'rule'->'version'))))
        FROM cost_recommendations cr
       WHERE cr.organization_id = r.organization_id
         AND cr.resource_id = r.resource_id
         AND LOWER(cr.resource_type) = r.resource_type
         AND cr.status = 'ACTIVE'${visibleCostFindingSql(rightsizingVisible, 'cr')}
     )`;

/**
 * The WHERE clause of every inventory read, over INVENTORY_FROM. The explicit
 * organization predicate comes first and every filter is ANDed after it (RLS
 * sits underneath as a second layer, not a replacement).
 */
/**
 * The resources in `region`, other than S3 buckets, that the Services list shows
 * (multi-region PR 3c, founder decision O-1): exactly INVENTORY_FROM + inventoryWhere,
 * the All resources list's own rows (this organization, not terminated; a row with no
 * status is not listed either), filtered to the region. S3 is left out because it is
 * listed and checked in every region on every scan.
 *
 * The one count of a former home region's resources from earlier scans: the change
 * dialog's resources_kept_in_old_region and coverage's previous_home_region_resources
 * both read it, so the dialog, the note, the region row, the tile and the list agree.
 */
export async function countListedRegionalResources(
  db: { query(text: string, values?: unknown[]): Promise<{ rows: any[] }> },
  orgId: string,
  region: string
): Promise<number> {
  const { where, values } = inventoryWhere(orgId, { region });
  const { rows } = await db.query(`SELECT count(*)::int AS n FROM ${INVENTORY_FROM} WHERE ${where} AND r.resource_type <> 's3'`, values);
  return rows[0].n;
}

export function inventoryWhere(orgId: string, filters: ServiceListFilters): { where: string; values: unknown[] } {
  // Services list/stats represent current infrastructure — a soft-terminated
  // resource (see resourceReconciliation.service.ts) is no longer a "service" and
  // must not surface here at all, let alone as a false critical/needs_attention
  // alarm via mapStatus's terminated->critical mapping below.
  const conditions: string[] = ['r.organization_id = $1', "r.status != 'terminated'"];
  const values: unknown[] = [orgId];
  let p = 2;

  if (filters.type && filters.type !== 'all') {
    const typeMap: Record<string, string[]> = {
      'load balancer': ['load-balancer', 'elb'],
      'api gateway':   ['api-gateway'],
    };
    const normalized = filters.type.toLowerCase();
    const dbTypes = typeMap[normalized] ?? [normalized];
    conditions.push(`r.resource_type = ANY($${p++}::text[])`);
    values.push(dbTypes);
  }

  if (filters.env && filters.env.toLowerCase() === 'untagged') {
    conditions.push(`(${ENVIRONMENT_SQL} IS NULL OR LOWER(${ENVIRONMENT_SQL}) = 'untagged')`);
  } else if (filters.env && filters.env !== 'all') {
    conditions.push(`(LOWER(${ENVIRONMENT_SQL}) = LOWER($${p++}))`);
    values.push(filters.env);
  }

  // A substring match: %, _ and \ in the search are literal characters, not
  // LIKE wildcards or escapes. With searchTags, a tag key or value can match too
  // (the row's own tags only), unless the tags could not be read: what such a row
  // stores is not what AWS reports, as ?team treats it.
  if (filters.search) {
    const tagMatch = filters.searchTags
      ? ` OR (os.ownership <> 'unknown' AND EXISTS (SELECT 1
                       FROM jsonb_each_text(CASE WHEN jsonb_typeof(r.tags) = 'object' THEN r.tags ELSE '{}'::jsonb END) st
                      WHERE st.key ILIKE $${p} ESCAPE '\\' OR st.value ILIKE $${p} ESCAPE '\\'))`
      : '';
    conditions.push(`(r.resource_name ILIKE $${p} ESCAPE '\\' OR r.resource_id ILIKE $${p} ESCAPE '\\'${tagMatch})`);
    values.push(`%${filters.search.replace(/[\\%_]/g, '\\$&')}%`);
    p++;
  }

  if (filters.region) {
    conditions.push(`r.region = $${p++}`);
    values.push(filters.region);
  }

  if (filters.ownership) {
    conditions.push(`os.ownership = $${p++}`);
    values.push(filters.ownership);
  }

  // The tag value is stored trimmed (tagValue); the request's value is trimmed the
  // same way. A row whose tags could not be read is on no team, whatever it stores,
  // as /stats' teams count it.
  if (filters.team) {
    conditions.push(`(os.ownership <> 'unknown' AND LOWER(tg.team_tag) = LOWER(BTRIM($${p++})))`);
    values.push(filters.team);
  }

  // With ?env=untagged, tags_known=true leaves out the resources whose tags could
  // not be read: their environment is unknown, not untagged.
  if (filters.tagsKnown !== undefined) {
    conditions.push(filters.tagsKnown ? `os.ownership <> 'unknown'` : `os.ownership = 'unknown'`);
  }

  return { where: conditions.join(' AND '), values };
}

/** The columns the needs-attention predicate reads. */
type AttentionInputs = {
  type: string;
  raw_status: string | null;
  compliance_issues: Parameters<typeof deriveAttention>[1];
  cost_recommendations: Parameters<typeof deriveAttention>[2];
};

/**
 * The one needs-attention predicate. The list's ?needs_attention filter, the
 * list's counts and /stats all call this, over rows read by inventoryWhere, so
 * a count and the rows it counts cannot disagree.
 */
function attentionOf(row: AttentionInputs) {
  const status = mapStatus(row.type, row.raw_status);
  return { status, ...deriveAttention(status, row.compliance_issues, row.cost_recommendations) };
}

async function fetchServices(orgId: string, filters: ServiceListFilters, scope?: DiscoveryScope, planScope: PlanCountScope = NOTHING_MARKED) {
  const { where, values } = inventoryWhere(orgId, filters);
  const rightsizingVisible = await rightsizingVisibleFor(orgId);

  // One statement, so the rows, the total and the counts the list derives from
  // them all come from the same snapshot. No ORDER BY: listServices sets the
  // order (byPriorityThenName / byNameThenId), which needs needs_attention and
  // priority_severity first.
  //
  // Multi-region PR-6a (founder ruling Q6): the same statement says, on every row, whether
  // the organization lists any row outside an earlier scan that a billing hold keeps out or
  // that is not on its plan, whatever the filters (counts.billing_hold / counts.not_on_plan
  // are present exactly then). Only when no row passes the filters (every count 0) is that
  // asked on its own (readRetainedPresence).
  const { rows } = await pool.query(
    `WITH presence AS (${retainedPresenceSql(scope, planScope)})
     SELECT presence.plan_hold_present, presence.plan_not_on_plan_present, listed.*
       FROM presence
       CROSS JOIN (
     SELECT
       r.id,
       COALESCE(r.resource_name, r.resource_id)           AS name,
       r.resource_id,
       r.resource_type                                     AS type,
       ${ENVIRONMENT_SQL}                                  AS environment,
       COALESCE(r.tags->>'region', r.metadata->>'region')  AS region,
       r.status                                            AS raw_status,
       -- The shared pricing rule's inputs as one nested row (placeholder-costs PR 2, C5): the
       -- stored figure is never read by name here and never sent; only the rule's result is.
       (SELECT row_to_json(c) FROM (SELECT ${inventoryCostColumns('r')}) c) AS cost_inputs,
       tg.owner_tag                                        AS owner,
       tg.team_tag                                         AS team,
       os.ownership,
       r.region                                            AS aws_region,
       r.metadata->>'last_deployed'                        AS last_deployed,
       r.last_synced_at,
       r.metadata,
       r.compliance_issues,
       ${costRecommendationsSql(rightsizingVisible)} AS cost_recommendations
     FROM ${INVENTORY_FROM}
     WHERE ${where}
       ) listed`,
    values
  );
  const retainedPresent = rows.length > 0
    ? { billing_hold: rows[0].plan_hold_present === true, not_on_plan: rows[0].plan_not_on_plan_present === true }
    : await readRetainedPresence(orgId, scope, planScope);

  const now = new Date();
  const services = rows.map((row) => {
    const attention = attentionOf(row);
    const { status, priority_severity, reason, needs_attention } = attention;
    return {
      id:           row.id,
      name:         row.name,
      type:         row.type,
      environment:  row.environment ?? null,
      // Kept for older clients: tags.region / metadata.region, null in practice.
      // aws_region is the stored region the resource was discovered in.
      region:       row.region,
      aws_region:   row.aws_region as string,
      status,
      // No real monitoring data source exists yet — null rather than a fabricated figure.
      uptime:       null,
      owner:        row.owner  ?? null,
      team:         row.team   ?? null,
      // The rule's result: a priced figure with its basis, or the kind's words (never the stored figure).
      cost:         inventoryCost(row.cost_inputs ?? {}, now),
      last_deployed: row.last_deployed ?? row.last_synced_at ?? null,
      metadata:     row.metadata ?? {},
      priority_severity,
      needs_attention,
      reason,
      // When the row was last listed by a discovery (never metadata.last_deployed).
      last_seen_at: row.last_synced_at ?? null,
      ownership:    row.ownership as Ownership,
      // Why a resource that needs attention does (attentionCauseOf); null otherwise.
      attention_cause: attentionCauseOf(attention),
      // Default-on PR-1 (D5, OD-5): only on a row an earlier scan found in a region not
      // scanned now, while multi-region discovery is off. Still listed; in no count.
      // Multi-region PR-6a: otherwise, why the row is not counted toward the plan, only when
      // it is not (plan-count.repository, one reason per row; an earlier-scan row gets none).
      ...notCountedMarkerOf(scope, planScope, row),
    };
  });
  return { services, retainedPresent };
}

/**
 * Multi-region PR-6a (Q6): one row saying whether the organization lists any row, outside an
 * earlier scan, that a billing hold keeps out (plan_hold_present) or that is not on its plan
 * (plan_not_on_plan_present). inventoryWhere's own two conditions with no filter: this
 * organization ($1), not terminated.
 */
function retainedPresenceSql(scope: DiscoveryScope | undefined, planScope: PlanCountScope): string {
  const listedInScope = `r.organization_id = $1 AND r.status != 'terminated'${scope ? resourceInScopeSql(scope, 'r') : ''}`;
  return `SELECT EXISTS (SELECT 1 FROM aws_resources r WHERE ${listedInScope} AND (${holdConditionOn(planScope, 'r.resource_type')}) IS TRUE) AS plan_hold_present,
                 EXISTS (SELECT 1 FROM aws_resources r WHERE ${listedInScope} AND (${notOnPlanConditionOn(planScope, 'r.resource_type')}) IS TRUE) AS plan_not_on_plan_present`;
}

/** retainedPresenceSql on its own: only when the list's statement returned no row. */
async function readRetainedPresence(orgId: string, scope: DiscoveryScope | undefined, planScope: PlanCountScope): Promise<{ billing_hold: boolean; not_on_plan: boolean }> {
  const { rows } = await pool.query(retainedPresenceSql(scope, planScope), [orgId]);
  return { billing_hold: rows[0].plan_hold_present === true, not_on_plan: rows[0].plan_not_on_plan_present === true };
}

function notCountedMarkerOf(
  scope: DiscoveryScope | undefined,
  planScope: PlanCountScope,
  row: { type: string; aws_region: string | null; metadata: unknown }
): { from_earlier_scan?: true; not_counted_reason?: NotCountedReason } {
  if (scope && !resourceInScope(scope, { resource_type: row.type, region: row.aws_region })) return { from_earlier_scan: true as const };
  const reason = notCountedReasonOf(planScope, { type: row.type, metadata: row.metadata });
  return reason === null ? {} : { not_counted_reason: reason };
}


type ServiceRowOut = Awaited<ReturnType<typeof fetchServices>>['services'][number];

// The same comparison the page uses (localeCompare with 'en'), so a page the
// browser re-sorts keeps the server's order. The row id breaks every tie, so
// rows with equal names never move between pages.
const NAME_COLLATOR = new Intl.Collator('en');

function byNameThenId(a: ServiceRowOut, b: ServiceRowOut): number {
  return NAME_COLLATOR.compare(a.name ?? '', b.name ?? '') || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

function byPriorityThenName(a: ServiceRowOut, b: ServiceRowOut): number {
  const ra = a.priority_severity ? SEVERITY_RANK[a.priority_severity] : 4;
  const rb = b.priority_severity ? SEVERITY_RANK[b.priority_severity] : 4;
  return ra - rb || byNameThenId(a, b);
}

// ?sort=attention: the resources that need attention first, by severity, then
// every other resource. Only a resource that needs attention is ranked by its
// severity: a finding below the attention floor never lifts a row above the
// resources with nothing flagged.
function byAttentionThenName(a: ServiceRowOut, b: ServiceRowOut): number {
  const ra = a.needs_attention && a.priority_severity ? SEVERITY_RANK[a.priority_severity] : 4;
  const rb = b.needs_attention && b.priority_severity ? SEVERITY_RANK[b.priority_severity] : 4;
  return ra - rb || byNameThenId(a, b);
}

export type ServicesSort = 'name' | 'attention';
export const SERVICES_SORTS: readonly ServicesSort[] = ['name', 'attention'];

export const DEFAULT_PAGE_SIZE = 50;
export const MAX_PAGE_SIZE = 100;

export interface ServicesListPage {
  services: ServiceRowOut[];
  pagination: { page: number; limit: number; total: number; total_pages: number; has_more: boolean };
  /**
   * The filtered set (type/env/search) split by the predicate; ?needs_attention does not narrow these.
   * Default-on PR-1 (FD-3, FD-1): from_earlier_scan is present only while the discovery scope is
   * limited. It counts the rows marked from_earlier_scan in exactly the set pagination.total counts
   * (after ?needs_attention), so a header or link can say how many of the listed rows are from an
   * earlier scan. needs_attention and no_flagged_issues leave those rows out.
   * Multi-region PR-6a (D6 (b), Q6): not_on_plan and billing_hold count the rows marked with
   * that not_counted_reason in the same set, each present only while the organization lists
   * any such row; needs_attention and no_flagged_issues leave those rows out too. Proven
   * default VPCs stay in both (D2).
   */
  counts: { needs_attention: number; no_flagged_issues: number; from_earlier_scan?: number; not_on_plan?: number; billing_hold?: number };
}

/**
 * One page of the list. Every number is computed over the full filtered,
 * organization-scoped set, never over the page: pagination.total is the size of
 * the set after ?needs_attention, counts split the set before it. Needs-attention
 * rows sort by severity, then name; the others by name; the row id breaks ties.
 * With both kinds listed, sort 'attention' puts the needs-attention rows first
 * (byAttentionThenName); 'name', the default, sorts every row by name.
 */
async function listServices(
  orgId: string,
  filters: ServiceListFilters,
  options: { needsAttention?: boolean; page: number; limit: number; sort?: ServicesSort }
): Promise<ServicesListPage> {
  // Default-on PR-1 (D5, OD-5): rows from an earlier scan stay listed (and filtered) but
  // are in neither count. Without a limited scope, counts are exactly as before.
  const scope = await readDiscoveryScope(pool, orgId, { logLabel: null });
  // Multi-region PR-6a: rows a billing hold keeps out or not on the plan stay listed (marked)
  // and are in neither count either; proven default VPCs stay in both (D2).
  const planScope = await readPlanCountScope(orgId);
  const { services: all, retainedPresent } = await fetchServices(orgId, filters, scope.limited ? scope : undefined, planScope);
  const needsAttention = all.filter((s) => s.needs_attention);
  const counted = all.filter((s) => !('from_earlier_scan' in s) && pageCounts(s.not_counted_reason ?? null));
  const countedAttention = counted.filter((s) => s.needs_attention).length;
  const counts = { needs_attention: countedAttention, no_flagged_issues: counted.length - countedAttention };

  const selected = options.needsAttention === true ? needsAttention.sort(byPriorityThenName)
    : options.needsAttention === false ? all.filter((s) => !s.needs_attention).sort(byNameThenId)
    : all.sort(options.sort === 'attention' ? byAttentionThenName : byNameThenId);

  const total = selected.length;
  const totalPages = Math.ceil(total / options.limit);
  const start = (options.page - 1) * options.limit;
  // FD-3 / FD-1: over `selected`, the set pagination.total counts; only while limited (else as before).
  const fromEarlier = scope.limited ? { from_earlier_scan: selected.filter((s) => 'from_earlier_scan' in s).length } : {};
  // PR-6a (Q6): over `selected` too, each only while the organization lists such a row.
  const marked = (reason: NotCountedReason) => selected.filter((s) => s.not_counted_reason === reason).length;
  const retained = {
    ...(retainedPresent.not_on_plan ? { not_on_plan: marked('not_on_plan') } : {}),
    ...(retainedPresent.billing_hold ? { billing_hold: marked('billing_hold') } : {}),
  };
  return {
    services: selected.slice(start, start + options.limit),
    pagination: { page: options.page, limit: options.limit, total, total_pages: totalPages, has_more: options.page < totalPages },
    counts: { ...counts, ...fromEarlier, ...retained },
  };
}

/** aws_resources.region of a global resource (CloudFront): not a region. */
export const GLOBAL_REGION = 'global';

/**
 * Where the needs-attention resources are (multi-region PR 3a, G1): over the SAME rows
 * and the SAME predicate (attentionOf) as needs_attention, so the scope can never
 * disagree with the count.
 *   regions  how many distinct regions hold at least one needs-attention resource
 *            ('global' and a null region are not regions);
 *   global   how many needs-attention resources are global (CloudFront).
 * A needs-attention resource with no recorded region is in neither number.
 */
export interface AttentionScope {
  regions: number;
  global: number;
}

/** /stats' numbers from one read of the inventory. Pure, so its parity can be tested. */
export function serviceStatsFrom(rows: Array<AttentionInputs & { region?: string | null }>) {
  const findingsBySeverity: Record<PrioritySeverity, number> = { critical: 0, high: 0, medium: 0, low: 0 };
  // The resources that need attention, by their priority_severity (resources, not findings).
  const attentionBySeverity: Record<PrioritySeverity, number> = { critical: 0, high: 0, medium: 0, low: 0 };
  const attentionReasons = { with_finding: 0, with_cost_recommendation: 0, stopped_or_degraded: 0, failed: 0 };
  let needsAttention = 0;
  const attentionRegions = new Set<string>();
  let attentionGlobal = 0;
  for (const row of rows) {
    for (const finding of activeComplianceFindings(row.compliance_issues)) {
      if (finding.severity in findingsBySeverity) findingsBySeverity[finding.severity]++;
    }
    const { needs_attention, priority_severity, causes } = attentionOf(row);
    if (needs_attention) {
      needsAttention++;
      if (row.region === GLOBAL_REGION) attentionGlobal++;
      else if (typeof row.region === 'string' && row.region !== '') attentionRegions.add(row.region);
    }
    if (needs_attention && priority_severity) attentionBySeverity[priority_severity]++;
    if (causes.finding) attentionReasons.with_finding++;
    if (causes.cost_recommendation) attentionReasons.with_cost_recommendation++;
    if (causes.status === 'warning') attentionReasons.stopped_or_degraded++;
    if (causes.status === 'critical') attentionReasons.failed++;
  }
  const total = rows.length;
  return {
    total,
    healthy: total - needsAttention,
    needs_attention: needsAttention,
    findings_by_severity: findingsBySeverity,
    attention_reasons: attentionReasons,
    attention_by_severity: attentionBySeverity,
    attention_scope: { regions: attentionRegions.size, global: attentionGlobal } as AttentionScope,
  };
}

/** How many team values /stats lists. */
export const STATS_TEAMS_LIMIT = 200;

/** /stats' counts that SQL computes over the same rows (see the /stats statement). */
interface InventoryFacets {
  ownership: Record<Ownership, number>;
  unknown_by_type: Record<string, number>;
  regions: { region: string; count: number }[];
  teams: { all: { team: string; count: number }[]; total_teams: number };
  mapped_to_service: number;
}

// ─── Single-row fetch, mirroring fetchServices' terminated exclusion ────────
// GET /:id below is a detail view of the same "current infrastructure" list
// fetchServices serves — a soft-terminated resource must not be reachable
// here either, let alone mapped to a false critical status via mapStatus.
// fetchServices() itself isn't reused directly because this needs a single
// id-scoped row, not the list's type/env/search filters.

export async function fetchServiceById(orgId: string, id: string) {
  const { rows } = await pool.query(
    `SELECT * FROM aws_resources WHERE id = $1 AND organization_id = $2 AND status != 'terminated'`,
    [id, orgId]
  );
  if (rows.length === 0) return null;

  const row = withoutAwsAccount(rows[0]);
  const status = mapStatus(row.resource_type, row.status);
  return { ...row, status, uptime: null };
}

// ─── GET /api/services/stats ─────────────────────────────────────────────────
// Must be registered before /:id or Express treats "stats" as an id param

router.get('/stats', authenticateToken, async (req: Request, res: Response): Promise<void> => {
  try {
    const orgId = req.organizationId;
    if (!orgId) { res.status(401).json({ success: false, error: 'Unauthorized' }); return; }

    // One read of the whole inventory (no filters, no limit): a true org-wide
    // count through the same WHERE and the same needs-attention predicate as the
    // list, so the two can never disagree on what "needs attention" means.
    //
    // findings_by_severity says how many current findings of each severity the
    // resources carry (same currency rule as needs_attention:
    // isActiveComplianceFinding), so a page that labels the needs_attention count
    // can say how many are Critical instead of assuming so. attention_reasons says
    // why the needs_attention resources are counted; a resource can be in more
    // than one.
    //
    // The ownership, region and team counts are computed in SQL over the same
    // rows, in the same statement, so every number comes from one snapshot:
    //   ownership         by os.ownership (INVENTORY_FROM), the list's ?ownership rule;
    //   unknown_by_type   the 'unknown' ones, by resource type;
    //   regions           by aws_resources.region, the list's ?region values;
    //   teams             by Team tag value, case-insensitively (the list's ?team
    //                     rule), labelled with the most common casing (a tie: the
    //                     first in byte order, COLLATE "C"); only rows whose tags
    //                     were read; at most STATS_TEAMS_LIMIT, largest first, ties
    //                     by the lowercased value in byte order;
    //   mapped_to_service rows whose service_id names a service of this organization.
    // facets is one row, so the LEFT JOIN returns it even with no resources. It is
    // returned on that one row only (rn 1, or the lone row of an empty inventory),
    // not repeated on every resource row.
    //
    // Default-on PR-1 (D5, OD-4): while multi-region discovery is off, resources from an
    // earlier scan of a region not scanned now are in no count here (inScope); the regions
    // facet, the list's ?region values, still lists every region with its listed rows. With
    // no limited scope, the statement is exactly as before.
    //
    // Multi-region PR-6a (D6 (b)): rows a billing hold keeps out or not on the plan are in no
    // count here either (planKept, always in the statement: FALSE where the plan marks
    // nothing); proven default VPCs stay in (D2). The regions facet is always over the
    // listed rows, so a region whose only rows are left out stays a ?region value (PR-1's
    // exception); with nothing left out that is the same set as inv.
    const { where, values } = inventoryWhere(orgId, {});
    const inScope = resourceInScopeSql(await readDiscoveryScope(pool, orgId, { logLabel: null }), 'r');
    const planKept = planPageFilterSql(await readPlanCountScope(orgId), 'r');
    const rightsizingVisible = await rightsizingVisibleFor(orgId);
    const regionsFrom = `(SELECT r.region FROM ${INVENTORY_FROM} WHERE ${where}) listed`;
    const { rows } = await pool.query(
      `WITH inv AS (
         SELECT ROW_NUMBER() OVER () AS rn, r.id, r.resource_type AS type, r.status AS raw_status, r.compliance_issues,
                ${costRecommendationsSql(rightsizingVisible)} AS cost_recommendations,
                r.region, r.service_id, tg.team_tag, os.ownership
           FROM ${INVENTORY_FROM}
          WHERE ${where}${inScope}${planKept}
       ),
       facets AS (
         SELECT json_build_object(
           'ownership', json_build_object(
             'owned',   (SELECT COUNT(*) FROM inv WHERE ownership = 'owned'),
             'unowned', (SELECT COUNT(*) FROM inv WHERE ownership = 'unowned'),
             'unknown', (SELECT COUNT(*) FROM inv WHERE ownership = 'unknown')
           ),
           'unknown_by_type', COALESCE(
             (SELECT json_object_agg(type, n ORDER BY type)
                FROM (SELECT type, COUNT(*) AS n FROM inv WHERE ownership = 'unknown' GROUP BY type) u),
             '{}'::json),
           'regions', COALESCE(
             (SELECT json_agg(json_build_object('region', region, 'count', n) ORDER BY n DESC, region COLLATE "C")
                FROM (SELECT region, COUNT(*) AS n FROM ${regionsFrom} GROUP BY region) g),
             '[]'::json),
           'teams', (
             SELECT json_build_object(
                      'all', COALESCE(json_agg(json_build_object('team', label, 'count', n) ORDER BY rk) FILTER (WHERE rk <= ${STATS_TEAMS_LIMIT}), '[]'::json),
                      'total_teams', COUNT(*))
               FROM (SELECT mode() WITHIN GROUP (ORDER BY team_tag COLLATE "C") AS label,
                            COUNT(*) AS n,
                            ROW_NUMBER() OVER (ORDER BY COUNT(*) DESC, LOWER(team_tag) COLLATE "C") AS rk
                       FROM inv
                      WHERE ownership <> 'unknown' AND team_tag IS NOT NULL
                      GROUP BY LOWER(team_tag)) t
           ),
           'mapped_to_service', (
             SELECT COUNT(*) FROM inv
              WHERE inv.service_id IS NOT NULL
                AND EXISTS (SELECT 1 FROM services s WHERE s.id = inv.service_id AND s.organization_id = $1)
           )
         ) AS facets
       )
       SELECT CASE WHEN inv.rn IS NULL OR inv.rn = 1 THEN facets.facets END AS facets,
              inv.id, inv.type, inv.raw_status, inv.compliance_issues, inv.cost_recommendations, inv.region
         FROM facets LEFT JOIN inv ON true`,
      values
    );
    const facets = rows.find((row) => row.facets !== null)!.facets as InventoryFacets;
    const stats = serviceStatsFrom(rows.filter((row) => row.id !== null));

    // Connected means what the connect flow means: the organization has an
    // eligible aws_accounts row (status 'active', aws-accounts.repository.ts).
    // POST /api/aws/accounts writes the only one (status 'active') and refuses
    // a second as "already has a connected AWS account" (UNIQUE org_id). The
    // count is independent of the inventory: resources left from an earlier
    // connection, or seeded, do not make an account connected.
    const awsAccountsConnected = await countEligibleAwsAccounts(pool, orgId);

    // No real monitoring data source exists yet — avg_uptime is intentionally null
    // rather than a fabricated figure.
    res.json({
      success: true,
      stats: {
        total: stats.total, healthy: stats.healthy, needs_attention: stats.needs_attention, avg_uptime: null,
        findings_by_severity: stats.findings_by_severity,
        attention_reasons: stats.attention_reasons,
        aws_accounts_connected: awsAccountsConnected,
        attention_by_severity: stats.attention_by_severity,
        attention_scope: stats.attention_scope,
        ownership: facets.ownership,
        unknown_by_type: facets.unknown_by_type,
        regions: facets.regions,
        teams: { top: facets.teams.all.slice(0, 3), all: facets.teams.all, total_teams: facets.teams.total_teams },
        mapped_to_service: facets.mapped_to_service,
      },
    });
  } catch (err: any) {
    res.status(500).json(errorResponse(reportError('services.stats', err, { context: { org: req.organizationId } })));
  }
});

// ─── POST /api/services/discover ─────────────────────────────────────────────

/**
 * The discover result's regions_checked (multi-region PR 2): present only when multi-region
 * discovery was on for the scan; counts, no copy (PR 3 words them). Default-on PR-1 (D3): the
 * scan's own start state decides, so a scan that started on reports the regions it checked
 * (its job also carries multi_region_switched_off if the setting went off while it ran). A
 * joined scan's result has no start state: the resolver's answer now decides (OD-9).
 * Fail-soft: a read that fails leaves the key out (logged by error name), never the scan's answer.
 */
async function discoverRegionsChecked(orgId: string, jobId: string, multiRegionAtStart: boolean | undefined): Promise<{ regions_checked?: ScanRegionsChecked }> {
  try {
    const on = multiRegionAtStart
      ?? (await resolveMultiRegionDiscovery(pool, orgId, 'workspace_default', { logLabel: '[Services/discover]' })).effective;
    if (!on) return {};
    const checked = await readScanRegionsChecked(pool, orgId, jobId);
    return checked ? { regions_checked: checked } : {};
  } catch (error: unknown) {
    console.warn(`[Services/discover] regions_checked_unreadable: org ${orgId} (${error instanceof Error ? error.name : 'unknown error'})`);
    return {};
  }
}

/** A stored step error that holds a code and nothing else ("EC2: access_denied"): safe to log. */
const CODED_STEP = /^[A-Za-z0-9 ]{2,40}: [a-z_]{1,40}$/;

/**
 * The discover answer's errors: fixed text, never a step's own (PR-P2), with one
 * reference for the job. Failed steps read as the discovery_incomplete text, which,
 * unlike the jobs list's, can point to that reference; errorCode comes only with
 * a text that has a code; the other approved messages have none. A joined scan answers from its stored
 * job, which an older release may have written, so both paths go through here. What AWS
 * answered each failed step is logged under the same reference as the step fails
 * (awsResourceDiscovery.ts stepCode).
 */
function discoverErrors(result: { job_id: string; errors: string[] }): { errors: string[]; errorCode?: string; errorReference?: string } {
  const text = publicDiscoveryErrorMessage(result.errors.join('; '));
  if (text === null) return { errors: [] };
  // A scan that failed as a whole stored the live answer's text, with the reference its log line has.
  const coded = codedFailureText(text);
  if (coded) return { errors: [coded.text], errorCode: coded.code, errorReference: coded.reference };
  // Stored, as it is answered live, without a reference.
  if (text === PLATFORM_AWS_UNAVAILABLE_MESSAGE) return { errors: [text] };
  const steps = result.errors.filter((step) => CODED_STEP.test(step)).join('; ');
  const shownCode = text.includes(DISCOVERY_STEPS_INCOMPLETE_MESSAGE)
    ? 'discovery_incomplete'
    : TEMPORARY_AWS_CODES.find((known) => text === publicErrorMessage(known));
  const { code, reference } = reportStoredRow(DISCOVERY_JOB_SURFACE, result.job_id, shownCode ?? 'unspecified', steps || 'stored text withheld', { failed: result.errors.length });
  const shown = text.replace(DISCOVERY_STEPS_INCOMPLETE_MESSAGE, publicErrorMessage('discovery_incomplete'));
  return { errors: [`${shown} Reference: ${reference}.`], ...(shownCode ? { errorCode: code } : {}), errorReference: reference };
}

/**
 * The answer of a scan that must not read as a success (PR-P2b): the one this request
 * joined failed as a whole, or not one Region could be checked. The same body and status as
 * the same failure answered live.
 */
function failedScanResponse(result: { job_id: string; errors: string[] }): { status: number; body: Record<string, unknown> } {
  const { errors: [stored], errorCode, errorReference } = discoverErrors(result);
  if (stored === PLATFORM_AWS_UNAVAILABLE_MESSAGE) return { status: 503, body: { success: false, error: stored, jobId: result.job_id } };
  if (stored) {
    return {
      status: errorCode === 'connection_failed' ? 409 : 500,
      body: { success: false, error: stored, ...(errorCode ? { code: errorCode } : {}), reference: errorReference, jobId: result.job_id },
    };
  }
  const unspecified = reportStoredRow(DISCOVERY_JOB_SURFACE, result.job_id, 'unspecified', 'no stored text');
  return { status: 500, body: { ...errorResponse(unspecified), jobId: result.job_id } };
}

router.post('/discover', authenticateToken, requireMember, checkDiscoveryLimit, discoveryRateLimiter, async (req: Request, res: Response): Promise<void> => {
  try {
    const orgId = req.organizationId;
    if (!orgId) { res.status(401).json({ success: false, error: 'Unauthorized' }); return; }

    console.log(`[Services/discover] Starting for org ${orgId}`);
    // Joins a scan already running for this account and answers with its totals
    // (multi-region plan M4b, §4.6); 409 below after the wait cap.
    const result = await discoveryService.discoverOrJoin(orgId);

    if (result.failed) {
      const { status, body } = failedScanResponse(result);
      res.status(status).json(body);
      return;
    }

    res.json({
      success:    true,
      message:    `Discovery complete — ${result.resources_discovered} new, ${result.resources_updated} updated`,
      discovered: result.resources_discovered,
      updated:    result.resources_updated,
      ...discoverErrors(result),
      warnings:   result.warnings ?? [],
      jobId:      result.job_id,
      // Multi-region PR 2: how this scan's regions came out, for a flagged organization
      // only; without the flag the response is exactly as before.
      ...(await discoverRegionsChecked(orgId, result.job_id, multiRegionAtStartOf(result))),
    });
  } catch (err: any) {
    // No eligible AWS account (PR1): refused by the discovery guard before anything
    // was written. By class: a connected account's AssumeRole failure is answered below.
    if (isAwsAccountNotConnected(err)) {
      res.status(409).json({ success: false, code: AWS_NOT_CONNECTED_CODE, error: SCAN_NOT_CONNECTED_MESSAGE });
      return;
    }
    console.error('[Services/discover]', awsErrorForLog(err));
    if (isScanBusy(err)) {
      res.status(409).json({ success: false, error: SCAN_BUSY_MESSAGE });
      return;
    }
    if (isAwsAccountAmbiguous(err)) {
      res.status(409).json({ success: false, error: AWS_ACCOUNT_AMBIGUOUS_MESSAGE });
      return;
    }
    // Only a connection that is proven broken: a role AWS could not take just now is answered below.
    if (isConnectionBroken(err)) {
      res.status(409).json(errorResponse(reportError('discovery.run', err, { context: { org: req.organizationId } })));
      return;
    }
    if (isPlatformAwsCredentialsUnavailable(err)) {
      res.status(503).json({ success: false, error: PLATFORM_AWS_UNAVAILABLE_MESSAGE });
      return;
    }
    // The real error is logged above; AWS messages can name ARNs and account
    // IDs, so the response carries only the code's fixed text, with the reference.
    res.status(500).json(errorResponse(reportError('discovery.run', err, { context: { org: req.organizationId } })));
  }
});

// ─── GET /api/services — aws_resources-backed list ───────────────────────────
// Reading the list is never blocked by a plan limit: the services limit counts
// the registry, not the resources this list returns.
//
// Paged with ?page (from 1) and ?limit (default DEFAULT_PAGE_SIZE, at most
// MAX_PAGE_SIZE). ?needs_attention=true lists only the resources that need
// attention, =false only the others; absent lists both.
//
// Further filters, each ANDed after the organization predicate:
//   ?region=     aws_resources.region, exactly
//   ?ownership=  owned | unowned | unknown (the rule in INVENTORY_FROM)
//   ?team=       the Team tag value, case-insensitively
//   ?tags_known= true: only resources whose tags were read; false: only the others
//   ?search_tags=true  ?search also matches tag keys and values
// ?sort=attention lists the resources that need attention first (byAttentionThenName);
// the default, name, is unchanged.

// A repeated parameter (?env=a&env=b) arrives as an array and a bracketed one
// (?env[x]=y) as an object: the first string value is used, anything else is
// no filter.
function firstQueryValue(value: unknown): string | undefined {
  const first = Array.isArray(value) ? value[0] : value;
  return typeof first === 'string' ? first : undefined;
}

// undefined when absent, null when present but not a positive integer.
function positiveIntegerParam(value: string | undefined): number | undefined | null {
  if (value === undefined) return undefined;
  if (!/^[1-9]\d{0,8}$/.test(value)) return null;
  return Number(value);
}

function booleanParam(value: string | undefined): boolean | undefined | null {
  if (value === undefined) return undefined;
  if (value === 'true') return true;
  if (value === 'false') return false;
  return null;
}

// undefined when absent or empty, null when present but not one of `allowed`.
function oneOfParam<T extends string>(value: string | undefined, allowed: readonly T[]): T | undefined | null {
  if (value === undefined || value === '') return undefined;
  return (allowed as readonly string[]).includes(value) ? (value as T) : null;
}

// A tag search compares the term with every tag of every row, so its length is capped.
export const MAX_TAG_SEARCH_LENGTH = 200;

router.get('/', authenticateToken, async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  const orgId = req.organizationId;
  if (!orgId) { res.status(401).json({ success: false, error: 'Unauthorized' }); return; }

  const page = positiveIntegerParam(firstQueryValue(req.query.page));
  const limit = positiveIntegerParam(firstQueryValue(req.query.limit));
  const needsAttention = booleanParam(firstQueryValue(req.query.needs_attention));
  const ownership = oneOfParam(firstQueryValue(req.query.ownership), OWNERSHIPS);
  const sort = oneOfParam(firstQueryValue(req.query.sort), SERVICES_SORTS);
  const tagsKnown = booleanParam(firstQueryValue(req.query.tags_known));
  const searchTags = booleanParam(firstQueryValue(req.query.search_tags));
  const search = firstQueryValue(req.query.search);
  const team = firstQueryValue(req.query.team);
  if (page === null)  { res.status(400).json({ success: false, error: 'page must be a positive integer' }); return; }
  if (limit === null) { res.status(400).json({ success: false, error: 'limit must be a positive integer' }); return; }
  if (needsAttention === null) { res.status(400).json({ success: false, error: 'needs_attention must be true or false' }); return; }
  if (ownership === null) { res.status(400).json({ success: false, error: 'ownership must be owned, unowned or unknown' }); return; }
  if (sort === null) { res.status(400).json({ success: false, error: 'sort must be name or attention' }); return; }
  if (tagsKnown === null) { res.status(400).json({ success: false, error: 'tags_known must be true or false' }); return; }
  if (searchTags === null) { res.status(400).json({ success: false, error: 'search_tags must be true or false' }); return; }
  if (team !== undefined && team.trim() === '') { res.status(400).json({ success: false, error: 'team must not be empty' }); return; }
  if (searchTags && search && search.length > MAX_TAG_SEARCH_LENGTH) {
    res.status(400).json({ success: false, error: `search must be at most ${MAX_TAG_SEARCH_LENGTH} characters when search_tags is true` });
    return;
  }

  try {
    const result = await listServices(orgId, {
      type:   firstQueryValue(req.query.type),
      env:    firstQueryValue(req.query.env),
      search,
      searchTags: searchTags ?? false,
      region: firstQueryValue(req.query.region),
      ownership,
      team,
      tagsKnown,
    }, {
      needsAttention,
      sort,
      page:  page ?? 1,
      // Larger requests get the largest page, not an error.
      limit: Math.min(limit ?? DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE),
    });

    // total stays at the top level for older clients; it is pagination.total.
    res.json({ success: true, services: result.services, total: result.pagination.total, pagination: result.pagination, counts: result.counts });
  } catch (err: any) {
    console.error('[Services/list]', err);
    // The real error is logged above; the response carries only a fixed message.
    res.status(500).json({ success: false, error: 'Failed to load services' });
  }
});

// ─── GET /api/services/registered — the services table ───────────────────────

/**
 * The services registered in this organization (POST /api/services), newest
 * first. These, not the discovered resources GET / returns, are what
 * dependencies and deployments reference. Scoped by an explicit
 * organization_id predicate as well as RLS; a team is named only when it
 * belongs to the same organization. Declared before /:id, which would
 * otherwise take "registered" as an id.
 */
router.get('/registered', authenticateToken, async (req: Request, res: Response): Promise<void> => {
  const orgId = req.organizationId;
  if (!orgId) { res.status(401).json({ success: false, error: 'Unauthorized' }); return; }

  try {
    const { rows } = await pool.query(
      `SELECT s.id, s.name, s.owner, s.team_id, t.name AS team_name, s.github_url, s.status, s.created_at
         FROM services s
         LEFT JOIN teams t ON t.id = s.team_id AND t.organization_id = s.organization_id
        WHERE s.organization_id = $1
        ORDER BY s.created_at DESC, s.id`,
      [orgId]
    );
    res.json({ success: true, services: rows, total: rows.length });
  } catch (err: unknown) {
    console.error('[Services/registered]', err);
    res.status(500).json({ success: false, error: 'Failed to load registered services' });
  }
});

// ─── GET /api/services/limit — the services limit, for the UI ───────────────

/**
 * The organization's services limit and usage, from the same resolver that
 * POST /api/services enforces (serviceCapacityOf), so the UI says what the
 * server will decide. `max` null = unlimited. Explanatory only: the 402 from
 * POST is the guarantee. Declared before /:id.
 */
router.get('/limit', authenticateToken, async (req: Request, res: Response): Promise<void> => {
  const orgId = req.organizationId;
  if (!orgId) { res.status(401).json({ success: false, error: 'Unauthorized' }); return; }

  try {
    const capacity = await serviceCapacityOf(pool, orgId);
    const unlimited = capacity.limit === -1;
    const plan = Object.prototype.hasOwnProperty.call(PLAN_NAME, capacity.effectiveTier)
      ? PLAN_NAME[capacity.effectiveTier]
      : null;
    res.json({
      success: true,
      limit: {
        used: capacity.used,
        max: unlimited ? null : capacity.limit,
        plan,
        freePlan: PLAN_NAME.free,
        reached: !unlimited && capacity.used >= capacity.limit,
        upgradeAvailable: capacity.upgradeAvailable,
        reason: capacity.reason,
        message: unlimited ? null : serviceLimitMessage(capacity),
      },
    });
  } catch (err: unknown) {
    console.error('[Services/limit]', err instanceof Error ? err.name : 'error');
    res.status(500).json({ success: false, error: 'Failed to load the services limit' });
  }
});

// ─── GET /api/services/:id — aws_resources-backed detail ─────────────────────

router.get('/:id', authenticateToken, async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  const orgId = req.organizationId;
  if (!orgId) { res.status(401).json({ success: false, error: 'Unauthorized' }); return; }

  // Try aws_resources first (UUID match)
  try {
    const service = await fetchServiceById(orgId, req.params.id);
    if (service) {
      res.json({ success: true, service });
      return;
    }
  } catch {
    // Fall through to legacy controller
  }

  // Fall through to legacy controller for services-table records
  validateParams(uuidParamSchema)(req, res, () => controller.getById(req, res, next));
});

// ─── Legacy controller routes (services table — create/update/delete) ─────────

// POST is limited by the plan's services limit inside its own transaction (ServicesController.create).
router.post(   '/',    authenticateToken, requireCurrentAdminOrOwner, refuseDemoWorkspace, validateBody(createServiceSchema), (req, res, next) => controller.create(req, res, next));
router.put(    '/:id', authenticateToken, requireCurrentAdminOrOwner, validateParams(uuidParamSchema), validateBody(updateServiceSchema), (req, res, next) => controller.update(req, res, next));
router.delete( '/:id', authenticateToken, requireCurrentAdminOrOwner, validateParams(uuidParamSchema), (req, res, next) => controller.delete(req, res, next));

export default router;
