/**
 * AWS attempts made by one Monitoring sweep or one SLO check (multi-region PR-3,
 * founder ruling Q5), counted at the SDK client boundary (utils/aws-attempt-counter.ts)
 * and logged as one structured line when it ends:
 *
 *   cloudwatch_sweep_calls  one per CloudWatch sweep actually run (computeMetrics); a
 *                           cached answer or a joined in-flight sweep makes no call and
 *                           logs nothing
 *   slo_check_calls         one per SLO evaluation request (one SLO, or every enabled one)
 *
 * Home-region alarms and readiness are not counted (ruling Q5). Measurement only: the
 * meter adds, changes and retries no call, and a sweep's answer is the same with it.
 * Never logged: an AWS account ID (full or part), ARN, resource name or AWS message. The
 * account is the connection's id (aws_accounts.id, ruling Q9) when the caller knows it.
 */
import { AsyncLocalStorage } from 'async_hooks';
import { AttemptSink, countAttempts } from '../utils/aws-attempt-counter';

export const CALL_METER_LINE_VERSION = 1;

export type CallMeterEvent = 'cloudwatch_sweep_calls' | 'slo_check_calls';

const activeMeter = new AsyncLocalStorage<CloudWatchCallMeter>();

/** The meter of the sweep or check the caller runs in, if any (so a sweep's signature stays as it was). */
export function currentCallMeter(): CloudWatchCallMeter | undefined {
  return activeMeter.getStore();
}

export class CloudWatchCallMeter {
  readonly sink = new AttemptSink();
  private readonly startedAt: number;
  private homeRegion: string | null = null;
  private rows: { home: number; other: number } | null = null;

  constructor(
    private readonly event: CallMeterEvent,
    private readonly fields: Record<string, string | number | boolean | null>,
    private readonly now: () => number = Date.now
  ) {
    this.startedAt = now();
  }

  /** Runs `fn` with this meter's sink as the counting context of its AWS calls. */
  run<T>(fn: () => Promise<T>): Promise<T> {
    return activeMeter.run(this, () => countAttempts(this.sink, fn));
  }

  /** The connection's home region, and how many evaluated rows are in it and outside it (D10). */
  setScope(homeRegion: string, rows?: { home: number; other: number }): void {
    this.homeRegion = homeRegion;
    if (rows) this.rows = rows;
  }

  /** The one line, after the sweep or check ended (`outcome`: how). */
  line(outcome: 'ok' | 'not_connected' | 'error'): string {
    const byRegion: Record<string, Record<string, number>> = {};
    for (const [region, t] of Object.entries(this.sink.byRegion())) {
      byRegion[region] = {
        sdk_attempts: t.attempts,
        get_metric_data_requests: t.getMetricDataRequests,
        get_metric_data_metrics: t.getMetricDataMetrics,
        get_metric_statistics_requests: t.getMetricStatisticsRequests,
        other_attempts: t.attempts - t.getMetricDataRequests - t.getMetricStatisticsRequests,
      };
    }
    return JSON.stringify({
      event: this.event,
      v: CALL_METER_LINE_VERSION,
      ts: new Date(this.now()).toISOString(),
      ...this.fields,
      home_region: this.homeRegion,
      duration_ms: this.now() - this.startedAt,
      outcome,
      sdk_attempts: this.sink.total.attempts,
      by_region: byRegion,
      rows_by_region: this.rows,
    });
  }
}

/**
 * Runs `fn` under a meter and logs its line when it settles (a failure is logged and
 * rethrown as it was). `outcomeOf` reads the result: null means not connected.
 */
export async function metered<T>(meter: CloudWatchCallMeter, fn: () => Promise<T>): Promise<T> {
  let result: T;
  try {
    result = await meter.run(fn);
  } catch (error) {
    console.log(meter.line('error'));
    throw error;
  }
  console.log(meter.line(result === null ? 'not_connected' : 'ok'));
  return result;
}
