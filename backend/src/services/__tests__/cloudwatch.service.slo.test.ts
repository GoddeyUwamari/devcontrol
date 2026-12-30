/**
 * Coverage for CloudWatchService.evaluateResourceForSlo — the SLO 3A entry point into
 * the same evaluateResource() engine getMetrics() uses. Same testing shape as
 * cloudwatch.service.eks.test.ts: AWS SDK client `.send` is mocked directly (no live
 * credentials), real local Postgres for the aws_resources inventory row (the actual
 * organization-scoping boundary), and AWSClientFactory.createClients is spied on so no
 * real AWS SDK client construction / STS AssumeRole happens in this suite.
 */

import { Pool } from 'pg';
import { CloudWatchClient } from '@aws-sdk/client-cloudwatch';
import { CloudWatchService } from '../cloudwatch.service';
import { SloService, type SloDefinition } from '../slo.service';
import { AWSClientFactory } from '../aws-client-factory.service';
import { PlatformAwsCredentialsUnavailableError } from '../platform-sts';
import { pool as appPool } from '../../config/database';
import * as multiRegionSwitch from '../../repositories/multi-region-switch.repository';
import { evaluateSlo } from '../slo-evaluation';
import { NOT_BROKEN, assumeRoleFailure, noAccountError } from '../../__tests__/helpers/aws-connection-errors';

// Multi-region PR-5b: the effective setting, explicit (FD-3 reads it only for a resource outside the home region).
const MULTI_REGION_ON = { effective: true, platform: 'on', workspace: 'on', account: 'inherit' } as const;
const MULTI_REGION_OFF = { effective: false, platform: 'on', workspace: 'no_row', account: 'inherit' } as const;

function dbConfig() {
  return {
    host: process.env.DB_HOST || 'localhost',
    port: parseInt(process.env.DB_PORT || '5432'),
    database: process.env.DB_NAME || 'platform_portal',
    user: process.env.DB_USER || 'postgres',
    password: process.env.DB_PASSWORD || 'postgres',
  };
}

function withMockedSend<T extends { send: (...args: any[]) => any }>(client: T, send: jest.Mock): T {
  (client as any).send = send;
  return client;
}

function datapoint(field: 'Average' | 'Sum', value: number) {
  return { Datapoints: [{ [field]: value, Timestamp: new Date() }] };
}

function emptyDatapoints() {
  return { Datapoints: [] };
}

