/**
 * The outbound account-ID guard with the real database: its read of both account
 * tables, the trigger that saves an old ID (admin migration 202701051200), and
 * account switches before, during and after AI requests. The app connects as
 * `devcontrol`, so row security applies to it. No network: a recording model client.
 *
 * Serial (jest.serial-files.js): it attaches the trigger to aws_accounts, renames
 * workspace_aws_accounts and puts both back, and lends devcontrol the privileges
 * production gives it but CI's bootstrap does not. Placeholders only; leftover
 * rows holding them are removed first, because an account can be connected once.
 */
import fs from 'fs';
import path from 'path';
import { Client, Pool, type PoolClient } from 'pg';
import { pool as appPool } from '../../../config/database';
import { ACCOUNT_READ_TIMEOUT_MS } from '../account-id-guard';
import { ROUTE_CONFIG, runModel, setModelClientForTests, streamModelText, type AIRoute } from '../model-client';
import type { ModelOutcome } from '../model-response';
import { encodeUntrusted } from '../evidence/render';
import { ensureSharedFixtureTable } from '../../../routes/__tests__/shared-fixture-tables';
import { fakeModel, msg, textBlock } from './fake-model';

const MIGRATION = path.join(__dirname, '../../../../../database/migrations-admin/202701051200_save_old_aws_account_ids');
const A = '111122223333';
const B = '444455556666';
const C = '123456789012';
const ALL = [A, B, C];
const role = (account: string) => `arn:aws:iam::${account}:role/DevControlRole`;
const dashed = (account: string) => account.replace(/(\d{4})(?=\d)/g, '$1-');

const config = {
  host: process.env.DB_HOST || 'localhost', port: parseInt(process.env.DB_PORT || '5432'), database: process.env.DB_NAME || 'platform_portal',
  user: process.env.DB_USER || 'postgres', password: process.env.DB_PASSWORD || 'postgres',
};
const admin = new Pool(config);
const lent: string[] = [];
let attachedHere = false;
let org: string;
let other: string;
let logs: string[];

const clear = async () => {
  // By workspace too: a failed test can leave a row whose account ID is malformed.
  await admin.query("DELETE FROM aws_accounts WHERE account_id = ANY($1) OR org_id IN (SELECT id FROM organizations WHERE slug LIKE 'guard-db-%')", [ALL]);
  await admin.query("DELETE FROM organizations WHERE slug LIKE 'guard-db-%'"); // their account rows go with them
};
async function workspace({ demo = false } = {}): Promise<string> {
  const slug = `guard-db-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  return (await admin.query('INSERT INTO organizations (name, slug, display_name, is_demo) VALUES ($1, $1, $1, $2) RETURNING id', [slug, demo])).rows[0].id;
}
/** As connect does it: both tables. */
async function connect(id: string, account: string): Promise<void> {
  await admin.query("INSERT INTO aws_accounts (org_id, role_arn, account_id, status) VALUES ($1, $2, $3, 'active')", [id, role(account), account]);
  await admin.query("INSERT INTO workspace_aws_accounts (organization_id, aws_account_id, state, is_primary, first_seen_source) VALUES ($1, $2, 'connected', true, 'connect')", [id, account]);
}
type Queryable = { query(sql: string, values?: unknown[]): Promise<any> };
/** The account-switch runbook's A4, steps 1 to 3 (undo: the same, the other way). */
async function runbookSwitch(db: Queryable, id: string, to: string): Promise<void> {
  await db.query("UPDATE workspace_aws_accounts SET state = 'disconnected', is_primary = false, disconnected_at = now(), updated_at = now() WHERE organization_id = $1 AND state = 'connected'", [id]);
  await db.query('UPDATE aws_accounts SET account_id = $2, role_arn = $3 WHERE org_id = $1', [id, to, role(to)]);
  await db.query(`INSERT INTO workspace_aws_accounts AS w (organization_id, aws_account_id, state, is_primary, first_connected_at, first_seen_source) VALUES ($1, $2, 'connected', true, now(), 'switch')
                  ON CONFLICT (organization_id, aws_account_id) DO UPDATE SET state = 'connected', is_primary = true, disconnected_at = NULL, updated_at = now()`, [id, to]);
}
/** Changed by hand, without the runbook: only the trigger records the old account. */
const handEdit = (db: Queryable, id: string, to: string) => db.query('UPDATE aws_accounts SET account_id = $2, role_arn = $3 WHERE org_id = $1', [id, to, role(to)]);
const record = (id: string, account: string) => admin.query("INSERT INTO workspace_aws_accounts (organization_id, aws_account_id, state, first_seen_source) VALUES ($1, $2, 'disconnected', 'switch') ON CONFLICT DO NOTHING", [id, account]);

/** Every kind of place an account ID reaches a prompt from. */
const evidence = (account: string) => [
  `bucket cdk-assets-${account}-us-east-1`,
  `queue https://sqs.us-east-1.amazonaws.com/${account}/jobs`,
  `finding: Role in account ${account} has no MFA`,
  `Is ${dashed(account)} still billed? And ${account}?`,
  `arn:aws:iam::${account}:role/x arn:aws:sqs:us-east-1:${account}:q`,
  encodeUntrusted([{ field: 'bucket', text: `${'x'.repeat(188)}-${account}` }]), // cut after 11 digits
].join('\n');
const leaks = (text: string) => ALL.filter((id) => new RegExp(`${id}|${dashed(id)}|${id.slice(0, 11)}`).test(text));

