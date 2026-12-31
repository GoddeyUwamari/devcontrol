/**
 * Rows from before the account was recorded, met again by a scan (M8 V1-A).
 *
 * The upserts of AWS-derived rows conflict on a key that holds the account
 * (accountKeySql). A stored row with no account does not match that key for an
 * account's own row, but still holds the older key without the account, so the
 * INSERT would fail on it. Each upsert therefore claims first: a row with no
 * account and the same natural key gets the account in scope, and is then
 * refreshed by the upsert as it always was.
 *
 * Claiming is not guessing: the scan of that account has just returned this very
 * row, and is about to replace its contents. Nothing else is claimed. Rows with no account are
 * visible only while the workspace has one connection (the database rule), so
 * with two connections there is nothing to claim. In a workspace whose rows all
 * have their account, the claim matches nothing.
 *
 * What a row holds is aws_account_ref, a reference made by the database, never
 * the account ID (the migration says why).
 *
 * BOTH SCHEMAS. This release also runs on a database without the migration:
 * deployed before it, or after its rollback. Whether the rule is there is asked
 * on the connection at hand each time and never remembered, because it can change while
 * the process runs. Without it every statement is the one from before V1-A.
 */

type Queryable = { query(text: string, values?: unknown[]): Promise<unknown> };

/** Whether this database has the account rule (admin migration 202701031200). */
export async function hasAccountRule(client: Queryable): Promise<boolean> {
  const result = (await client.query(`SELECT to_regprocedure('public.current_aws_account_ref()') IS NOT NULL AS there`)) as
    | { rows?: { there?: boolean }[] }
    | undefined;
  return result?.rows?.[0]?.there === true;
}

/**
 * The account part of an upsert's conflict key, with its comma, as the unique
 * indexes of 202701031200 write it: ON CONFLICT (organization_id, ${key}...).
 * Empty without the rule: today's key.
 */
export type AccountKeySql = '' | `(COALESCE(aws_account_ref, '')), `;
const ACCOUNT_KEY: AccountKeySql = `(COALESCE(aws_account_ref, '')), `;

export async function accountKeySql(client: Queryable): Promise<AccountKeySql> {
  return (await hasAccountRule(client)) ? ACCOUNT_KEY : '';
}

/**
 * Tables whose rows are claimed. Fixed names only: they are written into the
 * statement.
 */
export type ClaimableTable =
  | 'account_security_findings'
  | 'aws_resources'
  | 'cost_finding_detections'
  | 'organization_security_hub_state'
  | 'risk_score_history'
  | 'security_hub_findings'
  | 'soc2_control_evaluations'
  | 'soc2_evidence_observations';

/**
 * Gives the account in scope to the workspace's rows of `table` that have none
 * and match `where` (its parameters start at $2; $1 is the workspace). Run it in
 * the upsert's own transaction, just before it. Returns the account part of that
 * upsert's conflict key (accountKeySql).
 *
 * Never a GitHub App table (github_*, pipeline_*), whatever a caller passes: nothing is sent.
 */
export async function claimUnattributed(
  client: Queryable,
  table: ClaimableTable,
  organizationId: string,
  where: string,
  params: unknown[]
): Promise<AccountKeySql> {
  if (/^(github|pipeline)_/i.test(table)) return '';
  const key = await accountKeySql(client);
  if (key === '') return key;
  await client.query(
    `UPDATE ${table} SET aws_account_ref = current_aws_account_ref()
      WHERE organization_id = $1 AND aws_account_ref IS NULL AND current_aws_account_ref() IS NOT NULL
        AND aws_account_scope_is_sole() AND ${where}`,
    [organizationId, ...params]
  );
  return key;
}

/**
 * `row` without aws_account_ref, for every row read whole (SELECT *, RETURNING *)
 * that can reach a response, an export or an AI prompt: it is the server's, and
 * answers stay as they were before V1-A. It is no account ID, so a release
 * without this step shows an opaque value, never an account.
 */
export function withoutAwsAccount<T extends object>(row: T): T {
  if (!('aws_account_ref' in row)) return row;
  const { aws_account_ref: _account, ...rest } = row as T & { aws_account_ref?: unknown };
  return rest as T;
}
