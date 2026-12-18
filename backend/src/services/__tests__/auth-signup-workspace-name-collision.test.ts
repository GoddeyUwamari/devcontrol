/**
 * AuthService.register() -- workspace name and slug collisions.
 *
 * organizations.name and organizations.slug are both UNIQUE
 * (database/migrations-admin/004_add_multi_tenancy.sql). Every signup workspace is
 * named "<full name>'s Workspace", so before this fix a second person with the same
 * full name got a unique violation. Real Postgres throughout; the only stub is
 * emailService.sendVerificationEmail (no delivery), plus a wrapped pool client in the
 * two tests that need a forced database error.
 */
import { PoolClient, QueryResult } from 'pg';
import {
  authService,
  MAX_WORKSPACE_INSERT_ATTEMPTS,
  ORGANIZATION_NAME_UNIQUE_CONSTRAINT,
  ORGANIZATION_SLUG_UNIQUE_CONSTRAINT,
  USERS_EMAIL_UNIQUE_CONSTRAINT,
  WorkspaceAllocationError,
} from '../auth.service';
import { emailService } from '../email.service';
import { pool } from '../../config/database';

const PASSWORD = 'a-very-strong-password-123';
const createdOrgIds = new Set<string>();
const createdUserIds = new Set<string>();
// Every email a test registers, so afterAll also removes rows a failed run left behind.
const usedEmails = new Set<string>();

