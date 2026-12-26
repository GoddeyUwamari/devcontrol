/**
 * Currency truth (FD-7; founder ruling on 0ae6769e): every backend reader of Cost
 * Explorer amounts, from the response's own Unit. USD is as before; EUR and a
 * missing currency give the approved message (or the reader's own "unavailable"),
 * never an amount, a $0, a conversion or an estimate.
 * The message is written out here, not imported. Cost Explorer, STS, the model and
 * the database are stubs: no AWS, model or database call.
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
jest.mock('../../config/database', () => ({ pool: { query: jest.fn(), connect: jest.fn() } }));

import type { Pool } from 'pg';
import * as database from '../../config/database';
import awsCostService from '../aws-cost.service';
import { AIChatContextRepository } from '../../repositories/ai-chat-context.repository';
import { DeploymentsRepository } from '../../repositories/deployments.repository';
import { WeeklySummaryRepository } from '../../repositories/weekly-summary.repository';
import { collectSection } from '../ai-context-contract';
import { AIChatService } from '../ai-chat.service';
import { AIReportGeneratorService } from '../ai-report-generator.service';
import { AISummaryService } from '../ai-summary.service';
import { AWSClientFactory } from '../aws-client-factory.service';
import { CloudWatchService } from '../cloudwatch.service';
import { monthOverMonthSection, spendSection } from '../cost-context-sections';
import { ForecastAIService } from '../forecast-ai.service';
import { NLQueryExecutorService } from '../nl-query-executor.service';
import { ReportGeneratorService } from '../report-generator.service';
import { ForecastController } from '../../controllers/forecast.controller';
import { StatsController } from '../../controllers/stats.controller';
import { fakeClients } from '../../routes/__tests__/observability-fleet-fixture';
import { awsConnectionIdentity } from '../../repositories/aws-accounts.repository';
import { withoutNonUsdAmounts } from '../cost-currency';
import awsRoutes from '../../routes/aws.routes';
import { ACCOUNT_ROW, ceLedgerResponse, type CeInput } from '../../controllers/__tests__/dashboard-money-fixtures';

const MESSAGE = "Cost Explorer returned a currency that DevControl can't show here.";
const ORG = ACCOUNT_ROW.org_id;
const pool = database.pool as unknown as Pool & { query: jest.Mock };
/** The month to date (14 days x 13.30), its two services, and November (30 days): none may show when blocked. */
const FIGURES = /186\.2|176\.82|9\.38|\b399\b|13\.3\b/;

const BLOCKED: Array<[string, string | undefined]> = [['EUR', 'EUR'], ['a missing currency', undefined]];

/** Cost Explorer's answers, every group in `unit`. */
function ledgerIn(unit: string | undefined): void {
  mockCostExplorerSend.mockImplementation(async ({ input }: { input: CeInput }) => {
    const response = ceLedgerResponse(input, '2026-12-14');
    return { ...response, ResultsByTime: response.ResultsByTime.map((r) => ({ ...r, Groups: r.Groups.map((g) => {
      const { Amount } = g.Metrics.UnblendedCost;
      return { ...g, Metrics: { UnblendedCost: unit === undefined ? { Amount } : { Amount, Unit: unit } } };
    }) })) };
  });
}

const contextCosts = async () => (await new AIChatContextRepository(pool).gatherCostContext(ORG)).costs;

async function answer(handler: (req: never, res: never) => unknown, body: Record<string, unknown> = {}): Promise<{ status: number; body: any }> {
  const out = { status: 200, body: undefined as any };
  const res: Record<string, unknown> = { locals: {} };
  res.status = (code: number) => { out.status = code; return res; };
  res.json = (b: unknown) => { out.body = b; return res; };
  await handler({ user: { organizationId: ORG }, query: {}, body } as never, res as never);
  return out;
}

function pdfText(buffer: Buffer): string {
  return [...buffer.toString('latin1').matchAll(/\(((?:\\.|[^\\)])*)\)\s*Tj/g)].map((m) => m[1].replace(/\\([()\\])/g, '$1')).join(' ');
}

