/**
 * R1 retention, without a database: the mode switch, the one age constant
 * and cutoff, the shape of the two statements, and that a dry run or "off"
 * never sends a delete (a spy connection records every statement); a failed
 * statement's totals and outcome, and the run's one cutoff, on whole cleanup
 * runs (N-1 to N-3 of the R1 review).
 * Behaviour on a real database: github-app-retention.db.test.ts.
 */
import fs from 'fs';
import path from 'path';
import { DatabaseError, PoolClient } from 'pg';
import { GITHUB_APP_RETENTION_MODE_ENV, readGitHubAppRetentionMode } from '../../../config/github-app-retention';
import {
  HELD_EVENT_HOURS,
  RETENTION_BATCH,
  RETENTION_DAYS,
  retentionEligibleSql,
  UNFINISHED_RETENTION_DAYS,
} from '../../../repositories/pipeline-events.repository';
import { JOBS_SEEN_DAYS } from '../../../repositories/pipeline-repositories.repository';
import { EventsJobDeps, GitHubAppEventsJob, RetentionOutcome, retentionOutcome } from '../../../jobs/github-app-events.job';
import { ConnectionSource } from '../db';
import { retainOrganization, retentionCutoff, RETENTION_ROUNDS } from '../retention';

const SRC = path.join(__dirname, '..', '..', '..');
/** Source without comments. */
const code = (rel: string) => fs.readFileSync(path.join(SRC, rel), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
const ORG = '00000000-0000-4000-8000-000000000001';

describe('mode (GITHUB_APP_RETENTION_MODE)', () => {
  it('unset or empty is dry_run, without a warning', () => {
    expect(readGitHubAppRetentionMode({})).toEqual({ mode: 'dry_run', warning: null });
    expect(readGitHubAppRetentionMode({ [GITHUB_APP_RETENTION_MODE_ENV]: '' })).toEqual({ mode: 'dry_run', warning: null });
  });

  it('the three exact values', () => {
    for (const mode of ['off', 'dry_run', 'delete'] as const) {
      expect(readGitHubAppRetentionMode({ [GITHUB_APP_RETENTION_MODE_ENV]: mode })).toEqual({ mode, warning: null });
    }
  });

  it.each(['DELETE', 'Delete', ' delete', 'delete ', 'deleted', 'true', 'yes', '1', 'on', 'OFF', 'dry-run', 'purge'])(
    'any other value (%j) is dry_run with a warning that names the variable, never the value', (value) => {
      const result = readGitHubAppRetentionMode({ [GITHUB_APP_RETENTION_MODE_ENV]: value });
      expect(result.mode).toBe('dry_run');
      expect(result.warning).toBe('GITHUB_APP_RETENTION_MODE is not off, dry_run or delete; running as dry_run');
    });

  it('reads process.env by default', () => {
    const before = process.env[GITHUB_APP_RETENTION_MODE_ENV];
    try {
      delete process.env[GITHUB_APP_RETENTION_MODE_ENV];
      expect(readGitHubAppRetentionMode().mode).toBe('dry_run');
      process.env[GITHUB_APP_RETENTION_MODE_ENV] = 'delete';
      expect(readGitHubAppRetentionMode().mode).toBe('delete');
    } finally {
      if (before === undefined) delete process.env[GITHUB_APP_RETENTION_MODE_ENV];
      else process.env[GITHUB_APP_RETENTION_MODE_ENV] = before;
    }
  });
});

describe('policy constants and the cutoff', () => {
  it('90 days, one constant, and longer than every window a reader uses', () => {
    expect(RETENTION_DAYS).toBe(90);
    expect(RETENTION_DAYS * 24).toBeGreaterThan(HELD_EVENT_HOURS); // replay, retry, claim pick-up, held counts: 168 h
    expect(RETENTION_DAYS).toBeGreaterThan(JOBS_SEEN_DAYS); // job picker, environments: 30 days
    expect(RETENTION_DAYS).toBeGreaterThan(31); // over-limit count: the current calendar month
    expect(UNFINISHED_RETENTION_DAYS).toBe(180);
    expect(RETENTION_BATCH).toBe(5000);
    expect(RETENTION_ROUNDS).toBe(20);
  });

  it('no other 90 in the retention code: the repository defines it once, the service and job import it', () => {
    expect(code('repositories/pipeline-events.repository.ts').match(/\b90\b/g)).toEqual(['90']);
    expect(code('repositories/pipeline-events.repository.ts')).toMatch(/export const RETENTION_DAYS = 90;/);
    for (const rel of ['services/github-app/retention.ts', 'jobs/github-app-events.job.ts', 'config/github-app-retention.ts']) {
      expect(code(rel)).not.toMatch(/\b90\b|\b2160\b|7776000/);
    }
  });

  it('cutoff = run start minus exactly 90 x 24 hours, as an instant (no calendar or daylight-saving arithmetic)', () => {
    // Spans the 2026 US (Mar 8) and EU (Mar 29) spring changes: still exactly 2,160 hours.
    const start = Date.parse('2026-06-15T12:00:00.000Z');
    expect(retentionCutoff(start).toISOString()).toBe('2026-03-17T12:00:00.000Z');
    expect(start - retentionCutoff(start).getTime()).toBe(90 * 24 * 3_600_000);
    expect(retentionCutoff(start + 1).getTime() - retentionCutoff(start).getTime()).toBe(1);
  });
});

describe('the statements (static)', () => {
  const repo = code('repositories/pipeline-events.repository.ts');
  const fn = (name: string) => repo.slice(repo.indexOf(`export async function ${name}(`), repo.indexOf('\n}\n', repo.indexOf(`export async function ${name}(`)));

  it('one eligibility test: strictly older than the cutoff on received_at, never installation.created, unfinished only past an outer limit', () => {
    const age = (extra: string) => `received_at < $2::timestamptz${extra}`;
    expect(retentionEligibleSql({ cutoff: '$2' }).replace(/\s+/g, ' ')).toBe(
      `${age('')} AND NOT (event = 'installation' AND action = 'created') AND NOT ((processing_status = 'pending' OR processed_at IS NULL)`
      + ` AND NOT (${age(' - make_interval(hours => 2160)')}) AND NOT EXISTS (SELECT 1 FROM pipeline_events gone`
      + ' WHERE gone.organization_id = pipeline_events.organization_id AND gone.installation_id = pipeline_events.installation_id'
      + " AND gone.event = 'installation' AND gone.action = 'deleted' AND gone.received_at > pipeline_events.received_at))");
  });

  it('the eligibility test reads pipeline_events only: never held deliveries (R2 D11), claims or repository state, and no clock', () => {
    const sql = retentionEligibleSql({ cutoff: '$2' });
    expect(sql.match(/\bFROM\s+\w+/g)).toEqual(['FROM pipeline_events']);
    expect(sql).not.toMatch(/github_|pipeline_repositories|now\(|current_/i);
  });

  it('the delete names the organization outside and inside, uses the eligibility test, is bounded and skips locked rows', () => {
    const del = fn('deleteRetentionBatch').replace(/\s+/g, ' ');
    expect(del).toContain("DELETE FROM pipeline_events WHERE organization_id = $1 AND id = ANY(ARRAY( SELECT id FROM pipeline_events "
      + "WHERE organization_id = $1 AND ${retentionEligibleSql({ cutoff: '$2' })} ORDER BY received_at, id LIMIT $3 FOR UPDATE SKIP LOCKED))");
    expect(del.match(/organization_id = \$1/g)).toHaveLength(2);
  });

  it('the dry-run count uses the same eligibility test on the same organization', () => {
    const count = fn('countRetentionCandidates').replace(/\s+/g, ' ');
    expect(count).toContain("count(*) FILTER (WHERE ${retentionEligibleSql({ cutoff: '$2' })})::int AS candidates");
    expect(count).toContain("FROM pipeline_events WHERE organization_id = $1 AND ${retentionAgeSql('$2')}");
  });

  it('retention.ts reaches the database only through those two repository functions', () => {
    const service = code('services/github-app/retention.ts');
    expect(service).not.toMatch(/\b(?:DELETE\s+FROM|UPDATE\s+\w+\s+SET|INSERT\s+INTO|TRUNCATE)\b/i);
    expect(service.match(/client\.query\(/g)).toHaveLength(2); // the two SET LOCAL bounds
    expect(service).toMatch(/SET LOCAL lock_timeout/);
    expect(service).toMatch(/SET LOCAL statement_timeout/);
  });
});

describe('retainOrganization on a spy connection (no database)', () => {
  function spy(candidates: number) {
    const texts: string[] = [];
    let connects = 0;
    let remaining = candidates;
    const source: ConnectionSource = {
      connect: (async () => {
        connects += 1;
        return {
          query: async (text: string, values?: unknown[]) => {
            texts.push(text);
            if (/^\s*SELECT count\(\*\)/.test(text)) return { rows: [{ candidates, past_limit: 3, uninstalled: 4, installer: 1, non_terminal: 2 }], rowCount: 1 };
            if (/^\s*DELETE/.test(text)) {
              const n = Math.min(remaining, Number(values?.[2]));
              remaining -= n;
              return { rows: [], rowCount: n };
            }
            return { rows: [], rowCount: 0 };
          },
          release: () => undefined,
        } as unknown as PoolClient;
      }) as unknown as ConnectionSource['connect'],
    };
    return { source, texts, connects: () => connects };
  }
  const cutoff = new Date('2026-03-17T12:00:00.000Z');

  it('off: no connection at all', async () => {
    const s = spy(5);
    expect(await retainOrganization(s.source, ORG, { mode: 'off', cutoff })).toEqual(
      { candidates: 0, unfinishedPastLimit: 0, unfinishedUninstalled: 0, deleted: 0, batches: 0, protectedInstaller: 0, protectedNonTerminal: 0, stoppedEarly: false, error: null });
    expect(s.connects()).toBe(0);
  });

  it('dry_run: the count only, and no DELETE statement is ever sent', async () => {
    const s = spy(5);
    expect(await retainOrganization(s.source, ORG, { mode: 'dry_run', cutoff })).toEqual(
      { candidates: 5, unfinishedPastLimit: 3, unfinishedUninstalled: 4, deleted: 0, batches: 0, protectedInstaller: 1, protectedNonTerminal: 2, stoppedEarly: false, error: null });
    expect(s.texts.filter((t) => /\bDELETE\b/i.test(t))).toEqual([]);
    expect(s.texts.filter((t) => /^\s*SELECT count/.test(t))).toHaveLength(1);
  });

  it('delete: the same count, then bounded batches until one comes back short', async () => {
    const s = spy(5);
    expect(await retainOrganization(s.source, ORG, { mode: 'delete', cutoff, batch: 2 })).toEqual(
      { candidates: 5, unfinishedPastLimit: 3, unfinishedUninstalled: 4, deleted: 5, batches: 3, protectedInstaller: 1, protectedNonTerminal: 2, stoppedEarly: false, error: null });
    expect(s.texts.filter((t) => /^\s*DELETE/.test(t))).toHaveLength(3);
  });

  it('delete with nothing eligible sends no DELETE', async () => {
    const s = spy(0);
    expect(await retainOrganization(s.source, ORG, { mode: 'delete', cutoff })).toMatchObject({ candidates: 0, batches: 0 });
    expect(s.texts.filter((t) => /\bDELETE\b/i.test(t))).toEqual([]);
  });

  it('delete stops at the round cap or when the budget says so, and says it stopped early', async () => {
    const capped = spy(100);
    expect(await retainOrganization(capped.source, ORG, { mode: 'delete', cutoff, batch: 2, rounds: 3 })).toMatchObject({ batches: 3, stoppedEarly: true });
    const budget = spy(100);
    expect(await retainOrganization(budget.source, ORG, { mode: 'delete', cutoff, batch: 2, keepGoing: () => false })).toMatchObject({ batches: 0, stoppedEarly: true });
  });
});

describe('a cleanup run on a spy connection (no database)', () => {
  const ORG_B = '00000000-0000-4000-8000-000000000002';
  const ORG_C = '00000000-0000-4000-8000-000000000003';
  const START = Date.parse('2026-06-15T12:00:00.000Z');
  const CUTOFF_ISO = '2026-03-17T12:00:00.000Z';
  const SECRET = 'planted-error-message-do-not-log';

  function dbError(code: string): DatabaseError {
    const e = new DatabaseError(SECRET, 0, 'error');
    e.code = code;
    return e;
  }

  interface World {
    /** Rows eligible per organization. */
    eligible: Record<string, number>;
    /** Throws for this organization's count. */
    failCount?: Record<string, unknown>;
    /** Throws for this organization's nth delete statement (1 = the first). */
    failDelete?: Record<string, { nth: number; error: unknown }>;
  }

  /** Answers the cleanup's statements by organization and records each statement, its values and its transaction's end. */
  function world(w: World) {
    const remaining = { ...w.eligible };
    const deletes: Record<string, number> = {};
    const sent: Array<{ text: string; values: unknown[] }> = [];
    const source: ConnectionSource = {
      connect: (async () => ({
        query: async (text: string, values: unknown[] = []) => {
          sent.push({ text, values });
          if (/pg_try_advisory_lock/.test(text)) return { rows: [{ locked: true }], rowCount: 1 };
          const org = String(values[0]);
          if (/^\s*SELECT count\(\*\)/.test(text)) {
            if (w.failCount && org in w.failCount) throw w.failCount[org];
            return { rows: [{ candidates: remaining[org], past_limit: 3, uninstalled: 5, installer: 1, non_terminal: 2 }], rowCount: 1 };
          }
          if (/^\s*DELETE/.test(text)) {
            deletes[org] = (deletes[org] ?? 0) + 1;
            if (w.failDelete?.[org]?.nth === deletes[org]) throw w.failDelete[org].error;
            const n = Math.min(remaining[org], Number(values[2]));
            remaining[org] -= n;
            return { rows: [], rowCount: n };
          }
          return { rows: [], rowCount: 0 };
        },
        release: () => undefined,
        // The job watches its lock connection for an end (lock loss); this one never ends.
        on: () => undefined,
        removeListener: () => undefined,
      }) as unknown as PoolClient) as unknown as ConnectionSource['connect'],
    };
    return { source, sent, remaining, deletes };
  }

  async function run(w: ReturnType<typeof world>, orgs: string[], extra: Partial<EventsJobDeps> = {}) {
    const lines: string[] = [];
    const job = new GitHubAppEventsJob({ source: w.source, listOrganizations: async () => orgs, log: (l) => lines.push(l), now: () => START,
      readRetentionMode: () => ({ mode: 'delete', warning: null }), retentionBatch: 2, ...extra });
    const result = await job.runCleanup();
    if (!result.ran) throw new Error('the cleanup did not run');
    const retentionLines = lines.filter((l) => / retention /.test(l));
    return { retention: result.summary.retention, lines, retentionLines };
  }
  const orgLine = (org: string, c: { candidates: number; deleted: number; batches: number }) =>
    `[github-app-events] retention org=${org} mode=delete candidates=${c.candidates} unfinished_180d=3 unfinished_uninstalled=5 deleted=${c.deleted} batches=${c.batches}`
    + ' protected_installer=1 protected_non_terminal=2 stopped_early=false';

  it('no error: outcome completed', async () => {
    const w = world({ eligible: { [ORG]: 5, [ORG_B]: 1 } });
    const r = await run(w, [ORG, ORG_B]);
    expect(r.retention).toMatchObject({ candidates: 6, deleted: 6, batches: 4, errors: 0 });
    expect(r.retentionLines[r.retentionLines.length - 1]).toBe(`[github-app-events] retention done mode=delete cutoff=${CUTOFF_ISO} organizations=2 candidates=6 unfinished_180d=6 unfinished_uninstalled=10 deleted=6 batches=4`
      + ' protected_installer=2 protected_non_terminal=4 errors=0 outcome=completed');
  });

  it('a batch that fails after others committed: every committed row and every candidate is in the totals, the other organizations still run, outcome completed_with_errors', async () => {
    // A: 7 eligible, batches of 2; the third delete fails, after 4 rows were committed.
    const w = world({ eligible: { [ORG]: 7, [ORG_B]: 3, [ORG_C]: 1 }, failDelete: { [ORG]: { nth: 3, error: dbError('57014') } } });
    const r = await run(w, [ORG, ORG_B, ORG_C]);
    expect(w.remaining).toEqual({ [ORG]: 3, [ORG_B]: 0, [ORG_C]: 0 }); // the rows really gone: 4 + 3 + 1
    expect(w.deletes).toEqual({ [ORG]: 3, [ORG_B]: 2, [ORG_C]: 1 }); // the failed organization gets no further delete this run
    expect(r.retention).toEqual({ mode: 'delete', cutoff: CUTOFF_ISO, organizations: 3, candidates: 11, unfinishedPastLimit: 9, unfinishedUninstalled: 15, deleted: 8, batches: 5,
      protectedInstaller: 3, protectedNonTerminal: 6, errors: 1, stoppedEarly: false });
    expect(r.retentionLines).toEqual([
      orgLine(ORG, { candidates: 7, deleted: 4, batches: 2 }),
      `[github-app-events] retention org=${ORG} error code=db_57014`,
      orgLine(ORG_B, { candidates: 3, deleted: 3, batches: 2 }),
      orgLine(ORG_C, { candidates: 1, deleted: 1, batches: 1 }),
      `[github-app-events] retention done mode=delete cutoff=${CUTOFF_ISO} organizations=3 candidates=11 unfinished_180d=9 unfinished_uninstalled=15 deleted=8 batches=5`
        + ' protected_installer=3 protected_non_terminal=6 errors=1 outcome=completed_with_errors',
    ]);
    expect(r.lines.join('\n')).not.toContain(SECRET);
    // The failed batch was rolled back, not committed.
    const failedAt = w.sent.reduce((last, s, i) => (/^\s*DELETE/.test(s.text) && s.values[0] === ORG ? i : last), -1);
    expect(w.sent[failedAt + 1].text).toBe('ROLLBACK');
  });

  it('the first batch failing: candidates still reported, nothing reported deleted', async () => {
    const w = world({ eligible: { [ORG]: 7 }, failDelete: { [ORG]: { nth: 1, error: dbError('55P03') } } });
    const r = await run(w, [ORG]);
    expect(r.retention).toMatchObject({ organizations: 1, candidates: 7, deleted: 0, batches: 0, errors: 1 });
    expect(r.retentionLines[1]).toBe(`[github-app-events] retention org=${ORG} error code=db_55p03`);
    expect(r.retentionLines[2]).toMatch(/ errors=1 outcome=completed_with_errors$/);
  });

  it('every failing organization is counted as its own error', async () => {
    const w = world({ eligible: { [ORG]: 3, [ORG_B]: 3, [ORG_C]: 3 },
      failDelete: { [ORG]: { nth: 2, error: dbError('40P01') }, [ORG_C]: { nth: 2, error: new Error(SECRET) } } });
    const r = await run(w, [ORG, ORG_B, ORG_C]);
    expect(r.retention).toMatchObject({ organizations: 3, candidates: 9, deleted: 7, batches: 4, errors: 2 });
    expect(r.retentionLines.filter((l) => / error code=/.test(l))).toEqual([
      `[github-app-events] retention org=${ORG} error code=db_40p01`,
      `[github-app-events] retention org=${ORG_C} error code=processing_error`,
    ]);
    expect(r.lines.join('\n')).not.toContain(SECRET);
  });

  it.each(['dry_run', 'delete'] as const)('%s: a failing count is one error, sends no delete for that organization, and the others still run', async (mode) => {
    const w = world({ eligible: { [ORG]: 7, [ORG_B]: 3 }, failCount: { [ORG]: dbError('57014') } });
    const r = await run(w, [ORG, ORG_B], { readRetentionMode: () => ({ mode, warning: null }) });
    expect(w.deletes).toEqual(mode === 'delete' ? { [ORG_B]: 2 } : {});
    expect(r.retention).toMatchObject({ organizations: 1, candidates: 3, deleted: mode === 'delete' ? 3 : 0, errors: 1, stoppedEarly: false });
    expect(r.retentionLines[0]).toBe(`[github-app-events] retention org=${ORG} error code=db_57014`);
    expect(r.retentionLines[r.retentionLines.length - 1]).toMatch(/ errors=1 outcome=completed_with_errors$/);
  });

  it('an error and a stop in one run: neither hides the other', async () => {
    const w = world({ eligible: { [ORG]: 3, [ORG_B]: 100 }, failDelete: { [ORG]: { nth: 1, error: dbError('57014') } } });
    const r = await run(w, [ORG, ORG_B], { retentionBatch: 2 }); // B: 20 rounds of 2, 60 left
    expect(r.retention).toMatchObject({ candidates: 103, deleted: 40, batches: 20, errors: 1, stoppedEarly: true });
    expect(r.retentionLines[r.retentionLines.length - 1]).toMatch(/ errors=1 outcome=stopped_with_errors$/);
  });

  it('the four outcomes', () => {
    const table: Array<[number, boolean, RetentionOutcome]> = [
      [0, false, 'completed'], [0, true, 'stopped'], [1, false, 'completed_with_errors'], [3, true, 'stopped_with_errors']];
    for (const [errors, stoppedEarly, outcome] of table) expect(retentionOutcome({ errors, stoppedEarly })).toBe(outcome);
  });

  it('one cutoff per run, from the injected clock at the run\'s start: the clock moving on between organizations and batches changes nothing', async () => {
    const w = world({ eligible: { [ORG]: 5, [ORG_B]: 5, [ORG_C]: 5 } });
    let clock = START;
    const r = await run(w, [ORG, ORG_B, ORG_C], { now: () => { const t = clock; clock += 1000; return t; } });
    expect(clock).toBeGreaterThan(START + 3000); // the clock did move during the run
    const cutoffs = w.sent.filter((s) => /^\s*(?:SELECT count\(\*\)|DELETE)/.test(s.text)).map((s) => s.values[1]);
    expect(cutoffs).toHaveLength(3 + 9);
    expect(new Set(cutoffs)).toEqual(new Set([CUTOFF_ISO]));
    expect(r.retention.cutoff).toBe(CUTOFF_ISO);
    expect(r.retentionLines[r.retentionLines.length - 1]).toContain(` cutoff=${CUTOFF_ISO} `);
  });

  it('the real clock does not matter: with Date.now() years away, the cutoff is still the injected one', async () => {
    const real = jest.spyOn(Date, 'now').mockReturnValue(Date.parse('2031-01-01T00:00:00.000Z'));
    try {
      const w = world({ eligible: { [ORG]: 1 } });
      const r = await run(w, [ORG]);
      expect(r.retention.cutoff).toBe(CUTOFF_ISO);
      expect(w.sent.filter((s) => /^\s*(?:SELECT count\(\*\)|DELETE)/.test(s.text)).map((s) => s.values[1])).toEqual([CUTOFF_ISO, CUTOFF_ISO]);
    } finally {
      real.mockRestore();
    }
  });
});
