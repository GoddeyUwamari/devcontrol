/**
 * AWS account IDs in stored Ask AI questions and answers (RD-5), through the
 * real routes, authenticate, plan gate and Postgres. Only the model is a stub:
 *   - what is stored holds no full account ID, also on a cache hit;
 *   - what GET /nl-query/analytics returns holds none, also from a row stored
 *     before this rule, and that row is not changed;
 *   - a member of one workspace never reads another's questions;
 *   - the request to the AI provider goes through the account-ID guard.
 */
import fs from 'fs';
import path from 'path';
import { Pool } from 'pg';
import { createRoleGateHarness, ROLES, type RoleGateOrg } from './role-gate-harness';
import { ensureSharedFixtureTable } from './shared-fixture-tables';
import nlQueryRoutes from '../nl-query.routes';
import { NLQueryAnalyticsService } from '../../services/nl-query-analytics.service';
import { setModelClientForTests } from '../../services/ai/model-client';
import { setAccountReaderForTests } from '../../services/ai/account-id-guard';
import { fakeModel, msg, textBlock } from '../../services/ai/__tests__/fake-model';

const CONNECTED = '123456789012';
const NEVER_SEEN = '111122223333';
const FULL_ID = /\d{12}|\d{4}-\d{4}-\d{4}/;

const harness = createRoleGateHarness('ask-ai-ids');
const { pool } = harness;
/** The production application role: SELECT and INSERT on the table, nothing more. */
const asApp = new Pool({
  host: process.env.DB_HOST || 'localhost', port: parseInt(process.env.DB_PORT || '5432'), database: process.env.DB_NAME || 'platform_portal',
  user: process.env.DB_USER || 'postgres', password: process.env.DB_PASSWORD || 'postgres', max: 2, options: '-c role=devcontrol',
});
const service = new NLQueryAnalyticsService(asApp);
let a: RoleGateOrg;
let b: RoleGateOrg;
let logs: string[];

const ROW = { target: 'infrastructure', action: 'filter', filterCount: 1, confidence: 'high', wasCached: false, responseTime: 12 };
const store = (organizationId: string, query: string, over: Partial<typeof ROW> = {}) => service.logQuery({ organizationId, query, ...ROW, ...over });
/** A row as it was stored before this rule. */
const oldRow = (org: string, query: string, target = 'infrastructure', confidence = 'high') => pool.query(
  `INSERT INTO nl_query_analytics (organization_id, query, target, action, filter_count, confidence, was_cached, response_time)
   VALUES ($1, $2, $3, 'filter', 1, $4, false, 12)`, [org, query, target, confidence]);
const rowsOf = async (org: string) =>
  (await pool.query('SELECT * FROM nl_query_analytics WHERE organization_id = $1 ORDER BY created_at, id', [org])).rows;

async function analytics(org: RoleGateOrg, user = org.viewer, query = '') {
  const res = await harness.sendAs(org.orgId, user, 'GET', `/nl-query/analytics${query}`);
  const text = await res.text();
  return { status: res.status, text, data: JSON.parse(text).data };
}
const ask = (org: RoleGateOrg, query: string) => harness.sendAs(org.orgId, org.member, 'POST', '/nl-query/execute', { query });

/** The stored rows once there are `count`: the route doesn't wait for the insert. */
async function storedRows(org: string, count: number) {
  for (let tries = 0; tries < 100; tries += 1) {
    const rows = await rowsOf(org);
    if (rows.length >= count) return rows;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`fewer than ${count} questions were stored`);
}

function modelAnswers(...answers: string[]) {
  const fake = fakeModel(answers.map((text) => ({ message: msg([textBlock(text)]) })));
  setModelClientForTests(fake.client);
  return fake;
}
const answer = (target = 'infrastructure', action = 'filter', confidence = 'high') =>
  `TARGET: ${target}\nACTION: ${action}\nFILTERS: {"resourceType": "s3"}\nEXPLANATION: S3 buckets\nCONFIDENCE: ${confidence}\nPERIOD: none`;

beforeAll(async () => {
  await ensureSharedFixtureTable(pool, 'aws_accounts');
  [a, b] = [await harness.buildOrg(), await harness.buildOrg()];
  await harness.listen((app) => { app.use('/api/nl-query', nlQueryRoutes); });
});
beforeEach(() => {
  logs = [];
  for (const method of ['log', 'warn', 'error'] as const) {
    jest.spyOn(console, method).mockImplementation((...args: unknown[]) => { logs.push(args.map((x) => (x instanceof Error ? String(x.stack) : typeof x === 'string' ? x : JSON.stringify(x))).join(' ')); });
  }
});
afterEach(async () => {
  expect(logs.join('\n')).not.toMatch(/111122223333|123456789012|1111-2222-3333/);
  jest.restoreAllMocks();
  setModelClientForTests(undefined);
  setAccountReaderForTests(undefined);
  await pool.query('DELETE FROM nl_query_analytics WHERE organization_id = ANY($1)', [[a.orgId, b.orgId]]);
});
afterAll(async () => {
  await asApp.end();
  await harness.close(async (orgIds) => { await pool.query('DELETE FROM aws_accounts WHERE org_id = ANY($1)', [orgIds]); });
});

