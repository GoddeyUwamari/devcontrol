/**
 * Billing-scope truth fix (founder ruling 2026-12-04; review-logs/multi-account/billing-scope-build.md):
 *   - the rule: distinct LINKED_ACCOUNT groups for the UTC month to date. Another account on
 *     the bill: consolidated (N accounts, N - 1 linked). Only the connected account: single
 *     account. Nothing to decide from, never read, or a failed read: unknown;
 *   - the request: ONE MONTHLY GetCostAndUsage grouped by LINKED_ACCOUNT, no filter, made only
 *     inside a real month-to-date fill on that fill's client, at most once per UTC day; a cache
 *     hit and every reader (cachedBillingScope) send nothing;
 *   - the read is started after the month-to-date read and not awaited: the cost response never
 *     waits for it (review N-3); one read in flight per connection and day;
 *   - an empty answer (no groups yet) is re-read by the next month-to-date fill (review L-2);
 *   - Check again marks the scope stale: the last known value stays until a re-read replaces it
 *     (review L-3);
 *   - a failed read is held 30 minutes (the 20-page refusal 4 h), never fails the month to date,
 *     and is logged by error name only;
 *   - only counts leave the read for a page, an answer or a log: no linked account ID or name
 *     reaches the cache, the cost summary, the AI context or a log. The IDs go to the recorder
 *     alone (S2-2a; its database half is in linked-account-recorder.db.test.ts);
 *   - the AI context: consolidatedBilling true / false / 'unknown' with the linked-account count.
 * Cost Explorer, STS and the database are stubs (no AWS or database call). Account IDs are the
 * documented placeholders; linked accounts are built at run time (no 12-digit literal).
 */
const mockCostExplorerSend = jest.fn();

jest.mock('@aws-sdk/client-sts', () => ({
  ...jest.requireActual('@aws-sdk/client-sts'),
  STSClient: class {
    send = jest.fn(async () => ({ Credentials: { AccessKeyId: 'ASIATESTTEMP', SecretAccessKey: 'test-secret', SessionToken: 'test-session' } }));
  },
}));
jest.mock('@aws-sdk/client-cost-explorer', () => ({
  ...jest.requireActual('@aws-sdk/client-cost-explorer'),
  CostExplorerClient: class {
    send = (...args: unknown[]) => mockCostExplorerSend(...args);
  },
}));
jest.mock('../../config/database', () => ({ pool: { query: jest.fn() } }));

import type { Pool } from 'pg';
import type { ResultByTime } from '@aws-sdk/client-cost-explorer';
import * as database from '../../config/database';
import awsCostService, { AWSCostService, CostExplorerPageCapError } from '../aws-cost.service';
import {
  BILLING_SCOPE_FAILURE_TTL_MS,
  billingScopeFromResults,
  billingScopeRequest,
  costExplorerScopeBillingFields,
  linkedAccountIdsFromResults,
  UNKNOWN_BILLING_SCOPE,
} from '../billing-scope';
import * as recorder from '../linked-account-recorder';
import { consolidatedBillingLine } from '../ai-chat.service';
import { renderProviderProse } from '../ai/evidence/render';
import { collectSection, type CostExplorerScope } from '../ai-context-contract';
import { AIChatContextRepository } from '../../repositories/ai-chat-context.repository';
import { awsConnectionIdentity } from '../../repositories/aws-accounts.repository';
import { StatsController } from '../../controllers/stats.controller';
import { ACCOUNT_ROW, ceLedgerResponse, isBillingScopeInput, type CeInput } from '../../controllers/__tests__/dashboard-money-fixtures';

const ORG = ACCOUNT_ROW.org_id;
const CONNECTED = ACCOUNT_ROW.account_id; // the documented placeholder 123456789012
/** A linked (member) account's ID, built at run time: never a 12-digit literal in this file. */
const member = (i: number) => `${'9'.repeat(8)}${String(i).padStart(4, '0')}`;
const MEMBERS = [1, 2, 3, 4, 5, 6].map(member);
/** An AWS account name Cost Explorer would send in DimensionValueAttributes: must never surface. */
const MEMBER_NAME = 'acme-payments-prod';
const MTD = { start: '2026-12-01', end: '2026-12-05' };

type Sent = { input: CeInput & { GroupBy?: Array<{ Key?: string }>; Filter?: unknown } };
const isScope = (c: unknown[]) => isBillingScopeInput((c[0] as Sent).input);
const scopeSends = () => mockCostExplorerSend.mock.calls.filter(isScope).length;
const spendSends = () => mockCostExplorerSend.mock.calls.filter((c) => !isScope(c)).length;

/** A LINKED_ACCOUNT response for the request's month to date: one group per account, with names. */
function linkedAccountResponse(input: CeInput, accounts: readonly string[]) {
  return {
    ResultsByTime: [{
      TimePeriod: { Start: input.TimePeriod.Start, End: input.TimePeriod.End },
      Total: {},
      Groups: accounts.map((id) => ({ Keys: [id], Metrics: { UnblendedCost: { Amount: '1.00', Unit: 'USD' } } })),
      Estimated: true,
    }],
    DimensionValueAttributes: accounts.map((id) => ({ Value: id, Attributes: { description: MEMBER_NAME } })),
    GroupDefinitions: [{ Type: 'DIMENSION', Key: 'LINKED_ACCOUNT' }],
  };
}

/** Cost Explorer: the fixed ledger for the spend reads; `accounts` (or a failure) for the scope read. */
function answer(scope: readonly string[] | Error) {
  mockCostExplorerSend.mockImplementation(async (command: Sent) => {
    if (!isBillingScopeInput(command.input)) return ceLedgerResponse(command.input, '2026-12-03');
    if (scope instanceof Error) throw scope;
    return linkedAccountResponse(command.input, scope);
  });
}

/** A month-to-date fill, then the billing-scope read it started (the request itself does not wait for it, review N-3). */
async function fill(svc: AWSCostService): Promise<void> {
  await svc.fetchMonthlyCosts(ORG);
  await svc.settleBillingScopeReads();
}

/** A promise settled from outside: holds a Cost Explorer answer back until the test releases it. */
function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

const throttled = () => Object.assign(new Error(`Rate exceeded for account ${MEMBERS[0]}`), { name: 'ThrottlingException' });

let errorLog: jest.SpyInstance;

function at(iso: string): void {
  jest.setSystemTime(new Date(iso));
}

beforeEach(() => {
  jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'queueMicrotask'] });
  at('2026-12-04T15:00:00Z');
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  errorLog = jest.spyOn(console, 'error').mockImplementation(() => {});
  mockCostExplorerSend.mockReset();
});

afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

function result(accounts: readonly string[], start = MTD.start): ResultByTime[] {
  return [{ TimePeriod: { Start: start, End: MTD.end }, Groups: accounts.map((id) => ({ Keys: [id], Metrics: {} })) }];
}

