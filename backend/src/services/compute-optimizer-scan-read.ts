/**
 * The scan's EC2 rightsizing read, behind the Compute Optimizer decision (Compute Optimizer
 * PR-2; founder rulings D2, D3, D5, D7). Called by CostOptimizationService only while the EC2
 * rightsizing gate is on, which it is not in production (the catalog rule is planned).
 *
 * In order, for the scan's HOME region only (the scan passes its home clients' region; no
 * other region's client is ever used):
 *   1. a home region with no Compute Optimizer endpoint: not_available_in_region, no call;
 *   2. no connection row to decide for: "Couldn't check", no call;
 *   3. the decision from the SAVED compare (computeOptimizerCallDecision, D2). When there is no
 *      usable one and a compare is due (scanCompareDue, at most once an hour), the role is
 *      compared first with the scan's own IAM client and the result saved (trigger
 *      'scan_rightsizing'; fail-soft), then decided again (D3). Still unknown: no call;
 *   4. not v2-ready: no call. A known v1 role is update_connection ("update required" data),
 *      not_capable says the role lacks something else, unknown is "Couldn't check" (D7);
 *   5. v2-ready: a hold in force (D5) means no call, and the held state is read;
 *   6. otherwise the source is read (GetEnrollmentStatus, then, when Active, the EC2 listing and
 *      after it the idle listing).
 * Every decided outcome but a hold and a region without an endpoint is saved with its hold,
 * fenced on the scan's connection, fail-soft.
 *
 * The scan lease (PR-2 fix round, L-2): `checkpoint` is the caller's lease check
 * (LeaseSession.checkpoint), called immediately before EACH save, the compare and the
 * readiness, as the existing scan compare path does before savePolicyResult
 * (awsResourceDiscovery.ts, "policy compare after a refused listing"). A scan that lost its
 * lease saves nothing: the check throws LeaseLostError, which is the only error this function
 * lets out, and the caller stops the scan with it (abortIfLeaseLost / the analyze route).
 */
import { compareRolePolicies, computeOptimizerCallDecision, computeOptimizerRoleKey, type IamSender, type PolicyCompareResult } from './connect-policy-compare';
import { computeOptimizerAvailableIn } from './compute-optimizer-ec2-source';
import {
  heldRead,
  holdInForce,
  outcomeOfRead,
  outcomeWithoutCall,
  readWithoutCall,
  storedReadiness,
  type StoredComputeOptimizerReadiness,
} from './compute-optimizer-readiness';
import type { RightsizingSource, RightsizingSourceRead } from './rightsizing-source';
import {
  isComputeOptimizerReadinessUnavailable,
  logChecksWriteFailure,
  readComputeOptimizerReadiness,
  readConnectionChecksOrNull,
  saveComputeOptimizerReadinessSoft,
  savePolicyResult,
  scanCompareDue,
  type ConnectionChecksRow,
  type PolicyTrigger,
} from '../repositories/aws-connection-checks.repository';
import { pool } from '../config/database';
import { withConnectionFence, type FenceConnectionSource } from './aws-connection-fence';

/** The connection the scan runs for (its aws_accounts row), or null when it is not known. */
export interface RightsizingConnection {
  awsAccountRowId: string;
  /** awsConnectionIdentity of that row: every write is fenced on it. */
  identity: string;
  roleArn: string;
  /** The 12-digit AWS account ID. */
  awsAccountId: string;
}

/** The database reads and writes the scan read needs; the real one is in cost-optimization.service.ts. */
export interface RightsizingReadinessStore {
  /** Throws on failure (the caller decides: no call). */
  readChecks(organizationId: string, connection: RightsizingConnection): Promise<Pick<ConnectionChecksRow, 'policy_result' | 'policy_checked_at'> | null>;
  scanCompareDue(row: Pick<ConnectionChecksRow, 'policy_checked_at'> | null, now: Date): boolean;
  /** Fail-soft: false when not saved. */
  savePolicy(organizationId: string, connection: RightsizingConnection, saved: { result: PolicyCompareResult; at: Date; trigger: PolicyTrigger }): Promise<boolean>;
  /** Fail-soft: null when none stored or the column is missing. */
  readReadiness(organizationId: string, connection: RightsizingConnection): Promise<StoredComputeOptimizerReadiness | null>;
  /** Fail-soft: false when not saved. */
  saveReadiness(organizationId: string, connection: RightsizingConnection, saved: StoredComputeOptimizerReadiness): Promise<boolean>;
}

