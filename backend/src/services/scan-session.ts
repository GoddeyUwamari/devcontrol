/**
 * A scan's hold on its lease (multi-region plan M4b, §4): acquired before the
 * scan writes anything, heartbeated from the moment it is acquired, checked at
 * every checkpoint, and released in `finally` on every path.
 *
 * Every destructive transaction of the scan runs through fenced() (or, in a
 * repository that takes an advisory lock first, beginFenced() with `lease`):
 * the M4a commit fence is its first statement, so a worker whose lease was lost
 * commits nothing. A fence that fails marks the session lost, so the worker
 * also stops at its next checkpoint even before its heartbeat notices.
 *
 * The approved user-visible texts for the lease (§4.2, §4.6) live here.
 */
import { awsErrorForLog } from '../utils/aws-error-log';
import { Pool, PoolClient } from 'pg';
import { awsConnectionIdentity, findEligibleAwsAccount, type AwsAccountRow } from '../repositories/aws-accounts.repository';
import { parseAccountIdFromArn } from './aws-client-factory.service';
import { awsAccountLast4 } from '../utils/awsAccountId';
import {
  HeartbeatOptions,
  HeldLease,
  LeaseHeartbeat,
  LeaseLostError,
  acquireJobLease,
  acquireScanLease,
  completeJobLease,
  isLeaseLost,
  leaseHolder,
  readScanLeaseState,
  withFencedTransaction,
} from './scan-lease';
import { workspaceTagSql, workspaceUntagSql } from '../config/aws-account-scope';

/** The scan kind discovery and cost Analyze share: they change the same rows (§4.1). */
export const SCAN_KIND_DISCOVERY = 'discovery';

/**
 * The cron's job lease (§4.3), one per AWS connection (M8 V1-B): its name holds the
 * connection ID, without hyphens, so each account of a workspace has its own five-hour
 * guard, and a reconnected account, a new connection, never waits for the old one's.
 * 51 characters: within job_leases.job_name (64, lower-case letters, digits and _).
 */
export function discoveryJobName(connectionId: string): string {
  return `resource_discovery_${connectionId.replace(/-/g, '').toLowerCase()}`;
}

/** A scheduled cycle that completed this recently is not run again by another process (§4.3). */
export const DISCOVERY_JOB_MIN_SECONDS_SINCE_COMPLETION = 5 * 60 * 60;

/** Approved (Q1): a manual Sync or cost Analyze that waited the full cap for a running scan. */
export const SCAN_BUSY_MESSAGE = 'A scan is already running for this AWS account. Try again in a few minutes.';

/** Approved (Q3): the job row of a scan that stopped because another scan took over its lease. */
export const DISCOVERY_LEASE_LOST_MESSAGE =
  'Discovery was interrupted because another scan took over. Results will update on the next sync.';

/** Approved (rev 3): the job row of an earlier scan that never finished, closed by race-safe recovery (F16). */
export const DISCOVERY_INTERRUPTED_MESSAGE = 'Discovery was interrupted before it finished. It will run again on the next sync.';

/** Logged (server only) when an organization's eligible account has a role ARN that names no AWS account. */
export const UNPARSEABLE_ROLE_ARN_WARNING = 'scan_lease_account_unparseable';

/** How often a waiting manual Sync or Analyze looks at the lease again. */
export const SCAN_WAIT_POLL_MS = 2 * 1000;

/** How long a manual Sync or Analyze waits for a running scan before answering 409. */
export const SCAN_WAIT_CAP_MS = 15 * 60 * 1000;

/** An acquisition waits at most this long for the lease row's lock (the holder may be inside a fenced transaction). */
export const SCAN_ACQUIRE_LOCK_TIMEOUT_MS = 10 * 1000;

/** Another worker holds the scan lease for this (organization, AWS account): this scan did not start. */
export class ScanAlreadyRunningError extends Error {
  readonly code = 'SCAN_ALREADY_RUNNING';

  constructor(readonly organizationId: string, readonly awsAccountId: string) {
    super(`SCAN_ALREADY_RUNNING: a scan for org ${organizationId}, account …${awsAccountLast4(awsAccountId) ?? 'unknown'} is already running`);
    this.name = 'ScanAlreadyRunningError';
  }
}

export function isScanAlreadyRunning(err: unknown): err is ScanAlreadyRunningError {
  return err instanceof ScanAlreadyRunningError;
}

/**
 * Analyze ran without the scan lease, so nothing it found was saved (its account
 * lookup failed, or the account's role ARN names no account).
 */
export class CostResultsNotSavedError extends Error {
  readonly code = 'COST_RESULTS_NOT_SAVED';

  constructor() {
    super('COST_RESULTS_NOT_SAVED: analysis ran without a scan lease; nothing was saved');
    this.name = 'CostResultsNotSavedError';
  }
}

