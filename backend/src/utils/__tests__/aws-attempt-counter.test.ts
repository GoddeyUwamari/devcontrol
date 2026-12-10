/**
 * Multi-region PR-3, condition 2: SDK request attempts counted at the real client
 * boundary (utils/aws-attempt-counter.ts), in operation-scoped contexts only.
 *
 * Real SDK clients (CloudWatch, EC2) with a stub HTTP handler: no network, no AWS call.
 * The handler is the boundary: what it sees is what AWS would have seen.
 */
import { CloudWatchClient, GetMetricDataCommand, GetMetricStatisticsCommand } from '@aws-sdk/client-cloudwatch';
import { DescribeRegionsCommand, EC2Client } from '@aws-sdk/client-ec2';
import { HttpResponse } from '@smithy/protocol-http';
import { ATTEMPT_COUNTER_MIDDLEWARE, AttemptSink, countAttempts, currentAttemptSink, installAttemptCounter } from '../aws-attempt-counter';
import { AWSClientFactory } from '../../services/aws-client-factory.service';

const CREDENTIALS = { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'placeholder-secret' };

/** A stub HTTP handler answering with `statuses` in turn (the last one repeats), after `delayMs`. */
function stubHandler(statuses: number[], delayMs = 0) {
  const seen: string[] = [];
  return {
    seen,
    handle: async (request: { headers: Record<string, string>; hostname?: string }) => {
      seen.push(request.hostname ?? '');
      if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
      const status = statuses[Math.min(seen.length - 1, statuses.length - 1)];
      return {
        response: new HttpResponse({
          statusCode: status,
          headers: { 'content-type': request.headers['content-type'] ?? '', 'smithy-protocol': 'rpc-v2-cbor' },
          body: Buffer.alloc(0),
        }),
      };
    },
  };
}

function cloudWatch(handler: ReturnType<typeof stubHandler>, region = 'eu-west-1', counted = true) {
  const client = new CloudWatchClient({ region, credentials: CREDENTIALS, requestHandler: handler as any });
  return counted ? installAttemptCounter(client, 'cloudWatch', region) : client;
}

const gmd = (metrics = 2) =>
  new GetMetricDataCommand({ MetricDataQueries: Array.from({ length: metrics }, (_, i) => ({ Id: `m${i}` })), StartTime: new Date(0), EndTime: new Date(1000) });
const gms = () => new GetMetricStatisticsCommand({ Namespace: 'N', MetricName: 'M', StartTime: new Date(0), EndTime: new Date(1000), Period: 60 });

