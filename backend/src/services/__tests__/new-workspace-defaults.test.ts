/**
 * Multi-region default-on PR-2: new-workspace defaults, seeded inside the workspace's own
 * creation transaction (review-logs/multi-region/pr2-signup-seed-inventory.md §8; founder
 * rulings FD-A…FD-J).
 *
 * Live Postgres, the real AuthService.register and OrganizationService.createOrganization, and
 * the merged seed function public.seed_new_org_feature_flags (admin migration 202612091200, as
 * the CI bootstrap applies it). This file is on jest.serial-files.js: it commits changes to the
 * one platform-wide switch row that every multi-region reader reads. It restores the row
 * exactly in afterEach and afterAll.
 *
 * FD-G evidence: every promise-form checkout of the app pool is wrapped in a probe. Before each
 * statement the probe reads, on the same connection, the tenant tag
 * (app.current_organization_id) the statement is about to run under. The statement log then
 * shows which statements ran as the new workspace (exactly: the seed call and the restore).
 *
 * Fix round 1 (FR-1): the FD-G cases above run on app-pool connections an earlier statement has
 * already left at ''. The "fresh connection" cases run the creation on a brand-new connection
 * whose tag was never set (NULL, the state of every new or recycled pool connection), and pin
 * that a transaction-local tag the helper finds is restored transaction-locally.
 *
 * Grant-dependent cases run the helper under SET LOCAL ROLE devcontrol inside a rolled-back
 * transaction. CI's pool connects as postgres.
 */
import { Pool, PoolClient } from 'pg';
import { pool, requestContext } from '../../config/database';
import { authService } from '../auth.service';
import { organizationService } from '../organization.service';
import { emailService } from '../email.service';
import { seedNewWorkspaceDefaults, TenantTagNotRestoredError } from '../../repositories/new-workspace-defaults.repository';
import { resolveMultiRegionDiscovery } from '../../repositories/multi-region-switch.repository';

jest.setTimeout(30000);

const DB_CONFIG = {
  host: process.env.DB_HOST || 'localhost',
  port: parseInt(process.env.DB_PORT || '5432', 10),
  database: process.env.DB_NAME || 'platform_portal',
  user: process.env.DB_USER || 'postgres',
  password: process.env.DB_PASSWORD || 'postgres',
};
const admin = new Pool(DB_CONFIG);
// Pools that hand out brand-new connections (FR-1); ended in afterAll.
const freshPools: Pool[] = [];

const FLAG = 'multi_region_discovery';
const SEED_FN = 'seed_new_org_feature_flags';
const PASSWORD = 'pr2-correct-horse-battery';
// A patterned id for "another workspace's tag already on the connection".
const OTHER_TAG = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

const createdOrgIds: string[] = [];
const createdUserIds: string[] = [];
let switchSnapshot: Record<string, unknown> | null = null;

let counter = 0;
function unique(label: string): string {
  counter += 1;
  return `pr2nwd-${label}-${process.pid}-${Date.now().toString(36)}-${counter}`;
}

// ─── platform switch ──────────────────────────────────────────────────────────

async function setSwitch(globalEnabled: boolean, newOrgDefault: boolean): Promise<void> {
  const { rowCount } = await admin.query(
    `UPDATE platform_feature_switches SET global_enabled = $1, new_org_default = $2 WHERE flag = $3`,
    [globalEnabled, newOrgDefault, FLAG]
  );
  expect(rowCount).toBe(1);
}

async function deleteSwitchRow(): Promise<void> {
  await admin.query(`DELETE FROM platform_feature_switches WHERE flag = $1`, [FLAG]);
}

async function restoreSwitch(): Promise<void> {
  const s = switchSnapshot!;
  await admin.query(
    `INSERT INTO platform_feature_switches (flag, global_enabled, new_org_default, set_by, set_at, note)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (flag) DO UPDATE SET global_enabled = EXCLUDED.global_enabled, new_org_default = EXCLUDED.new_org_default,
       set_by = EXCLUDED.set_by, set_at = EXCLUDED.set_at, note = EXCLUDED.note`,
    [s.flag, s.global_enabled, s.new_org_default, s.set_by, s.set_at, s.note]
  );
}

// ─── reads (admin connection, never the app pool) ─────────────────────────────

async function flagRow(orgId: string) {
  const { rows } = await admin.query(
    `SELECT enabled, set_by, note, set_at FROM organization_feature_flags WHERE organization_id = $1 AND flag = $2`,
    [orgId, FLAG]
  );
  return rows[0] ?? null;
}

const SEEDED_ROW = { enabled: true, set_by: 'signup_default', note: 'Default for new workspaces' };

async function seededRowCount(sinceIso: string): Promise<number> {
  const { rows } = await admin.query(
    `SELECT count(*)::int AS n FROM organization_feature_flags WHERE flag = $1 AND set_by = 'signup_default' AND set_at >= $2`,
    [FLAG, sinceIso]
  );
  return rows[0].n;
}

/** Every flag row of workspaces this file did not create. */
async function foreignFingerprint(): Promise<string> {
  const { rows } = await admin.query(
    `SELECT count(*)::int AS n,
            md5(coalesce(string_agg(organization_id::text || ':' || flag || ':' || enabled::text || ':' || set_at::text, ','
                ORDER BY organization_id, flag), '')) AS h
       FROM organization_feature_flags WHERE NOT (organization_id = ANY($1::uuid[]))`,
    [createdOrgIds]
  );
  return `${rows[0].n}:${rows[0].h}`;
}

// ─── creation through the real services ───────────────────────────────────────

