/**
 * R1: the mode of the GitHub App event retention step (the daily cleanup,
 * jobs/github-app-events.job.ts; policy in services/github-app/retention.ts).
 *
 *   GITHUB_APP_RETENTION_MODE   off | dry_run | delete
 *
 *   unset or empty  dry_run (the default)
 *   "off"           the step selects nothing and deletes nothing
 *   "dry_run"       counts what would go, deletes nothing
 *   "delete"        deletes; ONLY this exact value deletes
 *   anything else   dry_run, with a warning (never promoted to delete)
 *
 * Read at the start of each cleanup run from the host's environment
 * (backend/.env), so a change takes effect after a restart. The warning
 * names the variable only, never the value it found.
 */
export const GITHUB_APP_RETENTION_MODE_ENV = 'GITHUB_APP_RETENTION_MODE';

export type RetentionMode = 'off' | 'dry_run' | 'delete';

export interface RetentionModeResult {
  mode: RetentionMode;
  /** Set when the value was not one of the three: the run is a dry run. */
  warning: string | null;
}

export function readGitHubAppRetentionMode(env: NodeJS.ProcessEnv = process.env): RetentionModeResult {
  const raw = env[GITHUB_APP_RETENTION_MODE_ENV];
  if (raw === undefined || raw === '') return { mode: 'dry_run', warning: null };
  if (raw === 'off' || raw === 'dry_run' || raw === 'delete') return { mode: raw, warning: null };
  return { mode: 'dry_run', warning: `${GITHUB_APP_RETENTION_MODE_ENV} is not off, dry_run or delete; running as dry_run` };
}
