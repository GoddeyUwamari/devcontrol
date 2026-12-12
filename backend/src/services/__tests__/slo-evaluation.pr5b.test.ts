/**
 * Multi-region PR-5b: the SLO classifier's new outcomes (locked mock board 4; lock record "Required metrics per SLI").
 * Pure: no database, no AWS.
 */
import { evaluateSlo, SLI_REQUIRED_METRICS, sliQueryFailed, withReadRegion, type SloQueryOutcome, type SloRawObservation } from '../slo-evaluation';

const read = (overrides: Partial<SloRawObservation>): SloRawObservation => ({
  resourceExists: true, monitored: true, uptime: null, avgLatencyMs: null, errorRatePercent: null, ...overrides,
});

const FAILURES: SloQueryOutcome[] = ['access_denied', 'throttled', 'query_failed'];

describe('SLI_REQUIRED_METRICS (lock record)', () => {
  it('maps every SLI to exactly the metrics its value is computed from', () => {
    expect(SLI_REQUIRED_METRICS).toEqual({
      ec2_availability: ['statusCheckFailed'],
      lambda_error_rate: ['invocations', 'errors'],
      alb_error_rate: ['requestSum', 'errorSum'],
      alb_latency_avg: ['latencySec'],
    });
  });

  it('complete and empty are answers; every failure, and a missing required outcome, is not', () => {
    expect(sliQueryFailed('alb_latency_avg', { latencySec: 'complete' })).toBe(false);
    expect(sliQueryFailed('alb_latency_avg', { latencySec: 'empty' })).toBe(false);
    for (const f of FAILURES) expect(sliQueryFailed('alb_latency_avg', { latencySec: f })).toBe(true);
    expect(sliQueryFailed('alb_latency_avg', {})).toBe(true);
  });
});

describe('evaluateSlo: check_failed (F4, M-5)', () => {
  it.each(FAILURES)('a failed required query (%s) is check_failed even when a value is present: never Healthy, never 0', (failure) => {
    const result = evaluateSlo('lambda_error_rate', 99, true, read({ errorRatePercent: 0, queryOutcomes: { invocations: 'complete', errors: failure } }));
    expect(result).toMatchObject({ status: 'check_failed', observedValue: null, errorBudget: { applicable: false } });
  });

  it('check_failed is decided before insufficient_data: a failure never reads as "no data"', () => {
    const result = evaluateSlo('ec2_availability', 99, true, read({ monitored: false, uptime: null, queryOutcomes: { statusCheckFailed: 'throttled', cpu: 'complete' } }));
    expect(result.status).toBe('check_failed');
  });

  it("an unrelated metric's failure never invalidates the SLI (ALB error rate with latency denied; EC2 availability with CPU throttled)", () => {
    // Error-rate SLIs report a success percent (100 - error rate).
    expect(evaluateSlo('alb_error_rate', 99, true, read({ errorRatePercent: 0.4, queryOutcomes: { latencySec: 'access_denied', previousLatencySec: 'access_denied', requestSum: 'complete', errorSum: 'complete' } })))
      .toMatchObject({ status: 'healthy', observedValue: 99.6 });
    expect(evaluateSlo('ec2_availability', 99, true, read({ uptime: 100, queryOutcomes: { statusCheckFailed: 'complete', cpu: 'throttled' } })))
      .toMatchObject({ status: 'healthy', observedValue: 100 });
    // Lambda Duration is not required for the error-rate SLI.
    expect(evaluateSlo('lambda_error_rate', 99, true, read({ errorRatePercent: 0.5, queryOutcomes: { invocations: 'complete', errors: 'complete', duration: 'query_failed' } })))
      .toMatchObject({ status: 'healthy' });
  });

  it('every required metric of each SLI decides on its own', () => {
    for (const [sli, keys] of Object.entries(SLI_REQUIRED_METRICS) as [keyof typeof SLI_REQUIRED_METRICS, readonly string[]][]) {
      for (const failedKey of keys) {
        const outcomes = Object.fromEntries(keys.map((k) => [k, k === failedKey ? 'query_failed' : 'complete'])) as Record<string, SloQueryOutcome>;
        expect([sli, failedKey, evaluateSlo(sli, 50, true, read({ uptime: 100, avgLatencyMs: 10, errorRatePercent: 0, queryOutcomes: outcomes })).status]).toEqual([sli, failedKey, 'check_failed']);
      }
    }
  });

  it('answered with no datapoints stays insufficient_data', () => {
    expect(evaluateSlo('ec2_availability', 99, true, read({ monitored: false, queryOutcomes: { statusCheckFailed: 'empty', cpu: 'empty' } })).status).toBe('insufficient_data');
  });

  it('the SLI value decides, not `monitored`: an ALB whose latency answered empty still has an error-rate result', () => {
    expect(evaluateSlo('alb_error_rate', 99, true, read({ monitored: false, errorRatePercent: 2, queryOutcomes: { latencySec: 'empty', requestSum: 'complete', errorSum: 'complete' } })))
      .toMatchObject({ status: 'breached', observedValue: 98 });
  });
});

describe('evaluateSlo: resource_ambiguous (FD-B) and not_checked_outside_region (FD-3)', () => {
  it('several matches: resource_ambiguous with their regions, distinct from resource_not_found', () => {
    const result = evaluateSlo('lambda_error_rate', 99, true, read({ monitored: false, ambiguousRegions: ['us-east-1', 'eu-west-1'] }));
    expect(result).toMatchObject({ status: 'resource_ambiguous', observedValue: null, ambiguousRegions: ['us-east-1', 'eu-west-1'], errorBudget: { applicable: false } });
    expect(evaluateSlo('lambda_error_rate', 99, true, read({ resourceExists: false })).status).toBe('resource_not_found');
  });

  it('ambiguous with no recorded regions still fails closed', () => {
    expect(evaluateSlo('ec2_availability', 99, true, read({ ambiguousRegions: [] })).status).toBe('resource_ambiguous');
  });

  it('not checked outside the home region is its own status, never insufficient_data or a failure', () => {
    expect(evaluateSlo('ec2_availability', 99, true, read({ monitored: false, notCheckedOutsideRegion: true }))).toMatchObject({ status: 'not_checked_outside_region', observedValue: null });
  });

  it('review L-8: no recorded region is its own not-checked status, never insufficient_data, a failure or a read value', () => {
    // Even with values present (a read never happens on this path), the flag decides.
    for (const sli of ['ec2_availability', 'lambda_error_rate', 'alb_error_rate', 'alb_latency_avg'] as const) {
      expect(evaluateSlo(sli, 99, true, read({ monitored: false, notCheckedRegionNotRecorded: true, uptime: 100, errorRatePercent: 0, avgLatencyMs: 1 }))).toMatchObject({ status: 'not_checked_region_not_recorded', observedValue: null })
    }
  });

  it('withReadRegion carries the regions onto a not-checked evaluation so the card can name them', () => {
    const evaluation = evaluateSlo('ec2_availability', 99, true, read({ notCheckedOutsideRegion: true }));
    expect(withReadRegion(evaluation, { region: 'eu-west-1', homeRegion: 'us-east-1' })).toMatchObject({ resourceRegion: 'eu-west-1', homeRegion: 'us-east-1' });
  });
});