/** No detector of an Analyze completed: there is no result to report. */
export class CostChecksFailedError extends Error {
  readonly code = 'COST_CHECKS_FAILED';

  constructor() {
    super('COST_CHECKS_FAILED: no cost check completed');
    this.name = 'CostChecksFailedError';
  }
}

/** A manual Sync or Analyze waited SCAN_WAIT_CAP_MS for a running scan: answered 409 with SCAN_BUSY_MESSAGE. */
export class ScanBusyError extends Error {
  readonly code = 'SCAN_BUSY';

  constructor(organizationId: string) {
    super(`SCAN_BUSY: a scan for org ${organizationId} was still running after the wait cap`);
    this.name = 'ScanBusyError';
  }
}

export function isScanBusy(err: unknown): err is ScanBusyError {
  return err instanceof ScanBusyError;
}

/** How a session's heartbeat and waits are timed. Production uses the defaults; tests shorten them. */
export interface LeaseTiming {
  /** The lease's TTL at acquisition (and each renewal's, unless heartbeat.ttlSeconds says otherwise). */
  ttlSeconds?: number;
  heartbeat?: HeartbeatOptions;
  pollMs?: number;
  capMs?: number;
  acquireLockTimeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

const realSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** One held lease and its heartbeat. */
export class LeaseSession {
  private readonly heartbeat: LeaseHeartbeat;
  private fenceFailure: LeaseLostError | undefined;
  private ended = false;

  constructor(private readonly pool: Pool, readonly lease: HeldLease, timing: LeaseTiming = {}) {
    // Started at once, so the lease is renewed (and its age measured) from acquisition on.
    this.heartbeat = new LeaseHeartbeat(pool, lease, { ttlSeconds: timing.ttlSeconds, ...timing.heartbeat }).start();
  }

  /** Whether the lease is known lost (by the heartbeat, or by a fence that failed). */
  get lost(): boolean {
    return this.fenceFailure !== undefined || this.heartbeat.lost;
  }

  /** Throws LeaseLostError once the lease is known lost: the worker writes nothing more. */
  checkpoint(): void {
    if (this.fenceFailure) throw this.fenceFailure;
    this.heartbeat.checkpoint();
  }

  /** checkpoint(), with the connection read now (LeaseHeartbeat.recheck): before each phase of AWS calls. */
  async recheck(): Promise<void> {
    if (this.fenceFailure) throw this.fenceFailure;
    await this.heartbeat.recheck();
  }

  /**
   * `fn` in one fenced transaction on `client` (withFencedTransaction): database
   * statements only. Checks the session first; a fence that fails marks it lost.
   */
  async fenced<T>(client: PoolClient, fn: () => Promise<T>): Promise<T> {
    this.checkpoint();
    return this.watch(() => withFencedTransaction(client, this.lease, fn));
  }

  /** Runs a call that fences with `lease` itself (a repository method); a lost lease it reports marks the session lost. */
  async watch<T>(call: () => Promise<T>): Promise<T> {
    try {
      return await call();
    } catch (error: unknown) {
      if (isLeaseLost(error)) this.fenceFailure ??= error;
      throw error;
    }
  }

  /** Stops the heartbeat and releases the lease. Idempotent; never throws. */
  async end(): Promise<void> {
    if (this.ended) return;
    this.ended = true;
    await this.heartbeat.stopAndRelease();
  }

