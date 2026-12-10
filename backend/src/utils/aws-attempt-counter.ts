/**
 * Counts real AWS request attempts at the SDK client boundary (multi-region PR-3,
 * founder ruling Q4), without making any request of its own.
 *
 * WHERE. One middleware in the SDK's `deserialize` step, installed on every client the
 * shared client factory builds (AWSClientFactory.buildClients and its regional
 * factories). The SDK's retry middleware sits in the earlier `finalizeRequest` step and
 * calls the rest of the stack once per attempt, so this middleware runs once per HTTP
 * attempt, the SDK's own retries included. It increments a counter, then hands the
 * request on untouched: it never reads or changes the request, the response or the error.
 *
 * WHEN. Only inside an explicit counting context: `countAttempts(sink, fn)` runs `fn`
 * with `sink` in an AsyncLocalStorage. Outside one (every other caller), the middleware
 * does nothing at all. There is no shared mutable counter: each scan, region run, cost
 * pass or Monitoring sweep owns its sink, and concurrent operations never see each
 * other's. A sink can have a parent: an attempt counted in a region's sink is counted in
 * its scan's sink too, so a scan's total is the sum of its parts by construction.
 *
 * WHAT. Per (region, service): attempts; for CloudWatch, GetMetricData requests and the
 * metrics they asked for (GetMetricData is priced per metric requested) and
 * GetMetricStatistics requests. An attempt is not a billed request: AWS may not bill a
 * throttled or failed attempt. Nothing else is recorded: no input, ARN, name or account.
 *
 * A failure inside the counter is swallowed: counting can never fail a call.
 */
import { AsyncLocalStorage } from 'async_hooks';

export const ATTEMPT_COUNTER_MIDDLEWARE = 'devcontrolAwsAttemptCounter';

export interface AttemptTally {
  attempts: number;
  getMetricDataRequests: number;
  getMetricDataMetrics: number;
  getMetricStatisticsRequests: number;
}

export function emptyTally(): AttemptTally {
  return { attempts: 0, getMetricDataRequests: 0, getMetricDataMetrics: 0, getMetricStatisticsRequests: 0 };
}

function add(into: AttemptTally, from: AttemptTally): void {
  into.attempts += from.attempts;
  into.getMetricDataRequests += from.getMetricDataRequests;
  into.getMetricDataMetrics += from.getMetricDataMetrics;
  into.getMetricStatisticsRequests += from.getMetricStatisticsRequests;
}

/** One operation's counts (a scan, a region run, a cost pass, a sweep). */
export class AttemptSink {
  readonly total: AttemptTally = emptyTally();
  /** region -> service -> tally. */
  private readonly regions = new Map<string, Map<string, AttemptTally>>();

  constructor(readonly parent?: AttemptSink) {}

  /** Records one attempt, here and in every parent. */
  record(region: string, service: string, attempt: AttemptTally): void {
    for (let sink: AttemptSink | undefined = this; sink; sink = sink.parent) sink.recordOwn(region, service, attempt);
  }

  private recordOwn(region: string, service: string, attempt: AttemptTally): void {
    add(this.total, attempt);
    let services = this.regions.get(region);
    if (!services) this.regions.set(region, (services = new Map()));
    let tally = services.get(service);
    if (!tally) services.set(service, (tally = emptyTally()));
    add(tally, attempt);
  }

  /** Per region: every service together. */
  byRegion(): Record<string, AttemptTally> {
    const out: Record<string, AttemptTally> = {};
    for (const [region, services] of [...this.regions].sort(([a], [b]) => a.localeCompare(b))) {
      const tally = emptyTally();
      for (const t of services.values()) add(tally, t);
      out[region] = tally;
    }
    return out;
  }

  /** Per region and service. */
  byRegionAndService(): Record<string, Record<string, AttemptTally>> {
    const out: Record<string, Record<string, AttemptTally>> = {};
    for (const [region, services] of [...this.regions].sort(([a], [b]) => a.localeCompare(b))) {
      out[region] = Object.fromEntries([...services].sort(([a], [b]) => a.localeCompare(b)).map(([s, t]) => [s, { ...t }]));
    }
    return out;
  }
}

const activeSink = new AsyncLocalStorage<AttemptSink>();

/** Runs `fn` with `sink` as the counting context of every AWS call it makes (directly or not). */
export function countAttempts<T>(sink: AttemptSink, fn: () => T): T {
  return activeSink.run(sink, fn);
}

/** The counting context of the caller, if any. */
export function currentAttemptSink(): AttemptSink | undefined {
  return activeSink.getStore();
}

function attemptOf(commandName: unknown, input: unknown): AttemptTally {
  const tally = emptyTally();
  tally.attempts = 1;
  if (commandName === 'GetMetricDataCommand') {
    tally.getMetricDataRequests = 1;
    const queries = (input as { MetricDataQueries?: unknown } | null | undefined)?.MetricDataQueries;
    tally.getMetricDataMetrics = Array.isArray(queries) ? queries.length : 0;
  } else if (commandName === 'GetMetricStatisticsCommand') {
    tally.getMetricStatisticsRequests = 1;
  }
  return tally;
}

interface MiddlewareClient {
  middlewareStack: { add: (middleware: any, options: Record<string, unknown>) => void };
}

function hasMiddlewareStack(value: unknown): value is MiddlewareClient {
  return typeof (value as MiddlewareClient | null)?.middlewareStack?.add === 'function';
}

/**
 * Installs the counter on `client` (idempotent: the same name is replaced). `service` and
 * `region` are the client's own, fixed when it was built. A value without an SDK
 * middleware stack (a test fake) is returned as it is.
 */
export function installAttemptCounter<T>(client: T, service: string, region: string): T {
  if (!hasMiddlewareStack(client)) return client;
  client.middlewareStack.add(
    (next: (args: any) => Promise<unknown>, context: { commandName?: unknown }) => async (args: any) => {
      try {
        const sink = activeSink.getStore();
        if (sink) sink.record(region, service, attemptOf(context?.commandName, args?.input));
      } catch {
        // Counting never fails a call.
      }
      return next(args);
    },
    { step: 'deserialize', name: ATTEMPT_COUNTER_MIDDLEWARE, override: true }
  );
  return client;
}
