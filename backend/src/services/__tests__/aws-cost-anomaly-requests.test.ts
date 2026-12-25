/**
 * The two Cost Explorer requests Anomalies PR-1 relies on, pinned by their exact
 * GetCostAndUsage input (ruling D1; review N-4). Cost Explorer, STS and the
 * database are stubs: no AWS or database call.
 *
 *   1. Detection reads the EXISTING 90-day trend, unchanged:
 *      fetchNinetyDayTrendWithConnection() -> the same single request
 *      fetchCostTrend('90d') makes: DAILY, UnblendedCost (sent as the SDK's
 *      Metric.UNBLENDED_COST), GroupBy SERVICE only,
 *      NO Filter (so no RECORD_TYPE filter: credits and refunds are netted in).
 *   2. The credit-evidence read, as built: fetchCreditRecordTypes(): MONTHLY,
 *      UnblendedCost, GroupBy RECORD_TYPE then SERVICE (Keys[0] = record type,
 *      Keys[1] = service), no Filter, over creditReadPeriodUtc() (the 1st of the
 *      month four months back through tomorrow), every page.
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
import { AWSCostService, setNinetyDayTrendListener, trendPeriodUtc } from '../aws-cost.service';
import { creditReadPeriodUtc } from '../cost-anomalies/credit-evidence';
import { ACCOUNT_ROW } from '../../controllers/__tests__/dashboard-money-fixtures';

const ORG = ACCOUNT_ROW.org_id;
/**
 * The metric as every existing cost read sends it: the SDK's Metric.UNBLENDED_COST,
 * whose wire value is the literal 'UNBLENDED_COST'. The amount is read from the
 * response's 'UnblendedCost' key (cost-month-state.ts COST_METRIC_KEY). Pinned as built.
 */
const UNBLENDED_COST = 'UNBLENDED_COST';
const NOW = '2026-12-01T20:00:00Z';
type Input = Record<string, unknown> & { NextPageToken?: string };
const inputs = () => mockCostExplorerSend.mock.calls.map(([c]) => (c as { input: Input }).input);
const usd = (amount: string) => ({ UnblendedCost: { Amount: amount, Unit: 'USD' } });

let service: AWSCostService;

beforeEach(() => {
  jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'queueMicrotask'] });
  jest.setSystemTime(new Date(NOW));
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
  mockCostExplorerSend.mockReset();
  service = new AWSCostService({ query: jest.fn(async () => ({ rows: [ACCOUNT_ROW] })) } as unknown as Pool);
});

afterEach(() => {
  setNinetyDayTrendListener(null);
  jest.useRealTimers();
  jest.restoreAllMocks();
});

describe('detection: the existing 90-day DAILY UnblendedCost read by SERVICE, no RECORD_TYPE filter', () => {
  function dailyResponse(input: Input) {
    const { Start, End } = input.TimePeriod as { Start: string; End: string };
    const days: string[] = [];
    for (let d = new Date(`${Start}T00:00:00Z`); d.toISOString().slice(0, 10) < End; d.setUTCDate(d.getUTCDate() + 1)) days.push(d.toISOString().slice(0, 10));
    return {
      ResultsByTime: days.map((day, i) => ({
        TimePeriod: { Start: day, End: days[i + 1] ?? End },
        Estimated: false,
        Groups: [{ Keys: ['Amazon Elastic Compute Cloud - Compute'], Metrics: usd('10.00') }, { Keys: ['AWS Key Management Service'], Metrics: usd('-0.50') }],
      })),
    };
  }

  it('one request with exactly this shape; the listener gets that series, the connection and the fetch time', async () => {
    mockCostExplorerSend.mockImplementation(async (command: { input: Input }) => dailyResponse(command.input));
    const heard: Array<Record<string, unknown>> = [];
    setNinetyDayTrendListener((fetched) => heard.push(fetched as never));

    const read = await service.fetchNinetyDayTrendWithConnection(ORG);

    const period = trendPeriodUtc('90d', new Date(NOW));
    expect(inputs()).toEqual([{
      TimePeriod: { Start: period.start, End: period.end },
      Granularity: 'DAILY',
      Metrics: [UNBLENDED_COST],
      GroupBy: [{ Type: 'DIMENSION', Key: 'SERVICE' }],
    }]);
    // Spelled out: no Filter of any kind, and RECORD_TYPE appears nowhere in the request.
    expect(inputs()[0]).not.toHaveProperty('Filter');
    expect(JSON.stringify(inputs()[0])).not.toContain('RECORD_TYPE');
    expect(period).toMatchObject({ start: '2026-09-02', end: '2026-12-02' });

    // The raw SERVICE groups, credits netted in (negative amounts kept), are what detection reads.
    expect(read.series[0].byService).toEqual([
      { service: 'Amazon Elastic Compute Cloud - Compute', amount: 10 },
      { service: 'AWS Key Management Service', amount: -0.5 },
    ]);
    expect(read.account.account_id).toBe(ACCOUNT_ROW.account_id);
    expect(read.fetchedAt).toBe(new Date(NOW).toISOString());
    expect(heard).toHaveLength(1);
    expect(heard[0]).toMatchObject({ organizationId: ORG, series: read.series, fetchedAt: read.fetchedAt });
  });

  it('it is the very request the cost pages make: fetchCostTrend 90d / 30d / 7d afterwards add no request', async () => {
    mockCostExplorerSend.mockImplementation(async (command: { input: Input }) => dailyResponse(command.input));
    await service.fetchNinetyDayTrendWithConnection(ORG);
    await service.fetchCostTrend(ORG, '90d');
    await service.fetchCostTrend(ORG, '30d');
    await service.fetchCostTrend(ORG, '7d');
    expect(mockCostExplorerSend).toHaveBeenCalledTimes(1);
  });
});