beforeEach(() => {
  jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'queueMicrotask'] });
  jest.setSystemTime(new Date('2026-12-15T18:00:00.000Z'));
  for (const m of ['log', 'error', 'warn'] as const) jest.spyOn(console, m).mockImplementation(() => {});
  for (const key of ['monthlyCostCache', 'monthlyCostInFlight', 'costTrendCache', 'costTrendInFlight', 'billingScopeCache', 'billingScopeFailures', 'billingScopeInFlight']) {
    ((awsCostService as unknown as Record<string, Map<string, unknown>>)[key]).clear();
  }
  mockCostExplorerSend.mockReset();
  pool.query.mockReset();
  // The inventory has no rows for the report and export reads, and one connected account.
  pool.query.mockImplementation(async (sql: string) => (/aws_accounts/.test(sql) ? { rows: [ACCOUNT_ROW] } : { rows: [] }));
  jest.spyOn(AIChatContextRepository.prototype, 'gatherInventoryBasis').mockImplementation(async () => ({
    discovery: await collectSection<{ completedAt: string }>({ source: 'x' }, async () => ({ state: 'available', data: { completedAt: '2026-12-15T12:00:00.000Z' }, asOf: '2026-12-15T12:00:00.000Z' })),
    account: await collectSection<{ accountId: string | null; region: string | null }>({ source: 'x' }, async () => ({ state: 'available', data: { accountId: ACCOUNT_ROW.account_id, region: 'us-east-1' } })),
    inventoryScope: { kind: 'resource_inventory', connectedAccountId: ACCOUNT_ROW.account_id, discoveryRegion: 'us-east-1' },
  }));
});
afterEach(async () => {
  await awsCostService.settleBillingScopeReads();
  jest.useRealTimers();
  jest.restoreAllMocks();
});

describe('month over month (Costs tile, AI evidence)', () => {
  it.each(BLOCKED)('%s: unavailable with the message, no totals', async (_label, unit) => {
    ledgerIn(unit);
    const costs = await contextCosts();
    expect(costs.comparison).toMatchObject({ state: 'unavailable', note: MESSAGE, currencyNotUsd: true, currentWindowTotal: null, previousWindowTotal: null, changeAmount: null, changePercent: null });
    expect(await monthOverMonthSection(costs)).toMatchObject({ reason: MESSAGE, data: null });
  });

  it('USD: compared as before', async () => {
    ledgerIn('USD');
    const section = await monthOverMonthSection(await contextCosts());
    expect(section.data).toMatchObject({ currentWindowTotal: expect.any(Number), changePercent: 0 });
    expect(section.reason).not.toBe(MESSAGE);
  });
});

describe('AI context: the model is told why, and gets no amount', () => {
  const chat = new AIChatService({} as Pool) as any;
  const question = [{ role: 'user', content: 'what is my spend this month?' }];
  const read = async () => {
    const costs = await contextCosts();
    return { costs, spend: await spendSection(costs, { previousMonth: true }), monthOverMonth: await monthOverMonthSection(costs) };
  };
  const summaryFacts = (s: Record<string, unknown>) => {
    const none = { state: 'unavailable', source: 'x', reason: 'fixture', data: null };
    const sections = Object.fromEntries(['systemScore', 'securityPosture', 'accountFindings', 'securityEvaluation', 'recommendations', 'monitoring'].map((k) => [k, none]));
    return new AISummaryService().buildFactLines({ ...sections, spend: s.spend, monthOverMonth: s.monthOverMonth } as never).join('\n');
  };
  const reportSentence = (s: { spend: unknown }) => (AIReportGeneratorService.prototype as any).spendSentence.call({}, s.spend) as string;

  it.each(BLOCKED)('%s', async (_label, unit) => {
    ledgerIn(unit);
    const s = await read();
    const prompt = `${chat.formatCostSection(s.costs)}\n${chat.formatComparisonSection(s.costs.comparison, null)}`;
    expect(prompt).toContain(`not available. ${MESSAGE} Say that when asked about spend.`);
    const fallback = chat.getFallbackResponse(question, { costs: s.costs });
    expect(fallback).toContain(MESSAGE);
    const facts = summaryFacts(s);
    expect(facts).toContain(`Cloud spend: not available (${MESSAGE.slice(0, -1)}).`);
    const sentence = reportSentence(s);
    expect(sentence).toBe(`Cloud spend is not available: ${MESSAGE}`);
    for (const text of [prompt, fallback, facts, sentence, JSON.stringify(s)]) {
      expect(text).not.toMatch(FIGURES);
      expect(text).not.toContain('EUR');
    }
    expect(s.spend.data).toMatchObject({ amount: null, topServices: null, previousMonth: null });
  });

  it('USD: the amount as before, no currency wording', async () => {
    ledgerIn('USD');
    const s = await read();
    const texts = [chat.formatCostSection(s.costs), chat.getFallbackResponse(question, { costs: s.costs }), summaryFacts(s), reportSentence(s)];
    for (const text of texts) {
      expect(text).toContain('$186.20');
      expect(text).not.toContain(MESSAGE);
    }
  });
});