describe('the rule (billingScopeFromResults)', () => {
  it('consolidated N = 2: the connected account and one linked account', () => {
    expect(billingScopeFromResults(result([CONNECTED, member(1)]), MTD, CONNECTED)).toEqual({ scope: 'consolidated', accountCount: 2, linkedAccountCount: 1 });
  });

  it('consolidated N = 5: four linked accounts, never five (the connected account is not linked)', () => {
    expect(billingScopeFromResults(result([member(1), CONNECTED, member(2), member(3), member(4)]), MTD, CONNECTED))
      .toEqual({ scope: 'consolidated', accountCount: 5, linkedAccountCount: 4 });
  });

  it('single account: the only group is the connected account', () => {
    expect(billingScopeFromResults(result([CONNECTED]), MTD, CONNECTED)).toEqual({ scope: 'single_account' });
  });

  it('a payer whose own account had no spend yet: its one member makes the bill consolidated (N = 2)', () => {
    expect(billingScopeFromResults(result([member(1)]), MTD, CONNECTED)).toEqual({ scope: 'consolidated', accountCount: 2, linkedAccountCount: 1 });
  });

  it('nothing to decide from is unknown: no groups yet, no result for the month to date, or empty keys', () => {
    expect(billingScopeFromResults(result([]), MTD, CONNECTED)).toEqual(UNKNOWN_BILLING_SCOPE);
    expect(billingScopeFromResults([], MTD, CONNECTED)).toEqual(UNKNOWN_BILLING_SCOPE);
    expect(billingScopeFromResults(result([CONNECTED, member(1)], '2026-11-01'), MTD, CONNECTED)).toEqual(UNKNOWN_BILLING_SCOPE);
    expect(billingScopeFromResults(result(['', '  ']), MTD, CONNECTED)).toEqual(UNKNOWN_BILLING_SCOPE);
  });

  it('a group repeated across pages counts once', () => {
    expect(billingScopeFromResults(result([CONNECTED, member(1), member(1), CONNECTED]), MTD, CONNECTED)).toEqual({ scope: 'consolidated', accountCount: 2, linkedAccountCount: 1 });
  });

  it('connected account ID not on record: the founder\'s literal rule (> 1 group consolidated, 1 group single)', () => {
    expect(billingScopeFromResults(result([member(1), member(2), member(3)]), MTD, null)).toEqual({ scope: 'consolidated', accountCount: 3, linkedAccountCount: 2 });
    expect(billingScopeFromResults(result([member(1)]), MTD, null)).toEqual({ scope: 'single_account' });
  });

  it('only counts come out: no account ID in any result', () => {
    const scopes = [
      billingScopeFromResults(result([CONNECTED, ...MEMBERS]), MTD, CONNECTED),
      billingScopeFromResults(result(MEMBERS), MTD, null),
    ];
    for (const id of [CONNECTED, ...MEMBERS]) expect(JSON.stringify(scopes)).not.toContain(id);
  });

  it('the request: MONTHLY, the month to date, UnblendedCost, GroupBy LINKED_ACCOUNT only, no Filter', () => {
    expect(billingScopeRequest(MTD)).toEqual({
      TimePeriod: { Start: MTD.start, End: MTD.end },
      Granularity: 'MONTHLY',
      Metrics: ['UNBLENDED_COST'],
      GroupBy: [{ Type: 'DIMENSION', Key: 'LINKED_ACCOUNT' }],
    });
  });

  it('the contract fields: true with the linked count, false, or unknown; nothing else', () => {
    expect(costExplorerScopeBillingFields({ scope: 'consolidated', accountCount: 5, linkedAccountCount: 4 })).toEqual({ consolidatedBilling: true, linkedAccountCount: 4 });
    expect(costExplorerScopeBillingFields({ scope: 'single_account' })).toEqual({ consolidatedBilling: false });
    expect(costExplorerScopeBillingFields(UNKNOWN_BILLING_SCOPE)).toEqual({ consolidatedBilling: 'unknown' });
  });
});

describe('the linked accounts to record (linkedAccountIdsFromResults)', () => {
  const connection = { account_id: CONNECTED, role_arn: ACCOUNT_ROW.role_arn };
  it('the other accounts of the month to date, once each, sorted', () => {
    expect(linkedAccountIdsFromResults(result([member(2), CONNECTED, member(1), member(2)]), MTD, connection)).toEqual([member(1), member(2)]);
    expect(linkedAccountIdsFromResults(result([member(1)], '2026-11-01'), MTD, connection)).toEqual([]);
    expect(linkedAccountIdsFromResults([], MTD, connection)).toEqual([]);
  });
  it("never the connection's own account, by its ID or by its role: a missing row must keep stopping AI (D-4)", () => {
    expect(linkedAccountIdsFromResults(result([CONNECTED]), MTD, connection)).toEqual([]);
    expect(linkedAccountIdsFromResults(result([member(1), member(2)]), MTD, { account_id: null, role_arn: `arn:aws:iam::${member(1)}:role/x` })).toEqual([member(2)]);
  });
  it('a key that is not 12 digits is no account', () => {
    expect(linkedAccountIdsFromResults(result(['NoLinkedAccount', '', member(1).slice(1), `${member(1)}0`, member(3)]), MTD, connection)).toEqual([member(3)]);
  });
});

