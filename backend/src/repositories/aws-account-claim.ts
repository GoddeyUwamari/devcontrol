/**
 * Rows from before the account was recorded, met again by a scan (M8 V1-A).
 *
 * The upserts of AWS-derived rows conflict on a key that holds the account
 * (ACCOUNT_KEY). A stored row with no account does not match that key for an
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
 */

/** The account part of the account keys, as the unique indexes of 202701031200 write it. */
export const ACCOUNT_KEY = `(COALESCE(aws_account_id, ''))`;

/**
 * The account in scope, for SQL on a table with no row level security, and the
 * matching filter: the same rule as the database's row policies.
 */
export const ACCOUNT_IN_SCOPE_SQL = `(aws_account_id = (SELECT current_aws_account_scope())
        OR ((aws_account_id IS NULL OR (SELECT current_aws_account_scope()) IS NULL) AND (SELECT aws_account_scope_is_sole())))`;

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
 * the upsert's own transaction, just before it.
 */
export async function claimUnattributed(
  client: { query(text: string, values?: unknown[]): Promise<unknown> },
  table: ClaimableTable,
  organizationId: string,
  where: string,
  params: unknown[]
): Promise<void> {
  await client.query(
    `UPDATE ${table} SET aws_account_id = current_aws_account_scope()
      WHERE organization_id = $1 AND aws_account_id IS NULL AND current_aws_account_scope() IS NOT NULL
        AND aws_account_scope_is_sole() AND ${where}`,
    [organizationId, ...params]
  );
}

/**
 * `row` without aws_account_id, for every row read whole (SELECT *, RETURNING *)
 * that can reach a response, an export or an AI prompt. The full account ID is
 * the server's: members see the nickname and the last four digits only.
 */
export function withoutAwsAccount<T extends object>(row: T): T {
  if (!('aws_account_id' in row)) return row;
  const { aws_account_id: _account, ...rest } = row as T & { aws_account_id?: unknown };
  return rest as T;
}
