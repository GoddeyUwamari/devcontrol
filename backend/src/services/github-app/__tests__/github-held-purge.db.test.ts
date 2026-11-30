/**
 * R2: the held-delivery purge and its dry run, as the application role.
 *
 * github_purge_held_deliveries(cutoff, limit) removes rows of EVERY
 * installation, so each committed purge here uses a cutoff in 2001, where
 * only this file's rows live (received_at set by hand), and each purge with
 * a cutoff near the present runs in a transaction that is rolled back.
 * Scratch/CI databases only (founder ruling D10): the purge is never called
 * on production, not even in a rolled-back probe.
 */
import { PoolClient } from 'pg';
import { createFixtures } from './fixtures/db';

jest.setTimeout(30_000);

const fx = createFixtures('r2-purge');
const ERA = '2001-06-01T00:00:00Z';
const INSTALLER = 8125;

interface Row { event?: string; action?: string; at: string; occurred?: string | null; delivery?: string }

/** A held delivery received at `at` (SQL timestamptz expression with $1 free). Returns its delivery id. */
async function hold(inst: number, row: Row): Promise<string> {
  const { rows } = await fx.admin.query(
    `INSERT INTO github_held_deliveries (delivery_id, installation_id, event, action, occurred_at, received_at, normalizer_version, facts)
     VALUES (COALESCE($1::uuid, gen_random_uuid()), $2, $3, $4, $5::timestamptz, ${row.at}, 1, jsonb_build_object('sender', jsonb_build_object('id', ${INSTALLER})))
     RETURNING delivery_id::text AS id`,
    [row.delivery ?? null, inst, row.event ?? 'workflow_job', row.action ?? 'completed', row.occurred ?? null]);
  return rows[0].id;
}
const era = (offset: string) => `'${ERA}'::timestamptz ${offset}`;
/** The rows of an installation, with xmin so an untouched row is provably untouched. */
const state = async (inst: number) => (await fx.admin.query(
  'SELECT delivery_id::text AS id, xmin::text AS x FROM github_held_deliveries WHERE installation_id = $1 ORDER BY 1', [inst])).rows as Array<{ id: string; x: string }>;
const ids = async (inst: number) => (await state(inst)).map((r) => r.id);
/** A committed purge, with the caller's bounds (R2b): one that would wait on a row lock fails instead of hanging. */
async function purge(cutoff: string = ERA, limit = 5000): Promise<number> {
  const c = await fx.app.connect();
  try {
    await c.query('BEGIN');
    await c.query(`SET LOCAL lock_timeout = '5s'`);
    const { rows } = await c.query('SELECT github_purge_held_deliveries($1::timestamptz, $2::int) AS n', [cutoff, limit]);
    await c.query('COMMIT');
    return rows[0].n as number;
  } finally {
    await c.query('ROLLBACK').catch(() => undefined);
    c.release();
  }
}
const count = async (cutoff: string = ERA) => {
  const { rows } = await fx.app.query('SELECT candidates::int AS candidates, protected_installer::int AS protected FROM github_count_purgeable_held_deliveries($1::timestamptz)', [cutoff]);
  return rows[0] as { candidates: number; protected: number };
};
/** Runs `fn` as devcontrol in a transaction that is always rolled back. */
async function rolledBack<T>(fn: (c: PoolClient) => Promise<T>): Promise<T> {
  const c = await fx.app.connect();
  try {
    await c.query('BEGIN');
    return await fn(c);
  } finally {
    await c.query('ROLLBACK').catch(() => undefined);
    c.release();
  }
}
const codeOf = (p: Promise<unknown>): Promise<string> => p.then(() => 'allowed', (e: { code?: string }) => e.code ?? 'none');

afterEach(async () => {
  // Nothing of this file's era is left for the next test.
  await fx.admin.query(`DELETE FROM github_held_deliveries WHERE received_at < '2002-01-01'`);
});
afterAll(() => fx.close());

