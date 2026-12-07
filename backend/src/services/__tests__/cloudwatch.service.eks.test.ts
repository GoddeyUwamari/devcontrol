/**
 * Coverage for EKS cluster health evaluation (evaluateEksService) — the first test
 * file for cloudwatch.service.ts's health engine (evaluateEcsService has none either;
 * not backfilled here, out of scope for this change).
 *
 * evaluateEksService() itself is pure request-in/response-out against an EKSClient —
 * mocked the same way awsResourceDiscovery.pagination.test.ts mocks AWS SDK clients
 * (a real client instance with `.send` overridden, so paginators/instanceof checks
 * that a plain object cast would fail still work). No live AWS credentials needed,
 * no production data touched.
 *
 * getResourceInventory()'s organization_id scoping — the actual isolation boundary
 * for who can see a discovered EKS cluster at all — is tested separately against the
 * real local dev Postgres instance, per this repo's established convention for
 * anything that depends on real WHERE-clause/RLS semantics (see
 * aws-resources-lifecycle.test.ts, resourceReconciliation.service.test.ts).
 */

import { Pool, PoolClient } from 'pg';
import { EKSClient } from '@aws-sdk/client-eks';
import { CloudWatchService } from '../cloudwatch.service';
import { pool as appPool } from '../../config/database';

function withMockedSend<T extends { send: (...args: any[]) => any }>(client: T, send: jest.Mock): T {
  (client as any).send = send;
  return client;
}

