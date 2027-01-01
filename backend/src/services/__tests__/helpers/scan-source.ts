/**
 * Test setup for discovery over fake clients.
 *
 * A scan reads its account from the record AWSClientFactory.createClients()
 * keeps for the clients it built (assumedRoleSourceOf, scan-context.ts) and
 * refuses to start without one. A test that replaces createClients() with
 * fake clients stubs that record too, with a placeholder account whose
 * credentials do not expire during the test.
 *
 * Placeholders only: the documented example account ID and ARN.
 */
import { currentConnectionIdentity } from '../../aws-connection-fence';
import { Pool } from 'pg';
import * as clientFactory from '../../aws-client-factory.service';
import { HeldLease, acquireJobLease, acquireScanLease } from '../../scan-lease';
import { discoveryJobName, SCAN_KIND_DISCOVERY, onTaggedConnection } from '../../scan-session';
import { ensureSharedFixtureTable } from '../../../routes/__tests__/shared-fixture-tables';
import type { AwsAccountRow } from '../../../repositories/aws-accounts.repository';
import { AsyncLocalStorage } from 'async_hooks';
import { ScanContext } from '../../scan-context';

export const PLACEHOLDER_ACCOUNT_ROW: AwsAccountRow = {
  id: '00000000-0000-4000-8000-0000000000a1',
  org_id: '00000000-0000-4000-8000-0000000000a2',
  account_id: '123456789012',
  role_arn: 'arn:aws:iam::123456789012:role/devcontrol-readonly',
  external_id: 'placeholder-external-id',
  region: 'us-east-1',
  nickname: null,
  status: 'active',
  connected_at: null,
};

/**
 * The aws_accounts row connectPlaceholderAccount() wrote for each organization:
 * the record a stubbed set of clients names (AWS connect PR B), so a scan's
 * connection identity is the database's eligible row, exactly as in production,
 * and every connection fence passes for it.
 */
const connectedRows = new Map<string, AwsAccountRow>();

/** The organization whose ScanContext is being built (stubScanSource wraps ScanContext.forOrg). */
const buildingFor = new AsyncLocalStorage<string>();

/** The row a stubbed set of clients was "built from": the organization's own, else the only one connected, else the placeholder. */
function sourceRow(): AwsAccountRow {
  const org = buildingFor.getStore();
  const own = org ? connectedRows.get(org) : undefined;
  if (own) return own;
  if (connectedRows.size === 1) return [...connectedRows.values()][0];
  return PLACEHOLDER_ACCOUNT_ROW;
}

/** Every set of clients has the record of the account row it was built from (see sourceRow). */
export function stubScanSource(): jest.SpyInstance {
  // Wrapped once: a second stubScanSource() in the same test must not wrap the wrapper.
  if (!jest.isMockFunction(ScanContext.forOrg)) {
    const forOrg = ScanContext.forOrg.bind(ScanContext);
    // forOrg's options (C4b-on ON-1: rightsizingEligible) are passed through unchanged.
    jest.spyOn(ScanContext, 'forOrg').mockImplementation((organizationId: string, options?: { rightsizingEligible?: boolean }) =>
      buildingFor.run(organizationId, () => forOrg(organizationId, options)));
  }
  return jest.spyOn(clientFactory, 'assumedRoleSourceOf').mockImplementation(() => ({
    organizationId: sourceRow().org_id,
    account: { ...sourceRow() },
    region: 'us-east-1',
    credentials: { accessKeyId: 'ASIAPLACEHOLDER', secretAccessKey: 'placeholder-secret', sessionToken: 'placeholder-token' },
    expiration: new Date(Date.now() + 60 * 60 * 1000),
  }));
}

/**
 * Gives `organizationId` one eligible aws_accounts row naming the placeholder
 * account (multi-region plan M4b): a scan leases the account its ScanContext names
 * (the stub above), and every fenced write checks the database's one eligible
 * account against it (scan-lease.ts fenceScanLease). The fixture's account_id
 * column is UNIQUE, so each organization gets its own (non-numeric) value; the role
 * ARN, which the fence reads, is the placeholder's. Remove with
 * removePlaceholderAccounts(). `twelveDigits`: a made-up 12-digit value instead, for the
 * scheduled job and the weekly email, which choose the account by it (M8 V1-B).
 */
export async function connectPlaceholderAccount(pool: Pool, organizationId: string, { twelveDigits = false }: { twelveDigits?: boolean } = {}): Promise<void> {
  await ensureSharedFixtureTable(pool, 'aws_accounts');
  await pool.query(
    `INSERT INTO aws_accounts (org_id, role_arn, account_id, external_id, region, status)
     VALUES ($1, $2, $3, 'placeholder-external-id', 'us-east-1', 'active')
     ON CONFLICT (org_id) DO NOTHING`,
    [organizationId, PLACEHOLDER_ACCOUNT_ROW.role_arn, twelveDigits ? madeUpAccountId(organizationId) : placeholderAccountColumn(organizationId)]
  );
  const { rows } = await pool.query(
    `SELECT id, org_id, account_id, role_arn, external_id, region, nickname, status, connected_at FROM aws_accounts WHERE org_id = $1`,
    [organizationId]
  );
  if (rows[0]) connectedRows.set(organizationId, rows[0]);
}

/**
 * Re-reads the organization's row after a test changed it in place (e.g. its home
 * region), so the stubbed clients name the row as it now is: the scan then
 * starts with that connection, as it would after a real connect.
 */
export async function refreshPlaceholderAccount(pool: Pool, organizationId: string): Promise<void> {
  const { rows } = await pool.query(
    `SELECT id, org_id, account_id, role_arn, external_id, region, nickname, status, connected_at FROM aws_accounts WHERE org_id = $1`,
    [organizationId]
  );
  if (rows[0]) connectedRows.set(organizationId, rows[0]);
  else connectedRows.delete(organizationId);
}

