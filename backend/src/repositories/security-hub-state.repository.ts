import { PoolClient } from 'pg';
import { pool } from '../config/database';
import { withConnectionFence } from '../services/aws-connection-fence';
import { readStoredError, type PublicError } from '../services/error-reference';
import {
  SecurityHubCapabilityResult,
  SecurityHubStandardSummary,
  SecurityHubSyncStatus,
} from '../types/security-hub-foundation.types';
import { workspaceTagSql } from '../config/aws-account-scope';
import { claimUnattributed } from './aws-account-claim';

export interface OrganizationSecurityHubState {
  organizationId: string;
  capabilityStatus: SecurityHubCapabilityResult['status'];
  capabilityCheckedAt: string;
  capabilityError: PublicError | null;
  enabledStandards: SecurityHubStandardSummary[];
  lastSyncStatus: SecurityHubSyncStatus;
  lastSyncStartedAt: string | null;
  lastSyncCompletedAt: string | null;
  lastSyncError: PublicError | null;
  lastSyncPagesProcessed: number | null;
  lastSyncFindingsCount: number | null;
}

/** Same session-scoped org-context pattern as AccountSecurityFindingsRepository. */
async function withOrgClient<T>(organizationId: string, fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query(workspaceTagSql(), [organizationId]);
    return await fn(client);
  } finally {
    client.release();
  }
}

/** Stored error text is mapped here, so no reader of this state can ever return it (rows from before PR-P2 hold AWS's own text). */
function mapRow(row: any): OrganizationSecurityHubState {
  const capabilityError = readStoredError(row.capability_error, 'security_hub.state', row.organization_id);
  return {
    organizationId: row.organization_id,
    capabilityStatus: row.capability_status,
    capabilityCheckedAt: row.capability_checked_at,
    capabilityError,
    enabledStandards: row.enabled_standards ?? [],
    lastSyncStatus: row.last_sync_status,
    lastSyncStartedAt: row.last_sync_started_at,
    lastSyncCompletedAt: row.last_sync_completed_at,
    // Usually the same failure as the capability's: read (and logged) once.
    lastSyncError: row.last_sync_error === row.capability_error ? capabilityError : readStoredError(row.last_sync_error, 'security_hub.last_sync', row.organization_id),
    lastSyncPagesProcessed: row.last_sync_pages_processed,
    lastSyncFindingsCount: row.last_sync_findings_count,
  };
}

export class SecurityHubStateRepository {
  async get(organizationId: string): Promise<OrganizationSecurityHubState | null> {
    return withOrgClient(organizationId, async (client) => {
      const result = await client.query(
        `SELECT * FROM organization_security_hub_state WHERE organization_id = $1`,
        [organizationId]
      );
      return result.rows[0] ? mapRow(result.rows[0]) : null;
    });
  }

  /**
   * Fenced on `connection` (AWS connect PR B, aws-connection-fence.ts): written only
   * while the identity the sync started with (null: none) is still the
   * organization's connection; otherwise ConnectionChangedError and nothing written.
   */
  async markSyncStarted(organizationId: string, connection: string | null): Promise<void> {
    await withConnectionFence(pool, organizationId, connection, async (client) => {
      const accountKey = await claimUnattributed(client, 'organization_security_hub_state', organizationId, 'TRUE', []);
      await client.query(
        `INSERT INTO organization_security_hub_state
           (organization_id, capability_status, last_sync_status, last_sync_started_at)
         VALUES ($1, 'ERROR', 'RUNNING', NOW())
         ON CONFLICT (${accountKey}organization_id) DO UPDATE SET
           last_sync_status = 'RUNNING',
           last_sync_started_at = NOW(),
           last_sync_error = NULL,
           updated_at = NOW()`,
        [organizationId]
      );
    });
  }

  /**
   * Records the outcome of a sync attempt (capability result + standards discovery, if
   * any + final sync status). Called exactly once per sync, after ingestion completes
   * or fails -- never partially, so a reader never observes a state that mixes fields
   * from two different sync attempts. Fenced on `connection` like markSyncStarted:
   * a sync whose connection is no longer the active one never overwrites the
   * current connection's state.
   */
  async recordSyncResult(
    organizationId: string,
    connection: string | null,
    params: {
      capability: SecurityHubCapabilityResult;
      enabledStandards: SecurityHubStandardSummary[];
      syncStatus: SecurityHubSyncStatus;
      syncError: string | null;
      pagesProcessed: number;
      findingsCount: number;
    }
  ): Promise<void> {
    await withConnectionFence(pool, organizationId, connection, async (client) => {
      const accountKey = await claimUnattributed(client, 'organization_security_hub_state', organizationId, 'TRUE', []);
      await client.query(
        `INSERT INTO organization_security_hub_state
           (organization_id, capability_status, capability_checked_at, capability_error,
            enabled_standards, last_sync_status, last_sync_started_at, last_sync_completed_at,
            last_sync_error, last_sync_pages_processed, last_sync_findings_count)
         VALUES ($1, $2, $3, $4, $5, $6, NOW(), NOW(), $7, $8, $9)
         ON CONFLICT (${accountKey}organization_id) DO UPDATE SET
           capability_status = EXCLUDED.capability_status,
           capability_checked_at = EXCLUDED.capability_checked_at,
           capability_error = EXCLUDED.capability_error,
           enabled_standards = EXCLUDED.enabled_standards,
           last_sync_status = EXCLUDED.last_sync_status,
           last_sync_completed_at = NOW(),
           last_sync_error = EXCLUDED.last_sync_error,
           last_sync_pages_processed = EXCLUDED.last_sync_pages_processed,
           last_sync_findings_count = EXCLUDED.last_sync_findings_count,
           updated_at = NOW()`,
        [
          organizationId,
          params.capability.status,
          params.capability.checkedAt,
          params.capability.error,
          JSON.stringify(params.enabledStandards),
          params.syncStatus,
          params.syncError,
          params.pagesProcessed,
          params.findingsCount,
        ]
      );
    });
  }
}
