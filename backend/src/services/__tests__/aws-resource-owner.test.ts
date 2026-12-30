/**
 * Whose a Resource Explorer result is (M8 V1-B, D2 and D3): the owner is what AWS states in a
 * field made for it, and a discovery scan stores and counts by it.
 *
 * Real Postgres; the scan's inventory step runs with a fake Resource Explorer. No AWS call.
 */
import { Pool, PoolClient } from 'pg';
import type { Resource as REResource } from '@aws-sdk/client-resource-explorer-2';
import { accountOfArn, byOwner } from '../aws-resource-owner';
import { AWSResourceDiscoveryService } from '../awsResourceDiscovery';
import { RE_RECONCILED_TYPES } from '../resourceExplorer.service';
import * as accounts from '../../repositories/aws-accounts.repository';
import { ensureSharedFixtureTable } from '../../routes/__tests__/shared-fixture-tables';
import { explorerBeforeSearch } from './helpers/scan-source';

const MINE = '111122223333';
const OTHER = '444455556666';
const REGION = 'us-east-1';
const arn = (account: string, id: string) => `arn:aws:sqs:${REGION}:${account}:${id}`;
const result = (over: Partial<REResource>): REResource => ({ Region: REGION, Service: 'sqs', CfnResourceType: 'AWS::SQS::Queue', Properties: [], ...over });

describe('accountOfArn', () => {
  it.each([
    [arn(MINE, 'q'), MINE],
    [`arn:aws-us-gov:ec2:us-gov-west-1:${MINE}:vpc/vpc-1`, MINE],
    [`arn:aws-cn:sns:cn-north-1:${MINE}:t`, MINE],
    [`arn:aws:cloudfront::${MINE}:distribution/E1`, MINE],
    ['arn:aws:s3:::logs-111122223333', null],
    [`arn:aws:apigateway:us-east-1::/restapis/${MINE}`, null],
    [`arn:notaws:sqs:us-east-1:${MINE}:q`, null],
    [`arn:aws:sqs:us-east-1:${MINE}`, null],
    [`arn:aws:sqs:us-east-1:${MINE}0:q`, null],
    ['arn:aws:sqs:us-east-1:11112222333:q', null],
    [`see arn:aws:sqs:us-east-1:${MINE}:q`, null],
    [MINE, null],
    ['', null],
    [undefined, null],
  ])('%s: %s', (value, account) => expect(accountOfArn(value)).toBe(account));
});

describe('byOwner', () => {
  const owned = (resources: Partial<REResource>[]) => byOwner(resources.map(result), REGION, MINE);
  const arns = (resources: REResource[]) => resources.map((r) => r.Arn);

  it('OwningAccountId first, then the ARN; a disagreement is unknown; a name or a tag never counts', () => {
    const bucket = 'arn:aws:s3:::logs-111122223333';
    const { own, unknown, counts } = owned([
      { Arn: arn(MINE, 'both'), OwningAccountId: MINE },
      { Arn: arn(MINE, 'arn-only') },
      { Arn: 'arn:aws:s3:::stated', OwningAccountId: MINE },
      { Arn: arn(OTHER, 'foreign'), OwningAccountId: OTHER },
      { Arn: arn(OTHER, 'foreign-arn-only') },
      { Arn: 'arn:aws:s3:::foreign-stated', OwningAccountId: OTHER },
      { Arn: arn(MINE, 'conflict'), OwningAccountId: OTHER },
      { Arn: arn(OTHER, 'conflict'), OwningAccountId: MINE },
      { Arn: bucket, Properties: [{ Name: 'tags', Data: [{ Key: 'account', Value: MINE }] as never }] },
    ]);
    expect(arns(own)).toEqual([arn(MINE, 'both'), arn(MINE, 'arn-only'), 'arn:aws:s3:::stated']);
    expect(arns(unknown)).toEqual([arn(MINE, 'conflict'), arn(OTHER, 'conflict'), bucket]);
    expect(counts).toEqual({ returned: 9, own: 3, foreign: 3, ownerFromArn: 2, unknown: 3, conflicting: 2 });
  });

  it("counts only the searched region's results; one with no ARN is not a resource", () => {
    expect(owned([{ Arn: arn(MINE, 'q'), Region: 'eu-west-1' }, { Arn: undefined }, { Arn: arn(MINE, 'q'), Region: undefined }]).counts)
      .toEqual({ returned: 1, own: 1, foreign: 0, ownerFromArn: 1, unknown: 0, conflicting: 0 });
  });
});