describe('the boundary: strictly older than the cutoff, by receipt time', () => {
  it('one microsecond decides; the 192 h arithmetic: 167, 168, 191 h and exactly 192 h are kept, older goes', async () => {
    const inst = fx.installationId();
    // ERA plays "run start minus 192 h": ages are measured from ERA + 192 h.
    const age = (hours: number) => `'${ERA}'::timestamptz + make_interval(hours => ${192 - hours})`;
    const kept = [
      await hold(inst, { at: age(167) }), await hold(inst, { at: age(168) }), await hold(inst, { at: age(191) }),
      await hold(inst, { at: age(192) }), await hold(inst, { at: era("+ interval '1 microsecond'") }),
    ];
    await hold(inst, { at: era("- interval '1 microsecond'") });
    await hold(inst, { at: age(193) });
    await hold(inst, { at: age(5000) });
    expect(await count()).toEqual({ candidates: 3, protected: 0 });
    expect(await purge()).toBe(3);
    expect(await ids(inst)).toEqual([...kept].sort());
    expect(await purge()).toBe(0);
  });

  it('occurred_at (GitHub\'s time) never decides, either way', async () => {
    const inst = fx.installationId();
    const recent = await hold(inst, { at: era("+ interval '1 day'"), occurred: '1999-01-01T00:00:00Z' });
    await hold(inst, { at: era("- interval '1 day'"), occurred: '2025-01-01T00:00:00Z' });
    await hold(inst, { at: era("- interval '1 day'"), occurred: null });
    expect(await purge()).toBe(2);
    expect(await ids(inst)).toEqual([recent]);
  });

  it('the session TimeZone does not move it, across a daylight-saving change', async () => {
    // US clocks change at 2001-04-01T07:00:00Z.
    const cutoff = '2001-04-01T12:00:00Z';
    const inst = fx.installationId();
    const kept = await hold(inst, { at: `'${cutoff}'::timestamptz` });
    await hold(inst, { at: `'${cutoff}'::timestamptz - interval '1 microsecond'` });
    for (const zone of ['America/New_York', 'Australia/Lord_Howe', 'UTC']) {
      await rolledBack(async (c) => {
        await c.query(`SET LOCAL TimeZone = '${zone}'`);
        expect((await c.query('SELECT github_purge_held_deliveries($1::timestamptz, 10) AS n', [cutoff])).rows[0].n).toBe(1);
        // The 168 h ceiling is hours, whatever the zone.
        expect(await codeOf(c.query(`SELECT github_count_purgeable_held_deliveries(now() - interval '168 hours')`))).toBe('allowed');
        expect(await codeOf(c.query(`SELECT github_count_purgeable_held_deliveries(now() - interval '168 hours' + interval '1 microsecond')`))).toBe('22023');
      });
    }
    expect(await ids(inst)).toContain(kept);
  });

  it('the passed cutoff decides, not the clock: with a 400 h cutoff a 200 h row and a 399 h row stay, a 401 h row goes', async () => {
    const inst = fx.installationId();
    const at = (h: number) => `now() - make_interval(hours => ${h})`;
    const [young, mid, old] = [await hold(inst, { at: at(200) }), await hold(inst, { at: at(399) }), await hold(inst, { at: at(401) })];
    await rolledBack(async (c) => {
      const cutoff = `now() - interval '400 hours'`;
      const before = (await c.query(`SELECT candidates::int AS n FROM github_count_purgeable_held_deliveries(${cutoff})`)).rows[0].n;
      const limit = Number(before) + 50;
      expect((await c.query(`SELECT github_purge_held_deliveries(${cutoff}, $1) AS n`, [limit])).rows[0].n).toBe(before);
      await c.query('RESET ROLE');
      await c.query(`SET LOCAL ROLE postgres`);
      const left = (await c.query('SELECT delivery_id::text AS id FROM github_held_deliveries WHERE installation_id = $1 ORDER BY received_at', [inst])).rows.map((r) => r.id);
      expect(left).toEqual([mid, young]);
      expect(left).not.toContain(old);
    });
    expect(await ids(inst)).toEqual([young, mid, old].sort());
  });
});

