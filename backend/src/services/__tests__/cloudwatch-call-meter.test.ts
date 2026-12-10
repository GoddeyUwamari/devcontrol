/**
 * Multi-region PR-3 (ruling Q5): a Monitoring sweep actually run logs one
 * cloudwatch_sweep_calls line with its own AWS attempts by region; a cached answer or a
 * joined in-flight sweep makes no call and logs nothing; two sweeps at once never share
 * a count; the line carries the connection's id, never an account ID. No AWS, no database.
 */
import { CloudWatchCallMeter, currentCallMeter, metered } from '../cloudwatch-call-meter';
import { CloudWatchService } from '../cloudwatch.service';
import * as accountsRepository from '../../repositories/aws-accounts.repository';
import * as multiRegionSwitch from '../../repositories/multi-region-switch.repository';
import type { AwsAccountRow } from '../../repositories/aws-accounts.repository';
import { currentAttemptSink } from '../../utils/aws-attempt-counter';

const ACCOUNT: AwsAccountRow = {
  id: '20000000-0000-4000-8000-00000000000a',
  org_id: 'org-1',
  account_id: '123456789012',
  role_arn: 'arn:aws:iam::123456789012:role/DevControlRole',
  external_id: 'placeholder-a',
  region: 'us-east-1',
  nickname: null,
  status: 'active',
  connected_at: null,
};
const attempt = (gmd = 0, gms = 0, metrics = 0) => ({ attempts: 1, getMetricDataRequests: gmd, getMetricDataMetrics: metrics, getMetricStatisticsRequests: gms });
const lines = (spy: jest.SpyInstance, event: string) =>
  spy.mock.calls.map((args) => String(args[0])).filter((l) => l.startsWith(`{"event":"${event}"`)).map((l) => JSON.parse(l));

afterEach(() => jest.restoreAllMocks());

describe('CloudWatchCallMeter', () => {
  it('a line by region: attempts, GetMetricData requests and metrics, GetMetricStatistics, other attempts; rows by region', async () => {
    const log = jest.spyOn(console, 'log').mockImplementation(() => {});
    const meter = new CloudWatchCallMeter('cloudwatch_sweep_calls', { organization_id: 'org-1', connection_id: ACCOUNT.id, range: '1h', force_refresh: false });
    await metered(meter, async () => {
      expect(currentCallMeter()).toBe(meter);
      currentCallMeter()!.setScope('us-east-1', { home: 3, other: 2 });
      currentAttemptSink()!.record('us-east-1', 'cloudWatch', attempt(1, 0, 5));
      currentAttemptSink()!.record('eu-west-1', 'cloudWatch', attempt(0, 1));
      currentAttemptSink()!.record('eu-west-1', 'ec2', attempt());
      return {};
    });
    const [line] = lines(log, 'cloudwatch_sweep_calls');
    expect(line).toMatchObject({
      v: 1, organization_id: 'org-1', connection_id: ACCOUNT.id, home_region: 'us-east-1', outcome: 'ok', sdk_attempts: 3,
      rows_by_region: { home: 3, other: 2 },
      by_region: {
        'us-east-1': { sdk_attempts: 1, get_metric_data_requests: 1, get_metric_data_metrics: 5, get_metric_statistics_requests: 0, other_attempts: 0 },
        'eu-west-1': { sdk_attempts: 2, get_metric_data_requests: 0, get_metric_data_metrics: 0, get_metric_statistics_requests: 1, other_attempts: 1 },
      },
    });
    expect(JSON.stringify(line)).not.toContain(ACCOUNT.account_id);
    expect(currentCallMeter()).toBeUndefined();
  });

  it('not connected (null) and a failure each log their outcome; the failure is rethrown unchanged', async () => {
    const log = jest.spyOn(console, 'log').mockImplementation(() => {});
    await metered(new CloudWatchCallMeter('slo_check_calls', { organization_id: 'org-1', connection_id: null, slos: 1 }), async () => null);
    const failure = new Error('placeholder failure');
    await expect(metered(new CloudWatchCallMeter('slo_check_calls', { organization_id: 'org-1', connection_id: null, slos: 2 }), async () => { throw failure; })).rejects.toBe(failure);
    expect(lines(log, 'slo_check_calls').map((l) => [l.slos, l.outcome])).toEqual([[1, 'not_connected'], [2, 'error']]);
  });

  it('two sweeps at once: each counts only its own attempts', async () => {
    jest.spyOn(console, 'log').mockImplementation(() => {});
    const a = new CloudWatchCallMeter('cloudwatch_sweep_calls', { organization_id: 'a', connection_id: null });
    const b = new CloudWatchCallMeter('cloudwatch_sweep_calls', { organization_id: 'b', connection_id: null });
    const tick = () => new Promise((r) => setTimeout(r, 1));
    await Promise.all([
      metered(a, async () => { for (let i = 0; i < 3; i++) { await tick(); currentAttemptSink()!.record('us-east-1', 'cloudWatch', attempt()); } return {}; }),
      metered(b, async () => { for (let i = 0; i < 5; i++) { await tick(); currentAttemptSink()!.record('eu-west-1', 'cloudWatch', attempt()); } return {}; }),
    ]);
    expect([a.sink.total.attempts, b.sink.total.attempts]).toEqual([3, 5]);
    expect(Object.keys(a.sink.byRegion())).toEqual(['us-east-1']);
  });
});

describe('getMetrics: one line per sweep actually run', () => {
  // PR-5a (FD-8): the sweep line's additive `gate` key names the gate the sweep ran under.
  it.each([
    ['effectively ON', { effective: true, platform: 'on', workspace: 'on', account: 'inherit' } as const, 'eks_only'],
    ['effectively OFF', { effective: false, platform: 'off', workspace: 'on', account: 'inherit' } as const, 'home_only'],
  ])('%s: a computed sweep logs one line (gate %s); the cached answer after it logs none; computeMetrics gets the setting', async (_state, setting, gate) => {
    jest.spyOn(multiRegionSwitch, 'resolveMultiRegionDiscovery').mockResolvedValue(setting);
    jest.spyOn(accountsRepository, 'findEligibleAwsAccount').mockResolvedValue(ACCOUNT);
    const log = jest.spyOn(console, 'log').mockImplementation(() => {});
    const service = new CloudWatchService();
    const compute = jest.spyOn(CloudWatchService.prototype as any, 'computeMetrics').mockImplementation(async () => {
      currentAttemptSink()!.record('us-east-1', 'cloudWatch', attempt(1, 0, 4));
      return { services: [] };
    });
    await service.getMetrics('org-1', '1h');
    await service.getMetrics('org-1', '1h');
    expect(compute).toHaveBeenCalledTimes(1);
    expect(compute).toHaveBeenCalledWith('org-1', '1h', setting);
    const sweeps = lines(log, 'cloudwatch_sweep_calls');
    expect(sweeps).toHaveLength(1);
    expect(sweeps[0]).toMatchObject({ connection_id: ACCOUNT.id, range: '1h', force_refresh: false, gate, sdk_attempts: 1, outcome: 'ok' });
  });
});
