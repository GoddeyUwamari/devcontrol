/**
 * Measurement of one discovery scan (multi-region default-on PR-3): each requested
 * region's outcome bucket, the counts that reconcile them, the per-scan summary line,
 * the additive keys of the region line, and the versioned history stored on the job row
 * (resource_discovery_jobs.region_history, founder ruling D16).
 *
 * MEASUREMENT ONLY. Nothing here decides anything about the scan: a region's bucket is
 * read from the state the product already shows (regionState(), region-state.ts, which
 * the coverage API and the AI region scope use), and the scan's outcome mirrors the job
 * row's status and warnings. No database access, no AWS call: the caller writes.
 *
 * BUCKETS. Exactly one per requested region:
 *
 *   bucket                     from
 *   completed                  regionState 'checked'
 *   partly_checked             'checked_with_warnings'; a region that ended with no result
 *                              (no counted source made a status, reason no_result)
 *   couldnt_check              'failed', 'denied', 'not_ready'
 *   timed_out_or_interrupted   'not_checked_deadline'; a region running when the scan
 *                              stopped (reason lease_lost, account_changed or scan_stopped)
 *   not_attempted              'not_checked_budget'; a region never started because the
 *                              scan stopped (reason scan_stopped)
 *
 * requested = the sum of the five; attempted = requested - not_attempted. A completed
 * multi-region job has the region_incomplete warning exactly when couldnt_check +
 * timed_out_or_interrupted + not_attempted > 0 (the job's own rule, regionFailed()). A
 * region with no result follows that same rule (review L-1): regionFailed(null) is false
 * (a tier skip makes no status, and the job does not call the region failed), so its
 * bucket is never a not-checked one. It is not claimed as a clean check either.
 *
 * ADDED (founder ruling Q7). A region's `resources_added` counts the resources this scan
 * newly inserted into aws_resources while listing that region: an upsert on
 * (organization_id, resource_arn) whose row did not exist (`RETURNING (xmax = 0)`, the
 * 'created' result of upsertResource / upsertGenericResource in awsResourceDiscovery.ts),
 * counted once its fenced batch committed (upsertFenced). A resource already present (seen
 * again) is `resources_updated`, never added. The job's own totals are unchanged.
 *
 * NEVER IN IT. No AWS account ID (full or part), ARN, resource or bucket name, AWS error
 * message, credential or role data. The account is the connection's id (aws_accounts.id,
 * founder ruling Q9); the account ID is a column of its own that no API returns.
 */
import { regionState } from './region-state';
import type { HomeRegionScanResult } from './region-scan-status';
import { regionFailed } from './region-run';
import { AttemptSink, countAttempts } from '../utils/aws-attempt-counter';

export const REGION_HISTORY_VERSION = 1;
/** The region line's version once PR-3's keys are added (absent before: version 1). */
export const REGION_LINE_VERSION = 2;
export const SCAN_SUMMARY_VERSION = 1;

export type RegionBucket = 'completed' | 'partly_checked' | 'couldnt_check' | 'timed_out_or_interrupted' | 'not_attempted';
export const REGION_BUCKETS: readonly RegionBucket[] = ['completed', 'partly_checked', 'couldnt_check', 'timed_out_or_interrupted', 'not_attempted'];

/** Why a scan stopped before every region ended. */
export type ScanStop = 'lease_lost' | 'account_changed' | 'scan_stopped';

export type ScanOutcome =
  | 'completed'
  | 'completed_with_regions_not_checked'
  | 'failed_all_regions'
  | 'failed'
  | 'lease_lost'
  | 'account_changed';

export type ScanMode = 'home_only' | 'multi_region';
/** Whether `requested` came from the account's stored region list (or the home region alone, for lack of one). */
export type RegionListState = 'stored' | 'unknown' | 'unreadable';

/** The job status a scan outcome means: a history is written only on a row in that status. */
export function jobStatusOf(outcome: ScanOutcome): 'completed' | 'failed' {
  return outcome === 'completed' || outcome === 'completed_with_regions_not_checked' ? 'completed' : 'failed';
}