describe('installation.created is never removed', () => {
  it('kept over repeated purges, counted as protected, and github_installer_of still answers; every other event goes', async () => {
    const inst = fx.installationId();
    const created = await hold(inst, { event: 'installation', action: 'created', at: era("- interval '400 days'") });
    const others: Array<[string, string]> = [['installation', 'suspend'], ['installation', 'unsuspend'], ['installation', 'deleted'],
      ['installation', 'new_permissions_accepted'], ['installation_repositories', 'removed'], ['installation_repositories', 'added'],
      ['workflow_job', 'completed'], ['workflow_run', 'completed'], ['pull_request', 'closed'], ['deployment', 'created'], ['deployment_status', 'created']];
    for (const [event, action] of others) await hold(inst, { event, action, at: era("- interval '400 days'") });
    expect(await count()).toEqual({ candidates: others.length, protected: 1 });
    expect(await purge()).toBe(others.length);
    for (let i = 0; i < 3; i += 1) expect(await purge()).toBe(0);
    expect(await ids(inst)).toEqual([created]);
    expect((await fx.app.query('SELECT github_installer_of($1::bigint)::text AS i', [inst])).rows[0].i).toBe(String(INSTALLER));
  });
});

describe('bounded per call', () => {
  it('at most `limit` rows a call, oldest first, with tied receipt times: 3, 3, 1, 0', async () => {
    const inst = fx.installationId();
    for (let i = 0; i < 7; i += 1) await hold(inst, { at: era("- interval '1 day'") });
    const sizes: number[] = [];
    for (let i = 0; i < 4; i += 1) sizes.push(await purge(ERA, 3));
    expect(sizes).toEqual([3, 3, 1, 0]);
  });

  it('the oldest go first; tied rows go by delivery id', async () => {
    const inst = fx.installationId();
    const d = (n: number) => `00000000-0000-4000-9000-${String(n).padStart(12, '0')}`;
    for (const n of [4, 2, 3]) await hold(inst, { at: era("- interval '1 day'"), delivery: d(n) });
    await hold(inst, { at: era("- interval '2 days'"), delivery: d(9) });
    expect(await purge(ERA, 2)).toBe(2);
    expect(await ids(inst)).toEqual([d(3), d(4)]);
  });

  it.each([['NULL', null], ['0', 0], ['-1', -1], ['5001', 5001], ['2147483647', 2147483647]])('limit %s is refused and removes nothing', async (_l, limit) => {
    const inst = fx.installationId();
    await hold(inst, { at: era("- interval '1 day'") });
    const before = await state(inst);
    expect(await codeOf(fx.app.query('SELECT github_purge_held_deliveries($1::timestamptz, $2::int)', [ERA, limit]))).toBe('22023');
    expect(await state(inst)).toEqual(before);
  });

  it('1 and 5000 are the accepted ends', async () => {
    expect(await purge(ERA, 1)).toBe(0);
    expect(await purge(ERA, 5000)).toBe(0);
  });
});

