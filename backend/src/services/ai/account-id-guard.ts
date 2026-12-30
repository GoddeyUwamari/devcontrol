/**
 * The outbound account-ID guard (MA-D13, founder rulings 2026-12-25; older IDs,
 * rulings D-1 to D-5 of 2026-12-28): the last step before any request leaves for
 * the AI provider. model-client.ts sends only what guardModelRequest() returns,
 * on every route.
 *
 * It reads the workspace's own AWS account IDs from two tables, in one statement:
 *   - aws_accounts, in every status (a retired connection's ID is still the
 *     customer's);
 *   - workspace_aws_accounts, in every state: also the accounts a connection
 *     named before. An account switch overwrites the connection row; the trigger
 *     aws_accounts_save_old_account_id (admin migration 202701051200) saves the
 *     old ID there in the same transaction, whoever makes the change.
 * It shortens every mention of them in the request (utils/awsAccountId.ts), the
 * account of every ARN, whosever it is, and what a length limit left of an ID.
 * hideAwsAccountIds() already does part of this for the IDs a call site's data
 * names; the guard also covers what that cannot see: an earlier account, a
 * context whose account lookup failed, a question the customer typed.
 *
 * The set only grows and is read after the evidence was gathered, so a switch at
 * the same moment can't uncover an ID. It must never be cached.
 *
 * It fails closed. Nothing is sent, and every call site uses its existing
 * fallback, when: the set can't be read and checked within
 * ACCOUNT_READ_TIMEOUT_MS (a budget, never permission for a partial set: there
 * is no falling back to one table); an ID is malformed; a connection's ID is not
 * in workspace_aws_accounts, so the history can't be trusted (D-4); or an ID is
 * still in the finished request.
 *
 * NOT COVERED (D-5, accepted interim risk): an account the workspace never
 * connected, such as a linked account on a consolidated bill, is hidden inside
 * ARNs only. In a plain name (a bucket, a Security Hub title) its full ID still
 * goes out, because it is stored nowhere. S2-2 OWNS closing this: it records
 * those accounts in workspace_aws_accounts as billing_visible, which this guard
 * reads without a change, and it needs an acceptance test proving that their IDs
 * can't reach the AI provider. Until then, no text may say that account IDs
 * never reach the AI provider.
 *
 * Only the caller's workspace is read: organization filters are explicit
 * (aws_accounts has no RLS), and workspace_aws_accounts' row security is given
 * the workspace for that transaction only. The IDs are never logged, cached,
 * returned or put in an error.
 */
import type Anthropic from '@anthropic-ai/sdk';
import type { PoolClient } from 'pg';
import { pool } from '../../config/database';
import {
  maskAccountIds,
  maskArnAccounts,
  maskCutAccountIds,
  mentionsAccountId,
  mentionsArnAccount,
  mentionsCutAccountId,
  parseAccountIdFromArn,
  parseAwsAccountId,
} from '../../utils/awsAccountId';

/** How long reading and checking the workspace's accounts may take, connection wait included, before the request is refused. */
export const ACCOUNT_READ_TIMEOUT_MS = 2_000;

/** Why nothing was sent. A code only. */
export type GuardFailure =
  | 'no_organization'
  | 'read_failed'
  | 'read_timeout'
  /** The database session wasn't set to this workspace, so row security could have hidden rows. */
  | 'workspace_not_set'
  | 'account_unknown'
  /** The two account tables disagree: a connection's account is not in workspace_aws_accounts (D-4). */
  | 'accounts_disagree'
  | 'id_left';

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

/** The workspace's accounts as both tables hold them, read in one statement. */
export interface WorkspaceAccounts {
  /** The demo workspace: its connection is a fixed placeholder, which workspace_aws_accounts refuses. */
  demo: boolean;
  /** aws_accounts, every status. */
  connections: ConnectionIdRow[];
  /** workspace_aws_accounts.aws_account_id, every state. */
  recorded: Array<string | null>;
}

// Every status and every state, on purpose: no eligibility filter.
const READ_ACCOUNTS_SQL = `
  SELECT current_setting('app.current_organization_id', true) = $1::uuid::text AS workspace_set,
         COALESCE((SELECT o.is_demo FROM organizations o WHERE o.id = $1::uuid), false) AS demo,
         (SELECT COALESCE(json_agg(json_build_object('account_id', a.account_id, 'role_arn', a.role_arn)), '[]'::json)
            FROM aws_accounts a WHERE a.org_id = $1::uuid) AS connections,
         (SELECT COALESCE(json_agg(w.aws_account_id), '[]'::json)
            FROM workspace_aws_accounts w WHERE w.organization_id = $1::uuid) AS recorded`;

/**
 * Both tables, in a short read-only transaction on a connection of its own.
 * When `signal` aborts, the connection is closed at once, whatever it is doing,
 * and so never returns to the pool mid-query.
 */
