/**
 * Compute Optimizer PR-2: the scan's rightsizing read (compute-optimizer-scan-read.ts).
 *   - Pure (fake store, fake source, compareRolePolicies spied): the region with no endpoint,
 *     the D2 decision from the saved compare, the D3 re-compare when due (saved with trigger
 *     'scan_rightsizing') and NO call while still unknown, the no-call reads (D7), the D5
 *     holds, what is saved.
 *   - Database (the shared aws_accounts fixture, a real aws_connection_checks): the store
 *     round-trips through the fence; a scan_rightsizing compare saves; the readiness is
 *     monotonic; another connection's identity reads and writes nothing.
 *   - Before the migration (D4): a missing column (42703/42P01) or the old trigger CHECK
 *     (23514) is tolerated: nothing stored, nothing thrown.
 * No AWS. Placeholders only.
 */
import { Pool } from 'pg';
import * as policyCompare from '../connect-policy-compare';
import type { PolicyCompareResult } from '../connect-policy-compare';
import {
  databaseRightsizingReadinessStore,
  readRightsizingForScan,
  type RightsizingConnection,
  type RightsizingReadinessStore,
} from '../compute-optimizer-scan-read';
import { storedReadiness, type StoredComputeOptimizerReadiness } from '../compute-optimizer-readiness';
import type { RightsizingSource, RightsizingSourceRead } from '../rightsizing-source';
import * as repository from '../../repositories/aws-connection-checks.repository';
import { readConnectionChecks } from '../../repositories/aws-connection-checks.repository';
import { awsConnectionIdentity } from '../../repositories/aws-accounts.repository';
import { ensureSharedFixtureTable } from '../../routes/__tests__/shared-fixture-tables';
import { pool as appPool } from '../../config/database';
import { LeaseLostError } from '../scan-lease';

const NOW = new Date('2026-12-14T12:00:00.000Z');
const MIN = 60_000;
const ORG = '00000000-0000-4000-8000-0000000000c1';
const CONNECTION: RightsizingConnection = {
  awsAccountRowId: '00000000-0000-4000-8000-0000000000a1', identity: 'connection-a1',
  roleArn: 'arn:aws:iam::123456789012:role/DevControlRole', awsAccountId: '123456789012',
};
const compare = (overrides: Record<string, unknown> = {}) => ({
  unreadable: false, securityAudit: 'attached', viewOnlyAccess: 'attached', readExtras: 'matches', readOnlyAccess: false,
  otherAwsManaged: [], otherCount: 0, contractVersion: 1, computeOptimizerRead: 'matches', denyExtras: 'matches', ...overrides,
}) as PolicyCompareResult;
const V2 = compare();
const V1 = compare({ computeOptimizerRead: 'missing', denyExtras: 'missing' });
const AVAILABLE: RightsizingSourceRead = { state: 'available', enrollment: 'active', records: [], idleRecords: [], resourceErrorIdentifiers: [], idleResourceErrorIdentifiers: [] };

function fakeStore(policy: PolicyCompareResult | null, options: { due?: boolean; stored?: StoredComputeOptimizerReadiness | null; readThrows?: boolean } = {}) {
  const saved: StoredComputeOptimizerReadiness[] = [];
  const store = {
    readChecks: jest.fn(async () => {
      if (options.readThrows) throw new Error('db down');
      return policy === null ? null : { policy_result: policy, policy_checked_at: new Date(NOW.getTime() - 2 * 3600e3) };
    }),
    scanCompareDue: jest.fn(() => options.due ?? false),
    savePolicy: jest.fn(async () => true),
    readReadiness: jest.fn(async () => options.stored ?? null),
    saveReadiness: jest.fn(async (_o: string, _c: RightsizingConnection, r: StoredComputeOptimizerReadiness) => { saved.push(r); return true; }),
  };
  return { store: store as typeof store & RightsizingReadinessStore, saved };
}
function fakeSource(read: RightsizingSourceRead = AVAILABLE) {
  const source = { read: jest.fn(async () => read) } as unknown as RightsizingSource & { read: jest.Mock };
  return source;
}
const iam = { send: jest.fn() } as unknown as policyCompare.IamSender;
const scan = (store: RightsizingReadinessStore, source: RightsizingSource, over: Partial<Parameters<typeof readRightsizingForScan>[0]> = {}) =>
  readRightsizingForScan({ organizationId: ORG, region: 'us-east-1', now: NOW, connection: CONNECTION, iam, source, store, checkpoint: () => undefined, ...over });