describe('the cutoff refusal (D2): nothing newer than 168 hours ago, decided before any row is read', () => {
  const BAD: Array<[string, string]> = [
    ['NULL', 'NULL::timestamptz'], ['infinity', `'infinity'::timestamptz`], ['-infinity', `'-infinity'::timestamptz`], ['now', 'now()'],
    ['tomorrow', `now() + interval '1 day'`], ['167 h ago', `now() - interval '167 hours'`],
    ['168 h ago plus 1 microsecond', `now() - interval '168 hours' + interval '1 microsecond'`],
  ];

  it.each(BAD)('%s is refused by the purge and by the dry run; rows untouched', async (_l, cutoff) => {
    const inst = fx.installationId();
    await hold(inst, { at: era("- interval '1 day'") });
    await hold(inst, { at: 'now()' });
    const before = await state(inst);
    expect(await codeOf(fx.app.query(`SELECT github_purge_held_deliveries(${cutoff}, 10)`))).toBe('22023');
    expect(await codeOf(fx.app.query(`SELECT * FROM github_count_purgeable_held_deliveries(${cutoff})`))).toBe('22023');
    expect(await state(inst)).toEqual(before);
  });

  it('exactly 168 hours and 192 hours ago are accepted', async () => {
    for (const hours of [168, 192]) {
      await rolledBack(async (c) => {
        expect(await codeOf(c.query(`SELECT github_purge_held_deliveries(now() - interval '${hours} hours', 1)`))).toBe('allowed');
        expect(await codeOf(c.query(`SELECT * FROM github_count_purgeable_held_deliveries(now() - interval '${hours} hours')`))).toBe('allowed');
      });
    }
  });

  it('a refused call reads no row: it answers 22023 while the table is exclusively locked', async () => {
    const locker = await fx.admin.connect();
    try {
      await locker.query('BEGIN');
      await locker.query('LOCK TABLE github_held_deliveries IN ACCESS EXCLUSIVE MODE');
      const attempt = (text: string) => rolledBack(async (c) => {
        await c.query(`SET LOCAL lock_timeout = '300ms'`);
        return codeOf(c.query(text));
      });
      expect(await attempt('SELECT github_purge_held_deliveries(now(), 10)')).toBe('22023');
      expect(await attempt(`SELECT github_purge_held_deliveries('${ERA}', NULL)`)).toBe('22023');
      expect(await attempt('SELECT * FROM github_count_purgeable_held_deliveries(now())')).toBe('22023');
      // Not vacuous: an accepted call does need the table.
      expect(await attempt(`SELECT github_purge_held_deliveries('${ERA}', 10)`)).toBe('55P03');
    } finally {
      await locker.query('ROLLBACK');
      locker.release();
    }
  });
});

