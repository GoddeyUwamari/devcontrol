/**
 * AWSCostService.fetchFargateSpend (ECS/Fargate plan item 3):
 *   - flag off: refused before any database read or Cost Explorer request;
 *   - the one extra request: DAILY, UnblendedCost, month to date, filtered to
 *     the ECS SERVICE, GroupBy RECORD_TYPE then USAGE_TYPE;
 *   - the account's day states come from the 90d SERVICE entry the Costs
 *     page's trend already uses: after the page's 30d trend, the breakdown
 *     adds exactly one request;
 *   - cache: no extra request within the 4 h window; a new one after it or
 *     after 00:00 UTC; concurrent callers share one fetch; a failed account
 *     read spends nothing on the ECS read;
 *   - the negative cache (fix round M-3): a failed fill is never stored as
 *     data, but calls within 30 min of it are refused with no request (4 h for
 *     a read refused past 20 pages, Q-F7); per organization, connection and
 *     period;
 *   - S-1: an unknown usage type is logged by its name only, long digit runs dropped;
 *   - the reviewer's probes P1-P6 (fargate-spend-review.md), adopted with the
 *     fixed behaviour for P3-P6.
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
import { FARGATE_SPEND_BREAKDOWN_ENABLED_ENV, FARGATE_SPEND_FAILURE_TTL_MS } from '../../config/fargate-spend';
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
    expect(warn.mock.calls).toEqual([['[fargate-spend] unrecognised ECS usage type, counted as other_fargate:', 'USE1-Fargate-GPU-Hours']]);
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

  it('a failed ECS read is never stored as data: within 30 min the call is refused with no request; at 30 min it asks again', async () => {
    at('2026-12-04T10:00:00Z');
    mockCostExplorerSend.mockImplementationOnce(async (command: Sent) => ceLedgerResponse(command.input, '2026-12-01'));
    mockCostExplorerSend.mockImplementationOnce(async () => {
      throw Object.assign(new Error('Rate exceeded'), { name: 'LimitExceededException' });
    });
    await expect(service.fetchFargateSpend(ORG)).rejects.toThrow('Rate exceeded');
    at('2026-12-04T10:29:59Z');
    await expect(service.fetchFargateSpend(ORG)).rejects.toThrow(/^FARGATE_SPEND_RECENTLY_FAILED/);
    expect(ecsReads()).toHaveLength(1);
    at('2026-12-04T10:30:00Z');
    const spend = await service.fetchFargateSpend(ORG);
    expect(ecsReads()).toHaveLength(2);
    expect(spend.totals!.ecsNet).toBe(7.5);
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

describe('the negative cache (M-3): a failed fill is not billed again on every page load', () => {
  it('the window is 30 minutes', () => {
    expect(FARGATE_SPEND_FAILURE_TTL_MS).toBe(30 * 60 * 1000);
  });

  it('a failed account (90d) read is remembered too: the next call makes no request at all', async () => {
    at('2026-12-04T10:00:00Z');
    mockCostExplorerSend.mockImplementationOnce(async () => {
      throw new Error('AccessDeniedException');
    });
    await expect(service.fetchFargateSpend(ORG)).rejects.toThrow('AccessDeniedException');
    expect(mockCostExplorerSend).toHaveBeenCalledTimes(1);
    at('2026-12-04T10:10:00Z');
    await expect(service.fetchFargateSpend(ORG)).rejects.toThrow(/^FARGATE_SPEND_RECENTLY_FAILED/);
    expect(mockCostExplorerSend).toHaveBeenCalledTimes(1);
  });

  it('the refusal is an error, never data and never $0, and names no organization or account', async () => {
    at('2026-12-04T10:00:00Z');
    mockCostExplorerSend.mockImplementation(async (command: Sent) => {
      if (isEcsRead(command.input)) throw new Error('ThrottlingException');
      return ceLedgerResponse(command.input, '2026-12-01');
    });
    await expect(service.fetchFargateSpend(ORG)).rejects.toThrow('ThrottlingException');
    const refused = await service.fetchFargateSpend(ORG).then(
      (value) => ({ resolved: true as const, value }),
      (error: Error) => ({ resolved: false as const, error })
    );
    expect(refused.resolved).toBe(false);
    const message = (refused as { error: Error }).error.message;
    expect(message).toMatch(/^FARGATE_SPEND_RECENTLY_FAILED: /);
    expect(message).not.toContain(ORG);
    expect(message).not.toContain(ACCOUNT_ROW.account_id);
  });

  it('concurrent callers of a failing fill share one read and all see its error', async () => {
    at('2026-12-04T10:00:00Z');
    mockCostExplorerSend.mockImplementation(async (command: Sent) => {
      if (isEcsRead(command.input)) throw new Error('ThrottlingException');
      return ceLedgerResponse(command.input, '2026-12-01');
    });
    const all = await Promise.allSettled([service.fetchFargateSpend(ORG), service.fetchFargateSpend(ORG), service.fetchFargateSpend(ORG)]);
    expect(all.map((r) => r.status)).toEqual(['rejected', 'rejected', 'rejected']);
    expect(all.map((r) => (r as PromiseRejectedResult).reason.message)).toEqual(['ThrottlingException', 'ThrottlingException', 'ThrottlingException']);
    expect(ecsReads()).toHaveLength(1);
  });

  it('a connection change is not held back by the old connection\'s failure', async () => {
    at('2026-12-04T10:00:00Z');
    mockCostExplorerSend.mockImplementationOnce(async () => {
      throw new Error('AccessDeniedException');
    });
    await expect(service.fetchFargateSpend(ORG)).rejects.toThrow('AccessDeniedException');
    poolQuery.mockImplementation(async () => ({ rows: [{ ...ACCOUNT_ROW, id: 'acct-row-2', role_arn: 'arn:aws:iam::111122223333:role/devcontrol-readonly', account_id: '111122223333' }] }));
    const spend = await service.fetchFargateSpend(ORG);
    expect(spend.totals!.ecsNet).toBe(7.5);
    expect(ecsReads()).toHaveLength(1);
  });

  it('after the window, a good read is cached as usual: served from the 4 h cache', async () => {
    at('2026-12-04T10:00:00Z');
    mockCostExplorerSend.mockImplementationOnce(async () => {
      throw new Error('AccessDeniedException');
    });
    await expect(service.fetchFargateSpend(ORG)).rejects.toThrow('AccessDeniedException');
    at('2026-12-04T10:30:00Z');
    const first = await service.fetchFargateSpend(ORG);
    at('2026-12-04T11:00:00Z');
    expect(await service.fetchFargateSpend(ORG)).toBe(first);
    expect(ecsReads()).toHaveLength(1);
  });
});

describe('S-1: the unknown-name log', () => {
  it('drops long digit runs, and names the bucket (other_ecs for a name without the Fargate shape)', async () => {
    at('2026-12-04T10:00:00Z');
    mockCostExplorerSend.mockImplementation(async (command: Sent) => {
      if (!isEcsRead(command.input)) return ceLedgerResponse(command.input, '2026-12-01');
      const out = ecsResponse(command.input);
      out.ResultsByTime.forEach((r, i) => {
        r.Groups = i === 0 ? [{ Keys: ['Usage', 'USE1-ECS-111122223333-Hours'], Metrics: { UnblendedCost: { Amount: '0.75', Unit: 'USD' } } }] : [];
      });
      return out;
    });
    await service.fetchFargateSpend(ORG);
    expect(warn.mock.calls).toEqual([['[fargate-spend] unrecognised ECS usage type, counted as other_ecs:', 'USE1-ECS-#-Hours']]);
    expect(JSON.stringify(warn.mock.calls)).not.toMatch(/[0-9]{6,}/);
  });
});

/**
 * The reviewer's probes (review-logs/ecs-fargate/fargate-spend-review.md §2, artifacts
 * fargate.probe.test.ts), adopted as committed tests. P1 and P2 pinned behaviour that was
 * already right; P3-P6 pinned the findings and now assert the fixed behaviour.
 */
