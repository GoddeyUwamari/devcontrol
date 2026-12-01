/**
 * R1 retention on a real database, as the devcontrol role (row level
 * security, grants): modes, the 90-day boundary, organization isolation,
 * batches, protected rows, the tables it must not touch, and its log lines.
 *
 * Deterministic: rows are stored with explicit received_at values relative
 * to a fixed run start T, and the job is given now() = T. No sleeps.
 */
import { PoolClient } from 'pg';
import { CLEANUP_LOCK_KEY, EventsJobDeps, GitHubAppEventsJob } from '../../../jobs/github-app-events.job';
import { GITHUB_APP_RETENTION_MODE_ENV, readGitHubAppRetentionMode, RetentionModeResult } from '../../../config/github-app-retention';
import {
  countRetentionCandidates,
  deleteRetentionBatch,
  NOT_CLAIMED_REASON,
} from '../../../repositories/pipeline-events.repository';
import { ConnectionSource, withOrgClient } from '../db';
import { retainOrganization } from '../retention';
import { createFixtures } from './fixtures/db';

const fx = createFixtures('r1-retention');
const quiet = () => undefined;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** The run start every test uses, and its cutoff, computed here independently of the code: exactly 90 x 24 h earlier. */
const T = Date.parse('2026-06-15T12:00:00.000Z');
const CUTOFF = new Date(T - 90 * DAY);
const at = (msBeforeT: number) => new Date(T - msBeforeT).toISOString();

const PLANTED = {
  login: 'planted-login-r1',
  title: 'planted PR title r1',
  branch: 'planted/branch-r1',
  repo: 'planted-owner/planted-repo-r1',
  sha256: 'ab'.repeat(32),
};

interface Seed {
  age: number;
  event?: string;
  action?: string;
  status?: string;
  reason?: string | null;
  processed?: boolean;
  deploymentId?: string | null;
  facts?: Record<string, unknown>;
}

/** One stored event, written as the superuser (setup only). */
async function seed(org: string, inst: number, s: Seed): Promise<string> {
  const status = s.status ?? 'processed';
  const processed = s.processed ?? status !== 'pending';
  const { rows } = await fx.admin.query(
    `INSERT INTO pipeline_events (delivery_id, organization_id, installation_id, github_repo_id, event, action, normalizer_version, facts,
       payload_sha256, received_at, processing_status, processing_reason, processed_at, deployment_id)
     VALUES (gen_random_uuid(), $1, $2, 4242, $3, $4, 1, $5::jsonb, $6, $7::timestamptz, $8, $9,
             CASE WHEN $10 THEN $7::timestamptz ELSE NULL END, $11)
     RETURNING id::text AS id`,
    [org, inst, s.event ?? 'workflow_run', s.action ?? 'completed',
      JSON.stringify(s.facts ?? { sender: { id: 1, login: PLANTED.login }, repository: { id: 4242, full_name: PLANTED.repo } }),
      PLANTED.sha256, at(s.age), status, s.reason ?? null, processed, s.deploymentId ?? null]
  );
  return rows[0].id;
}

const ids = async (org: string) => (await fx.admin.query(
  'SELECT id::text AS id FROM pipeline_events WHERE organization_id = $1 ORDER BY id', [org])).rows.map((r) => r.id as string);
/** Every row of the organization as text, xmin included: unchanged means not deleted and not even updated. */
const snapshot = async (org: string) => (await fx.admin.query(
  'SELECT xmin::text AS x, e::text AS row FROM pipeline_events e WHERE organization_id = $1 ORDER BY id', [org])).rows;

const mode = (m: RetentionModeResult['mode']) => (): RetentionModeResult => ({ mode: m, warning: null });

/** A cleanup run at T, retried while another test file's run holds the cleanup lock (shared database). */
async function cleanupAt(orgs: string[], extra: Partial<EventsJobDeps> = {}) {
  const lines: string[] = [];
  const job = new GitHubAppEventsJob({ source: fx.app, listOrganizations: async () => orgs, log: (l) => lines.push(l), now: () => T, ...extra });
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const result = await job.runCleanup();
    if (result.ran) return { summary: result.summary, lines };
    lines.length = 0;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('the cleanup run never got its lock');
}

/** A source that records every statement sent through it. */
function recording(texts: string[]): ConnectionSource {
  return {
    connect: (async () => {
      const c = await fx.app.connect();
      return {
        query: (text: unknown, values?: unknown[]) => {
          texts.push(typeof text === 'string' ? text : String((text as { text?: string }).text));
          return c.query(text as string, values);
        },
        release: (e?: Error | boolean) => c.release(e),
        // The job watches its lock connection for an end (lock loss): watch the real one.
        on: (event: string, listener: (...args: unknown[]) => void) => c.on(event as 'error', listener),
        removeListener: (event: string, listener: (...args: unknown[]) => void) => c.removeListener(event, listener),
      } as unknown as PoolClient;
    }) as unknown as ConnectionSource['connect'],
  };
}
const RETENTION_SQL = /received_at < \$2::timestamptz/;