describe('the dry run changes nothing', () => {
  it('counts exactly what the purge then removes; rows keep their xmin; repeated', async () => {
    const inst = fx.installationId();
    for (let i = 0; i < 4; i += 1) await hold(inst, { at: era(`- make_interval(hours => ${i + 1})`) });
    await hold(inst, { at: era('') });
    await hold(inst, { event: 'installation', action: 'created', at: era("- interval '9 days'") });
    const before = await state(inst);
    for (let i = 0; i < 3; i += 1) expect(await count()).toEqual({ candidates: 4, protected: 1 });
    expect(await state(inst)).toEqual(before);
    expect(await purge()).toBe(4);
    expect(await count()).toEqual({ candidates: 0, protected: 1 });
  });

  it('it works in a READ ONLY transaction; the purge cannot', async () => {
    await hold(fx.installationId(), { at: era("- interval '1 day'") });
    await rolledBack(async (c) => {
      await c.query('SET TRANSACTION READ ONLY');
      expect((await c.query('SELECT candidates::int AS n FROM github_count_purgeable_held_deliveries($1::timestamptz)', [ERA])).rows[0].n).toBe(1);
      expect(await codeOf(c.query('SELECT github_purge_held_deliveries($1::timestamptz, 1)', [ERA]))).toBe('25006');
    });
    expect(await purge()).toBe(1);
  });

  it('it is STABLE (Postgres blocks direct writes in it) and has no setting but search_path', async () => {
    const { rows } = await fx.admin.query(`SELECT provolatile::text AS v, proconfig FROM pg_proc WHERE oid = 'github_count_purgeable_held_deliveries(timestamptz)'::regprocedure`);
    expect(rows).toEqual([{ v: 's', proconfig: ['search_path=pg_catalog, pg_temp'] }]);
  });

  it('run for real, counted or refused, it calls no other function (Postgres\'s own call counters)', async () => {
    await hold(fx.installationId(), { at: era("- interval '1 day'") });
    const c = await fx.admin.connect();
    try {
      await c.query('BEGIN');
      await c.query(`SET LOCAL track_functions = 'all'`);
      const called = async () => (await c.query(`SELECT funcid::regprocedure::text AS f, calls::int AS n FROM pg_stat_xact_user_functions ORDER BY 1`)).rows;
      expect(await called()).toEqual([]);
      expect((await c.query('SELECT candidates::int AS n FROM github_count_purgeable_held_deliveries($1::timestamptz)', [ERA])).rows[0].n).toBe(1);
      expect(await called()).toEqual([{ f: 'github_count_purgeable_held_deliveries(timestamp with time zone)', n: 1 }]);
      await c.query('SAVEPOINT s');
      expect(await codeOf(c.query('SELECT github_count_purgeable_held_deliveries(now())'))).toBe('22023');
      await c.query('ROLLBACK TO SAVEPOINT s');
      expect((await called()).map((r) => r.f)).toEqual(['github_count_purgeable_held_deliveries(timestamp with time zone)']);
      // Not vacuous: a nested call is seen.
      await c.query(`CREATE FUNCTION pg_temp.planted_inner() RETURNS int LANGUAGE plpgsql AS 'BEGIN RETURN 1; END'`);
      await c.query(`CREATE FUNCTION pg_temp.planted_outer() RETURNS int LANGUAGE plpgsql STABLE AS 'BEGIN RETURN pg_temp.planted_inner(); END'`);
      await c.query('SELECT pg_temp.planted_outer()');
      expect(await called()).toHaveLength(3);
    } finally {
      await c.query('ROLLBACK');
      c.release();
    }
  });

  it('the caller\'s transaction still writes after it, counted or refused', async () => {
    await hold(fx.installationId(), { at: era("- interval '1 day'") });
    await rolledBack(async (c) => {
      expect((await c.query('SELECT candidates::int AS n FROM github_count_purgeable_held_deliveries($1::timestamptz)', [ERA])).rows[0].n).toBe(1);
      await c.query('SAVEPOINT s');
      expect(await codeOf(c.query('SELECT github_count_purgeable_held_deliveries(now())'))).toBe('22023');
      await c.query('ROLLBACK TO SAVEPOINT s');
      expect((await c.query('SELECT github_purge_held_deliveries($1::timestamptz, 1) AS n', [ERA])).rows[0].n).toBe(1);
    });
  });
});

