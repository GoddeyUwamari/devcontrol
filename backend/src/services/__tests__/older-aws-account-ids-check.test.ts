/**
 * scripts/sql/older_aws_account_ids_check.sql (AI-guard older account IDs, D-6):
 * the founder-run release check, run as the file is, on rows whose counts are known.
 *
 * Each test's own session has temporary tables with the names the file reads and
 * the real tables' columns and types. PostgreSQL looks there first, so no real row
 * is read or written, and the tables are gone when the session ends. Only psql's
 * own \pset line is left out. Placeholders only.
 */
import { Client, type QueryResult } from 'pg';
import * as fs from 'fs';
import * as path from 'path';

const FILE = fs.readFileSync(path.join(__dirname, '../../../../scripts/sql/older_aws_account_ids_check.sql'), 'utf8');
const SQL = FILE.replace(/^\\pset footer off$/m, '');

const A = '111122223333';
const B = '444455556666';
const C = '123456789012';
const role = (account: string) => `arn:aws:iam::${account}:role/DevControlRole`;
const ORG = '11111111-1111-1111-1111-111111111111';
const OTHER = '22222222-2222-2222-2222-222222222222';
const CLOSED = '33333333-3333-3333-3333-333333333333';
const DEMO = '44444444-4444-4444-4444-444444444444';

/** Lines 4 to 12: the plain tables with an organization and an account column. */
const PLAIN = ['aws_account_regions', 'aws_scan_leases', 'resource_discovery_jobs', 'resource_telemetry_observations', 'observability_collection_scopes',
  'aws_preserved_customer_decisions', 'cost_anomaly_runs', 'cost_anomaly_days', 'cost_anomaly_credit_evidence'];
const SOURCES = ['aws_accounts.account_id', 'aws_accounts.role_arn', 'audit_logs.metadata', ...PLAIN, 'for information: aws_resources.resource_arn'];

interface Line { n: number; source: string; ids: number; not_recorded: number; workspaces: number; malformed: number; verdict: string }
interface Scratch {
  connection(org: string, account: string | null, roleArn?: string): Promise<unknown>;
  record(org: string, account: string): Promise<unknown>;
  named(table: string, org: string, account: string): Promise<unknown>;
  q(sql: string, values?: unknown[]): Promise<QueryResult>;
  /** Runs the file: its first result, the 13 lines, and the one verdict they all carry. */
  check(): Promise<{ first: Record<string, unknown>; lines: Line[]; verdict: string }>;
}

async function scratch(fn: (db: Scratch) => Promise<void>): Promise<void> {
  const client = new Client({
    host: process.env.DB_HOST || 'localhost', port: parseInt(process.env.DB_PORT || '5432'), database: process.env.DB_NAME || 'platform_portal',
    user: process.env.DB_USER || 'postgres', password: process.env.DB_PASSWORD || 'postgres',
  });
  await client.connect();
  const q = (sql: string, values?: unknown[]) => client.query(sql, values);
  try {
    for (const table of ['organizations', 'workspace_aws_accounts', 'audit_logs', 'aws_resources', ...PLAIN]) {
      await q(`CREATE TEMP TABLE ${table} AS SELECT * FROM public.${table} WHERE false`);
    }
    // CI's bootstrap has no aws_accounts.
    await q('CREATE TEMP TABLE aws_accounts (org_id UUID, role_arn TEXT, account_id VARCHAR(32))');
    for (const [id, closed, demo] of [[ORG, false, false], [OTHER, false, false], [CLOSED, true, false], [DEMO, false, true]] as const) {
      await q('INSERT INTO organizations (id, deleted_at, is_demo) VALUES ($1, CASE WHEN $2 THEN now() END, $3)', [id, closed, demo]);
    }
    await fn({
      q,
      connection: (org, account, roleArn = role(account ?? '')) => q('INSERT INTO aws_accounts (org_id, role_arn, account_id) VALUES ($1, $2, $3)', [org, roleArn, account]),
      record: (org, account) => q('INSERT INTO workspace_aws_accounts (organization_id, aws_account_id) VALUES ($1, $2)', [org, account]),
      named: (table, org, account) => q(`INSERT INTO ${table} (organization_id, aws_account_id) VALUES ($1, $2)`, [org, account]),
      check: async () => {
        const results = (await client.query(SQL)) as unknown as QueryResult[];
        const [first, lines] = results.filter((r) => r.command === 'SELECT').map((r) => r.rows);
        const numbers = lines.map((l) => ({ ...l, ids: Number(l.ids), not_recorded: Number(l.not_recorded), workspaces: Number(l.workspaces), malformed: Number(l.malformed) }));
        const verdicts = [...new Set(numbers.map((l) => l.verdict))];
        expect(verdicts).toHaveLength(1);
        return { first: first[0], lines: numbers, verdict: verdicts[0] };
      },
    });
  } finally {
    await client.end();
  }
}
/** [ids, not_recorded, workspaces, malformed] of each line that isn't all 0, by line number. */
const counts = (lines: Line[]) => Object.fromEntries(lines.filter((l) => l.ids + l.not_recorded + l.workspaces + l.malformed > 0)
  .map((l) => [l.n, [l.ids, l.not_recorded, l.workspaces, l.malformed]]));

