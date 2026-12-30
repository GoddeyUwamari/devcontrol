/**
 * Records the linked accounts of a consolidated bill, so the AI guard
 * (ai/account-id-guard.ts) can hide their IDs in every form (multi-account
 * S2-2a). The IDs come from the daily bill read that already runs
 * (aws-cost.service.ts readBillingScope): no AWS call of its own.
 *
 * What the set can miss, so it never proves full coverage:
 *   - an account with no spend this month, new and idle ones included;
 *   - an account on another payer's bill, and every sister account when the
 *     connected account is a member: it sees only its own bill;
 *   - everything before the first successful bill read, and while reads fail;
 *   - Security Hub members, which are not recorded (founder ruling Q6).
 * For all of these the shared rule (utils/unlisted-account-ids.ts, RD-2) hides
 * any 12-digit number in text without needing a list.
 *
 * The write is fenced on the connection whose credentials read the bill: after a
 * switch or a disconnect nothing is written. Locks in the documented order: the
 * connection, then the workspace (organizations/active-workspace.ts).
 *
 * It never rejects and changes nothing else: not the cost figure, the billing
 * scope or the connection's health. The next bill read makes up for a failure.
 * No ID is logged: a code only, because the database's own message can hold one.
 */
import { assertActiveWorkspaceForWrite, isWorkspaceNotActive } from '../organizations/active-workspace';
import { recordBilledAccounts } from '../repositories/aws-accounts.repository';
import { CONNECTION_CHANGED, isConnectionChanged, withConnectionFence, type FenceConnectionSource } from './aws-connection-fence';

/** The longest any one statement may run: a background write that can wait for the next read. */
const STATEMENT_TIMEOUT_MS = 10_000;

export async function recordLinkedAccounts(
  source: FenceConnectionSource,
  organizationId: string,
  connection: string,
  accountIds: readonly string[]
): Promise<void> {
  if (accountIds.length === 0) return;
  try {
    await withConnectionFence(source, organizationId, connection, async (client) => {
      await assertActiveWorkspaceForWrite(client, organizationId);
      await recordBilledAccounts(client, organizationId, accountIds);
    }, { statementTimeoutMs: STATEMENT_TIMEOUT_MS });
  } catch (error: unknown) {
    const { code } = (error ?? {}) as { code?: unknown };
    const reason = isConnectionChanged(error) ? CONNECTION_CHANGED
      : isWorkspaceNotActive(error) ? 'workspace_not_active'
        : typeof code === 'string' && /^[A-Z0-9_]{1,40}$/.test(code) ? code : 'failed';
    console.error('[linked-accounts] not recorded:', JSON.stringify({ organizationId, reason }));
  }
}
