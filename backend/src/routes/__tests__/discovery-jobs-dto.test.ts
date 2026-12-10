/**
 * Multi-region PR-3, condition 1: GET /api/aws-resources/discovery/jobs returns an explicit
 * allowlist of fields (repositories/discovery-job-dto.ts), never every column of
 * resource_discovery_jobs. aws_account_id (the full 12-digit AWS account ID) and
 * region_history (staff measurement) never reach a member; every field the frontend's
 * DiscoveryJob reads is still returned; one organization never sees another's jobs.
 *
 * The real route, controller and repository over real Postgres; only authentication is
 * stubbed (it sets the caller's organization and a member role). Placeholder ids only.
 */
import express from 'express';
import http from 'http';
import { AddressInfo } from 'net';
import { Pool } from 'pg';

let caller: { organizationId: string; role: string } = { organizationId: '', role: 'member' };
jest.mock('../../middleware/auth.middleware', () => ({
  authenticate: (req: any, _res: any, next: any) => {
    req.user = { id: '00000000-0000-4000-8000-00000000a001', organizationId: caller.organizationId, role: caller.role };
    next();
  },
}));

import awsResourcesRoutes from '../awsResources.routes';
import { DISCOVERY_JOB_PUBLIC_FIELDS, DISCOVERY_JOB_PUBLIC_SELECT, toPublicDiscoveryJob } from '../../repositories/discovery-job-dto';
import { AWSResourcesRepository } from '../../repositories/awsResources.repository';

const pool = new Pool({
  host: process.env.DB_HOST || 'localhost',
  port: parseInt(process.env.DB_PORT || '5432'),
  database: process.env.DB_NAME || 'platform_portal',
  user: process.env.DB_USER || 'postgres',
  password: process.env.DB_PASSWORD || 'postgres',
});
const createdOrgIds: string[] = [];
// The documented placeholder account ID (config/__tests__/aws-account-id-literals.test.ts).
const PLACEHOLDER_ACCOUNT = '111122223333';

// The frontend's DiscoveryJob (lib/services/aws-resources.service.ts), field by field.
const FRONTEND_FIELDS = [
  'id', 'organization_id', 'status', 'resources_discovered', 'resources_updated', 'resources_deleted', 'regions',
  'resource_types', 'error_message', 'warnings', 'started_at', 'completed_at', 'created_at',
  'compliance_scan_completed', 'cost_analysis_completed',
];

async function insertOrg(label: string): Promise<string> {
  const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const { rows } = await pool.query(
    `INSERT INTO organizations (name, slug, display_name, subscription_tier, subscription_status)
     VALUES ($1, $2, $1, 'free', 'free') RETURNING id`,
    [`Jobs DTO ${label} ${suffix}`, `jobs-dto-${label}-${suffix}`]
  );
  createdOrgIds.push(rows[0].id);
  return rows[0].id;
}

async function columnExists(column: string): Promise<boolean> {
  const { rows } = await pool.query(
    `SELECT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'resource_discovery_jobs'::regclass AND attname = $1 AND NOT attisdropped) AS present`,
    [column]
  );
  return rows[0].present === true;
}

async function insertJob(orgId: string, regions: string[]): Promise<string> {
  const { rows } = await pool.query(
    `INSERT INTO resource_discovery_jobs (organization_id, status, started_at, completed_at, resources_discovered, regions, resource_types,
                                          compliance_scan_completed, cost_analysis_completed, warnings)
     VALUES ($1, 'completed', NOW() - interval '2 minutes', NOW(), 3, $2, ARRAY['ec2'], true, true, '["region_incomplete"]'::jsonb) RETURNING id`,
    [orgId, regions]
  );
  const id = rows[0].id as string;
  // PR-3's two backend-only columns (admin migration 202612091400), set to values that must never be returned.
  expect(await columnExists('aws_account_id')).toBe(true);
  expect(await columnExists('region_history')).toBe(true);
  await pool.query(`UPDATE resource_discovery_jobs SET aws_account_id = $1, region_history = $2::jsonb WHERE id = $3`, [
    PLACEHOLDER_ACCOUNT,
    JSON.stringify({ v: 1, mode: 'multi_region', connection_id: '00000000-0000-4000-8000-0000000000c0', regions: [{ region: regions[0], bucket: 'completed' }] }),
    id,
  ]);
  return id;
}

let server: http.Server;
let baseUrl: string;
let orgA: string;
let orgB: string;
let jobA: string;
let jobB: string;