describe('CloudWatchService.evaluateEksService', () => {
  // EKS health truth (Dec 7): tests (2), (3), (3c), (4) and (5b) below were rewritten for
  // the founder rulings. Before, (2) pinned AWS issue text in `reason` (E-1), (3) pinned
  // CREATING/UPDATING/DELETING as degraded, (3c) pinned the AWS status echoed into
  // `reason` (E-3), and (5b) pinned a missing health object as healthy (E-2).
  const service = new CloudWatchService();
  const resource = {
    id: '00000000-0000-4000-8000-0000000000e1',
    resource_id: 'my-cluster',
    resource_name: 'my-cluster',
    resource_type: 'eks' as const,
    resource_arn: 'arn:aws:eks:us-east-1:123456789012:cluster/my-cluster',
    region: 'us-east-1',
    status: 'unknown',
    metadata: { source: 'resource-explorer', service: 'eks' },
  };
  const evaluate = async (send: jest.Mock) => {
    const evidence = new Map<string, any>();
    const client = withMockedSend(new EKSClient({ region: 'us-east-1' }), send);
    const row = await (service as any).evaluateEksService(client, resource, 'us-east-1', evidence);
    return { row, evidence: evidence.get(resource.id) };
  };

  beforeEach(() => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => jest.restoreAllMocks());

  it('(1) an ACTIVE cluster with no reported health issues is healthy', async () => {
    const send = jest.fn().mockResolvedValueOnce({
      cluster: { name: 'my-cluster', status: 'ACTIVE', version: '1.29', health: { issues: [] } },
    });
    const { row: result } = await evaluate(send);

    expect(result.status).toBe('healthy');
    expect(result.monitored).toBe(true);
    expect(result.reason).toBeNull();
    expect(result.signals).toEqual({ issueCount: 0 });
    expect(result.resourceType).toBe('eks');
    expect(result.description).toBe('EKS · Kubernetes 1.29');
    expect(result.eks).toEqual({ lifecycle: 'active', health: 'passing', severity: null, couldntCheckReason: null, issues: [], version: '1.29' });
  });

  it('(2) an ACTIVE cluster with AWS-reported health issues is critical, with codes only (no AWS text)', async () => {
    const send = jest.fn().mockResolvedValueOnce({
      cluster: {
        name: 'my-cluster',
        status: 'ACTIVE',
        version: '1.29',
        health: {
          issues: [
            { code: 'Ec2SubnetNotFound', message: 'One or more subnets could not be found.', resourceIds: ['subnet-0123456789abcdef0'] },
          ],
        },
      },
    });
    const { row: result } = await evaluate(send);

    expect(result.status).toBe('critical');
    expect(result.monitored).toBe(true);
    expect(result.reason).toBe('EKS reported cluster health issues');
    expect(result.signals).toEqual({ issueCount: 1 });
    expect(result.eks.issues).toEqual([{ code: 'Ec2SubnetNotFound', severity: 'failing' }]);
    expect(JSON.stringify(result)).not.toMatch(/subnets could not be found|subnet-0123456789abcdef0/);
  });

  it.each([
    ['CREATING', 'creating'],
    ['UPDATING', 'updating'],
  ])('(3) a %s cluster with no issues passes its control-plane check (FD-2: lifecycle is no verdict)', async (clusterStatus, lifecycle) => {
    const send = jest.fn().mockResolvedValueOnce({
      cluster: { name: 'my-cluster', status: clusterStatus, health: { issues: [] } },
    });
    const { row: result } = await evaluate(send);

    expect(result.status).toBe('healthy');
    expect(result.monitored).toBe(true);
    expect(result.eks).toMatchObject({ lifecycle, health: 'passing' });
  });

  it('(3a) a DELETING cluster is neutral: not counted, Stopped in Operational Health (FD-3)', async () => {
    const send = jest.fn().mockResolvedValueOnce({
      cluster: { name: 'my-cluster', status: 'DELETING', health: { issues: [] } },
    });
    const { row: result, evidence } = await evaluate(send);

    expect(result.status).toBe('unknown');
    expect(result.monitored).toBe(false);
    expect(result.eks.lifecycle).toBe('deleting');
    expect(evidence).toMatchObject({ queries: { describe: 'complete' }, stopped: true, unsupported: false });
  });

  it('(3b) a FAILED cluster is critical — the one lifecycle state that is a failure on its own', async () => {
    const send = jest.fn().mockResolvedValueOnce({
      cluster: { name: 'my-cluster', status: 'FAILED', health: { issues: [] } },
    });
    const { row: result } = await evaluate(send);

    expect(result.status).toBe('critical');
  });

  it('(3c) a PENDING cluster (EKS-Anywhere/local) is unknown, not guessed at, and the status is not echoed', async () => {
    const send = jest.fn().mockResolvedValueOnce({
      cluster: { name: 'my-cluster', status: 'PENDING', health: { issues: [] } },
    });
    const { row: result } = await evaluate(send);

    expect(result.status).toBe('unknown');
    expect(result.reason).not.toContain('PENDING');
    expect(result.eks).toMatchObject({ health: 'couldnt_check', couldntCheckReason: 'status_unsupported' });
  });

  it('(4) an AWS-shaped AccessDenied is couldn\'t check (refused), recorded as access_denied, not "failed to reach"', async () => {
    const denied = Object.assign(new Error('User is not authorized'), { name: 'AccessDeniedException', $metadata: { httpStatusCode: 403 } });
    const send = jest.fn().mockRejectedValueOnce(denied);
    const { row: result, evidence } = await evaluate(send);

    expect(result.status).toBe('unknown');
    expect(result.monitored).toBe(false);
    expect(result.reason).toBe('The EKS API refused access to this cluster');
    expect(result.eks).toMatchObject({ health: 'couldnt_check', couldntCheckReason: 'describe_refused' });
    expect(evidence).toMatchObject({ queries: { describe: 'access_denied' } });
    expect(JSON.stringify(result)).not.toContain('not authorized');
  });

  it.each([
    ['ThrottlingException', { name: 'ThrottlingException', $metadata: { httpStatusCode: 400 } }, 'throttled', 'describe_throttled'],
    ['TimeoutError', { name: 'TimeoutError' }, 'query_failed', 'describe_failed'],
    ['ServerException', { name: 'ServerException', $metadata: { httpStatusCode: 500 } }, 'query_failed', 'describe_failed'],
  ])('(4b) %s is couldn\'t check with its own outcome, never healthy', async (_n, shape, outcome, reason) => {
    const send = jest.fn().mockRejectedValueOnce(Object.assign(new Error('AWS-TEXT-SENTINEL'), shape));
    const { row: result, evidence } = await evaluate(send);

    expect(result.status).toBe('unknown');
    expect(result.eks.couldntCheckReason).toBe(reason);
    expect(evidence.queries.describe).toBe(outcome);
    expect(JSON.stringify(result)).not.toContain('SENTINEL');
  });

  it('(4c) a deleted cluster (ResourceNotFoundException) is not_found: neutral, a complete answer, never "couldn\'t check: the query failed"', async () => {
    const gone = Object.assign(new Error('No cluster found for name: my-cluster.'), { name: 'ResourceNotFoundException', $metadata: { httpStatusCode: 404 } });
    const send = jest.fn().mockRejectedValueOnce(gone);
    const { row: result, evidence } = await evaluate(send);

    expect(result.status).toBe('unknown');
    expect(result.monitored).toBe(false);
    expect(result.reason).toBe('EKS cluster not found via the EKS API');
    expect(result.eks).toMatchObject({ lifecycle: 'not_found', health: 'not_found', couldntCheckReason: null });
    expect(evidence).toMatchObject({ queries: { describe: 'complete' }, stopped: true });
    expect(JSON.stringify(result)).not.toContain('No cluster found');
  });

  it('(5) a response with no cluster body is couldn\'t check (empty_answer), not a crash', async () => {
    const send = jest.fn().mockResolvedValueOnce({});
    const { row: result, evidence } = await evaluate(send);

    expect(result.status).toBe('unknown');
    expect(result.monitored).toBe(false);
    expect(result.eks.couldntCheckReason).toBe('empty_answer');
    expect(evidence).toMatchObject({ queries: { describe: 'complete' }, unsupported: true });
  });

  it('(5b) a missing health field is couldn\'t check (health_missing), never healthy (E-2)', async () => {
    const send = jest.fn().mockResolvedValueOnce({
      cluster: { name: 'my-cluster', status: 'ACTIVE' },
    });
    const { row: result } = await evaluate(send);

    expect(result.status).toBe('unknown');
    expect(result.monitored).toBe(false);
    expect(result.signals).toBeUndefined();
    expect(result.metrics).toBeUndefined();
    expect(result.eks).toMatchObject({ health: 'couldnt_check', couldntCheckReason: 'health_missing' });
  });
});

