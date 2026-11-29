/**
 * GET /api/infrastructure reads stored rows through infrastructureRow.ts:
 * an EBS volume reports its own state ('available' / 'in-use', never
 * 'running'). Each row's cost is the shared pricing rule's result
 * (placeholder-costs PR 2, C1): a priced figure with its basis, "No price"
 * for every flat placeholder, and a genuine zero in its own words. The
 * stored figure never leaves the API.
 *
 * No DB and no AWS: the pool is a fixture that answers the repository's count
 * and list queries. Rows here are fixtures, not production data.
 */
import { Request, Response } from 'express';

const ORG_ID = '00000000-0000-0000-0000-0000000000c6';

const mockRows: Record<string, unknown>[] = [];
jest.mock('../../config/database', () => ({
  pool: {
    query: jest.fn(async (sql: string) => {
      if (sql.includes('COUNT(*)')) return { rows: [{ total: String(mockRows.length) }] };
      return { rows: mockRows };
    }),
  },
}));

import { InfrastructureController } from '../infrastructure.controller';

function row(id: string, resource_type: string, status: string, estimated_monthly_cost: string | null, metadata: Record<string, unknown> = {}) {
  return {
    id, organization_id: ORG_ID, resource_id: id, resource_name: id, resource_type, region: 'us-east-1',
    status, estimated_monthly_cost, metadata, last_synced_at: new Date().toISOString(),
    created_at: '2026-10-01T00:00:00.000Z', updated_at: '2026-10-01T00:00:00.000Z',
  };
}

async function getAll(): Promise<any[]> {
  const json = jest.fn();
  const status = jest.fn().mockReturnValue({ json });
  const req = { user: { organizationId: ORG_ID }, query: {} } as unknown as Request;
  await new InfrastructureController().getAll(req, { json, status } as unknown as Response);
  expect(status).not.toHaveBeenCalled();
  return json.mock.calls[0][0].data;
}

describe('GET /api/infrastructure -- row truth', () => {
  beforeEach(() => { mockRows.length = 0; });

  it('an EBS volume reports its own state, never "running"', async () => {
    mockRows.push(row('volume-unattached', 'ebs', 'available', '8.00'), row('volume-attached', 'ebs', 'in-use', '8.00'));
    const data = await getAll();
    expect(data.find((r) => r.id === 'volume-unattached').status).toBe('available');
    expect(data.find((r) => r.id === 'volume-attached').status).toBe('in-use');
  });

  it('flat placeholders (S3 $5, EC2, EKS $73, load balancer $74.83) read "No price", never a figure or $0', async () => {
    mockRows.push(
      row('example-bucket', 's3', 'not_applicable', '5.00'),
      row('instance-a', 'ec2', 'running', '30.37'),
      row('cluster-a', 'eks', 'active', '73.00'),
      row('lb-a', 'load-balancer', 'active', '74.83'),
    );
    const data = await getAll();
    for (const r of data) {
      expect(r.cost.kind).toBe('no_price');
      expect(r).not.toHaveProperty('costPerMonth');
      expect(r).not.toHaveProperty('estimated_monthly_cost');
    }
    expect(JSON.stringify(data.map((r) => r.cost))).not.toMatch(/5\.00|30\.37|73|74\.83/);
  });

  it('a priced resource carries its amount from the rule and its basis label, never the stored figure', async () => {
    mockRows.push(
      row('db-a', 'rds', 'available', '999.00', { engine: 'mysql', multi_az: false, db_instance_class: 'db.m5.large' }),
      row('vol-fixture-a', 'ebs', 'in-use', '1.00', { volume_type: 'gp2', size_gb: 100 }),
    );
    const data = await getAll();
    expect(data.find((r) => r.id === 'db-a').cost).toEqual({
      kind: 'priced', amount: 124.83, basis: 'us-east-1 list-price estimate', detail: 'instance hours only; excludes storage, I/O and backups',
    });
    expect(data.find((r) => r.id === 'vol-fixture-a').cost).toMatchObject({ kind: 'priced', amount: 10, basis: 'us-east-1 list-price estimate' });
  });

  it('a genuine zero keeps its own kind: stopped EC2 not running, VPC no direct charge', async () => {
    mockRows.push(
      row('instance-stopped', 'ec2', 'stopped', '50.00', { instance_state: 'stopped' }),
      row('vpc-a', 'vpc', 'not_applicable', '0.00'),
    );
    const data = await getAll();
    expect(data.find((r) => r.id === 'instance-stopped').cost.kind).toBe('not_running');
    expect(data.find((r) => r.id === 'vpc-a').cost.kind).toBe('no_direct_charge');
  });
});