describe("a scan's inventory", () => {
  const pool = new Pool({
    host: process.env.DB_HOST || 'localhost', port: parseInt(process.env.DB_PORT || '5432'), database: process.env.DB_NAME || 'platform_portal',
    user: process.env.DB_USER || 'postgres', password: process.env.DB_PASSWORD || 'postgres',
  });
  const orgs: string[] = [];
  const RESULTS = [
    result({ Arn: arn(MINE, 'own'), OwningAccountId: MINE }),
    result({ Arn: arn(OTHER, 'foreign'), OwningAccountId: OTHER }),
    result({ Arn: 'arn:aws:apigateway:us-east-1::/restapis/unnamed', Service: 'apigateway', CfnResourceType: 'AWS::ApiGateway::RestApi' }),
  ];
  let lines: string[];

  beforeAll(async () => { await ensureSharedFixtureTable(pool, 'aws_accounts'); });
  beforeEach(() => {
    lines = [];
    jest.spyOn(console, 'log').mockImplementation((...args) => { lines.push(args.join(' ')); });
    for (const level of ['warn', 'error'] as const) jest.spyOn(console, level).mockImplementation(() => {});
  });
  afterEach(() => { jest.restoreAllMocks(); });
  afterAll(async () => {
    await pool.query('DELETE FROM organizations WHERE id = ANY($1)', [orgs]);
    await pool.end();
  });

  /** Runs the step for a workspace with `accountCount` accounts; returns what is stored, by name, with its missing count. */
  async function inventory(accountCount: number | Error, stored: string[] = []): Promise<Record<string, number>> {
    const name = `v1b-owner-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const org = (await pool.query('INSERT INTO organizations (name, slug, display_name) VALUES ($1, $1, $1) RETURNING id::text AS id', [name])).rows[0].id;
    orgs.push(org);
    for (const value of stored) {
      await pool.query(`INSERT INTO aws_resources (organization_id, resource_arn, resource_id, resource_type, region, status) VALUES ($1, $2, $2, $3, $4, 'active')`,
        [org, value, value.includes('apigateway') ? 'api-gateway' : 'sqs', REGION]);
    }
    const count = jest.spyOn(accounts, 'countEligibleAwsAccounts');
    if (accountCount instanceof Error) count.mockRejectedValue(accountCount);
    else count.mockResolvedValue(accountCount);
    const ctx = {
      organizationId: org, region: REGION, awsAccountId: MINE,
      clients: { resourceExplorer: { send: async (command: unknown) => explorerBeforeSearch(command) ?? { Resources: RESULTS, Count: { Complete: true } } } },
      fenced: async (fn: (client: PoolClient) => Promise<unknown>) => {
        const client = await pool.connect();
        try {
          await client.query("SELECT set_config('app.current_organization_id', $1, false)", [org]);
          return await fn(client);
        } finally {
          await client.query("SELECT set_config('app.current_organization_id', '', false)");
          client.release();
        }
      },
      scan: { checkpoint: () => undefined }, totals: { created: 0, updated: 0 }, errors: [] as string[], warnings: [], ownListedArns: new Set<string>(),
    };
    await (new AWSResourceDiscoveryService(pool) as any).inventoryResourceExplorer(ctx, RE_RECONCILED_TYPES);
    expect(ctx.errors).toEqual([]);
    const { rows } = await pool.query('SELECT resource_arn, missing_scan_count FROM aws_resources WHERE organization_id = $1', [org]);
    return Object.fromEntries(rows.map((r) => [r.resource_arn.split(/[:/]/).pop(), r.missing_scan_count]));
  }
  const ownersLine = () => lines.filter((line) => line.includes('Resource Explorer owners'));

  it("one account: another account's resource is not stored; one with no named owner is, and is counted as the fallback", async () => {
    expect(await inventory(1)).toEqual({ own: 0, unnamed: 0 });
    expect(ownersLine()).toHaveLength(1);
    expect(ownersLine()[0]).toMatch(/returned=3 kept=2 own=1 foreign=1 owner_from_arn=0 unknown=1 conflicting=0 single_account_fallback=1 unknown_not_stored=0$/);
    // Counts only, and no other line counts the foreign one.
    expect(ownersLine()[0]).not.toMatch(/arn:|\d{12}\b/);
    expect(lines.join('\n')).toContain('(2 of this account indexed in us-east-1)');
  });

  it('two accounts: a resource with no named owner is not stored', async () => {
    expect(await inventory(2)).toEqual({ own: 0 });
    expect(ownersLine()[0]).toMatch(/single_account_fallback=0 unknown_not_stored=1$/);
  });

  it('the accounts cannot be counted: not stored, never guessed', async () => {
    expect(await inventory(new Error('placeholder'))).toEqual({ own: 0 });
  });

  it("a foreign ARN does not keep this account's own resource alive; one with no named owner stays present", async () => {
    // Stored earlier in this account under the same queue name as the foreign one, and the unnamed API.
    const after = await inventory(2, [arn(MINE, 'foreign'), 'arn:aws:apigateway:us-east-1::/restapis/unnamed']);
    expect(after).toEqual({ own: 0, foreign: 1, unnamed: 0 });
  });
});