async function register(label: string, email = `${unique(label)}@example.test`) {
  const result = await authService.register({ email, password: PASSWORD, fullName: unique(`${label}-owner`) });
  createdOrgIds.push(result.organization.id);
  createdUserIds.push(result.user.id);
  return { result, orgId: result.organization.id as string, userId: result.user.id as string, email };
}

async function createOrg(createdBy: string, label: string) {
  const slug = unique(label);
  const org = await organizationService.createOrganization({ name: slug, slug, displayName: slug, createdBy });
  createdOrgIds.push(org.id);
  return org;
}

/** createOrganization the way the route runs it: inside a request whose connection is tagged `tag`. */
async function createOrgInRequestTaggedAs(tag: string, createdBy: string, label: string) {
  const requestClient = await (rawConnect() as Promise<PoolClient>);
  try {
    await requestClient.query("SELECT set_config('app.current_organization_id', $1, false)", [tag]);
    return await requestContext.run(requestClient, () => createOrg(createdBy, label));
  } finally {
    requestClient.release();
  }
}

// ─── the probe (FD-G) ─────────────────────────────────────────────────────────

type Entry = { sql: string; params: unknown[]; tagBefore: string | null | 'ABORTED' | 'SKIPPED' };
type ProbeOptions = { failSeed?: boolean; failCommit?: boolean; freshConnections?: boolean };

const rawConnect = pool.connect.bind(pool) as () => Promise<PoolClient>;
const PROBE_SQL = "SELECT current_setting('app.current_organization_id', true) AS tag";

function textOf(arg: unknown): string {
  if (typeof arg === 'string') return arg;
  const text = (arg as { text?: unknown } | null)?.text;
  return typeof text === 'string' ? text : '';
}

