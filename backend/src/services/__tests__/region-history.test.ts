/**
 * Multi-region PR-3, condition 3 (pure part): each requested region gets exactly one
 * bucket, read through regionState() (the coverage screen's function); the counts add
 * up to the regions requested and agree with the job's region_incomplete rule; a scan
 * that stopped marks the running region interrupted and the unstarted ones not
 * attempted; the history and lines carry no account ID; the v1 key set is pinned.
 * No database, no AWS. Placeholders only.
 */
import {
  REGION_BUCKETS,
  REGION_HISTORY_V1_ENTRY_KEYS,
  REGION_HISTORY_V1_KEYS,
  RegionBucket,
  ScanObserver,
  bucketOf,
  countBuckets,
  jobStatusOf,
  regionsNotChecked,
} from '../region-history';
import { regionState } from '../region-state';
import { regionFailed, SCAN_BUDGET_RESULT, RegionRun } from '../region-run';
import { AttemptSink, countAttempts, currentAttemptSink } from '../../utils/aws-attempt-counter';
import type { HomeRegionScanResult } from '../region-scan-status';

const CONNECTION = '00000000-0000-4000-8000-0000000000c1';
const ACCOUNT_SHAPED = /(?<![0-9])[0-9]{12}(?![0-9])/;

/** Every result a region run can end with (region-run.ts reason codes), and its bucket. */
const CASES: [HomeRegionScanResult | null, RegionBucket, string | null][] = [
  [{ status: 'ok', errorCode: null }, 'completed', null],
  [{ status: 'ok', errorCode: 'resource_explorer_no_index' }, 'partly_checked', 'resource_explorer_no_index'],
  [{ status: 'partial', errorCode: 'discovery_listing_truncated' }, 'partly_checked', 'discovery_listing_truncated'],
  [{ status: 'partial', errorCode: 'resource_explorer_denied' }, 'partly_checked', 'resource_explorer_denied'],
  [{ status: 'failed', errorCode: 'error' }, 'couldnt_check', 'error'],
  [{ status: 'failed', errorCode: 'region_not_ready' }, 'couldnt_check', 'region_not_ready'],
  [{ status: 'denied', errorCode: 'access_denied' }, 'couldnt_check', 'access_denied'],
  [{ status: 'denied', errorCode: 'access_denied_scp' }, 'couldnt_check', 'access_denied_scp'],
  [{ status: 'timed_out', errorCode: 'throttled' }, 'couldnt_check', 'throttled'],
  [{ status: 'timed_out', errorCode: 'call_timeout' }, 'couldnt_check', 'call_timeout'],
  [{ status: 'timed_out', errorCode: 'region_deadline' }, 'timed_out_or_interrupted', 'region_deadline'],
  [{ status: 'timed_out', errorCode: 'scan_budget' }, 'not_attempted', 'scan_budget'],
  // No result: the job does not call the region failed (regionFailed(null) is false), so neither does the history (review L-1).
  [null, 'partly_checked', 'no_result'],
];

/** The coverage screen's grouping of a region state, for comparison. */
const COVERAGE_GROUP: Record<string, RegionBucket> = {
  checked: 'completed',
  checked_with_warnings: 'partly_checked',
  failed: 'couldnt_check',
  denied: 'couldnt_check',
  not_ready: 'couldnt_check',
  not_checked_deadline: 'timed_out_or_interrupted',
  not_checked_budget: 'not_attempted',
};

function run(over: Partial<ReturnType<RegionRun['counts']>> = {}): ReturnType<RegionRun['counts']> {
  return {
    listings: 7, calls: 10, throttles: 0, resourcePool: 8, getMetricDataMetrics: 0, getMetricStatisticsRequests: 0,
    resourcesAdded: 0, resourcesUpdated: 0, statusRecorded: true, durationMs: 5, ...over,
  };
}

