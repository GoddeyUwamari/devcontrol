/**
 * The connection's Compute Optimizer data as the API serves it (C4b-on ON-7): the checks responses
 * of Connect AWS (computeOptimizerViewFor) and the account state in GET /cost-recommendations/stats
 * (ec2RightsizingAccountStateFor, FD-5). No AWS call, and nothing is written.
 *
 * With the EC2 rightsizing gate off, the checks view is what it was before ON-7 and the /stats block
 * is absent; neither reads the plan, the readiness or the membership. Never an account ID, a role ARN
 * or an External ID.
 */
import { pool } from '../config/database';
import { isEc2RightsizingEnabled } from '../config/ec2-rightsizing-rule';
import { PLAN_ENTITLEMENTS } from '../config/plan-entitlements';
import { getOrganizationEntitlement, tierMeetsRequirement, type EntitlementHold } from '../middleware/subscription.middleware';
import { findEligibleAwsAccount } from '../repositories/aws-accounts.repository';
import {
  readComputeOptimizerReadinessOrNull,
  readConnectionChecksOrNull,
  type ConnectionChecksRow,
} from '../repositories/aws-connection-checks.repository';
import type { CostRecommendationsRepository } from '../repositories/cost-recommendations.repository';
import { isComputeOptimizerEligible } from './aws-client-factory.service';
import { rightsizingOnPlan } from './cost-finding-visibility';
import {
  computeOptimizerAccountState,
  computeOptimizerView,
  type ComputeOptimizerAccountState,
  type ComputeOptimizerReadiness,
  type ComputeOptimizerView,
  type StoredComputeOptimizerReadiness,
} from './compute-optimizer-readiness';
import { isCurrentOwnerOf } from './current-owner';
import { OFFERED_ROLE_CONTRACT } from './customer-role-template';
import { templateV2Links } from './launch-stack';

const errorName = (error: unknown) => (error instanceof Error ? error.name : 'unknown error');

/**
 * Compute Optimizer PR-2 (D1, D4): the connection's Compute Optimizer data for the checks
 * responses. Computed from the saved compare at read time; the stored readiness is read only
 * while the EC2 rightsizing gate is on (never today), and a missing column reads as none.
 * `deliverable` is false while the gate is off, and nothing renders it before C4b-on.
 * The update prompt also needs a plan with EC2 rightsizing (locked mock, table C); the plan is read
 * only when the prompt would otherwise show.
 */
export async function computeOptimizerViewFor(
  orgId: string,
  account: { id: string; region: string | null },
  row: Pick<ConnectionChecksRow, 'policy_result'> | null
): Promise<ComputeOptimizerView> {
  const gateOn = isEc2RightsizingEnabled();
  let stored: StoredComputeOptimizerReadiness | null = null;
  if (gateOn) {
    try {
      stored = await readComputeOptimizerReadinessOrNull(pool, orgId, account.id);
    } catch (error: unknown) {
      console.warn(`[ComputeOptimizer] readiness not read for org ${orgId} (${errorName(error)})`);
    }
  }
  const view = computeOptimizerView({ policyResult: row?.policy_result, stored, region: account.region ?? 'us-east-1', gateOn, offered: OFFERED_ROLE_CONTRACT });
  if (!gateOn) return view;
  return { ...view, updatePrompt: view.updatePrompt && (await isComputeOptimizerEligible(orgId)), connect: templateV2Links() };
}

