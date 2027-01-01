/**
 * Remediation execution (Auto-Remediation PR-2): switches and fixed limits.
 * Founder decisions D-1..D-14 (2026-12-30) and Q1-Q23.
 *
 * Applying an approval needs ALL of: REMEDIATION_APPROVALS_ENABLED,
 * ENABLE_AUTOMATED_REMEDIATION (Q22), the Enterprise plan, and the workspace on
 * the allowlist (D-6), which only platform staff change
 * (backend/scripts/manage-org-feature-flag.js). Every one is off by default,
 * read at each use, and read again before each AWS write.
 */

/** Whether the global kill-switch allows real AWS execution: only the exact string 'true'. The one definition of the setting. */
export function isAutomatedRemediationEnabled(): boolean {
  return process.env.ENABLE_AUTOMATED_REMEDIATION === 'true';
}

/** The per-workspace allowlist (D-6): a row in organization_feature_flags. No row is off. */
export const REMEDIATION_EXECUTION_FLAG = 'remediation_execution';

/**
 * DevControl's own remediation role (Q3), which the customer's role trusts.
 * Creating it is a separate founder authorization (D-14). Unset: nothing can be
 * checked as ready, so nothing can be applied.
 */
export function platformRemediationRoleArn(env: NodeJS.ProcessEnv = process.env): string | null {
  const arn = env.REMEDIATION_PLATFORM_ROLE_ARN?.trim();
  return arn && /^arn:aws:iam::\d{12}:role\/[\w+=,.@-]{1,64}$/.test(arn) ? arn : null;
}

const MINUTE_MS = 60_000;
/** D-4: a snapshot not completed by then is kept, and the instance is not stopped. */
export const SNAPSHOT_MAX_WAIT_MS = 6 * 60 * MINUTE_MS;
/** D-13: how long a snapshot whose reply was lost is looked for by its tags. */
export const LOST_SNAPSHOT_SEARCH_MS = 10 * MINUTE_MS;
/** D-5: how long AWS may take to report `stopped`. */
export const STOP_CONFIRM_MS = 30 * MINUTE_MS;
/** The instance is read every VERIFY_POLL_MS. An answer older than this means nobody was asking (the worker was down, or AWS could not be read). */
export const STOP_WATCH_GAP_MS = 2 * MINUTE_MS;
/** A run whose checks never finish (crashes, an unreachable database) ends instead of retrying for ever. */
export const CHECKS_MAX_MS = 30 * MINUTE_MS;

/** One worker holds a run for at most this long; every write it makes names its lease. */
export const LEASE_MS = 5 * MINUTE_MS;
/**
 * One AWS read of a run, the SDK's own retries included, and the sign-in with the
 * read role before it: the same 15 seconds as a scan's calls (utils/awsCallPolicy.ts)
 * and as each step of the remediation session (platform-sts.ts). No answer by then
 * is "couldn't be read", never "no".
 */
export const READ_TIMEOUT_MS = 15_000;
/** One AWS write request, from send to answer. No answer by then is an unknown outcome. */
export const WRITE_TIMEOUT_MS = 30_000;
/** A stop claimed longer ago than this without a saved answer has none: the request ends at WRITE_TIMEOUT_MS, and the rest is time to save it. */
export const STOP_ANSWER_MS = 2 * WRITE_TIMEOUT_MS;
export const SNAPSHOT_POLL_MS = MINUTE_MS;
export const LOOKUP_POLL_MS = 20_000;
export const VERIFY_POLL_MS = 15_000;
export const ERROR_RETRY_MS = MINUTE_MS;