describe('credit evidence: MONTHLY UnblendedCost by RECORD_TYPE then SERVICE, as built', () => {
  it('exactly this request over creditReadPeriodUtc(), every page read, Keys[0] = record type and Keys[1] = service', async () => {
    mockCostExplorerSend.mockImplementation(async (command: { input: Input }) => {
      if (!command.input.NextPageToken) {
        return {
          ResultsByTime: [
            { TimePeriod: { Start: '2026-08-01', End: '2026-09-01' }, Groups: [{ Keys: ['Credit', 'Amazon Elastic Compute Cloud - Compute'], Metrics: usd('-300.00') }] },
            { TimePeriod: { Start: '2026-12-01', End: '2026-12-02' }, Groups: [{ Keys: ['Usage', 'Amazon Elastic Compute Cloud - Compute'], Metrics: usd('12.00') }] },
          ],
          NextPageToken: 'page-2',
        };
      }
      return {
        ResultsByTime: [{ TimePeriod: { Start: '2026-08-01', End: '2026-09-01' }, Groups: [{ Keys: ['Refund', 'Amazon Simple Storage Service'], Metrics: usd('-4.00') }] }],
      };
    });

    const period = creditReadPeriodUtc(new Date(NOW));
    expect(period).toEqual({ start: '2026-08-01', end: '2026-12-02' });
    const rows = await service.fetchCreditRecordTypes(ORG, ACCOUNT_ROW as never, period);

    const expected = {
      TimePeriod: { Start: '2026-08-01', End: '2026-12-02' },
      Granularity: 'MONTHLY',
      Metrics: [UNBLENDED_COST],
      GroupBy: [
        { Type: 'DIMENSION', Key: 'RECORD_TYPE' },
        { Type: 'DIMENSION', Key: 'SERVICE' },
      ],
    };
    expect(inputs()).toEqual([expected, { ...expected, NextPageToken: 'page-2' }]);
    expect(inputs()[0]).not.toHaveProperty('Filter');
    expect(rows).toEqual([
      { month: '2026-08-01', recordType: 'Credit', service: 'Amazon Elastic Compute Cloud - Compute', amount: -300 },
      { month: '2026-08-01', recordType: 'Refund', service: 'Amazon Simple Storage Service', amount: -4 },
      { month: '2026-12-01', recordType: 'Usage', service: 'Amazon Elastic Compute Cloud - Compute', amount: 12 },
    ]);
  });

  it.each<[string, Record<string, string>]>([['EUR', { Amount: '-300.00', Unit: 'EUR' }], ['no currency', { Amount: '-300.00' }]])(
    'currency truth (FD-7): credits in %s fail the read; no amount reaches the dollar rule', async (_label, UnblendedCost) => {
      mockCostExplorerSend.mockResolvedValue({
        ResultsByTime: [{ TimePeriod: { Start: '2026-11-01', End: '2026-12-01' }, Groups: [
          { Keys: ['Usage', 'AWS Lambda'], Metrics: usd('12.00') }, { Keys: ['Credit', 'AWS Lambda'], Metrics: { UnblendedCost } },
        ] }],
      });
      await expect(service.fetchCreditRecordTypes(ORG, ACCOUNT_ROW as never, creditReadPeriodUtc(new Date(NOW)))).rejects.toMatchObject({ code: 'currency_not_usd' });
    });

  it('a group without the UnblendedCost metric fails the read, never $0', async () => {
    mockCostExplorerSend.mockResolvedValue({
      ResultsByTime: [{ TimePeriod: { Start: '2026-11-01', End: '2026-12-01' }, Groups: [{ Keys: ['Credit', 'AWS Lambda'], Metrics: {} }] }],
    });
    await expect(service.fetchCreditRecordTypes(ORG, ACCOUNT_ROW as never, creditReadPeriodUtc(new Date(NOW)))).rejects.toThrow();
  });
});