/** `ec2_rightsizing` in GET /cost-recommendations/stats: the account now, never what one run found. */
export interface Ec2RightsizingAccountState extends ComputeOptimizerAccountState {
  /** The plan includes EC2 rightsizing. Never false for a plan that couldn't be read: the block is then absent. */
  entitled: boolean;
  /** The billing hold on the plan, or null: no plan action is offered during one. */
  planHold: EntitlementHold | null;
  regionAvailable: boolean;
  /** Only when the customer can act on it: template v2 offered, the plan, the region, and a known v1 role. */
  updatePrompt: boolean;
  /** Null when never checked for this role, or when the plan doesn't include it. */
  readiness: ComputeOptimizerReadiness | null;
  checkedAt: string | null;
  /** When the role's policies were last compared, only while they couldn't be read (founder ruling 6). */
  policyCheckedAt: string | null;
  /** The caller is an owner now: Check again is theirs. */
  owner: boolean;
  /** The latest evaluation time among the open rightsizing findings shown (founder ruling 7); null when there are none. */
  findingsEvaluatedAt: string | null;
  /** Open rightsizing findings exist that this plan hides (founder ruling 9): yes or no, never how many. */
  hiddenFindings: boolean;
}

type FindingReads = Pick<CostRecommendationsRepository, 'latestRightsizingEvaluation' | 'hasOpenPlanGatedFindings'>;

/**
 * The block, or null (the key is then absent): the gate is off, no single AWS account is connected, or
 * something couldn't be read. A failed read never becomes a state ("never checked", say), never a lower
 * plan (founder ruling, ON-7 review L-2), and never fails the statistics.
 */
export async function ec2RightsizingAccountStateFor(
  caller: { organizationId: string; userId: string },
  findings: FindingReads,
  now: Date = new Date()
): Promise<Ec2RightsizingAccountState | null> {
  if (!isEc2RightsizingEnabled()) return null;
  const { organizationId, userId } = caller;
  try {
    const account = await findEligibleAwsAccount(pool, organizationId);
    if (!account) return null;
    const region = account.region ?? 'us-east-1';
    const entitled = await rightsizingOnPlan(organizationId);
    if (entitled === null) return null;
    const owner = await isCurrentOwnerOf(pool, organizationId, userId);
    const row = await readConnectionChecksOrNull(pool, organizationId, account.id);
    const policyResult = row?.policy_result;
    const stored = entitled ? await readComputeOptimizerReadinessOrNull(pool, organizationId, account.id) : null;
    const view = computeOptimizerView({ policyResult, stored, region, gateOn: true, offered: OFFERED_ROLE_CONTRACT });
    const readiness = entitled ? view.readiness : null;
    const plan = entitled ? null : await hiddenByPlan(organizationId, findings);
    if (!entitled && !plan) return null;
    return {
      entitled,
      planHold: plan?.hold ?? null,
      regionAvailable: view.regionAvailable,
      updatePrompt: entitled && view.updatePrompt,
      readiness,
      ...computeOptimizerAccountState({ policyResult, stored, region, readiness, entitled, now }),
      checkedAt: view.checkedAt,
      policyCheckedAt: readiness === 'unknown_role' && row?.policy_checked_at ? new Date(row.policy_checked_at).toISOString() : null,
      owner,
      findingsEvaluatedAt: entitled ? await findings.latestRightsizingEvaluation(organizationId) : null,
      hiddenFindings: plan?.hiddenFindings ?? false,
    };
  } catch (error: unknown) {
    console.warn(`[ComputeOptimizer] account state not served for org ${organizationId} (${errorName(error)})`);
    return null;
  }
}

/**
 * For an organization without EC2 rightsizing: its billing hold and whether findings are hidden. Null when
 * this read shows a plan that includes it after all (it changed between the two reads). A read that fails
 * throws: without the hold, a Pro customer on a billing hold would be told to move to Pro.
 */
async function hiddenByPlan(organizationId: string, findings: FindingReads): Promise<{ hold: EntitlementHold | null; hiddenFindings: boolean } | null> {
  const entitlement = await getOrganizationEntitlement(organizationId);
  if (entitlement && tierMeetsRequirement(entitlement.effectiveTier, PLAN_ENTITLEMENTS.ec2Rightsizing)) return null;
  return { hold: entitlement?.hold ?? null, hiddenFindings: await findings.hasOpenPlanGatedFindings(organizationId) };
}