async function readAccounts(organizationId: string, signal: AbortSignal): Promise<WorkspaceAccounts> {
  const client: PoolClient = await pool.connect();
  if (signal.aborted) {
    // The wait for a connection outlasted the budget. This one was never used.
    client.release();
    throw new AccountIdGuardError('read_timeout');
  }
  const abandon = () => client.release(new Error('AI account read abandoned'));
  signal.addEventListener('abort', abandon, { once: true });
  try {
    await client.query('BEGIN READ ONLY');
    // For this transaction only. The server gives up on the read too, not just this process.
    await client.query(
      "SELECT set_config('app.current_organization_id', $1::uuid::text, true), set_config('statement_timeout', $2, true)",
      [organizationId, String(ACCOUNT_READ_TIMEOUT_MS)]
    );
    const { rows } = await client.query(READ_ACCOUNTS_SQL, [organizationId]);
    await client.query('COMMIT');
    if (rows[0]?.workspace_set !== true) throw new AccountIdGuardError('workspace_not_set');
    return { demo: rows[0].demo, connections: rows[0].connections, recorded: rows[0].recorded };
  } catch (error: unknown) {
    if (!signal.aborted) await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    signal.removeEventListener('abort', abandon);
    if (!signal.aborted) client.release();
  }
}

type AccountReader = (organizationId: string, signal: AbortSignal) => Promise<WorkspaceAccounts>;
let reader: AccountReader = readAccounts;

/** Tests only: read the accounts from here; undefined goes back to the database. */
export function setAccountReaderForTests(replacement: AccountReader | undefined): void {
  reader = replacement ?? readAccounts;
}

/** Every ID both tables name. Throws when the set can't be trusted to be complete. */
function completeSet({ demo, connections, recorded }: WorkspaceAccounts): Set<string> {
  const known = new Set<string>();
  for (const value of recorded) {
    const id = parseAwsAccountId(value);
    if (!id) throw new AccountIdGuardError('account_unknown');
    known.add(id);
  }
  const ids = new Set(known);
  for (const row of connections) {
    const id = parseAwsAccountId(row.account_id);
    if (!id) throw new AccountIdGuardError('account_unknown');
    // The role the connection assumes names an account too: the same one, unless the row was edited by hand.
    for (const own of [id, parseAccountIdFromArn(row.role_arn ?? '')]) {
      if (!own) continue;
      // Not recorded: saving accounts failed somewhere, so earlier ones may be missing as well.
      if (!demo && !known.has(own)) throw new AccountIdGuardError('accounts_disagree');
      ids.add(own);
    }
  }
  return ids;
}

async function workspaceAccountIds(organizationId: string): Promise<Set<string>> {
  const started = performance.now();
  const abort = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new AccountIdGuardError('read_timeout'));
      abort.abort();
    }, ACCOUNT_READ_TIMEOUT_MS);
  });
  try {
    const ids = completeSet(await Promise.race([reader(organizationId, abort.signal), timedOut]));
    // A busy process can run the timer late: the budget is what the clock says.
    if (performance.now() - started > ACCOUNT_READ_TIMEOUT_MS) throw new AccountIdGuardError('read_timeout');
    return ids;
  } catch (error: unknown) {
    // The database's own message can carry connection detail: dropped.
    throw error instanceof AccountIdGuardError ? error : new AccountIdGuardError('read_failed');
  } finally {
    clearTimeout(timer);
  }
}

function maskText(text: string, ids: ReadonlySet<string>): string {
  return maskCutAccountIds(maskAccountIds(maskArnAccounts(text), ids), ids);
}

function maskStrings(value: unknown, ids: ReadonlySet<string>): unknown {
  if (typeof value === 'string') return maskText(value, ids);
  if (Array.isArray(value)) return value.map((item) => maskStrings(item, ids));
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, maskStrings(item, ids)]));
}

/**
 * `request` with every mention of the workspace's AWS account IDs, and the
 * account of every ARN, shortened to its last four digits. Throws
 * AccountIdGuardError when that can't be done; the caller must then send
 * nothing.
 */
export async function guardModelRequest(
  organizationId: string,
  request: Anthropic.MessageCreateParamsNonStreaming
): Promise<GuardedRequest> {
  if (typeof organizationId !== 'string' || organizationId === '') throw new AccountIdGuardError('no_organization');
  const ids = await workspaceAccountIds(organizationId);
  const masked = maskStrings(request, ids);
  // The whole request once more, keys and numbers included.
  const text = JSON.stringify(masked);
  if (mentionsAccountId(text, ids) || mentionsArnAccount(text) || mentionsCutAccountId(text, ids)) throw new AccountIdGuardError('id_left');
  return masked as GuardedRequest;
}
