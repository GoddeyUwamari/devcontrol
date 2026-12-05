/**
 * Billing-scope truth fix (founder ruling 2026-12-04; review-logs/multi-account/billing-scope-build.md):
 *   - the rule: distinct LINKED_ACCOUNT groups for the UTC month to date. Another account on
 *     the bill: consolidated (N accounts, N - 1 linked). Only the connected account: single
 *     account. Nothing to decide from, never read, or a failed read: unknown;
 *   - the request: ONE MONTHLY GetCostAndUsage grouped by LINKED_ACCOUNT, no filter, made only
 *     inside a real month-to-date fill on that fill's client, at most once per UTC day; a cache
 *     hit and every reader (cachedBillingScope) send nothing;
 *   - a failed read is held 30 minutes (the 20-page refusal 4 h), never fails the month to date,
 *     and is logged by error name only;
 *   - only counts leave the read: no linked account ID or name reaches the cache, the cost
 *     summary, the AI context or a log;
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
  UNKNOWN_BILLING_SCOPE,
} from '../billing-scope';
import { consolidatedBillingLine } from '../ai-chat.service';
import { renderProviderProse } from '../ai/evidence/render';
import { collectSection, type CostExplorerScope } from '../ai-context-contract';
import { AIChatContextRepository } from '../../repositories/ai-chat-context.repository';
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

describe('the read: when it is made, and how often', () => {
  let service: AWSCostService;
  beforeEach(() => {
    service = new AWSCostService({ query: jest.fn(async () => ({ rows: [ACCOUNT_ROW] })) } as unknown as Pool);
  });

  it('a month-to-date fill makes one scope read, on the request shape above, after the spend read', async () => {
    answer([CONNECTED, member(1)]);
    await service.fetchMonthlyCosts(ORG);
    expect(mockCostExplorerSend.mock.calls.map(([c]) => (c as Sent).input.GroupBy?.[0]?.Key)).toEqual(['SERVICE', 'LINKED_ACCOUNT']);
    const scopeInput = (mockCostExplorerSend.mock.calls[1][0] as Sent).input;
    expect(scopeInput).toEqual(billingScopeRequest({ start: '2026-12-01', end: '2026-12-05' }));
    expect(scopeInput.Filter).toBeUndefined();
    expect(await service.cachedBillingScope(ORG)).toEqual({ scope: 'consolidated', accountCount: 2, linkedAccountCount: 1 });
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
      await service.fetchMonthlyCosts(ORG);
      expect(await service.cachedBillingScope(ORG)).toEqual({ scope: 'consolidated', accountCount: 5, linkedAccountCount: 4 });
    }
    expect(spendSends()).toBe(6);
    expect(scopeSends()).toBe(1);
  });

  it('a new UTC day: one more read (the key is the connection and the day)', async () => {
    answer([CONNECTED]);
    at('2026-12-04T23:59:00Z');
    await service.fetchMonthlyCosts(ORG);
    at('2026-12-05T00:01:00Z');
    expect(await service.cachedBillingScope(ORG)).toEqual(UNKNOWN_BILLING_SCOPE);
    await service.fetchMonthlyCosts(ORG);
    expect(await service.cachedBillingScope(ORG)).toEqual({ scope: 'single_account' });
    expect(scopeSends()).toBe(2);
  });

  it('per connection: after a reconnect (new identity) the old connection\'s scope is never read; the new one reads its own', async () => {
    let row: typeof ACCOUNT_ROW = ACCOUNT_ROW;
    service = new AWSCostService({ query: jest.fn(async () => ({ rows: [row] })) } as unknown as Pool);
    answer([CONNECTED, member(1)]);
    await service.fetchMonthlyCosts(ORG);
    expect(await service.cachedBillingScope(ORG)).toMatchObject({ scope: 'consolidated' });
    row = { ...ACCOUNT_ROW, id: 'acct-row-2' };
    expect(await service.cachedBillingScope(ORG)).toEqual(UNKNOWN_BILLING_SCOPE);
    answer([CONNECTED]);
    await service.fetchMonthlyCosts(ORG);
    expect(await service.cachedBillingScope(ORG)).toEqual({ scope: 'single_account' });
    expect(scopeSends()).toBe(2);
  });

  it('a failed spend read makes no scope read', async () => {
    mockCostExplorerSend.mockRejectedValue(throttled());
    await expect(service.fetchMonthlyCosts(ORG)).rejects.toMatchObject({ name: 'ThrottlingException' });
    expect(scopeSends()).toBe(0);
  });
});

describe('Check again clears the cached scope for that connection (ruling Q7)', () => {
  const cacheOf = (svc: AWSCostService) => (svc as unknown as { billingScopeCache: Map<string, unknown>; billingScopeFailures: Map<string, unknown>; monthlyCostCache: Map<string, unknown> });

  it('forgets this connection\'s entry and held failure (every day), sends nothing; the next fill reads it again the same day', async () => {
    const service = new AWSCostService({ query: jest.fn(async () => ({ rows: [ACCOUNT_ROW] })) } as unknown as Pool);
    answer([CONNECTED]);
    await service.fetchMonthlyCosts(ORG);
    expect(await service.cachedBillingScope(ORG)).toEqual({ scope: 'single_account' });
    // A held failure for an earlier day of the same connection is forgotten too.
    const identity = JSON.parse([...cacheOf(service).billingScopeCache.keys()][0])[1] as string;
    cacheOf(service).billingScopeFailures.set(JSON.stringify([ORG, identity, 'billing_scope', '2026-12-03']), { timestamp: Date.now(), holdMs: BILLING_SCOPE_FAILURE_TTL_MS });
    const sendsBefore = mockCostExplorerSend.mock.calls.length;

    service.clearBillingScope(ORG, identity);
    expect(mockCostExplorerSend.mock.calls.length).toBe(sendsBefore);
    expect(cacheOf(service).billingScopeCache.size).toBe(0);
    expect(cacheOf(service).billingScopeFailures.size).toBe(0);
    expect(await service.cachedBillingScope(ORG)).toEqual(UNKNOWN_BILLING_SCOPE);

    // The member joined the bill since: the next month-to-date fill (same UTC day) reads the scope again.
    answer([CONNECTED, member(1)]);
    cacheOf(service).monthlyCostCache.clear();
    await service.fetchMonthlyCosts(ORG);
    expect(scopeSends()).toBe(2);
    expect(await service.cachedBillingScope(ORG)).toEqual({ scope: 'consolidated', accountCount: 2, linkedAccountCount: 1 });
  });

  it('another connection of the same organization, and another organization, keep their entries', () => {
    const service = new AWSCostService({ query: jest.fn() } as unknown as Pool);
    const entry = { data: { scope: 'single_account' }, timestamp: Date.now() };
    const keep1 = JSON.stringify([ORG, 'other-connection', 'billing_scope', '2026-12-04']);
    const keep2 = JSON.stringify(['another-org', 'conn-1', 'billing_scope', '2026-12-04']);
    const drop = JSON.stringify([ORG, 'conn-1', 'billing_scope', '2026-12-04']);
    for (const k of [keep1, keep2, drop]) cacheOf(service).billingScopeCache.set(k, entry);
    // A connection whose identity merely starts with the cleared one's is not it.
    const prefixLike = JSON.stringify([ORG, 'conn-10', 'billing_scope', '2026-12-04']);
    cacheOf(service).billingScopeCache.set(prefixLike, entry);
    service.clearBillingScope(ORG, 'conn-1');
    expect([...cacheOf(service).billingScopeCache.keys()].sort()).toEqual([keep1, keep2, prefixLike].sort());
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
    expect(costs).toEqual(reference);
    expect(await service.cachedBillingScope(ORG)).toEqual(UNKNOWN_BILLING_SCOPE);
  });

  it('held 30 minutes: a fill inside the hold sends no scope read; after it, one', async () => {
    expect(BILLING_SCOPE_FAILURE_TTL_MS).toBe(30 * 60 * 1000);
    answer(throttled());
    at('2026-12-04T15:00:00Z');
    await service.fetchMonthlyCosts(ORG);
    expect(scopeSends()).toBe(1);

    answer([CONNECTED, member(1)]);
    at('2026-12-04T15:29:00Z');
    dropMonthlyCache();
    await service.fetchMonthlyCosts(ORG);
    expect(scopeSends()).toBe(1);
    expect(await service.cachedBillingScope(ORG)).toEqual(UNKNOWN_BILLING_SCOPE);

    at('2026-12-04T15:30:00Z');
    dropMonthlyCache();
    await service.fetchMonthlyCosts(ORG);
    expect(scopeSends()).toBe(2);
    expect(await service.cachedBillingScope(ORG)).toEqual({ scope: 'consolidated', accountCount: 2, linkedAccountCount: 1 });
  });

  it('the 20-page refusal is held 4 h', async () => {
    answer(new CostExplorerPageCapError('Cost Explorer returned more than 20 pages; the result was not used'));
    at('2026-12-04T10:00:00Z');
    await service.fetchMonthlyCosts(ORG);
    at('2026-12-04T13:59:00Z');
    dropMonthlyCache();
    await service.fetchMonthlyCosts(ORG);
    expect(scopeSends()).toBe(1);
    at('2026-12-04T14:00:00Z');
    dropMonthlyCache();
    await service.fetchMonthlyCosts(ORG);
    expect(scopeSends()).toBe(2);
  });

  it('the log line carries the error name only: no message, account ID or amount', async () => {
    answer(throttled());
    await service.fetchMonthlyCosts(ORG);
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
    await service.fetchMonthlyCosts(ORG);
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
  for (const key of ['monthlyCostCache', 'monthlyCostInFlight', 'costTrendCache', 'costTrendInFlight', 'billingScopeCache', 'billingScopeFailures']) {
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