describe('what is stored', () => {
  it.each([
    ['plain', `buckets in ${NEVER_SEEN}`, 'buckets in ending 3333'],
    ['dashed', 'buckets in 1111-2222-3333', 'buckets in ending 3333'],
    ['inside a name', `is logs-${NEVER_SEEN}-prod public`, 'is logs-…3333-prod public'],
    ['letters touching', `show prod${NEVER_SEEN}`, 'show prod…3333'],
    ['inside an ARN', `show arn:aws:iam::${NEVER_SEEN}:role/x`, 'show arn:aws:iam::…3333:role/x'],
  ])('a question with an account ID, %s: stored shortened', async (_form, question, stored) => {
    await store(a.orgId, question);
    const [row] = await rowsOf(a.orgId);
    expect(row.query).toBe(stored);
  });

  it("the model's own words are stored shortened; the numbers are stored as they are", async () => {
    await store(a.orgId, 'x', { target: `account ${NEVER_SEEN}`, action: 'open 1111-2222-3333', confidence: `c${NEVER_SEEN}`, filterCount: 3, responseTime: 2_000_000_000 });
    const [row] = await rowsOf(a.orgId);
    expect(row).toMatchObject({ target: 'account ending 3333', action: 'open ending 3333', confidence: 'c…3333', filter_count: 3, response_time: 2_000_000_000, was_cached: false });
  });

  it('a numeric field reaches the database as the same number, whatever its digits', async () => {
    const query = jest.fn(async (_sql: string, _values: unknown[]) => ({ rows: [] }));
    await new NLQueryAnalyticsService({ query } as unknown as Pool)
      .logQuery({ organizationId: a.orgId, query: 'x', ...ROW, filterCount: Number(NEVER_SEEN), responseTime: Number(CONNECTED) });
    expect(query.mock.calls[0][1]).toEqual([a.orgId, 'x', 'infrastructure', 'filter', 111122223333, 'high', false, 123456789012]);
    logs = []; // the duration, a number, is logged
  });

  it('text without an account ID is stored byte for byte', async () => {
    const question = 'is i-1234567890abcdef0 over $100, 11111111-2222-4333-8444-555555555555?';
    await store(a.orgId, question);
    expect((await rowsOf(a.orgId))[0].query).toBe(question);
  });
});

describe('POST /nl-query/execute, end to end', () => {
  it('a new question and its cache hit are both stored shortened, and the answer is the same', async () => {
    const fake = modelAnswers(answer(`infrastructure`));
    const question = `s3 buckets in ${NEVER_SEEN}`;
    const first = await ask(a, question);
    const second = await ask(a, question);
    expect([first.status, second.status]).toEqual([200, 200]);
    const [one, two] = [((await first.json()) as any).data, ((await second.json()) as any).data];
    expect(one.data.type).toBe('resources');
    expect([two.intent, two.data]).toEqual([one.intent, one.data]);
    expect(fake.requests).toHaveLength(1);

    const rows = await storedRows(a.orgId, 2);
    expect(rows.map((r) => r.was_cached).sort()).toEqual([false, true]);
    expect(rows.map((r) => r.query)).toEqual(['s3 buckets in ending 3333', 's3 buckets in ending 3333']);
  });

  it('an account ID in the model answer is neither stored nor returned by analytics', async () => {
    modelAnswers(answer(`acct ${NEVER_SEEN}`, `go ${NEVER_SEEN}`, `h${NEVER_SEEN}`));
    await ask(a, 'list my s3 buckets please');
    const [row] = await storedRows(a.orgId, 1);
    expect([row.target, row.action, row.confidence]).toEqual(['acct ending 3333', 'go ending 3333', 'h…3333']);
    expect((await analytics(a)).text).not.toMatch(FULL_ID);
  });

  it('the provider gets only what the account-ID guard returns, and nothing when the guard refuses', async () => {
    await pool.query(
      `INSERT INTO aws_accounts (org_id, role_arn, account_id, nickname, external_id, region, connected_at, status)
       VALUES ($1, $2, $3, 'main', 'ext', 'us-east-1', NOW(), 'active')`, [a.orgId, `arn:aws:iam::${CONNECTED}:role/x`, CONNECTED]);
    // As connect does: the guard refuses a connection whose account isn't recorded here too.
    await pool.query(`INSERT INTO workspace_aws_accounts (organization_id, aws_account_id, state, is_primary, first_seen_source) VALUES ($1, $2, 'connected', true, 'connect')`, [a.orgId, CONNECTED]);
    const fake = modelAnswers(answer());
    await ask(a, `buckets of ${CONNECTED} and 1234 5678 9012`);
    expect(fake.requests).toHaveLength(1);
    const payload = JSON.stringify(fake.requests[0].body);
    expect(payload).toContain('buckets of ending 9012 and ending 9012');
    expect(payload).not.toMatch(/123456789012|1234 5678 9012/);
    await storedRows(a.orgId, 1);

    setAccountReaderForTests(async () => { throw new Error('down'); });
    const refused = modelAnswers(answer());
    const res = await ask(a, `other buckets of ${CONNECTED}`);
    expect(((await res.json()) as any).data.data.outcome).toBe('unavailable');
    expect(refused.requests).toHaveLength(0);
    expect(await rowsOf(a.orgId)).toHaveLength(1);
  });
});

