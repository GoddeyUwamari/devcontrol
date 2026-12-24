/**
 * System Intelligence component evidence states and the composite state built
 * from them. Scores and the 30/40/30 weighting are unchanged by these states
 * -- see system-intelligence.service.formula.test.ts -- so every test here
 * also pins the numeric result next to the state it asserts.
 *
 * Cost and security run their real computers against a mocked pool, a mocked
 * getInventoryMonthlyRunRate() and a mocked risk score; observability is
 * stubbed. No AWS, database, or network.
 */
const mockQuery = jest.fn();
const mockClientQuery = jest.fn();

jest.mock('../../config/database', () => ({
  pool: {
    query: (...args: unknown[]) => mockQuery(...args),
    connect: async () => ({ query: (...args: unknown[]) => mockClientQuery(...args), release: () => undefined }),
  },
}));

import { SystemIntelligenceService, type ComponentScore, type CostComponentScore, type ObservabilityComponentScore } from '../system-intelligence.service';
import awsCostService, { type CostTrendPoint } from '../aws-cost.service';
import { RiskTrackingService } from '../risk-tracking.service';
import { CostRecommendationsRepository } from '../../repositories/cost-recommendations.repository';
import { ANOMALY_DETECTION_ACTIVE } from '../anomaly-detection.service';
import type { ContextDataState } from '../ai-context-contract';

const ORG = '7c1e4a2b-9d3f-4b6a-8e5c-2f0d1a3b4c5d';
const ANOMALY = 'Anomaly checks not yet active';
const BASIS = 'Based on AWS Cost Explorer billed spend for the last 30 days';
const INSUFFICIENT_REASON = 'Insufficient data: AWS Cost Explorer has no usable billed spend for the last 30 days, so cost is not included in the overall score.';
const ALERT_REASON =
  'Measures EC2 alert coverage only (0 of 1 in-scope resources covered); monitoring coverage, signal freshness, response setup, and ALB/Lambda alert coverage are not supported yet.';
// Wording that would claim a retrieval failure the cost path cannot observe.
const FAILURE_CLAIMS = /Cost data unavailable|Cost Explorer failed|No billing data|AWS cost unavailable/i;

/**
 * Cost inputs: the billed month-to-date amount (F-13), the savings estimate, and whether a
 * cost scan ran. anomaly_detections answers `anomalyRows` when read -- and
 * every test with detection off asserts it is never read.
 */
function mockCostInputs(opts: { runRate: number; scanRan?: boolean; savings?: number; anomalyRows?: number }) {
  jest.spyOn(CostRecommendationsRepository.prototype, 'getStats').mockResolvedValue({
    total_recommendations: 0, active_recommendations: 0, total_potential_savings: opts.savings ?? 0,
    potential_savings_by_resource_type: {}, potential_savings_ceiling: 0, potential_savings_ceiling_by_resource_type: {}, estimated_findings: 0, unestimated_findings: 0, aws_figure_findings: 0, by_severity: { high: 0, medium: 0, low: 0 },
  });
  mockQuery.mockImplementation(async (sql: string) => {
    if (sql.includes('resource_discovery_jobs')) {
      return opts.scanRan === false ? { rowCount: 0, rows: [] } : { rowCount: 1, rows: [{ '?column?': 1 }] };
    }
    if (sql.includes('anomaly_detections')) return { rowCount: 1, rows: [{ count: String(opts.anomalyRows ?? 0) }] };
    // The detector state's plan read (launch fixes review): a Pro organization, so "off" below is the detector switch's doing.
    if (sql.includes('FROM organizations')) {
      return { rowCount: 1, rows: [{ subscription_tier: 'pro', billing_lifecycle_state: null, grace_period_ends_at: null, stripe_subscription_id: null, subscription_status: null }] };
    }
    throw new Error(`unexpected query: ${sql}`);
  });
  // F-13 (amended, fix round 1): the spend input is Cost Explorer's trailing 30 days (fetchCostTrend
  // '30d', Cost Intelligence's window); `runRate` here is that billed amount. Neither month to date
  // nor the inventory sum is read.
  const billed = jest.spyOn(awsCostService, 'fetchCostTrend').mockResolvedValue(trend30d(opts.runRate));
  jest.spyOn(awsCostService, 'fetchMonthlyCosts').mockRejectedValue(new Error('month to date must not be read'));
  const fallback = jest.spyOn(awsCostService, 'getMonthlySpendWithFallback');
  const inventory = jest.spyOn(awsCostService, 'getInventoryPricedRunRate');
  return { billed, fallback, inventory };
}