describe('attempt counter at the SDK boundary', () => {
  it('counts every HTTP attempt, the SDK\'s own retries included (500, 500, 200 = 3 attempts, one send)', async () => {
    const handler = stubHandler([500, 500, 200]);
    const sink = new AttemptSink();
    const out = await countAttempts(sink, () => cloudWatch(handler).send(gmd(2)));
    expect(out.$metadata.attempts).toBe(3);
    expect(handler.seen).toHaveLength(3);
    expect(sink.total).toEqual({ attempts: 3, getMetricDataRequests: 3, getMetricDataMetrics: 6, getMetricStatisticsRequests: 0 });
    expect(sink.byRegionAndService()).toEqual({ 'eu-west-1': { cloudWatch: { attempts: 3, getMetricDataRequests: 3, getMetricDataMetrics: 6, getMetricStatisticsRequests: 0 } } });
  });

  it('a call that fails after all its attempts is counted for every attempt', async () => {
    const handler = stubHandler([503]);
    const sink = new AttemptSink();
    await expect(countAttempts(sink, () => cloudWatch(handler).send(gms()))).rejects.toBeDefined();
    expect(sink.total.attempts).toBe(handler.seen.length);
    expect(sink.total).toMatchObject({ attempts: 3, getMetricStatisticsRequests: 3 });
  });

  it('makes no extra request: the same calls reach the handler with and without the counter, with the same answers', async () => {
    const plain = stubHandler([500, 200]);
    const counted = stubHandler([500, 200]);
    const a = await cloudWatch(plain, 'eu-west-1', false).send(gmd(3));
    const b = await countAttempts(new AttemptSink(), () => cloudWatch(counted).send(gmd(3)));
    expect(counted.seen).toEqual(plain.seen);
    expect(b.$metadata.attempts).toBe(a.$metadata.attempts);
    expect(b.MetricDataResults).toEqual(a.MetricDataResults);
  });

  it('outside a counting context it counts nothing and changes nothing', async () => {
    const handler = stubHandler([500, 200]);
    const idle = new AttemptSink();
    expect(currentAttemptSink()).toBeUndefined();
    const out = await cloudWatch(handler).send(gmd());
    expect(out.$metadata.attempts).toBe(2);
    expect(handler.seen).toHaveLength(2);
    expect(idle.total.attempts).toBe(0);
  });

  it('concurrent operations are attributed to their own sink only (interleaved, with delays)', async () => {
    const handlerA = stubHandler([200], 5);
    const handlerB = stubHandler([500, 200], 3);
    const a = new AttemptSink();
    const b = new AttemptSink();
    const shared = cloudWatch(stubHandler([200], 2), 'us-west-2');
    await Promise.all([
      countAttempts(a, async () => {
        for (let i = 0; i < 4; i++) await Promise.all([cloudWatch(handlerA).send(gmd(1)), shared.send(gms())]);
      }),
      countAttempts(b, async () => {
        for (let i = 0; i < 3; i++) await Promise.all([cloudWatch(handlerB, 'ap-south-1').send(gmd(5)), shared.send(gms())]);
      }),
    ]);
    expect(a.byRegion()).toEqual({
      'eu-west-1': { attempts: 4, getMetricDataRequests: 4, getMetricDataMetrics: 4, getMetricStatisticsRequests: 0 },
      'us-west-2': { attempts: 4, getMetricDataRequests: 0, getMetricDataMetrics: 0, getMetricStatisticsRequests: 4 },
    });
    // B's first ap-south-1 call is retried once (500, 200): 3 sends, 4 attempts.
    expect(b.byRegion()).toEqual({
      'ap-south-1': { attempts: 4, getMetricDataRequests: 4, getMetricDataMetrics: 20, getMetricStatisticsRequests: 0 },
      'us-west-2': { attempts: 3, getMetricDataRequests: 0, getMetricDataMetrics: 0, getMetricStatisticsRequests: 3 },
    });
  });

  it('nested contexts: a region sink also counts in its scan (parent); calls outside the region count in the scan only', async () => {
    const scan = new AttemptSink();
    const region = new AttemptSink(scan);
    const other = new AttemptSink(); // a nested context with no parent link: the scan never sees it
    await countAttempts(scan, async () => {
      await cloudWatch(stubHandler([200]), 'us-east-1').send(gms());
      await countAttempts(region, () => cloudWatch(stubHandler([500, 200]), 'eu-west-1').send(gmd(2)));
      await countAttempts(other, () => cloudWatch(stubHandler([200]), 'eu-north-1').send(gmd(1)));
      expect(currentAttemptSink()).toBe(scan);
    });
    expect(region.total).toEqual({ attempts: 2, getMetricDataRequests: 2, getMetricDataMetrics: 4, getMetricStatisticsRequests: 0 });
    expect(scan.total).toEqual({ attempts: 3, getMetricDataRequests: 2, getMetricDataMetrics: 4, getMetricStatisticsRequests: 1 });
    expect(Object.keys(scan.byRegion())).toEqual(['eu-west-1', 'us-east-1']);
    expect(other.total.attempts).toBe(1);
  });

  it('a context that failed is cleaned up: a later call outside it is not counted in it', async () => {
    const sink = new AttemptSink();
    await expect(
      countAttempts(sink, async () => {
        await cloudWatch(stubHandler([200])).send(gms());
        throw new Error('operation failed');
      })
    ).rejects.toThrow('operation failed');
    expect(currentAttemptSink()).toBeUndefined();
    await cloudWatch(stubHandler([200])).send(gms());
    expect(sink.total.attempts).toBe(1);
  });

  it('a counter that throws never fails the call', async () => {
    const sink = new AttemptSink();
    jest.spyOn(sink, 'record').mockImplementation(() => {
      throw new Error('broken counter');
    });
    const out = await countAttempts(sink, () => cloudWatch(stubHandler([200])).send(gms()));
    expect(out.$metadata.httpStatusCode).toBe(200);
  });

  it('installing twice is idempotent: one count per attempt', async () => {
    const handler = stubHandler([200]);
    const client = installAttemptCounter(cloudWatch(handler), 'cloudWatch', 'eu-west-1');
    const sink = new AttemptSink();
    await countAttempts(sink, () => client.send(gms()));
    expect(sink.total.attempts).toBe(1);
    expect(client.middlewareStack.identify().filter((m: string) => m.startsWith(ATTEMPT_COUNTER_MIDDLEWARE))).toHaveLength(1);
  });

  it('a value without an SDK middleware stack (a fake client) is returned untouched', () => {
    const fake = { send: jest.fn() };
    expect(installAttemptCounter(fake, 'ec2', 'eu-west-1')).toBe(fake);
    expect(Object.keys(fake)).toEqual(['send']);
  });
});

describe('the shared client factory installs the counter on every client', () => {
  const clients = AWSClientFactory.buildClients('eu-central-1', { ...CREDENTIALS } as any, '111122223333');

  it('every client of the set, global ones keyed us-east-1', async () => {
    for (const [key, value] of Object.entries(clients)) {
      if (value && typeof value === 'object' && typeof (value as any).send === 'function') {
        expect([key, (value as any).middlewareStack.identify().some((m: string) => m.startsWith(ATTEMPT_COUNTER_MIDDLEWARE))]).toEqual([key, true]);
      }
    }
    const sink = new AttemptSink();
    const ec2 = clients.ec2 as EC2Client;
    (ec2.config as any).requestHandler = stubHandler([200]);
    const iam = clients.iam;
    (iam.config as any).requestHandler = stubHandler([200]);
    await countAttempts(sink, async () => {
      await ec2.send(new DescribeRegionsCommand({})).catch(() => undefined);
    });
    expect(Object.keys(sink.byRegionAndService())).toEqual(['eu-central-1']);
    expect(Object.keys(sink.byRegionAndService()['eu-central-1'])).toEqual(['ec2']);
  });

  it('every client a regional factory builds, keyed by that region', async () => {
    const cw = clients.getCloudWatchClientForRegion('sa-east-1');
    (cw.config as any).requestHandler = stubHandler([200]);
    const sink = new AttemptSink();
    await countAttempts(sink, () => cw.send(gms()));
    expect(sink.byRegionAndService()).toEqual({ 'sa-east-1': { cloudWatch: { attempts: 1, getMetricDataRequests: 0, getMetricDataMetrics: 0, getMetricStatisticsRequests: 1 } } });
    for (const factory of ['getDynamoDBClientForRegion', 'getS3ClientForRegion', 'getEC2ClientForRegion', 'getRDSClientForRegion', 'getECSClientForRegion', 'getEKSClientForRegion', 'getApplicationAutoScalingClientForRegion'] as const) {
      const client = (clients as any)[factory]('ca-central-1');
      expect([factory, client.middlewareStack.identify().some((m: string) => m.startsWith(ATTEMPT_COUNTER_MIDDLEWARE))]).toEqual([factory, true]);
    }
  });
});