function model(count = 1) {
  const fake = fakeModel(Array.from({ length: count }, () => ({ message: msg([textBlock('ok')]) })));
  setModelClientForTests(fake.client);
  return fake;
}
async function send(route: AIRoute, id: string, content: string): Promise<ModelOutcome> {
  const input = { organizationId: id, messages: [{ role: 'user' as const, content }] };
  if (route !== 'chat') return (await runModel(route, 'guard_db_test', input, () => ({ ok: true, value: 1 }))).outcome;
  const stream = streamModelText(route, 'guard_db_test', input);
  let step = await stream.next();
  while (!step.done) step = await stream.next();
  return step.value;
}
const REFUSED = { kind: 'error', code: 'privacy_guard' };
const idle = async () => {
  for (let i = 0; i < 100 && appPool.idleCount !== appPool.totalCount; i += 1) await new Promise((r) => setTimeout(r, 20));
  return appPool.totalCount - appPool.idleCount;
};
/** Changes, or delays, the guard's statements on their way to the database. */
function intercept(change: (sql: string) => string | Promise<string>): void {
  const real = appPool.connect.bind(appPool) as () => Promise<PoolClient>;
  jest.spyOn(appPool, 'connect').mockImplementation((async () => {
    const client = await real();
    const query = client.query;
    const release = client.release;
    client.query = (async (sql: string, ...rest: unknown[]) => (query as (...a: unknown[]) => unknown).call(client, await change(sql), ...rest)) as never;
    client.release = ((err?: Error) => { client.query = query; client.release = release; return release.call(client, err); }) as never;
    return client;
  }) as never);
}

beforeAll(async () => {
  expect(appPool.totalCount).toBe(0);
  Object.assign((appPool as unknown as { options: object }).options, { options: '-c role=devcontrol' });
  await ensureSharedFixtureTable(admin, 'aws_accounts');
  for (const table of ['aws_accounts', 'organizations']) {
    if ((await admin.query("SELECT has_table_privilege('devcontrol', $1, 'SELECT') AS held", [table])).rows[0].held) continue;
    await admin.query(`GRANT SELECT ON ${table} TO devcontrol`);
    lent.push(table);
  }
  attachedHere = (await admin.query("SELECT 1 FROM pg_trigger WHERE tgrelid = 'aws_accounts'::regclass AND tgname = 'aws_accounts_save_old_account_id'")).rows.length === 0;
  if (attachedHere) {
    const client = await admin.connect();
    try {
      await client.query('BEGIN');
      const ledger = (await client.query("SELECT checksum FROM schema_migrations WHERE migration_name = '202701051200_save_old_aws_account_ids.sql'")).rows[0];
      await client.query(fs.readFileSync(`${MIGRATION}_rollback.sql`, 'utf8'));
      await client.query(fs.readFileSync(`${MIGRATION}.sql`, 'utf8'));
      if (ledger) await client.query("INSERT INTO schema_migrations (migration_name, checksum) VALUES ('202701051200_save_old_aws_account_ids.sql', $1)", [ledger.checksum]);
      await client.query('COMMIT');
    } finally {
      client.release();
    }
  }
});
afterAll(async () => {
  await clear();
  if (attachedHere) await admin.query('DROP TRIGGER aws_accounts_save_old_account_id ON aws_accounts');
  for (const table of lent) await admin.query(`REVOKE SELECT ON ${table} FROM devcontrol`);
  await admin.end();
});
beforeEach(async () => {
  logs = [];
  for (const method of ['log', 'warn', 'error'] as const) jest.spyOn(console, method).mockImplementation((...args: unknown[]) => { logs.push(args.map(String).join(' ')); });
  await clear();
  org = await workspace();
  other = await workspace();
});
afterEach(async () => {
  setModelClientForTests(undefined);
  jest.restoreAllMocks();
  expect(leaks(logs.join('\n'))).toEqual([]);
});

