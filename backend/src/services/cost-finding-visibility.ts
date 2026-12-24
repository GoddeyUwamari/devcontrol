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
import { EC2_RIGHTSIZING_RULE } from '../config/ec2-rightsizing-rule';
import { isComputeOptimizerEligible } from './aws-client-factory.service';
import type { CostAnalysisCheck } from './cost-analysis-outcome';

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

/**
 * The rule catalog as the organization sees it: once EC2 rightsizing is implemented, a plan
 * without it gets a catalog that leaves it out (locked mock, row 85: 15 checks, not 16). While
 * it is only planned, everyone sees it as planned, as today.
 */
export function visibleOptimizationRules(rules: OptimizationRule[], rightsizingVisible: boolean): OptimizationRule[] {
  return rightsizingVisible ? rules : rules.filter((rule) => rule.id !== EC2_RIGHTSIZING_RULE.id || rule.status !== 'implemented');
}