describe('the read: when it is made, and how often', () => {
  it("a read hands its linked accounts to the recorder, with no further request; a cached or failed one hands over nothing", async () => {
    const record = jest.spyOn(recorder, 'recordLinkedAccounts').mockResolvedValue(undefined);
    const db = { query: jest.fn(async () => ({ rows: [ACCOUNT_ROW] })) } as unknown as Pool;
    const service = new AWSCostService(db);
    answer([member(2), CONNECTED, member(1)]);
    await fill(service);
    await fill(service);
    expect(record.mock.calls).toEqual([[db, ORG, awsConnectionIdentity(ACCOUNT_ROW), [member(1), member(2)]]]);
    expect(mockCostExplorerSend).toHaveBeenCalledTimes(2); // the month to date and the scope, as before
    record.mockClear();
    answer(throttled());
    await fill(new AWSCostService(db));
    expect(record).not.toHaveBeenCalled();
  });

  it('the scope is readable and the cost returned while the recording still waits; settle waits for it', async () => {
    const held = deferred<void>();
    jest.spyOn(recorder, 'recordLinkedAccounts').mockReturnValue(held.promise);
    const service = new AWSCostService({ query: jest.fn(async () => ({ rows: [ACCOUNT_ROW] })) } as unknown as Pool);
    answer([CONNECTED, member(1)]);
    await service.fetchMonthlyCosts(ORG);
    let settled = false;
    const settle = service.settleBillingScopeReads().then(() => { settled = true; });
    for (let i = 0; i < 20; i += 1) await new Promise((r) => setImmediate(r));
    expect(await service.cachedBillingScope(ORG)).toMatchObject({ scope: 'consolidated' });
    expect(settled).toBe(false);
    held.resolve();
    await settle;
  });

  let service: AWSCostService;
  beforeEach(() => {
    service = new AWSCostService({ query: jest.fn(async () => ({ rows: [ACCOUNT_ROW] })) } as unknown as Pool);
  });

  it('a month-to-date fill makes one scope read, on the request shape above, after the spend read', async () => {
    answer([CONNECTED, member(1)]);
    await fill(service);
    expect(mockCostExplorerSend.mock.calls.map(([c]) => (c as Sent).input.GroupBy?.[0]?.Key)).toEqual(['SERVICE', 'LINKED_ACCOUNT']);
    const scopeInput = (mockCostExplorerSend.mock.calls[1][0] as Sent).input;
    expect(scopeInput).toEqual(billingScopeRequest({ start: '2026-12-01', end: '2026-12-05' }));
    expect(scopeInput.Filter).toBeUndefined();
    expect(await service.cachedBillingScope(ORG)).toEqual({ scope: 'consolidated', accountCount: 2, linkedAccountCount: 1 });
  });

  describe("currentConsolidatedBill: the count and its date, only while today's read stands (MA-D13 copy)", () => {
    it('consolidated: the count and when it was read, with no request of its own', async () => {
      answer([CONNECTED, member(1), member(2)]);
      const before = Date.now();
      await fill(service);
      const sent = mockCostExplorerSend.mock.calls.length;
      const bill = await service.currentConsolidatedBill(ORG);
      expect(bill).toEqual({ accountCount: 3, asOf: expect.any(String) });
      expect(Date.parse(bill!.asOf)).toBeGreaterThanOrEqual(before);
      expect(mockCostExplorerSend).toHaveBeenCalledTimes(sent);
    });

    it('null before any read, for one account, and once Check again marked the read stale', async () => {
      expect(await service.currentConsolidatedBill(ORG)).toBeNull();
      expect(mockCostExplorerSend).not.toHaveBeenCalled();
      answer([CONNECTED]);
      await fill(service);
      expect(await service.currentConsolidatedBill(ORG)).toBeNull();

      const payer = new AWSCostService({ query: jest.fn(async () => ({ rows: [ACCOUNT_ROW] })) } as unknown as Pool);
      answer([CONNECTED, member(1)]);
      await fill(payer);
      expect(await payer.currentConsolidatedBill(ORG)).toMatchObject({ accountCount: 2 });
      payer.clearBillingScope(ORG, awsConnectionIdentity(ACCOUNT_ROW as never));
      // The page's last known value still answers cachedBillingScope; copy with a date does not use it.
      expect(await payer.cachedBillingScope(ORG)).toMatchObject({ scope: 'consolidated' });
      expect(await payer.currentConsolidatedBill(ORG)).toBeNull();
    });

    it('null when the connection cannot be read', async () => {
      const broken = new AWSCostService({ query: jest.fn(async () => { throw new Error('down'); }) } as unknown as Pool);
      expect(await broken.currentConsolidatedBill(ORG)).toBeNull();
    });
  });

  it('readers never send: cachedBillingScope before any fill is unknown, with no request', async () => {
    answer([CONNECTED, member(1)]);
    for (let i = 0; i < 20; i++) expect(await service.cachedBillingScope(ORG)).toEqual(UNKNOWN_BILLING_SCOPE);
    expect(mockCostExplorerSend).not.toHaveBeenCalled();
  });

  it('a day of page loads (every 10 minutes, 00:00 to 23:50 UTC): ONE scope read; the spend read only on its 4 h fills', async () => {
    answer([CONNECTED, ...MEMBERS.slice(0, 4)]);
    for (let minute = 0; minute < 24 * 60; minute += 10) {
      at(new Date(Date.UTC(2026, 11, 4, 0, minute)).toISOString());
      await fill(service);
      expect(await service.cachedBillingScope(ORG)).toEqual({ scope: 'consolidated', accountCount: 5, linkedAccountCount: 4 });
    }
    expect(spendSends()).toBe(6);
    expect(scopeSends()).toBe(1);
  });

  it('a new UTC day: one more read (the key is the connection and the day)', async () => {
    answer([CONNECTED]);
    at('2026-12-04T23:59:00Z');
    await fill(service);
    at('2026-12-05T00:01:00Z');
    expect(await service.cachedBillingScope(ORG)).toEqual(UNKNOWN_BILLING_SCOPE);
    await fill(service);
    expect(await service.cachedBillingScope(ORG)).toEqual({ scope: 'single_account' });
    expect(scopeSends()).toBe(2);
  });

  it('per connection: after a reconnect (new identity) the old connection\'s scope is never read; the new one reads its own', async () => {
    let row: typeof ACCOUNT_ROW = ACCOUNT_ROW;
    service = new AWSCostService({ query: jest.fn(async () => ({ rows: [row] })) } as unknown as Pool);
    answer([CONNECTED, member(1)]);
    await fill(service);
    expect(await service.cachedBillingScope(ORG)).toMatchObject({ scope: 'consolidated' });
    row = { ...ACCOUNT_ROW, id: 'acct-row-2' };
    expect(await service.cachedBillingScope(ORG)).toEqual(UNKNOWN_BILLING_SCOPE);
    answer([CONNECTED]);
    await fill(service);
    expect(await service.cachedBillingScope(ORG)).toEqual({ scope: 'single_account' });
    expect(scopeSends()).toBe(2);
  });

  it('a failed spend read makes no scope read', async () => {
    mockCostExplorerSend.mockRejectedValue(throttled());
    await expect(service.fetchMonthlyCosts(ORG)).rejects.toMatchObject({ name: 'ThrottlingException' });
    expect(scopeSends()).toBe(0);
  });
});