export async function readRightsizingForScan(params: {
  organizationId: string;
  region: string;
  now: Date;
  connection: RightsizingConnection | null;
  iam: IamSender | undefined;
  source: RightsizingSource;
  store: RightsizingReadinessStore;
  /** The caller's scan lease check: throws (LeaseLostError) once the lease is lost. Called before every save. */
  checkpoint: () => void;
}): Promise<RightsizingSourceRead> {
  const { organizationId, region, now, connection, store, checkpoint } = params;
  if (!computeOptimizerAvailableIn(region)) return { state: 'not_available_in_region' };
  if (!connection) return readWithoutCall('unknown_role');

  let row: Awaited<ReturnType<RightsizingReadinessStore['readChecks']>> = null;
  try {
    row = await store.readChecks(organizationId, connection);
  } catch (error: unknown) {
    console.warn(`[EC2Rightsizing] saved compare not read for org ${organizationId} (${error instanceof Error ? error.name : 'unknown error'})`);
    return readWithoutCall('unknown_role');
  }
  let compare: PolicyCompareResult | null = row?.policy_result ?? null;
  let decision = computeOptimizerCallDecision(compare);

  // D3: no usable saved compare -> re-compare first when one is due, then decide.
  if (decision === 'unknown_role' && params.iam && store.scanCompareDue(row, now)) {
    const fresh = await compareRolePolicies({
      iam: params.iam,
      roleArn: connection.roleArn,
      accountId: connection.awsAccountId,
      context: `Scan rightsizing org ${organizationId}`,
    });
    checkpoint();
    await store.savePolicy(organizationId, connection, { result: fresh, at: now, trigger: 'scan_rightsizing' });
    compare = fresh;
    decision = computeOptimizerCallDecision(fresh);
  }
  const roleKey = computeOptimizerRoleKey(compare);

  if (decision !== 'call') {
    checkpoint();
    await store.saveReadiness(organizationId, connection, storedReadiness({ outcome: outcomeWithoutCall(decision), decision, roleKey, at: now, trigger: 'scan' }));
    return readWithoutCall(decision);
  }

  const stored = await store.readReadiness(organizationId, connection);
  const hold = holdInForce(stored, now, roleKey, 'scan');
  if (stored && hold) return heldRead(stored, hold);

  const read = await params.source.read({ region, now });
  checkpoint();
  await store.saveReadiness(organizationId, connection, storedReadiness({ outcome: outcomeOfRead(read), decision, roleKey, at: now, trigger: 'scan' }));
  return read;
}

/**
 * The store on the database: every read and write fenced on the scan's connection (the
 * organization tag row level security needs, and a connection that changed meanwhile reads or
 * writes nothing). Writes are fail-soft; a missing readiness column reads as nothing stored.
 */
export function databaseRightsizingReadinessStore(source: FenceConnectionSource = pool): RightsizingReadinessStore {
  return {
    readChecks: (organizationId, connection) =>
      withConnectionFence(source, organizationId, connection.identity, (client) => readConnectionChecksOrNull(client, organizationId, connection.awsAccountRowId)),
    scanCompareDue,
    savePolicy: async (organizationId, connection, saved) => {
      try {
        return await savePolicyResult(organizationId, connection.identity, connection.awsAccountRowId, saved, source);
      } catch (error: unknown) {
        if (isComputeOptimizerReadinessUnavailable(error)) console.warn(`[EC2Rightsizing] compare not recorded for org ${organizationId} (migration not applied yet)`);
        else logChecksWriteFailure('policy compare before a rightsizing read', organizationId, error);
        return false;
      }
    },
    readReadiness: async (organizationId, connection) => {
      try {
        // The throwing read inside the fence: a missing column ends that transaction, and is read as nothing stored here.
        return await withConnectionFence(source, organizationId, connection.identity, (client) =>
          readComputeOptimizerReadiness(client, organizationId, connection.awsAccountRowId));
      } catch (error: unknown) {
        if (!isComputeOptimizerReadinessUnavailable(error)) {
          console.warn(`[EC2Rightsizing] readiness not read for org ${organizationId} (${error instanceof Error ? error.name : 'unknown error'})`);
        }
        return null;
      }
    },
    saveReadiness: (organizationId, connection, saved) =>
      saveComputeOptimizerReadinessSoft(organizationId, connection.identity, connection.awsAccountRowId, saved, source),
  };
}
