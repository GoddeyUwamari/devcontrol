/**
 * AWSCostService.fetchFargateSpend (ECS/Fargate plan item 3):
 *   - flag off: refused before any database read or Cost Explorer request;
 *   - the one extra request: DAILY, UnblendedCost, month to date, filtered to
 *     the ECS SERVICE, GroupBy RECORD_TYPE then USAGE_TYPE;
 *   - the account's day states come from the 90d SERVICE entry the Costs
 *     page's trend already uses: after the page's 30d trend, the breakdown
 *     adds exactly one request;
 *   - cache: no extra request within the 4 h window; a new one after it or
 *     after 00:00 UTC; concurrent callers share one fetch; failures are not
 *     stored; a failed account read spends nothing on the ECS read;
 *   - S-1: an unknown usage type is logged by its name only.
 * Cost Explorer, STS and the database are stubs (no AWS or database call). Figures are fixtures.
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
import { Metric } from '@aws-sdk/client-cost-explorer';
import { AWSCostService } from '../aws-cost.service';
import { FARGATE_SPEND_BREAKDOWN_ENABLED_ENV } from '../../config/fargate-spend';
import { ACCOUNT_ROW, ceLedgerResponse, type CeInput } from '../../controllers/__tests__/dashboard-money-fixtures';

const ORG = ACCOUNT_ROW.org_id;
type Input = CeInput & { Filter?: unknown; GroupBy?: Array<{ Type: string; Key: string }>; Metrics?: string[] };
type Sent = { input: Input };
const inputs = () => mockCostExplorerSend.mock.calls.map(([c]) => (c as Sent).input);
const isEcsRead = (i: Input) => i.Filter !== undefined;
const ecsReads = () => inputs().filter(isEcsRead);
const trendReads = () => inputs().filter((i) => !isEcsRead(i));

/** The Fargate fixture: every day up to DATA_THROUGH has the same ECS lines. */
const ECS_THROUGH = '2026-12-02';
function ecsResponse(input: Input) {
  const out = [];
  let d = input.TimePeriod.Start;
  while (d < input.TimePeriod.End) {
    const [y, m, dd] = d.split('-').map(Number);
    const next = new Date(Date.UTC(y, m - 1, dd + 1)).toISOString().slice(0, 10);
    out.push({
      TimePeriod: { Start: d, End: next },
      Total: {},
      Estimated: true,
      Groups:
        d <= ECS_THROUGH
          ? [
              { Keys: ['Usage', 'USE1-Fargate-vCPU-Hours:perCPU'], Metrics: { UnblendedCost: { Amount: '3.00', Unit: 'USD' } } },
              { Keys: ['Usage', 'USE1-Fargate-GB-Hours'], Metrics: { UnblendedCost: { Amount: '1.00', Unit: 'USD' } } },
              { Keys: ['Usage', 'USE1-Fargate-GPU-Hours'], Metrics: { UnblendedCost: { Amount: '0.25', Unit: 'USD' } } },
              { Keys: ['Credit', 'USE1-Fargate-vCPU-Hours:perCPU'], Metrics: { UnblendedCost: { Amount: '-0.50', Unit: 'USD' } } },
            ]
          : [],
    });
    d = next;
  }
  return { ResultsByTime: out };
}

let service: AWSCostService;
let poolQuery: jest.Mock;
let warn: jest.SpyInstance;

function at(iso: string): void {
  jest.setSystemTime(new Date(iso));
}

beforeEach(() => {
  jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'queueMicrotask'] });
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
  warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
  process.env[FARGATE_SPEND_BREAKDOWN_ENABLED_ENV] = 'true';
  mockCostExplorerSend.mockReset();
  // The account ledger (EC2 + S3 every day through Dec 1) answers the 90d SERVICE read.
  mockCostExplorerSend.mockImplementation(async (command: Sent) => (isEcsRead(command.input) ? ecsResponse(command.input) : ceLedgerResponse(command.input, '2026-12-01')));
  poolQuery = jest.fn(async () => ({ rows: [ACCOUNT_ROW] }));
  service = new AWSCostService({ query: poolQuery } as unknown as Pool);
});

afterEach(() => {
  delete process.env[FARGATE_SPEND_BREAKDOWN_ENABLED_ENV];
  jest.useRealTimers();
  jest.restoreAllMocks();
});

describe('flag off: no request of any kind', () => {
  for (const value of [undefined, '', 'false', 'TRUE', '1', ' true']) {
    it(`FARGATE_SPEND_BREAKDOWN_ENABLED=${JSON.stringify(value)}`, async () => {
      if (value === undefined) delete process.env[FARGATE_SPEND_BREAKDOWN_ENABLED_ENV];
      else process.env[FARGATE_SPEND_BREAKDOWN_ENABLED_ENV] = value;
      at('2026-12-04T10:00:00Z');
      await expect(service.fetchFargateSpend(ORG)).rejects.toThrow(/^FARGATE_SPEND_NOT_ENABLED/);
      expect(mockCostExplorerSend).not.toHaveBeenCalled();
      expect(poolQuery).not.toHaveBeenCalled();
    });
  }
});

