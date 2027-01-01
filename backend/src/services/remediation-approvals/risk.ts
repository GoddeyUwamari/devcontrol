/**
 * Risk of stopping one instance, computed by the server from a live read, never
 * taken from a request. PROVISIONAL classes: see RISK_RULES_VERSION.
 *
 *   high    production
 *   medium  no environment tag (Q19: never Low), no owner, or an auto-assigned
 *           public IP, which changes when the instance is started again
 *   low     everything else
 */
import { PRODUCTION_ENVIRONMENTS, PRODUCTION_ENVIRONMENT_PREFIXES } from '../../config/remediation-approvals';

export type RiskLevel = 'low' | 'medium' | 'high';
export type RiskReason = 'production' | 'no_environment_tag' | 'no_owner' | 'auto_assigned_public_ip';
export interface Risk { level: RiskLevel; reasons: RiskReason[] }

const RANK: Record<RiskLevel, number> = { low: 1, medium: 2, high: 3 };

export function isProduction(environment: string): boolean {
  const value = environment.trim().toLowerCase();
  return PRODUCTION_ENVIRONMENTS.includes(value) || PRODUCTION_ENVIRONMENT_PREFIXES.some((p) => value.startsWith(p));
}

export function assessRisk(facts: { environment: string | null; owner: string | null; team: string | null; autoAssignedPublicIp: boolean }): Risk {
  const reasons: RiskReason[] = [];
  if (facts.environment !== null && isProduction(facts.environment)) reasons.push('production');
  if (facts.environment === null) reasons.push('no_environment_tag');
  if (facts.owner === null && facts.team === null) reasons.push('no_owner');
  if (facts.autoAssignedPublicIp) reasons.push('auto_assigned_public_ip');
  return { level: reasons.includes('production') ? 'high' : reasons.length > 0 ? 'medium' : 'low', reasons };
}

export function riskIncreased(approved: RiskLevel, now: RiskLevel): boolean {
  return RANK[now] > RANK[approved];
}