describe('Ask AI: "what is my spend"', () => {
  const ask = () => new NLQueryExecutorService(pool).execute({ target: 'costs', action: 'filter', explanation: 'x', confidence: 'high', period: 'none' } as never, ORG);

  it.each(BLOCKED)('%s: unavailable, the message, no rows', async (_label, unit) => {
    ledgerIn(unit);
    const result = await ask();
    expect(result.data).toMatchObject({ type: 'costs', outcome: 'unavailable', rows: [], summary: MESSAGE });
    expect(JSON.stringify(result)).not.toMatch(FIGURES);
  });

  it('USD: answered', async () => {
    ledgerIn('USD');
    const result = await ask();
    expect(result.data.outcome).toBe('answered');
    expect(JSON.stringify(result.data)).toContain('186.2');
  });
});

describe('forecast and scenarios', () => {
  const controller = () => new ForecastController(pool);
  beforeEach(() => { jest.spyOn(ForecastAIService.prototype, 'analyzeForecast').mockImplementation(async (f) => f); });

  it.each(BLOCKED)('%s: 422 currency_not_usd with the message; nothing is projected or sent to the model', async (_label, unit) => {
    ledgerIn(unit);
    const refused = { status: 422, body: { success: false, code: 'currency_not_usd', error: MESSAGE } };
    expect(await answer(controller().getForecast as never)).toEqual(refused);
    expect(await answer(controller().generateScenario as never, { type: 'traffic_2x' })).toEqual(refused);
    expect(ForecastAIService.prototype.analyzeForecast).not.toHaveBeenCalled();
  });

  it('USD: both answer as before', async () => {
    ledgerIn('USD');
    const forecast = await answer(controller().getForecast as never);
    expect(forecast).toMatchObject({ status: 200, body: { success: true, forecast: { predicted30Day: expect.any(Number) } } });
    expect(forecast.body.forecast.predicted30Day).toBeGreaterThan(0);
    expect(await answer(controller().generateScenario as never, { type: 'traffic_2x' })).toMatchObject({ status: 200, body: { success: true } });
  });
});

describe('dashboard stats (GET /api/platform/stats/dashboard)', () => {
  const stats = async () => {
    pool.query.mockImplementation(async (sql: string) => (/aws_accounts/.test(sql) ? { rows: [ACCOUNT_ROW] } : { rows: [{ total: '3', healthy: '1', counted_healthy: '0', without_state: '0' }] }));
    jest.spyOn(DeploymentsRepository.prototype, 'countByStatus').mockResolvedValue(0 as never);
    jest.spyOn(DeploymentsRepository.prototype, 'findRecentByLimit').mockResolvedValue([] as never);
    const controller = new StatsController(pool);
    return (await answer(controller.getDashboardStats.bind(controller) as never)).body.data;
  };

  it.each(BLOCKED)('%s: null amounts and the flag, still "actual", no estimate', async (_label, unit) => {
    ledgerIn(unit);
    expect(await stats()).toMatchObject({ total_infrastructure_cost: null, free_tier_remaining: null, cost_source: 'actual', cost_currency_not_usd: true, cost_estimate_coverage: null });
  });

  it('USD: the amount, and no currency field', async () => {
    ledgerIn('USD');
    const data = await stats();
    expect(data).toMatchObject({ total_infrastructure_cost: 186.2, free_tier_remaining: 0, cost_source: 'actual' });
    expect(data).not.toHaveProperty('cost_currency_not_usd');
  });
});

describe('Cost Summary PDF', () => {
  const pdf = async () => pdfText((await new ReportGeneratorService(pool).generateCostSummaryReport({ organizationId: ORG, format: 'pdf' })).pdf!);

  it.each(BLOCKED)('%s: unavailable with the message, no service table, no billed amount', async (_label, unit) => {
    ledgerIn(unit);
    const text = await pdf();
    expect(text).toContain('Billed spend: unavailable');
    expect(text).toContain(MESSAGE);
    expect(text).not.toContain('Billed spend by AWS service');
    expect(text).not.toMatch(FIGURES);
  });

  it('USD: the headline and the table', async () => {
    ledgerIn('USD');
    const text = await pdf();
    expect(text).toContain('Billed spend, month to date: $186.20');
    expect(text).toContain('Billed spend by AWS service');
    expect(text).not.toContain(MESSAGE);
  });
});