export async function removePlaceholderAccounts(pool: Pool, organizationIds: string[]): Promise<void> {
  if (organizationIds.length === 0) return;
  for (const id of organizationIds) connectedRows.delete(id);
  await pool.query(`DELETE FROM aws_accounts WHERE org_id = ANY($1) AND role_arn = $2`, [organizationIds, PLACEHOLDER_ACCOUNT_ROW.role_arn]);
}

/** The fixture's account_id (VARCHAR(32), UNIQUE): one per organization, never a 12-digit id. */
function placeholderAccountColumn(organizationId: string): string {
  return `ph-${organizationId.replace(/-/g, '').slice(0, 29)}`;
}

/** 12 digits from the organization's ID, starting 0: no real account in these fixtures does. */
function madeUpAccountId(organizationId: string): string {
  return (BigInt(`0x${organizationId.replace(/-/g, '')}`) % BigInt(100_000_000_000)).toString().padStart(12, '0');
}

/**
 * What GetIndex answers for a region with an active local Resource Explorer index.
 * Every Search is made only after GetIndex says so (multi-region PR 1, A5), so a
 * fake Resource Explorer client of a scan whose search should run answers it.
 */
export const ACTIVE_INDEX = Object.freeze({
  Arn: 'arn:aws:resource-explorer-2:us-east-1:123456789012:index/00000000-0000-4000-8000-00000000000b',
  Type: 'LOCAL',
  State: 'ACTIVE',
});

/** Whether a command sent to a fake client is Resource Explorer's GetIndex. */
export function isGetIndex(command: unknown): boolean {
  return (command as { constructor?: { name?: string } } | null)?.constructor?.name === 'GetIndexCommand';
}

/**
 * What GetDefaultView answers for a region with a default view (region-access PR 1).
 * Every Search is made only after GetDefaultView names a view, and with that view's
 * ARN, so a fake Resource Explorer client of a scan whose search should run answers it.
 */
export const DEFAULT_VIEW = Object.freeze({
  ViewArn: 'arn:aws:resource-explorer-2:us-east-1:123456789012:view/default-view/00000000-0000-4000-8000-00000000000c',
});

/** Whether a command sent to a fake client is Resource Explorer's GetDefaultView. */
export function isGetDefaultView(command: unknown): boolean {
  return (command as { constructor?: { name?: string } } | null)?.constructor?.name === 'GetDefaultViewCommand';
}

/**
 * A fake Resource Explorer client's answer to the calls made before a Search: GetIndex
 * (ACTIVE_INDEX) and GetDefaultView (DEFAULT_VIEW); null for any other command.
 */
export function explorerBeforeSearch(command: unknown): typeof ACTIVE_INDEX | typeof DEFAULT_VIEW | null {
  if (isGetIndex(command)) return ACTIVE_INDEX;
  if (isGetDefaultView(command)) return DEFAULT_VIEW;
  return null;
}

/** How long a test lease is held: no heartbeat renews it, so it outlives any one test file. */
const TEST_LEASE_TTL_SECONDS = 60 * 60;

/**
 * Real leases for the organizations a test creates (multi-region plan M4b): every
 * destructive repository method requires one and starts its transaction with the
 * commit fence, which passes only for a lease that is really held. `scan` connects
 * the placeholder account first (the scan-lease fence checks the database's
 * account); `job` is the cron's job lease. Hold one per organization when it is
 * created; of() returns it.
 */
export class TestLeases {
  private readonly held = new Map<string, HeldLease>();

  constructor(private readonly pool: Pool, private readonly kind: 'scan' | 'job' = 'scan') {}

  async hold(organizationId: string): Promise<HeldLease> {
    const existing = this.held.get(organizationId);
    if (existing) return existing;
    if (this.kind === 'scan') await connectPlaceholderAccount(this.pool, organizationId);
    // The connection the lease is taken for (AWS connect PR B): the organization's
    // eligible row as it is now (null: none, for a job lease of an unconnected org).
    const connection = await currentConnectionIdentity(this.pool, organizationId);
    const lease = await onTaggedConnection(this.pool, organizationId, (client) =>
      this.kind === 'scan'
        ? acquireScanLease(
            client,
            { organizationId, awsAccountId: PLACEHOLDER_ACCOUNT_ROW.account_id!, scanKind: SCAN_KIND_DISCOVERY, connection: connection! },
            'test-lease-holder',
            { ttlSeconds: TEST_LEASE_TTL_SECONDS }
          )
        : acquireJobLease(client, { organizationId, jobName: discoveryJobName(connection ? JSON.parse(connection)[0] : organizationId), connection }, 'test-lease-holder', { ttlSeconds: TEST_LEASE_TTL_SECONDS })
    );
    if (!lease) throw new Error(`TestLeases: the ${this.kind} lease of a test organization is already held`);
    this.held.set(organizationId, lease);
    return lease;
  }

  /** Removes the placeholder accounts hold() connected (the leases go with their organizations). */
  async cleanup(): Promise<void> {
    if (this.kind === 'scan') await removePlaceholderAccounts(this.pool, [...this.held.keys()]);
  }

  /**
   * Records a lease the test acquired itself (a real one, e.g. inside its own
   * rolled-back transaction), so of() returns it.
   */
  remember(organizationId: string, lease: HeldLease): void {
    this.held.set(organizationId, lease);
  }

  /** The lease hold() acquired (or remember() recorded) for the organization. */
  of(organizationId: string): HeldLease {
    const lease = this.held.get(organizationId);
    if (!lease) throw new Error('TestLeases: no lease was held for this test organization (call hold() when creating it)');
    return lease;
  }
}