const envBefore = process.env[GITHUB_APP_RETENTION_MODE_ENV];
beforeAll(() => {
  delete process.env[GITHUB_APP_RETENTION_MODE_ENV];
});
afterAll(async () => {
  if (envBefore === undefined) delete process.env[GITHUB_APP_RETENTION_MODE_ENV];
  else process.env[GITHUB_APP_RETENTION_MODE_ENV] = envBefore;
  await fx.close();
});

/** An organization with 3 eligible rows (91 d, 120 d, 400 d) and 2 kept (10 d, 89 d). */
async function standardOrg() {
  const org = await fx.org();
  const inst = fx.installationId();
  const eligible = [await seed(org, inst, { age: 91 * DAY }), await seed(org, inst, { age: 120 * DAY }), await seed(org, inst, { age: 400 * DAY })];
  const kept = [await seed(org, inst, { age: 10 * DAY }), await seed(org, inst, { age: 89 * DAY })];
  return { org, inst, eligible: eligible.sort(), kept: kept.sort() };
}

describe('modes', () => {
  it('default (setting unset): dry_run. Counts the eligible rows, changes nothing, sends no DELETE', async () => {
    const o = await standardOrg();
    const before = await snapshot(o.org);
    const texts: string[] = [];
    const { summary, lines } = await cleanupAt([o.org], { source: recording(texts) });
    expect(summary.retention).toMatchObject({ mode: 'dry_run', cutoff: CUTOFF.toISOString(), candidates: 3, deleted: 0, batches: 0, organizations: 1 });
    expect(await snapshot(o.org)).toEqual(before);
    expect(texts.filter((t) => /\bDELETE\b/i.test(t))).toEqual([]);
    expect(texts.filter((t) => RETENTION_SQL.test(t))).toHaveLength(1);
    expect(lines).toContain(`[github-app-events] retention org=${o.org} mode=dry_run candidates=3 unfinished_180d=0 unfinished_uninstalled=0 deleted=0 batches=0 protected_installer=0`
      + ' protected_non_terminal=0 stopped_early=false');
  });

  it('dry_run reports exactly what delete then removes', async () => {
    const o = await standardOrg();
    const dry = await cleanupAt([o.org], { readRetentionMode: mode('dry_run') });
    expect(await ids(o.org)).toEqual([...o.eligible, ...o.kept].sort());
    const del = await cleanupAt([o.org], { readRetentionMode: mode('delete') });
    expect(del.summary.retention.deleted).toBe(dry.summary.retention.candidates);
    expect(del.summary.retention).toMatchObject({ mode: 'delete', candidates: 3, deleted: 3, batches: 1, errors: 0, stoppedEarly: false });
    expect(await ids(o.org)).toEqual(o.kept);
  });

  it('off: selects nothing (no retention statement at all), changes nothing, and says so', async () => {
    const o = await standardOrg();
    const before = await snapshot(o.org);
    const texts: string[] = [];
    const { summary, lines } = await cleanupAt([o.org], { source: recording(texts), readRetentionMode: mode('off') });
    expect(summary.retention).toMatchObject({ mode: 'off', candidates: 0, deleted: 0, batches: 0 });
    expect(await snapshot(o.org)).toEqual(before);
    expect(texts.filter((t) => RETENTION_SQL.test(t) || /\bDELETE\b/i.test(t))).toEqual([]);
    expect(lines).toContain('[github-app-events] retention off: nothing selected, nothing removed');
  });

  it.each(['DELETE', 'yes', 'delete '])('an unknown value (%j) behaves as dry_run and logs a warning', async (value) => {
    const o = await standardOrg();
    const before = await snapshot(o.org);
    const { summary, lines } = await cleanupAt([o.org], { readRetentionMode: () => readGitHubAppRetentionMode({ [GITHUB_APP_RETENTION_MODE_ENV]: value }) });
    expect(summary.retention).toMatchObject({ mode: 'dry_run', candidates: 3, deleted: 0 });
    expect(await snapshot(o.org)).toEqual(before);
    expect(lines).toContain('[github-app-events] retention warning: GITHUB_APP_RETENTION_MODE is not off, dry_run or delete; running as dry_run');
  });

  it('delete removes exactly the eligible rows', async () => {
    const o = await standardOrg();
    const { summary } = await cleanupAt([o.org], { readRetentionMode: mode('delete') });
    expect(summary.retention).toMatchObject({ candidates: 3, deleted: 3 });
    expect(await ids(o.org)).toEqual(o.kept);
    for (const id of o.eligible) expect((await fx.admin.query('SELECT 1 FROM pipeline_events WHERE id = $1', [id])).rowCount).toBe(0);
  });
});

