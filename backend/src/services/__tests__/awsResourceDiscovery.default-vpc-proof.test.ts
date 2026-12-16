/**
 * Multi-region PR-6a (D1, FD-3): the default-VPC proof the Resource Explorer step writes.
 *
 *   T1  a default VPC listed beside another: is_default true / false, its source and time;
 *   T2  AccessDenied, a throttle, any other error: nothing written, an earlier proof kept;
 *   T3  a complete answer with no default VPC: every listed VPC false;
 *   T4  no call without a listed VPC the plan includes (Free, a region with none, a failed
 *       search); a listing cut off at its page limit writes nothing;
 *   T9  the call goes through the region's own EC2 client: one counted attempt (PR-3).
 *
 * inventoryResourceExplorer runs for real against the local Postgres; only Resource
 * Explorer's answers and the EC2 client are stubbed (T9: a real SDK client with a stub
 * HTTP handler). No AWS call. Fake ids only.
 */
import { Pool, PoolClient } from 'pg';
import { EC2Client } from '@aws-sdk/client-ec2';
import { HttpResponse } from '@smithy/protocol-http';
import { AWSResourceDiscoveryService } from '../awsResourceDiscovery';
import { NormalizedResourceEntry } from '../resourceExplorer.service';
import { AttemptSink, countAttempts, installAttemptCounter } from '../../utils/aws-attempt-counter';
import { MAX_LISTING_PAGES } from '../../utils/awsCallPolicy';

const pool = new Pool({
  host: process.env.DB_HOST || 'localhost',
  port: parseInt(process.env.DB_PORT || '5432'),
  database: process.env.DB_NAME || 'platform_portal',
  user: process.env.DB_USER || 'postgres',
  password: process.env.DB_PASSWORD || 'postgres',
});

const REGION = 'us-east-1';
const ACCOUNT = '123456789012';
const DEFAULT_VPC = 'vpc-0123456789abcdef0';
const CUSTOM_VPC = 'vpc-0fedcba9876543210';
const NEW_VPC = 'vpc-0aaaabbbbccccdddd';
const arnOf = (vpcId: string) => `arn:aws:ec2:${REGION}:${ACCOUNT}:vpc/${vpcId}`;
const TABLE_ARN = `arn:aws:dynamodb:${REGION}:${ACCOUNT}:table/default-vpc-proof-test`;
const STARTER_GENERIC = ['vpc', 'dynamodb', 'lambda'] as any[];

const vpcEntry = (vpcId: string): NormalizedResourceEntry => ({
  arn: arnOf(vpcId), resourceType: 'vpc' as any, region: REGION, service: 'ec2', tags: {}, tagsState: 'observed',
});
const tableEntry: NormalizedResourceEntry = {
  arn: TABLE_ARN, resourceType: 'dynamodb' as any, region: REGION, service: 'dynamodb', tags: {}, tagsState: 'observed',
};

let orgId: string;
let client: PoolClient;

beforeAll(async () => {
  client = await pool.connect();
  const { rows } = await client.query(
    `INSERT INTO organizations (name, slug, display_name) VALUES ($1, $1, $1) RETURNING id`,
    [`default-vpc-proof-test-${Date.now()}`]
  );
  orgId = rows[0].id;
});

afterEach(async () => {
  await client.query(`DELETE FROM aws_resources WHERE organization_id = $1`, [orgId]);
  jest.restoreAllMocks();
});

afterAll(async () => {
  await client.query(`DELETE FROM organizations WHERE id = $1`, [orgId]);
  client.release();
  await pool.end();
});

/** A discovery service whose Resource Explorer answers with `entries` (or fails). */
function serviceListing(entries: NormalizedResourceEntry[], search: 'ok' | 'failed' = 'ok') {
  const service = new AWSResourceDiscoveryService(pool);
  const explorer = (service as any).resourceExplorer;
  explorer.indexState = jest.fn().mockResolvedValue({ state: 'indexed' });
  explorer.defaultView = jest.fn().mockResolvedValue({ state: 'view', viewArn: `arn:aws:resource-explorer-2:${REGION}:${ACCOUNT}:view/default/00000000-0000-0000-0000-000000000000` });
  explorer.search = jest.fn().mockResolvedValue(
    search === 'ok'
      ? { success: true, complete: false, resources: entries.map((e) => ({ arn: e.arn })) }
      : { success: false, error: 'boom', status: 'failed', cause: Object.assign(new Error('x'), { name: 'InternalServerException' }) }
  );
  explorer.normalize = jest.fn().mockReturnValue({ allArns: entries.map((e) => e.arn), genericEntries: entries });
  return service;
}

function regionContext(ec2: { send: (...args: any[]) => Promise<any> }) {
  return {
    organizationId: orgId,
    region: REGION,
    clients: { ec2, resourceExplorer: {} },
    fenced: <T>(fn: (c: PoolClient) => Promise<T>) => fn(client),
    scan: { checkpoint: () => undefined },
    connection: 'test',
    tier: 'starter',
    allowedTypes: [],
    totals: { created: 0, updated: 0 },
    errors: [] as string[],
    warnings: [] as string[],
    outcomes: {},
    ownListedArns: new Set<string>(),
    ebsArnsFound: new Set<string>(),
    checkBackupEvidence: async () => ({}),
  };
}