describe('Operational Health monthly cost', () => {
  const metrics = async () => {
    const service = new CloudWatchService();
    jest.spyOn(service as any, 'getAccount').mockResolvedValue({ account_id: ACCOUNT_ROW.account_id, nickname: null });
    jest.spyOn(service as any, 'getResourceInventory').mockResolvedValue([]);
    jest.spyOn(service as any, 'buildObservabilitySnapshot').mockResolvedValue(null);
    jest.spyOn(AWSClientFactory, 'createClients').mockResolvedValue(fakeClients({ metrics: {}, accountId: ACCOUNT_ROW.account_id }) as never);
    return (service as any).computeMetrics(ORG, '1h', { effective: false, platform: 'off', workspace: 'on', account: 'inherit' });
  };

  it.each(BLOCKED)('%s: null (the page says "Cost data unavailable")', async (_label, unit) => {
    ledgerIn(unit);
    expect((await metrics()).monthlyCost).toBeNull();
  });

  it('USD: the month to date', async () => {
    ledgerIn('USD');
    expect((await metrics()).monthlyCost).toBe(186.2);
  });
});

describe('weekly email evidence', () => {
  const days = async () => (await new WeeklySummaryRepository(pool).getCostTrendSection(ORG)).data!.days;

  it.each(BLOCKED)('%s: every day with charges carries the flag the brief refuses on', async (_label, unit) => {
    ledgerIn(unit);
    expect((await days()).filter((d) => d.date <= '2026-12-14').every((d) => d.currencyNotUsd === true)).toBe(true);
  });

  it('USD: no flag', async () => {
    ledgerIn('USD');
    expect(JSON.stringify(await days())).not.toMatch(/currency/i);
  });
});

describe('GET /api/aws/costs/monthly', () => {
  const get = () => {
    const layer = (awsRoutes as any).stack.find((l: any) => l.route?.path === '/costs/monthly');
    return answer(layer.route.stack.at(-1).handle);
  };

  it.each(BLOCKED)('%s: the period, the reason and the message; no amount', async (_label, unit) => {
    ledgerIn(unit);
    const { status, body } = await get();
    expect(status).toBe(200);
    expect(body).toEqual({ period: { start: '2026-12-01', end: '2026-12-16' }, total: null, byService: [], reason: 'currency_not_usd', message: MESSAGE });
  });

  it('USD: the costs as before', async () => {
    ledgerIn('USD');
    const { body } = await get();
    expect(body).toMatchObject({ total: 186.2, period: { start: '2026-12-01' } });
    expect(JSON.stringify(body)).not.toMatch(/currency/i);
  });
});

describe('cachedCostsNotUsd (the home-region banner\'s guard)', () => {
  const connection = () => awsConnectionIdentity(ACCOUNT_ROW as never);
  const cached = () => awsCostService.cachedCostsNotUsd(ORG, connection());
  const month = () => awsCostService.fetchMonthlyCosts(ORG);
  const trend = () => awsCostService.fetchCostTrend(ORG, '30d');

  it('nothing cached: false, and Cost Explorer is not asked', () => {
    ledgerIn('EUR');
    expect(cached()).toBe(false);
    expect(mockCostExplorerSend).not.toHaveBeenCalled();
  });

  it.each(BLOCKED.flatMap(([label, unit]) => [['month to date', month], ['trend', trend]].map(([name, read]) => [label, name, unit, read] as [string, string, string | undefined, () => Promise<unknown>])))(
    '%s, %s cached: true, for that organization and connection only, with no further request', async (_label, _name, unit, read) => {
      ledgerIn(unit);
      await read();
      await awsCostService.settleBillingScopeReads();
      const sent = mockCostExplorerSend.mock.calls.length;
      expect(cached()).toBe(true);
      expect(awsCostService.cachedCostsNotUsd('another-org', connection())).toBe(false);
      expect(awsCostService.cachedCostsNotUsd(ORG, 'another-connection')).toBe(false);
      expect(mockCostExplorerSend).toHaveBeenCalledTimes(sent);
    });

  it('USD cached: false', async () => {
    ledgerIn('USD');
    await month();
    await trend();
    expect(cached()).toBe(false);
  });

  it('an expired entry still answers; a newer USD read replaces the answer', async () => {
    ledgerIn('EUR');
    await month();
    jest.setSystemTime(new Date('2026-12-16T18:00:00.000Z'));
    expect(cached()).toBe(true);
    ledgerIn('USD');
    await month();
    expect(cached()).toBe(false);
  });
});

it('withoutNonUsdAmounts fails closed for a section without a date range (review N-1)', async () => {
  ledgerIn('USD');
  const costs = await contextCosts();
  const refused = withoutNonUsdAmounts({ ...costs, currencyNotUsd: true, period: { kind: 'point_in_time' } }, new Date());
  expect(refused.data).toMatchObject({ current: null, topSpenders: null });
  expect(refused).toMatchObject({ previousMonth: null, monthState: { state: 'unavailable', amount: null, period: { start: '2026-12-01' }, reason: { code: 'currency_not_usd', text: MESSAGE } } });
});