function probing(client: PoolClient, log: Entry[], options: ProbeOptions): PoolClient {
  const realQuery = (...args: unknown[]) => (client.query as unknown as (...a: unknown[]) => Promise<any>).apply(client, args);
  const query = async (...args: unknown[]) => {
    let sql = textOf(args[0]);
    const params = Array.isArray(args[1]) ? (args[1] as unknown[]) : [];
    let tagBefore: Entry['tagBefore'];
    if (/^\s*ROLLBACK/i.test(sql)) {
      tagBefore = 'SKIPPED';
    } else {
      try {
        tagBefore = (await realQuery(PROBE_SQL)).rows[0].tag ?? null;
      } catch {
        tagBefore = 'ABORTED';
      }
    }
    log.push({ sql, params, tagBefore });
    if (options.failCommit && /^\s*COMMIT\s*$/i.test(sql)) throw new Error('forced COMMIT failure (test)');
    if (options.failSeed && sql.includes(SEED_FN)) {
      // A real database error inside the seed statement: it aborts the transaction (22012).
      sql = 'SELECT ($1::uuid IS NOT NULL AND 1 / 0 = 1) AS seeded';
      return realQuery(sql, params);
    }
    return realQuery(...args);
  };
  return new Proxy(client, {
    get(target, prop) {
      if (prop === 'query') return query;
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

/**
 * Wraps every promise-form checkout; callback-form checkouts (Pool.query) pass through. With
 * freshConnections, each promise-form checkout is a brand-new connection whose tenant tag was
 * never set (a pool with maxUses 1: every checkout opens a new backend, closed on release).
 */
function probeConnections(options: ProbeOptions = {}): Entry[][] {
  const logs: Entry[][] = [];
  const fresh = options.freshConnections ? freshPool({ maxUses: 1 }) : null;
  jest.spyOn(pool, 'connect').mockImplementation(((...args: unknown[]) => {
    if (args.length > 0) return (rawConnect as unknown as (...a: unknown[]) => unknown)(...args);
    return (fresh ? fresh.connect() : rawConnect()).then((client) => {
      const log: Entry[] = [];
      logs.push(log);
      return probing(client, log, options);
    });
  }) as any);
  return logs;
}

function freshPool(options: { max?: number; maxUses?: number }): Pool {
  const p = new Pool({ ...DB_CONFIG, ...options });
  freshPools.push(p);
  return p;
}

/** The one checkout that ran the seed: the creation transaction's own connection. */
function creationLog(logs: Entry[][]): Entry[] {
  const withSeed = logs.filter((log) => log.some((e) => e.sql.includes(SEED_FN)));
  expect(withSeed).toHaveLength(1);
  const log = withSeed[0];
  expect(log[0].sql.trim()).toBe('BEGIN');
  expect(log.some((e) => /INSERT INTO organizations/.test(e.sql))).toBe(true);
  return log;
}

const isSetTag = (e: Entry) => e.sql.includes("set_config('app.current_organization_id'");
const restored = (actual: unknown, previous: string | null) => actual === previous || (previous === null && actual === '');

/** FD-G: the statement order and the tag each statement ran under, on the creation connection. */
function assertTagDiscipline(log: Entry[], newId: string, path: 'success' | 'failure') {
  const savepoint = log.findIndex((e) => /^SAVEPOINT new_workspace_defaults$/.test(e.sql));
  const seed = log.findIndex((e) => e.sql.includes(SEED_FN) || e.sql.includes('1 / 0'));
  const release = log.findIndex((e) => /^RELEASE SAVEPOINT new_workspace_defaults$/.test(e.sql));
  const commit = log.findIndex((e) => e.sql.trim() === 'COMMIT');
  const membership = log.findIndex((e) => /INSERT INTO organization_memberships/.test(e.sql));
  expect(membership).toBeGreaterThan(-1);
  expect(membership).toBeLessThan(savepoint);
  expect(savepoint).toBeLessThan(seed);
  expect(seed).toBeLessThan(release);
  expect(release).toBeLessThan(commit);
  expect(commit).toBe(log.length - 1);

  // What the tag held before the seed (on these connections: never set, or '').
  const previous = log[savepoint].tagBefore as string | null;
  expect(previous === null || previous === '').toBe(true);

  // The seed call carries the new workspace's id, and so does the tag it ran under.
  expect(log[seed].params).toEqual([newId]);
  expect(log[seed].tagBefore).toBe(newId);
  // The tag is set to the new id inside the savepoint, after the membership insert.
  const setNew = log.findIndex((e) => isSetTag(e) && e.params[0] === newId);
  expect(setNew).toBeGreaterThan(savepoint);
  expect(setNew).toBeLessThan(seed);

  const underNewTag = log.filter((e) => e.tagBefore === newId).map((e) => e.sql);
  if (path === 'success') {
    // The explicit restore runs right after the seed, before RELEASE and before anything else.
    const restore = seed + 1;
    expect(isSetTag(log[restore])).toBe(true);
    expect(log[restore].params).toEqual([previous ?? '']);
    expect(underNewTag).toEqual([log[seed].sql, log[restore].sql]);
  } else {
    // Nothing sets the tag between the failed seed and RELEASE: ROLLBACK TO SAVEPOINT reverted it.
    expect(log[seed + 1].sql).toBe('ROLLBACK TO SAVEPOINT new_workspace_defaults');
    expect(log.slice(seed + 1, release).some(isSetTag)).toBe(false);
    expect(underNewTag).toEqual([log[seed].sql]);
  }
  expect(restored(log[release].tagBefore, previous)).toBe(true);
  expect(restored(log[commit].tagBefore, previous)).toBe(true);
  for (const e of log.slice(seed + (path === 'success' ? 2 : 1))) {
    expect(e.tagBefore).not.toBe(newId);
  }
}

// ─── lifecycle ────────────────────────────────────────────────────────────────

// console.error, captured as text (kept after jest.restoreAllMocks() inside a test).
let errorSpyCalls: string[] = [];

beforeAll(async () => {
  const { rows } = await admin.query(`SELECT * FROM platform_feature_switches WHERE flag = $1`, [FLAG]);
  expect(rows).toHaveLength(1);
  switchSnapshot = rows[0];
});

beforeEach(() => {
  jest.spyOn(emailService, 'sendVerificationEmail').mockResolvedValue(true);
  jest.spyOn(emailService, 'sendInvitationEmail').mockResolvedValue(true);
  errorSpyCalls = [];
  jest.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    errorSpyCalls.push(args.map(String).join(' '));
  });
});

afterEach(async () => {
  jest.restoreAllMocks();
  await restoreSwitch();
});

afterAll(async () => {
  await restoreSwitch();
  const { rows } = await admin.query(`SELECT * FROM platform_feature_switches WHERE flag = $1`, [FLAG]);
  expect(rows).toEqual([switchSnapshot]);
  await admin.query('DELETE FROM organization_feature_flags WHERE organization_id = ANY($1::uuid[])', [createdOrgIds]);
  await admin.query('DELETE FROM organization_memberships WHERE organization_id = ANY($1::uuid[]) OR user_id = ANY($2::uuid[])', [createdOrgIds, createdUserIds]);
  await admin.query('DELETE FROM sessions WHERE user_id = ANY($1::uuid[]) OR organization_id = ANY($2::uuid[])', [createdUserIds, createdOrgIds]);
  await admin.query('DELETE FROM analytics_events WHERE organization_id = ANY($1::uuid[])', [createdOrgIds]);
  await admin.query('DELETE FROM organization_invitations WHERE organization_id = ANY($1::uuid[])', [createdOrgIds]);
  await admin.query('DELETE FROM organizations WHERE id = ANY($1::uuid[])', [createdOrgIds]);
  await admin.query('DELETE FROM users WHERE id = ANY($1::uuid[])', [createdUserIds]);
  await Promise.all(freshPools.map((p) => p.end()));
  await admin.end();
});

const failureLines = (): string[] => errorSpyCalls.filter((l) => l.includes('new_workspace_defaults_failed'));

// ─── T1, T2, T6: both paths × switch states ───────────────────────────────────

describe('both creation paths seed only when the platform default is on (T1, T2, T6)', () => {
  it('T1 default off: signup and a second workspace are created, with no row', async () => {
    await setSwitch(true, false);
    const a = await register('t1');
    const b = await createOrg(a.userId, 't1b');
    expect(await flagRow(a.orgId)).toBeNull();
    expect(await flagRow(b.id)).toBeNull();
    expect(failureLines()).toEqual([]);
  });

  it('T2 default on: signup gets exactly the approved row, and the resolver reads it as on', async () => {
    await setSwitch(true, true);
    const since = (await admin.query('SELECT now() AS t')).rows[0].t.toISOString();
    const a = await register('t2');
    expect(await flagRow(a.orgId)).toMatchObject(SEEDED_ROW);
    expect(await seededRowCount(since)).toBe(1);
    const setting = await resolveMultiRegionDiscovery(admin, a.orgId, 'workspace_default', { logLabel: null });
    expect(setting.effective).toBe(true);
    expect(failureLines()).toEqual([]);
  });

  it('T6 kill: global off blocks seeding on both paths, even with the default on', async () => {
    await setSwitch(false, true);
    const a = await register('t6');
    const b = await createOrg(a.userId, 't6b');
    expect(await flagRow(a.orgId)).toBeNull();
    expect(await flagRow(b.id)).toBeNull();
  });

  it('T6b missing switch row: no seeding on either path', async () => {
    await deleteSwitchRow();
    const a = await register('t6m');
    const b = await createOrg(a.userId, 't6mb');
    expect(await flagRow(a.orgId)).toBeNull();
    expect(await flagRow(b.id)).toBeNull();
  });

  it('FD-C no backfill: a workspace created during a kill stays OFF after the switch is restored', async () => {
    await setSwitch(false, true);
    const killed = await register('fdc-killed');
    const killedSecond = await createOrg(killed.userId, 'fdc-killed-b');
    await setSwitch(true, true);
    const after = await register('fdc-after');
    expect(await flagRow(after.orgId)).toMatchObject(SEEDED_ROW);
    expect(await flagRow(killed.orgId)).toBeNull();
    expect(await flagRow(killedSecond.id)).toBeNull();
  });
});

// ─── T3, T4, T5: D2 and existing workspaces ───────────────────────────────────

describe('D2: a second workspace is new; existing workspaces are untouched (T3, T4, T5)', () => {
  it('T3 the second workspace gets its own row although the request is tagged with the first', async () => {
    await setSwitch(true, true);
    const a = await register('t3');
    const before = await flagRow(a.orgId);
    expect(before).toMatchObject(SEEDED_ROW);
    const b = await createOrgInRequestTaggedAs(a.orgId, a.userId, 't3b');
    expect(await flagRow(b.id)).toMatchObject(SEEDED_ROW);
    expect(await flagRow(a.orgId)).toEqual(before);
  });

  it('T4 independence: a first workspace made while the default was off stays off; the second is seeded', async () => {
    await setSwitch(true, false);
    const a = await register('t4');
    await setSwitch(true, true);
    const b = await createOrgInRequestTaggedAs(a.orgId, a.userId, 't4b');
    expect(await flagRow(a.orgId)).toBeNull();
    expect(await flagRow(b.id)).toMatchObject(SEEDED_ROW);
  });

  it('T5 existing workspaces: neither the owner\'s first workspace nor any other row changes', async () => {
    await setSwitch(true, false);
    const x = await register('t5');
    const fingerprint = await foreignFingerprint();
    await setSwitch(true, true);
    await createOrg(x.userId, 't5y');
    await register('t5z');
    expect(await flagRow(x.orgId)).toBeNull();
    expect(await foreignFingerprint()).toBe(fingerprint);
  });
});

// ─── L8: a creation refused at the owned-workspace cap ────────────────────────

describe('L8: a creation refused at the owned-workspace cap seeds nothing', () => {
  it('default on, three workspaces owned: refused before any insert; no flag row is added', async () => {
    await setSwitch(true, true);
    const a = await register('l8');
    await createOrg(a.userId, 'l8b');
    await createOrg(a.userId, 'l8c');
    const flagRows = async () => (await admin.query('SELECT count(*)::int AS n FROM organization_feature_flags')).rows[0].n;
    const before = await flagRows();
    const logs = probeConnections();
    const slug = unique('l8d');
    await expect(organizationService.createOrganization({ name: slug, slug, displayName: slug, createdBy: a.userId }))
      .rejects.toMatchObject({ statusCode: 409, code: 'WORKSPACE_LIMIT_REACHED' });
    expect(logs.flat().some((e) => /INSERT/i.test(e.sql) || e.sql.includes(SEED_FN))).toBe(false);
    expect(await flagRows()).toBe(before);
  });
});

// ─── FD-G: tag ordering on the creation connection ────────────────────────────

describe('FD-G: the tag is the new workspace only for the seed call, on the transaction\'s own connection', () => {
  it('signup: tag = new id for the seed and the restore only; restored before RELEASE and COMMIT', async () => {
    await setSwitch(true, true);
    const logs = probeConnections();
    const a = await register('fdg-signup');
    const log = creationLog(logs);
    assertTagDiscipline(log, a.orgId, 'success');
    expect(await flagRow(a.orgId)).toMatchObject(SEEDED_ROW);
  });

  it('second workspace: same discipline; the caller\'s request tag is never used and never touched', async () => {
    await setSwitch(true, true);
    const a = await register('fdg-org');
    const logs = probeConnections();
    const b = await createOrgInRequestTaggedAs(a.orgId, a.userId, 'fdg-org-b');
    const log = creationLog(logs);
    assertTagDiscipline(log, b.id, 'success');
    expect(log.some((e) => e.tagBefore === a.orgId)).toBe(false);
    expect(log.some((e) => e.params.includes(a.orgId))).toBe(false);
  });

  it('default off: the same discipline holds and nothing is written', async () => {
    await setSwitch(true, false);
    const logs = probeConnections();
    const a = await register('fdg-off');
    assertTagDiscipline(creationLog(logs), a.orgId, 'success');
    expect(await flagRow(a.orgId)).toBeNull();
  });

  it('T7 rollback: a failure after the seed and before COMMIT leaves nothing, seed row included', async () => {
    await setSwitch(true, true);
    const logs = probeConnections({ failCommit: true });
    const email = `${unique('t7')}@example.test`;
    await expect(authService.register({ email, password: PASSWORD, fullName: unique('t7-owner') })).rejects.toThrow('forced COMMIT failure');
    const log = creationLog(logs);
    const newId = log.find((e) => e.sql.includes(SEED_FN))!.params[0] as string;
    const counts = await admin.query(
      `SELECT (SELECT count(*) FROM organizations WHERE id = $1)::int AS orgs,
              (SELECT count(*) FROM organization_memberships WHERE organization_id = $1)::int AS memberships,
              (SELECT count(*) FROM onboarding_progress WHERE organization_id = $1)::int AS onboarding,
              (SELECT count(*) FROM organization_feature_flags WHERE organization_id = $1)::int AS flags,
              (SELECT count(*) FROM users WHERE email = $2)::int AS users`,
      [newId, email]
    );
    expect(counts.rows[0]).toEqual({ orgs: 0, memberships: 0, onboarding: 0, flags: 0, users: 0 });
  });
});

// ─── FD-A / T11: a seed error never fails creation ────────────────────────────

describe('FD-A: a seed error is contained by the savepoint (T11)', () => {
  it('signup: the seed statement fails in the database; the signup commits, login works, no row, one line', async () => {
    await setSwitch(true, true);
    const logs = probeConnections({ failSeed: true });
    const a = await register('t11');
    const log = creationLog(logs);
    assertTagDiscipline(log, a.orgId, 'failure');
    expect(log[log.length - 1].sql).toBe('COMMIT');
    jest.restoreAllMocks();
    const persisted = await admin.query(
      `SELECT (SELECT count(*) FROM organizations WHERE id = $1)::int AS orgs,
              (SELECT count(*) FROM organization_memberships WHERE organization_id = $1 AND role = 'owner')::int AS owners`,
      [a.orgId]
    );
    expect(persisted.rows[0]).toEqual({ orgs: 1, owners: 1 });
    expect(await flagRow(a.orgId)).toBeNull();
    const login = await authService.login(a.email, PASSWORD);
    expect(login.organization.id).toBe(a.orgId);
    const lines = failureLines();
    // FR-2: the SQLSTATE of the real database error (22012 division_by_zero), never its message.
    expect(lines).toEqual(['[Signup] new_workspace_defaults_failed (22012)']);
    expect(errorSpyCalls.some((l) => l.includes(a.orgId) || l.includes(a.email) || l.includes(a.userId))).toBe(false);
  });

  it('second workspace: the same, with the [Organizations] label', async () => {
    await setSwitch(true, true);
    const a = await register('t11b');
    const logs = probeConnections({ failSeed: true });
    const b = await createOrgInRequestTaggedAs(a.orgId, a.userId, 't11b-second');
    assertTagDiscipline(creationLog(logs), b.id, 'failure');
    jest.restoreAllMocks();
    expect((await admin.query('SELECT count(*)::int AS n FROM organizations WHERE id = $1', [b.id])).rows[0].n).toBe(1);
    expect(await flagRow(b.id)).toBeNull();
    const lines = failureLines();
    expect(lines).toEqual(['[Organizations] new_workspace_defaults_failed (22012)']);
  });
});

// ─── helper level: grants, tags, retries, leaks (T9, T10, T11c, T12) ──────────

async function inRolledBack(fn: (client: PoolClient) => Promise<void>): Promise<void> {
  const client = await admin.connect();
  try {
    await client.query('BEGIN');
    await fn(client);
  } finally {
    await client.query('ROLLBACK').catch(() => undefined);
    client.release();
  }
}

async function insertOrgIn(client: PoolClient): Promise<string> {
  const name = unique('h');
  const { rows } = await client.query(`INSERT INTO organizations (name, slug, display_name) VALUES ($1, $1, $1) RETURNING id`, [name]);
  return rows[0].id;
}

const tagOf = async (client: PoolClient) => (await client.query(PROBE_SQL)).rows[0].tag as string | null;
const flagIn = async (client: PoolClient, orgId: string) =>
  (await client.query(`SELECT enabled, set_by FROM organization_feature_flags WHERE organization_id = $1 AND flag = $2`, [orgId, FLAG])).rows[0] ?? null;

describe('the helper and the function, as the application role (T9, T10, T11c, T12)', () => {
  it('T9c as devcontrol: the helper seeds the new workspace; tagged as A, the function refuses B', async () => {
    await setSwitch(true, true);
    await inRolledBack(async (client) => {
      const a = await insertOrgIn(client);
      const b = await insertOrgIn(client);
      const c = await insertOrgIn(client);
      await client.query('SET LOCAL ROLE devcontrol');
      expect(await seedNewWorkspaceDefaults(client, b, '[Signup]')).toBe('seeded');
      await client.query("SELECT set_config('app.current_organization_id', $1, true)", [a]);
      const refused = await client.query(`SELECT public.${SEED_FN}($1::uuid) AS seeded`, [c]);
      expect(refused.rows[0].seeded).toBe(false);
      await client.query('RESET ROLE');
      expect(await flagIn(client, b)).toEqual({ enabled: true, set_by: 'signup_default' });
      expect(await flagIn(client, c)).toBeNull();
      expect(await flagIn(client, a)).toBeNull();
    });
  });

  it('T9a/b untagged, empty or caller-tagged connections cannot seed a fresh workspace', async () => {
    await setSwitch(true, true);
    await inRolledBack(async (client) => {
      const a = await insertOrgIn(client);
      const b = await insertOrgIn(client);
      const seedB = async () => (await client.query(`SELECT public.${SEED_FN}($1::uuid) AS seeded`, [b])).rows[0].seeded;
      expect(await tagOf(client) ?? '').toBe(''); // a pool connection: unset or ''
      expect(await seedB()).toBe(false);
      await client.query("SELECT set_config('app.current_organization_id', '', true)");
      expect(await seedB()).toBe(false);
      await client.query("SELECT set_config('app.current_organization_id', $1, true)", [a]);
      expect(await seedB()).toBe(false);
      expect(await flagIn(client, b)).toBeNull();
    });
  });

  it('T9d a pool-level call can never satisfy the seed: separate statements, separate connections', async () => {
    await setSwitch(true, true);
    const owner = await register('t9d');
    const orgId = (await admin.query(
      `INSERT INTO organizations (name, slug, display_name) VALUES ($1, $1, $1) RETURNING id`, [unique('t9d-fresh')]
    )).rows[0].id as string;
    createdOrgIds.push(orgId);
    // Outside a request: the local tag ends with its own statement.
    await pool.query("SELECT set_config('app.current_organization_id', $1, true)", [orgId]);
    expect((await pool.query(`SELECT public.${SEED_FN}($1::uuid) AS seeded`, [orgId])).rows[0].seeded).toBe(false);
    // Inside a request tagged with the caller's workspace.
    const requestClient = await rawConnect();
    try {
      await requestClient.query("SELECT set_config('app.current_organization_id', $1, false)", [owner.orgId]);
      const seeded = await requestContext.run(requestClient, async () =>
        (await pool.query(`SELECT public.${SEED_FN}($1::uuid) AS seeded`, [orgId])).rows[0].seeded);
      expect(seeded).toBe(false);
    } finally {
      requestClient.release();
    }
    expect(await flagRow(orgId)).toBeNull();
  });

  it('T10 retry and existing rows: a second call writes nothing; a stored "off" stays off', async () => {
    await setSwitch(true, true);
    await inRolledBack(async (client) => {
      const fresh = await insertOrgIn(client);
      expect(await seedNewWorkspaceDefaults(client, fresh, '[Signup]')).toBe('seeded');
      expect(await seedNewWorkspaceDefaults(client, fresh, '[Signup]')).toBe('not_seeded');
      const staffOff = await insertOrgIn(client);
      await client.query(
        `INSERT INTO organization_feature_flags (organization_id, flag, enabled, set_by) VALUES ($1, $2, false, 'staff')`, [staffOff, FLAG]);
      await client.query('SET LOCAL ROLE devcontrol');
      expect(await seedNewWorkspaceDefaults(client, staffOff, '[Signup]')).toBe('not_seeded');
      await client.query('RESET ROLE');
      expect(await flagIn(client, fresh)).toEqual({ enabled: true, set_by: 'signup_default' });
      expect(await flagIn(client, staffOff)).toEqual({ enabled: false, set_by: 'staff' });
    });
  });

  it('T11c the real function failing (EXECUTE revoked, as devcontrol): failed, no row, tag back, transaction usable', async () => {
    await setSwitch(true, true);
    await inRolledBack(async (client) => {
      const org = await insertOrgIn(client);
      await client.query(`REVOKE EXECUTE ON FUNCTION public.${SEED_FN}(uuid) FROM devcontrol`);
      await client.query('SET LOCAL ROLE devcontrol');
      const before = await tagOf(client);
      expect(await seedNewWorkspaceDefaults(client, org, '[Signup]')).toBe('failed');
      expect(restored(await tagOf(client), before)).toBe(true);
      expect((await client.query('SELECT 1 AS ok')).rows[0].ok).toBe(1);
      await client.query('RESET ROLE');
      expect(await flagIn(client, org)).toBeNull();
    });
    // FR-2: a genuine permission error logs its SQLSTATE only.
    expect(failureLines()).toEqual(['[Signup] new_workspace_defaults_failed (42501)']);
    expect(errorSpyCalls.some((l) => /permission|denied|seed_new_org|devcontrol/i.test(l))).toBe(false);
  });

  it('T12 the tag never outlives the transaction; another workspace\'s tag already there is restored exactly', async () => {
    await setSwitch(true, true);
    const orgId = (await admin.query(
      `INSERT INTO organizations (name, slug, display_name) VALUES ($1, $1, $1) RETURNING id`, [unique('t12')]
    )).rows[0].id as string;
    createdOrgIds.push(orgId);
    const client = await rawConnect();
    try {
      const before = await tagOf(client);
      await client.query('BEGIN');
      expect(await seedNewWorkspaceDefaults(client, orgId, '[Signup]')).toBe('seeded');
      expect(restored(await tagOf(client), before)).toBe(true);
      await client.query('COMMIT');
      expect(restored(await tagOf(client), before)).toBe(true);
      expect(await tagOf(client)).not.toBe(orgId);

      // A session tag already present (a request connection): put back exactly, inside and after.
      const second = (await admin.query(
        `INSERT INTO organizations (name, slug, display_name) VALUES ($1, $1, $1) RETURNING id`, [unique('t12b')]
      )).rows[0].id as string;
      createdOrgIds.push(second);
      await client.query("SELECT set_config('app.current_organization_id', $1, false)", [OTHER_TAG]);
      await client.query('BEGIN');
      expect(await seedNewWorkspaceDefaults(client, second, '[Signup]')).toBe('seeded');
      expect(await tagOf(client)).toBe(OTHER_TAG);
      await client.query('COMMIT');
      expect(await tagOf(client)).toBe(OTHER_TAG);
    } finally {
      client.release();
    }
    expect(await flagRow(orgId)).toMatchObject(SEEDED_ROW);
  });
});

// ─── FR-1: FD-G on a fresh, never-tagged connection ───────────────────────────

/** Where the savepoint, seed, release and commit are on the creation connection. */
function positions(log: Entry[]) {
  return {
    savepoint: log.findIndex((e) => /^SAVEPOINT new_workspace_defaults$/.test(e.sql)),
    seed: log.findIndex((e) => e.sql.includes(SEED_FN) || e.sql.includes('1 / 0')),
    release: log.findIndex((e) => /^RELEASE SAVEPOINT new_workspace_defaults$/.test(e.sql)),
    commit: log.findIndex((e) => e.sql.trim() === 'COMMIT'),
  };
}

/**
 * The creation ran on a connection whose tag was never set (NULL from BEGIN up to the savepoint),
 * and from the statement after the seed (success) or after the rollback (failure) to COMMIT
 * every statement ran under '' (the closest PostgreSQL has to NULL once set_config has run),
 * never under the new workspace.
 */
function assertFreshConnectionTags(log: Entry[], newId: string) {
  const at = positions(log);
  expect(at.savepoint).toBeGreaterThan(0);
  // Fresh: nothing on this connection had ever set the tag before the helper.
  expect(log.slice(0, at.savepoint + 1).map((e) => e.tagBefore)).toEqual(log.slice(0, at.savepoint + 1).map(() => null));
  expect(log[at.seed].tagBefore).toBe(newId);
  // The statement right after the seed may itself run under the new id only if it is the restore
  // (success) or ROLLBACK TO (failure, not probed). Everything after that must read ''.
  const next = log[at.seed + 1];
  const firstAfter = at.seed + 1 + (isSetTag(next) || /^ROLLBACK TO SAVEPOINT/.test(next.sql) ? 1 : 0);
  const tagsToCommit = log.slice(firstAfter, at.commit + 1).map((e) => ({ sql: e.sql.trim(), tag: e.tagBefore }));
  expect(tagsToCommit).toEqual(tagsToCommit.map((e) => ({ sql: e.sql, tag: '' })));
  expect(log[at.release].tagBefore).toBe('');
  expect(log[at.commit].tagBefore).toBe('');
}

describe('FR-1: FD-G on a fresh connection whose tenant tag was never set (NULL)', () => {
  it('signup: previous tag NULL; nothing after the seed runs as the new workspace; \'\' at RELEASE and COMMIT', async () => {
    await setSwitch(true, true);
    const logs = probeConnections({ freshConnections: true });
    const a = await register('fr1-signup');
    const log = creationLog(logs);
    assertFreshConnectionTags(log, a.orgId);
    assertTagDiscipline(log, a.orgId, 'success');
    expect(log[positions(log).savepoint].tagBefore).toBeNull();
    expect(await flagRow(a.orgId)).toMatchObject(SEEDED_ROW);
    expect(failureLines()).toEqual([]);
  });

  it('second workspace: the creation connection is fresh although the request is tagged; same result', async () => {
    await setSwitch(true, true);
    const a = await register('fr1-org');
    const logs = probeConnections({ freshConnections: true });
    const b = await createOrgInRequestTaggedAs(a.orgId, a.userId, 'fr1-org-b');
    const log = creationLog(logs);
    assertFreshConnectionTags(log, b.id);
    assertTagDiscipline(log, b.id, 'success');
    expect(log.some((e) => e.tagBefore === a.orgId)).toBe(false);
    expect(await flagRow(b.id)).toMatchObject(SEEDED_ROW);
  });

  it('signup, seed error: ROLLBACK TO leaves \'\' on the fresh connection; the signup commits', async () => {
    await setSwitch(true, true);
    const logs = probeConnections({ freshConnections: true, failSeed: true });
    const a = await register('fr1-fail');
    const log = creationLog(logs);
    assertFreshConnectionTags(log, a.orgId);
    assertTagDiscipline(log, a.orgId, 'failure');
    jest.restoreAllMocks();
    expect((await admin.query('SELECT count(*)::int AS n FROM organizations WHERE id = $1', [a.orgId])).rows[0].n).toBe(1);
    expect(await flagRow(a.orgId)).toBeNull();
    expect(failureLines()).toEqual(['[Signup] new_workspace_defaults_failed (22012)']);
  });

  it('a transaction-local tag found on a fresh connection is put back transaction-locally: it ends with the transaction', async () => {
    await setSwitch(true, true);
    const one = freshPool({ max: 1 });
    const client = await one.connect();
    let pid: number;
    try {
      pid = (await client.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      expect(await tagOf(client)).toBeNull();
      await client.query('BEGIN');
      const orgId = await insertOrgIn(client);
      createdOrgIds.push(orgId);
      // A caller already working in a transaction-local tenant scope (another workspace).
      await client.query("SELECT set_config('app.current_organization_id', $1, true)", [OTHER_TAG]);
      expect(await seedNewWorkspaceDefaults(client, orgId, '[Signup]')).toBe('seeded');
      expect(await tagOf(client)).toBe(OTHER_TAG);
      await client.query('COMMIT');
      // The caller's tag was transaction-local, so after COMMIT it is gone (never NULL again: '').
      expect(await tagOf(client)).toBe('');
      expect(await flagRow(orgId)).toMatchObject(SEEDED_ROW);
    } finally {
      client.release();
    }
    // The same connection's next checkout does not carry the tag either.
    const again = await one.connect();
    try {
      expect((await again.query('SELECT pg_backend_pid() AS pid')).rows[0].pid).toBe(pid);
      expect(await tagOf(again)).toBe('');
    } finally {
      again.release();
    }
  });
});

// ─── FR-2: the failure line names the SQLSTATE, or else the error's name ──────

describe('FR-2: the one failure line carries a SQLSTATE only when the code is exactly five digits or capitals', () => {
  /** Makes the seed statement reject with `error` before it reaches the database. */
  function seedRejectsWith(client: PoolClient, error: unknown): PoolClient {
    return new Proxy(client, {
      get(target, prop) {
        if (prop === 'query') {
          return (...args: unknown[]) =>
            textOf(args[0]).includes(SEED_FN)
              ? Promise.reject(error)
              : (target.query as unknown as (...a: unknown[]) => Promise<unknown>).apply(target, args);
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  }

  const SECRET = 'pr2-fr2-secret-message';
  const withCode = (code: unknown, name = 'Error') => {
    const e = new Error(`${SECRET} code ${String(code)}`) as Error & { code?: unknown };
    if (name !== 'Error') e.name = name;
    if (code !== undefined) e.code = code;
    return e;
  };

  it.each([
    ['a SQLSTATE with letters', withCode('40P01'), '40P01'],
    ['no code', withCode(undefined), 'Error'],
    ['a Node error code', withCode('ECONNRESET'), 'Error'],
    ['four characters', withCode('4250'), 'Error'],
    ['six characters', withCode('425011'), 'Error'],
    ['a trailing newline', withCode('42501\n'), 'Error'],
    ['lower case', withCode('abcde'), 'Error'],
    ['a number, not a string', withCode(42501), 'Error'],
    ['a named error without a code', new TenantTagNotRestoredError(), 'TenantTagNotRestoredError'],
    ['a named error with a non-SQLSTATE code', withCode('E_SEED', 'SeedTimeoutError'), 'SeedTimeoutError'],
  ])('%s', async (_label, error, expected) => {
    await setSwitch(true, true);
    let orgId = '';
    await inRolledBack(async (client) => {
      orgId = await insertOrgIn(client);
      expect(await seedNewWorkspaceDefaults(seedRejectsWith(client, error), orgId, '[Organizations]')).toBe('failed');
      expect((await client.query('SELECT 1 AS ok')).rows[0].ok).toBe(1);
    });
    expect(failureLines()).toEqual([`[Organizations] new_workspace_defaults_failed (${expected})`]);
    expect(errorSpyCalls.some((l) => l.includes(SECRET) || l.includes(orgId) || l.includes('tenant tag was not restored'))).toBe(false);
  });
});

// ─── T8, T13: duplicates and invitations ──────────────────────────────────────

describe('duplicates and invitations (T8, T13)', () => {
  it('T8 two concurrent signups with one email: one workspace, one row; a duplicate slug adds nothing', async () => {
    await setSwitch(true, true);
    const since = (await admin.query('SELECT now() AS t')).rows[0].t.toISOString();
    const email = `${unique('t8')}@example.test`;
    const outcomes = await Promise.allSettled([
      authService.register({ email, password: PASSWORD, fullName: unique('t8-owner') }),
      authService.register({ email, password: PASSWORD, fullName: unique('t8-owner') }),
    ]);
    const ok = outcomes.filter((o): o is PromiseFulfilledResult<any> => o.status === 'fulfilled');
    expect(ok).toHaveLength(1);
    createdOrgIds.push(ok[0].value.organization.id);
    createdUserIds.push(ok[0].value.user.id);
    expect(await seededRowCount(since)).toBe(1);
    const slug = unique('t8-slug');
    await organizationService.createOrganization({ name: slug, slug, displayName: slug, createdBy: ok[0].value.user.id })
      .then((org) => createdOrgIds.push(org.id));
    await expect(organizationService.createOrganization({ name: slug, slug, displayName: slug, createdBy: ok[0].value.user.id }))
      .rejects.toThrow('Organization slug already exists');
    expect(await seededRowCount(since)).toBe(2);
  });

  it('T13 accepting an invitation seeds nothing, neither the inviting nor the invitee\'s workspace', async () => {
    await setSwitch(true, false);
    const owner = await register('t13-owner');
    await admin.query('UPDATE organizations SET max_users = 5 WHERE id = $1', [owner.orgId]);
    const inviteeEmail = `${unique('t13-invitee')}@example.test`;
    const { invitationToken } = await organizationService.inviteUser(owner.orgId, { email: inviteeEmail, role: 'member', invitedBy: owner.userId });
    const invitee = await register('t13-invitee', inviteeEmail);
    await setSwitch(true, true);
    await organizationService.acceptInvitation(invitationToken, invitee.userId);
    const member = await admin.query(
      `SELECT count(*)::int AS n FROM organization_memberships WHERE organization_id = $1 AND user_id = $2 AND is_active`, [owner.orgId, invitee.userId]);
    expect(member.rows[0].n).toBe(1);
    expect(await flagRow(owner.orgId)).toBeNull();
    expect(await flagRow(invitee.orgId)).toBeNull();
  });
});

// ─── FD-E: response contract ──────────────────────────────────────────────────

describe('FD-E: the responses do not change with the seed outcome', () => {
  const REGISTER_KEYS = ['accessToken', 'message', 'organization', 'refreshToken', 'user'];
  const USER_KEYS = ['avatarUrl', 'createdAt', 'email', 'fullName', 'id', 'isEmailVerified'];
  const REGISTER_ORG_KEYS = ['createdAt', 'displayName', 'effectiveTier', 'entitlementHold', 'id', 'name', 'role', 'slug', 'subscriptionTier', 'upgradeAvailable'];
  const CREATE_KEYS = ['createdAt', 'description', 'displayName', 'effectiveTier', 'entitlementHold', 'id', 'name', 'role', 'slug', 'subscriptionTier', 'upgradeAvailable'];

  function assertShapes(registered: any, created: any) {
    expect(Object.keys(registered).sort()).toEqual(REGISTER_KEYS);
    expect(Object.keys(registered.user).sort()).toEqual(USER_KEYS);
    expect(Object.keys(registered.organization).sort()).toEqual(REGISTER_ORG_KEYS);
    expect(Object.keys(created).sort()).toEqual(CREATE_KEYS);
    expect(JSON.stringify([registered.user, registered.organization, registered.message, created])).not.toMatch(/seed|multi.?region|signup_default/i);
  }

  it.each([
    ['default off', false, false],
    ['default on', true, false],
    ['seed error', true, true],
  ])('%s: register and createOrganization answer with the same keys', async (_label, on, failSeed) => {
    await setSwitch(true, on);
    if (failSeed) probeConnections({ failSeed: true });
    const a = await register('fde');
    const b = await createOrg(a.userId, 'fde-b');
    assertShapes(a.result, b);
    expect(a.result.message).toBe('User registered successfully. Your personal workspace has been created. Please check your email to verify your account.');
  });
});