async function inventory(service: AWSResourceDiscoveryService, ec2: { send: (...args: any[]) => Promise<any> }, allowed: any[] = STARTER_GENERIC) {
  return (service as any).inventoryResourceExplorer(regionContext(ec2), allowed);
}

async function metadataOf(arn: string): Promise<Record<string, unknown>> {
  const { rows } = await client.query(`SELECT metadata FROM aws_resources WHERE organization_id = $1 AND resource_arn = $2`, [orgId, arn]);
  return rows[0].metadata;
}

const PROOF_KEYS = ['is_default', 'is_default_source', 'is_default_checked_at'];
const proofOf = (metadata: Record<string, unknown>) => Object.fromEntries(PROOF_KEYS.filter((k) => k in metadata).map((k) => [k, metadata[k]]));

const answering = (vpcs: Array<{ VpcId: string; IsDefault?: boolean }>) => ({ send: jest.fn().mockResolvedValue({ Vpcs: vpcs }) });
const failing = (name: string) => ({ send: jest.fn().mockRejectedValue(Object.assign(new Error(`AWS text naming ${ACCOUNT} and ${DEFAULT_VPC}`), { name })) });

describe('T1: a complete answer marks each listed VPC', () => {
  it('the default VPC true, the other false, with the source and the time; never on another type; one call with the is-default filter', async () => {
    const ec2 = answering([{ VpcId: DEFAULT_VPC, IsDefault: true }]);
    const before = Date.now();
    await inventory(serviceListing([vpcEntry(DEFAULT_VPC), vpcEntry(CUSTOM_VPC), tableEntry]), ec2);

    expect(ec2.send).toHaveBeenCalledTimes(1);
    const command = ec2.send.mock.calls[0][0];
    expect(command.constructor.name).toBe('DescribeVpcsCommand');
    expect(command.input).toEqual({ Filters: [{ Name: 'is-default', Values: ['true'] }], NextToken: undefined });

    const proven = await metadataOf(arnOf(DEFAULT_VPC));
    expect(proven).toMatchObject({ source: 'resource-explorer', service: 'ec2', tags_state: 'observed', is_default: true, is_default_source: 'ec2:DescribeVpcs' });
    const checkedAt = Date.parse(proven.is_default_checked_at as string);
    expect(checkedAt).toBeGreaterThanOrEqual(before - 1000);
    expect(checkedAt).toBeLessThanOrEqual(Date.now() + 1000);
    expect(proofOf(await metadataOf(arnOf(CUSTOM_VPC)))).toEqual({ is_default: false, is_default_source: 'ec2:DescribeVpcs', is_default_checked_at: proven.is_default_checked_at });
    // A JSON boolean in the column, not a string.
    const { rows } = await client.query(
      `SELECT jsonb_typeof(metadata->'is_default') AS t FROM aws_resources WHERE organization_id = $1 AND resource_type = 'vpc'`, [orgId]);
    expect(rows.map((r) => r.t)).toEqual(['boolean', 'boolean']);
    expect(proofOf(await metadataOf(TABLE_ARN))).toEqual({});
  });

  it('follows NextToken: a default VPC on the second page is found', async () => {
    const ec2 = { send: jest.fn()
      .mockResolvedValueOnce({ Vpcs: [], NextToken: 'page-2' })
      .mockResolvedValueOnce({ Vpcs: [{ VpcId: DEFAULT_VPC, IsDefault: true }] }) };
    await inventory(serviceListing([vpcEntry(DEFAULT_VPC)]), ec2);
    expect(ec2.send).toHaveBeenCalledTimes(2);
    expect(ec2.send.mock.calls[1][0].input.NextToken).toBe('page-2');
    expect((await metadataOf(arnOf(DEFAULT_VPC))).is_default).toBe(true);
  });
});

describe('T2: a failed call writes nothing and keeps an earlier proof', () => {
  it.each([
    ['UnauthorizedOperation'],
    ['AccessDenied'],
    ['RequestLimitExceeded'],
    ['ThrottlingException'],
    ['Error'],
  ])('%s: the earlier true stays, a VPC first seen now has no key, logged by name only', async (name) => {
    await inventory(serviceListing([vpcEntry(DEFAULT_VPC)]), answering([{ VpcId: DEFAULT_VPC, IsDefault: true }]));
    const earlier = proofOf(await metadataOf(arnOf(DEFAULT_VPC)));
    expect(earlier.is_default).toBe(true);

    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const ec2 = failing(name);
    await inventory(serviceListing([vpcEntry(DEFAULT_VPC), vpcEntry(NEW_VPC)]), ec2);

    expect(ec2.send).toHaveBeenCalledTimes(1);
    expect(proofOf(await metadataOf(arnOf(DEFAULT_VPC)))).toEqual(earlier);
    expect(proofOf(await metadataOf(arnOf(NEW_VPC)))).toEqual({});
    const lines = warn.mock.calls.map((c) => c.join(' ')).filter((l) => l.includes('default_vpc_check_failed'));
    expect(lines).toEqual([`[Discovery] default_vpc_check_failed: ${REGION} (${name})`]);
    expect(warn.mock.calls.flat().join(' ')).not.toContain(ACCOUNT);
  });

  it('an earlier false is kept too (never rewritten as true or removed)', async () => {
    await inventory(serviceListing([vpcEntry(CUSTOM_VPC)]), answering([]));
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    await inventory(serviceListing([vpcEntry(CUSTOM_VPC)]), failing('UnauthorizedOperation'));
    expect((await metadataOf(arnOf(CUSTOM_VPC))).is_default).toBe(false);
  });
});