/** A 30d trend: 31 daily points, the first outside the 30-day window; `total` over the window. */
function trend30d(total: number): CostTrendPoint[] {
  return Array.from({ length: 31 }, (_, i) => ({
    date: `2026-10-${String(i + 1).padStart(2, '0')}`, compute: 0, storage: 0, database: 0, network: 0, other: 0,
    total: i === 0 ? 999 : total / 30, reportState: 'final',
  })) as unknown as CostTrendPoint[];
}

const anomalyQueries = () => mockQuery.mock.calls.filter(([sql]) => String(sql).includes('anomaly_detections'))

function cost(service: SystemIntelligenceService): Promise<CostComponentScore> {
  return (service as any).computeCostScore(ORG);
}

afterEach(() => {
  jest.restoreAllMocks();
  mockQuery.mockReset();
  mockClientQuery.mockReset();
});

describe('Cost component evidence state', () => {
  it('the repository declares anomaly detection inactive (detectors are stubs)', () => {
    expect(ANOMALY_DETECTION_ACTIVE).toBe(false);
  });

  it('F-13 (amended): spend input is Cost Explorer billed spend for the trailing 30 days, never month to date or the inventory', async () => {
    const { billed, fallback, inventory } = mockCostInputs({ runRate: 25, savings: 0.96 });
    const result = await cost(new SystemIntelligenceService());
    expect(billed).toHaveBeenCalledWith(ORG, '30d');
    expect(fallback).not.toHaveBeenCalled();
    expect(inventory).not.toHaveBeenCalled();
    expect(result.monthlySpend).toBeCloseTo(25, 6);
    expect(result.costSource).toBe('actual');
    // 100 x 25 / (25 + 0.96) = 96.3 -> 96
    expect(result.score).toBe(96);
  });

  it('anomaly detection disabled: the score is the efficiency ratio alone -- no 25-point anomaly credit, and anomaly rows are not read', async () => {
    mockCostInputs({ runRate: 300, savings: 100, anomalyRows: 3 });
    const result = await cost(new SystemIntelligenceService());
    // 300/400 x 100 = 75 (the old formula gave 0.75 x 75 + 0.25 x 100 = 81)
    expect(result.score).toBe(75);
    expect(anomalyQueries()).toHaveLength(0);
  });

  it('a run-rate with no savings scores 100 from the ratio alone; partial with both required sentences', async () => {
    mockCostInputs({ runRate: 1000 });
    const result = await cost(new SystemIntelligenceService());
    expect(result.score).toBe(100);
    expect(result.ready).toBe(true);
    expect(result.state).toBe('partial');
    expect(result.reason).toBe(`${BASIS}. ${ANOMALY}.`);
  });

  it('ruling 5: Cost Explorer fails -> "Insufficient data", no score (never 50), no spend figure, the inventory is not read', async () => {
    const { billed, fallback, inventory } = mockCostInputs({ runRate: 0, savings: 0.96 });
    billed.mockRejectedValue(new Error('the Cost Explorer request failed'));
    const result = await cost(new SystemIntelligenceService());
    expect(fallback).not.toHaveBeenCalled();
    expect(inventory).not.toHaveBeenCalled();
    expect(result.score).toBeNull();
    expect(result.insufficientData).toBe(true);
    expect(result.monthlySpend).toBeUndefined();
    expect(result.costSource).toBeUndefined();
    expect(result.reason).toBe(INSUFFICIENT_REASON);
  });

  it('ruling 5: $0 billed over 30 days (nothing to divide by): "Insufficient data", ready, unavailable, no failure claim', async () => {
    mockCostInputs({ runRate: 0, savings: 0.96 });
    const result = await cost(new SystemIntelligenceService());
    expect(result.score).toBeNull();
    expect(result.insufficientData).toBe(true);
    expect(result.ready).toBe(true);
    expect(result.state).toBe('unavailable');
    expect(result.reason).toBe(INSUFFICIENT_REASON);
    expect(result.detail).toBe('Insufficient data');
    expect(result.reason).not.toMatch(FAILURE_CLAIMS);
  });

  it('status thresholds are unchanged: 75 good, 74 warning, 55 warning, 54 risk', async () => {
    const statusFor = async (runRate: number, savings: number) => {
      mockCostInputs({ runRate, savings });
      return (await cost(new SystemIntelligenceService())).status;
    };
    expect(await statusFor(75, 25)).toBe('good'); // 75
    expect(await statusFor(74, 26)).toBe('warning'); // 74
    expect(await statusFor(55, 45)).toBe('warning'); // 55
    expect(await statusFor(54, 46)).toBe('risk'); // 54
  });

  it('no cost scan yet: unavailable and not ready (unchanged readiness), not partial', async () => {
    mockCostInputs({ runRate: 1000, scanRan: false });
    const result = await cost(new SystemIntelligenceService());
    expect(result.ready).toBe(false);
    expect(result.state).toBe('unavailable');
  });

  it('a cost computation failure stays an error with score 0 and ready false -- never relabeled partial', async () => {
    jest.spyOn(CostRecommendationsRepository.prototype, 'getStats').mockRejectedValue(new Error('db down'));
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const result = await cost(new SystemIntelligenceService());
    expect(result).toMatchObject({ score: 0, ready: false, state: 'error' });
    expect(result.reason).not.toContain(ANOMALY);
  });

  it('with detection active, the existing 0.75/0.25 formula and anomaly rows apply, and the state is available', async () => {
    let Service!: typeof SystemIntelligenceService;
    let costService!: typeof awsCostService;
    let Repo!: typeof CostRecommendationsRepository;
    await jest.isolateModulesAsync(async () => {
      jest.doMock('../anomaly-detection.service', () => ({
        ...jest.requireActual('../anomaly-detection.service'),
        ANOMALY_DETECTION_ACTIVE: true,
      }));
      Service = (await import('../system-intelligence.service')).SystemIntelligenceService;
      costService = (await import('../aws-cost.service')).default;
      Repo = (await import('../../repositories/cost-recommendations.repository')).CostRecommendationsRepository;
    });
    const scoreWith = async (anomalyRows: number) => {
      jest.spyOn(Repo.prototype, 'getStats').mockResolvedValue({
        total_recommendations: 0, active_recommendations: 0, total_potential_savings: 100,
        potential_savings_by_resource_type: {}, potential_savings_ceiling: 0, potential_savings_ceiling_by_resource_type: {}, estimated_findings: 0, unestimated_findings: 0, aws_figure_findings: 0, by_severity: { high: 0, medium: 0, low: 0 },
      });
      mockQuery.mockImplementation(async (sql: string) =>
        sql.includes('resource_discovery_jobs') ? { rowCount: 1, rows: [{}] } : { rowCount: 1, rows: [{ count: String(anomalyRows) }] });
      jest.spyOn(costService, 'fetchCostTrend').mockResolvedValue(trend30d(300));
      return (new Service() as any).computeCostScore(ORG) as Promise<CostComponentScore>;
    };

    const clean = await scoreWith(0);
    // 300/400 x 100 x 0.75 + 100 x 0.25 = 81.25 -> 81
    expect(clean.score).toBe(81);
    expect(clean.state).toBe('available');
    expect(clean.reason).toBeNull();
    // 2 active cost anomalies: 0.75 x 75 + 0.25 x 60 = 71.25 -> 71
    expect((await scoreWith(2)).score).toBe(71);
  });
});