describe('an earlier account stays hidden', () => {
  const histories: Array<[string, () => Promise<unknown>]> = [
    ['the runbook switch', async () => { await connect(org, A); await runbookSwitch(admin, org, B); }],
    ['a switch and its undo', async () => { await connect(org, A); await runbookSwitch(admin, org, B); await runbookSwitch(admin, org, A); }],
    ['a change by hand, then recorded', async () => { await connect(org, A); await admin.query('DELETE FROM workspace_aws_accounts WHERE organization_id = $1', [org]); await handEdit(admin, org, B); await record(org, B); }],
    ['the row deleted by hand', async () => { await connect(org, B); await admin.query('DELETE FROM workspace_aws_accounts WHERE organization_id = $1', [org]); await handEdit(admin, org, A); await record(org, A); await admin.query('DELETE FROM aws_accounts WHERE org_id = $1', [org]); }],
  ];
  it.each(histories)('%s', async (_name, arrange) => {
    await arrange();
    const fake = model();
    expect((await send('chat', org, `${evidence(A)}\n${evidence(B)}`)).kind).toBe('text');
    expect(leaks(JSON.stringify(fake.requests[0].body))).toEqual([]);
  });

  it.each(Object.keys(ROUTE_CONFIG) as AIRoute[])('route %s: three accounts one after another, in every kind of text', async (route) => {
    await connect(org, A);
    await runbookSwitch(admin, org, B);
    await runbookSwitch(admin, org, C);
    const fake = model();
    expect((await send(route, org, ALL.map(evidence).join('\n'))).kind).toBe('text');
    const sent = JSON.stringify(fake.requests[0].body);
    expect(leaks(sent)).toEqual([]);
    for (const last4 of ['3333', '6666', '9012']) {
      for (const shown of [`cdk-assets-…${last4}-us-east-1`, `amazonaws.com/…${last4}/jobs`, `in account ending ${last4} has`, `Is ending ${last4} still`, `arn:aws:iam::…${last4}:role/x`]) expect(sent).toContain(shown);
    }
  });

  it('a closed connection of an open workspace, and one whose workspace row was retired', async () => {
    await connect(org, A);
    await admin.query("UPDATE aws_accounts SET status = 'disconnected' WHERE org_id = $1", [org]);
    await admin.query("UPDATE workspace_aws_accounts SET state = 'disconnected', is_primary = false WHERE organization_id = $1", [org]);
    const fake = model();
    await send('report', org, evidence(A));
    expect(leaks(JSON.stringify(fake.requests[0].body))).toEqual([]);
  });

  it("only this workspace's accounts: another's is neither read nor hidden, and the demo's placeholder is no mismatch", async () => {
    await connect(org, A);
    await connect(other, B);
    const fake = model(2);
    await send('anomaly', org, `logs-${A} logs-${B}`);
    expect(fake.requests[0].body.messages[0].content).toBe(`logs-…3333 logs-${B}`);
    await admin.query('DELETE FROM aws_accounts WHERE org_id = $1', [org]);
    if ((await admin.query('SELECT 1 FROM organizations WHERE is_demo')).rows.length > 0) return;
    const demo = await workspace({ demo: true });
    await admin.query("INSERT INTO aws_accounts (org_id, role_arn, account_id, status) VALUES ($1, $2, $3, 'active')", [demo, role(A), A]);
    expect((await send('anomaly', demo, `logs-${A}`)).kind).toBe('text');
    expect(fake.requests[1].body.messages[0].content).toBe('logs-…3333');
  });
});

