/**
 * The AWS account a piece of work is about (M8 V1-A), beside its workspace.
 *
 * The database enforces it (admin migration 202701031200_add_aws_account_scope):
 * every AWS-derived table shows, changes and stamps only rows of the account in
 * scope. The scope of a statement is, in this order:
 *
 *   1. app.current_aws_account_id on its connection. Set for one transaction by
 *      the fences (stampAwsAccount), from the connection whose credentials
 *      fetched the data, and for a session by workspaceTagSql() inside
 *      runWithAwsAccount();
 *   2. otherwise the workspace's only active account;
 *   3. with two or more and no choice, an error from the database (SQLSTATE
 *      DC409). Never a default.
 *
 * With one connected account nothing calls runWithAwsAccount, and every
 * statement here is exactly the one it was before V1-A.
 *
 * This module imports nothing from the app, so any module can use it.
 */
import { AsyncLocalStorage } from 'async_hooks';

export const WORKSPACE_TAG_NAME = 'app.current_organization_id';
export const AWS_ACCOUNT_TAG_NAME = 'app.current_aws_account_id';

/** The database's SQLSTATE for "several AWS accounts and none chosen". */
export const AWS_ACCOUNT_SCOPE_REQUIRED_SQLSTATE = 'DC409';

const TWELVE_DIGITS = /^[0-9]{12}$/;
const chosenAccount = new AsyncLocalStorage<string>();

/**
 * `fn`, and everything it awaits, about one AWS account of the workspace.
 * `awsAccountId` must come from the workspace's own connection row, never from
 * a request: the caller has checked that the workspace holds it.
 */
export function runWithAwsAccount<T>(awsAccountId: string, fn: () => T): T {
  // Never the value in the message: it is an AWS account ID.
  if (!TWELVE_DIGITS.test(awsAccountId)) throw new TypeError('runWithAwsAccount needs a 12-digit AWS account ID');
  return chosenAccount.run(awsAccountId, fn);
}

/** The account chosen by the enclosing runWithAwsAccount, if any. */
export function chosenAwsAccountId(): string | undefined {
  return chosenAccount.getStore();
}

/**
 * The statement that tags a connection with the workspace ($1), and with the
 * chosen AWS account when there is one. The one place it is written: a static
 * test keeps it so. `local`: until the transaction ends, not the session.
 */
export function workspaceTagSql({ local = false }: { local?: boolean } = {}): string {
  const account = chosenAccount.getStore();
  // Twelve digits (checked above), so safe to write into the statement; the parameters stay [organizationId].
  const accountTag = account === undefined ? '' : `, set_config('${AWS_ACCOUNT_TAG_NAME}', '${account}', ${local})`;
  return `SELECT set_config('${WORKSPACE_TAG_NAME}', $1, ${local})${accountTag}`;
}

/** The statement that takes both tags off a connection before it is given back. */
export function workspaceUntagSql(): string {
  const accountTag = chosenAccount.getStore() === undefined ? '' : `, set_config('${AWS_ACCOUNT_TAG_NAME}', '', false)`;
  return `SELECT set_config('${WORKSPACE_TAG_NAME}', '', false)${accountTag}`;
}

/**
 * Until the current transaction ends, every AWS-derived row written on `client`
 * belongs to `awsAccountId`, and only that account's rows are visible. For the
 * fences: the account of the connection the work started with. An ID that is
 * not twelve digits changes nothing (the workspace's only account applies).
 */
export async function stampAwsAccount(
  client: { query(text: string, values?: unknown[]): Promise<unknown> },
  awsAccountId: string | null | undefined
): Promise<void> {
  if (!awsAccountId || !TWELVE_DIGITS.test(awsAccountId)) return;
  await client.query(`SELECT set_config('${AWS_ACCOUNT_TAG_NAME}', $1, true)`, [awsAccountId]);
}
