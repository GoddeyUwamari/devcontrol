/**
 * The one way to find an organization's AWS account (multi-region plan M2,
 * S3a-1's repository part).
 *
 * WHICH ACCOUNT (M8 V1-A). A caller working for one chosen account names it: the
 * fences pass the account the work started with, and everything inside
 * runWithAwsAccount() (config/aws-account-scope.ts) gets that one. Only that
 * account's row is then a candidate. With no choice the rule below applies,
 * which is the whole rule for a workspace with one connection.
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

import { chosenAwsAccountId } from '../config/aws-account-scope';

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

function identityPart(identity: string, index: number): string | undefined {
  try {
    const parts: unknown = JSON.parse(identity);
    return Array.isArray(parts) && typeof parts[index] === 'string' ? parts[index] : undefined;
  } catch {
    return undefined;
  }
}

/** The connection ID (aws_accounts.id) inside an awsConnectionIdentity(); undefined when it holds none. */
export function awsConnectionIdOfIdentity(identity: string): string | undefined {
  return identityPart(identity, 0);
}

/** The AWS account inside an awsConnectionIdentity(); undefined when it holds none. */
export function awsAccountIdOfIdentity(identity: string): string | undefined {
  return identityPart(identity, 1);
}

/** The eligibility predicate, in SQL. A NULL status is not eligible. */
const ELIGIBLE = `status = '${ELIGIBLE_AWS_ACCOUNT_STATUS}'`;

const ACCOUNT_COLUMNS = 'id, org_id, account_id, role_arn, external_id, region, nickname, status, connected_at';

/**
 * The organization's one eligible account, or null when it has none. Throws
 * AwsAccountAmbiguousError when it has more than one.
 */
export async function findEligibleAwsAccount(
  db: AwsAccountsQueryable,
  organizationId: string,
  awsAccountId: string | undefined = chosenAwsAccountId()
): Promise<AwsAccountRow | null> {
  const { rows } = await db.query(
    `SELECT ${ACCOUNT_COLUMNS} FROM aws_accounts WHERE org_id = $1 AND ${ELIGIBLE}`,
    [organizationId]
  );
  return selectOne(organizationId, rows, awsAccountId);
}

/**
 * The organization's connection `connectionId` while it is eligible, or null. Only
 * for work already tied to that one connection (a remediation run): how many
 * others the organization has makes no difference, and none is ever used instead.
 */
export async function findEligibleAwsConnection(db: AwsAccountsQueryable, organizationId: string, connectionId: string): Promise<AwsAccountRow | null> {
  const { rows } = await db.query(
    `SELECT ${ACCOUNT_COLUMNS} FROM aws_accounts WHERE org_id = $1 AND id = $2 AND ${ELIGIBLE}`,
    [organizationId, connectionId]
  );
  return rows[0] ?? null;
}

/** The selection rule itself: the chosen account, or exactly one eligible account; none; or a refusal. */
function selectOne(organizationId: string, rows: AwsAccountRow[], awsAccountId: string | undefined): AwsAccountRow | null {
  const eligible = awsAccountId === undefined ? rows : rows.filter((row) => row.account_id === awsAccountId);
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
 * Retires the organization's AWS connection when its workspace is deleted, inside
 * the caller's transaction, which must hold the organization's connection lock
 * EXCLUSIVE (withConnectionChange, services/aws-connection-fence.ts). The row is
 * kept with status 'disconnected', so it is no longer eligible: every fence, scan
 * and reader then treats the organization as not connected. Returns how many rows
 * were retired; zero (nothing connected) is normal.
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
  return { account: selectOne(organizationId, eligible, chosenAwsAccountId()), ineligibleStatuses };
}