describe('T3: a complete answer with no default VPC', () => {
  it('marks every listed VPC false', async () => {
    await inventory(serviceListing([vpcEntry(DEFAULT_VPC), vpcEntry(CUSTOM_VPC)]), answering([]));
    expect((await metadataOf(arnOf(DEFAULT_VPC))).is_default).toBe(false);
    expect((await metadataOf(arnOf(CUSTOM_VPC))).is_default).toBe(false);
  });

  it('a VPC AWS reports as not default is never taken as one', async () => {
    await inventory(serviceListing([vpcEntry(CUSTOM_VPC)]), answering([{ VpcId: CUSTOM_VPC, IsDefault: false }]));
    expect((await metadataOf(arnOf(CUSTOM_VPC))).is_default).toBe(false);
  });
});

describe('T4: when no call is made, and an incomplete answer', () => {
  it('Free (no generic type on the plan): no call, nothing stored', async () => {
    const ec2 = answering([{ VpcId: DEFAULT_VPC, IsDefault: true }]);
    await inventory(serviceListing([vpcEntry(DEFAULT_VPC), tableEntry]), ec2, []);
    expect(ec2.send).not.toHaveBeenCalled();
  });

  it('a region whose search listed no VPC: no call; other rows written without the keys', async () => {
    const ec2 = answering([{ VpcId: DEFAULT_VPC, IsDefault: true }]);
    await inventory(serviceListing([tableEntry]), ec2);
    expect(ec2.send).not.toHaveBeenCalled();
    expect(proofOf(await metadataOf(TABLE_ARN))).toEqual({});
  });

  it('a failed Resource Explorer search: no call', async () => {
    const ec2 = answering([{ VpcId: DEFAULT_VPC, IsDefault: true }]);
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    await inventory(serviceListing([vpcEntry(DEFAULT_VPC)], 'failed'), ec2);
    expect(ec2.send).not.toHaveBeenCalled();
  });

  it('a listing cut off at its page limit writes nothing (never a false from a partial answer)', async () => {
    const ec2 = { send: jest.fn().mockResolvedValue({ Vpcs: [], NextToken: 'more' }) };
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    await inventory(serviceListing([vpcEntry(DEFAULT_VPC)]), ec2);
    expect(ec2.send).toHaveBeenCalledTimes(MAX_LISTING_PAGES);
    expect(proofOf(await metadataOf(arnOf(DEFAULT_VPC)))).toEqual({});
    expect(warn.mock.calls.map((c) => c.join(' '))).toContain(`[Discovery] default_vpc_check_failed: ${REGION} (incomplete listing)`);
  });
});

describe('T9: through the region\'s own EC2 client, metered by PR-3\'s attempt counter', () => {
  it('a real SDK client (stub HTTP handler): one request, one counted ec2 attempt, the answer parsed', async () => {
    const bodies: string[] = [];
    const handler = {
      handle: async (request: { body?: string }) => {
        bodies.push(String(request.body ?? ''));
        return {
          response: new HttpResponse({
            statusCode: 200,
            headers: { 'content-type': 'text/xml' },
            body: Buffer.from(
              `<DescribeVpcsResponse xmlns="http://ec2.amazonaws.com/doc/2016-11-15/"><requestId>00000000-0000-0000-0000-000000000000</requestId>` +
              `<vpcSet><item><vpcId>${DEFAULT_VPC}</vpcId><isDefault>true</isDefault></item></vpcSet></DescribeVpcsResponse>`
            ),
          }),
        };
      },
    };
    const ec2 = installAttemptCounter(
      new EC2Client({ region: REGION, credentials: { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'placeholder-secret' }, requestHandler: handler as any }),
      'ec2',
      REGION
    );
    const sink = new AttemptSink();
    await countAttempts(sink, () => inventory(serviceListing([vpcEntry(DEFAULT_VPC), vpcEntry(CUSTOM_VPC)]), ec2));

    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toContain('Action=DescribeVpcs');
    expect(bodies[0]).toContain('Filter.1.Name=is-default');
    expect(bodies[0]).toContain('Filter.1.Value.1=true');
    expect(sink.byRegionAndService()[REGION].ec2.attempts).toBe(1);
    expect((await metadataOf(arnOf(DEFAULT_VPC))).is_default).toBe(true);
    expect((await metadataOf(arnOf(CUSTOM_VPC))).is_default).toBe(false);
  });
});
