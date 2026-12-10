/**
 * Multi-region default-on PR-1: the one resolver against live Postgres, over the real
 * platform_feature_switches row the CI bootstrap seeded (202612091200).
 *
 * The switch row is changed ONLY inside a transaction that is always rolled back: nothing
 * here outlives its test, and another file's read of the switch sees the committed row.
 * No DDL (a missing table is simulated with a search_path that cannot see it), so the file
 * runs in the parallel set.
 *
 *   - global on/off x workspace row on/off/none;
 *   - the kill keeps every workspace's stored row: switching back on restores each one;
 *   - a missing switch row, a missing table or a refused read is OFF;
 *   - as the application role (devcontrol, under row level security), as production reads it.
 */
import { Client } from 'pg';
import { resolveMultiRegionDiscovery, type MultiRegionDiscoverySetting } from '../multi-region-switch.repository';

function dbConfig() {
  return {
    host: process.env.DB_HOST || 'localhost',
    port: parseInt(process.env.DB_PORT || '5432', 10),
    database: process.env.DB_NAME || 'devcontrol_test',
    user: process.env.DB_USER || 'postgres',
    password: process.env.DB_PASSWORD || undefined,
  };
}

async function inRolledBack(fn: (client: Client) => Promise<void>): Promise<void> {
  const client = new Client(dbConfig());
  await client.connect();
  try {
    await client.query('BEGIN');
    await fn(client);
  } finally {
    await client.query('ROLLBACK').catch(() => undefined);
    await client.end();
  }
}

let n = 0;
async function newOrg(client: Client): Promise<string> {
  const name = `pr1-live-${process.pid}-${Date.now()}-${n++}`;
  const { rows } = await client.query(`INSERT INTO organizations (name, slug, display_name) VALUES ($1, $1, $1) RETURNING id`, [name]);
  return rows[0].id;
}

async function setWorkspace(client: Client, org: string, enabled: boolean): Promise<void> {
  await client.query(
    `INSERT INTO organization_feature_flags (organization_id, flag, enabled, set_by, note) VALUES ($1, 'multi_region_discovery', $2, 'test', 'test')`,
    [org, enabled]
  );
}

async function setGlobal(client: Client, enabled: boolean): Promise<void> {
  await client.query(`UPDATE platform_feature_switches SET global_enabled = $1 WHERE flag = 'multi_region_discovery'`, [enabled]);
}

/** The resolver as the application reads it: as devcontrol, tagged with the organization, in a savepoint. */
async function resolveAsApp(client: Client, org: string): Promise<MultiRegionDiscoverySetting> {
  await client.query('SAVEPOINT resolve');
  await client.query('SET LOCAL ROLE devcontrol');
  await client.query(`SELECT set_config('app.current_organization_id', $1, true)`, [org]);
  const setting = await resolveMultiRegionDiscovery(client, org, 'workspace_default', { logLabel: null });
  await client.query('ROLLBACK TO SAVEPOINT resolve');
  return setting;
}

describe('resolveMultiRegionDiscovery (live Postgres, every switch change rolled back)', () => {
  it('global on/off x workspace on/off/none: effective only with both on', async () => {
    await inRolledBack(async (client) => {
      const on = await newOrg(client);
      const off = await newOrg(client);
      const none = await newOrg(client);
      await setWorkspace(client, on, true);
      await setWorkspace(client, off, false);

      await setGlobal(client, true);
      expect(await resolveAsApp(client, on)).toEqual({ effective: true, platform: 'on', workspace: 'on', account: 'inherit' });
      expect(await resolveAsApp(client, off)).toEqual({ effective: false, platform: 'on', workspace: 'off', account: 'inherit' });
      expect(await resolveAsApp(client, none)).toEqual({ effective: false, platform: 'on', workspace: 'no_row', account: 'inherit' });

      await setGlobal(client, false);
      expect(await resolveAsApp(client, on)).toEqual({ effective: false, platform: 'off', workspace: 'on', account: 'inherit' });
      expect(await resolveAsApp(client, off)).toMatchObject({ effective: false, platform: 'off', workspace: 'off' });
      expect(await resolveAsApp(client, none)).toMatchObject({ effective: false, platform: 'off', workspace: 'no_row' });
    });
  });

  it('the kill never writes a workspace row; switching back on restores each stored preference', async () => {
    await inRolledBack(async (client) => {
      const on = await newOrg(client);
      const off = await newOrg(client);
      await setWorkspace(client, on, true);
      await setWorkspace(client, off, false);
      const rowsOf = async () => (await client.query(
        `SELECT organization_id, enabled, set_by, set_at, note FROM organization_feature_flags WHERE organization_id = ANY($1) ORDER BY organization_id`,
        [[on, off]]
      )).rows;
      const before = await rowsOf();

      await setGlobal(client, false);
      expect((await resolveAsApp(client, on)).effective).toBe(false);
      expect(await rowsOf()).toEqual(before);

      await setGlobal(client, true);
      expect((await resolveAsApp(client, on)).effective).toBe(true);
      expect((await resolveAsApp(client, off)).effective).toBe(false);
      expect(await rowsOf()).toEqual(before);
    });
  });

  it('a missing switch row is OFF, even for a workspace whose row says on', async () => {
    await inRolledBack(async (client) => {
      const org = await newOrg(client);
      await setWorkspace(client, org, true);
      await client.query(`DELETE FROM platform_feature_switches WHERE flag = 'multi_region_discovery'`);
      expect(await resolveAsApp(client, org)).toEqual({ effective: false, platform: 'missing', workspace: 'not_read', account: 'inherit' });
    });
  });

  it('a table it cannot see, or a role refused the read, is OFF and never throws', async () => {
    await inRolledBack(async (client) => {
      const org = await newOrg(client);
      await setWorkspace(client, org, true);

      // A search_path that cannot see public: the statement's tables are "missing".
      await client.query('SAVEPOINT missing');
      await client.query(`SET LOCAL search_path TO pg_catalog`);
      expect(await resolveMultiRegionDiscovery(client, org, 'workspace_default', { logLabel: null }))
        .toEqual({ effective: false, platform: 'unreadable', workspace: 'not_read', account: 'inherit' });
      await client.query('ROLLBACK TO SAVEPOINT missing');

      // The read refused (SELECT revoked inside this transaction only).
      await client.query('SAVEPOINT refused');
      await client.query('REVOKE SELECT ON platform_feature_switches FROM devcontrol');
      await client.query('SET LOCAL ROLE devcontrol');
      expect((await resolveMultiRegionDiscovery(client, org, 'workspace_default', { logLabel: null })).platform).toBe('unreadable');
      await client.query('ROLLBACK TO SAVEPOINT refused');
    });
  });

  it('under row level security, another organization\'s row never turns this one on', async () => {
    await inRolledBack(async (client) => {
      const mine = await newOrg(client);
      const theirs = await newOrg(client);
      await setWorkspace(client, theirs, true);
      expect(await resolveAsApp(client, mine)).toMatchObject({ effective: false, workspace: 'no_row' });
      expect((await resolveAsApp(client, theirs)).effective).toBe(true);
    });
  });
});