describe('the boundary: strictly older than run start minus 90 x 24 h, on received_at', () => {
  it('newer and exactly-at-the-cutoff rows stay; anything older goes', async () => {
    const org = await fx.org();
    const inst = fx.installationId();
    const kept = {
      oneMsNewer: await seed(org, inst, { age: 90 * DAY - 1 }),
      exactlyAtCutoff: await seed(org, inst, { age: 90 * DAY }),
      day89: await seed(org, inst, { age: 89 * DAY + 12 * HOUR }),
      today: await seed(org, inst, { age: HOUR }),
    };
    const gone = {
      oneMsOlder: await seed(org, inst, { age: 90 * DAY + 1 }),
      day91: await seed(org, inst, { age: 91 * DAY }),
      day400: await seed(org, inst, { age: 400 * DAY }),
    };
    // GitHub's event time does not count: an old occurred_at on a new row, and a new one on an old row.
    await fx.admin.query("UPDATE pipeline_events SET occurred_at = $2::timestamptz - interval '500 days' WHERE id = $1", [kept.today, at(0)]);
    await fx.admin.query('UPDATE pipeline_events SET occurred_at = $2::timestamptz WHERE id = $1', [gone.day91, at(0)]);
    const { summary } = await cleanupAt([org], { readRetentionMode: mode('delete') });
    expect(summary.retention).toMatchObject({ candidates: 3, deleted: 3 });
    expect(await ids(org)).toEqual(Object.values(kept).sort());
  });
});

describe('organization isolation', () => {
  it('a run for A never deletes B\'s rows; per-organization counts are each organization\'s own', async () => {
    const a = await standardOrg();
    const b = await fx.org();
    const instB = fx.installationId();
    const bRows = [];
    for (let i = 0; i < 5; i += 1) bRows.push(await seed(b, instB, { age: 200 * DAY }));
    const bBefore = await snapshot(b);
    await cleanupAt([a.org], { readRetentionMode: mode('delete') });
    expect(await ids(a.org)).toEqual(a.kept);
    expect(await snapshot(b)).toEqual(bBefore);

    const c = await standardOrg();
    const { summary, lines } = await cleanupAt([c.org, b], { readRetentionMode: mode('delete') });
    expect(summary.retention).toMatchObject({ organizations: 2, candidates: 8, deleted: 8 });
    expect(lines.filter((l) => / retention org=/.test(l)).sort()).toEqual([
      `[github-app-events] retention org=${b} mode=delete candidates=5 unfinished_180d=0 unfinished_uninstalled=0 deleted=5 batches=1 protected_installer=0 protected_non_terminal=0 stopped_early=false`,
      `[github-app-events] retention org=${c.org} mode=delete candidates=3 unfinished_180d=0 unfinished_uninstalled=0 deleted=3 batches=1 protected_installer=0 protected_non_terminal=0 stopped_early=false`,
    ].sort());
    expect(await ids(b)).toEqual([]);
    expect(await ids(c.org)).toEqual(c.kept);
  });

  it('the explicit predicate alone isolates: on a superuser connection (row level security bypassed) A\'s count and delete see only A', async () => {
    const a = await standardOrg();
    const b = await standardOrg();
    const client = await fx.admin.connect();
    try {
      expect(await countRetentionCandidates(client, a.org, CUTOFF)).toEqual({ candidates: 3, unfinishedPastLimit: 0, unfinishedUninstalled: 0, protectedInstaller: 0, protectedNonTerminal: 0 });
      expect(await deleteRetentionBatch(client, a.org, CUTOFF, 100)).toBe(3);
    } finally {
      client.release();
    }
    expect(await ids(a.org)).toEqual(a.kept);
    expect(await ids(b.org)).toEqual([...b.eligible, ...b.kept].sort());
  });

  it('row level security alone isolates too: a connection tagged for A, asked for B, counts and deletes nothing', async () => {
    const a = await standardOrg();
    const b = await standardOrg();
    await withOrgClient(fx.app, a.org, async (client) => {
      expect(await countRetentionCandidates(client, b.org, CUTOFF)).toEqual({ candidates: 0, unfinishedPastLimit: 0, unfinishedUninstalled: 0, protectedInstaller: 0, protectedNonTerminal: 0 });
      expect(await deleteRetentionBatch(client, b.org, CUTOFF, 100)).toBe(0);
    });
    expect(await ids(b.org)).toEqual([...b.eligible, ...b.kept].sort());
    expect(await ids(a.org)).toEqual([...a.eligible, ...a.kept].sort());
  });
});