/** The bucket of a region whose run ended with `result` (null: no result), through regionState(). */
export function bucketOf(result: HomeRegionScanResult | null): { bucket: RegionBucket; reason: string | null } {
  // No result (review L-1): one rule with the job's region_incomplete check, regionFailed().
  if (!result) return regionFailed(result) ? { bucket: 'couldnt_check', reason: 'no_result' } : { bucket: 'partly_checked', reason: 'no_result' };
  const state = regionState(result.status, result.errorCode, 'done', true);
  switch (state) {
    case 'checked':
      return { bucket: 'completed', reason: null };
    case 'checked_with_warnings':
      return { bucket: 'partly_checked', reason: result.errorCode };
    case 'failed':
    case 'denied':
    case 'not_ready':
      return { bucket: 'couldnt_check', reason: result.errorCode };
    case 'not_checked_deadline':
      return { bucket: 'timed_out_or_interrupted', reason: result.errorCode };
    case 'not_checked_budget':
      return { bucket: 'not_attempted', reason: result.errorCode };
    default:
      // Not reachable for a finished region ('done', scan enabled); never a second rule.
      return { bucket: 'couldnt_check', reason: `state_${state}` };
  }
}

export interface BucketCounts {
  requested: number;
  attempted: number;
  completed: number;
  partly_checked: number;
  couldnt_check: number;
  timed_out_or_interrupted: number;
  not_attempted: number;
}

export function countBuckets(buckets: readonly RegionBucket[]): BucketCounts {
  const counts: BucketCounts = { requested: buckets.length, attempted: 0, completed: 0, partly_checked: 0, couldnt_check: 0, timed_out_or_interrupted: 0, not_attempted: 0 };
  for (const bucket of buckets) counts[bucket]++;
  counts.attempted = counts.requested - counts.not_attempted;
  return counts;
}

/** Whether the counts mean some region was not checked (the job's region_incomplete rule). */
export function regionsNotChecked(counts: BucketCounts): boolean {
  return counts.couldnt_check + counts.timed_out_or_interrupted + counts.not_attempted > 0;
}

/** What a region run reports at its end (RegionRun's counters). */
export interface RegionRunCounts {
  listings: number;
  calls: number;
  throttles: number;
  resourcePool: number;
  getMetricDataMetrics: number;
  getMetricStatisticsRequests: number;
  resourcesAdded: number;
  resourcesUpdated: number;
  statusRecorded: boolean | null;
  durationMs: number;
}

export interface RegionHistoryEntryV1 {
  region: string;
  home: boolean;
  bucket: RegionBucket;
  /** The bucket's reason: the region's code, or no_result / lease_lost / account_changed / scan_stopped. */
  reason: string | null;
  status: HomeRegionScanResult['status'] | null;
  code: string | null;
  diagnostic: string | null;
  started_offset_ms: number | null;
  queue_wait_ms: number | null;
  duration_ms: number | null;
  listings: number;
  sends: number;
  sdk_attempts: number;
  throttles: number;
  resource_pool_end: number | null;
  get_metric_data_metrics: number;
  get_metric_statistics_requests: number;
  resources_added: number;
  resources_updated: number;
  status_recorded: boolean | null;
}

export interface CallCountsV1 {
  sends: number | null;
  sdk_attempts: number;
  throttles: number | null;
  get_metric_data_metrics: number;
  get_metric_statistics_requests: number;
  cost_pass: { sends: number | null; sdk_attempts: number; get_metric_data_metrics: number; get_metric_statistics_requests: number } | null;
  outside_regions: { sdk_attempts: number };
}

export interface ProcessAtStart {
  concurrent_scans_at_start: number;
  db_pool_total_at_start: number | null;
  db_pool_idle_at_start: number | null;
  db_pool_waiting_at_start: number | null;
}

export interface RegionHistoryV1 {
  v: 1;
  mode: 'multi_region';
  connection_id: string;
  home_region: string;
  region_list: RegionListState | null;
  outcome: ScanOutcome;
  timing: { duration_ms: number; regions_ms: number | null; post_regions_ms: number | null; region_pool: number; region_deadline_ms: number; scan_budget_ms: number };
  counts: BucketCounts;
  calls: CallCountsV1;
  post_region_timeouts: { step: string; phase: string }[];
  process: ProcessAtStart;
  regions: RegionHistoryEntryV1[];
}

