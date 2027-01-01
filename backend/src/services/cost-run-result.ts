/**
 * The facts the Cost Optimization scan result banner shows for ONE manual run
 * (founder-locked behaviour, Nov 23): built from that run's own record, never
 * from live totals or from another run, so a later scheduled run can't change
 * what the banner says. Pure: no database, no AWS.
 */
import {
  OPTIMIZATION_RULE_SERVICES,
  getOptimizationRules,
  serviceDisplayName,
} from '../config/optimization-rules';
import { EC2_RIGHTSIZING_RULE } from '../config/ec2-rightsizing-rule';
import { ISSUE_EC2_RIGHTSIZING } from '../config/optimization-rules';
import { CHECK_FAILURE_REASONS, type CheckFailureReason, type CostAnalysisCheck } from './cost-analysis-outcome';
import type { RightsizingCheckState } from './ec2-rightsizing-evaluation';

export type CostRunResultState = 'running' | 'completed' | 'partial' | 'failed' | 'interrupted';

export interface CostRunResult {
  /** The run row's id; null only when the row couldn't be created (that result is never acknowledged). */
  id: string | null;
  state: CostRunResultState;
  completedAt: string | null;
  checksTotal: number;
  checksRan: number;
  /** Failed checks by reason, largest count first (ties in CHECK_FAILURE_REASONS order). */
  failedChecks: { reason: CheckFailureReason; count: number }[];
  /** Display names of the services whose checks ran, in the registry's service order. */
  services: string[];
  newCount: number | null;
  /** ACTIVE findings right after the run; null when not recorded. */
  openCount: number | null;
  /** Open findings that were already open before this run: openCount - newCount; null when either is unknown. */
  stillOpen: number | null;
  /**
   * Resources the checks that ran listed but couldn't fully evaluate (the run's
   * unknown_resource_count): any above 0 makes the banner amber, never green
   * (founder ruling, scan banner fix round S-2). null when not recorded.
   */
  unknownResourceCount: number | null;
  /** A failed or interrupted run's fixed text (never the raw error); null otherwise. */
  message: string | null;
  /** True only for a failure known to happen before anything was written (founder ruling 4). */
  findingsUnchanged: boolean;
  /**
   * C4b-on ON-7 (H-1): what this run's EC2 rightsizing check read (RightsizingCheckState); null when the
   * check recorded none (it failed). Absent when the run has no such check, which is every run while
   * the EC2 rightsizing gate is off.
   */
  ec2RightsizingState?: string | null;
}

export interface CostRunResultInput {
  id: string | null;
  state: CostRunResultState;
  completedAt: string | null;
  checks: CostAnalysisCheck[] | null;
  newCount: number | null;
  openCount: number | null;
  unknownResourceCount: number | null;
  message: string | null;
  findingsUnchanged: boolean;
}

/**
 * Whether the rightsizing check ran, by the state it recorded. An account state means AWS's records
 * were never read: the check is stored 'complete' (it didn't fail), but it did not run. Mirrored for the
 * pages by lib/ec2-rightsizing-run.ts; a parity test keeps the two equal.
 */
export const RIGHTSIZING_STATE_RAN: Readonly<Record<RightsizingCheckState, boolean>> = Object.freeze({
  checked: true,
  no_instances: true,
  active_not_ready: true,
  not_enrolled: false,
  enrollment_pending: false,
  enrollment_failed: false,
  not_available_in_region: false,
  update_connection: false,
  not_capable: false,
});

/** By rule or by issue, as visibleRunChecks finds it: a run records no rule ID for a rule whose catalog entry names no issue. */
function isRightsizingCheck(check: Pick<CostAnalysisCheck, 'rule_id' | 'issue'>): boolean {
  return check.rule_id === EC2_RIGHTSIZING_RULE.id || check.issue === ISSUE_EC2_RIGHTSIZING;
}

/** A check counts as run when it completed; the rightsizing check only when it also read AWS's records. */
export function checkRan(check: CostAnalysisCheck): boolean {
  if (check.outcome !== 'complete') return false;
  if (!isRightsizingCheck(check)) return true;
  const state = check.ec2_rightsizing?.state;
  return state !== undefined && Object.prototype.hasOwnProperty.call(RIGHTSIZING_STATE_RAN, state) && RIGHTSIZING_STATE_RAN[state];
}

/** The services of the checks that ran, by each check's rule, in OPTIMIZATION_RULE_SERVICES order. */
export function servicesOfChecks(checks: readonly CostAnalysisCheck[]): string[] {
  const rules = getOptimizationRules();
  const ran = new Set<string>();
  for (const check of checks) {
    if (check.outcome !== 'complete') continue;
    const rule = rules.find((r) => (check.rule_id ? r.id === check.rule_id : r.issue === check.issue));
    if (rule) ran.add(rule.service);
  }
  return OPTIMIZATION_RULE_SERVICES.filter((service) => ran.has(service)).map(serviceDisplayName);
}

/** Failed checks grouped by reason; a check recorded before reasons existed counts as 'error'. */
export function failedChecksByReason(checks: readonly CostAnalysisCheck[]): { reason: CheckFailureReason; count: number }[] {
  const counts = new Map<CheckFailureReason, number>();
  for (const check of checks) {
    if (check.outcome !== 'failed') continue;
    const reason = check.failure_reason && CHECK_FAILURE_REASONS.includes(check.failure_reason) ? check.failure_reason : 'error';
    counts.set(reason, (counts.get(reason) ?? 0) + 1);
  }
  return CHECK_FAILURE_REASONS
    .filter((reason) => counts.has(reason))
    .map((reason) => ({ reason, count: counts.get(reason)! }))
    .sort((a, b) => b.count - a.count); // stable: ties keep CHECK_FAILURE_REASONS order
}

export function buildCostRunResult(input: CostRunResultInput): CostRunResult {
  const checks = Array.isArray(input.checks) ? input.checks : [];
  const newCount = typeof input.newCount === 'number' ? input.newCount : null;
  const openCount = typeof input.openCount === 'number' ? input.openCount : null;
  const unknownResourceCount = typeof input.unknownResourceCount === 'number' ? input.unknownResourceCount : null;
  const failed = input.state === 'failed' || input.state === 'interrupted';
  const rightsizing = checks.find(isRightsizingCheck);
  return {
    id: input.id,
    state: input.state,
    completedAt: input.completedAt,
    checksTotal: checks.length,
    checksRan: checks.filter(checkRan).length,
    failedChecks: failedChecksByReason(checks),
    services: servicesOfChecks(checks),
    newCount,
    openCount,
    stillOpen: newCount !== null && openCount !== null ? Math.max(0, openCount - newCount) : null,
    unknownResourceCount,
    message: failed ? input.message : null,
    findingsUnchanged: input.state === 'failed' && input.findingsUnchanged,
    ...(rightsizing ? { ec2RightsizingState: rightsizing.ec2_rightsizing?.state ?? null } : {}),
  };
}