describe('Check again marks the cached scope stale for that connection (ruling Q7, review L-3)', () => {
  type Entry = { data: unknown; timestamp: number; holdMs: number; stale: boolean };
  const cacheOf = (svc: AWSCostService) => (svc as unknown as { billingScopeCache: Map<string, Entry>; billingScopeFailures: Map<string, unknown>; monthlyCostCache: Map<string, unknown> });
  const identityOf = (svc: AWSCostService) => JSON.parse([...cacheOf(svc).billingScopeCache.keys()][0])[1] as string;

  it('consolidated copy stays after Check again; the next fill re-reads, and single_account replaces it', async () => {
    const service = new AWSCostService({ query: jest.fn(async () => ({ rows: [ACCOUNT_ROW] })) } as unknown as Pool);
    answer([CONNECTED, member(1), member(2)]);
    await fill(service);
    const consolidated = { scope: 'consolidated', accountCount: 3, linkedAccountCount: 2 };
    expect(await service.cachedBillingScope(ORG)).toEqual(consolidated);
    const identity = identityOf(service);
    // A held failure for an earlier day of the same connection is forgotten.
    cacheOf(service).billingScopeFailures.set(JSON.stringify([ORG, identity, 'billing_scope', '2026-12-03']), { timestamp: Date.now(), holdMs: BILLING_SCOPE_FAILURE_TTL_MS });
    const sendsBefore = mockCostExplorerSend.mock.calls.length;

    service.clearBillingScope(ORG, identity);
    expect(mockCostExplorerSend.mock.calls.length).toBe(sendsBefore);
    expect(cacheOf(service).billingScopeFailures.size).toBe(0);
    // Not deleted: the last known value keeps driving the copy, marked stale.
    expect([...cacheOf(service).billingScopeCache.values()].map((e) => e.stale)).toEqual([true]);
    for (const minutes of [1, 120, 239]) {
      at(new Date(Date.UTC(2026, 11, 4, 15, minutes)).toISOString());
      await fill(service); // answered from the 4 h month-to-date cache: no fill, no read
      expect(await service.cachedBillingScope(ORG)).toEqual(consolidated);
    }
    expect(scopeSends()).toBe(1);

    // The members left the bill since: the next month-to-date fill (same UTC day) reads it again.
    answer([CONNECTED]);
    at('2026-12-04T19:00:00Z');
    await fill(service);
    expect(scopeSends()).toBe(2);
    expect(await service.cachedBillingScope(ORG)).toEqual({ scope: 'single_account' });
    expect([...cacheOf(service).billingScopeCache.values()].map((e) => e.stale)).toEqual([false]);
    // Re-read once, then held for the day again.
    at('2026-12-04T23:30:00Z');
    await fill(service);
    expect(scopeSends()).toBe(2);
  });

  it('a re-read after Check again that fails keeps the last known value (stale), and the next fill after the hold reads again', async () => {
    const service = new AWSCostService({ query: jest.fn(async () => ({ rows: [ACCOUNT_ROW] })) } as unknown as Pool);
    answer([CONNECTED, member(1)]);
    await fill(service);
    service.clearBillingScope(ORG, identityOf(service));
    answer(throttled());
    cacheOf(service).monthlyCostCache.clear();
    await fill(service);
    expect(scopeSends()).toBe(2);
    expect(await service.cachedBillingScope(ORG)).toEqual({ scope: 'consolidated', accountCount: 2, linkedAccountCount: 1 });
    answer([CONNECTED]);
    at('2026-12-04T15:31:00Z');
    cacheOf(service).monthlyCostCache.clear();
    await fill(service);
    expect(scopeSends()).toBe(3);
    expect(await service.cachedBillingScope(ORG)).toEqual({ scope: 'single_account' });
  });

  it('Check again while a read is in flight: what that read stores is stale, so the next fill reads again', async () => {
    const service = new AWSCostService({ query: jest.fn(async () => ({ rows: [ACCOUNT_ROW] })) } as unknown as Pool);
    const held = deferred<unknown>();
    mockCostExplorerSend.mockImplementation(async (command: Sent) => (
      isBillingScopeInput(command.input) ? held.promise : ceLedgerResponse(command.input, '2026-12-03')));
    await service.fetchMonthlyCosts(ORG);
    const identity = JSON.parse([...(service as unknown as { billingScopeInFlight: Map<string, unknown> }).billingScopeInFlight.keys()][0])[1] as string;
    service.clearBillingScope(ORG, identity);
    held.resolve(linkedAccountResponse(billingScopeRequest({ start: '2026-12-01', end: '2026-12-05' }) as CeInput, [CONNECTED, member(1)]));
    await service.settleBillingScopeReads();
    expect(await service.cachedBillingScope(ORG)).toEqual({ scope: 'consolidated', accountCount: 2, linkedAccountCount: 1 });
    expect([...cacheOf(service).billingScopeCache.values()].map((e) => e.stale)).toEqual([true]);
    answer([CONNECTED]);
    cacheOf(service).monthlyCostCache.clear();
    await fill(service);
    expect(scopeSends()).toBe(2);
    expect(await service.cachedBillingScope(ORG)).toEqual({ scope: 'single_account' });
  });

  it('another connection of the same organization, and another organization, are untouched', () => {
    const service = new AWSCostService({ query: jest.fn() } as unknown as Pool);
    const entry = () => ({ data: { scope: 'single_account' }, timestamp: Date.now(), holdMs: 24 * 60 * 60 * 1000, stale: false });
    const keep1 = JSON.stringify([ORG, 'other-connection', 'billing_scope', '2026-12-04']);
    const keep2 = JSON.stringify(['another-org', 'conn-1', 'billing_scope', '2026-12-04']);
    const mark = JSON.stringify([ORG, 'conn-1', 'billing_scope', '2026-12-04']);
    const markEarlier = JSON.stringify([ORG, 'conn-1', 'billing_scope', '2026-12-03']);
    // A connection whose identity merely starts with the cleared one's is not it.
    const prefixLike = JSON.stringify([ORG, 'conn-10', 'billing_scope', '2026-12-04']);
    for (const k of [keep1, keep2, mark, markEarlier, prefixLike]) cacheOf(service).billingScopeCache.set(k, entry());
    service.clearBillingScope(ORG, 'conn-1');
    const staleKeys = [...cacheOf(service).billingScopeCache].filter(([, e]) => e.stale).map(([k]) => k);
    expect(staleKeys.sort()).toEqual([mark, markEarlier].sort());
    expect(cacheOf(service).billingScopeCache.size).toBe(5);
  });
});

