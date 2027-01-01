/**
 * Which of a workspace's AWS accounts a piece of work runs in (M8 V1-B, VA-5).
 *
 * runWithAwsAccount() (config/aws-account-scope.ts) takes any twelve digits; the
 * database refuses one the workspace has no connection to, but not an ended one
 * (admin migration 202701061300). This module is the only one that may call it (a static
 * test keeps it so): it takes a connection ID (aws_accounts.id), never an AWS
 * account ID, checks on the server that the connection is the workspace's and is
 * active, and then uses the account of the row it read, never a caller's value.
 *
 * aws_accounts has no row level security: `org_id = $1` in each query below is
 * what keeps another workspace's connection out. The workspace tag is set as well,
 * for the transaction only, so the read has the workspace's own context.
 *
 * If the connection ends after the check, the fences (aws-connection-fence.ts)
 * refuse the writes.
 */
import type { PoolClient } from 'pg';
import { runWithAwsAccount, workspaceTagSql } from '../config/aws-account-scope';
import { requestContext } from '../config/database';
import { ELIGIBLE_AWS_ACCOUNT_STATUS, type AwsAccountRow, type AwsAccountsQueryable } from '../repositories/aws-accounts.repository';

/** What the check borrows its own connection from: the application pool. */
export interface AccountSelectionSource {
  connect(): Promise<PoolClient>;
}

const TWELVE_DIGITS = /^[0-9]{12}$/;
const ACCOUNT_COLUMNS = 'id, org_id, account_id, role_arn, external_id, region, nickname, status, connected_at';

/**
 * The one refusal: an unknown, malformed or inactive connection, or another
 * workspace's. It never says which, and holds no ID.
 */
export class AwsAccountNotInWorkspaceError extends Error {
  readonly code = 'AWS_ACCOUNT_NOT_IN_WORKSPACE';

  constructor() {
    super('AWS_ACCOUNT_NOT_IN_WORKSPACE: the AWS connection is not an active connection of this workspace');
    this.name = 'AwsAccountNotInWorkspaceError';
  }
}

export function isAwsAccountNotInWorkspace(err: unknown): err is AwsAccountNotInWorkspaceError {
  return err instanceof AwsAccountNotInWorkspaceError;
}

/**
 * The workspace's active accounts in the one order used everywhere (founder
 * decision V-4): connect date, those without one last, then ID.
 */
export async function listEligibleAwsAccounts(db: AwsAccountsQueryable, organizationId: string): Promise<AwsAccountRow[]> {
  const { rows } = await db.query(
    `SELECT ${ACCOUNT_COLUMNS} FROM aws_accounts
      WHERE org_id = $1 AND status = $2
      ORDER BY connected_at ASC NULLS LAST, id ASC`,
    [organizationId, ELIGIBLE_AWS_ACCOUNT_STATUS]
  );
  return rows;
}

/**
 * The primary account (V-3): the first of that order. Worked out on every use, so
 * the next account takes over as soon as the first one ends.
 */
export function primaryAwsAccount(accounts: readonly AwsAccountRow[]): AwsAccountRow | null {
  return accounts[0] ?? null;
}

/** `fn` in a short transaction of its own, tagged for the workspace. */
async function inWorkspace<T>(source: AccountSelectionSource, organizationId: string, fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await source.connect();
  try {
    await client.query('BEGIN');
    await client.query(workspaceTagSql({ local: true }), [organizationId]);
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/** The workspace's active accounts, read on a connection of their own. */
export function readEligibleAwsAccounts(source: AccountSelectionSource, organizationId: string): Promise<AwsAccountRow[]> {
  return inWorkspace(source, organizationId, (client) => listEligibleAwsAccounts(client, organizationId));
}

/**
 * `fn` about the account of a row read above. Outside any request: its connection
 * was tagged before this account was chosen, so nothing in `fn` may use it.
 */
function enter<T>(row: AwsAccountRow | undefined, fn: (account: AwsAccountRow) => Promise<T>): Promise<T> {
  const awsAccountId = row?.account_id;
  if (!row || typeof awsAccountId !== 'string' || !TWELVE_DIGITS.test(awsAccountId)) throw new AwsAccountNotInWorkspaceError();
  return requestContext.exit(() => runWithAwsAccount(awsAccountId, () => fn(row)));
}

/**
 * `fn`, and everything it awaits, about the AWS account of one connection of the
 * workspace. Refuses with AwsAccountNotInWorkspaceError, before `fn` runs, unless
 * `connectionId` is an active connection of `organizationId`. `fn` gets the row
 * the check read.
 */
export async function runInAwsAccount<T>(
  source: AccountSelectionSource,
  organizationId: string,
  connectionId: string,
  fn: (account: AwsAccountRow) => Promise<T>
): Promise<T> {
  const row = await inWorkspace(source, organizationId, async (client) => {
    const { rows } = await client.query<AwsAccountRow>(
      `SELECT ${ACCOUNT_COLUMNS} FROM aws_accounts
        WHERE id::text = $2 AND org_id = $1 AND status = $3`,
      [organizationId, connectionId, ELIGIBLE_AWS_ACCOUNT_STATUS]
    );
    return rows[0];
  });
  return enter(row, fn);
}

/**
 * `fn` about the workspace's primary account: the weekly email and scheduled
 * reports, which cover one account (V-1). With no active account `fn` runs with
 * none chosen, as it always did, and says itself that none is connected.
 */
export async function runInPrimaryAwsAccount<T>(source: AccountSelectionSource, organizationId: string, fn: () => Promise<T>): Promise<T> {
  const primary = primaryAwsAccount(await readEligibleAwsAccounts(source, organizationId));
  return primary ? enter(primary, fn) : fn();
}
