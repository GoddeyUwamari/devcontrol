/**
 * Multi-region default-on PR-2: per-workspace defaults for a NEW workspace, applied inside the
 * transaction that creates it (founder rulings FD-A…FD-H; design:
 * review-logs/multi-region/pr2-signup-seed-inventory.md §2, §9).
 *
 * The only default today is multi_region_discovery. It is written by the database function
 * public.seed_new_org_feature_flags(uuid) (admin migration 202612091200, SECURITY DEFINER, EXECUTE
 * for the application role only). The function writes nothing unless ALL of these hold:
 *   - its argument equals the session's tenant tag app.current_organization_id (FD-5);
 *   - the platform switch has global_enabled AND new_org_default;
 *   - the workspace was created in the last 10 minutes;
 *   - the workspace has no row yet (ON CONFLICT DO NOTHING: a stored choice is never changed).
 * This module never reads or writes a flag table itself.
 *
 * Contract for callers (AuthService.register, OrganizationService.createOrganization):
 *   - call it on the SAME client that inserted the workspace, inside that open transaction,
 *     after the membership insert and before COMMIT, with the id the INSERT returned. Never
 *     through `pool` (a different connection, outside the transaction) and never with the
 *     caller's current workspace;
 *   - ignore the result: it never changes the response, and the workspace is created either way.
 *
 * Inside one savepoint, in this order:
 *   1. read the tag the connection holds now (on these connections: unset or '');
 *   2. set the tag to the new workspace, transaction-locally;
 *   3. call the seed function;
 *   4. put the previous tag back (transaction-locally) and check it, BEFORE the release, so no
 *      later statement of the transaction runs as the new workspace;
 *   5. release the savepoint.
 * A tag that was never set reads as NULL until set_config first runs on the session. After
 * that PostgreSQL can only bring it back to '' (even ROLLBACK TO SAVEPOINT leaves ''), the same
 * state the pool's release reset leaves (config/database.ts). For a NULL previous tag, '' counts
 * as restored. Any other previous value is restored exactly.
 *
 * On any error inside the savepoint (FD-A): ROLLBACK TO SAVEPOINT. That undoes the seed and the
 * tag change and keeps the outer transaction usable. Then check that the tag is back, release,
 * log one line (FD-D, amended in fix round 1 FR-2): the error's SQLSTATE when its `code` is
 * exactly five digits or capital letters (e.g. 42501, 42883, 57014), otherwise the error's
 * name. Never its message, detail, parameters or any id or email. Then return 'failed'. The
 * workspace stays OFF: a missing row is never ON. If the savepoint cannot be rolled back, or the
 * tag is not back, this throws, and the creation fails rather than commit in an unknown state.
 */
import type { PoolClient } from 'pg';

export type NewWorkspaceDefaultsResult = 'seeded' | 'not_seeded' | 'failed';
export type NewWorkspaceDefaultsLogLabel = '[Signup]' | '[Organizations]';

const SAVEPOINT = 'new_workspace_defaults';
const READ_TAG_SQL = "SELECT current_setting('app.current_organization_id', true) AS tag";
const SET_TAG_LOCAL_SQL = "SELECT set_config('app.current_organization_id', $1, true)";
const SEED_SQL = 'SELECT public.seed_new_org_feature_flags($1::uuid) AS seeded';

/** The tag is not back to its value before the seed; nothing may run under the new workspace. */
export class TenantTagNotRestoredError extends Error {
  constructor() {
    super('The tenant tag was not restored after seeding new-workspace defaults');
    this.name = 'TenantTagNotRestoredError';
  }
}

async function readTag(client: PoolClient): Promise<string | null> {
  const { rows } = await client.query(READ_TAG_SQL);
  const tag = rows[0]?.tag;
  return typeof tag === 'string' ? tag : null;
}

/** A PostgreSQL SQLSTATE: exactly five digits or capital letters. Carries no data. */
const SQLSTATE = /^[0-9A-Z]{5}$/;

/** What the failure line may say about the error: its SQLSTATE if it has one, else its name. */
function failureReason(error: unknown): string {
  if (!(error instanceof Error)) return 'unknown error';
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' && SQLSTATE.test(code) ? code : error.name;
}

/** NULL can only come back as '' once set_config has run on the session (see above). */
function isRestored(actual: string | null, previous: string | null): boolean {
  return actual === previous || (previous === null && actual === '');
}

export async function seedNewWorkspaceDefaults(
  client: PoolClient,
  organizationId: string,
  logLabel: NewWorkspaceDefaultsLogLabel
): Promise<NewWorkspaceDefaultsResult> {
  // Outside a transaction, or in an aborted one, this throws: the caller rolls back.
  await client.query(`SAVEPOINT ${SAVEPOINT}`);
  let previous: string | null | undefined;
  try {
    previous = await readTag(client);
    await client.query(SET_TAG_LOCAL_SQL, [organizationId]);
    const { rows } = await client.query(SEED_SQL, [organizationId]);
    await client.query(SET_TAG_LOCAL_SQL, [previous ?? '']);
    if (!isRestored(await readTag(client), previous)) throw new TenantTagNotRestoredError();
    await client.query(`RELEASE SAVEPOINT ${SAVEPOINT}`);
    return rows[0]?.seeded === true ? 'seeded' : 'not_seeded';
  } catch (error: unknown) {
    await client.query(`ROLLBACK TO SAVEPOINT ${SAVEPOINT}`);
    const tag = await readTag(client);
    // previous is undefined only if the very first read failed, before any tag change.
    if (tag === organizationId || (previous !== undefined && !isRestored(tag, previous))) {
      throw new TenantTagNotRestoredError();
    }
    await client.query(`RELEASE SAVEPOINT ${SAVEPOINT}`);
    console.error(`${logLabel} new_workspace_defaults_failed (${failureReason(error)})`);
    return 'failed';
  }
}