function observer(mode: 'multi_region' | 'home_only' = 'multi_region', clock = { t: 1_000 }) {
  const o = new ScanObserver({
    organizationId: '00000000-0000-4000-8000-0000000000a1',
    jobId: '00000000-0000-4000-8000-0000000000b1',
    connectionId: CONNECTION,
    homeRegion: 'us-east-1',
    mode,
    scanStartedAt: 1_000,
    regionPool: 3,
    regionDeadlineMs: 600_000,
    scanBudgetMs: 1_800_000,
    scanSink: new AttemptSink(),
    process: { concurrent_scans_at_start: 1, db_pool_total_at_start: 2, db_pool_idle_at_start: 1, db_pool_waiting_at_start: 0 },
    now: () => clock.t,
  });
  return { o, clock };
}

describe('bucketOf: every region result, through regionState()', () => {
  it.each(CASES)('%j -> %s', (result, bucket, reason) => {
    expect(bucketOf(result)).toEqual({ bucket, reason });
  });

  it('agrees with the coverage screen for every result (same function, same grouping)', () => {
    for (const [result, bucket] of CASES) {
      if (!result) continue;
      expect([result, COVERAGE_GROUP[regionState(result.status, result.errorCode, 'done', true)]]).toEqual([result, bucket]);
    }
  });

  it('a bucket counts as not checked exactly when the job calls the region failed (region_incomplete), a region with no result included (review L-1)', () => {
    for (const [result, bucket] of CASES) {
      const notChecked = bucket === 'couldnt_check' || bucket === 'timed_out_or_interrupted' || bucket === 'not_attempted';
      expect([result, notChecked]).toEqual([result, regionFailed(result)]);
      // Through bucketOf itself as well, so the table above cannot drift from the code.
      expect([result, regionsNotChecked(countBuckets([bucketOf(result).bucket]))]).toEqual([result, regionFailed(result)]);
    }
  });
});

describe('countBuckets: reconciliation', () => {
  it('requested = the sum of the five buckets; attempted = requested - not_attempted', () => {
    const buckets: RegionBucket[] = ['completed', 'completed', 'partly_checked', 'couldnt_check', 'timed_out_or_interrupted', 'not_attempted', 'not_attempted'];
    const counts = countBuckets(buckets);
    expect(counts).toEqual({ requested: 7, attempted: 5, completed: 2, partly_checked: 1, couldnt_check: 1, timed_out_or_interrupted: 1, not_attempted: 2 });
    expect(REGION_BUCKETS.reduce((sum, b) => sum + counts[b], 0)).toBe(counts.requested);
    expect(regionsNotChecked(counts)).toBe(true);
    expect(regionsNotChecked(countBuckets(['completed', 'partly_checked']))).toBe(false);
    for (const bucket of ['couldnt_check', 'timed_out_or_interrupted', 'not_attempted'] as RegionBucket[]) {
      expect([bucket, regionsNotChecked(countBuckets(['completed', bucket]))]).toEqual([bucket, true]);
    }
  });

  it('jobStatusOf: completed outcomes on a completed row, every other on a failed row', () => {
    expect(jobStatusOf('completed')).toBe('completed');
    expect(jobStatusOf('completed_with_regions_not_checked')).toBe('completed');
    for (const outcome of ['failed', 'failed_all_regions', 'lease_lost', 'account_changed'] as const) expect(jobStatusOf(outcome)).toBe('failed');
  });

  it('completedOutcome mirrors the job row: status, then its region_incomplete warning', () => {
    expect(ScanObserver.completedOutcome(false, false, false)).toBe('completed');
    expect(ScanObserver.completedOutcome(true, false, false)).toBe('completed_with_regions_not_checked');
    expect(ScanObserver.completedOutcome(true, true, false)).toBe('failed');
    expect(ScanObserver.completedOutcome(true, true, true)).toBe('failed_all_regions');
  });
});

