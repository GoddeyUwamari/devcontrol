/**
 * Test helper: the application's own pool as a role that row level security applies to, and two AWS
 * accounts in one workspace. Not a test file itself.
 *
 * The suites connect as postgres, which bypasses every policy. A suite that depends on what the
 * database hides (M8 V1-A, admin migration 202701031200) runs the application's code as this role
 * and keeps its own superuser pool to seed, and to see what is really stored.
 *
 * Only for files in jest.serial-files.js: GRANT ON ALL TABLES in two files at once can fail, and
 * allowTwoConnections() changes the schema.
 */
import type { Pool } from 'pg';
import { pool as appPool } from '../../../config/database';

/**
 * Stands in for devcontrol, which has no table grants in the CI bootstrap: the same kind of grants,
 * no superuser, no BYPASSRLS, no access to the key account references are made with. Call it before
 * the application's first query. Returns what removes the role again (and ends the application's pool).
 */
export async function runAppAsRestrictedRole(admin: Pool, label: string): Promise<() => Promise<void>> {
  if (appPool.totalCount > 0) throw new Error('the application is already connected, as another role');
  const role = `${label}_app_${process.pid}`;
  await admin.query(`CREATE ROLE ${role} NOLOGIN NOSUPERUSER NOBYPASSRLS`);
  await admin.query(`GRANT USAGE ON SCHEMA public TO ${role}`);
  await admin.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${role}`);
  await admin.query(`REVOKE ALL ON aws_account_ref_key FROM ${role}`);
  await admin.query(`GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO ${role}`);
  await admin.query(`GRANT EXECUTE ON FUNCTION current_aws_account_scope(), current_aws_account_ref(), aws_account_scope_is_sole(), aws_account_is_of_workspace(varchar) TO ${role}`);
  // pg-pool hands these options to every connection it opens.
  (appPool as unknown as { options: { options?: string } }).options.options = `-c role=${role}`;

  // Never green because the role was not taken.
  const { rows: [is] } = await appPool.query(
    `SELECT current_user::text AS name, rolsuper OR rolbypassrls AS bypasses,
            (SELECT bool_and(relrowsecurity) FROM pg_class WHERE oid IN ('cost_recommendations'::regclass, 'cost_finding_detections'::regclass)) AS secured
     FROM pg_roles WHERE rolname = current_user`
  );
  if (is.name !== role || is.bypasses !== false || is.secured !== true) throw new Error('the application is not subject to row level security in this test');

  return async () => {
    if (!(appPool as unknown as { ending: boolean }).ending) await appPool.end();
    await admin.query(`DROP OWNED BY ${role}`);
    await admin.query(`DROP ROLE ${role}`);
  };
}

/**
 * Takes off the unique keys V1-D drops, so that a workspace can have two connections and both can have a
 * finding of the same instance. Returns what puts them back; delete the workspaces' rows first.
 */
export async function allowTwoConnections(admin: Pool): Promise<() => Promise<void>> {
  const { rows: old } = await admin.query<{ t: string; name: string; con: boolean; def: string }>(
    `SELECT i.indrelid::regclass::text AS t, i.indexrelid::regclass::text AS name, c.oid IS NOT NULL AS con,
            COALESCE(pg_get_constraintdef(c.oid), pg_get_indexdef(i.indexrelid)) AS def
     FROM pg_index i LEFT JOIN pg_constraint c ON c.conindid = i.indexrelid AND c.contype IN ('p', 'u') AND c.conrelid = i.indrelid
     WHERE i.indisunique AND pg_get_indexdef(i.indexrelid) !~ '\\((id|id, organization_id)\\)' AND pg_get_indexdef(i.indexrelid) !~ 'aws_account_ref'
       AND i.indrelid IN ('cost_recommendations'::regclass, 'cost_finding_detections'::regclass)`
  );
  if (old.map((key) => key.t).sort().join() !== 'cost_finding_detections,cost_recommendations') throw new Error('today\'s keys are not the two this helper knows');
  for (const key of old) await admin.query(key.con ? `ALTER TABLE ${key.t} DROP CONSTRAINT ${key.name}` : `DROP INDEX ${key.name}`);
  await admin.query('ALTER TABLE aws_accounts DROP CONSTRAINT aws_accounts_org_id_key');
  return async () => {
    for (const key of old) await admin.query(key.con ? `ALTER TABLE ${key.t} ADD CONSTRAINT ${key.name} ${key.def}` : key.def);
    await admin.query('ALTER TABLE aws_accounts ADD CONSTRAINT aws_accounts_org_id_key UNIQUE (org_id)');
  };
}