function uniqueSuffix(): string {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function emailFor(label: string, suffix: string, domain = 'example.com'): string {
  const email = `${label}-${suffix}@${domain}`;
  usedEmails.add(email);
  return email;
}

async function register(email: string, fullName: string) {
  usedEmails.add(email);
  const result = await authService.register({ email, password: PASSWORD, fullName });
  createdOrgIds.add(result.organization.id);
  createdUserIds.add(result.user.id);
  return result;
}

async function rowsForEmail(email: string) {
  const { rows } = await pool.query(
    `SELECT u.id AS user_id, m.role, o.id AS org_id, o.name, o.slug, o.display_name
       FROM users u
       LEFT JOIN organization_memberships m ON m.user_id = u.id
       LEFT JOIN organizations o ON o.id = m.organization_id
      WHERE u.email = $1`,
    [email]
  );
  return rows;
}

/** Workspaces with this base name (or a suffixed one) that have no member: orphans. */
async function orphanWorkspaces(baseName: string) {
  const { rows } = await pool.query(
    `SELECT o.id, o.name FROM organizations o
      WHERE (o.name = $1 OR left(o.name, char_length($1) + 1) = $1 || ' ')
        AND NOT EXISTS (SELECT 1 FROM organization_memberships m WHERE m.organization_id = o.id)`,
    [baseName]
  );
  return rows;
}

/** Waits until some backend is blocked behind `holderPid`'s transaction. */
async function waitUntilBlockedBehind(holderPid: number): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const { rows } = await pool.query(
      'SELECT count(*)::int AS n FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))',
      [holderPid]
    );
    if (rows[0].n > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('register() never blocked behind the holder transaction');
}

/**
 * Wraps every pool client so `onOrganizationInsert` decides what an
 * "INSERT INTO organizations" does; all other statements run for real.
 */
function interceptOrganizationInsert(onOrganizationInsert: () => Error | null) {
  const realConnect = pool.connect.bind(pool) as (callback?: unknown) => Promise<PoolClient>;
  const originals = new Map<PoolClient, PoolClient['query']>();
  // pg-pool's own pool.query() uses the callback form: pass it through untouched.
  const wrapClient = async () => {
    const client = await realConnect();
    if (!originals.has(client)) {
      originals.set(client, client.query);
      const realQuery = client.query.bind(client) as unknown as (text: unknown, values?: unknown[]) => Promise<QueryResult>;
      client.query = (async (text: unknown, values?: unknown[]) => {
        if (typeof text === 'string' && /^\s*INSERT INTO organizations\b/.test(text)) {
          const forced = onOrganizationInsert();
          if (forced) {
            // Abort the real transaction first, as a real 23505 would, so the code under
            // test must ROLLBACK TO SAVEPOINT before its next statement can run.
            await realQuery('SELECT 1/0').catch(() => undefined);
            throw forced;
          }
        }
        return realQuery(text, values);
      }) as unknown as PoolClient['query'];
    }
    return client;
  };
  const spy = jest.spyOn(pool, 'connect').mockImplementation(((callback?: unknown) =>
    typeof callback === 'function' ? realConnect(callback) : wrapClient()) as never);
  return () => {
    spy.mockRestore();
    for (const [client, realQuery] of originals) client.query = realQuery;
  };
}

function pgError(code: string, message: string, constraint?: string): Error {
  return Object.assign(new Error(message), { code, ...(constraint ? { constraint } : {}) });
}

beforeAll(() => {
  jest.spyOn(emailService, 'sendVerificationEmail').mockResolvedValue(true as never);
});

afterAll(async () => {
  const { rows } = await pool.query('SELECT id FROM users WHERE email = ANY($1)', [[...usedEmails]]);
  for (const row of rows) createdUserIds.add(row.id);
  const userIds = [...createdUserIds];
  const { rows: orgRows } = await pool.query(
    'SELECT organization_id FROM organization_memberships WHERE user_id = ANY($1)',
    [userIds]
  );
  for (const row of orgRows) createdOrgIds.add(row.organization_id);
  const orgIds = [...createdOrgIds];

  await pool.query('DELETE FROM sessions WHERE user_id = ANY($1)', [userIds]);
  await pool.query('DELETE FROM organization_memberships WHERE user_id = ANY($1)', [userIds]);
  await pool.query('DELETE FROM analytics_events WHERE organization_id = ANY($1)', [orgIds]);
  await pool.query('DELETE FROM organizations WHERE id = ANY($1)', [orgIds]);
  await pool.query('DELETE FROM users WHERE id = ANY($1)', [userIds]);
  jest.restoreAllMocks();
});

describe('unique constraints register() matches by name', () => {
  it('organizations_name_key is UNIQUE (name) and organizations_slug_key is UNIQUE (slug)', async () => {
    const { rows } = await pool.query(
      `SELECT c.conname, array_agg(a.attname::text ORDER BY a.attname) AS columns
         FROM pg_constraint c
         JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey)
        WHERE c.conrelid = 'organizations'::regclass AND c.contype = 'u'
          AND c.conname = ANY($1)
        GROUP BY c.conname
        ORDER BY c.conname`,
      [[ORGANIZATION_NAME_UNIQUE_CONSTRAINT, ORGANIZATION_SLUG_UNIQUE_CONSTRAINT]]
    );
    expect(rows).toEqual([
      { conname: 'organizations_name_key', columns: ['name'] },
      { conname: 'organizations_slug_key', columns: ['slug'] },
    ]);
  });

  it('users_email_key is UNIQUE (email): the constraint register() maps to "Email already registered"', async () => {
    const { rows } = await pool.query(
      `SELECT c.conname, array_agg(a.attname::text ORDER BY a.attname) AS columns
         FROM pg_constraint c
         JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey)
        WHERE c.conrelid = 'users'::regclass AND c.contype = 'u' AND c.conname = $1
        GROUP BY c.conname`,
      [USERS_EMAIL_UNIQUE_CONSTRAINT]
    );
    expect(rows).toEqual([{ conname: 'users_email_key', columns: ['email'] }]);
  });
});

describe('AuthService.register() -- same full name', () => {
  it('two signups with the same full name both succeed; the first is unchanged; display_name is the same for both', async () => {
    const suffix = uniqueSuffix();
    const fullName = `Jane Collision ${suffix}`;
    const firstEmail = emailFor('first', suffix);
    const secondEmail = emailFor('second', suffix);

    const first = await register(firstEmail, fullName);
    const second = await register(secondEmail, fullName);

    expect(first.organization.name).toBe(`${fullName}'s Workspace`);
    expect(first.organization.displayName).toBe(`${fullName}'s Workspace`);
    expect(first.organization.slug).toBe(`first-${suffix}-workspace`);
    expect(second.organization.name).toBe(`${fullName}'s Workspace 2`);
    // Only the internal, unique name is suffixed; the visible name is the same for both.
    expect(second.organization.displayName).toBe(`${fullName}'s Workspace`);
    expect(second.organization.slug).toBe(`second-${suffix}-workspace`);
    expect(second.organization.id).not.toBe(first.organization.id);

    // Ownership and tier are unchanged for both.
    for (const [email, result] of [[firstEmail, first], [secondEmail, second]] as const) {
      expect(result.organization.role).toBe('owner');
      expect(result.organization.subscriptionTier).toBe('free');
      const rows = await rowsForEmail(email);
      expect(rows).toEqual([
        expect.objectContaining({
          role: 'owner',
          org_id: result.organization.id,
          name: result.organization.name,
          display_name: `${fullName}'s Workspace`,
        }),
      ]);
    }
  });

  it('three or more signups with the same full name get "", " 2", " 3", " 4"; display_name identical', async () => {
    const suffix = uniqueSuffix();
    const fullName = `Many Collision ${suffix}`;
    const names: string[] = [];
    const displayNames: string[] = [];
    const emails: string[] = [];
    for (let i = 1; i <= 4; i++) {
      const email = emailFor(`many${i}`, suffix);
      emails.push(email);
      const result = await register(email, fullName);
      names.push(result.organization.name);
      displayNames.push(result.organization.displayName);
    }
    expect(names).toEqual([
      `${fullName}'s Workspace`,
      `${fullName}'s Workspace 2`,
      `${fullName}'s Workspace 3`,
      `${fullName}'s Workspace 4`,
    ]);
    expect(displayNames).toEqual(Array(4).fill(`${fullName}'s Workspace`));
    for (const email of emails) {
      expect((await rowsForEmail(email))[0].display_name).toBe(`${fullName}'s Workspace`);
    }
  });

  it('a name held by a soft-deleted workspace is skipped (the constraint covers deleted rows)', async () => {
    const suffix = uniqueSuffix();
    const fullName = `Deleted Holder ${suffix}`;
    const { rows } = await pool.query(
      `INSERT INTO organizations (name, slug, display_name, deleted_at)
       VALUES ($1, $2, $1, NOW()) RETURNING id`,
      [`${fullName}'s Workspace`, `deleted-holder-${suffix}`]
    );
    createdOrgIds.add(rows[0].id);

    const result = await register(emailFor('after-deleted', suffix), fullName);
    expect(result.organization.name).toBe(`${fullName}'s Workspace 2`);
  });

  it('concurrent same-name signups (Promise.all) all succeed with unique names and no orphans', async () => {
    const suffix = uniqueSuffix();
    const fullName = `Concurrent Collision ${suffix}`;
    const baseName = `${fullName}'s Workspace`;
    const count = 6;
    const emails = Array.from({ length: count }, (_, i) => emailFor(`concurrent${i}`, suffix));

    const results = await Promise.all(emails.map((email) => register(email, fullName)));

    const names = results.map((r) => r.organization.name).sort();
    const expected = [baseName, ...Array.from({ length: count - 1 }, (_, i) => `${baseName} ${i + 2}`)].sort();
    expect(names).toEqual(expected);
    expect(new Set(results.map((r) => r.organization.id)).size).toBe(count);
    expect(results.map((r) => r.organization.displayName)).toEqual(Array(count).fill(baseName));

    // Exactly one user, one owner membership and one workspace per email.
    for (const [i, email] of emails.entries()) {
      const rows = await rowsForEmail(email);
      expect(rows).toEqual([
        expect.objectContaining({
          role: 'owner',
          org_id: results[i].organization.id,
          name: results[i].organization.name,
          display_name: baseName,
        }),
      ]);
    }
    expect(await orphanWorkspaces(baseName)).toEqual([]);
  });
});

describe('AuthService.register() -- the database constraint decides, not the pre-check', () => {
  it('a name taken between the pick and the insert rolls back to the savepoint and retries', async () => {
    const suffix = uniqueSuffix();
    const fullName = `Race Name ${suffix}`;
    const baseName = `${fullName}'s Workspace`;
    const holder = await pool.connect();
    let holderOrgId: string | undefined;
    try {
      await holder.query('BEGIN');
      const { rows: pidRows } = await holder.query('SELECT pg_backend_pid() AS pid');
      const { rows } = await holder.query(
        `INSERT INTO organizations (name, slug, display_name) VALUES ($1, $2, $1) RETURNING id`,
        [baseName, `race-name-holder-${suffix}`]
      );
      holderOrgId = rows[0].id;
      createdOrgIds.add(rows[0].id);

      // The uncommitted row is invisible to register()'s pick, so it chooses the
      // base name and its INSERT waits on the holder's unique-index entry.
      const pending = register(emailFor('race-name', suffix), fullName);
      await waitUntilBlockedBehind(pidRows[0].pid);
      await holder.query('COMMIT');

      const result = await pending;
      expect(result.organization.name).toBe(`${baseName} 2`);
      expect(result.organization.displayName).toBe(baseName);
      expect(result.organization.slug).toBe(`race-name-${suffix}-workspace`);
      expect(result.organization.id).not.toBe(holderOrgId);
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      holder.release();
    }
  });

  it('a slug taken between the pick and the insert retries with the next slug suffix', async () => {
    const suffix = uniqueSuffix();
    const email = emailFor('race-slug', suffix);
    const baseSlug = `race-slug-${suffix}-workspace`;
    const holder = await pool.connect();
    try {
      await holder.query('BEGIN');
      const { rows: pidRows } = await holder.query('SELECT pg_backend_pid() AS pid');
      const { rows } = await holder.query(
        `INSERT INTO organizations (name, slug, display_name) VALUES ($1, $2, $1) RETURNING id`,
        [`Race Slug Holder ${suffix}`, baseSlug]
      );
      createdOrgIds.add(rows[0].id);

      const pending = register(email, `Race Slug ${suffix}`);
      await waitUntilBlockedBehind(pidRows[0].pid);
      await holder.query('COMMIT');

      const result = await pending;
      expect(result.organization.slug).toBe(`${baseSlug}-1`);
      expect(result.organization.name).toBe(`Race Slug ${suffix}'s Workspace`);
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      holder.release();
    }
  });

  it('the same email local part on two domains gets slug "-1" (slug strategy unchanged)', async () => {
    const suffix = uniqueSuffix();
    const first = await register(emailFor('samelocal', suffix, 'a.example.com'), `Same Local A ${suffix}`);
    const second = await register(emailFor('samelocal', suffix, 'b.example.com'), `Same Local B ${suffix}`);
    expect(first.organization.slug).toBe(`samelocal-${suffix}-workspace`);
    expect(second.organization.slug).toBe(`samelocal-${suffix}-workspace-1`);
  });

  it('a slug held by a soft-deleted workspace is skipped instead of failing the signup', async () => {
    const suffix = uniqueSuffix();
    const { rows } = await pool.query(
      `INSERT INTO organizations (name, slug, display_name, deleted_at)
       VALUES ($1, $2, $1, NOW()) RETURNING id`,
      [`Deleted Slug Holder ${suffix}`, `deleted-slug-${suffix}-workspace`]
    );
    createdOrgIds.add(rows[0].id);

    const result = await register(emailFor('deleted-slug', suffix), `Deleted Slug ${suffix}`);
    expect(result.organization.slug).toBe(`deleted-slug-${suffix}-workspace-1`);
  });

  it(`gives up after ${MAX_WORKSPACE_INSERT_ATTEMPTS} unique violations and leaves no user or workspace`, async () => {
    const suffix = uniqueSuffix();
    const email = emailFor('exhausted', suffix);
    const fullName = `Exhausted ${suffix}`;
    let attempts = 0;
    const restore = interceptOrganizationInsert(() => {
      attempts++;
      const constraint = attempts % 2 === 0 ? ORGANIZATION_SLUG_UNIQUE_CONSTRAINT : ORGANIZATION_NAME_UNIQUE_CONSTRAINT;
      return pgError('23505', `duplicate key value violates unique constraint "${constraint}"`, constraint);
    });
    try {
      await expect(register(email, fullName)).rejects.toBeInstanceOf(WorkspaceAllocationError);
    } finally {
      restore();
    }
    expect(attempts).toBe(MAX_WORKSPACE_INSERT_ATTEMPTS);
    expect(await rowsForEmail(email)).toEqual([]);
    expect(await orphanWorkspaces(`${fullName}'s Workspace`)).toEqual([]);
  });

  it('a unique violation on any other constraint is not retried and is rethrown as is', async () => {
    const suffix = uniqueSuffix();
    const email = emailFor('other-constraint', suffix);
    let attempts = 0;
    const forced = pgError('23505', 'duplicate key value violates unique constraint "organizations_other_key"', 'organizations_other_key');
    const restore = interceptOrganizationInsert(() => {
      attempts++;
      return forced;
    });
    try {
      await expect(register(email, `Other Constraint ${suffix}`)).rejects.toBe(forced);
    } finally {
      restore();
    }
    expect(attempts).toBe(1);
    expect(await rowsForEmail(email)).toEqual([]);
  });
});
