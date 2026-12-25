/**
 * The one definition of an ACTIVE workspace (soft-delete PR 1): its
 * organizations row has is_active = true and deleted_at IS NULL.
 *
 * Deleting a workspace is a soft delete: its rows stay. So background work must
 * leave a deleted workspace out by asking for an active one, in two places:
 *
 *   selection   every scheduled job that picks organizations uses
 *               ACTIVE_WORKSPACE_SQL (or excludeInactiveOrganizationSql on
 *               another table);
 *   execution   the workspace can be deleted after it was picked, so work also
 *               checks again: isActiveWorkspace() before AWS calls, and
 *               assertActiveWorkspaceForWrite() inside a write transaction.
 *
 * backend/src/__tests__/job-demo-exclusion.static.test.ts fails when a scheduled
 * job neither applies the rule nor is a reviewed exception with a written reason.
 * The demo workspace is a separate rule (demo/demo-workspace.ts).
 */
import type { ClientBase, Pool, PoolClient } from 'pg';

/** For a query that reads `organizations` under the alias `o`. A NULL is_active is not active. */
export const ACTIVE_WORKSPACE_SQL = 'o.is_active = true AND o.deleted_at IS NULL';

/** A column reference: `column` or `table.column`, plain lowercase identifiers only. */
const COLUMN_REFERENCE = /^[a-z_][a-z0-9_]*(\.[a-z_][a-z0-9_]*)?$/;

/**
 * For a query on a table keyed by an organization id column (not `organizations`
 * itself): leaves out the rows of a deleted or inactive workspace. A NULL
 * organization id (platform rows) is kept, as excludeDemoOrganizationSql keeps it.
 *
 * `organizationIdColumn` is interpolated into SQL, so it must be a literal
 * column reference written in code: anything else throws.
 */
export function excludeInactiveOrganizationSql(organizationIdColumn: string): string {
  if (!COLUMN_REFERENCE.test(organizationIdColumn)) {
    throw new Error(`excludeInactiveOrganizationSql: not a column reference: ${JSON.stringify(organizationIdColumn)}`);
  }
  return `NOT EXISTS (SELECT 1 FROM organizations inactive_org WHERE inactive_org.id = ${organizationIdColumn}`
    + ' AND (inactive_org.is_active IS NOT TRUE OR inactive_org.deleted_at IS NOT NULL))';
}

/** The workspace was deleted or deactivated: the work stops and writes nothing. */
export class WorkspaceNotActiveError extends Error {
  readonly code = 'WORKSPACE_NOT_ACTIVE';

  constructor(readonly organizationId: string) {
    super(`WORKSPACE_NOT_ACTIVE: org ${organizationId} is deleted or inactive; nothing was written`);
    this.name = 'WorkspaceNotActiveError';
  }
}

export function isWorkspaceNotActive(err: unknown): err is WorkspaceNotActiveError {
  return err instanceof WorkspaceNotActiveError;
}

const ACTIVE_WORKSPACE_ROW_SQL = `SELECT 1 FROM organizations o WHERE o.id = $1 AND ${ACTIVE_WORKSPACE_SQL}`;

/**
 * Whether the workspace is active now: a plain read, for before AWS work. It
 * locks nothing, so a write still needs assertActiveWorkspaceForWrite(). A failed
 * read is thrown, never answered as "active".
 */
export async function isActiveWorkspace(db: Pick<Pool | PoolClient, 'query'>, organizationId: string): Promise<boolean> {
  const { rows } = await db.query(ACTIVE_WORKSPACE_ROW_SQL, [organizationId]);
  return rows.length > 0;
}

/**
 * Inside the caller's open transaction: whether the workspace is active, and if
 * so its row is locked FOR KEY SHARE until the transaction ends. Deleting a
 * workspace locks the row FOR UPDATE, so a guarded write either commits before
 * the delete or sees it. Ordinary updates of the row (billing, settings) neither
 * wait for this lock nor block it.
 *
 * In a transaction that also takes the organization's connection lock
 * (services/aws-connection-fence.ts), take that lock FIRST, as delete does.
 */
export async function lockActiveWorkspace(client: Pick<ClientBase, 'query'>, organizationId: string): Promise<boolean> {
  const { rows } = await client.query(`${ACTIVE_WORKSPACE_ROW_SQL} FOR KEY SHARE`, [organizationId]);
  return rows.length > 0;
}

/** lockActiveWorkspace(), throwing WorkspaceNotActiveError when it is not active; the caller rolls back. */
export async function assertActiveWorkspaceForWrite(client: Pick<ClientBase, 'query'>, organizationId: string): Promise<void> {
  if (!(await lockActiveWorkspace(client, organizationId))) throw new WorkspaceNotActiveError(organizationId);
}