describe('batches', () => {
  it('more eligible rows than one batch: several bounded batches, all eligible rows go, kept rows stay, then a re-run is a no-op', async () => {
    const org = await fx.org();
    const inst = fx.installationId();
    for (let i = 0; i < 10; i += 1) await seed(org, inst, { age: 100 * DAY + i * HOUR });
    const kept = [await seed(org, inst, { age: 5 * DAY }), await seed(org, inst, { age: 60 * DAY })].sort();
    const sizes: number[] = [];
    const texts: string[] = [];
    const counting = recording(texts);
    const first = await cleanupAt([org], { readRetentionMode: mode('delete'), retentionBatch: 3, source: counting });
    expect(first.summary.retention).toMatchObject({ candidates: 10, deleted: 10, batches: 4, stoppedEarly: false });
    expect(texts.filter((t) => /^\s*DELETE/.test(t))).toHaveLength(4);
    expect(await ids(org)).toEqual(kept);

    // Each statement deletes at most its limit, also when received_at ties (one id list per statement, not a re-run sub-select).
    const o2 = await fx.org();
    for (let i = 0; i < 7; i += 1) await seed(o2, inst, { age: 100 * DAY });
    for (let round = 0; round < 4; round += 1) {
      sizes.push(await withOrgClient(fx.app, o2, (c) => deleteRetentionBatch(c, o2, CUTOFF, 3)));
    }
    expect(sizes).toEqual([3, 3, 1, 0]);

    const again = await cleanupAt([org], { readRetentionMode: mode('delete'), retentionBatch: 3 });
    expect(again.summary.retention).toMatchObject({ candidates: 0, deleted: 0, batches: 0, organizations: 0 });
    expect(await ids(org)).toEqual(kept);
  });

  it('the round cap stops one organization early; the next run carries on', async () => {
    const org = await fx.org();
    const inst = fx.installationId();
    for (let i = 0; i < 7; i += 1) await seed(org, inst, { age: 100 * DAY });
    expect(await retainOrganization(fx.app, org, { mode: 'delete', cutoff: CUTOFF, batch: 2, rounds: 2 }))
      .toMatchObject({ candidates: 7, deleted: 4, batches: 2, stoppedEarly: true });
    expect(await retainOrganization(fx.app, org, { mode: 'delete', cutoff: CUTOFF, batch: 2, rounds: 20 }))
      .toMatchObject({ candidates: 3, deleted: 3, batches: 2, stoppedEarly: false });
    expect(await ids(org)).toEqual([]);
  });
});

describe('a batch that fails (a real database error, after earlier batches committed)', () => {
  /** Sends a statement that fails in the database (22012) in place of the nth delete naming `org`; everything else goes through. */
  function failingDelete(org: string, nth: number): ConnectionSource {
    let seen = 0;
    return {
      connect: (async () => {
        const c = await fx.app.connect();
        return {
          query: (text: string, values?: unknown[]) => {
            if (/^\s*DELETE/.test(text) && values?.[0] === org) {
              seen += 1;
              if (seen === nth) return c.query('SELECT 1 / 0');
            }
            return c.query(text, values);
          },
          release: (e?: Error | boolean) => c.release(e),
          // The job watches its lock connection for an end (lock loss): watch the real one.
          on: (event: string, listener: (...args: unknown[]) => void) => c.on(event as 'error', listener),
          removeListener: (event: string, listener: (...args: unknown[]) => void) => c.removeListener(event, listener),
        } as unknown as PoolClient;
      }) as unknown as ConnectionSource['connect'],
    };
  }

  it('the summary reports exactly the rows that went, the outcome is not completed, the next organization runs, and the next run finishes the rest', async () => {
    const inst = fx.installationId();
    const a = await fx.org();
    const b = await fx.org();
    for (let i = 0; i < 7; i += 1) await seed(a, inst, { age: 100 * DAY + i * HOUR });
    for (let i = 0; i < 3; i += 1) await seed(b, inst, { age: 100 * DAY });
    const first = await cleanupAt([a, b], { readRetentionMode: mode('delete'), retentionBatch: 2, source: failingDelete(a, 3) });
    const left = { a: (await ids(a)).length, b: (await ids(b)).length };
    expect(left).toEqual({ a: 3, b: 0 });
    expect(first.summary.retention).toMatchObject({ organizations: 2, candidates: 10, batches: 4, errors: 1, stoppedEarly: false });
    expect(first.summary.retention.deleted).toBe(10 - left.a - left.b);
    expect(first.lines.filter((l) => / retention /.test(l))).toEqual([
      `[github-app-events] retention org=${a} mode=delete candidates=7 unfinished_180d=0 unfinished_uninstalled=0 deleted=4 batches=2 protected_installer=0 protected_non_terminal=0 stopped_early=false`,
      `[github-app-events] retention org=${a} error code=db_22012`,
      `[github-app-events] retention org=${b} mode=delete candidates=3 unfinished_180d=0 unfinished_uninstalled=0 deleted=3 batches=2 protected_installer=0 protected_non_terminal=0 stopped_early=false`,
      `[github-app-events] retention done mode=delete cutoff=${CUTOFF.toISOString()} organizations=2 candidates=10 unfinished_180d=0 unfinished_uninstalled=0 deleted=7 batches=4`
        + ' protected_installer=0 protected_non_terminal=0 errors=1 outcome=completed_with_errors',
    ]);
    const next = await cleanupAt([a, b], { readRetentionMode: mode('delete'), retentionBatch: 2 });
    expect(next.summary.retention).toMatchObject({ candidates: 3, deleted: 3, errors: 0 });
    expect(next.lines.filter((l) => / retention done /.test(l))[0]).toMatch(/ outcome=completed$/);
    expect(await ids(a)).toEqual([]);
  });
});