describe('GET /nl-query/analytics', () => {
  it('every role reads the top questions shortened, rows stored before this rule included, and those rows do not change', async () => {
    await oldRow(a.orgId, `buckets in ${NEVER_SEEN}`, `t ${NEVER_SEEN}`, `c${NEVER_SEEN}`);
    await oldRow(a.orgId, 'show logs-1111-2222-3333-prod');
    await oldRow(a.orgId, `arn:aws:iam::${CONNECTED}:role/x`);
    const before = await rowsOf(a.orgId);
    for (const role of ROLES) {
      const { status, text, data } = await analytics(a, a[role]);
      expect(status).toBe(200);
      expect(data.topQueries.map((q: { query: string }) => q.query).sort()).toEqual(['arn:aws:iam::…9012:role/x', 'buckets in ending 3333', 'show logs-…3333-prod']);
      expect(data.topTargets).toEqual([{ target: 'infrastructure', count: 2 }, { target: 't ending 3333', count: 1 }]);
      expect(data.confidenceDistribution).toEqual({ high: 2, medium: 0, low: 0, 'c…3333': 1 });
      expect(text).not.toMatch(/\d{12}|\d{4}-\d{4}-\d{4}/);
    }
    expect(await rowsOf(a.orgId)).toEqual(before);
    expect(before.filter((r) => /\d{12}/.test(r.query))).toHaveLength(2);
  });

  it('questions that read the same once shortened are one line, counts added, highest first', async () => {
    for (let i = 0; i < 3; i += 1) await oldRow(a.orgId, 'ec2 instances');
    for (let i = 0; i < 2; i += 1) await oldRow(a.orgId, `buckets in ${NEVER_SEEN}`);
    await oldRow(a.orgId, 'buckets in 1111-2222-3333');
    await store(a.orgId, `buckets in ${NEVER_SEEN}`);
    const { data } = await analytics(a);
    expect(data.topQueries).toEqual([{ query: 'buckets in ending 3333', count: 4 }, { query: 'ec2 instances', count: 3 }]);
    expect(data).toMatchObject({ totalQueries: 7, avgResponseTime: 12, cacheHitRate: 0 });
  });

  it("a member never reads another workspace's questions, whatever they send", async () => {
    await oldRow(a.orgId, 'question of workspace a');
    await oldRow(b.orgId, 'question of workspace b', 'only-in-b');
    const id = b.orgId;
    for (const query of ['', `?organizationId=${id}&organization_id=${id}&orgId=${id}&org_id=${id}&workspaceId=${id}`, `?days=9999&organizationId[]=${id}`]) {
      for (const role of ROLES) {
        const { status, text, data } = await analytics(a, a[role], query);
        expect(status).toBe(200);
        expect(data.topQueries).toEqual([{ query: 'question of workspace a', count: 1 }]);
        expect(data.totalQueries).toBe(1);
        expect(text).not.toMatch(/workspace b|only-in-b/);
      }
    }
    await analytics(a);
    const spoofed = await fetch(`${harness.url()}/nl-query/analytics`, { headers: { Authorization: 'Bearer test-token', 'X-Organization-Id': id, 'X-Org-Id': id } });
    expect(await spoofed.text()).not.toMatch(/workspace b|only-in-b/);
    // A token that names the other workspace, without a membership there.
    const outsider = await harness.sendAs(b.orgId, a.owner, 'GET', '/nl-query/analytics');
    expect([401, 403]).toContain(outsider.status);
    expect(await outsider.text()).not.toMatch(/workspace [ab]/);
    expect((await analytics(b)).data.topQueries).toEqual([{ query: 'question of workspace b', count: 1 }]);
  });
});

it('only the analytics service names the table in a statement, and every statement it reads with names the workspace', () => {
  const src = path.join(__dirname, '..', '..');
  const files = (fs.readdirSync(src, { recursive: true }) as string[]).filter((f) => f.endsWith('.ts') && !f.includes('__tests__'));
  const users = files.filter((f) => /(FROM|INTO|UPDATE|JOIN|TABLE)\s+(public\.)?nl_query_analytics/i.test(fs.readFileSync(path.join(src, f), 'utf8')));
  expect(users).toEqual([path.join('services', 'nl-query-analytics.service.ts')]);
  const source = fs.readFileSync(path.join(src, users[0]), 'utf8');
  const reads = [...source.matchAll(/`([^`]*FROM nl_query_analytics[^`]*)`/g)].map((m) => m[1]);
  expect(reads).toHaveLength(6);
  for (const sql of reads) expect(sql).toMatch(/WHERE organization_id = \$1/);
  expect(source).not.toMatch(/\b(UPDATE|DELETE FROM)\s+(public\.)?nl_query_analytics/i);
});
