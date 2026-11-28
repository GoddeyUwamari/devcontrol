/**
 * R1 retention, without a database: the mode switch, the one age constant
 * and cutoff, the shape of the two statements, and that a dry run or "off"
 * never sends a delete (a spy connection records every statement).
 * Behaviour on a real database: github-app-retention.db.test.ts.
 */
import fs from 'fs';
import path from 'path';
import { PoolClient } from 'pg';
import { GITHUB_APP_RETENTION_MODE_ENV, readGitHubAppRetentionMode } from '../../../config/github-app-retention';
import {
  HELD_EVENT_HOURS,
  RETENTION_BATCH,
  RETENTION_DAYS,
  retentionEligibleSql,
} from '../../../repositories/pipeline-events.repository';
import { JOBS_SEEN_DAYS } from '../../../repositories/pipeline-repositories.repository';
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

  it('one eligibility test: strictly older than the cutoff on received_at, never installation.created, never unfinished', () => {
    expect(retentionEligibleSql({ cutoff: '$2' })).toBe(
      "received_at < $2::timestamptz AND NOT (event = 'installation' AND action = 'created') AND NOT (processing_status = 'pending' OR processed_at IS NULL)");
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
            if (/^\s*SELECT count\(\*\)/.test(text)) return { rows: [{ candidates, installer: 1, non_terminal: 2 }], rowCount: 1 };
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
      { candidates: 0, deleted: 0, batches: 0, protectedInstaller: 0, protectedNonTerminal: 0, stoppedEarly: false });
    expect(s.connects()).toBe(0);
  });

  it('dry_run: the count only, and no DELETE statement is ever sent', async () => {
    const s = spy(5);
    expect(await retainOrganization(s.source, ORG, { mode: 'dry_run', cutoff })).toEqual(
      { candidates: 5, deleted: 0, batches: 0, protectedInstaller: 1, protectedNonTerminal: 2, stoppedEarly: false });
    expect(s.texts.filter((t) => /\bDELETE\b/i.test(t))).toEqual([]);
    expect(s.texts.filter((t) => /^\s*SELECT count/.test(t))).toHaveLength(1);
  });

  it('delete: the same count, then bounded batches until one comes back short', async () => {
    const s = spy(5);
    expect(await retainOrganization(s.source, ORG, { mode: 'delete', cutoff, batch: 2 })).toEqual(
      { candidates: 5, deleted: 5, batches: 3, protectedInstaller: 1, protectedNonTerminal: 2, stoppedEarly: false });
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