describe('protected rows and untouched tables', () => {
  it('installer records stay whatever their age, unfinished events until their outer limit; finished events of every status go', async () => {
    const org = await fx.org();
    const inst = fx.installationId();
    const kept = [
      await seed(org, inst, { age: 400 * DAY, event: 'installation', action: 'created', status: 'processed' }),
      await seed(org, inst, { age: 400 * DAY, event: 'installation', action: 'created', status: 'ignored', reason: 'hold_expired' }),
      // A claim hold not yet marked expired, and a stored-but-never-processed non-deployment event a later claim would still process.
      await seed(org, inst, { age: 179 * DAY, event: 'workflow_job', status: 'pending', reason: NOT_CLAIMED_REASON }),
      await seed(org, inst, { age: 179 * DAY, event: 'installation_repositories', action: 'added', status: 'pending' }),
      await seed(org, inst, { age: 179 * DAY, event: 'workflow_job', status: 'pending' }),
      // processed_at NULL on a status other than pending: the code never writes it, the predicate still keeps it.
      await seed(org, inst, { age: 179 * DAY, status: 'failed', reason: 'db_40p01', processed: false }),
    ].sort();
    const gone = [];
    for (const [status, reason] of [['processed', null], ['ignored', 'hold_expired'], ['unmapped', null], ['over_limit', null],
      ['failed', 'db_40p01'], ['failed', 'processing_error']] as const) {
      gone.push(await seed(org, inst, { age: 200 * DAY, event: 'workflow_job', status, reason }));
    }
    expect(await withOrgClient(fx.app, org, (c) => countRetentionCandidates(c, org, CUTOFF)))
      .toEqual({ candidates: 6, unfinishedPastLimit: 0, unfinishedUninstalled: 0, protectedInstaller: 2, protectedNonTerminal: 4 });
    // Many runs: the protected rows never go.
    for (let i = 0; i < 3; i += 1) expect((await retainOrganization(fx.app, org, { mode: 'delete', cutoff: CUTOFF, batch: 2 })).error).toBeNull();
    expect(await ids(org)).toEqual(kept);
  });

  it('only pipeline_events changes: deployments (even one linked to a deleted event), claims, mappings, install states and held deliveries are byte-identical', async () => {
    const org = await fx.org();
    const user = await fx.user(org);
    const inst = fx.installationId();
    const heldInst = fx.installationId();
    await fx.claim(org, inst);
    const service = await fx.service(org, `r1-svc-${Date.now()}`);
    await fx.admin.query(
      `INSERT INTO pipeline_repositories (organization_id, github_repo_id, installation_id, full_name, service_id) VALUES ($1, 4242, $2, $3, $4)`,
      [org, inst, PLANTED.repo, service]);
    const deployment = (await fx.admin.query(
      `INSERT INTO deployments (service_id, environment, status, deployed_by, organization_id, metadata)
       VALUES ($1, 'production', 'success', 'r1-test', $2, $3::jsonb) RETURNING id::text AS id`,
      [service, org, JSON.stringify({ connection: 'github_app', github_repo_id: 4242, github_job_id: 991, merged_at: '2026-01-01T00:00:00Z' })])).rows[0].id;
    await fx.admin.query(
      `INSERT INTO github_install_states (state_hash, organization_id, user_id, expires_at) VALUES (decode(md5(random()::text) || md5(random()::text), 'hex'), $1, $2, NOW() + interval '10 minutes')`,
      [org, user]);
    await fx.admin.query(
      `INSERT INTO github_held_deliveries (delivery_id, installation_id, event, action, received_at, normalizer_version, facts)
       VALUES (gen_random_uuid(), $1, 'workflow_job', 'completed', $2::timestamptz, 1, '{}')`, [heldInst, at(300 * DAY)]);
    const linked = await seed(org, inst, { age: 200 * DAY, event: 'workflow_job', deploymentId: deployment });

    const others = async () => ({
      deployments: (await fx.admin.query('SELECT d::text AS r FROM deployments d WHERE organization_id = $1', [org])).rows,
      claims: (await fx.admin.query('SELECT g::text AS r FROM github_installations g WHERE organization_id = $1', [org])).rows,
      mappings: (await fx.admin.query('SELECT p::text AS r FROM pipeline_repositories p WHERE organization_id = $1', [org])).rows,
      states: (await fx.admin.query('SELECT s::text AS r FROM github_install_states s WHERE organization_id = $1', [org])).rows,
      held: (await fx.admin.query('SELECT h::text AS r FROM github_held_deliveries h WHERE installation_id = $1', [heldInst])).rows,
    });
    const before = await others();
    expect(Object.values(before).map((rows) => rows.length)).toEqual([1, 1, 1, 1, 1]);
    const { summary } = await cleanupAt([org], { readRetentionMode: mode('delete') });
    expect(summary.retention).toMatchObject({ deleted: 1, errors: 0 });
    expect((await fx.admin.query('SELECT 1 FROM pipeline_events WHERE id = $1', [linked])).rowCount).toBe(0);
    expect(await others()).toEqual(before);
  });
});