describe('currency truth (FD-7): amounts not all in USD', () => {
  type Unit = string | undefined;
  /** The ECS fixture with each group's unit replaced. */
  const withUnits = (unitOf: (index: number) => Unit) => (input: Input) => {
    const response = ecsResponse(input);
    return { ResultsByTime: response.ResultsByTime.map((r) => ({ ...r, Groups: r.Groups.map((group, i) => {
      const { Amount } = group.Metrics.UnblendedCost;
      const Unit = unitOf(i);
      return { ...group, Metrics: { UnblendedCost: Unit === undefined ? { Amount } : { Amount, Unit } } };
    }) })) };
  };
  const answerWith = (ecs: (input: Input) => unknown) =>
    mockCostExplorerSend.mockImplementation(async (command: Sent) => (isEcsRead(command.input) ? ecs(command.input) : ceLedgerResponse(command.input, '2026-12-01')));

  it.each<[string, (i: number) => Unit]>([
    ['EUR', () => 'EUR'],
    ['a missing unit', () => undefined],
    ['mixed units (one EUR group)', (i) => (i === 3 ? 'EUR' : 'USD')],
  ])('%s: refused as a currency answer; held 4 h as that same answer with no request; then read again', async (_label, unitOf) => {
    answerWith(withUnits(unitOf));
    at('2026-12-04T10:00:00Z');
    await expect(service.fetchFargateSpend(ORG)).rejects.toMatchObject({ code: 'currency_not_usd' });
    at('2026-12-04T13:59:59Z');
    await expect(service.fetchFargateSpend(ORG)).rejects.toMatchObject({ code: 'currency_not_usd' });
    expect(ecsReads()).toHaveLength(1);
    answerWith(ecsResponse);
    at('2026-12-04T14:00:01Z');
    await expect(service.fetchFargateSpend(ORG)).resolves.toMatchObject({ basis: { currency: 'USD' } });
    expect(ecsReads()).toHaveLength(2);
  });
});

