/**
 * The one way to find an organization's AWS account (multi-region plan M2,
 * S3a-1's repository part).
 *
 * Selection rule: collect the organization's ELIGIBLE accounts. Exactly one
 * is used. None fails closed as AWS_NOT_CONNECTED; more than one fails closed
 * as AWS_ACCOUNT_AMBIGUOUS. No caller picks by row order, LIMIT 1 or newest
 * first: until S3a lifts it, a second eligible account is an error, never a
 * guess.
 *
 * Eligible means status = 'active', the only status the connect flow writes
 * (POST /api/aws/accounts, routes/aws.routes.ts:254-256). It is the rule the
 * cost, remediation, CloudWatch, onboarding and cron readers already applied
 * (aws-cost.service.ts:397, remediation.service.ts:310,
 * cloudwatch.service.ts:684 and :2192, onboarding.service.ts:468,
 * resourceDiscovery.job.ts:251); the client factory, AI chat, Services page
 * and readiness readers read any status before M2.
 *
 * aws_accounts has no RLS (S3a audit §1.1): every query here filters org_id
 * explicitly.
 */

/** The only aws_accounts.status an account is used with. */
export const ELIGIBLE_AWS_ACCOUNT_STATUS = 'active';

export const AWS_NOT_CONNECTED = 'AWS_NOT_CONNECTED';
export const AWS_ACCOUNT_AMBIGUOUS = 'AWS_ACCOUNT_AMBIGUOUS';

/** What a caller is told, with HTTP 409, when its organization has more than one eligible account. */
export const AWS_ACCOUNT_AMBIGUOUS_MESSAGE = 'Multiple AWS accounts are not yet supported.';

export interface AwsAccountRow {
  id: string;
  org_id: string;
  account_id: string | null;
  role_arn: string;
  external_id: string | null;
  region: string | null;
  nickname: string | null;
  status: string | null;
  connected_at: Date | null;
}

/** A pool, a pool client, or the ambient request client. */
export interface AwsAccountsQueryable {
  query(text: string, values?: unknown[]): Promise<{ rows: any[] }>;
}

/** The organization has no eligible AWS account. */
export class AwsAccountNotConnectedError extends Error {
  readonly code = AWS_NOT_CONNECTED;

  constructor(organizationId: string) {
    super(`${AWS_NOT_CONNECTED}: org ${organizationId} has not connected an AWS account (no eligible AWS account)`);
    this.name = 'AwsAccountNotConnectedError';
  }
}

/** The organization has more than one eligible AWS account, which nothing supports yet. */
export class AwsAccountAmbiguousError extends Error {
  readonly code = AWS_ACCOUNT_AMBIGUOUS;

  constructor(organizationId: string, count: number) {
    super(`${AWS_ACCOUNT_AMBIGUOUS}: org ${organizationId} has ${count} eligible AWS accounts; multiple AWS accounts are not yet supported`);
    this.name = 'AwsAccountAmbiguousError';
  }
}

/**
 * Whether `err` is "no eligible account", by its class. Never by its message:
 * AssumeRole failures (aws-client-factory.service.ts AwsAssumeRoleFailedError)
 * and a row missing its external_id carry the same AWS_NOT_CONNECTED prefix,
 * and those are a connected account's real failures.
 */
export function isAwsAccountNotConnected(err: unknown): err is AwsAccountNotConnectedError {
  return err instanceof AwsAccountNotConnectedError;
}

export function isAwsAccountAmbiguous(err: unknown): err is AwsAccountAmbiguousError {
  return err instanceof AwsAccountAmbiguousError;
}

/** The region an account with no recorded region is scanned in. */
export const DEFAULT_HOME_REGION = 'us-east-1';

/**
 * The account's home region, the one region discovery scans: its recorded
 * region, or DEFAULT_HOME_REGION when none is recorded. The client factory
 * builds the scan's clients in it, and readers that report the scanned region
 * use the same rule.
 */
export function homeRegionOf(account: Pick<AwsAccountRow, 'region'>): string {
  return account.region ?? DEFAULT_HOME_REGION;
}

/**
 * What a cached answer about an account depends on: the connection row (a
 * reconnect is a new row, even for the same AWS account), the role assumed (its
 * permissions decide what can be read), the AWS account and the home region.
 * external_id only gates AssumeRole, so it changes no answer and stays out. JSON,
 * because an ARN contains the separators a joined string would use.
 */
export function awsConnectionIdentity(account: Pick<AwsAccountRow, 'id' | 'account_id' | 'role_arn' | 'region'>): string {
  return JSON.stringify([account.id, account.account_id, account.role_arn, homeRegionOf(account)]);
}