describe('older_aws_account_ids_check.sql', () => {
  it('has the one psql line the test leaves out, and nothing else of psql', () => {
    expect(SQL).not.toBe(FILE);
    expect(SQL.replace(/--[^\n]*/g, '')).not.toContain('\\');
  });

  it('valid and recorded everywhere, in two workspaces: 13 lines, exact counts, PASS, and no identifier in the result', () => scratch(async (db) => {
    for (const [org, account] of [[ORG, A], [OTHER, B]]) {
      await db.connection(org, account);
      await db.record(org, account);
      await db.q("INSERT INTO audit_logs (organization_id, metadata) VALUES ($1, jsonb_build_object('awsAccountId', $2::text)), ($1, '{}')", [org, account]);
      for (const table of PLAIN) await db.named(table, org, account);
    }
    await db.record(ORG, C); // an earlier account: recorded, and still named in a table
    await db.named('cost_anomaly_days', ORG, C);
    const { first, lines, verdict } = await db.check();
    expect(first).toMatchObject({ sees_all_rows: true, read_only: true, recorded_accounts: '3' });
    expect(lines.map((l) => [l.n, l.source])).toEqual(SOURCES.map((source, i) => [i + 1, source]));
    expect(counts(lines)).toEqual({ ...Object.fromEntries([...Array(12).keys()].map((i) => [i + 1, [2, 0, 0, 0]])), 11: [3, 0, 0, 0] });
    expect(verdict).toBe('PASS');
    expect(JSON.stringify([first, lines])).not.toMatch(/\d{5}|arn:|1111-1111/);
  }));

  it('the tables disagree: a connection not recorded, or recorded for another workspace only: exact counts, FAIL', () => scratch(async (db) => {
    await db.connection(ORG, A);
    await db.connection(OTHER, B);
    await db.record(OTHER, B);
    await db.record(OTHER, A); // the other workspace's record doesn't count for ORG
    const { lines, verdict } = await db.check();
    expect(counts(lines)).toEqual({ 1: [2, 1, 1, 0], 2: [2, 1, 1, 0] });
    expect(verdict).toBe('FAIL');
  }));

  it.each([
    ['missing', null, 'placeholder-role', { 1: [1, 0, 0, 1], 2: [1, 0, 0, 1] }],
    ['malformed', A.slice(0, 11), role(A.slice(0, 11)), { 1: [1, 0, 0, 1], 2: [1, 0, 0, 1] }],
    ['malformed, while the role names the recorded account', A.slice(0, 11), role(A), { 1: [1, 0, 0, 1], 2: [2, 0, 0, 0] }],
    ['valid, while the role ARN is malformed', A, role('1'), { 1: [2, 0, 0, 0], 2: [1, 0, 0, 1] }],
  ])("a connection's account ID is %s: nothing is unrecorded, and it still fails", (_name, account, roleArn, expected) => scratch(async (db) => {
    await db.connection(ORG, account, roleArn);
    await db.record(ORG, A);
    await db.connection(OTHER, B);
    await db.record(OTHER, B);
    const { lines, verdict } = await db.check();
    expect(counts(lines)).toEqual(expected);
    expect(verdict).toBe('FAIL');
  }));

  it.each(['audit_logs', ...PLAIN])('an earlier account named only in %s and not recorded: counted on its line, FAIL', (table) => scratch(async (db) => {
    if (table === 'audit_logs') await db.q("INSERT INTO audit_logs (organization_id, metadata) VALUES ($1, jsonb_build_object('awsAccountId', $2::text))", [ORG, C]);
    else await db.named(table, ORG, C);
    const { lines, verdict } = await db.check();
    expect(counts(lines)).toEqual({ [table === 'audit_logs' ? 3 : 4 + PLAIN.indexOf(table)]: [1, 1, 1, 0] });
    expect(verdict).toBe('FAIL');
  }));

  it('for information only: malformed values outside the connections, and accounts in resource ARNs: PASS', () => scratch(async (db) => {
    await db.named('cost_anomaly_runs', ORG, '1111');
    await db.q('INSERT INTO aws_resources (organization_id, resource_arn) VALUES ($1, $2)', [ORG, `arn:aws:sqs:us-east-1:${C}:jobs`]);
    const { lines, verdict } = await db.check();
    expect(counts(lines)).toEqual({ 10: [0, 0, 0, 1], 13: [1, 1, 1, 0] });
    expect(verdict).toBe('PASS');
  }));

  it('the demo and a closed workspace are left out, whatever their rows hold: PASS', () => scratch(async (db) => {
    await db.connection(DEMO, A);
    await db.connection(CLOSED, 'not-an-id');
    const { lines, verdict } = await db.check();
    expect(counts(lines)).toEqual({});
    expect(verdict).toBe('PASS');
  }));

  it('not a superuser, so rows could be hidden: FAIL although every count is 0', () => scratch(async (db) => {
    await db.q('GRANT SELECT ON ALL TABLES IN SCHEMA pg_temp TO devcontrol');
    await db.q('SET ROLE devcontrol');
    const { first, lines, verdict } = await db.check();
    expect(first.sees_all_rows).toBe(false);
    expect(counts(lines)).toEqual({});
    expect(verdict).toBe('FAIL');
  }));
});