describe('Security component evidence state', () => {
  function mockRisk(isPreliminary: boolean) {
    mockClientQuery.mockResolvedValue({ rowCount: 1, rows: [{ count: '0' }] });
    jest.spyOn(RiskTrackingService.prototype, 'calculateCurrentRiskScore').mockResolvedValue({ score: 72, isPreliminary } as any);
  }

  it('a non-preliminary risk score is available, score unchanged', async () => {
    mockRisk(false);
    const result: ComponentScore = await (new SystemIntelligenceService() as any).computeSecurityScore(ORG);
    expect(result).toMatchObject({ score: 72, ready: true, state: 'available', reason: null });
  });

  it('a preliminary risk score is not called available', async () => {
    mockRisk(true);
    const result: ComponentScore = await (new SystemIntelligenceService() as any).computeSecurityScore(ORG);
    expect(result).toMatchObject({ score: 72, ready: false, state: 'unavailable' });
  });

  // Anomalies PR-1 review S-3: nothing ages legacy 'active' rows out any more, so the
  // critical anomaly count is gated on ANOMALY_DETECTION_ACTIVE like the cost component's.
  // anomaly_detections answers 3 critical active rows whenever it is read.
  const answerThreeCriticalAnomalies = () =>
    mockClientQuery.mockImplementation(async (sql: string) =>
      String(sql).includes('anomaly_detections') ? { rowCount: 1, rows: [{ count: '3' }] } : { rowCount: 1, rows: [{ count: '0' }] });
  const anomalyReads = () => mockClientQuery.mock.calls.filter(([sql]) => String(sql).includes('anomaly_detections'));

  it('detection off: the critical anomaly count is never read, and stale critical rows never reach the detail', async () => {
    expect(ANOMALY_DETECTION_ACTIVE).toBe(false);
    answerThreeCriticalAnomalies();
    jest.spyOn(RiskTrackingService.prototype, 'calculateCurrentRiskScore').mockResolvedValue({ score: 72, isPreliminary: false } as any);
    const result: ComponentScore = await (new SystemIntelligenceService() as any).computeSecurityScore(ORG);
    expect(anomalyReads()).toEqual([]);
    expect(result).toMatchObject({ score: 72, detail: 'Score 72/100 · No critical issues' });
  });

  it('detection on: critical active anomalies are read and counted, as before', async () => {
    let Service!: typeof SystemIntelligenceService;
    let Risk!: typeof RiskTrackingService;
    await jest.isolateModulesAsync(async () => {
      jest.doMock('../anomaly-detection.service', () => ({
        ...jest.requireActual('../anomaly-detection.service'),
        ANOMALY_DETECTION_ACTIVE: true,
      }));
      Service = (await import('../system-intelligence.service')).SystemIntelligenceService;
      Risk = (await import('../risk-tracking.service')).RiskTrackingService;
    });
    answerThreeCriticalAnomalies();
    jest.spyOn(Risk.prototype, 'calculateCurrentRiskScore').mockResolvedValue({ score: 72, isPreliminary: false } as any);
    const result: ComponentScore = await (new Service() as any).computeSecurityScore(ORG);
    expect(anomalyReads()).toHaveLength(1);
    expect(String(anomalyReads()[0][0])).toMatch(/severity = 'critical'\s+AND status = 'active'/);
    expect(result).toMatchObject({ score: 72, detail: '3 critical issues active · Score 72/100' });
  });
});