beforeAll(async () => {
  orgA = await insertOrg('a');
  orgB = await insertOrg('b');
  jobA = await insertJob(orgA, ['eu-west-1', 'us-east-1']);
  jobB = await insertJob(orgB, ['ap-south-1']);
  const app = express();
  app.use(express.json());
  app.use('/api/aws-resources', awsResourcesRoutes);
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => {
      baseUrl = `http://localhost:${(server.address() as AddressInfo).port}`;
      resolve();
    });
  });
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  if (createdOrgIds.length > 0) {
    await pool.query('DELETE FROM resource_discovery_jobs WHERE organization_id = ANY($1)', [createdOrgIds]);
    await pool.query('DELETE FROM organizations WHERE id = ANY($1)', [createdOrgIds]);
  }
  await pool.end();
});

async function listAs(organizationId: string, role = 'member'): Promise<any[]> {
  caller = { organizationId, role };
  const res = await fetch(`${baseUrl}/api/aws-resources/discovery/jobs?limit=50`);
  expect(res.status).toBe(200);
  const body = (await res.json()) as { data: any[] };
  return body.data;
}

describe('discovery job DTO (pure)', () => {
  it('the allowlist is exactly the frontend DiscoveryJob fields', () => {
    expect([...DISCOVERY_JOB_PUBLIC_FIELDS].sort()).toEqual([...FRONTEND_FIELDS].sort());
  });

  it('drops every key that is not allowlisted, whatever the row holds', () => {
    const row: Record<string, unknown> = Object.fromEntries(FRONTEND_FIELDS.map((f) => [f, `v-${f}`]));
    row.aws_account_id = PLACEHOLDER_ACCOUNT;
    row.region_history = { v: 1 };
    row.some_future_column = 'x';
    const job = toPublicDiscoveryJob(row);
    expect(Object.keys(job).sort()).toEqual([...FRONTEND_FIELDS].sort());
    expect(JSON.stringify(job)).not.toContain(PLACEHOLDER_ACCOUNT);
    expect(job).not.toHaveProperty('region_history');
  });

  it('a field the row lacks reads null, never undefined', () => {
    expect(toPublicDiscoveryJob({ id: 'x' }).warnings).toBeNull();
  });
});

describe('GET /api/aws-resources/discovery/jobs', () => {
  it.each(['member', 'admin', 'owner'])('returns exactly the allowlisted fields to a %s', async (role) => {
    const jobs = await listAs(orgA, role);
    expect(jobs).toHaveLength(1);
    expect(Object.keys(jobs[0]).sort()).toEqual([...FRONTEND_FIELDS].sort());
  });

  it('never returns aws_account_id or region_history, nor the account ID anywhere in the body', async () => {
    caller = { organizationId: orgA, role: 'member' };
    const res = await fetch(`${baseUrl}/api/aws-resources/discovery/jobs?limit=50`);
    const text = await res.text();
    expect(text).not.toContain('aws_account_id');
    expect(text).not.toContain('region_history');
    expect(text).not.toContain(PLACEHOLDER_ACCOUNT);
    expect(text).not.toContain('connection_id');
  });

  it('still returns every field the frontend reads, with its value', async () => {
    const [job] = await listAs(orgA);
    expect(job).toMatchObject({
      id: jobA,
      organization_id: orgA,
      status: 'completed',
      resources_discovered: 3,
      regions: ['eu-west-1', 'us-east-1'],
      resource_types: ['ec2'],
      error_message: null,
      warnings: ['region_incomplete'],
      compliance_scan_completed: true,
      cost_analysis_completed: true,
    });
    expect(job.started_at).toEqual(expect.any(String));
    expect(job.completed_at).toEqual(expect.any(String));
    expect(job.created_at).toEqual(expect.any(String));
  });

  it('one organization never sees another organization\'s jobs', async () => {
    const asA = await listAs(orgA);
    const asB = await listAs(orgB);
    expect(asA.map((j) => j.id)).toEqual([jobA]);
    expect(asB.map((j) => j.id)).toEqual([jobB]);
    expect(asB[0].regions).toEqual(['ap-south-1']);
    expect(JSON.stringify(asA)).not.toContain(orgB);
  });

  it('the SELECT itself reads only the allowlisted columns (the mapper is a second layer, not the only one)', async () => {
    expect(DISCOVERY_JOB_PUBLIC_SELECT).not.toMatch(/\*|aws_account_id|region_history/);
    const raw = await pool.query(`SELECT ${DISCOVERY_JOB_PUBLIC_SELECT} FROM resource_discovery_jobs j WHERE j.id = $1`, [jobA]);
    expect(raw.fields.map((f) => f.name).sort()).toEqual([...FRONTEND_FIELDS].sort());
  });

  it('the latest-job reader (AI context) returns the same allowlisted fields only', async () => {
    const latest = await new AWSResourcesRepository(pool).getLatestDiscoveryJob(orgA);
    expect(Object.keys(latest!).sort()).toEqual([...FRONTEND_FIELDS].sort());
    expect(latest!.id).toBe(jobA);
  });
});
