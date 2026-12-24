/**
 * Dashboard launch fixes item 1 (founder ruling Dec 3): the cost component's
 * "anomaly checks" limitation follows the LIVE detector's state for the
 * organization's connected account (cost-anomalies/detection-state.ts), never
 * the legacy ANOMALY_DETECTION_ACTIVE constant. The cost score, the composite
 * score and every other component are unchanged in every state; the composite
 * stays Partial only for a real remaining reason (alert coverage's scope).
 * Item 2: the alert coverage component carries readiness's `measured` numbers.
 *
 * Mocked pool, Cost Explorer and repositories; no AWS, database or network.
 */
const mockQuery = jest.fn();
const mockState = jest.fn();

jest.mock('../../config/database', () => ({
  pool: { query: (...args: unknown[]) => mockQuery(...args), connect: async () => { throw new Error('no connection expected') } },
}));
jest.mock('../cost-anomalies/detection-state', () => ({ anomalyDetectionState: (...args: unknown[]) => mockState(...args) }));

import { ANOMALY_LIMITATION, SystemIntelligenceService, type ComponentScore, type CostComponentScore, type ObservabilityComponentScore } from '../system-intelligence.service';
import awsCostService, { type CostTrendPoint } from '../aws-cost.service';
import { CostRecommendationsRepository } from '../../repositories/cost-recommendations.repository';
import { ANOMALY_DETECTION_ACTIVE } from '../anomaly-detection.service';
import type { AnomalyDetectionState } from '../cost-anomalies/detection-state';

const ORG = '00000000-0000-4000-8000-0000000000a1';
const BASIS = 'Based on AWS Cost Explorer billed spend for the last 30 days';
const ALERT_REASON =
  'Measures EC2 alert coverage only (1 of 1 in-scope resources covered); monitoring coverage, signal freshness, response setup, and ALB/Lambda alert coverage are not supported yet.';
const STATES: AnomalyDetectionState[] = ['on', 'collecting', 'not_run', 'off', 'not_on_plan', 'unknown'];

function mockCostInputs(opts: { billed: number; savings: number }) {
  jest.spyOn(CostRecommendationsRepository.prototype, 'getStats').mockResolvedValue({
    total_recommendations: 0, active_recommendations: 1, total_potential_savings: opts.savings,
    potential_savings_by_resource_type: {}, potential_savings_ceiling: 0, potential_savings_ceiling_by_resource_type: {}, estimated_findings: 0, unestimated_findings: 0, aws_figure_findings: 0, by_severity: { high: 0, medium: 0, low: 0 },
  });
  mockQuery.mockImplementation(async (sql: string) => {
    if (sql.includes('resource_discovery_jobs')) return { rowCount: 1, rows: [{ '?column?': 1 }] };
    throw new Error(`unexpected query: ${sql}`);
  });
  jest.spyOn(awsCostService, 'fetchCostTrend').mockResolvedValue(Array.from({ length: 31 }, (_, i) => ({
    date: `2026-10-${String(i + 1).padStart(2, '0')}`, compute: 0, storage: 0, database: 0, network: 0, other: 0,
    total: i === 0 ? 999 : opts.billed / 30, reportState: 'final',
  })) as unknown as CostTrendPoint[]);
}

const cost = (state: AnomalyDetectionState): Promise<CostComponentScore> => {
  mockState.mockResolvedValue(state);
  return (new SystemIntelligenceService() as any).computeCostScore(ORG);
};

afterEach(() => {
  jest.restoreAllMocks();
  mockQuery.mockReset();
  mockState.mockReset();
});

