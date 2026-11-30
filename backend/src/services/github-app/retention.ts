/**
 * R1: GitHub App event retention, one organization at a time (the daily
 * cleanup in jobs/github-app-events.job.ts walks the organizations).
 *
 * Policy
 *  - pipeline_events rows received more than RETENTION_DAYS (90) days before
 *    the run started are deleted. The cutoff is computed once per run, as an
 *    instant (run start minus 90 x 24 hours, UTC; no calendar or daylight-
 *    saving arithmetic), and a row goes only when its received_at (the time
 *    DevControl stored it, not GitHub's event time) is strictly older.
 *  - Kept whatever its age: installation.created, the installer record a
 *    claim or reconnect needs (github_installer_of; I3).
 *    Kept up to an outer limit (founder ruling, 2026-11-30): an event not
 *    finished, 'pending' / never processed (a claim hold, or an event a later
 *    claim of its installation still processes). It goes when
 *     (a) it was received more than UNFINISHED_RETENTION_DAYS (180) days
 *         before the run started (the same cutoff, 90 x 24 hours earlier), or
 *     (b) it is past the 90 days and the App was uninstalled after it was
 *         received, as this organization's own stored installation.deleted
 *         event says. Held deliveries are never read (R2 D11), and no test of
 *         "the repository left the installation" is made, because the stored
 *         state can be wrong about it: both cases wait for (a).
 *  - Everything else past the cutoff goes, whatever its status: processed,
 *    ignored (hold_expired included), unmapped, over_limit, failed. None of
 *    them is read again after 90 days: the replay, the retry and the claim's
 *    pick-up of deployment events use the 168-hour window, the job picker
 *    and environments 30 days, the over-limit count the current month.
 *    D6/D7 history lives on the deployment rows (deployments.metadata), which
 *    are never touched. A deploy that ships a merge received more than 90
 *    days earlier gets no merge stamp (D6's honest "no merge time").
 *  - Only pipeline_events. Deployments, claims (github_installations),
 *    repository mappings, install states and github_held_deliveries are not
 *    touched (the held-delivery purge is R2, not this).
 *
 * Modes (config/github-app-retention.ts, GITHUB_APP_RETENTION_MODE)
 *  - off: the job does not call this; nothing is selected or deleted.
 *  - dry_run (the default, and any unknown value): counts only.
 *  - delete: the same count, then the deletes. The count and the delete use
 *    the one predicate (retentionEligibleSql), so a dry run reports what
 *    delete mode would remove.
 *
 * Execution
 *  - Every statement runs on a connection tagged for the organization (row
 *    level security) and names organization_id = $1.
 *  - Bounded: each delete removes at most `batch` rows (RETENTION_BATCH)
 *    in its own short transaction, at most `rounds` (RETENTION_ROUNDS) per
 *    organization per run, and the job's time budget applies (keepGoing).
 *    A run cut short leaves each batch either done or untouched; the next
 *    run carries on. Re-running finds nothing new until rows age in.
 *  - A failed statement (the count, or one delete, which rolls back) ends
 *    that organization for this run and is returned as `error`, with the
 *    counts of everything that did finish: the batches committed before it
 *    stay deleted and stay counted. The job counts the error, goes on to the
 *    next organization, and its outcome is then never "completed". (A COMMIT
 *    whose answer was lost counts as failed; its rows, if they did go, are
 *    not in `deleted`.)
 *
 * Moving from dry_run to delete: read a day's
 * "[github-app-events] retention" lines, then set
 * GITHUB_APP_RETENTION_MODE=delete in backend/.env and restart. Back out by
 * setting it to off (or removing it: dry run).
 *
 * Logs (the job writes them): organization id and counts only. Never facts,
 * logins, titles, branches, repository names, payload hashes or SQL text.
 */
import { RetentionMode } from '../../config/github-app-retention';
import {
  countRetentionCandidates,
  deleteRetentionBatch,
  RETENTION_BATCH,
  RETENTION_DAYS,
} from '../../repositories/pipeline-events.repository';
import { ConnectionSource, withOrgClient, withOrgTransaction } from './db';

/** Delete statements per organization per run (each at most RETENTION_BATCH rows). */
export const RETENTION_ROUNDS = 20;
/** Each delete's own bounds: it never waits long on a lock or runs long. */
export const RETENTION_LOCK_TIMEOUT = '5s';
export const RETENTION_STATEMENT_TIMEOUT = '30s';

const HOUR_MS = 60 * 60 * 1000;

/** The run's cutoff: `runStartMs` minus RETENTION_DAYS x 24 hours, as an instant. */
export function retentionCutoff(runStartMs: number): Date {
  return new Date(runStartMs - RETENTION_DAYS * 24 * HOUR_MS);
}

export interface RetentionCounts {
  candidates: number;
  /** Of the candidates: unfinished, by outer limit (a) and (b); no event is in both. */
  unfinishedPastLimit: number;
  unfinishedUninstalled: number;
  deleted: number;
  /** Delete statements committed. */
  batches: number;
  protectedInstaller: number;
  protectedNonTerminal: number;
  /** The round cap or the time budget stopped the deletes with rows possibly left. */
  stoppedEarly: boolean;
  /** What a failed statement threw; null when none failed. The counts above still hold what finished before it. */
  error: { cause: unknown } | null;
}

export interface RetentionOptions {
  mode: RetentionMode;
  cutoff: Date;
  batch?: number;
  rounds?: number;
  /** Checked before each delete: false stops (the job's time budget). */
  keepGoing?: () => boolean;
}

/** One organization's retention. Never throws for a failed statement: see RetentionCounts.error. */
export async function retainOrganization(source: ConnectionSource, organizationId: string, options: RetentionOptions): Promise<RetentionCounts> {
  const counts: RetentionCounts = {
    candidates: 0, unfinishedPastLimit: 0, unfinishedUninstalled: 0, deleted: 0, batches: 0, protectedInstaller: 0, protectedNonTerminal: 0, stoppedEarly: false, error: null,
  };
  if (options.mode === 'off') return counts;
  const batch = options.batch ?? RETENTION_BATCH;
  const rounds = options.rounds ?? RETENTION_ROUNDS;

  try {
    Object.assign(counts, await withOrgClient(source, organizationId, (client) => countRetentionCandidates(client, organizationId, options.cutoff)));
    if (options.mode !== 'delete' || counts.candidates === 0) return counts;

    for (let round = 0; ; round += 1) {
      if (round >= rounds || (options.keepGoing && !options.keepGoing())) {
        counts.stoppedEarly = true;
        break;
      }
      const n = await withOrgTransaction(source, organizationId, async (client) => {
        await client.query(`SET LOCAL lock_timeout = '${RETENTION_LOCK_TIMEOUT}'`);
        await client.query(`SET LOCAL statement_timeout = '${RETENTION_STATEMENT_TIMEOUT}'`);
        return deleteRetentionBatch(client, organizationId, options.cutoff, batch);
      });
      counts.batches += 1;
      counts.deleted += n;
      if (n < batch) break;
    }
  } catch (cause) {
    counts.error = { cause };
  }
  return counts;
}
