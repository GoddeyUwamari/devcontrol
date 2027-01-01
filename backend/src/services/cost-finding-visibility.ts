/**
 * Which cost findings an organization may see (C4b-on ON-2; build plan §5 rule b).
 *
 * EC2 rightsizing and the idle instances only AWS reports are on Pro and above. For every
 * other plan (and for every plan while the EC2 rightsizing gate is off) their rows are kept
 * but read as if they did not exist: in no list, count, total, feed, email or AI payload, and
 * a 404 for every action on their ids. Upgrading shows them again, unchanged.
 *
 * Audit history is exempt (founder ruling, Dec 24 2026): an organization's past actions stay in
 * GET /api/audit-logs whatever its plan. Those entries hold ids, issues and statuses, never a
 * finding's metadata, description or figure (c4b-on-2-readers.test.ts).
 *
 * Every read of cost_recommendations takes its predicate from visibleCostFindingSql, and the
 * answer from rightsizingVisibleFor. cost-finding-readers-guard.test.ts fails on a read that
 * does neither.
 */
import { ISSUE_EC2_AWS_IDLE, ISSUE_EC2_RIGHTSIZING, type OptimizationRule } from '../config/optimization-rules';
import { EC2_RIGHTSIZING_RULE, isEc2RightsizingEnabled } from '../config/ec2-rightsizing-rule';
import { organizationHasEntitlement } from '../middleware/subscription.middleware';
import { isComputeOptimizerEligible } from './aws-client-factory.service';
import type { CostAnalysisCheck } from './cost-analysis-outcome';
import { checkRan } from './cost-run-result';
import type { CostAnalysisRun } from '../repositories/cost-analysis-runs.repository';

/** The issues only a plan with EC2 rightsizing sees. No other issue is ever filtered. */
export const PLAN_GATED_COST_ISSUES: readonly string[] = [ISSUE_EC2_RIGHTSIZING, ISSUE_EC2_AWS_IDLE];

/**
 * Whether the organization sees EC2 rightsizing findings now: the gate AND its plan, the same
 * answer that allows the AWS calls (isComputeOptimizerEligible, ON-1). Fails closed: a plan
 * that can't be read hides them. With the gate off the plan is not read.
 */
export async function rightsizingVisibleFor(organizationId: string): Promise<boolean> {
  return isComputeOptimizerEligible(organizationId);
}

/**
 * The same answer, except that a plan that can't be read is null: unknown, never a lower plan (founder
 * rulings on the ON-7 review, L-1 and L-2). For what is said ABOUT a run or the plan; which findings
 * are read is rightsizingVisibleFor's, which fails closed. With the gate off the plan is not read.
 */
export async function rightsizingOnPlan(organizationId: string): Promise<boolean | null> {
  if (!isEc2RightsizingEnabled()) return false;
  try {
    return await organizationHasEntitlement(organizationId, 'ec2Rightsizing');
  } catch (error: unknown) {
    console.warn(`[ComputeOptimizer] plan unreadable for org ${organizationId} (${error instanceof Error ? error.name : 'unknown'}); served as unknown`);
    return null;
  }
}

export function isVisibleCostIssue(issue: string, rightsizingVisible: boolean): boolean {
  return rightsizingVisible || !PLAN_GATED_COST_ISSUES.includes(issue);
}

const GATED_ISSUES_SQL = PLAN_GATED_COST_ISSUES.map((issue) => `'${issue.replace(/'/g, "''")}'`).join(', ');

/**
 * The predicate every read of cost_recommendations ANDs to its WHERE clause: '' when the
 * organization sees rightsizing, otherwise the exclusion of the gated issues. `alias` is the
 * table's alias in the statement. Constants only, so it takes no parameter. (issue is NOT NULL.)
 */
export function visibleCostFindingSql(rightsizingVisible: boolean, alias?: string): string {
  return rightsizingVisible ? '' : ` AND ${alias ? `${alias}.` : ''}issue NOT IN (${GATED_ISSUES_SQL})`;
}

/**
 * A run's per-check outcomes as the organization sees them: without the EC2 rightsizing check
 * when it doesn't see rightsizing, so "N of M checks" matches its catalog after a downgrade
 * (locked mock, row 85). Null (a run that recorded none) stays null.
 */
export function visibleRunChecks<T extends Pick<CostAnalysisCheck, 'rule_id' | 'issue'>>(checks: T[] | null, rightsizingVisible: boolean): T[] | null {
  if (rightsizingVisible || !Array.isArray(checks)) return checks;
  return checks.filter((check) => check?.rule_id !== EC2_RIGHTSIZING_RULE.id && isVisibleCostIssue(check?.issue, false));
}

/** Whether the EC2 rightsizing check failed, left an instance unchecked, or isn't proven to have read AWS's records in full. */
function hasGap(check: CostAnalysisCheck): boolean {
  const state = check.ec2_rightsizing?.state;
  return check.outcome === 'failed' || check.unknown > 0 || (state !== 'checked' && state !== 'no_instances');
}

/**
 * A run as the organization sees it (ON-7 plan §2.5): without the checks it doesn't see, the
 * failed and unknown counts are those of the checks it does see, and a run that was partial only
 * because of a hidden check is completed. A count that wasn't recorded stays null; running,
 * failed and interrupted never change; the finding counts stay as recorded. A run with no hidden
 * check is returned with them all. Serving only: nothing is written.
 *
 * `rightsizingVisible` null: the plan couldn't be read (rightsizingOnPlan). The check is then left out
 * only of a completed run in which it had no gap; any other run is served as recorded, so that a
 * failed check is never turned into a clean result (founder ruling, ON-7 review L-1).
 *
 * Last, on every plan: a partial run in which no check it shows ran is failed (founder rulings, ON-7
 * review L-3 and L-3b): every one failed, or the EC2 rightsizing check read nothing and the others failed.
 */
export function servedRun<T extends ServedRunFields>(run: T, rightsizingVisible: boolean | null): T {
  const served = withoutHiddenChecks(run, rightsizingVisible);
  return served.run_state === 'partial' && served.checks?.length && !served.checks.some(checkRan) ? { ...served, run_state: 'failed' } : served;
}

type ServedRunFields = Pick<CostAnalysisRun, 'run_state' | 'checks' | 'failed_detector_count' | 'unknown_resource_count'>;

function withoutHiddenChecks<T extends ServedRunFields>(run: T, rightsizingVisible: boolean | null): T {
  const checks = visibleRunChecks(run.checks, rightsizingVisible === true);
  if (!checks || checks.length === run.checks!.length) return run;
  if (rightsizingVisible === null && (run.run_state !== 'completed' || run.checks!.some((check) => !checks.includes(check) && hasGap(check)))) return run;
  const failed = checks.filter((check) => check.outcome === 'failed').length;
  return {
    ...run,
    checks,
    run_state: run.run_state === 'partial' && failed === 0 ? 'completed' : run.run_state,
    failed_detector_count: run.failed_detector_count === null ? null : failed,
    unknown_resource_count: run.unknown_resource_count === null ? null : checks.reduce((sum, check) => sum + check.unknown, 0),
  };
}

/**
 * The rule catalog as the organization sees it: once EC2 rightsizing is implemented, a plan
 * without it gets a catalog that leaves it out (locked mock, row 85: 15 checks, not 16). While
 * it is only planned, everyone sees it as planned, as today.
 */
export function visibleOptimizationRules(rules: OptimizationRule[], rightsizingVisible: boolean): OptimizationRule[] {
  return rightsizingVisible ? rules : rules.filter((rule) => rule.id !== EC2_RIGHTSIZING_RULE.id || rule.status !== 'implemented');
}