describe('the outer limit for unfinished events (founder ruling, 2026-11-30)', () => {
  const count = (org: string) => withOrgClient(fx.app, org, (c) => countRetentionCandidates(c, org, CUTOFF));
  const del = async (org: string, batch = 100) => {
    const r = await retainOrganization(fx.app, org, { mode: 'delete', cutoff: CUTOFF, batch });
    expect(r.error).toBeNull();
    return r;
  };
  const uninstalled = (org: string, inst: number, age: number, extra: Partial<Seed> = {}) =>
    seed(org, inst, { age, event: 'installation', action: 'deleted', ...extra });
  /** Every shape the code leaves unfinished. */
  const UNFINISHED: Array<Partial<Seed>> = [
    { event: 'workflow_job', status: 'pending', reason: NOT_CLAIMED_REASON },
    { event: 'workflow_job', status: 'pending' },
    { event: 'installation_repositories', action: 'added', status: 'pending' },
    { event: 'pull_request', action: 'closed', status: 'pending' },
    { event: 'deployment', action: 'created', status: 'failed', reason: 'db_40p01', processed: false },
  ];

  it('(a) strictly more than 180 x 24 h before the run start goes; exactly 180 days and newer stay', async () => {
    const org = await fx.org();
    const inst = fx.installationId();
    const kept: string[] = [];
    for (const u of UNFINISHED) {
      for (const age of [91 * DAY, 179 * DAY, 180 * DAY - 1, 180 * DAY]) kept.push(await seed(org, inst, { age, ...u }));
      for (const age of [180 * DAY + 1, 181 * DAY, 400 * DAY]) await seed(org, inst, { age, ...u });
    }
    expect(await count(org)).toEqual({ candidates: 15, unfinishedPastLimit: 15, unfinishedUninstalled: 0, protectedInstaller: 0, protectedNonTerminal: 20 });
    expect((await del(org)).deleted).toBe(15);
    expect(await ids(org)).toEqual(kept.sort());
  });

  it('(a) the 180 days are hours: a session TimeZone with daylight saving does not move the boundary', async () => {
    const org = await fx.org();
    const inst = fx.installationId();
    await seed(org, inst, { age: 180 * DAY, status: 'pending' });
    await seed(org, inst, { age: 180 * DAY + 1, status: 'pending' });
    const client = await fx.admin.connect();
    try {
      await client.query('BEGIN');
      // The US change of 2026-03-08 lies between the two limits: a days interval would be an hour off.
      await client.query("SET LOCAL TIME ZONE 'America/New_York'");
      expect(await countRetentionCandidates(client, org, CUTOFF)).toMatchObject({ candidates: 1, unfinishedPastLimit: 1, protectedNonTerminal: 1 });
      await client.query("SET LOCAL TIME ZONE 'Australia/Sydney'");
      expect(await countRetentionCandidates(client, org, CUTOFF)).toMatchObject({ candidates: 1, unfinishedPastLimit: 1, protectedNonTerminal: 1 });
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });

  it('(b) past 90 days and uninstalled since: goes; not past 90 days, or received after the uninstall: stays', async () => {
    const org = await fx.org();
    const inst = fx.installationId();
    for (const u of UNFINISHED) await seed(org, inst, { age: 100 * DAY, ...u });
    await seed(org, inst, { age: 90 * DAY + 1, status: 'pending' });
    const kept = [
      await seed(org, inst, { age: 90 * DAY, status: 'pending' }),
      await seed(org, inst, { age: 89 * DAY, status: 'pending' }),
      await uninstalled(org, inst, 20 * DAY),
    ];
    const inst2 = fx.installationId();
    await uninstalled(org, inst2, 110 * DAY); // finished: goes by R1's own rule
    kept.push(await seed(org, inst2, { age: 105 * DAY, status: 'pending' }), await seed(org, inst2, { age: 110 * DAY, status: 'pending' }));
    expect(await count(org)).toEqual({ candidates: 7, unfinishedPastLimit: 0, unfinishedUninstalled: 6, protectedInstaller: 0, protectedNonTerminal: 2 });
    expect((await del(org)).deleted).toBe(7);
    expect(await ids(org)).toEqual(kept.sort());
  });

  it('(b) an installation.deleted that was itself never processed is still the proof', async () => {
    const org = await fx.org();
    const inst = fx.installationId();
    await seed(org, inst, { age: 120 * DAY, status: 'pending' });
    const proof = await uninstalled(org, inst, 95 * DAY, { status: 'pending' });
    expect(await count(org)).toMatchObject({ candidates: 1, unfinishedUninstalled: 1, protectedNonTerminal: 1 });
    await del(org);
    expect(await ids(org)).toEqual([proof]);
  });

  it('(b) only this organization\'s uninstall of this installation: another installation, another organization\'s event and other actions prove nothing', async () => {
    const org = await fx.org();
    const other = await fx.org();
    const inst = fx.installationId();
    const kept = [await seed(org, inst, { age: 120 * DAY, status: 'pending' })];
    kept.push(await uninstalled(org, fx.installationId(), 20 * DAY));
    kept.push(await seed(org, inst, { age: 20 * DAY, event: 'installation', action: 'suspend' }));
    kept.push(await seed(org, inst, { age: 20 * DAY, event: 'deployment', action: 'deleted' }));
    await uninstalled(other, inst, 20 * DAY);
    // Row level security bypassed too: the predicate alone keeps the organizations apart.
    const client = await fx.admin.connect();
    try {
      expect(await countRetentionCandidates(client, org, CUTOFF)).toMatchObject({ candidates: 0, protectedNonTerminal: 1 });
      expect(await deleteRetentionBatch(client, org, CUTOFF, 100)).toBe(0);
    } finally {
      client.release();
    }
    await del(org);
    expect(await ids(org)).toEqual(kept.sort());
  });

  it('no early end from a held installation.deleted (R2 D11) or a repository marked removed: those wait for the 180 days', async () => {
    const org = await fx.org();
    const disconnected = fx.installationId();
    await fx.admin.query(
      `INSERT INTO github_held_deliveries (delivery_id, installation_id, event, action, received_at, normalizer_version, facts)
       VALUES (gen_random_uuid(), $1, 'installation', 'deleted', $2::timestamptz, 1, '{}')`, [disconnected, at(20 * DAY)]);
    const connected = fx.installationId();
    await fx.claim(org, connected);
    await fx.admin.query(
      `INSERT INTO pipeline_repositories (organization_id, github_repo_id, installation_id, full_name, access_state, removed_at, last_event_at)
       VALUES ($1, 4242, $2, $3, 'removed', $4::timestamptz, $4::timestamptz)`, [org, connected, PLANTED.repo, at(20 * DAY)]);
    const kept = [await seed(org, disconnected, { age: 179 * DAY, status: 'pending' }), await seed(org, connected, { age: 179 * DAY, event: 'pull_request', action: 'closed', status: 'pending' })];
    await seed(org, disconnected, { age: 181 * DAY, status: 'pending' });
    await seed(org, connected, { age: 181 * DAY, event: 'pull_request', action: 'closed', status: 'pending' });
    expect(await count(org)).toMatchObject({ candidates: 2, unfinishedPastLimit: 2, unfinishedUninstalled: 0, protectedNonTerminal: 2 });
    await del(org);
    expect(await ids(org)).toEqual(kept.sort());
  });

  it('installation.created stays whatever else is true: unfinished, 400 days old, uninstalled (J6)', async () => {
    const org = await fx.org();
    const inst = fx.installationId();
    const kept = [
      await seed(org, inst, { age: 400 * DAY, event: 'installation', action: 'created', status: 'pending' }),
      await seed(org, inst, { age: 400 * DAY, event: 'installation', action: 'created' }),
      await uninstalled(org, inst, 20 * DAY),
    ];
    expect(await count(org)).toEqual({ candidates: 0, unfinishedPastLimit: 0, unfinishedUninstalled: 0, protectedInstaller: 2, protectedNonTerminal: 0 });
    for (let i = 0; i < 3; i += 1) await del(org);
    expect(await ids(org)).toEqual(kept.sort());
  });

  it('dry_run counts (a) and (b) apart and changes nothing; delete, even one row a batch, then removes exactly that, the proof last', async () => {
    const org = await fx.org();
    const inst = fx.installationId();
    for (const age of [200, 190]) await seed(org, inst, { age: age * DAY, status: 'pending' }); // (a) and uninstalled: counted under (a) only
    for (const age of [130, 120, 110]) await seed(org, inst, { age: age * DAY, status: 'pending' }); // (b)
    await uninstalled(org, inst, 100 * DAY); // finished and past 90 days: goes too
    const kept = [await seed(org, fx.installationId(), { age: 130 * DAY, status: 'pending' })];
    const before = await snapshot(org);
    const dry = await cleanupAt([org]);
    expect(dry.lines.filter((l) => / retention (?:org|done)/.test(l))).toEqual([
      `[github-app-events] retention org=${org} mode=dry_run candidates=6 unfinished_180d=2 unfinished_uninstalled=3 deleted=0 batches=0`
        + ' protected_installer=0 protected_non_terminal=1 stopped_early=false',
      `[github-app-events] retention done mode=dry_run cutoff=${CUTOFF.toISOString()} organizations=1 candidates=6 unfinished_180d=2 unfinished_uninstalled=3`
        + ' deleted=0 batches=0 protected_installer=0 protected_non_terminal=1 errors=0 outcome=completed',
    ]);
    expect(await snapshot(org)).toEqual(before);
    const done = await cleanupAt([org], { readRetentionMode: mode('delete'), retentionBatch: 1 });
    expect(done.summary.retention).toMatchObject({ candidates: 6, unfinishedPastLimit: 2, unfinishedUninstalled: 3, deleted: 6, errors: 0 });
    expect(await ids(org)).toEqual(kept);
  });
});

describe('overlap and logs', () => {
  it('a second runner skips while the cleanup lock is held, and deletes nothing', async () => {
    const o = await standardOrg();
    const holder = await fx.admin.connect();
    try {
      // Another test file's run can hold the lock for a moment: wait for it, then hold it ourselves.
      for (let i = 0; ; i += 1) {
        if ((await holder.query('SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS l', [CLEANUP_LOCK_KEY])).rows[0].l === true) break;
        if (i > 50) throw new Error('never got the cleanup lock');
        await new Promise((r) => setTimeout(r, 200));
      }
      const job = new GitHubAppEventsJob({ source: fx.app, listOrganizations: async () => [o.org], log: quiet, now: () => T,
        readRetentionMode: mode('delete') });
      expect(await job.runCleanup()).toEqual({ ran: false, reason: 'lock_held' });
    } finally {
      await holder.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [CLEANUP_LOCK_KEY]);
      holder.release();
    }
    expect(await ids(o.org)).toEqual([...o.eligible, ...o.kept].sort());
  });

  it('log lines carry the organization id and counts only: no login, title, branch, repository name, payload hash, event or delivery id', async () => {
    const org = await fx.org();
    const inst = fx.installationId();
    const prFacts = {
      kind: 'pull_request', number: 7, title: PLANTED.title, head_ref: PLANTED.branch, base_ref: 'main', user: { id: 2, login: PLANTED.login },
      sender: { id: 2, login: PLANTED.login }, repository: { id: 4242, full_name: PLANTED.repo },
    };
    const rows = [
      await seed(org, inst, { age: 200 * DAY, event: 'pull_request', action: 'closed', facts: prFacts }),
      await seed(org, inst, { age: 200 * DAY, event: 'installation', action: 'created', facts: { sender: { id: 2, login: PLANTED.login } } }),
      await seed(org, inst, { age: 200 * DAY, event: 'pull_request', action: 'closed', status: 'pending', facts: prFacts }),
    ];
    const deliveries = (await fx.admin.query('SELECT delivery_id::text AS d FROM pipeline_events WHERE organization_id = $1', [org])).rows.map((r) => r.d);
    const all: string[] = [];
    for (const m of ['dry_run', 'delete', 'off'] as const) all.push(...(await cleanupAt([org], { readRetentionMode: mode(m) })).lines);
    all.push(...(await cleanupAt([org], { readRetentionMode: () => readGitHubAppRetentionMode({ [GITHUB_APP_RETENTION_MODE_ENV]: 'planted-mode-value' }) })).lines);
    const text = all.join('\n');
    for (const planted of [...Object.values(PLANTED), ...rows, ...deliveries, 'planted-mode-value', 'facts', 'SELECT', 'pipeline_events']) {
      expect(text).not.toContain(planted);
    }
    const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
    const retentionLines = all.filter((l) => / retention /.test(l));
    expect(retentionLines.length).toBeGreaterThanOrEqual(6);
    for (const line of retentionLines) {
      expect(line).toMatch(new RegExp(
        `^\\[github-app-events\\] retention (?:org=${UUID} mode=(?:dry_run|delete) candidates=\\d+ unfinished_180d=\\d+ unfinished_uninstalled=\\d+ deleted=\\d+ batches=\\d+ protected_installer=\\d+ protected_non_terminal=\\d+ stopped_early=(?:true|false)`
        + '|done mode=(?:dry_run|delete) cutoff=\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d\\.\\d{3}Z organizations=\\d+ candidates=\\d+ unfinished_180d=\\d+ unfinished_uninstalled=\\d+ deleted=\\d+ batches=\\d+ protected_installer=\\d+ protected_non_terminal=\\d+ errors=\\d+ outcome=(?:completed|stopped)(?:_with_errors)?'
        + '|off: nothing selected, nothing removed'
        + '|warning: GITHUB_APP_RETENTION_MODE is not off, dry_run or delete; running as dry_run)$'));
    }
  });
});
