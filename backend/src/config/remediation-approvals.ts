/**
 * Remediation approvals (Auto-Remediation PR-1): the feature flag and every
 * fixed value the approval rules use. Founder rulings Q1-Q23, 2026-12-19 and
 * 2026-12-25.
 *
 * REMEDIATION_APPROVALS_ENABLED: on only when exactly "true", default OFF, read
 * per call. While it is off, approving, listing, checking and applying answer
 * 503 before any remediation table or AWS client is touched. "Pause applying"
 * is a safety control and works whatever this flag or the plan says.
 *
 * It is separate from ENABLE_AUTOMATED_REMEDIATION (Q22), which PR-2's execution
 * path uses. PR-1 refuses every execution whatever either flag says.
 */
export const REMEDIATION_APPROVALS_ENABLED_ENV = 'REMEDIATION_APPROVALS_ENABLED';

export function remediationApprovalsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[REMEDIATION_APPROVALS_ENABLED_ENV] === 'true';
}

/**
 * PROVISIONAL risk classes (founder, 2026-12-19: "Finalize in v3"). They are
 * not final policy until gate G-6 is ruled, which must happen before the flag
 * above is turned on: approvals are immutable, so a class is stored for good.
 * Every approval stores this version. Change the version with the rules.
 */
export const RISK_RULES_VERSION = 'provisional-2026-12-19';
export const RISK_RULES_PROVISIONAL = true;

/** Environment tag values that mean production (trimmed, any case), and prefixes that do. */
export const PRODUCTION_ENVIRONMENTS: readonly string[] = ['prod', 'production', 'prd', 'live'];
export const PRODUCTION_ENVIRONMENT_PREFIXES: readonly string[] = ['prod-', 'production-'];

/**
 * High risk: the person types this many last characters of the instance ID
 * (Q20). PROVISIONAL: the number was never ruled; 4 is the plan's recommendation.
 */
export const HIGH_RISK_CONFIRM_CHARACTERS = 4;

/** A customer's opt-out tag, and DevControl's own. The same rule as remediation.service.ts, which this must not import. */
export const PROTECT_TAG_KEY = 'devcontrol:protect';

/** Tag keys of services that would replace a stopped instance. */
export const MANAGED_TAG_PREFIXES: readonly string[] = [
  'aws:autoscaling:', 'aws:ec2spot:', 'aws:ec2:fleet-id', 'aws:elasticmapreduce:', 'eks:', 'karpenter.sh/',
  'kubernetes.io/cluster/', 'k8s.io/cluster-autoscaler/', 'elasticbeanstalk:', 'amazonecsmanaged',
];

/**
 * DevControl's own infrastructure. 'unverified' when either variable is unset:
 * then nothing can tell DevControl's instance from a customer's, so it refuses.
 */
export function selfProtection(organizationId: string, instanceId: string, env: NodeJS.ProcessEnv = process.env): 'clear' | 'protected' | 'unverified' {
  const ownInstance = env.DEVCONTROL_PROD_INSTANCE_ID?.trim();
  const ownOrganization = env.DEVCONTROL_OPERATIONAL_ORG_ID?.trim();
  if (instanceId === ownInstance || organizationId === ownOrganization) return 'protected';
  return ownInstance && ownOrganization ? 'clear' : 'unverified';
}