describe('ScanObserver', () => {
  const REGIONS = ['us-east-1', 'ap-south-1', 'eu-west-1', 'me-central-1', 'us-west-2'];

  it('a completed scan: one entry per requested region, counts reconcile, history v1 keys pinned, no account ID', () => {
    const { o, clock } = observer();
    o.setRequested(REGIONS, 'stored');
    o.regionsStarted();
    clock.t = 1_010;
    o.markStarted('us-east-1');
    o.record('us-east-1', { status: 'ok', errorCode: null }, run({ resourcesAdded: 3, resourcesUpdated: 4 }));
    clock.t = 1_020;
    o.markStarted('ap-south-1');
    o.record('ap-south-1', { status: 'denied', errorCode: 'access_denied_scp' }, run());
    o.markStarted('eu-west-1');
    o.record('eu-west-1', { status: 'ok', errorCode: 'resource_explorer_no_index' }, run());
    o.markStarted('me-central-1');
    o.record('me-central-1', { status: 'timed_out', errorCode: 'region_deadline' }, run());
    o.notStarted('us-west-2', SCAN_BUDGET_RESULT);
    o.regionsEnded();
    o.finish(ScanObserver.completedOutcome(true, false, false));
    const history = o.history()!;
    expect(Object.keys(history)).toEqual([...REGION_HISTORY_V1_KEYS]);
    expect(history.v).toBe(1);
    for (const entry of history.regions) expect(Object.keys(entry)).toEqual([...REGION_HISTORY_V1_ENTRY_KEYS]);
    expect(history.regions.map((r) => [r.region, r.bucket, r.reason])).toEqual([
      ['us-east-1', 'completed', null],
      ['ap-south-1', 'couldnt_check', 'access_denied_scp'],
      ['eu-west-1', 'partly_checked', 'resource_explorer_no_index'],
      ['me-central-1', 'timed_out_or_interrupted', 'region_deadline'],
      ['us-west-2', 'not_attempted', 'scan_budget'],
    ]);
    expect(history.counts).toEqual({ requested: 5, attempted: 4, completed: 1, partly_checked: 1, couldnt_check: 1, timed_out_or_interrupted: 1, not_attempted: 1 });
    expect(history.outcome).toBe('completed_with_regions_not_checked');
    expect(history.regions[0]).toMatchObject({ home: true, resources_added: 3, resources_updated: 4, started_offset_ms: 10, queue_wait_ms: 10 });
    expect(history.regions[4]).toMatchObject({ status: 'timed_out', code: 'scan_budget', started_offset_ms: null, duration_ms: null });
    expect(history.connection_id).toBe(CONNECTION);
    expect(JSON.stringify(history)).not.toMatch(ACCOUNT_SHAPED);
    // The summary line carries the same counts.
    expect(JSON.parse(o.summaryLine()).counts).toEqual(history.counts);
  });

  it('a region that ended with no result: the history and the job\'s region_incomplete check agree (review L-1)', () => {
    const { o } = observer();
    o.setRequested(['us-east-1', 'eu-west-1'], 'stored');
    o.markStarted('us-east-1');
    o.record('us-east-1', { status: 'ok', errorCode: null }, run());
    o.markStarted('eu-west-1');
    o.record('eu-west-1', null, run());
    // The job's own rule, as discoverAllResources applies it to the region records.
    const records: (HomeRegionScanResult | null)[] = [{ status: 'ok', errorCode: null }, null];
    const regionIncomplete = records.some((result) => regionFailed(result));
    o.finish(ScanObserver.completedOutcome(regionIncomplete, false, false));
    const history = o.history()!;
    expect(history.regions.find((r) => r.region === 'eu-west-1')).toMatchObject({ bucket: 'partly_checked', reason: 'no_result', status: null, code: null });
    expect(regionsNotChecked(history.counts)).toBe(regionIncomplete);
    expect(history.outcome).toBe(regionIncomplete ? 'completed_with_regions_not_checked' : 'completed');
    expect(history.counts).toMatchObject({ requested: 2, attempted: 2, completed: 1, partly_checked: 1, couldnt_check: 0 });
  });

  it('lease lost mid-pool: the running region is interrupted (lease_lost), unstarted ones not attempted; outcome lease_lost on a failed row', () => {
    const { o } = observer();
    o.setRequested(REGIONS, 'stored');
    o.markStarted('us-east-1');
    o.record('us-east-1', { status: 'ok', errorCode: null }, run());
    o.markStarted('ap-south-1'); // running when the lease went: never recorded
    o.finish('lease_lost', 'lease_lost');
    const history = o.history()!;
    expect(history.regions.map((r) => [r.region, r.bucket, r.reason])).toEqual([
      ['us-east-1', 'completed', null],
      ['ap-south-1', 'timed_out_or_interrupted', 'lease_lost'],
      ['eu-west-1', 'not_attempted', 'lease_lost'],
      ['me-central-1', 'not_attempted', 'lease_lost'],
      ['us-west-2', 'not_attempted', 'lease_lost'],
    ]);
    expect(history.counts.requested).toBe(5);
    expect(history.outcome).toBe('lease_lost');
    expect(jobStatusOf(history.outcome)).toBe('failed');
  });

  it('a fatal stop: scan_stopped; finish is once only (a later path never rewrites the outcome)', () => {
    const { o } = observer();
    o.setRequested(['us-east-1', 'eu-west-1'], 'stored');
    o.markStarted('us-east-1');
    o.finish('failed');
    o.finish('completed');
    const history = o.history()!;
    expect(history.outcome).toBe('failed');
    expect(history.regions.map((r) => [r.bucket, r.reason])).toEqual([['timed_out_or_interrupted', 'scan_stopped'], ['not_attempted', 'scan_stopped']]);
  });

  it('home-only: no history, a summary line with counts null', () => {
    const { o } = observer('home_only');
    o.finish('completed');
    expect(o.history()).toBeNull();
    const line = JSON.parse(o.summaryLine());
    expect(line).toMatchObject({ event: 'discovery_scan_summary', mode: 'home_only', counts: null, outcome: 'completed', connection_id: CONNECTION });
    expect(o.summaryLine()).not.toMatch(ACCOUNT_SHAPED);
  });

  it('region line extras: additive keys only, with the region sink\'s attempts and the bucket', async () => {
    const { o } = observer();
    o.setRequested(['us-east-1'], 'stored');
    o.regionsStarted();
    o.markStarted('us-east-1');
    await o.inRegion('us-east-1', async () => {
      // An attempt recorded by the SDK middleware lands in the current sink.
      currentAttemptSink()!.record('us-east-1', 'ec2', { attempts: 2, getMetricDataRequests: 0, getMetricDataMetrics: 0, getMetricStatisticsRequests: 0 });
    });
    o.record('us-east-1', { status: 'ok', errorCode: null }, run());
    const extras = o.regionLineExtras('us-east-1');
    expect(Object.keys(extras)).toEqual(['v', 'ts', 'job_id', 'connection_id', 'home', 'started_at', 'queue_wait_ms', 'sdk_attempts', 'bucket']);
    expect(extras).toMatchObject({ v: 2, home: true, sdk_attempts: 2, bucket: 'completed' });
    // The region's attempts are the scan's too (parent sink).
    expect((o.options.scanSink as AttemptSink).total.attempts).toBe(2);
  });

  it('calls: scan total = regions + cost pass + outside regions', async () => {
    const { o } = observer();
    o.setRequested(['us-east-1', 'eu-west-1'], 'stored');
    const one = { attempts: 1, getMetricDataRequests: 0, getMetricDataMetrics: 0, getMetricStatisticsRequests: 0 };
    await countAttempts(o.options.scanSink, async () => {
      o.options.scanSink.record('us-east-1', 'ec2', one); // outside any region
      await o.inRegion('us-east-1', async () => currentAttemptSink()!.record('us-east-1', 'ec2', one));
      await o.inRegion('eu-west-1', async () => currentAttemptSink()!.record('eu-west-1', 'ec2', { ...one, attempts: 3 }));
      await o.inCostPass(async () => currentAttemptSink()!.record('us-east-1', 'cloudWatch', { ...one, getMetricDataRequests: 1, getMetricDataMetrics: 4 }));
    });
    o.markStarted('us-east-1');
    o.record('us-east-1', { status: 'ok', errorCode: null }, run());
    o.markStarted('eu-west-1');
    o.record('eu-west-1', { status: 'ok', errorCode: null }, run());
    o.costPassSends(1);
    o.finish('completed');
    const calls = o.history()!.calls;
    expect(calls.sdk_attempts).toBe(6);
    expect(calls.cost_pass).toEqual({ sends: 1, sdk_attempts: 1, get_metric_data_metrics: 4, get_metric_statistics_requests: 0 });
    expect(calls.outside_regions.sdk_attempts).toBe(1);
    expect(o.history()!.regions.map((r) => r.sdk_attempts)).toEqual([1, 3]);
  });
});