describe('a connection whose account ID is malformed (founder ruling M1)', () => {
  /** A row from before the trigger: only with the trigger off can one be written now. */
  const stuck = async (id: string) => {
    const db = await admin.connect();
    try {
      await db.query('BEGIN');
      await db.query('ALTER TABLE aws_accounts DISABLE TRIGGER aws_accounts_save_old_account_id');
      await db.query("UPDATE aws_accounts SET account_id = $2, role_arn = 'placeholder-role' WHERE org_id = $1", [id, B.slice(0, 11)]);
      await db.query('ALTER TABLE aws_accounts ENABLE TRIGGER aws_accounts_save_old_account_id');
      await db.query('COMMIT');
    } finally {
      await db.query('ROLLBACK').catch(() => undefined);
      db.release();
    }
  };
  const recorded = async (id: string) => (await admin.query('SELECT aws_account_id FROM workspace_aws_accounts WHERE organization_id = $1 ORDER BY 1', [id])).rows.map((r) => r.aws_account_id);

  it.each(['corrected', 'deleted'])('stops AI; once %s, AI works and hides every account the workspace had; another workspace is not touched', async (how) => {
    await connect(org, A);
    await connect(other, C);
    await stuck(org);
    const none = model();
    expect(await send('chat', org, evidence(A))).toMatchObject(REFUSED);
    expect(none.requests).toHaveLength(0);

    if (how === 'corrected') await handEdit(admin, org, B);
    else await admin.query('DELETE FROM aws_accounts WHERE org_id = $1', [org]);
    const own = how === 'corrected' ? [A, B] : [A];
    expect(await recorded(org)).toEqual(own);
    expect(await recorded(other)).toEqual([C]);
    const fake = model(2);
    expect((await send('chat', org, own.map(evidence).join('\n'))).kind).toBe('text');
    expect(leaks(JSON.stringify(fake.requests[0].body))).toEqual([]);
    // The other workspace: its own account hidden, this one's neither read nor hidden.
    expect((await send('anomaly', other, `logs-${C} logs-${B}`)).kind).toBe('text');
    expect(fake.requests[1].body.messages[0].content).toBe(`logs-…9012 logs-${B}`);
  });
});

describe('an AI request and a switch at the same moment', () => {
  const HANDS: Array<[string, (db: Queryable, to: string) => Promise<unknown>]> = [
    ['runbook switch', (db, to) => runbookSwitch(db, org, to)],
    ['change by hand', async (db, to) => { await handEdit(db, org, to); await db.query("INSERT INTO workspace_aws_accounts (organization_id, aws_account_id, state, first_seen_source) VALUES ($1, $2, 'disconnected', 'switch') ON CONFLICT DO NOTHING", [org, to]); }],
  ];
  it.each(HANDS)('%s: evidence gathered, then committed, rolled back or still open when the guard reads', async (_name, change) => {
    for (const end of ['COMMIT', 'ROLLBACK', 'open']) {
      await clear();
      org = await workspace();
      await connect(org, A);
      const prompt = evidence(A); // gathered before the switch
      const db = await admin.connect();
      try {
        await db.query('BEGIN');
        await change(db, B);
        if (end !== 'open') await db.query(end);
        const fake = model();
        expect((await send('chat', org, prompt)).kind).toBe('text');
        expect(leaks(JSON.stringify(fake.requests[0].body))).toEqual([]);
      } finally {
        await db.query('ROLLBACK').catch(() => undefined);
        db.release();
      }
    }
  });

  it('many requests while the account changes again and again: none names an account, and none is refused', async () => {
    await connect(org, A);
    const fake = model(60);
    let switching = true;
    const switches = (async () => {
      for (const to of [B, C, A, B, C, A]) {
        const db = await admin.connect();
        try {
          await db.query('BEGIN');
          await runbookSwitch(db, org, to);
          await new Promise((r) => setTimeout(r, 15));
          await db.query('COMMIT');
        } finally {
          db.release();
        }
      }
      switching = false;
    })();
    const outcomes: ModelOutcome[] = [];
    while (switching && outcomes.length < 60) {
      // What evidence gathered now would name: the account connected at this moment.
      const { account_id: now } = (await admin.query('SELECT account_id FROM aws_accounts WHERE org_id = $1', [org])).rows[0];
      outcomes.push(...await Promise.all((['chat', 'report', 'nl_parse', 'dashboard_summary'] as const).map((route) => send(route, org, evidence(now)))));
    }
    await switches;
    expect(outcomes.length).toBeGreaterThan(8);
    expect(outcomes.filter((o) => o.kind !== 'text')).toEqual([]);
    expect(fake.requests.flatMap((r) => leaks(JSON.stringify(r.body)))).toEqual([]);
  });
});