/** The keys of a v1 history (pinned by a test: a rename or removal is v2). */
export const REGION_HISTORY_V1_KEYS = ['v', 'mode', 'connection_id', 'home_region', 'region_list', 'outcome', 'timing', 'counts', 'calls', 'post_region_timeouts', 'process', 'regions'] as const;
export const REGION_HISTORY_V1_ENTRY_KEYS = [
  'region', 'home', 'bucket', 'reason', 'status', 'code', 'diagnostic', 'started_offset_ms', 'queue_wait_ms', 'duration_ms', 'listings', 'sends',
  'sdk_attempts', 'throttles', 'resource_pool_end', 'get_metric_data_metrics', 'get_metric_statistics_requests', 'resources_added', 'resources_updated',
  'status_recorded',
] as const;

export interface ScanObserverOptions {
  organizationId: string;
  jobId: string;
  /** aws_accounts.id of the scanned connection (never the AWS account ID). */
  connectionId: string;
  homeRegion: string;
  /** Unknown until the scan has read its multi-region flag (setMode). */
  mode?: ScanMode | null;
  /** When the scan's clock started (the multi-region timing clock, before the lease). */
  scanStartedAt: number;
  regionPool: number;
  regionDeadlineMs: number;
  scanBudgetMs: number;
  /** The scan's attempt sink: every attempt of the scan, wherever made. */
  scanSink: AttemptSink;
  process: ProcessAtStart;
  now: () => number;
}

interface RegionState {
  startedAt?: number;
  sink?: AttemptSink;
  /** The region's result: its run's, or the scan budget's for a region never started. */
  result?: HomeRegionScanResult | null;
  run?: RegionRunCounts;
  final?: { bucket: RegionBucket; reason: string | null };
}

const iso = (ms: number) => new Date(ms).toISOString();

/**
 * One scan's measurement, filled in as the scan runs and read once it ended. Kept by the
 * scan that owns it only (no module state): concurrent scans each have their own.
 */
export class ScanObserver {
  readonly costSink: AttemptSink;
  private requested: string[];
  private readonly regions = new Map<string, RegionState>();
  private regionsStartedAt?: number;
  private regionsEndedAt?: number;
  private regionListState: RegionListState | null = null;
  private outcome?: ScanOutcome;
  private stop?: ScanStop;
  private endedAt?: number;
  private costRan = false;
  private costSends: number | null = null;
  private postRegionTimeouts: { step: string; phase: string }[] = [];
  /** Whether this scan's own final UPDATE closed its job row (null: not known / not reached). */
  jobRowClosed: boolean | null = null;
  historyRecorded: boolean | null = null;
  private currentMode: ScanMode | null;

  constructor(readonly options: ScanObserverOptions) {
    this.currentMode = options.mode ?? null;
    this.costSink = new AttemptSink(options.scanSink);
    this.requested = [options.homeRegion];
  }

  get mode(): ScanMode | null {
    return this.currentMode;
  }

  /** The scan read its multi-region flag (read once, by the scan; never here). */
  setMode(mode: ScanMode): void {
    this.currentMode = mode;
  }

  /** The regions this scan will scan, home first (multi-region), and where the list came from. */
  setRequested(regions: readonly string[], listState: RegionListState): void {
    this.requested = [...regions];
    this.regionListState = listState;
  }

  /** The region pool starts. */
  regionsStarted(): void {
    this.regionsStartedAt ??= this.options.now();
  }

  /** The region pool ended (every started region ended, or the scan stopped). */
  regionsEnded(): void {
    this.regionsEndedAt ??= this.options.now();
  }

  /** Runs `fn` as `region`'s run: its AWS attempts are counted in the region (and the scan). */
  inRegion<T>(region: string, fn: () => T): T {
    const state = this.state(region);
    state.sink ??= new AttemptSink(this.options.scanSink);
    return countAttempts(state.sink, fn);
  }

  /** `region` started (its fence probe is about to run). */
  markStarted(region: string): void {
    const state = this.state(region);
    state.startedAt ??= this.options.now();
  }

