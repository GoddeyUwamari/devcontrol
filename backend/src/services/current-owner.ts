import type { Pool, PoolClient } from 'pg';
import { OrganizationAccessError, requireCurrentRole } from './organization-authorization';

/**
 * Whether the caller is the organization's owner, by the same current-membership
 * check requireCurrentOwner applies. Only a 403 means "not the owner"; any other
 * failure is rethrown.
 */
export async function isCurrentOwnerOf(executor: Pool | PoolClient, organizationId: string, userId: string): Promise<boolean> {
  try {
    await requireCurrentRole(executor, organizationId, userId, ['owner']);
    return true;
  } catch (error: unknown) {
    if (error instanceof OrganizationAccessError && error.statusCode === 403) return false;
    throw error;
  }
}
