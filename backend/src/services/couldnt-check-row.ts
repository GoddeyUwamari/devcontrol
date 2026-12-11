/**
 * Which evaluated rows are "couldn't check" or neutral, for every consumer of a row's
 * verdict: the Dashboard's fleet counts (fleetHealthOf in cloudwatch.service.ts) and
 * Services Intelligence (resource-health.ts). One rule in one place, so the two never
 * disagree about the same row. Pure; types only from the evaluator.
 *
 * A couldn't-check row stays `monitored: false` (no live verdict) but is counted as
 * undetermined, never dropped from the denominator: ECS since #413 (founder ruling N-2,
 * 2026-12-03), EKS since the EKS health-truth backend PR (Dec 7).
 *
 * PR-5b (locked mock, FD-7; review L-9): a CloudWatch-checked row whose REQUIRED query failed
 * carries the explicit outcome `checkOutcome: 'check_failed'` (and `monitored: true`). It is
 * couldn't check by that outcome alone, whatever its status or `monitored`, so the Dashboard's
 * counts and Services Intelligence / the AI read it from this one rule. A PR-5a placeholder
 * (`checkOutcome: 'not_checked'`) is never couldn't check: it was not checked at all.
 */
import { isEcsNeutralState, type EcsServiceHealthDetail } from './ecs-service-health'
import { eksCountOf, type EksClusterHealthDetail } from './eks-cluster-health'

export interface VerdictRowView {
  resourceType: string
  ecs?: Pick<EcsServiceHealthDetail, 'state'>
  eks?: Pick<EksClusterHealthDetail, 'lifecycle' | 'health' | 'severity'>
  /** PR-5b: the row's explicit check outcome (cloudwatch.service.ts CloudWatchServiceHealth.checkOutcome). */
  checkOutcome?: 'check_failed' | 'not_checked'
}

/** PR-5b: a row whose required CloudWatch query failed (explicit outcome, never inferred from status). */
export function isCheckFailedRow(row: Pick<VerdictRowView, 'checkOutcome'>): boolean {
  return row.checkOutcome === 'check_failed'
}

/** An ECS service or EKS cluster DevControl couldn't check, or (PR-5b) a row whose required query failed: counted as undetermined. */
export function isCouldntCheckRow(row: VerdictRowView): boolean {
  if (isCheckFailedRow(row)) return true
  if (row.resourceType === 'ecs') return row.ecs?.state === 'couldnt_check'
  if (row.resourceType === 'eks') return row.eks !== undefined && eksCountOf(row.eks) === 'couldnt_check'
  return false
}

/**
 * A row in a neutral state that runs nothing by choice or is gone: an ECS service scaled
 * to zero or deleted (ECS_NEUTRAL_STATES), an EKS cluster being deleted or not found
 * (EKS_NEUTRAL_LIFECYCLES, excluded). Never passing, never failing, never undetermined.
 */
export function isNotRunningNeutralRow(row: VerdictRowView): boolean {
  if (row.resourceType === 'ecs') return isEcsNeutralState(row.ecs?.state)
  if (row.resourceType === 'eks') return row.eks !== undefined && eksCountOf(row.eks) === 'excluded'
  return false
}