describe('CloudWatchService.evaluateResourceForSlo', () => {
  const service = new CloudWatchService();
  const pool = new Pool(dbConfig());

  let orgId: string;
  const createdOrgIds: string[] = [];

  async function insertResource(overrides: { resource_id: string; resource_type: string; resource_arn: string; status?: string; region?: string }) {
    await pool.query(
      `INSERT INTO aws_resources (organization_id, resource_arn, resource_id, resource_name, resource_type, region, status)
       VALUES ($1, $2, $3, $3, $4, $6, $5)`,
      [orgId, overrides.resource_arn, overrides.resource_id, overrides.resource_type, overrides.status ?? 'active', overrides.region ?? 'us-east-1']
    );
  }

  beforeAll(async () => {
    const { rows } = await pool.query(
      `INSERT INTO organizations (name, slug, display_name) VALUES ($1, $1, $1) RETURNING id`,
      [`slo-cloudwatch-test-${Date.now()}`]
    );
    orgId = rows[0].id;
    createdOrgIds.push(orgId);
  });

  afterEach(async () => {
    await pool.query(`DELETE FROM aws_resources WHERE organization_id = $1`, [orgId]);
    jest.restoreAllMocks();
  });

  afterAll(async () => {
    await pool.query(`DELETE FROM organizations WHERE id = ANY($1)`, [createdOrgIds]);
    await pool.end();
    await appPool.end();
  }, 15000);

  it('(1b) no AWS account at all also returns null (aws_not_connected)', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.spyOn(AWSClientFactory, 'createClients').mockRejectedValue(noAccountError(orgId));

    expect(await service.evaluateResourceForSlo(orgId, 'ec2', 'i-anything', '24h')).toBeNull();
  });

  // PR-P2b: the organization has a connection, so "not connected" is false whatever stopped its role.
  it.each([['a broken connection', 'connection_failed', { name: 'AccessDenied' }] as const, ...NOT_BROKEN])(
    '(1d) %s: the existing check_failed, never null (aws_not_connected), never a value', async (_label, _code, fields) => {
      jest.spyOn(console, 'error').mockImplementation(() => {});
      jest.spyOn(AWSClientFactory, 'createClients').mockRejectedValue(assumeRoleFailure(fields, orgId));

      const observation = await service.evaluateResourceForSlo(orgId, 'ec2', 'i-anything', '24h');
      expect(observation).toEqual({ resourceExists: true, monitored: false, uptime: null, avgLatencyMs: null, errorRatePercent: null, connectionNotUsed: true });
      for (const sli of ['ec2_availability', 'alb_error_rate'] as const) {
        expect(evaluateSlo(sli, 99.9, true, observation)).toMatchObject({ status: 'check_failed', observedValue: null });
      }
    });

  it('(1c) the platform identity unavailable propagates as an error -- never null, which would read as "AWS not connected"', async () => {
    const unavailable = new PlatformAwsCredentialsUnavailableError(new Error('Could not load credentials from any providers'));
    jest.spyOn(AWSClientFactory, 'createClients').mockRejectedValue(unavailable);

    await expect(service.evaluateResourceForSlo(orgId, 'ec2', 'i-anything', '24h')).rejects.toBe(unavailable);
  });

  it('(1) AWS not connected returns null, never a fabricated observation', async () => {
    jest.spyOn(AWSClientFactory, 'createClients').mockResolvedValue({ enabled: false } as any);

    const result = await service.evaluateResourceForSlo(orgId, 'ec2', 'i-anything', '24h');
    expect(result).toBeNull();
  });

  it('(2) a resource_id not in this org\'s inventory yields resourceExists:false, not a crash', async () => {
    const mockClient = withMockedSend(new CloudWatchClient({ region: 'us-east-1' }), jest.fn());
    jest.spyOn(AWSClientFactory, 'createClients').mockResolvedValue({ enabled: true, cloudWatch: mockClient, region: 'us-east-1' } as any);

    const result = await service.evaluateResourceForSlo(orgId, 'ec2', 'i-does-not-exist', '24h');
    expect(result).toEqual({ resourceExists: false, monitored: false, uptime: null, avgLatencyMs: null, errorRatePercent: null });
    expect(mockClient.send).not.toHaveBeenCalled();
  });

  it('(3) EC2 availability: real inventory row + healthy StatusCheckFailed telemetry', async () => {
    await insertResource({ resource_id: 'i-slo-1', resource_type: 'ec2', resource_arn: 'arn:aws:ec2:us-east-1:*:instance/i-slo-1' });
    const send = jest.fn()
      .mockResolvedValueOnce(datapoint('Average', 0)) // statusCheckFailed
      .mockResolvedValueOnce(datapoint('Average', 12)); // cpu
    const mockClient = withMockedSend(new CloudWatchClient({ region: 'us-east-1' }), send);
    jest.spyOn(AWSClientFactory, 'createClients').mockResolvedValue({ enabled: true, cloudWatch: mockClient, region: 'us-east-1' } as any);

    const result = await service.evaluateResourceForSlo(orgId, 'ec2', 'i-slo-1', '7d');

    expect(result).toEqual({ resourceExists: true, monitored: true, uptime: 100, avgLatencyMs: null, errorRatePercent: null, region: 'us-east-1', homeRegion: 'us-east-1', queryOutcomes: { statusCheckFailed: 'complete', cpu: 'complete' } });
  });

  it('(4) EC2 with no CloudWatch datapoints yields monitored:false, not 0% uptime', async () => {
    await insertResource({ resource_id: 'i-slo-2', resource_type: 'ec2', resource_arn: 'arn:aws:ec2:us-east-1:*:instance/i-slo-2' });
    const send = jest.fn().mockResolvedValue(emptyDatapoints());
    const mockClient = withMockedSend(new CloudWatchClient({ region: 'us-east-1' }), send);
    jest.spyOn(AWSClientFactory, 'createClients').mockResolvedValue({ enabled: true, cloudWatch: mockClient, region: 'us-east-1' } as any);

    const result = await service.evaluateResourceForSlo(orgId, 'ec2', 'i-slo-2', '24h');

    expect(result?.monitored).toBe(false);
    expect(result?.uptime).toBeNull();
  });

  it('(5) ALB latency + error rate observed together from one evaluation', async () => {
    await insertResource({ resource_id: 'alb-slo-1', resource_type: 'load-balancer', resource_arn: 'arn:aws:elasticloadbalancing:us-east-1:*:loadbalancer/app/alb-slo-1/abc123', status: 'active' });
    const send = jest.fn()
      .mockResolvedValueOnce(datapoint('Average', 0.25)) // latencySec -> 250ms
      .mockResolvedValueOnce(datapoint('Sum', 1000)) // requestSum
      .mockResolvedValueOnce(datapoint('Sum', 10)) // errorSum -> 1% error rate
      .mockResolvedValueOnce(datapoint('Average', 0.2)); // previousLatencySec
    const mockClient = withMockedSend(new CloudWatchClient({ region: 'us-east-1' }), send);
    jest.spyOn(AWSClientFactory, 'createClients').mockResolvedValue({ enabled: true, cloudWatch: mockClient, region: 'us-east-1' } as any);

    const result = await service.evaluateResourceForSlo(orgId, 'load-balancer', 'alb-slo-1', '24h');

    expect(result).toEqual({ resourceExists: true, monitored: true, uptime: null, avgLatencyMs: 250, errorRatePercent: 1, region: 'us-east-1', homeRegion: 'us-east-1', queryOutcomes: { latencySec: 'complete', requestSum: 'complete', errorSum: 'complete', previousLatencySec: 'complete' } });
  });

  it('(6) Lambda error rate observed independently of ALB error rate', async () => {
    await insertResource({ resource_id: 'my-fn', resource_type: 'lambda', resource_arn: 'arn:aws:lambda:us-east-1:*:function:my-fn' });
    const send = jest.fn()
      .mockResolvedValueOnce(datapoint('Sum', 200)) // invocations
      .mockResolvedValueOnce(datapoint('Sum', 4)) // errors -> 2% error rate
      .mockResolvedValueOnce(datapoint('Average', 150)); // duration
    const mockClient = withMockedSend(new CloudWatchClient({ region: 'us-east-1' }), send);
    jest.spyOn(AWSClientFactory, 'createClients').mockResolvedValue({ enabled: true, cloudWatch: mockClient, region: 'us-east-1' } as any);

    const result = await service.evaluateResourceForSlo(orgId, 'lambda', 'my-fn', '7d');

    // avgLatencyMs is populated too (Lambda's capability also reports duration as its
    // responseTimeMs) -- only errorRatePercent is relevant to the lambda_error_rate SLI,
    // proving it's computed independently of ALB's error rate in test (5) above.
    expect(result).toEqual({ resourceExists: true, monitored: true, uptime: null, avgLatencyMs: 150, errorRatePercent: 2, region: 'us-east-1', homeRegion: 'us-east-1', queryOutcomes: { invocations: 'complete', errors: 'complete', duration: 'complete' } });
  });

  it('(7) a terminated resource is treated as not-in-inventory, same as getMetrics()\'s convention', async () => {
    await insertResource({ resource_id: 'i-gone', resource_type: 'ec2', resource_arn: 'arn:aws:ec2:us-east-1:*:instance/i-gone', status: 'terminated' });
    const mockClient = withMockedSend(new CloudWatchClient({ region: 'us-east-1' }), jest.fn());
    jest.spyOn(AWSClientFactory, 'createClients').mockResolvedValue({ enabled: true, cloudWatch: mockClient, region: 'us-east-1' } as any);

    const result = await service.evaluateResourceForSlo(orgId, 'ec2', 'i-gone', '24h');

    expect(result?.resourceExists).toBe(false);
  });

  it('(8) a resource belonging to a different organization is never observed — cross-tenant isolation', async () => {
    const { rows } = await pool.query(
      `INSERT INTO organizations (name, slug, display_name) VALUES ($1, $1, $1) RETURNING id`,
      [`slo-cloudwatch-other-org-${Date.now()}`]
    );
    const otherOrgId = rows[0].id;
    createdOrgIds.push(otherOrgId);
    await pool.query(
      `INSERT INTO aws_resources (organization_id, resource_arn, resource_id, resource_name, resource_type, region, status)
       VALUES ($1, $2, $3, $3, 'ec2', 'us-east-1', 'active')`,
      [otherOrgId, 'arn:aws:ec2:us-east-1:*:instance/i-other-org', 'i-other-org']
    );
    const mockClient = withMockedSend(new CloudWatchClient({ region: 'us-east-1' }), jest.fn());
    jest.spyOn(AWSClientFactory, 'createClients').mockResolvedValue({ enabled: true, cloudWatch: mockClient, region: 'us-east-1' } as any);

    // Requesting orgId (not otherOrgId) must not see the other org's resource.
    const result = await service.evaluateResourceForSlo(orgId, 'ec2', 'i-other-org', '24h');

    expect(result?.resourceExists).toBe(false);
    await pool.query(`DELETE FROM aws_resources WHERE organization_id = $1`, [otherOrgId]);
  });

  // ── PR-5a fix round 1, review M-2 (X12): the region a read was ACTUALLY made in, never a constant ──
  describe('(FD-C) the read region reported is the resource\'s own, from the client that read it', () => {
    const HOME = 'us-east-1';
    const EU = 'eu-west-1';
    /** Home and eu-west-1 CloudWatch clients, each answering a healthy EC2, with the factory recorded. */
    function regionalClientsDouble() {
      // PR-5b (FD-3): an SLO outside the home region is read only while multi-region is effectively ON.
      jest.spyOn(multiRegionSwitch, 'resolveMultiRegionDiscovery').mockResolvedValue(MULTI_REGION_ON);
      const homeSend = jest.fn().mockResolvedValue(datapoint('Average', 0));
      const euSend = jest.fn().mockResolvedValue(datapoint('Average', 0));
      const home = withMockedSend(new CloudWatchClient({ region: HOME }), homeSend);
      const eu = withMockedSend(new CloudWatchClient({ region: EU }), euSend);
      const factory = jest.fn((region: string) => {
        if (region !== EU) throw new Error(`unexpected region ${region}`);
        return eu;
      });
      jest.spyOn(AWSClientFactory, 'createClients').mockResolvedValue({ enabled: true, cloudWatch: home, region: HOME, getCloudWatchClientForRegion: factory } as any);
      return { homeSend, euSend, factory };
    }
    const definition = (id: string, resourceId: string): SloDefinition => ({
      id, organizationId: orgId, name: id, resourceType: 'ec2', resourceId, sli: 'ec2_availability', targetValue: 99, evaluationWindow: '24h', enabled: true, createdAt: new Date(), updatedAt: new Date(),
    });
    /** The FD-C condition the Operational Health SLO row counts (outsideHomeSloChecks): a read made outside the home region. */
    const readOutsideHome = (e: { resourceRegion?: string | null; homeRegion?: string }) => typeof e.homeRegion === 'string' && !!e.resourceRegion && e.resourceRegion !== e.homeRegion;

    it('(9) an eu-west-1 resource: read through the eu-west-1 client and reported as region eu-west-1, home us-east-1', async () => {
      await insertResource({ resource_id: 'i-slo-eu', resource_type: 'ec2', resource_arn: 'arn:aws:ec2:eu-west-1:*:instance/i-slo-eu', region: EU });
      const { homeSend, euSend, factory } = regionalClientsDouble();

      const result = await service.evaluateResourceForSlo(orgId, 'ec2', 'i-slo-eu', '24h');

      expect(result).toEqual({ resourceExists: true, monitored: true, uptime: 100, avgLatencyMs: null, errorRatePercent: null, region: EU, homeRegion: HOME, queryOutcomes: { statusCheckFailed: 'complete', cpu: 'complete' } });
      expect(factory).toHaveBeenCalledWith(EU);
      expect(euSend).toHaveBeenCalled();
      expect(homeSend).not.toHaveBeenCalled();
    });

    it('(10) through the SLO service: the eu-west-1 SLO makes the FD-C disclosure appear; the home one and the missing one do not', async () => {
      await insertResource({ resource_id: 'i-slo-eu', resource_type: 'ec2', resource_arn: 'arn:aws:ec2:eu-west-1:*:instance/i-slo-eu', region: EU });
      await insertResource({ resource_id: 'i-slo-home', resource_type: 'ec2', resource_arn: 'arn:aws:ec2:us-east-1:*:instance/i-slo-home' });
      regionalClientsDouble();
      const slos = new SloService(pool, service);
      jest.spyOn(slos, 'listSlos').mockResolvedValue([definition('eu', 'i-slo-eu'), definition('home', 'i-slo-home'), definition('gone', 'i-slo-gone')]);

      const evaluations = Object.fromEntries((await slos.evaluateAllSlos(orgId)).map((r) => [r.definition.id, r.evaluation]));

      expect(evaluations.eu).toMatchObject({ status: 'healthy', resourceRegion: EU, homeRegion: HOME });
      expect(evaluations.home).toMatchObject({ status: 'healthy', resourceRegion: HOME, homeRegion: HOME });
      // No read made: no region claimed at all.
      expect(evaluations.gone).not.toHaveProperty('resourceRegion');
      expect(evaluations.gone).not.toHaveProperty('homeRegion');
      expect(Object.entries(evaluations).filter(([, e]) => readOutsideHome(e)).map(([id]) => id)).toEqual(['eu']);
    });

    it('(11) home-only SLOs: every read reported in the home region, so no FD-C disclosure', async () => {
      await insertResource({ resource_id: 'i-slo-home', resource_type: 'ec2', resource_arn: 'arn:aws:ec2:us-east-1:*:instance/i-slo-home' });
      const { euSend, factory } = regionalClientsDouble();
      const slos = new SloService(pool, service);
      jest.spyOn(slos, 'listSlos').mockResolvedValue([definition('home', 'i-slo-home')]);

      const [only] = await slos.evaluateAllSlos(orgId);

      expect(only.evaluation).toMatchObject({ resourceRegion: HOME, homeRegion: HOME });
      expect(readOutsideHome(only.evaluation)).toBe(false);
      expect(factory).not.toHaveBeenCalled();
      expect(euSend).not.toHaveBeenCalled();
    });
  });

  // ── Multi-region PR-5b: SLO lookup (FD-B), OFF scope (FD-3), per-query outcomes (F4, M-5) ──
  describe('(PR-5b) SLO lookup, scope and per-query outcomes', () => {
    const HOME = 'us-east-1';
    const EU = 'eu-west-1';
    const throttled = () => Object.assign(new Error('Rate exceeded'), { name: 'ThrottlingException', $metadata: { httpStatusCode: 400 } });
    const denied = () => Object.assign(new Error('not authorized'), { name: 'AccessDeniedException', $metadata: { httpStatusCode: 403 } });
    const broken = () => Object.assign(new Error('boom'), { name: 'InternalFailure', $metadata: { httpStatusCode: 500 } });

    /** A CloudWatch double answering by metric name: a number (one datapoint), 'empty', or an Error to reject with. */
    function byMetric(answers: Record<string, number | 'empty' | (() => Error)>) {
      return jest.fn(async (command: any) => {
        const answer = answers[command.input.MetricName];
        if (answer === undefined) throw new Error(`unexpected metric ${command.input.MetricName}`);
        if (typeof answer === 'function') throw answer();
        if (answer === 'empty') return emptyDatapoints();
        return { Datapoints: [{ Average: answer, Sum: answer, Timestamp: new Date() }] };
      });
    }

    function clientsDouble(homeSend: jest.Mock, euSend: jest.Mock = jest.fn()) {
      const home = withMockedSend(new CloudWatchClient({ region: HOME }), homeSend);
      const eu = withMockedSend(new CloudWatchClient({ region: EU }), euSend);
      const factory = jest.fn((region: string) => {
        if (region !== EU) throw new Error(`unexpected region ${region}`);
        return eu;
      });
      const create = jest.spyOn(AWSClientFactory, 'createClients').mockResolvedValue({ enabled: true, cloudWatch: home, region: HOME, getCloudWatchClientForRegion: factory } as any);
      return { factory, create };
    }

    const definition = (id: string, resourceType: SloDefinition['resourceType'], resourceId: string, sli: SloDefinition['sli'], targetValue = 99): SloDefinition => ({
      id, organizationId: orgId, name: id, resourceType, resourceId, sli, targetValue, evaluationWindow: '24h', enabled: true, createdAt: new Date(), updatedAt: new Date(),
    });

    async function evaluateThroughService(...defs: SloDefinition[]) {
      const slos = new SloService(pool, service);
      jest.spyOn(slos, 'listSlos').mockResolvedValue(defs);
      return Object.fromEntries((await slos.evaluateAllSlos(orgId)).map((r) => [r.definition.id, r.evaluation]));
    }

    it.each([['ON', MULTI_REGION_ON], ['OFF', MULTI_REGION_OFF]])('(P1) two Lambda functions named worker (us-east-1, eu-west-1), multi-region %s: ambiguous, no read, never LIMIT 1', async (_label, setting) => {
      jest.spyOn(multiRegionSwitch, 'resolveMultiRegionDiscovery').mockResolvedValue(setting);
      await insertResource({ resource_id: 'worker', resource_type: 'lambda', resource_arn: 'arn:aws:lambda:eu-west-1:*:function:worker', region: EU });
      await insertResource({ resource_id: 'worker', resource_type: 'lambda', resource_arn: 'arn:aws:lambda:us-east-1:*:function:worker', region: HOME });
      const homeSend = jest.fn();
      const euSend = jest.fn();
      const { factory } = clientsDouble(homeSend, euSend);

      const result = await service.evaluateResourceForSlo(orgId, 'lambda', 'worker', '24h');

      expect(result).toEqual({ resourceExists: true, monitored: false, uptime: null, avgLatencyMs: null, errorRatePercent: null, ambiguousRegions: [HOME, EU] });
      expect(homeSend).not.toHaveBeenCalled();
      expect(euSend).not.toHaveBeenCalled();
      expect(factory).not.toHaveBeenCalled();

      const evaluations = await evaluateThroughService(definition('w', 'lambda', 'worker', 'lambda_error_rate', 99));
      expect(evaluations.w).toMatchObject({ status: 'resource_ambiguous', observedValue: null, ambiguousRegions: [HOME, EU] });
      expect(evaluations.w).not.toHaveProperty('resourceRegion');
    });

    it('(P2) the same name in one region twice is still ambiguous (regions named once); a terminated or other-type namesake is not', async () => {
      await insertResource({ resource_id: 'twin', resource_type: 'lambda', resource_arn: 'arn:aws:lambda:us-east-1:*:function:twin-a' });
      await insertResource({ resource_id: 'twin', resource_type: 'lambda', resource_arn: 'arn:aws:lambda:us-east-1:*:function:twin-b' });
      await insertResource({ resource_id: 'solo', resource_type: 'lambda', resource_arn: 'arn:aws:lambda:us-east-1:*:function:solo' });
      await insertResource({ resource_id: 'solo', resource_type: 'lambda', resource_arn: 'arn:aws:lambda:eu-west-1:*:function:solo', region: EU, status: 'terminated' });
      await insertResource({ resource_id: 'solo', resource_type: 'ec2', resource_arn: 'arn:aws:ec2:eu-west-1:*:instance/solo', region: EU });
      const homeSend = byMetric({ Invocations: 100, Errors: 'empty', Duration: 'empty' });
      clientsDouble(homeSend);

      expect((await service.evaluateResourceForSlo(orgId, 'lambda', 'twin', '24h'))?.ambiguousRegions).toEqual([HOME]);
      const solo = await service.evaluateResourceForSlo(orgId, 'lambda', 'solo', '24h');
      expect(solo).not.toHaveProperty('ambiguousRegions');
      expect(solo).toMatchObject({ resourceExists: true, errorRatePercent: 0, region: HOME });
    });

    it('(P3) zero matches stays resource_not_found, distinct from ambiguous', async () => {
      clientsDouble(jest.fn());
      const evaluations = await evaluateThroughService(definition('none', 'lambda', 'nothing-here', 'lambda_error_rate', 99));
      expect(evaluations.none).toMatchObject({ status: 'resource_not_found' });
    });

    it('(P4) OFF: one eu-west-1 instance is not checked (no read in any region) and names both regions', async () => {
      const resolve = jest.spyOn(multiRegionSwitch, 'resolveMultiRegionDiscovery').mockResolvedValue(MULTI_REGION_OFF);
      await insertResource({ resource_id: 'i-slo-eu-off', resource_type: 'ec2', resource_arn: 'arn:aws:ec2:eu-west-1:*:instance/i-slo-eu-off', region: EU });
      const homeSend = jest.fn();
      const euSend = jest.fn();
      const { factory } = clientsDouble(homeSend, euSend);

      const result = await service.evaluateResourceForSlo(orgId, 'ec2', 'i-slo-eu-off', '24h');

      expect(result).toEqual({ resourceExists: true, monitored: false, uptime: null, avgLatencyMs: null, errorRatePercent: null, notCheckedOutsideRegion: true, region: EU, homeRegion: HOME });
      expect(resolve).toHaveBeenCalledWith(expect.anything(), orgId, 'workspace_default', expect.objectContaining({ logLabel: expect.any(String) }));
      expect(homeSend).not.toHaveBeenCalled();
      expect(euSend).not.toHaveBeenCalled();
      expect(factory).not.toHaveBeenCalled();

      const evaluations = await evaluateThroughService(definition('eu', 'ec2', 'i-slo-eu-off', 'ec2_availability'));
      expect(evaluations.eu).toMatchObject({ status: 'not_checked_outside_region', observedValue: null, resourceRegion: EU, homeRegion: HOME });
    });

    it('(P5) ON and OFF target the same resource: ON reads it in its own region, OFF reads nothing, neither reads the home region', async () => {
      await insertResource({ resource_id: 'i-slo-eu-both', resource_type: 'ec2', resource_arn: 'arn:aws:ec2:eu-west-1:*:instance/i-slo-eu-both', region: EU });
      const outcomes: Record<string, unknown> = {};
      for (const [label, setting] of [['ON', MULTI_REGION_ON], ['OFF', MULTI_REGION_OFF]] as const) {
        jest.spyOn(multiRegionSwitch, 'resolveMultiRegionDiscovery').mockResolvedValue(setting);
        const homeSend = jest.fn();
        const euSend = byMetric({ StatusCheckFailed: 0, CPUUtilization: 5 });
        const { factory } = clientsDouble(homeSend, euSend);
        const result = await service.evaluateResourceForSlo(orgId, 'ec2', 'i-slo-eu-both', '24h');
        outcomes[label] = { region: result?.region, read: euSend.mock.calls.length > 0, factory: factory.mock.calls.map((c) => c[0]) };
        expect(homeSend).not.toHaveBeenCalled();
        jest.restoreAllMocks();
      }
      expect(outcomes).toEqual({ ON: { region: EU, read: true, factory: [EU] }, OFF: { region: EU, read: false, factory: [] } });
    });

    it('(P6) a home-region SLO never reads the setting', async () => {
      const resolve = jest.spyOn(multiRegionSwitch, 'resolveMultiRegionDiscovery').mockResolvedValue(MULTI_REGION_OFF);
      await insertResource({ resource_id: 'i-slo-home-only', resource_type: 'ec2', resource_arn: 'arn:aws:ec2:us-east-1:*:instance/i-slo-home-only' });
      clientsDouble(byMetric({ StatusCheckFailed: 0, CPUUtilization: 5 }));
      expect(await service.evaluateResourceForSlo(orgId, 'ec2', 'i-slo-home-only', '24h')).toMatchObject({ uptime: 100, region: HOME });
      expect(resolve).not.toHaveBeenCalled();
    });

    it('(P7) Lambda Errors throttled: no error rate (never 0), check_failed, never Healthy', async () => {
      await insertResource({ resource_id: 'fn-throttled', resource_type: 'lambda', resource_arn: 'arn:aws:lambda:us-east-1:*:function:fn-throttled' });
      clientsDouble(byMetric({ Invocations: 1240, Errors: throttled, Duration: 85 }));

      const result = await service.evaluateResourceForSlo(orgId, 'lambda', 'fn-throttled', '24h');
      expect(result).toMatchObject({ errorRatePercent: null, avgLatencyMs: 85, queryOutcomes: { invocations: 'complete', errors: 'throttled', duration: 'complete' } });

      const evaluations = await evaluateThroughService(definition('fn', 'lambda', 'fn-throttled', 'lambda_error_rate', 99));
      expect(evaluations.fn).toMatchObject({ status: 'check_failed', observedValue: null, errorBudget: { applicable: false } });
    });

    it('(P8) ALB latency denied: the error-rate SLO still evaluates (unrelated failure), the latency SLO is check_failed', async () => {
      await insertResource({ resource_id: 'alb-mixed', resource_type: 'load-balancer', resource_arn: 'arn:aws:elasticloadbalancing:us-east-1:*:loadbalancer/app/alb-mixed/abc123' });
      clientsDouble(byMetric({ TargetResponseTime: denied, RequestCount: 1000, HTTPCode_Target_5XX_Count: 4 }));

      const evaluations = await evaluateThroughService(
        definition('err', 'load-balancer', 'alb-mixed', 'alb_error_rate', 99),
        definition('lat', 'load-balancer', 'alb-mixed', 'alb_latency_avg', 500),
      );
      // Success percent: 100 - 0.4.
      expect(evaluations.err).toMatchObject({ status: 'healthy', observedValue: 99.6 });
      expect(evaluations.lat).toMatchObject({ status: 'check_failed', observedValue: null });
    });

    it('(P9) ALB target 5xx failed: error rate null (never 0), error-rate SLO check_failed, latency SLO still evaluates', async () => {
      await insertResource({ resource_id: 'alb-5xx', resource_type: 'load-balancer', resource_arn: 'arn:aws:elasticloadbalancing:us-east-1:*:loadbalancer/app/alb-5xx/abc123' });
      clientsDouble(byMetric({ TargetResponseTime: 0.12, RequestCount: 90, HTTPCode_Target_5XX_Count: broken }));

      const result = await service.evaluateResourceForSlo(orgId, 'load-balancer', 'alb-5xx', '24h');
      expect(result).toMatchObject({ errorRatePercent: null, avgLatencyMs: 120 });
      const evaluations = await evaluateThroughService(
        definition('err', 'load-balancer', 'alb-5xx', 'alb_error_rate', 99),
        definition('lat', 'load-balancer', 'alb-5xx', 'alb_latency_avg', 500),
      );
      expect(evaluations.err).toMatchObject({ status: 'check_failed' });
      expect(evaluations.lat).toMatchObject({ status: 'healthy', observedValue: 120 });
    });

    it('(P10) EC2: status check answered empty is insufficient_data (not a failure); failed is check_failed; a failed CPU query never invalidates availability', async () => {
      await insertResource({ resource_id: 'i-empty', resource_type: 'ec2', resource_arn: 'arn:aws:ec2:us-east-1:*:instance/i-empty' });
      clientsDouble(byMetric({ StatusCheckFailed: 'empty', CPUUtilization: 'empty' }));
      expect((await evaluateThroughService(definition('e', 'ec2', 'i-empty', 'ec2_availability'))).e).toMatchObject({ status: 'insufficient_data' });
      jest.restoreAllMocks();

      clientsDouble(byMetric({ StatusCheckFailed: denied, CPUUtilization: 5 }));
      expect((await evaluateThroughService(definition('d', 'ec2', 'i-empty', 'ec2_availability'))).d).toMatchObject({ status: 'check_failed', observedValue: null });
      jest.restoreAllMocks();

      clientsDouble(byMetric({ StatusCheckFailed: 0, CPUUtilization: throttled }));
      expect((await evaluateThroughService(definition('c', 'ec2', 'i-empty', 'ec2_availability'))).c).toMatchObject({ status: 'healthy', observedValue: 100 });
    });

    // aws_resources.region is NOT NULL, so a resource with no recorded region is stored with region ''. (The code
    // also refuses a null region, defensively; no stored row can carry one.)
    // RC-L1: createClients is a double here. In the product the shared setup still runs first and makes its one STS
    // AssumeRole, as for every SLO check; what this pins is that no CloudWatch or resource request follows.
    it.each([['ON', MULTI_REGION_ON], ['OFF', MULTI_REGION_OFF]] as const)('(P12, review L-8) multi-region %s, no recorded region: not checked, no CloudWatch or resource request, no regional client, never the home client (shared setup unchanged)', async (_label, setting) => {
      const resolve = jest.spyOn(multiRegionSwitch, 'resolveMultiRegionDiscovery').mockResolvedValue(setting);
      await insertResource({ resource_id: 'i-slo-no-region', resource_type: 'ec2', resource_arn: 'arn:aws:ec2:us-east-1:*:instance/i-slo-no-region', region: '' });
      const homeSend = jest.fn();
      const euSend = jest.fn();
      const { factory } = clientsDouble(homeSend, euSend);

      const result = await service.evaluateResourceForSlo(orgId, 'ec2', 'i-slo-no-region', '24h');

      expect(result).toEqual({ resourceExists: true, monitored: false, uptime: null, avgLatencyMs: null, errorRatePercent: null, notCheckedRegionNotRecorded: true });
      expect(homeSend).not.toHaveBeenCalled();
      expect(euSend).not.toHaveBeenCalled();
      // No regional client is constructed for it, and the setting is never read for it.
      expect(factory).not.toHaveBeenCalled();
      expect(resolve).not.toHaveBeenCalled();

      const evaluations = await evaluateThroughService(definition('nr', 'ec2', 'i-slo-no-region', 'ec2_availability'));
      expect(evaluations.nr).toEqual({ status: 'not_checked_region_not_recorded', observedValue: null, targetValue: 99, unit: 'percent', errorBudget: expect.objectContaining({ applicable: false }) });
      expect(homeSend).not.toHaveBeenCalled();
    });

    it('(P13, review L-5) ON: a failed read outside the home region still reports where it was attempted (the card shows the region line)', async () => {
      jest.spyOn(multiRegionSwitch, 'resolveMultiRegionDiscovery').mockResolvedValue(MULTI_REGION_ON);
      await insertResource({ resource_id: 'i-slo-eu-failed', resource_type: 'ec2', resource_arn: 'arn:aws:ec2:eu-west-1:*:instance/i-slo-eu-failed', region: EU });
      clientsDouble(jest.fn(), byMetric({ StatusCheckFailed: throttled, CPUUtilization: 5 }));
      const evaluations = await evaluateThroughService(definition('euf', 'ec2', 'i-slo-eu-failed', 'ec2_availability'));
      expect(evaluations.euf).toMatchObject({ status: 'check_failed', resourceRegion: EU, homeRegion: HOME });
    });

    it('(P11) the SLO check builds its own clients with the monitoring option (D14)', async () => {
      await insertResource({ resource_id: 'i-d14', resource_type: 'ec2', resource_arn: 'arn:aws:ec2:us-east-1:*:instance/i-d14' });
      const { create } = clientsDouble(byMetric({ StatusCheckFailed: 0, CPUUtilization: 5 }));
      await service.evaluateResourceForSlo(orgId, 'ec2', 'i-d14', '24h');
      expect(create).toHaveBeenCalledWith(orgId, { cloudWatchUse: 'monitoring' });
    });
  });
});