  /** `region` ended with `result` (its status write was attempted). */
  record(region: string, result: HomeRegionScanResult | null, run: RegionRunCounts): void {
    const state = this.state(region);
    state.result = result;
    state.run = run;
    state.final = bucketOf(result);
  }

  /** `region` was never started: the scan budget ran out (its status says scan_budget). */
  notStarted(region: string, result: HomeRegionScanResult): void {
    const state = this.state(region);
    state.result = result;
    state.final = bucketOf(result);
  }

  /** Runs the cost pass's `fn` with its own sink; `sends` is the call policy's count when known. */
  inCostPass<T>(fn: () => T): T {
    this.costRan = true;
    return countAttempts(this.costSink, fn);
  }

  costPassSends(sends: number | null): void {
    this.costSends = sends;
  }

  setPostRegionTimeouts(timeouts: readonly { step: string; phase: string }[]): void {
    this.postRegionTimeouts = timeouts.map(({ step, phase }) => ({ step, phase }));
  }

  /**
   * The scan ended with `outcome`. A region that had started and not ended is
   * timed_out_or_interrupted, one never started not_attempted, each with the stop's
   * reason (scan_stopped unless the lease was lost or the account changed). Once only.
   */
  finish(outcome: ScanOutcome, stop?: ScanStop): void {
    if (this.outcome) return;
    this.outcome = outcome;
    this.stop = stop;
    this.endedAt = this.options.now();
    this.regionsEnded();
    const reason = stop ?? 'scan_stopped';
    for (const region of this.requested) {
      const state = this.state(region);
      if (state.final) continue;
      state.final = state.startedAt !== undefined ? { bucket: 'timed_out_or_interrupted', reason } : { bucket: 'not_attempted', reason };
    }
  }

  get finished(): boolean {
    return this.outcome !== undefined;
  }

  /**
   * The outcome of a scan that went through its final status, read from what the job row
   * says: its status and its region_incomplete warning (never a new judgement).
   */
  static completedOutcome(regionIncompleteWarning: boolean, discoveryFailed: boolean, allRegionsFailed: boolean): ScanOutcome {
    if (allRegionsFailed) return 'failed_all_regions';
    if (discoveryFailed) return 'failed';
    return regionIncompleteWarning ? 'completed_with_regions_not_checked' : 'completed';
  }

  /** The bucket counts of the requested regions (only after finish(); before it, of the regions ended so far). */
  counts(): BucketCounts {
    return countBuckets(this.requested.map((region) => this.regions.get(region)?.final?.bucket).filter((b): b is RegionBucket => !!b));
  }

  /** The keys PR-3 adds to `region`'s discovery_region_scan line (nothing is renamed). */
  regionLineExtras(region: string): Record<string, unknown> {
    const state = this.regions.get(region);
    const startedAt = state?.startedAt;
    return {
      v: REGION_LINE_VERSION,
      ts: iso(this.options.now()),
      job_id: this.options.jobId,
      connection_id: this.options.connectionId,
      home: region === this.options.homeRegion,
      started_at: startedAt !== undefined ? iso(startedAt) : null,
      queue_wait_ms: startedAt !== undefined && this.regionsStartedAt !== undefined ? startedAt - this.regionsStartedAt : null,
      sdk_attempts: state?.sink?.total.attempts ?? 0,
      bucket: state?.final?.bucket ?? null,
    };
  }

  private entry(region: string): RegionHistoryEntryV1 {
    const state = this.regions.get(region) ?? {};
    const final = state.final ?? { bucket: 'not_attempted' as RegionBucket, reason: 'scan_stopped' };
    const run = state.run;
    const result = state.result ?? null;
    const sink = state.sink;
    return {
      region,
      home: region === this.options.homeRegion,
      bucket: final.bucket,
      reason: final.reason,
      status: result?.status ?? null,
      code: result?.errorCode ?? null,
      diagnostic: result?.diagnostic ?? null,
      started_offset_ms: state.startedAt !== undefined ? state.startedAt - this.options.scanStartedAt : null,
      queue_wait_ms: state.startedAt !== undefined && this.regionsStartedAt !== undefined ? state.startedAt - this.regionsStartedAt : null,
      duration_ms: run ? run.durationMs : null,
      listings: run?.listings ?? 0,
      sends: run?.calls ?? 0,
      sdk_attempts: sink?.total.attempts ?? 0,
      throttles: run?.throttles ?? 0,
      resource_pool_end: run ? run.resourcePool : null,
      get_metric_data_metrics: run?.getMetricDataMetrics ?? 0,
      get_metric_statistics_requests: run?.getMetricStatisticsRequests ?? 0,
      resources_added: run?.resourcesAdded ?? 0,
      resources_updated: run?.resourcesUpdated ?? 0,
      status_recorded: run ? run.statusRecorded : null,
    };
  }