describe('nothing is sent unless the whole set was read and checked in time', () => {
  const refused = async (reason: string) => {
    const fake = model();
    const started = Date.now();
    expect(await send('chat', org, evidence(A))).toMatchObject(REFUSED);
    expect(fake.requests).toHaveLength(0);
    expect(logs.join('\n')).toContain(`"reason":"${reason}"`);
    expect(await idle()).toBe(0); // the connection was returned or closed
    expect(Date.now() - started).toBeLessThan(ACCOUNT_READ_TIMEOUT_MS + 1_500);
  };
  beforeEach(() => connect(org, A));

  it('the tables disagree: the connection was changed by hand and the new account was never recorded', async () => {
    await handEdit(admin, org, B);
    await refused('accounts_disagree');
    expect(logs.filter((l) => l.startsWith('[ErrorReference]'))).toHaveLength(1);
    await record(org, B); // reconciled: AI works again, and still hides the old account
    const fake = model();
    expect((await send('chat', org, evidence(A))).kind).toBe('text');
    expect(leaks(JSON.stringify(fake.requests[0].body))).toEqual([]);
  });

  it('slow query: a lock on one of the two tables outlasts the budget; the connection is closed', async () => {
    const db = await admin.connect();
    try {
      await db.query('BEGIN');
      await db.query('LOCK TABLE workspace_aws_accounts IN ACCESS EXCLUSIVE MODE');
      await refused('read_timeout');
    } finally {
      await db.query('ROLLBACK');
      db.release();
    }
  });

  it('slow connection: the wait counts, and the connection that arrives late goes back unused', async () => {
    const real = appPool.connect.bind(appPool) as () => Promise<PoolClient>;
    let late: Promise<PoolClient> | undefined;
    jest.spyOn(appPool, 'connect').mockImplementation((() => (late = new Promise((r) => setTimeout(r, ACCOUNT_READ_TIMEOUT_MS + 200)).then(real))) as never);
    await refused('read_timeout');
    await late;
    expect(await idle()).toBe(0);
  });

  it('the table is missing: no falling back to aws_accounts alone', async () => {
    await admin.query('ALTER TABLE workspace_aws_accounts RENAME TO workspace_aws_accounts_away');
    try {
      await refused('read_failed');
    } finally {
      await admin.query('ALTER TABLE workspace_aws_accounts_away RENAME TO workspace_aws_accounts');
    }
  });

  it('the connection is lost halfway', async () => {
    intercept((sql) => (sql.includes('AS recorded') ? 'SELECT pg_terminate_backend(pg_backend_pid())' : sql));
    await refused('read_failed');
  });

  it("the session isn't set to this workspace: row security would have hidden the rows without an error", async () => {
    // Not set at all, then set to another workspace.
    const setting = "set_config('app.current_organization_id', $1::uuid::text, true)";
    let instead = '$1::uuid';
    intercept((sql) => sql.replace(setting, instead));
    await refused('workspace_not_set');
    logs = [];
    instead = `$1::uuid, set_config('app.current_organization_id', '${other}', true)`;
    await refused('workspace_not_set');
  });

  it('the workspace set for the read is gone from the connection afterwards', async () => {
    model();
    await send('chat', org, 'q');
    await idle();
    expect((await appPool.query("SELECT COALESCE(current_setting('app.current_organization_id', true), '') AS tag")).rows).toEqual([{ tag: '' }]);
  });
});