/** The eligibility predicate, in SQL. A NULL status is not eligible. */
const ELIGIBLE = `status = '${ELIGIBLE_AWS_ACCOUNT_STATUS}'`;

const ACCOUNT_COLUMNS = 'id, org_id, account_id, role_arn, external_id, region, nickname, status, connected_at';

/**
 * The organization's one eligible account, or null when it has none. Throws
 * AwsAccountAmbiguousError when it has more than one.
 */
export async function findEligibleAwsAccount(db: AwsAccountsQueryable, organizationId: string): Promise<AwsAccountRow | null> {
  const { rows } = await db.query(
    `SELECT ${ACCOUNT_COLUMNS} FROM aws_accounts WHERE org_id = $1 AND ${ELIGIBLE}`,
    [organizationId]
  );
  return selectOne(organizationId, rows);
}

/** The selection rule itself: exactly one eligible account, none, or a refusal. */
function selectOne(organizationId: string, eligible: AwsAccountRow[]): AwsAccountRow | null {
  if (eligible.length > 1) throw new AwsAccountAmbiguousError(organizationId, eligible.length);
  return eligible[0] ?? null;
}

/**
 * The organization's one eligible account. Throws AwsAccountNotConnectedError
 * when it has none and AwsAccountAmbiguousError when it has more than one.
 */
export async function requireEligibleAwsAccount(db: AwsAccountsQueryable, organizationId: string): Promise<AwsAccountRow> {
  const account = await findEligibleAwsAccount(db, organizationId);
  if (!account) throw new AwsAccountNotConnectedError(organizationId);
  return account;
}

/**
 * Records the connection just saved in workspace_aws_accounts, the per-account copy
 * of aws_accounts (admin migration 202701041200), inside the transaction that
 * inserted it (withConnectionChange, services/aws-connection-fence.ts, which also
 * sets the workspace row level security needs). `accountId` and `nickname` are the
 * values the insert returned.
 *
 * An account the workspace already has a row for (on its bill, or connected before)
 * reuses that row and its UUID. It becomes the primary account unless the workspace
 * has one. Not behind a savepoint: an error must undo the connection too, so the two
 * tables never disagree.
 */
export async function recordConnectedAccount(
  client: { query(text: string, values?: unknown[]): Promise<unknown> },
  organizationId: string,
  accountId: string,
  nickname: string | null
): Promise<void> {
  await client.query(
    `INSERT INTO workspace_aws_accounts AS w
       (organization_id, aws_account_id, state, nickname, is_primary, first_connected_at, first_seen_source)
     VALUES ($1, $2, 'connected', $3,
             NOT EXISTS (SELECT 1 FROM workspace_aws_accounts p WHERE p.organization_id = $1 AND p.is_primary),
             NOW(), 'connect')
     ON CONFLICT (organization_id, aws_account_id) DO UPDATE
        SET state = 'connected', nickname = EXCLUDED.nickname,
            is_primary = w.is_primary OR EXCLUDED.is_primary,
            first_connected_at = COALESCE(w.first_connected_at, EXCLUDED.first_connected_at),
            disconnected_at = NULL, updated_at = NOW()`,
    [organizationId, accountId, nickname]
  );
}

/**
 * Records accounts seen on the workspace's bill in workspace_aws_accounts, inside
 * the caller's fenced transaction (services/linked-account-recorder.ts, its only
 * caller). An account that already has a row, in any state, is left exactly as it
 * is: a bill never changes a connection. So 'billing_visible' means "was on the
 * bill at some time", not "is on it now". The demo workspace may hold no row and
 * gets none. Returns how many were new.
 */
export async function recordBilledAccounts(
  client: { query(text: string, values?: unknown[]): Promise<{ rowCount: number | null }> },
  organizationId: string,
  accountIds: readonly string[]
): Promise<number> {
  const { rowCount } = await client.query(
    `INSERT INTO workspace_aws_accounts (organization_id, aws_account_id, state, first_seen_source)
     SELECT $1, id, 'billing_visible', 'billing' FROM unnest($2::text[]) AS id
      WHERE NOT EXISTS (SELECT 1 FROM organizations o WHERE o.id = $1 AND o.is_demo)
      ORDER BY id
     ON CONFLICT (organization_id, aws_account_id) DO NOTHING`,
    [organizationId, accountIds]
  );
  return rowCount ?? 0;
}