  private calls(entries: readonly RegionHistoryEntryV1[]): CallCountsV1 {
    const scan = this.options.scanSink.total;
    const regionAttempts = entries.reduce((sum, e) => sum + e.sdk_attempts, 0);
    const cost = this.costSink.total;
    const multi = this.currentMode === 'multi_region';
    return {
      sends: multi ? entries.reduce((sum, e) => sum + e.sends, 0) + (this.costSends ?? 0) : null,
      sdk_attempts: scan.attempts,
      throttles: multi ? entries.reduce((sum, e) => sum + e.throttles, 0) : null,
      get_metric_data_metrics: scan.getMetricDataMetrics,
      get_metric_statistics_requests: scan.getMetricStatisticsRequests,
      cost_pass: this.costRan
        ? { sends: this.costSends, sdk_attempts: cost.attempts, get_metric_data_metrics: cost.getMetricDataMetrics, get_metric_statistics_requests: cost.getMetricStatisticsRequests }
        : null,
      outside_regions: { sdk_attempts: scan.attempts - regionAttempts - cost.attempts },
    };
  }

  private timing() {
    const end = this.endedAt ?? this.options.now();
    return {
      duration_ms: end - this.options.scanStartedAt,
      regions_ms: this.regionsStartedAt !== undefined && this.regionsEndedAt !== undefined ? this.regionsEndedAt - this.regionsStartedAt : null,
      post_regions_ms: this.regionsEndedAt !== undefined && this.currentMode === 'multi_region' ? end - this.regionsEndedAt : null,
      region_pool: this.options.regionPool,
      region_deadline_ms: this.options.regionDeadlineMs,
      scan_budget_ms: this.options.scanBudgetMs,
    };
  }

  /** The v1 history of a finished multi-region scan (null: a home-only scan, or not finished). */
  history(): RegionHistoryV1 | null {
    if (this.currentMode !== 'multi_region' || !this.outcome) return null;
    const regions = this.requested.map((region) => this.entry(region));
    return {
      v: REGION_HISTORY_VERSION,
      mode: 'multi_region',
      connection_id: this.options.connectionId,
      home_region: this.options.homeRegion,
      region_list: this.regionListState,
      outcome: this.outcome,
      timing: this.timing(),
      counts: countBuckets(regions.map((r) => r.bucket)),
      calls: this.calls(regions),
      post_region_timeouts: this.postRegionTimeouts,
      process: this.options.process,
      regions,
    };
  }

  /** The one discovery_scan_summary line of the scan (both modes, founder ruling Q3). */
  summaryLine(): string {
    const multi = this.currentMode === 'multi_region';
    const regions = multi ? this.requested.map((region) => this.entry(region)) : [];
    return JSON.stringify({
      event: 'discovery_scan_summary',
      v: SCAN_SUMMARY_VERSION,
      ts: iso(this.options.now()),
      organization_id: this.options.organizationId,
      connection_id: this.options.connectionId,
      job_id: this.options.jobId,
      mode: this.currentMode,
      home_region: this.options.homeRegion,
      region_list: this.regionListState,
      outcome: this.outcome ?? null,
      stop: this.stop ?? null,
      job_row_closed: this.jobRowClosed,
      ...this.timing(),
      counts: multi ? countBuckets(regions.map((r) => r.bucket)) : null,
      calls: this.calls(regions),
      post_region_timeouts: this.postRegionTimeouts,
      process: this.options.process,
      history_recorded: this.historyRecorded,
    });
  }

  private state(region: string): RegionState {
    let state = this.regions.get(region);
    if (!state) this.regions.set(region, (state = {}));
    return state;
  }
}