describe('reviewer probes P1-P6', () => {
  type In = Input & { NextPageToken?: string };
  const ORG_B = '00000000-0000-4000-8000-0000000000b2';
  const ROW_B = { ...ACCOUNT_ROW, id: 'acct-row-b', org_id: ORG_B, account_id: '111122223333', role_arn: 'arn:aws:iam::111122223333:role/devcontrol-readonly' };
  const g = (rt: string, ut: string, amt: string) => ({ Keys: [rt, ut], Metrics: { UnblendedCost: { Amount: amt, Unit: 'USD' } } });
  function days(input: In, groupsFor: (d: string) => unknown[]) {
    const out = [];
    let d = input.TimePeriod.Start;
    while (d < input.TimePeriod.End) {
      const [y, m, dd] = d.split('-').map(Number);
      const n = new Date(Date.UTC(y, m - 1, dd + 1)).toISOString().slice(0, 10);
      out.push({ TimePeriod: { Start: d, End: n }, Total: {}, Groups: groupsFor(d) });
      d = n;
    }
    return out;
  }
  let ecsImpl: (i: In) => unknown;

  beforeEach(() => {
    at('2026-12-04T10:00:00Z');
    ecsImpl = (i) => ({ ResultsByTime: days(i, (d) => (d <= '2026-12-01' ? [g('Usage', 'USE1-Fargate-vCPU-Hours:perCPU', '1.00')] : [])) });
    mockCostExplorerSend.mockImplementation(async (c: { input: In }) => (isEcsRead(c.input) ? ecsImpl(c.input) : ceLedgerResponse(c.input, '2026-12-01')));
    poolQuery.mockImplementation(async (_sql: string, params: unknown[]) => ({ rows: [params[0] === ORG_B ? ROW_B : ACCOUNT_ROW] }));
  });

  it("P1 tenant isolation: org B never receives org A's cached entry", async () => {
    const a = await service.fetchFargateSpend(ORG);
    ecsImpl = (i) => ({ ResultsByTime: days(i, (d) => (d <= '2026-12-01' ? [g('Usage', 'USE1-Fargate-GB-Hours', '7.00')] : [])) });
    const b = await service.fetchFargateSpend(ORG_B);
    expect(b).not.toBe(a);
    expect(ecsReads()).toHaveLength(2);
    expect(a.totals!.components.vcpu).toBe(1);
    expect(b.totals!.components.memory).toBe(7);
    expect(b.totals!.components.vcpu).toBe(0);
  });

  it("P1b tenant isolation of the negative cache: org A's failure never refuses org B", async () => {
    ecsImpl = () => {
      throw new Error('ThrottlingException');
    };
    await expect(service.fetchFargateSpend(ORG)).rejects.toThrow('ThrottlingException');
    ecsImpl = (i) => ({ ResultsByTime: days(i, (d) => (d <= '2026-12-01' ? [g('Usage', 'USE1-Fargate-GB-Hours', '7.00')] : [])) });
    const b = await service.fetchFargateSpend(ORG_B);
    expect(b.totals!.components.memory).toBe(7);
    await expect(service.fetchFargateSpend(ORG)).rejects.toThrow(/^FARGATE_SPEND_RECENTLY_FAILED/);
    expect(ecsReads()).toHaveLength(2);
  });

  it('P2 pagination: every NextPageToken page is requested and merged into the same day', async () => {
    ecsImpl = (i) =>
      i.NextPageToken === 'p2'
        ? { ResultsByTime: days(i, (d) => (d === '2026-12-01' ? [g('Usage', 'USE1-Fargate-GB-Hours', '2.00')] : [])) }
        : { ResultsByTime: days(i, (d) => (d === '2026-12-01' ? [g('Usage', 'USE1-Fargate-vCPU-Hours:perCPU', '1.00')] : [])), NextPageToken: 'p2' };
    const s = await service.fetchFargateSpend(ORG);
    expect(ecsReads().map((i) => (i as In).NextPageToken)).toEqual([undefined, 'p2']);
    expect(s.days[0]).toMatchObject({ date: '2026-12-01', lineItems: 2, net: 3 });
    expect(s.totals!.components).toMatchObject({ vcpu: 1, memory: 2 });
  });

  it('P3 a read that pages past 20 is refused; for 4 h (Q-F7) the next calls spend nothing; at 4 h, one more 20-page attempt', async () => {
    ecsImpl = (i) => ({ ResultsByTime: days(i, () => []), NextPageToken: 'more' });
    await expect(service.fetchFargateSpend(ORG)).rejects.toThrow(/more than 20 pages/);
    expect(ecsReads()).toHaveLength(20);
    for (const t of ['2026-12-04T10:00:01Z', '2026-12-04T10:30:00Z', '2026-12-04T12:00:00Z', '2026-12-04T13:59:59Z']) {
      at(t);
      await expect(service.fetchFargateSpend(ORG)).rejects.toThrow(/^FARGATE_SPEND_RECENTLY_FAILED: the last read failed less than 240 minutes ago/);
    }
    expect(ecsReads()).toHaveLength(20);
    at('2026-12-04T14:00:00Z');
    await expect(service.fetchFargateSpend(ORG)).rejects.toThrow(/more than 20 pages/);
    expect(ecsReads()).toHaveLength(40);
  });

  it('P4 a complete read with a metric-less group fails; the next call within 30 min makes no request', async () => {
    ecsImpl = (i) => ({ ResultsByTime: days(i, (d) => (d === '2026-12-01' ? [{ Keys: ['Usage', 'USE1-Fargate-GB-Hours'], Metrics: {} }] : [])) });
    await expect(service.fetchFargateSpend(ORG)).rejects.toThrow(/COST_METRIC_MISSING/);
    at('2026-12-04T10:29:59Z');
    await expect(service.fetchFargateSpend(ORG)).rejects.toThrow(/^FARGATE_SPEND_RECENTLY_FAILED: the last read failed less than 30 minutes ago/);
    expect(ecsReads()).toHaveLength(1);
    // Not a page-cap refusal: held 30 min, not 4 h.
    at('2026-12-04T10:30:00Z');
    await expect(service.fetchFargateSpend(ORG)).rejects.toThrow(/COST_METRIC_MISSING/);
    expect(ecsReads()).toHaveLength(2);
  });

  it('P5 an unrecognised name with no Fargate shape is Other ECS: it never raises the Fargate total', async () => {
    ecsImpl = (i) => ({ ResultsByTime: days(i, (d) => (d === '2026-12-01' ? [g('Usage', 'USE1-ECS-SomeNewNonFargate-Hours', '5.00')] : [])) });
    const s = await service.fetchFargateSpend(ORG);
    expect(s.totals!.components.other_fargate).toBe(0);
    expect(s.totals!.components.other_ecs).toBe(5);
    expect(s.totals!.fargateUsage).toBe(0);
    expect(s.totals!.otherEcs).toBe(5);
    expect(s.totals!.ecsNotFargate).toBe(0);
    expect(s.totals!.ecsNet).toBe(5);
  });

  it('P6 the API carries the verification of the Spot buckets: unverified, never verified Fargate Spot', async () => {
    ecsImpl = (i) => ({ ResultsByTime: days(i, (d) => (d === '2026-12-01' ? [g('Usage', 'USE1-SpotUsage-Fargate-GB-Hours', '2.00')] : [])) });
    const s = JSON.parse(JSON.stringify(await service.fetchFargateSpend(ORG)));
    expect(s.totals.components.spot_memory).toBe(2);
    expect(s.byUsageType[0]).toEqual({ usageType: 'USE1-SpotUsage-Fargate-GB-Hours', component: 'spot_memory', architecture: 'x86', os: 'linux', verification: 'unverified', amount: 2 });
    expect(s.buckets.filter((b: { component: string }) => b.component.startsWith('spot_'))).toEqual([
      { component: 'spot_vcpu', fargate: true, verification: 'unverified' },
      { component: 'spot_memory', fargate: true, verification: 'unverified' },
    ]);
    expect(s.basis).toMatchObject({ components: 'usage_before_credits_refunds_savings_plans', net: 'net_after_credits_refunds_savings_plans', componentsSumToNet: false });
  });

  describe('Q-F7: the 20-page refusal is held 4 h, every other failure 30 min', () => {
    const pageCapped = (i: In) => ({ ResultsByTime: days(i, () => []), NextPageToken: 'more' });

    it('the hold is told apart by the error type, not by its text: a plain Error with the same message is held 30 min', async () => {
      ecsImpl = () => {
        throw new Error('Cost Explorer returned more than 20 pages; the result was not used');
      };
      await expect(service.fetchFargateSpend(ORG)).rejects.toThrow(/more than 20 pages/);
      at('2026-12-04T10:30:00Z');
      ecsImpl = (i) => ({ ResultsByTime: days(i, (d) => (d <= '2026-12-01' ? [g('Usage', 'USE1-Fargate-vCPU-Hours:perCPU', '1.00')] : [])) });
      const s = await service.fetchFargateSpend(ORG);
      expect(s.totals!.components.vcpu).toBe(1);
      expect(ecsReads()).toHaveLength(2);
    });

    it('each failure gets its own hold: after a page-cap hold ends, a throttle is held 30 min', async () => {
      ecsImpl = pageCapped;
      await expect(service.fetchFargateSpend(ORG)).rejects.toThrow(/more than 20 pages/);
      at('2026-12-04T14:00:00Z');
      ecsImpl = () => {
        throw new Error('ThrottlingException');
      };
      await expect(service.fetchFargateSpend(ORG)).rejects.toThrow('ThrottlingException');
      at('2026-12-04T14:29:59Z');
      await expect(service.fetchFargateSpend(ORG)).rejects.toThrow(/^FARGATE_SPEND_RECENTLY_FAILED: the last read failed less than 30 minutes ago/);
      at('2026-12-04T14:30:00Z');
      ecsImpl = (i) => ({ ResultsByTime: days(i, (d) => (d <= '2026-12-01' ? [g('Usage', 'USE1-Fargate-vCPU-Hours:perCPU', '1.00')] : [])) });
      await expect(service.fetchFargateSpend(ORG)).resolves.toMatchObject({ totals: { components: { vcpu: 1 } } });
      expect(ecsReads()).toHaveLength(20 + 1 + 1);
    });

    it('the 4 h hold is per organization: org A\'s page cap never refuses org B', async () => {
      ecsImpl = pageCapped;
      await expect(service.fetchFargateSpend(ORG)).rejects.toThrow(/more than 20 pages/);
      ecsImpl = (i) => ({ ResultsByTime: days(i, (d) => (d <= '2026-12-01' ? [g('Usage', 'USE1-Fargate-GB-Hours', '7.00')] : [])) });
      at('2026-12-04T11:00:00Z');
      await expect(service.fetchFargateSpend(ORG_B)).resolves.toMatchObject({ totals: { components: { memory: 7 } } });
      await expect(service.fetchFargateSpend(ORG)).rejects.toThrow(/^FARGATE_SPEND_RECENTLY_FAILED/);
      expect(ecsReads()).toHaveLength(21);
    });

    it('the 4 h hold is per connection: a reconnect is read at once', async () => {
      ecsImpl = pageCapped;
      await expect(service.fetchFargateSpend(ORG)).rejects.toThrow(/more than 20 pages/);
      poolQuery.mockImplementation(async () => ({ rows: [{ ...ACCOUNT_ROW, id: 'acct-row-2', role_arn: 'arn:aws:iam::111122223333:role/devcontrol-readonly', account_id: '111122223333' }] }));
      ecsImpl = (i) => ({ ResultsByTime: days(i, (d) => (d <= '2026-12-01' ? [g('Usage', 'USE1-Fargate-GB-Hours', '7.00')] : [])) });
      at('2026-12-04T11:00:00Z');
      await expect(service.fetchFargateSpend(ORG)).resolves.toMatchObject({ totals: { components: { memory: 7 } } });
      expect(ecsReads()).toHaveLength(21);
    });

    it('the 4 h hold is per period: after 00:00 UTC (a new month-to-date period) the read is tried again', async () => {
      at('2026-12-04T22:00:00Z');
      ecsImpl = pageCapped;
      await expect(service.fetchFargateSpend(ORG)).rejects.toThrow(/more than 20 pages/);
      at('2026-12-04T23:59:59Z');
      await expect(service.fetchFargateSpend(ORG)).rejects.toThrow(/^FARGATE_SPEND_RECENTLY_FAILED/);
      expect(ecsReads()).toHaveLength(20);
      at('2026-12-05T00:00:00Z');
      await expect(service.fetchFargateSpend(ORG)).rejects.toThrow(/more than 20 pages/);
      expect(ecsReads()).toHaveLength(40);
      expect(ecsReads()[20].TimePeriod).toEqual({ Start: '2026-12-01', End: '2026-12-06' });
    });
  });
});