/** A scan lease check whose lease is lost: throws as LeaseSession.checkpoint does (placeholder key). */
const leaseLost = (afterCalls = 0) => {
  let calls = 0;
  return jest.fn(() => {
    calls += 1;
    if (calls > afterCalls) throw new LeaseLostError('lease_lost', { table: 'aws_scan_leases', organizationId: ORG, awsAccountId: CONNECTION.awsAccountRowId, scanKind: 'discovery' });
  });
};

beforeEach(() => {
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

describe('the decision before any call', () => {
  it('a home region with no endpoint: not available in this region; nothing read, called or saved', async () => {
    const { store } = fakeStore(V2);
    const source = fakeSource();
    expect(await scan(store, source, { region: 'mx-central-1' })).toEqual({ state: 'not_available_in_region' });
    expect(source.read).not.toHaveBeenCalled();
    expect(store.readChecks).not.toHaveBeenCalled();
    expect(store.saveReadiness).not.toHaveBeenCalled();
  });

  it('no connection known: couldn\'t check, no call', async () => {
    const { store } = fakeStore(V2);
    const source = fakeSource();
    expect(await scan(store, source, { connection: null })).toEqual({ state: 'couldnt_check', reason: 'error' });
    expect(source.read).not.toHaveBeenCalled();
  });

  it('the saved compare could not be read: couldn\'t check, no call', async () => {
    const { store } = fakeStore(V2, { readThrows: true });
    const source = fakeSource();
    expect(await scan(store, source)).toEqual({ state: 'couldnt_check', reason: 'error' });
    expect(source.read).not.toHaveBeenCalled();
  });

  it('a known v1 role: update_connection, NO call, saved as update_required with no hold', async () => {
    const { store, saved } = fakeStore(V1);
    const source = fakeSource();
    expect(await scan(store, source)).toEqual({ state: 'update_connection' });
    expect(source.read).not.toHaveBeenCalled();
    expect(saved).toEqual([expect.objectContaining({ permission: 'update_required', call: 'none', readiness: 'update_required', enrollment: 'not_checked', hold: null, trigger: 'scan' })]);
  });

  it('not v2-ready (ViewOnlyAccess missing): not_capable, no call', async () => {
    const { store, saved } = fakeStore(compare({ viewOnlyAccess: 'missing' }));
    const source = fakeSource();
    expect(await scan(store, source)).toEqual({ state: 'not_capable' });
    expect(source.read).not.toHaveBeenCalled();
    expect(saved[0]).toMatchObject({ permission: 'not_capable', call: 'none' });
  });

  it('v2-ready: one read, saved with its outcome', async () => {
    const { store, saved } = fakeStore(V2);
    const source = fakeSource();
    expect(await scan(store, source)).toEqual(AVAILABLE);
    expect(source.read).toHaveBeenCalledWith({ region: 'us-east-1', now: NOW });
    expect(saved).toEqual([expect.objectContaining({ permission: 'v2_ready', call: 'succeeded', readiness: 'available', enrollment: 'active', hold: null })]);
  });
});

describe('D3: no usable saved compare', () => {
  it('not due: still unknown, NO call, saved as unknown_role ("Couldn\'t check")', async () => {
    const { store, saved } = fakeStore(null, { due: false });
    const spy = jest.spyOn(policyCompare, 'compareRolePolicies');
    const source = fakeSource();
    expect(await scan(store, source)).toEqual({ state: 'couldnt_check', reason: 'error' });
    expect(spy).not.toHaveBeenCalled();
    expect(source.read).not.toHaveBeenCalled();
    expect(saved[0]).toMatchObject({ permission: 'unknown_role', readiness: 'unknown_role', call: 'none' });
  });

  it('due: re-compared first with the scan\'s IAM client, saved as scan_rightsizing, then decided (v2-ready -> one call)', async () => {
    const { store } = fakeStore(null, { due: true });
    const spy = jest.spyOn(policyCompare, 'compareRolePolicies').mockResolvedValue(V2);
    const source = fakeSource();
    expect(await scan(store, source)).toEqual(AVAILABLE);
    expect(spy).toHaveBeenCalledWith(expect.objectContaining({ iam, roleArn: CONNECTION.roleArn, accountId: CONNECTION.awsAccountId }));
    expect(store.savePolicy).toHaveBeenCalledWith(ORG, CONNECTION, { result: V2, at: NOW, trigger: 'scan_rightsizing' });
    expect(source.read).toHaveBeenCalledTimes(1);
  });

  it('due, and the re-compare is still unknown (unreadable): NO call', async () => {
    const { store } = fakeStore(null, { due: true });
    jest.spyOn(policyCompare, 'compareRolePolicies').mockResolvedValue({ unreadable: true } as PolicyCompareResult);
    const source = fakeSource();
    expect(await scan(store, source)).toEqual({ state: 'couldnt_check', reason: 'error' });
    expect(source.read).not.toHaveBeenCalled();
  });

  it('due, and the re-compare finds v1: update_connection, no call', async () => {
    const { store } = fakeStore(null, { due: true });
    jest.spyOn(policyCompare, 'compareRolePolicies').mockResolvedValue(V1);
    const source = fakeSource();
    expect(await scan(store, source)).toEqual({ state: 'update_connection' });
    expect(source.read).not.toHaveBeenCalled();
  });

  it('due but no IAM client: no re-compare, no call', async () => {
    const { store } = fakeStore(null, { due: true });
    const spy = jest.spyOn(policyCompare, 'compareRolePolicies');
    const source = fakeSource();
    expect(await scan(store, source, { iam: undefined })).toEqual({ state: 'couldnt_check', reason: 'error' });
    expect(spy).not.toHaveBeenCalled();
    expect(source.read).not.toHaveBeenCalled();
  });

  it('a usable saved compare is never re-compared, even when due', async () => {
    const { store } = fakeStore(V1, { due: true });
    const spy = jest.spyOn(policyCompare, 'compareRolePolicies');
    await scan(store, fakeSource());
    expect(spy).not.toHaveBeenCalled();
  });
});

describe('D5: holds on the scan', () => {
  const KEY = policyCompare.computeOptimizerRoleKey(V2);
  const left = (outcome: Parameters<typeof storedReadiness>[0]['outcome'], at: Date, roleKey = KEY) =>
    storedReadiness({ outcome, decision: 'call', roleKey, at, trigger: 'scan' });
  const NOT_ENROLLED = { call: 'succeeded' as const, enrollment: 'inactive' as const, readiness: 'not_enrolled' as const, failure: null };
  const DENIED = { call: 'access_denied' as const, enrollment: 'couldnt_check' as const, readiness: 'couldnt_check' as const, failure: 'access_denied' as const };
  const TIMEOUT = { call: 'failed' as const, enrollment: 'couldnt_check' as const, readiness: 'couldnt_check' as const, failure: 'timeout' as const };

  it.each([
    ['not enrolled, 23 h 59 m ago', NOT_ENROLLED, 24 * 60 - 1, { state: 'not_enrolled' }],
    ['AccessDenied, 23 h 59 m ago, same role', DENIED, 24 * 60 - 1, { state: 'couldnt_check', reason: 'error', accessDenied: true }],
    ['a timeout, 29 m ago', TIMEOUT, 29, { state: 'couldnt_check', reason: 'timeout' }],
  ])('%s: held, no call, nothing saved', async (_label, outcome, minutesAgo, read) => {
    const { store } = fakeStore(V2, { stored: left(outcome, new Date(NOW.getTime() - minutesAgo * MIN)) });
    const source = fakeSource();
    expect(await scan(store, source)).toEqual(read);
    expect(source.read).not.toHaveBeenCalled();
    expect(store.saveReadiness).not.toHaveBeenCalled();
  });

  it.each([
    ['not enrolled, 24 h ago', NOT_ENROLLED, 24 * 60],
    ['AccessDenied, 24 h ago', DENIED, 24 * 60],
    ['a timeout, 30 m ago', TIMEOUT, 30],
  ])('%s: the hold has ended, one call', async (_label, outcome, minutesAgo) => {
    const { store } = fakeStore(V2, { stored: left(outcome, new Date(NOW.getTime() - minutesAgo * MIN)) });
    const source = fakeSource();
    await scan(store, source);
    expect(source.read).toHaveBeenCalledTimes(1);
  });

  it('AccessDenied for a role that has since changed: the hold ends at once', async () => {
    const { store } = fakeStore(V2, { stored: left(DENIED, new Date(NOW.getTime() - MIN), 'contract:2;sa:1;voa:1;roa:1') });
    const source = fakeSource();
    await scan(store, source);
    expect(source.read).toHaveBeenCalledTimes(1);
  });

  it('an AccessDenied read is saved with a 24-hour access_denied hold (D7: "Couldn\'t check")', async () => {
    const { store, saved } = fakeStore(V2);
    const source = fakeSource({ state: 'couldnt_check', reason: 'error', accessDenied: true });
    await scan(store, source);
    expect(saved[0]).toMatchObject({ readiness: 'couldnt_check', failure: 'access_denied', hold: { reason: 'access_denied', until: '2026-12-15T12:00:00.000Z' } });
  });
});

describe('L-2: the scan lease is checked immediately before each save (fake store)', () => {
  const order = (fn: jest.Mock) => fn.mock.invocationCallOrder;

  it('re-compare then read: checked before the compare save, and before the readiness save (after the read)', async () => {
    const { store } = fakeStore(null, { due: true });
    jest.spyOn(policyCompare, 'compareRolePolicies').mockResolvedValue(V2);
    const source = fakeSource();
    const checkpoint = jest.fn();
    await scan(store, source, { checkpoint });
    expect(checkpoint).toHaveBeenCalledTimes(2);
    expect(order(checkpoint)[0]).toBeLessThan(order(store.savePolicy)[0]);
    expect(order(checkpoint)[1]).toBeGreaterThan(order(source.read)[0]);
    expect(order(checkpoint)[1]).toBeLessThan(order(store.saveReadiness)[0]);
  });

  it('no call (v1): checked before the readiness save', async () => {
    const { store } = fakeStore(V1);
    const checkpoint = jest.fn();
    await scan(store, fakeSource(), { checkpoint });
    expect(checkpoint).toHaveBeenCalledTimes(1);
    expect(order(checkpoint)[0]).toBeLessThan(order(store.saveReadiness)[0]);
  });

  it('nothing to save (a hold in force, a region with no endpoint): the lease is not consulted', async () => {
    const checkpoint = jest.fn();
    await scan(fakeStore(V2).store, fakeSource(), { checkpoint, region: 'mx-central-1' });
    const held = storedReadiness({ outcome: { call: 'succeeded', enrollment: 'inactive', readiness: 'not_enrolled', failure: null }, decision: 'call', roleKey: policyCompare.computeOptimizerRoleKey(V2), at: new Date(NOW.getTime() - MIN), trigger: 'scan' });
    await scan(fakeStore(V2, { stored: held }).store, fakeSource(), { checkpoint });
    expect(checkpoint).not.toHaveBeenCalled();
  });

  it('lease lost: LeaseLostError comes out (the caller stops the scan) and nothing is saved', async () => {
    const { store } = fakeStore(null, { due: true });
    jest.spyOn(policyCompare, 'compareRolePolicies').mockResolvedValue(V2);
    const source = fakeSource();
    await expect(scan(store, source, { checkpoint: leaseLost() })).rejects.toBeInstanceOf(LeaseLostError);
    expect(store.savePolicy).not.toHaveBeenCalled();
    expect(store.saveReadiness).not.toHaveBeenCalled();
    expect(source.read).not.toHaveBeenCalled();
  });
});

describe('the database store (real aws_connection_checks, fenced)', () => {
  const pool = new Pool({
    host: process.env.DB_HOST || 'localhost', port: parseInt(process.env.DB_PORT || '5432'),
    database: process.env.DB_NAME || 'platform_portal', user: process.env.DB_USER || 'postgres', password: process.env.DB_PASSWORD || 'postgres',
  });
  const orgs: string[] = [];
  beforeAll(async () => { await ensureSharedFixtureTable(pool, 'aws_accounts'); });
  afterAll(async () => {
    await pool.query('DELETE FROM aws_accounts WHERE org_id = ANY($1)', [orgs]);
    await pool.query('DELETE FROM organizations WHERE id = ANY($1)', [orgs]);
    await pool.end();
    await appPool.end();
  });
  async function connection(): Promise<{ org: string; connection: RightsizingConnection }> {
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const org = (await pool.query(
      `INSERT INTO organizations (name, slug, display_name, subscription_tier, subscription_status) VALUES ($1, $1, $1, 'free', 'free') RETURNING id::text AS id`,
      [`co-pr2-${suffix}`])).rows[0].id as string;
    orgs.push(org);
    const row = (await pool.query(
      `INSERT INTO aws_accounts (org_id, role_arn, account_id, external_id, region, status, connected_at)
       VALUES ($1, 'arn:aws:iam::123456789012:role/DevControlRole', $2, 'placeholder-external-id', 'us-east-1', 'active', NOW())
       RETURNING id::text AS id, account_id, role_arn, region`, [org, `ph-${suffix}`.slice(0, 32)])).rows[0];
    return { org, connection: { awsAccountRowId: row.id, identity: awsConnectionIdentity(row), roleArn: row.role_arn, awsAccountId: '123456789012' } };
  }
  const readiness = (at: Date, outcome = { call: 'succeeded' as const, enrollment: 'inactive' as const, readiness: 'not_enrolled' as const, failure: null }) =>
    storedReadiness({ outcome, decision: 'call', roleKey: 'contract:2;sa:1;voa:1;roa:0', at, trigger: 'scan' });

  it('round-trips the readiness; an older one never replaces a newer one', async () => {
    const { org, connection: c } = await connection();
    const store = databaseRightsizingReadinessStore(pool);
    expect(await store.readReadiness(org, c)).toBeNull();
    const newer = readiness(NOW);
    expect(await store.saveReadiness(org, c, newer)).toBe(true);
    expect(await store.readReadiness(org, c)).toEqual(newer);
    expect(await store.saveReadiness(org, c, readiness(new Date(NOW.getTime() - MIN)))).toBe(false);
    expect(await store.readReadiness(org, c)).toEqual(newer);
  });

  it('a scan_rightsizing compare saves, and reads back for the decision', async () => {
    const { org, connection: c } = await connection();
    const store = databaseRightsizingReadinessStore(pool);
    expect(await store.savePolicy(org, c, { result: V2, at: NOW, trigger: 'scan_rightsizing' })).toBe(true);
    const row = await store.readChecks(org, c);
    expect(policyCompare.computeOptimizerCallDecision(row!.policy_result)).toBe('call');
    expect((await readConnectionChecks(pool, org, c.awsAccountRowId))!.policy_trigger).toBe('scan_rightsizing');
  });

  it('another connection\'s identity (the connection changed): nothing saved, nothing thrown', async () => {
    const { org, connection: c } = await connection();
    const store = databaseRightsizingReadinessStore(pool);
    expect(await store.saveReadiness(org, { ...c, identity: 'stale-identity' }, readiness(NOW))).toBe(false);
    expect(await store.readReadiness(org, c)).toBeNull();
  });

  describe('L-2: a scan that lost its lease saves nothing (each save; the existing value is unchanged)', () => {
    const EARLIER = new Date(NOW.getTime() - 2 * 3600e3);
    const UNREADABLE = { unreadable: true } as PolicyCompareResult;
    /** The row as stored: the compare, its trigger and time, and the readiness. */
    const stored = async (org: string, c: RightsizingConnection) => {
      const row = (await pool.query(
        `SELECT policy_result, policy_trigger, policy_checked_at, compute_optimizer_readiness FROM aws_connection_checks WHERE organization_id = $1 AND aws_account_id = $2`,
        [org, c.awsAccountRowId])).rows[0];
      return { policy_result: row.policy_result, policy_trigger: row.policy_trigger, policy_checked_at: row.policy_checked_at.toISOString(), readiness: row.compute_optimizer_readiness };
    };
    /** A connection with a saved compare (trigger 'connect', two hours ago) and, optionally, a readiness. */
    async function seeded(compare: PolicyCompareResult, existing: StoredComputeOptimizerReadiness | null) {
      const { org, connection: c } = await connection();
      const store = databaseRightsizingReadinessStore(pool);
      expect(await store.savePolicy(org, c, { result: compare, at: EARLIER, trigger: 'connect' })).toBe(true);
      if (existing) expect(await store.saveReadiness(org, c, existing)).toBe(true);
      return { org, c, store, before: await stored(org, c) };
    }
    const earlierReadiness = (decision: 'call' | 'update_required') => storedReadiness({
      outcome: decision === 'call'
        ? { call: 'succeeded', enrollment: 'active', readiness: 'available', failure: null }
        : { call: 'none', enrollment: 'not_checked', readiness: 'update_required', failure: null },
      decision, roleKey: policyCompare.computeOptimizerRoleKey(decision === 'call' ? V2 : V1), at: EARLIER, trigger: 'scan',
    });

    describe('the compare save (D3 re-compare, trigger scan_rightsizing)', () => {
      it('lease held: the re-compare is saved', async () => {
        const { org, c, store } = await seeded(UNREADABLE, null);
        jest.spyOn(policyCompare, 'compareRolePolicies').mockResolvedValue(V1);
        expect(await scan(store, fakeSource(), { organizationId: org, connection: c, checkpoint: jest.fn() })).toEqual({ state: 'update_connection' });
        const after = await stored(org, c);
        expect(after.policy_trigger).toBe('scan_rightsizing');
        expect(after.policy_checked_at).toBe(NOW.toISOString());
        expect(policyCompare.computeOptimizerCallDecision(after.policy_result)).toBe('update_required');
      });

      it('lease lost: LeaseLostError, the compare is not saved, the stored compare and readiness are unchanged', async () => {
        const { org, c, store, before } = await seeded(UNREADABLE, null);
        jest.spyOn(policyCompare, 'compareRolePolicies').mockResolvedValue(V1);
        await expect(scan(store, fakeSource(), { organizationId: org, connection: c, checkpoint: leaseLost() })).rejects.toBeInstanceOf(LeaseLostError);
        expect(await stored(org, c)).toEqual(before);
        expect(before).toMatchObject({ policy_result: { unreadable: true }, policy_trigger: 'connect', readiness: null });
      });

      it('lease held for the compare, lost before the readiness: the compare is saved, the readiness is not', async () => {
        const { org, c, store } = await seeded(UNREADABLE, null);
        jest.spyOn(policyCompare, 'compareRolePolicies').mockResolvedValue(V1);
        await expect(scan(store, fakeSource(), { organizationId: org, connection: c, checkpoint: leaseLost(1) })).rejects.toBeInstanceOf(LeaseLostError);
        const after = await stored(org, c);
        expect(after.policy_trigger).toBe('scan_rightsizing');
        expect(after.readiness).toBeNull();
      });
    });

    describe('the readiness save without a call (a known v1 role)', () => {
      it('lease held: the new readiness is saved', async () => {
        const { org, c, store } = await seeded(V1, earlierReadiness('update_required'));
        const source = fakeSource();
        await scan(store, source, { organizationId: org, connection: c, checkpoint: jest.fn() });
        expect(source.read).not.toHaveBeenCalled();
        expect((await stored(org, c)).readiness).toMatchObject({ checked_at: NOW.toISOString(), permission: 'update_required' });
      });

      it('lease lost: LeaseLostError, the readiness is not saved, the stored value is unchanged', async () => {
        const existing = earlierReadiness('update_required');
        const { org, c, store, before } = await seeded(V1, existing);
        await expect(scan(store, fakeSource(), { organizationId: org, connection: c, checkpoint: leaseLost() })).rejects.toBeInstanceOf(LeaseLostError);
        expect(await stored(org, c)).toEqual(before);
        expect(before.readiness).toEqual(existing);
      });
    });

    describe('the readiness save after the read (a v2-ready role, no hold)', () => {
      it('lease held: the read\'s readiness is saved', async () => {
        const { org, c, store } = await seeded(V2, earlierReadiness('call'));
        const source = fakeSource();
        expect(await scan(store, source, { organizationId: org, connection: c, checkpoint: jest.fn() })).toEqual(AVAILABLE);
        expect(source.read).toHaveBeenCalledTimes(1);
        expect((await stored(org, c)).readiness).toMatchObject({ checked_at: NOW.toISOString(), permission: 'v2_ready', readiness: 'available' });
      });

      it('lease lost: the read has run, but LeaseLostError, the readiness is not saved, the stored value is unchanged', async () => {
        const existing = earlierReadiness('call');
        const { org, c, store, before } = await seeded(V2, existing);
        const source = fakeSource();
        await expect(scan(store, source, { organizationId: org, connection: c, checkpoint: leaseLost() })).rejects.toBeInstanceOf(LeaseLostError);
        expect(source.read).toHaveBeenCalledTimes(1);
        expect(await stored(org, c)).toEqual(before);
        expect(before.readiness).toEqual(existing);
      });
    });
  });
});

describe('D4: before the founder applies the migration', () => {
  const missing = (code: string) => Object.assign(new Error('column does not exist'), { code });

  it.each(['42703', '42P01'])('a missing column (%s) reads as nothing stored, silently', async (code) => {
    const db = { query: jest.fn().mockRejectedValue(missing(code)) };
    expect(await repository.readComputeOptimizerReadinessOrNull(db as never, ORG, CONNECTION.awsAccountRowId)).toBeNull();
    await expect(repository.readComputeOptimizerReadiness(db as never, ORG, CONNECTION.awsAccountRowId)).rejects.toMatchObject({ code });
  });

  it('other failures are not swallowed by the OrNull read', async () => {
    const db = { query: jest.fn().mockRejectedValue(missing('57014')) };
    await expect(repository.readComputeOptimizerReadinessOrNull(db as never, ORG, CONNECTION.awsAccountRowId)).rejects.toMatchObject({ code: '57014' });
  });

  it.each(['42703', '42P01', '23514'])('the database store: %s on any read or write is nothing stored / not saved, never thrown', async (code) => {
    const failing = { connect: jest.fn().mockResolvedValue({ query: jest.fn().mockRejectedValue(missing(code)), release: jest.fn() }) };
    const store = databaseRightsizingReadinessStore(failing as never);
    await expect(store.readReadiness(ORG, CONNECTION)).resolves.toBeNull();
    await expect(store.saveReadiness(ORG, CONNECTION, storedReadiness({ outcome: { call: 'none', enrollment: 'not_checked', readiness: 'update_required', failure: null }, decision: 'update_required', roleKey: 'k', at: NOW, trigger: 'scan' }))).resolves.toBe(false);
    await expect(store.savePolicy(ORG, CONNECTION, { result: V2, at: NOW, trigger: 'scan_rightsizing' })).resolves.toBe(false);
  });

  it('the scan read on a database without the column still decides and returns (v2-ready: one call; v1: no call)', async () => {
    const store: RightsizingReadinessStore = {
      ...fakeStore(V2).store,
      readReadiness: databaseRightsizingReadinessStore({ connect: jest.fn().mockResolvedValue({ query: jest.fn().mockRejectedValue(missing('42703')), release: jest.fn() }) } as never).readReadiness,
    };
    const source = fakeSource();
    expect(await scan(store, source)).toEqual(AVAILABLE);
    expect(source.read).toHaveBeenCalledTimes(1);
  });
});