describe('Composite evidence state', () => {
  function component(score: number, state: ContextDataState = 'available', reason: string | null = null, ready = true): ComponentScore {
    return { score, label: '', detail: '', severity: 'healthy', delta: null, status: 'good', ready, state, reason };
  }
  function observability(score: number | null, state: ContextDataState, reason: string | null): ObservabilityComponentScore {
    return { ...component(0), score, ready: score !== null, state, reason };
  }
  async function composite(c: ComponentScore, s: ComponentScore, o: ObservabilityComponentScore) {
    const service = new SystemIntelligenceService();
    jest.spyOn(service as any, 'computeCostScore').mockResolvedValue(c);
    jest.spyOn(service as any, 'computeSecurityScore').mockResolvedValue(s);
    jest.spyOn(service as any, 'computeObservabilityScore').mockResolvedValue(o);
    return service.getSystemIntelligence(ORG);
  }
  const COST_REASON = `${BASIS}. ${ANOMALY}.`;

  it('all components available => available, no reason', async () => {
    const result = await composite(component(50), component(90), observability(70, 'available', null));
    // 50*0.30 + 90*0.40 + 70*0.30 = 72
    expect(result.system_score).toBe(72);
    expect(result.composite_state).toBe('available');
    expect(result.composite_reason).toBeNull();
  });

  it('only cost partial => partial, reason attributed to Cost only, score unchanged', async () => {
    const result = await composite(component(50, 'partial', `${ANOMALY}.`), component(90), observability(70, 'available', null));
    expect(result.system_score).toBe(72);
    expect(result.composite_state).toBe('partial');
    expect(result.composite_reason).toBe(`Cost: ${ANOMALY}.`);
  });

  it('only alert coverage partial => partial, reason attributed to Alert Coverage only', async () => {
    const result = await composite(component(50), component(90), observability(70, 'partial', ALERT_REASON));
    expect(result.composite_state).toBe('partial');
    expect(result.composite_reason).toBe(`Alert Coverage: ${ALERT_REASON}`);
  });

  it('cost and alert coverage partial => partial with BOTH reasons, cost first, score unchanged', async () => {
    const result = await composite(component(50, 'partial', COST_REASON), component(90), observability(0, 'partial', ALERT_REASON));
    // 50*0.30 + 90*0.40 + 0*0.30 = 51
    expect(result.system_score).toBe(51);
    expect(result.composite_state).toBe('partial');
    expect(result.composite_reason).toBe(`Cost: ${COST_REASON} Alert Coverage: ${ALERT_REASON}`);
  });

  it('a component not ready (cost scan pending) => system_score null, composite_state null, Pending', async () => {
    const result = await composite(component(50, 'unavailable', 'No cost scan has completed yet.', false), component(90), observability(70, 'partial', ALERT_REASON));
    expect(result.system_score).toBeNull();
    expect(result.composite_state).toBeNull();
    expect(result.composite_reason).toBeNull();
    expect(result.status).toBe('Pending');
  });

  it('a component error (security) never yields a composite', async () => {
    const result = await composite(component(50, 'partial', `${ANOMALY}.`), component(0, 'error', 'The security score could not be computed.', false), observability(70, 'partial', ALERT_REASON));
    expect(result.system_score).toBeNull();
    expect(result.composite_state).toBeNull();
    expect(result.status).toBe('Pending');
  });

  it('an alert coverage error never yields a composite', async () => {
    const result = await composite(component(50), component(90), observability(null, 'error', 'the connected AWS role could not be assumed'));
    expect(result.system_score).toBeNull();
    expect(result.composite_state).toBeNull();
  });
});