/**
 * Retires the organization's AWS connection when its workspace is deleted, inside
 * the caller's transaction, which must hold the organization's connection lock
 * EXCLUSIVE (withConnectionChange, services/aws-connection-fence.ts). The row is
 * kept with status 'disconnected', so it is no longer eligible: every fence, scan
 * and reader then treats the organization as not connected. Returns how many rows
 * were retired; zero (nothing connected) is normal.
 *
 * The account's row in workspace_aws_accounts becomes 'disconnected' in the same
 * transaction. An error there undoes the deletion; how many rows it changed is not
 * checked, because a mismatch in that copy must never stop a workspace from closing.
 *
 * The row still holds UNIQUE(org_id) and UNIQUE(account_id), so no workspace can
 * connect this AWS account until that row is released (a later change).
 */
export async function retireConnection(
  client: { query(text: string, values?: unknown[]): Promise<{ rowCount: number | null }> },
  organizationId: string,
  requestedByUserId: string
): Promise<number> {
  const { rowCount } = await client.query(
    `UPDATE aws_accounts
        SET status = 'disconnected', disconnected_at = NOW(),
            disconnect_requested_at = NOW(), disconnect_requested_by = $2
      WHERE org_id = $1 AND status IN ('active', 'disconnecting')`,
    [organizationId, requestedByUserId]
  );
  await client.query(
    `UPDATE workspace_aws_accounts
        SET state = 'disconnected', is_primary = false, disconnected_at = NOW(), updated_at = NOW()
      WHERE organization_id = $1 AND state = 'connected'`,
    [organizationId]
  );
  return rowCount ?? 0;
}

/**
 * The unique constraints that mean "this AWS account is already connected
 * somewhere", each with the database that reports it:
 *   aws_accounts_account_id_unique  production (the full constraint, checked first)
 *   aws_accounts_live_account_uidx  production (live rows only, 202611051200)
 *   aws_accounts_account_id_key     the local stack and the test fixture
 */
const AWS_ACCOUNT_IN_USE_CONSTRAINTS: ReadonlySet<string> = new Set([
  'aws_accounts_account_id_unique',
  'aws_accounts_live_account_uidx',
  'aws_accounts_account_id_key',
]);

/**
 * Whether `err` is Postgres refusing an AWS account that another row already
 * holds. By SQLSTATE and constraint name only: the error's `detail` holds the
 * account ID and must not be read, logged or returned.
 */
export function isAwsAccountInUseViolation(err: unknown): boolean {
  const { code, constraint } = (err ?? {}) as { code?: unknown; constraint?: unknown };
  return code === '23505' && typeof constraint === 'string' && AWS_ACCOUNT_IN_USE_CONSTRAINTS.has(constraint);
}

/**
 * How many eligible accounts the organization has. Selects none of them, so
 * it does not fail on more than one.
 */
export async function countEligibleAwsAccounts(db: AwsAccountsQueryable, organizationId: string): Promise<number> {
  const { rows } = await db.query(
    `SELECT COUNT(*)::int AS eligible FROM aws_accounts WHERE org_id = $1 AND ${ELIGIBLE}`,
    [organizationId]
  );
  return rows[0].eligible;
}

/**
 * Whether the organization has at least one eligible account. Selects none of
 * them, so it does not fail on more than one.
 */
export async function hasEligibleAwsAccount(db: AwsAccountsQueryable, organizationId: string): Promise<boolean> {
  const { rows } = await db.query(
    `SELECT id FROM aws_accounts WHERE org_id = $1 AND ${ELIGIBLE}`,
    [organizationId]
  );
  return rows.length > 0;
}

/**
 * The organization's one eligible account (the same rule as
 * findEligibleAwsAccount()) and, in the same read, the statuses of its rows
 * that are not eligible, for reporting why nothing was selected. Throws
 * AwsAccountAmbiguousError when it has more than one eligible account.
 */
export async function readAwsAccountConnection(
  db: AwsAccountsQueryable,
  organizationId: string
): Promise<{ account: AwsAccountRow | null; ineligibleStatuses: Array<string | null> }> {
  const { rows } = await db.query(`SELECT ${ACCOUNT_COLUMNS} FROM aws_accounts WHERE org_id = $1`, [organizationId]);
  const eligible = rows.filter((row: AwsAccountRow) => row.status === ELIGIBLE_AWS_ACCOUNT_STATUS);
  const ineligibleStatuses = rows
    .filter((row: AwsAccountRow) => row.status !== ELIGIBLE_AWS_ACCOUNT_STATUS)
    .map((row: AwsAccountRow) => row.status ?? null)
    .sort((a: string | null, b: string | null) => (a === b ? 0 : a === null ? -1 : b === null ? 1 : a < b ? -1 : 1));
  return { account: selectOne(organizationId, eligible), ineligibleStatuses };
}