describe('billingScopePending (the cache-only lookup behind the summary flag)', () => {
  type Entry = { data: unknown; timestamp: number; holdMs: number; stale: boolean };
  let service: AWSCostService;
  const maps = () => service as unknown as { billingScopeCache: Map<string, Entry>; billingScopeFailures: Map<string, unknown>; billingScopeInFlight: Map<string, unknown>; monthlyCostInFlight: Map<string, unknown> };
  const todayKey = () => JSON.stringify([ORG, awsConnectionIdentity(ACCOUNT_ROW), 'billing_scope', '2026-12-04']);
  /** Today's month-to-date fill, in flight (the request period of 2026-12-04: Nov 1 to Dec 5). */
  const fillInFlight = (day = '2026-12-05', org = ORG) => maps().monthlyCostInFlight.set(
    JSON.stringify([org, awsConnectionIdentity(ACCOUNT_ROW), 'month_to_date', '2026-11-01', day]), new Promise(() => {}));
  const entry = (data: unknown, stale = false): Entry => ({ data, timestamp: Date.now(), holdMs: 24 * 60 * 60 * 1000, stale });
  beforeEach(() => {
    service = new AWSCostService({ query: jest.fn(async () => ({ rows: [ACCOUNT_ROW] })) } as unknown as Pool);
  });

  it('in flight: pending, whatever the response showed', async () => {
    maps().billingScopeInFlight.set(todayKey(), { promise: Promise.resolve(), superseded: false });
    expect(await service.billingScopePending(ORG, 'unknown')).toBe(true);
    expect(await service.billingScopePending(ORG, true)).toBe(true);
  });

  it('founder addendum: cachedBillingScope is unknown while a read is in flight, even over a decided or stale entry', async () => {
    maps().billingScopeCache.set(todayKey(), entry({ scope: 'consolidated', accountCount: 2, linkedAccountCount: 1 }, true));
    expect(await service.cachedBillingScope(ORG)).toEqual({ scope: 'consolidated', accountCount: 2, linkedAccountCount: 1 });
    maps().billingScopeInFlight.set(todayKey(), { promise: Promise.resolve(), superseded: true });
    expect(await service.cachedBillingScope(ORG)).toEqual(UNKNOWN_BILLING_SCOPE);
  });

  it('in flight over an existing entry: still pending (the L-2 re-read of an empty answer; a re-read after Check again)', async () => {
    maps().billingScopeCache.set(todayKey(), { ...entry(UNKNOWN_BILLING_SCOPE), holdMs: 4 * 60 * 60 * 1000 });
    expect(await service.billingScopePending(ORG, 'unknown')).toBe(false);
    maps().billingScopeInFlight.set(todayKey(), { promise: Promise.resolve(), superseded: false });
    expect(await service.billingScopePending(ORG, 'unknown')).toBe(true);
    maps().billingScopeCache.set(todayKey(), entry({ scope: 'single_account' }, true));
    expect(await service.billingScopePending(ORG, false)).toBe(true);
  });

  it('review RC-N2: nothing read and nothing failed today: pending only while today\'s month-to-date fill is in flight (its success starts the read)', async () => {
    // No read in flight and none about to start (e.g. Check again cleared a held failure while the month to date is cached).
    expect(await service.billingScopePending(ORG, 'unknown')).toBe(false);
    // Another day's fill, or another organization's, starts no read for today's key.
    fillInFlight('2026-12-04');
    fillInFlight('2026-12-05', 'other-org');
    expect(await service.billingScopePending(ORG, 'unknown')).toBe(false);
    fillInFlight();
    expect(await service.billingScopePending(ORG, 'unknown')).toBe(true);
    // A held failure still wins: that fill would start no read.
    maps().billingScopeFailures.set(todayKey(), { timestamp: Date.now(), holdMs: BILLING_SCOPE_FAILURE_TTL_MS });
    expect(await service.billingScopePending(ORG, 'unknown')).toBe(false);
  });

  it('the response showed unknown but a decided scope is there now (finished in between): pending', async () => {
    maps().billingScopeCache.set(todayKey(), entry({ scope: 'consolidated', accountCount: 2, linkedAccountCount: 1 }));
    expect(await service.billingScopePending(ORG, 'unknown')).toBe(true);
    expect(await service.billingScopePending(ORG, true)).toBe(false);
    maps().billingScopeCache.set(todayKey(), entry({ scope: 'single_account' }));
    expect(await service.billingScopePending(ORG, 'unknown')).toBe(true);
    expect(await service.billingScopePending(ORG, false)).toBe(false);
  });

  it('done: an empty answer, a stale value with no read running, a failed read (held or not): not pending', async () => {
    maps().billingScopeCache.set(todayKey(), entry(UNKNOWN_BILLING_SCOPE));
    expect(await service.billingScopePending(ORG, 'unknown')).toBe(false);
    maps().billingScopeCache.set(todayKey(), entry({ scope: 'consolidated', accountCount: 2, linkedAccountCount: 1 }, true));
    expect(await service.billingScopePending(ORG, true)).toBe(false);
    maps().billingScopeCache.clear();
    maps().billingScopeFailures.set(todayKey(), { timestamp: Date.now(), holdMs: BILLING_SCOPE_FAILURE_TTL_MS });
    expect(await service.billingScopePending(ORG, 'unknown')).toBe(false);
    maps().billingScopeFailures.set(todayKey(), { timestamp: Date.now() - 2 * BILLING_SCOPE_FAILURE_TTL_MS, holdMs: BILLING_SCOPE_FAILURE_TTL_MS });
    expect(await service.billingScopePending(ORG, 'unknown')).toBe(false);
  });

  it('yesterday\'s entry does not count as today\'s; no connection or a lookup error: not pending; it never sends', async () => {
    maps().billingScopeCache.set(JSON.stringify([ORG, awsConnectionIdentity(ACCOUNT_ROW), 'billing_scope', '2026-12-03']), entry({ scope: 'single_account' }));
    fillInFlight();
    expect(await service.billingScopePending(ORG, 'unknown')).toBe(true);
    const none = new AWSCostService({ query: jest.fn(async () => ({ rows: [] })) } as unknown as Pool);
    expect(await none.billingScopePending(ORG, 'unknown')).toBe(false);
    const broken = new AWSCostService({ query: jest.fn(async () => { throw new Error('db down'); }) } as unknown as Pool);
    expect(await broken.billingScopePending(ORG, 'unknown')).toBe(false);
    expect(mockCostExplorerSend).not.toHaveBeenCalled();
  });
});

describe('an empty answer (no groups yet) is re-read by the next fill (review L-2)', () => {
  let service: AWSCostService;
  beforeEach(() => {
    service = new AWSCostService({ query: jest.fn(async () => ({ rows: [ACCOUNT_ROW] })) } as unknown as Pool);
  });

  it('Dec 1 00:30 empty, then data: the 04:31 fill re-reads and the scope is consolidated; no read between fills, none after', async () => {
    answer([]);
    at('2026-12-01T00:30:00Z');
    await fill(service);
    expect(scopeSends()).toBe(1);
    expect(await service.cachedBillingScope(ORG)).toEqual(UNKNOWN_BILLING_SCOPE);

    // Cost Explorer now has groups; page loads inside the month-to-date cache send nothing.
    answer([CONNECTED, member(1), member(2)]);
    for (const t of ['2026-12-01T01:00:00Z', '2026-12-01T03:00:00Z', '2026-12-01T04:29:00Z']) {
      at(t);
      await fill(service);
    }
    expect(scopeSends()).toBe(1);

    at('2026-12-01T04:31:00Z');
    await fill(service);
    expect(scopeSends()).toBe(2);
    expect(await service.cachedBillingScope(ORG)).toEqual({ scope: 'consolidated', accountCount: 3, linkedAccountCount: 2 });

    // Decided: held for the rest of the UTC day.
    for (let minute = 4 * 60 + 40; minute < 24 * 60; minute += 30) {
      at(new Date(Date.UTC(2026, 11, 1, 0, minute)).toISOString());
      await fill(service);
    }
    expect(scopeSends()).toBe(2);
    expect(await service.cachedBillingScope(ORG)).toEqual({ scope: 'consolidated', accountCount: 3, linkedAccountCount: 2 });
  });

  it('the empty answer is stamped with the fill\'s start, not the read\'s end: a slow read still lets the next fill re-read', async () => {
    const held = deferred<unknown>();
    mockCostExplorerSend.mockImplementation(async (command: Sent) => (
      isBillingScopeInput(command.input) ? held.promise : ceLedgerResponse(command.input, '2026-12-03')));
    at('2026-12-01T00:30:00Z');
    await service.fetchMonthlyCosts(ORG);
    at('2026-12-01T00:31:00Z'); // the scope read answers a minute later
    held.resolve(linkedAccountResponse(billingScopeRequest({ start: '2026-12-01', end: '2026-12-02' }) as CeInput, []));
    await service.settleBillingScopeReads();
    expect(await service.cachedBillingScope(ORG)).toEqual(UNKNOWN_BILLING_SCOPE);

    answer([CONNECTED, member(1)]);
    at('2026-12-01T04:30:30Z'); // the month to date (00:30) has expired; the empty answer must have too
    await fill(service);
    expect(scopeSends()).toBe(2);
    expect(await service.cachedBillingScope(ORG)).toEqual({ scope: 'consolidated', accountCount: 2, linkedAccountCount: 1 });
  });

  it('empty all day: one read per month-to-date fill, never more (here 6 fills, 6 reads)', async () => {
    answer([]);
    for (let minute = 30; minute < 24 * 60; minute += 10) {
      at(new Date(Date.UTC(2026, 11, 1, 0, minute)).toISOString());
      await fill(service);
    }
    expect(spendSends()).toBe(6);
    expect(scopeSends()).toBe(6);
    expect(await service.cachedBillingScope(ORG)).toEqual(UNKNOWN_BILLING_SCOPE);
  });
});