describe('the request and the result', () => {
  it('one ECS read: DAILY UnblendedCost over the UTC month to date, filtered to ECS, grouped by RECORD_TYPE then USAGE_TYPE', async () => {
    at('2026-12-04T10:00:00Z');
    await service.fetchFargateSpend(ORG);
    expect(ecsReads()).toEqual([
      {
        TimePeriod: { Start: '2026-12-01', End: '2026-12-05' },
        Granularity: 'DAILY',
        Metrics: [Metric.UNBLENDED_COST],
        Filter: { Dimensions: { Key: 'SERVICE', Values: ['Amazon Elastic Container Service'] } },
        GroupBy: [
          { Type: 'DIMENSION', Key: 'RECORD_TYPE' },
          { Type: 'DIMENSION', Key: 'USAGE_TYPE' },
        ],
      },
    ]);
    // The account states came from the 90d SERVICE read (today-90 .. today).
    expect(trendReads().map((i) => i.TimePeriod)).toEqual([{ Start: '2026-09-05', End: '2026-12-05' }]);
  });

  it('day states follow the account: Dec 1 updating (last charged day, within today-3); Dec 2 has ECS lines in the newer read so updating; Dec 3-4 not reported (null)', async () => {
    at('2026-12-04T10:00:00Z');
    const spend = await service.fetchFargateSpend(ORG);
    expect(spend.days.map((d) => [d.date, d.reportState, d.net])).toEqual([
      ['2026-12-01', 'updating', 3.75],
      ['2026-12-02', 'updating', 3.75],
      ['2026-12-03', 'not_reported', null],
      ['2026-12-04', 'not_reported', null],
    ]);
    expect(spend.totals).toMatchObject({ fargateUsage: 8.5, ecsNet: 7.5, adjustments: [{ recordType: 'Credit', amount: -1 }] });
    expect(spend.totals!.components.other_fargate).toBe(0.5);
    expect(spend.fetchedAt).toBe('2026-12-04T10:00:00.000Z');
  });

  it('S-1: an unknown usage type is logged by its name only (no amount, org or account)', async () => {
    at('2026-12-04T10:00:00Z');
    await service.fetchFargateSpend(ORG);
    expect(warn.mock.calls).toEqual([['[fargate-spend] unrecognised ECS usage type, counted as Other Fargate:', 'USE1-Fargate-GPU-Hours']]);
    const logged = JSON.stringify(warn.mock.calls);
    expect(logged).not.toContain(ORG);
    expect(logged).not.toContain(ACCOUNT_ROW.account_id);
    expect(logged).not.toMatch(/0\.25|0\.5/);
  });
});

describe('cache reuse: the existing Cost Explorer cache rules', () => {
  it('after the Costs page\'s 30d trend, the breakdown adds exactly one request (the 90d entry is shared)', async () => {
    at('2026-12-04T10:00:00Z');
    await service.fetchCostTrend(ORG, '30d');
    expect(mockCostExplorerSend).toHaveBeenCalledTimes(1);
    await service.fetchFargateSpend(ORG);
    expect(mockCostExplorerSend).toHaveBeenCalledTimes(2);
    expect(ecsReads()).toHaveLength(1);
  });

  it('within the 4 h window: no extra request', async () => {
    at('2026-12-04T10:00:00Z');
    const first = await service.fetchFargateSpend(ORG);
    at('2026-12-04T13:59:59Z');
    const second = await service.fetchFargateSpend(ORG);
    expect(second).toBe(first);
    expect(ecsReads()).toHaveLength(1);
    expect(mockCostExplorerSend).toHaveBeenCalledTimes(2);
  });

  it('at 4 h: one new ECS request (and the 90d entry, also expired, once)', async () => {
    at('2026-12-04T10:00:00Z');
    await service.fetchFargateSpend(ORG);
    at('2026-12-04T14:00:00Z');
    await service.fetchFargateSpend(ORG);
    expect(ecsReads()).toHaveLength(2);
    expect(trendReads()).toHaveLength(2);
  });

  it('after 00:00 UTC: a new period, so a new request, even inside 4 h', async () => {
    at('2026-12-04T23:00:00Z');
    await service.fetchFargateSpend(ORG);
    at('2026-12-05T00:30:00Z');
    await service.fetchFargateSpend(ORG);
    expect(ecsReads().map((i) => i.TimePeriod)).toEqual([
      { Start: '2026-12-01', End: '2026-12-05' },
      { Start: '2026-12-01', End: '2026-12-06' },
    ]);
  });

  it('concurrent callers share one fetch', async () => {
    at('2026-12-04T10:00:00Z');
    const [a, b, c] = await Promise.all([service.fetchFargateSpend(ORG), service.fetchFargateSpend(ORG), service.fetchFargateSpend(ORG)]);
    expect(a).toBe(b);
    expect(b).toBe(c);
    expect(ecsReads()).toHaveLength(1);
  });

  it('a failed ECS read is not cached: the next call asks again', async () => {
    at('2026-12-04T10:00:00Z');
    mockCostExplorerSend.mockImplementationOnce(async (command: Sent) => ceLedgerResponse(command.input, '2026-12-01'));
    mockCostExplorerSend.mockImplementationOnce(async () => {
      throw Object.assign(new Error('Rate exceeded'), { name: 'LimitExceededException' });
    });
    await expect(service.fetchFargateSpend(ORG)).rejects.toThrow('Rate exceeded');
    await service.fetchFargateSpend(ORG);
    expect(ecsReads()).toHaveLength(2);
  });

  it('a failed account (90d) read spends nothing on the ECS read', async () => {
    at('2026-12-04T10:00:00Z');
    mockCostExplorerSend.mockImplementationOnce(async () => {
      throw new Error('AccessDeniedException');
    });
    await expect(service.fetchFargateSpend(ORG)).rejects.toThrow('AccessDeniedException');
    expect(ecsReads()).toHaveLength(0);
  });

  it('a connection change misses the old entry', async () => {
    at('2026-12-04T10:00:00Z');
    await service.fetchFargateSpend(ORG);
    poolQuery.mockImplementation(async () => ({ rows: [{ ...ACCOUNT_ROW, id: 'acct-row-2', role_arn: 'arn:aws:iam::111122223333:role/devcontrol-readonly', account_id: '111122223333' }] }));
    await service.fetchFargateSpend(ORG);
    expect(ecsReads()).toHaveLength(2);
  });
});