describe('the cost component reads the live detector, per organization', () => {
  beforeEach(() => mockCostInputs({ billed: 300, savings: 100 }));

  it('the legacy constant is still false (the live detector is a different switch)', () => {
    expect(ANOMALY_DETECTION_ACTIVE).toBe(false);
  });

  it('on: no anomaly sentence, evidence available, anomalyDetection "on"; asked for this organization', async () => {
    const c = await cost('on');
    expect(mockState).toHaveBeenCalledWith(ORG);
    expect(c.reason).toBeNull();
    expect(c.state).toBe('available');
    expect(c.anomalyDetection).toBe('on');
  });

  it('every other state keeps a true sentence and stays partial', async () => {
    const expected: Record<Exclude<AnomalyDetectionState, 'on'>, string> = {
      off: 'Anomaly checks not yet active',
      not_on_plan: 'Anomaly detection is not on your plan',
      not_run: "Anomaly checks haven't run yet",
      collecting: 'Anomaly checks are collecting history',
      unknown: "Anomaly check status couldn't be read",
    };
    for (const [state, sentence] of Object.entries(expected) as Array<[Exclude<AnomalyDetectionState, 'on'>, string]>) {
      const c = await cost(state);
      expect(c.reason).toBe(`${BASIS}. ${sentence}.`);
      expect(c.state).toBe('partial');
      expect(c.anomalyDetection).toBe(state);
      expect(ANOMALY_LIMITATION[state]).toBe(sentence);
    }
    expect(ANOMALY_LIMITATION.on).toBeNull();
  });

  it('the cost score is the same in every state (300 / (300 + 100) = 75; no anomaly term, no anomaly rows read)', async () => {
    const scores = []
    for (const state of STATES) scores.push((await cost(state)).score);
    expect(scores).toEqual([75, 75, 75, 75, 75, 75]);
    expect(mockQuery.mock.calls.some(([sql]) => String(sql).includes('anomaly_detections'))).toBe(false);
  });
});

describe('the composite: no score changes; Partial only for a reason that remains', () => {
  function component(score: number): ComponentScore {
    return { score, label: '', detail: '', severity: 'healthy', delta: null, status: 'good', ready: true, state: 'available', reason: null };
  }
  const alertCoverage = (): ObservabilityComponentScore => ({
    ...component(100), state: 'partial', reason: ALERT_REASON,
    measured: { types: ['EC2'], covered: 1, inScope: 1, notMeasured: ['monitoring coverage', 'signal freshness', 'response setup', 'ALB/Lambda alert coverage'] },
  });
  async function intelligence(state: AnomalyDetectionState, observability = alertCoverage()) {
    mockCostInputs({ billed: 300, savings: 100 });
    mockState.mockResolvedValue(state);
    const service = new SystemIntelligenceService();
    jest.spyOn(service as any, 'computeSecurityScore').mockResolvedValue(component(88));
    jest.spyOn(service as any, 'computeObservabilityScore').mockResolvedValue(observability);
    return service.getSystemIntelligence(ORG);
  }

  it('system_score is identical whatever the detector state (other pages read the same number)', async () => {
    const scores = [];
    for (const state of STATES) scores.push((await intelligence(state)).system_score);
    // 75*0.30 + 88*0.40 + 100*0.30 = 87.7 -> 88
    expect(scores).toEqual([88, 88, 88, 88, 88, 88]);
  });

  it('detector on: Cost is no longer named in the Partial reason; Partial stays for alert coverage\'s scope', async () => {
    const on = await intelligence('on');
    expect(on.composite_state).toBe('partial');
    expect(on.composite_reason).toBe(`Alert Coverage: ${ALERT_REASON}`);
    const off = await intelligence('off');
    expect(off.composite_reason).toBe(`Cost: ${BASIS}. Anomaly checks not yet active. Alert Coverage: ${ALERT_REASON}`);
  });

  it('detector on and alert coverage fully available: the composite is available (no Partial without a reason)', async () => {
    const result = await intelligence('on', { ...component(100) });
    expect(result.composite_state).toBe('available');
    expect(result.composite_reason).toBeNull();
  });
});

describe('item 2: the alert coverage component carries what it measured', () => {
  const READINESS = { state: 'partial', reason: ALERT_REASON, readiness_score: 100 };

  it('passes readiness `measured` through, score and reason unchanged', async () => {
    const service = new SystemIntelligenceService();
    const measured = { types: ['EC2'], covered: 1, inScope: 1, notMeasured: ['monitoring coverage'] };
    jest.spyOn((service as any).readinessService, 'getReadiness').mockResolvedValue({ ...READINESS, measured });
    const o: ObservabilityComponentScore = await (service as any).computeObservabilityScore(ORG);
    expect(o.score).toBe(100);
    expect(o.reason).toBe(ALERT_REASON);
    expect(o.measured).toEqual(measured);
  });

  it('a readiness without it (null) adds no key', async () => {
    const service = new SystemIntelligenceService();
    jest.spyOn((service as any).readinessService, 'getReadiness').mockResolvedValue({ ...READINESS, measured: null });
    const o = await (service as any).computeObservabilityScore(ORG);
    expect('measured' in o).toBe(false);
  });
});
