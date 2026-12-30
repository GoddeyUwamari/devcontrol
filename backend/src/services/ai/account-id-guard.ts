/**
 * The outbound account-ID guard (MA-D13, founder rulings 2026-12-25): the last
 * step before any request leaves for the AI provider. model-client.ts sends
 * only what guardModelRequest() returns, on every route.
 *
 * It reads the workspace's own AWS account IDs from its connection rows, in
 * every status (a retired connection's ID is still the customer's), and
 * shortens every mention in the request (utils/awsAccountId.ts
 * maskAccountIds()). hideAwsAccountIds() already does this for the IDs a call
 * site's data names; the guard also covers what that cannot see: a retired
 * account, a context whose account lookup failed, a question the customer
 * typed.
 *
 * It fails closed. When the IDs can't be read in time, a connection's ID can't
 * be told, or an ID is still in the finished request, guardModelRequest()
 * throws and nothing is sent; every call site then uses its existing fallback.
 *
 * Only the caller's workspace is read (aws_accounts has no RLS, so org_id is
 * explicit). The IDs are never logged, cached, returned or put in an error.
 */
import type Anthropic from '@anthropic-ai/sdk';
import { pool } from '../../config/database';
import { maskAccountIds, mentionsAccountId, parseAccountIdFromArn, parseAwsAccountId } from '../../utils/awsAccountId';

/** How long the account read may take before the request is refused. */
export const ACCOUNT_READ_TIMEOUT_MS = 2_000;

/** Why nothing was sent. A code only. */
export type GuardFailure = 'no_organization' | 'read_failed' | 'read_timeout' | 'account_unknown' | 'id_left';

export class AccountIdGuardError extends Error {
  constructor(readonly reason: GuardFailure) {
    super(`AI request not sent: ${reason}`);
    this.name = 'AccountIdGuardError';
  }
}

declare const guarded: unique symbol;
/** A request that went through guardModelRequest(). Nothing else produces one. */
export type GuardedRequest = Anthropic.MessageCreateParamsNonStreaming & { readonly [guarded]: true };

export interface ConnectionIdRow {
  account_id: string | null;
  role_arn: string | null;
}

async function readConnections(organizationId: string): Promise<ConnectionIdRow[]> {
  // Every status, on purpose: no eligibility filter.
  const { rows } = await pool.query('SELECT account_id, role_arn FROM aws_accounts WHERE org_id = $1', [organizationId]);
  return rows;
}

type ConnectionReader = (organizationId: string) => Promise<ConnectionIdRow[]>;
let reader: ConnectionReader = readConnections;

/** Tests only: read the connections from here; undefined goes back to the database. */
export function setConnectionReaderForTests(replacement: ConnectionReader | undefined): void {
  reader = replacement ?? readConnections;
}

async function workspaceAccountIds(organizationId: string): Promise<Set<string>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new AccountIdGuardError('read_timeout')), ACCOUNT_READ_TIMEOUT_MS);
  });
  let rows: ConnectionIdRow[];
  try {
    rows = await Promise.race([reader(organizationId), timedOut]);
  } catch (error: unknown) {
    // The database's own message can carry connection detail: dropped.
    throw error instanceof AccountIdGuardError ? error : new AccountIdGuardError('read_failed');
  } finally {
    clearTimeout(timer);
  }

  const ids = new Set<string>();
  for (const row of rows) {
    // The role the connection assumes names the account too: the ID is known even when its own column is malformed.
    const own = [parseAwsAccountId(row.account_id), parseAccountIdFromArn(row.role_arn ?? '')].filter((id): id is string => !!id);
    if (own.length === 0) throw new AccountIdGuardError('account_unknown');
    own.forEach((id) => ids.add(id));
  }
  return ids;
}

function maskStrings(value: unknown, ids: ReadonlySet<string>): unknown {
  if (typeof value === 'string') return maskAccountIds(value, ids);
  if (Array.isArray(value)) return value.map((item) => maskStrings(item, ids));
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, maskStrings(item, ids)]));
}

/**
 * `request` with every mention of the workspace's AWS account IDs shortened to
 * its last four digits. Throws AccountIdGuardError when that can't be done;
 * the caller must then send nothing. A workspace with no connection has
 * nothing to hide, so its request goes out as it is.
 */
export async function guardModelRequest(
  organizationId: string,
  request: Anthropic.MessageCreateParamsNonStreaming
): Promise<GuardedRequest> {
  if (typeof organizationId !== 'string' || organizationId === '') throw new AccountIdGuardError('no_organization');
  const ids = await workspaceAccountIds(organizationId);
  const masked = maskStrings(request, ids);
  // The whole request once more, keys and numbers included.
  if (mentionsAccountId(JSON.stringify(masked), ids)) throw new AccountIdGuardError('id_left');
  return masked as GuardedRequest;
}