describe('a claim releasing the same rows', () => {
  it('the purge skips rows another transaction holds, without waiting', async () => {
    const inst = fx.installationId();
    const held = [await hold(inst, { at: era("- interval '2 days'") }), await hold(inst, { at: era("- interval '1 day'") })];
    const other = await fx.admin.connect();
    try {
      await other.query('BEGIN');
      await other.query('SELECT 1 FROM github_held_deliveries WHERE delivery_id = $1 FOR UPDATE', [held[0]]);
      const n = await rolledBack(async (c) => {
        await c.query(`SET LOCAL lock_timeout = '2s'`);
        const r = (await c.query('SELECT github_purge_held_deliveries($1::timestamptz, 10) AS n', [ERA])).rows[0].n;
        await c.query('COMMIT');
        return r;
      });
      expect(n).toBe(1);
    } finally {
      await other.query('ROLLBACK');
      other.release();
    }
    expect(await ids(inst)).toEqual([held[0]]);
  });

  it('release first: its rows reach the organization, none is lost; purge first: the release takes what is left', async () => {
    const org = await fx.org();
    const inst = fx.installationId();
    await fx.claim(org, inst);
    const release = (c: PoolClient) => c.query('SELECT github_release_held_deliveries($1::bigint) AS n', [inst]);
    const stored = async () => (await fx.admin.query('SELECT delivery_id::text AS id FROM pipeline_events WHERE organization_id = $1 ORDER BY 1', [org])).rows.map((r) => r.id);
    // Every open transaction ends in the finally: a failed expectation must not leave one holding rows the cleanup needs.
    const open: PoolClient[] = [];
    const begin = async (tagged: boolean) => {
      const c = await fx.app.connect();
      open.push(c);
      if (tagged) await c.query(`SELECT set_config('app.current_organization_id', $1, false)`, [org]);
      await c.query('BEGIN');
      await c.query(`SET LOCAL lock_timeout = '5s'`);
      return c;
    };
    try {
      const first = [await hold(inst, { at: era("- interval '2 days'") }), await hold(inst, { at: era("- interval '1 day'") })];
      const a = await begin(true);
      expect((await release(a)).rows[0].n).toBe(2);
      expect(await purge()).toBe(0);
      await a.query('COMMIT');
      expect(await stored()).toEqual([...first].sort());

      const old = await hold(inst, { at: era("- interval '3 days'") });
      const fresh = await hold(inst, { at: era("+ interval '1 day'") });
      const p = await begin(false);
      expect((await p.query('SELECT github_purge_held_deliveries($1::timestamptz, 10) AS n', [ERA])).rows[0].n).toBe(1);
      const b = await begin(true);
      const waiting = release(b);
      await new Promise((r) => setTimeout(r, 300));
      await p.query('COMMIT');
      expect((await waiting).rows[0].n).toBe(1);
      await b.query('COMMIT');
      expect(await stored()).toEqual([...first, fresh].sort());
      expect(await stored()).not.toContain(old);
      expect(await ids(inst)).toEqual([]);
    } finally {
      // In order: ending the purge's transaction lets a waiting release finish before its own ROLLBACK.
      for (const c of open) {
        await c.query('ROLLBACK').catch(() => undefined);
        c.release();
      }
    }
  });

  it('only github_held_deliveries: events, claims and mappings are byte-identical after a purge', async () => {
    const org = await fx.org();
    const inst = fx.installationId();
    await fx.claim(org, inst);
    await fx.admin.query(
      `INSERT INTO pipeline_events (delivery_id, organization_id, installation_id, event, action, received_at, normalizer_version, facts)
       VALUES (gen_random_uuid(), $1, $2, 'workflow_job', 'completed', '2000-01-01', 1, '{}')`, [org, inst]);
    await fx.admin.query(`INSERT INTO pipeline_repositories (organization_id, github_repo_id, installation_id, full_name) VALUES ($1, 77, $2, 'acme/x')`, [org, inst]);
    await hold(fx.installationId(), { at: era("- interval '1 day'") });
    const snapshot = async () => {
      const out: unknown[] = [];
      for (const t of ['pipeline_events', 'github_installations', 'pipeline_repositories', 'github_install_states']) {
        out.push((await fx.admin.query(`SELECT t.xmin::text AS x, to_jsonb(t) AS r FROM ${t} t WHERE organization_id = $1 ORDER BY 2::text`, [org])).rows);
      }
      return out;
    };
    const before = await snapshot();
    expect(await purge()).toBe(1);
    expect(await snapshot()).toEqual(before);
  });
});

describe('privileges', () => {
  it('devcontrol calls the functions but cannot touch the table; PUBLIC cannot execute; the old signature is gone', async () => {
    expect(await codeOf(fx.app.query('SELECT 1 FROM github_held_deliveries'))).toBe('42501');
    expect(await codeOf(fx.app.query('DELETE FROM github_held_deliveries'))).toBe('42501');
    expect(await codeOf(fx.app.query('SELECT github_purge_held_deliveries()'))).toBe('42883');
    expect(await codeOf(fx.app.query('SELECT github_purge_held_deliveries($1::timestamptz)', [ERA]))).toBe('42883');
    const { rows } = await fx.admin.query(
      `SELECT has_function_privilege('public', f, 'EXECUTE') AS pub, has_function_privilege('devcontrol', f, 'EXECUTE') AS app
         FROM unnest(ARRAY['github_purge_held_deliveries(timestamptz,integer)', 'github_count_purgeable_held_deliveries(timestamptz)']) f`);
    expect(rows).toEqual([{ pub: false, app: true }, { pub: false, app: true }]);
  });
});