  /**
   * For a job lease: stops the heartbeat, then records the run as completed and
   * releases the lease in one token-guarded statement (M3 contract). False when the
   * lease was no longer this worker's, or the write failed (the lease then expires);
   * never throws. Idempotent with end().
   */
  async complete(): Promise<boolean> {
    if (this.ended) return false;
    this.ended = true;
    await this.heartbeat.stop();
    try {
      return await onTaggedConnection(this.pool, this.lease.key.organizationId, (client) => completeJobLease(client, this.lease));
    } catch (error: unknown) {
      console.error('[ScanLease] Job completion failed; the lease expires on its own:', awsErrorForLog(error));
      return false;
    }
  }
}

/**
 * What a scan lease is taken for: the AWS account (the lease row's key) and the
 * connection the work belongs to (awsConnectionIdentity of the same aws_accounts
 * row, aws-connection-fence.ts), both from ONE read of the row.
 */
export interface LeaseTarget {
  awsAccountId: string;
  connection: string;
}

/** The lease target of a scan context (scan-context.ts): the row its clients were built from. */
export function leaseTargetOf(context: { awsAccountId: string; connectionIdentity: string }): LeaseTarget {
  return { awsAccountId: context.awsAccountId, connection: context.connectionIdentity };
}

/**
 * The lease target of the organization's one eligible account, read once: its
 * AWS account id from the role ARN as ScanContext reads it, and its connection
 * identity. Null when there is none, it is ambiguous or its ARN names no
 * account: the scan then fails before it writes anything, exactly as it does
 * today (ScanContext.forOrg). An eligible account whose ARN names no account is
 * logged (server log only: nothing of it reaches the user), so the organization
 * can be found and fixed.
 */
export async function leaseTargetFor(db: PoolClient | Pool, organizationId: string): Promise<LeaseTarget | null> {
  let account: Awaited<ReturnType<typeof findEligibleAwsAccount>>;
  try {
    account = await findEligibleAwsAccount(db, organizationId);
  } catch {
    return null;
  }
  if (!account) return null;
  const awsAccountId = parseAccountIdFromArn(account.role_arn ?? '') ?? null;
  if (!awsAccountId) {
    console.warn(
      `[ScanLease] ${UNPARSEABLE_ROLE_ARN_WARNING}: org ${organizationId}'s eligible AWS account has a role ARN that names no account; nothing is leased or written`
    );
    return null;
  }
  return { awsAccountId, connection: awsConnectionIdentity(account) };
}

/** `fn` on a connection of its own, tagged with the organization, untagged before it goes back. */
export async function onTaggedConnection<T>(pool: Pool, organizationId: string, fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  let releaseError: Error | undefined;
  try {
    await client.query(workspaceTagSql(), [organizationId]);
    return await fn(client);
  } finally {
    try {
      await client.query(workspaceUntagSql());
    } catch (error: unknown) {
      releaseError = error instanceof Error ? error : new Error(String(error));
    }
    client.release(releaseError);
  }
}

/** Acquires the scan lease on `client` (tagged with the organization) for `target` and starts its heartbeat. Null when held. */
export async function openScanSession(
  pool: Pool,
  client: PoolClient,
  organizationId: string,
  target: LeaseTarget,
  timing: LeaseTiming = {}
): Promise<LeaseSession | null> {
  const lease = await acquireScanLease(
    client,
    { organizationId, awsAccountId: target.awsAccountId, scanKind: SCAN_KIND_DISCOVERY, connection: target.connection },
    leaseHolder(),
    { lockTimeoutMs: timing.acquireLockTimeoutMs ?? SCAN_ACQUIRE_LOCK_TIMEOUT_MS, ttlSeconds: timing.ttlSeconds }
  );
  return lease ? new LeaseSession(pool, lease, timing) : null;
}

/**
 * Acquires the cron's job lease for one AWS connection of the organization (unless
 * held, or completed within the guard) and starts its heartbeat. The lease carries
 * the identity of `account`, the row the cron chose to scan: every write fenced with
 * it (the SOC 2 evidence step) commits only while it is current.
 */
export async function openDiscoveryJobSession(
  pool: Pool,
  client: PoolClient,
  organizationId: string,
  account: AwsAccountRow,
  timing: LeaseTiming = {}
): Promise<LeaseSession | null> {
  const key = { organizationId, jobName: discoveryJobName(account.id), connection: awsConnectionIdentity(account) };
  const lease = await acquireJobLease(client, key, leaseHolder(), {
    ttlSeconds: timing.ttlSeconds,
    lockTimeoutMs: timing.acquireLockTimeoutMs ?? SCAN_ACQUIRE_LOCK_TIMEOUT_MS,
    minSecondsSinceCompletion: DISCOVERY_JOB_MIN_SECONDS_SINCE_COMPLETION,
  });
  return lease ? new LeaseSession(pool, lease, timing) : null;
}

/**
 * Waits for the organization's scan lease (cost Analyze, §4.6): tries to acquire
 * it every pollMs until it is free, up to capMs, then throws ScanBusyError.
 * Every attempt is a database acquisition, so it waits for a scan running in any
 * process or on any host.
 */
export async function waitForScanSession(
  pool: Pool,
  organizationId: string,
  target: LeaseTarget,
  timing: LeaseTiming = {}
): Promise<LeaseSession> {
  const pollMs = timing.pollMs ?? SCAN_WAIT_POLL_MS;
  const capMs = timing.capMs ?? SCAN_WAIT_CAP_MS;
  const sleep = timing.sleep ?? realSleep;
  const started = Date.now();
  for (;;) {
    const session = await onTaggedConnection(pool, organizationId, (client) =>
      openScanSession(pool, client, organizationId, target, timing)
    );
    if (session) return session;
    if (Date.now() - started + pollMs > capMs) throw new ScanBusyError(organizationId);
    await sleep(pollMs);
  }
}

/** The state of the organization's scan lease, read on a tagged connection. */
export async function scanLeaseState(pool: Pool, organizationId: string, awsAccountId: string) {
  return onTaggedConnection(pool, organizationId, (client) =>
    readScanLeaseState(client, { organizationId, awsAccountId, scanKind: SCAN_KIND_DISCOVERY })
  );
}

export { realSleep as sleep };