describe('the read does not delay the cost response (review N-3)', () => {
  let service: AWSCostService;
  const inFlight = () => (service as unknown as { billingScopeInFlight: Map<string, unknown> }).billingScopeInFlight;
  const dropMonthlyCache = () => (service as unknown as { monthlyCostCache: Map<string, unknown> }).monthlyCostCache.clear();
  beforeEach(() => {
    service = new AWSCostService({ query: jest.fn(async () => ({ rows: [ACCOUNT_ROW] })) } as unknown as Pool);
  });

  /** Cost Explorer answers the spend reads at once and holds the scope read until `held` is released. */
  function holdScopeRead() {
    const held = deferred<unknown>();
    mockCostExplorerSend.mockImplementation(async (command: Sent) => (
      isBillingScopeInput(command.input) ? held.promise : ceLedgerResponse(command.input, '2026-12-03')));
    return () => held.resolve(linkedAccountResponse(billingScopeRequest({ start: '2026-12-01', end: '2026-12-05' }) as CeInput, [CONNECTED, member(1)]));
  }

  it('the first load of the day returns while the scope read is still pending; the scope arrives afterwards', async () => {
    const release = holdScopeRead();
    const outcome = await Promise.race([
      service.fetchMonthlyCosts(ORG).then(() => 'returned'),
      new Promise((r) => setTimeout(() => r('still waiting'), 200)),
    ]);
    expect(outcome).toBe('returned');
    expect(scopeSends()).toBe(1);
    expect(inFlight().size).toBe(1);
    expect(await service.cachedBillingScope(ORG)).toEqual(UNKNOWN_BILLING_SCOPE);
    release();
    await service.settleBillingScopeReads();
    expect(inFlight().size).toBe(0);
    expect(await service.cachedBillingScope(ORG)).toEqual({ scope: 'consolidated', accountCount: 2, linkedAccountCount: 1 });
  });

  it('concurrent first loads: one spend read and one scope read', async () => {
    const release = holdScopeRead();
    await Promise.all(Array.from({ length: 5 }, () => service.fetchMonthlyCosts(ORG)));
    release();
    await service.settleBillingScopeReads();
    expect(spendSends()).toBe(1);
    expect(scopeSends()).toBe(1);
  });

  it('a second fill while the scope read is still in flight starts no other read', async () => {
    const release = holdScopeRead();
    await service.fetchMonthlyCosts(ORG);
    dropMonthlyCache();
    await service.fetchMonthlyCosts(ORG);
    expect(spendSends()).toBe(2);
    expect(scopeSends()).toBe(1);
    release();
    await service.settleBillingScopeReads();
    expect(await service.cachedBillingScope(ORG)).toEqual({ scope: 'consolidated', accountCount: 2, linkedAccountCount: 1 });
  });

  it('a failed scope read after the response has gone: still held, never an unhandled rejection', async () => {
    const held = deferred<unknown>();
    mockCostExplorerSend.mockImplementation(async (command: Sent) => {
      if (!isBillingScopeInput(command.input)) return ceLedgerResponse(command.input, '2026-12-03');
      await held.promise;
      throw throttled();
    });
    const unhandled = jest.fn();
    process.on('unhandledRejection', unhandled);
    try {
      await service.fetchMonthlyCosts(ORG);
      held.resolve(undefined);
      await service.settleBillingScopeReads();
      await new Promise((r) => setImmediate(r));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
    dropMonthlyCache();
    at('2026-12-04T15:10:00Z');
    await fill(service);
    expect(scopeSends()).toBe(1);
    expect(await service.cachedBillingScope(ORG)).toEqual(UNKNOWN_BILLING_SCOPE);
  });
});

describe('a failed read: held, never fails the month to date, logged by name only', () => {
  let service: AWSCostService;
  const dropMonthlyCache = () => (service as unknown as { monthlyCostCache: Map<string, unknown> }).monthlyCostCache.clear();
  beforeEach(() => {
    service = new AWSCostService({ query: jest.fn(async () => ({ rows: [ACCOUNT_ROW] })) } as unknown as Pool);
  });

  it('the month to date is returned unchanged and the scope stays unknown', async () => {
    answer([CONNECTED, member(1)]);
    const reference = await new AWSCostService({ query: jest.fn(async () => ({ rows: [ACCOUNT_ROW] })) } as unknown as Pool).fetchMonthlyCosts(ORG);
    mockCostExplorerSend.mockReset();
    answer(throttled());
    const costs = await service.fetchMonthlyCosts(ORG);
    await service.settleBillingScopeReads();
    expect(costs).toEqual(reference);
    expect(await service.cachedBillingScope(ORG)).toEqual(UNKNOWN_BILLING_SCOPE);
  });

  it('held 30 minutes: a fill inside the hold sends no scope read; after it, one', async () => {
    expect(BILLING_SCOPE_FAILURE_TTL_MS).toBe(30 * 60 * 1000);
    answer(throttled());
    at('2026-12-04T15:00:00Z');
    await fill(service);
    expect(scopeSends()).toBe(1);

    answer([CONNECTED, member(1)]);
    at('2026-12-04T15:29:00Z');
    dropMonthlyCache();
    await fill(service);
    expect(scopeSends()).toBe(1);
    expect(await service.cachedBillingScope(ORG)).toEqual(UNKNOWN_BILLING_SCOPE);

    at('2026-12-04T15:30:00Z');
    dropMonthlyCache();
    await fill(service);
    expect(scopeSends()).toBe(2);
    expect(await service.cachedBillingScope(ORG)).toEqual({ scope: 'consolidated', accountCount: 2, linkedAccountCount: 1 });
  });

  it('the 20-page refusal is held 4 h', async () => {
    answer(new CostExplorerPageCapError('Cost Explorer returned more than 20 pages; the result was not used'));
    at('2026-12-04T10:00:00Z');
    await fill(service);
    at('2026-12-04T13:59:00Z');
    dropMonthlyCache();
    await fill(service);
    expect(scopeSends()).toBe(1);
    at('2026-12-04T14:00:00Z');
    dropMonthlyCache();
    await fill(service);
    expect(scopeSends()).toBe(2);
  });

  it('the log line carries the error name only: no message, account ID or amount', async () => {
    answer(throttled());
    await fill(service);
    const lines = errorLog.mock.calls.map((args) => args.map(String).join(' ')).filter((l) => l.includes('[billing-scope]'));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('ThrottlingException');
    expect(lines[0]).not.toContain('Rate exceeded');
    for (const id of [CONNECTED, ...MEMBERS]) expect(lines[0]).not.toContain(id);
  });
});

describe('what leaves the read: counts only, never a linked account ID or name', () => {
  it('the cache holds no account ID or name', async () => {
    const service = new AWSCostService({ query: jest.fn(async () => ({ rows: [ACCOUNT_ROW] })) } as unknown as Pool);
    answer([CONNECTED, ...MEMBERS]);
    await fill(service);
    const entries = [...(service as unknown as { billingScopeCache: Map<string, unknown> }).billingScopeCache.values()];
    const text = JSON.stringify(entries);
    for (const id of MEMBERS) expect(text).not.toContain(id);
    expect(text).not.toContain(MEMBER_NAME);
  });
});

// ---------------------------------------------------------------------------
// The cost summary (GET /api/platform/costs/summary) and the AI context, end to end
// through the shared singleton, per scope.
// ---------------------------------------------------------------------------

const ambientPool = database.pool as unknown as { query: jest.Mock };

function clearSingleton(): void {
  for (const key of ['monthlyCostCache', 'monthlyCostInFlight', 'costTrendCache', 'costTrendInFlight', 'billingScopeCache', 'billingScopeFailures', 'billingScopeInFlight']) {
    ((awsCostService as unknown as Record<string, Map<string, unknown>>)[key]).clear();
  }
}

async function summary(): Promise<{ spend: { scope: CostExplorerScope } }> {
  const json = jest.fn();
  await new StatsController({ query: jest.fn() } as unknown as Pool).getCostSummary({ user: { organizationId: ORG } } as never, { json, status: jest.fn(() => ({ json })) } as never);
  return json.mock.calls[0][0].data;
}

async function aiCosts() {
  return (await new AIChatContextRepository({ query: jest.fn() } as unknown as Pool).gatherCostContext(ORG)).costs;
}

describe('per scope: the cost summary section and the AI context', () => {
  beforeEach(() => {
    clearSingleton();
    ambientPool.query.mockReset();
    ambientPool.query.mockResolvedValue({ rows: [ACCOUNT_ROW] });
    jest.spyOn(AIChatContextRepository.prototype, 'gatherInventoryBasis').mockImplementation(async () => ({
      discovery: await collectSection<{ completedAt: string }>({ source: 'DevControl resource discovery runs' }, async () => ({
        state: 'available', data: { completedAt: '2026-12-04T12:00:00.000Z' }, asOf: '2026-12-04T12:00:00.000Z',
      })),
      account: await collectSection<{ accountId: string | null; region: string | null }>({ source: 'DevControl connected AWS account record' }, async () => ({
        state: 'available', data: { accountId: CONNECTED, region: 'us-east-1' },
      })),
      inventoryScope: { kind: 'resource_inventory', connectedAccountId: CONNECTED, discoveryRegion: 'us-east-1' },
    }));
  });
  afterAll(() => clearSingleton());

  const cases: Array<[string, readonly string[] | Error, Partial<CostExplorerScope>]> = [
    ['consolidated N = 2', [CONNECTED, member(1)], { consolidatedBilling: true, linkedAccountCount: 1 }],
    ['consolidated N = 5', [CONNECTED, ...MEMBERS.slice(0, 4)], { consolidatedBilling: true, linkedAccountCount: 4 }],
    ['single account', [CONNECTED], { consolidatedBilling: false }],
    ['unknown (no groups yet)', [], { consolidatedBilling: 'unknown' }],
    ['failed read', throttled(), { consolidatedBilling: 'unknown' }],
  ];

  it.each(cases)('%s', async (_name, scope, expected) => {
    answer(scope);
    // The day's first load starts the scope read and does not wait for it (review N-3); the next load shows it.
    await summary();
    await awsCostService.settleBillingScopeReads();
    const data = await summary();
    const costs = await aiCosts();
    for (const s of [data.spend.scope, costs.scope as CostExplorerScope]) {
      expect(s).toMatchObject({ kind: 'cost_explorer', linkedAccountFilter: 'none', regions: 'all', ...expected });
      if (expected.consolidatedBilling !== true) expect(s).not.toHaveProperty('linkedAccountCount');
    }
    // The AI's words: the count only.
    const line = consolidatedBillingLine(costs.scope as CostExplorerScope);
    const prose = renderProviderProse({ id: 'costs', title: 'Costs', section: data.spend as never });
    const out = JSON.stringify({ data, costs, line, prose });
    for (const id of MEMBERS) expect(out).not.toContain(id);
    expect(out).not.toContain(MEMBER_NAME);
    // Exactly one scope read for the whole summary + AI context (one fill, then cache hits).
    expect(scopeSends()).toBe(1);
  });

  it('review L-3 through the summary: after Check again the consolidated scope is still stated until a re-read replaces it', async () => {
    answer([CONNECTED, member(1)]);
    await summary();
    await awsCostService.settleBillingScopeReads();
    awsCostService.clearBillingScope(ORG, awsConnectionIdentity(ACCOUNT_ROW));
    expect((await summary()).spend.scope).toMatchObject({ consolidatedBilling: true, linkedAccountCount: 1 });
    expect((await aiCosts()).scope).toMatchObject({ consolidatedBilling: true, linkedAccountCount: 1 });
    expect(scopeSends()).toBe(1);
  });

  // Review N-3 follow-up (founder ruling 2026-12-05): billingScopePending on the summary, and the page's one refetch.
  describe('billingScopePending on GET /costs/summary', () => {
    const holdScope = () => {
      const held = deferred<unknown>();
      mockCostExplorerSend.mockImplementation(async (command: Sent) => (
        isBillingScopeInput(command.input) ? held.promise : ceLedgerResponse(command.input, '2026-12-03')));
      return () => held.resolve(linkedAccountResponse(billingScopeRequest({ start: '2026-12-01', end: '2026-12-05' }) as CeInput, [CONNECTED, member(1), member(2)]));
    };
    const raw = async () => (await summary()) as unknown as { billingScopePending?: unknown; spend: { scope: CostExplorerScope } };

    it('the day\'s first summary says pending; the page\'s refetch (month to date warm) makes 0 Cost Explorer requests and shows the scope, not pending', async () => {
      const release = holdScope();
      const first = await raw();
      expect(first.billingScopePending).toBe(true);
      expect(first.spend.scope.consolidatedBilling).toBe('unknown');
      const sendsAfterFirst = mockCostExplorerSend.mock.calls.length;
      expect(scopeSends()).toBe(1);

      release();
      await awsCostService.settleBillingScopeReads();
      const refetch = await raw();
      expect(mockCostExplorerSend.mock.calls.length).toBe(sendsAfterFirst); // 0 Cost Explorer requests
      expect(refetch).not.toHaveProperty('billingScopePending');
      expect(refetch.spend.scope).toMatchObject({ consolidatedBilling: true, linkedAccountCount: 2 });
    });

    it('a refetch while the read is still in flight: 0 Cost Explorer requests, still pending (the page asks no more)', async () => {
      const release = holdScope();
      await raw();
      const sends = mockCostExplorerSend.mock.calls.length;
      const second = await raw();
      expect(mockCostExplorerSend.mock.calls.length).toBe(sends);
      expect(second.billingScopePending).toBe(true);
      release();
      await awsCostService.settleBillingScopeReads();
    });

    it.each<[string, readonly string[] | Error]>([
      ['decided (consolidated)', [CONNECTED, member(1)]],
      ['decided (single account)', [CONNECTED]],
      ['empty answer (no groups yet)', []],
      ['failed read (held)', throttled()],
    ])('done, %s: no billingScopePending once the read has finished', async (_name, scope) => {
      answer(scope);
      await summary();
      await awsCostService.settleBillingScopeReads();
      expect(await raw()).not.toHaveProperty('billingScopePending');
    });

    it('a failed month-to-date read: no billingScopePending (no scope read starts; asking again would retry Cost Explorer)', async () => {
      mockCostExplorerSend.mockRejectedValue(throttled());
      expect(await raw()).not.toHaveProperty('billingScopePending');
      expect(scopeSends()).toBe(0);
    });

    it('founder addendum: while the re-read after Check again is in flight, the summary is pending and both it and the AI context say unknown (not the stale value); after it, the real scope', async () => {
      answer([CONNECTED, member(1)]);
      await summary();
      await awsCostService.settleBillingScopeReads();
      awsCostService.clearBillingScope(ORG, awsConnectionIdentity(ACCOUNT_ROW));
      const release = holdScope();
      (awsCostService as unknown as { monthlyCostCache: Map<string, unknown> }).monthlyCostCache.clear();
      const during = await raw();
      expect(during.billingScopePending).toBe(true);
      expect(during.spend.scope.consolidatedBilling).toBe('unknown');
      expect(during.spend.scope).not.toHaveProperty('linkedAccountCount');
      expect((await aiCosts()).scope).toMatchObject({ consolidatedBilling: 'unknown' });
      release();
      await awsCostService.settleBillingScopeReads();
      const after = await raw();
      expect(after).not.toHaveProperty('billingScopePending');
      expect(after.spend.scope).toMatchObject({ consolidatedBilling: true, linkedAccountCount: 2 });
      expect((await aiCosts()).scope).toMatchObject({ consolidatedBilling: true, linkedAccountCount: 2 });
    });

    it('the L-2 re-read of an empty answer: pending while it is in flight (the empty entry is not "done")', async () => {
      answer([]);
      await summary();
      await awsCostService.settleBillingScopeReads();
      expect(await raw()).not.toHaveProperty('billingScopePending');
      const release = holdScope();
      at('2026-12-04T19:01:00Z'); // past the 4 h month-to-date and empty-answer holds: the next fill re-reads
      const during = await raw();
      expect(scopeSends()).toBe(2);
      expect(during.billingScopePending).toBe(true);
      expect(during.spend.scope.consolidatedBilling).toBe('unknown');
      release();
      await awsCostService.settleBillingScopeReads();
      expect((await raw()).spend.scope).toMatchObject({ consolidatedBilling: true, linkedAccountCount: 2 });
    });

    it('review RC-N2: failed scope read, then Check again while the month to date is cached: not pending, today\'s unknown copy, until the next fill\'s read is actually in flight', async () => {
      answer(throttled());
      await summary();
      await awsCostService.settleBillingScopeReads();
      const failed = await raw();
      expect(failed).not.toHaveProperty('billingScopePending');
      expect(failed.spend.scope.consolidatedBilling).toBe('unknown');
      const sends = mockCostExplorerSend.mock.calls.length;

      awsCostService.clearBillingScope(ORG, awsConnectionIdentity(ACCOUNT_ROW));
      const afterMark = await raw();
      // Not pending, and the whole response is what it was before Check again (today's unknown copy, not the neutral one).
      expect(afterMark).not.toHaveProperty('billingScopePending');
      expect(JSON.stringify(afterMark)).toBe(JSON.stringify(failed));
      expect((await aiCosts()).scope).toMatchObject({ consolidatedBilling: 'unknown' });
      at('2026-12-04T18:54:00Z'); // +3 h 54 m: the month to date is still cached, so still no read
      expect(await raw()).not.toHaveProperty('billingScopePending');
      expect(mockCostExplorerSend.mock.calls.length).toBe(sends);

      // The next fill re-reads the scope: pending while that read is in flight, then the real scope.
      const release = holdScope();
      at('2026-12-04T19:01:00Z');
      const during = await raw();
      expect(scopeSends()).toBe(2);
      expect(during.billingScopePending).toBe(true);
      expect(during.spend.scope.consolidatedBilling).toBe('unknown');
      release();
      await awsCostService.settleBillingScopeReads();
      const after = await raw();
      expect(after).not.toHaveProperty('billingScopePending');
      expect(after.spend.scope).toMatchObject({ consolidatedBilling: true, linkedAccountCount: 2 });
    });

    it('after Check again (stale value, no read running): not pending; the stale value is still shown', async () => {
      answer([CONNECTED, member(1)]);
      await summary();
      await awsCostService.settleBillingScopeReads();
      awsCostService.clearBillingScope(ORG, awsConnectionIdentity(ACCOUNT_ROW));
      const after = await raw();
      expect(after).not.toHaveProperty('billingScopePending');
      expect(after.spend.scope.consolidatedBilling).toBe(true);
    });
  });

  it('the AI lines per scope; unknown keeps its exact existing wording', () => {
    const base = { kind: 'cost_explorer', connectedAccountId: CONNECTED, linkedAccountFilter: 'none', regions: 'all' } as const;
    expect(consolidatedBillingLine({ ...base, consolidatedBilling: true, linkedAccountCount: 1 })).toBe(
      "- Consolidated billing: yes (AWS Cost Explorer shows this month's bill covering the connected account and 1 linked account, so this figure is the whole bill, not the connected account's alone; resources and security are checked only in the connected account)");
    expect(consolidatedBillingLine({ ...base, consolidatedBilling: true, linkedAccountCount: 4 })).toContain('the connected account and 4 linked accounts');
    expect(consolidatedBillingLine({ ...base, consolidatedBilling: false })).toBe('- Consolidated billing: no (AWS Cost Explorer showed only the connected account on this month\'s bill)');
    expect(consolidatedBillingLine({ ...base, consolidatedBilling: 'unknown' })).toBe(
      '- Consolidated billing: unknown (DevControl does not detect whether the connected account is a management/payer account, so this figure may or may not include other linked accounts)');
  });

  it('the evidence prose per scope; unknown keeps its exact existing wording', async () => {
    const prose = async (fields: Partial<CostExplorerScope>) => renderProviderProse({
      id: 'costs',
      title: 'Costs',
      section: await collectSection<{ amount: number }>({ source: 'AWS Cost Explorer', scope: { kind: 'cost_explorer', connectedAccountId: CONNECTED, linkedAccountFilter: 'none', regions: 'all', consolidatedBilling: 'unknown', ...fields } }, async () => ({ state: 'available', data: { amount: 1 } })),
    });
    expect(await prose({ consolidatedBilling: 'unknown' })).toContain(`- Scope: the AWS Cost Explorer billing scope of the connected IAM role (account ${CONNECTED}); consolidated billing unknown; all regions`);
    expect(await prose({ consolidatedBilling: false })).toContain('consolidated billing: no, Cost Explorer showed only the connected account this month; all regions');
    expect(await prose({ consolidatedBilling: true, linkedAccountCount: 1 })).toContain("consolidated billing: yes, this month's bill covers the connected account and 1 linked account, while resources are checked only in the connected account; all regions");
    expect(await prose({ consolidatedBilling: true, linkedAccountCount: 4 })).toContain('the connected account and 4 linked accounts');
  });
});