describe('CloudWatchService.getResourceInventory — organization isolation and eks inclusion', () => {
  const pool = new Pool({
    host: process.env.DB_HOST || 'localhost',
    port: parseInt(process.env.DB_PORT || '5432'),
    database: process.env.DB_NAME || 'platform_portal',
    user: process.env.DB_USER || 'postgres',
    password: process.env.DB_PASSWORD || 'postgres',
  });
  const service = new CloudWatchService();

  let orgAId: string;
  let orgBId: string;
  let client: PoolClient;

  async function insertResource(orgId: string, overrides: Partial<{
    resource_arn: string;
    resource_type: string;
    status: string;
  }>) {
    const row = {
      resource_arn: 'arn:aws:eks:us-east-1:*:cluster/default',
      resource_type: 'eks',
      status: 'unknown',
      ...overrides,
    };
    await client.query(
      `INSERT INTO aws_resources
         (organization_id, resource_arn, resource_id, resource_name, resource_type, region, status)
       VALUES ($1, $2, $3, $3, $4, 'us-east-1', $5)`,
      [orgId, row.resource_arn, row.resource_arn.split('/').pop(), row.resource_type, row.status]
    );
  }

  beforeAll(async () => {
    client = await pool.connect();
    const orgA = await client.query(
      `INSERT INTO organizations (name, slug, display_name) VALUES ($1, $1, $1) RETURNING id`,
      [`eks-inventory-test-a-${Date.now()}`]
    );
    orgAId = orgA.rows[0].id;
    const orgB = await client.query(
      `INSERT INTO organizations (name, slug, display_name) VALUES ($1, $1, $1) RETURNING id`,
      [`eks-inventory-test-b-${Date.now()}`]
    );
    orgBId = orgB.rows[0].id;
  });

  afterEach(async () => {
    await client.query(`DELETE FROM aws_resources WHERE organization_id = ANY($1)`, [[orgAId, orgBId]]);
  });

  afterAll(async () => {
    await client.query(`DELETE FROM organizations WHERE id = ANY($1)`, [[orgAId, orgBId]]);
    client.release();
    await pool.end();
    // getResourceInventory() queries through the app-wide pool singleton, not this
    // file's own `pool` — close it too so Jest doesn't report an open handle.
    await appPool.end();
  });

  it('(6) an EKS cluster discovered for org A never appears in org B\'s inventory', async () => {
    await insertResource(orgAId, { resource_arn: 'arn:aws:eks:us-east-1:*:cluster/org-a-cluster' });
    await insertResource(orgBId, { resource_arn: 'arn:aws:eks:us-east-1:*:cluster/org-b-cluster' });

    const orgAInventory = await (service as any).getResourceInventory(orgAId);
    const orgBInventory = await (service as any).getResourceInventory(orgBId);

    expect(orgAInventory.map((r: any) => r.resource_id)).toEqual(['org-a-cluster']);
    expect(orgBInventory.map((r: any) => r.resource_id)).toEqual(['org-b-cluster']);
  });

  it('(regression) EKS is now included in the monitoring inventory query — previously excluded entirely', async () => {
    await insertResource(orgAId, { resource_arn: 'arn:aws:eks:us-east-1:*:cluster/included-cluster' });

    const inventory = await (service as any).getResourceInventory(orgAId);

    expect(inventory.some((r: any) => r.resource_type === 'eks')).toBe(true);
  });

  it('(regression) a terminated EKS cluster is excluded from the monitoring inventory, same as every other type', async () => {
    await insertResource(orgAId, { resource_arn: 'arn:aws:eks:us-east-1:*:cluster/gone-cluster', status: 'terminated' });

    const inventory = await (service as any).getResourceInventory(orgAId);

    expect(inventory).toHaveLength(0);
  });

  it('(9) ECS inclusion in the shared inventory query is unaffected by the eks addition', async () => {
    await client.query(
      `INSERT INTO aws_resources
         (organization_id, resource_arn, resource_id, resource_name, resource_type, region, status)
       VALUES ($1, $2, $3, $3, 'ecs', 'us-east-1', 'active')`,
      [orgAId, 'arn:aws:ecs:us-east-1:*:service/cluster-a/svc-a', 'svc-a']
    );

    const inventory = await (service as any).getResourceInventory(orgAId);

    expect(inventory.some((r: any) => r.resource_type === 'ecs')).toBe(true);
  });
});
