/**
 * The active-workspace rule against a real database (soft-delete PR 1): what
 * counts as active, the predicate for other tables, and the lock a guarded
 * write takes against a delete. Placeholder values only.
 */
import { Pool } from 'pg';
import {
  ACTIVE_WORKSPACE_SQL,
  WorkspaceNotActiveError,
  assertActiveWorkspaceForWrite,
  excludeInactiveOrganizationSql,
  isActiveWorkspace,
  isWorkspaceNotActive,
} from '../active-workspace';

const pool = new Pool({
  host: process.env.DB_HOST || 'localhost',
  port: parseInt(process.env.DB_PORT || '5432'),
  database: process.env.DB_NAME || 'platform_portal',
  user: process.env.DB_USER || 'postgres',
  password: process.env.DB_PASSWORD || 'postgres',
});
const MISSING = '00000000-0000-4000-8000-00000000000a';
const ids: Record<'live' | 'deleted' | 'inactive', string> = { live: '', deleted: '', inactive: '' };

beforeAll(async () => {
  for (const kind of ['live', 'deleted', 'inactive'] as const) {
    const name = `active-ws-${kind}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    ids[kind] = (await pool.query(
      `INSERT INTO organizations (name, slug, display_name, is_active, deleted_at) VALUES ($1, $1, $1, $2, $3) RETURNING id`,
      [name, kind !== 'inactive', kind === 'deleted' ? new Date() : null])).rows[0].id;
  }
});
afterAll(async () => {
  await pool.query('DELETE FROM organizations WHERE id = ANY($1)', [Object.values(ids)]);
  await pool.end();
});

describe('what counts as active', () => {
  it('the selection predicate and the read agree: live only', async () => {
    const { rows } = await pool.query(`SELECT o.id FROM organizations o WHERE o.id = ANY($1) AND ${ACTIVE_WORKSPACE_SQL}`, [Object.values(ids)]);
    expect(rows.map((r) => r.id)).toEqual([ids.live]);
    expect(await isActiveWorkspace(pool, ids.live)).toBe(true);
    for (const id of [ids.deleted, ids.inactive, MISSING]) expect(await isActiveWorkspace(pool, id)).toBe(false);
  });

  it('a read that fails throws; it is never answered as active', async () => {
    await expect(isActiveWorkspace({ query: jest.fn().mockRejectedValue(new Error('db down')) } as never, ids.live)).rejects.toThrow('db down');
  });

  it('the predicate for other tables drops deleted and inactive workspaces and keeps a NULL organization', async () => {
    const { rows } = await pool.query(
      `SELECT t.org FROM (VALUES ($1::uuid), ($2::uuid), ($3::uuid), (NULL::uuid)) AS t(org) WHERE ${excludeInactiveOrganizationSql('t.org')}`,
      [ids.live, ids.deleted, ids.inactive]);
    expect(rows.map((r) => r.org)).toEqual([ids.live, null]);
  });

  it('the predicate for other tables accepts only a literal column reference', () => {
    for (const bad of ['', 'x; DROP TABLE users', 'organization_id OR 1=1', 'a.b.c', 'Org', '1col', 'a .b']) {
      expect(() => excludeInactiveOrganizationSql(bad)).toThrow(/not a column reference/);
    }
  });
});

describe('the write guard', () => {
  it('refuses a deleted, inactive or missing workspace', async () => {
    const client = await pool.connect();
    try {
      for (const id of [ids.deleted, ids.inactive, MISSING]) {
        await client.query('BEGIN');
        const error = await assertActiveWorkspaceForWrite(client, id).catch((e) => e);
        await client.query('ROLLBACK');
        expect(error).toBeInstanceOf(WorkspaceNotActiveError);
        expect(isWorkspaceNotActive(error)).toBe(true);
      }
    } finally {
      client.release();
    }
  });

  it('blocks a delete (FOR UPDATE) until the guarded write ends, but never an ordinary update of the row', async () => {
    const writer = await pool.connect();
    const other = await pool.connect();
    try {
      await writer.query('BEGIN');
      await assertActiveWorkspaceForWrite(writer, ids.live);
      await other.query(`UPDATE organizations SET subscription_status = subscription_status WHERE id = $1`, [ids.live]);
      const lock = 'SELECT 1 FROM organizations WHERE id = $1 FOR UPDATE NOWAIT';
      await expect(other.query(lock, [ids.live])).rejects.toMatchObject({ code: '55P03' });
      await writer.query('COMMIT');
      await expect(other.query(lock, [ids.live])).resolves.toMatchObject({ rowCount: 1 });
    } finally {
      await writer.query('ROLLBACK').catch(() => undefined);
      writer.release();
      other.release();
    }
  });
});
