/**
 * Admin migration 202612301200_remediation_execution (Auto-Remediation PR-2), in
 * ONE rolled-back transaction: the rollback restores 202612251200's schema, the
 * migration re-creates the end state, and each refusal is shown. What the guards
 * refuse is in remediation-execution.db.test.ts. What needs two connected accounts,
 * or the foreign key to aws_accounts, is here: CI creates aws_accounts after the
 * migrations, with one row per workspace, so only this transaction has both.
 */
import { Client, Pool } from 'pg';
import * as fs from 'fs';
import * as path from 'path';
import { LOW_ACTIVITY_RULE } from '../../config/low-activity-rule';
import { ISSUE_EC2_IDLE_INSTANCE } from '../../config/optimization-rules';
import * as accounts from '../../repositories/aws-accounts.repository';
import * as access from '../remediation-access/service';
import { dbConfig, prepare } from '../remediation-approvals/__tests__/fixtures';
import * as service from '../remediation-approvals/service';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { getMigrationFiles } = require('../../../../database/migrate.js');

const ADMIN_DIR = path.join(__dirname, '../../../../database/migrations-admin');
const FILE = '202612301200_remediation_execution.sql';
const ROLLBACK_FILE = '202612301200_remediation_execution_rollback.sql';
const read = (file: string) => fs.readFileSync(path.join(ADMIN_DIR, file), 'utf8');
const [UP, DOWN, PR1] = [read(FILE), read(ROLLBACK_FILE), read('202612251200_create_remediation_approvals.sql')];
const statements = (sql: string) => sql.replace(/--[^\n]*/g, '');

it('both files set the 5 s lock and statement timeouts first, take every table lock once and in order, aws_accounts first, never cascade, and grant no DELETE and nothing to PUBLIC', () => {
  for (const sql of [UP, DOWN].map(statements)) {
    expect(sql.trim()).toMatch(/^SET LOCAL lock_timeout = '5s';\s+SET LOCAL statement_timeout = '5s';/);
    expect(sql.match(/_timeout\b/g)).toHaveLength(2);
    expect(sql.match(/\bLOCK TABLE [^;]*;/g)).toEqual([
      // Adding a foreign key needs the first on aws_accounts, dropping it the second.
      `LOCK TABLE public.aws_accounts IN ${sql === statements(UP) ? 'SHARE ROW' : 'ACCESS'} EXCLUSIVE MODE;`,
      'LOCK TABLE public.remediation_approvals, public.remediation_executions, public.remediation_step_claims, public.remediation_verifications, public.remediation_events IN ACCESS EXCLUSIVE MODE;',
    ]);
    // Before the lock, only the checks, which read the catalog.
    expect(sql.slice(0, sql.indexOf('LOCK TABLE'))).not.toMatch(/\b(ALTER|CREATE|DROP|GRANT|REVOKE|UPDATE|DELETE)\b/);
    expect(sql).not.toMatch(/\bCASCADE\b|GRANT [^;]*(DELETE|TRUNCATE|ALL)[^;]*;|TO PUBLIC|CREATE TABLE/);
  }
  expect(statements(DOWN)).toMatch(/DELETE FROM schema_migrations\s+WHERE migration_name = '202612301200_remediation_execution\.sql';/);
});

it('is administrative, after 202612251200, and documented; its rollback is never selected', () => {
  const files: string[] = getMigrationFiles(ADMIN_DIR);
  expect(files.indexOf(FILE)).toBeGreaterThan(files.indexOf('202612251200_create_remediation_approvals.sql'));
  expect(files).not.toContain(ROLLBACK_FILE);
  expect(getMigrationFiles(path.join(ADMIN_DIR, '../migrations'))).not.toContain(FILE);
  expect(read('README.md')).toContain(`**\`${FILE}\`**`);
  expect(read('README.md')).toContain(`## Classification -- \`${FILE}\``);
  // What an operator sees when it is blocked: both timeouts are 5 s, and PostgreSQL then reports the statement's (review N-5).
  expect(read('README.md').split(`## Classification -- \`${FILE}\``)[1]).toContain('`canceling statement due to statement timeout`, not a lock timeout');
});

it("the rollback holds 202612251200's three guards word for word", () => {
  for (const name of ['remediation_execution_guard', 'remediation_step_claim_guard', 'remediation_verification_guard']) {
    const body = (sql: string) => new RegExp(`FUNCTION public\\.${name}\\(\\) RETURNS trigger\\n[\\s\\S]*?\\nEND \\$\\$;`).exec(sql)?.[0];
    expect(body(PR1)).toBeDefined();
    expect(body(DOWN)).toBe(body(PR1));
    expect(body(UP)).not.toBe(body(PR1));
  }
});

const SHAPE = `
  SELECT line FROM (
    SELECT format('column|%s|%s|%s|%s|%s|%s', c.relname, a.attname, format_type(a.atttypid, a.atttypmod), a.attnotnull, pg_get_expr(d.adbin, d.adrelid), a.attacl::text) AS line
      FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
     WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r' AND a.attnum > 0 AND NOT a.attisdropped
    UNION ALL SELECT format('constraint|%s|%s|%s', conrelid::regclass, conname, pg_get_constraintdef(oid)) FROM pg_constraint WHERE connamespace = 'public'::regnamespace
    UNION ALL SELECT 'index|' || indexdef FROM pg_indexes WHERE schemaname = 'public'
    UNION ALL SELECT 'trigger|' || pg_get_triggerdef(t.oid) FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid WHERE c.relnamespace = 'public'::regnamespace AND NOT t.tgisinternal
    UNION ALL SELECT format('function|%s|%s|%s|%s', oid::regprocedure, md5(prosrc), proacl::text, obj_description(oid, 'pg_proc')) FROM pg_proc WHERE pronamespace = 'public'::regnamespace
  ) s ORDER BY line`;

beforeAll(async () => {
  const admin = new Pool(dbConfig());
  await prepare(admin);
  await admin.end();
});

/** Production's, from 202611111200, which CI ran before it had aws_accounts. */
const ACCOUNTS_INDEX = 'CREATE UNIQUE INDEX IF NOT EXISTS aws_accounts_id_org_uidx ON public.aws_accounts (id, org_id)';

it('applies, refuses, rolls back to what was there, and applies again to the same end state', async () => {
  const client = new Client(dbConfig());
  await client.connect();
  const q = (text: string, values?: unknown[]) => client.query(text, values);
  const shape = async () => (await q(SHAPE)).rows.map((r) => r.line as string);
  const refused = async (text: string): Promise<string> => {
    await q('SAVEPOINT s');
    try {
      await q(text);
      return 'allowed';
    } catch (error) {
      return (error as Error).message;
    } finally {
      await q('ROLLBACK TO SAVEPOINT s');
    }
  };
  try {
    await q('BEGIN');
    await q(DOWN);
    await q('SAVEPOINT no_index');
    await q('ALTER TABLE aws_connection_checks DROP CONSTRAINT IF EXISTS aws_connection_checks_connection_fk');
    await q('DROP INDEX IF EXISTS aws_accounts_id_org_uidx');
    expect(await refused(UP)).toMatch(/aws_accounts_id_org_uidx does not exist/);
    // As in CI's bootstrap: without aws_accounts it applies, without the foreign key.
    await q('ALTER TABLE aws_accounts RENAME TO aws_accounts_not_there');
    await q(UP);
    expect((await shape()).filter((l) => /^constraint\|remediation_events\|remediation_events_(whose|connection_fk)/.test(l))).toEqual([expect.stringContaining('_whose|CHECK')]);
    await q(DOWN);
    await q('ROLLBACK TO SAVEPOINT no_index');
    await q(ACCOUNTS_INDEX);
    await q(UP);
    const applied = await shape();
    expect(applied).toContain('constraint|remediation_events|remediation_events_connection_fk|FOREIGN KEY (aws_connection_id, organization_id) REFERENCES aws_accounts(id, org_id)');
    expect(await refused(UP)).toMatch(/already exists -- this migration creates it/);
    await q(DOWN);
    const before = await shape();
    expect(before.filter((l) => /remediation_executions.*(lease_|next_run_at)|remediation_due_runs|remediation_events.*aws_connection_id|remediation_events_whose|remediation_approval_account/.test(l))).toEqual([]);
    expect(await refused(DOWN)).toMatch(/missing or was not created by the paired migration/);
    await q('SAVEPOINT unmarked');
    await q(`COMMENT ON FUNCTION public.remediation_execution_guard() IS 'someone else''s'`);
    expect(await refused(UP)).toMatch(/was not created by 202612251200/);
    await q('ROLLBACK TO SAVEPOINT unmarked');
    await q('SET LOCAL ROLE devcontrol');
    expect(await refused(UP)).toMatch(/run as a superuser/);
    await q('RESET ROLE');
    await q(UP);
    expect(await shape()).toEqual(applied);
    const due = (await q(`SELECT prosecdef, proconfig::text AS config, has_function_privilege('devcontrol', oid, 'EXECUTE') AS app,
      EXISTS (SELECT 1 FROM aclexplode(proacl) a WHERE a.grantee = 0) AS public FROM pg_proc WHERE proname = 'remediation_due_runs'`)).rows[0];
    expect(due).toEqual({ prosecdef: true, config: expect.stringContaining('pg_catalog, pg_temp'), app: true, public: false });
    // A run is history: with one present, the rollback refuses.
    await q('SAVEPOINT run');
    await q('ALTER TABLE remediation_executions DISABLE TRIGGER USER');
    const org = (await q(`INSERT INTO organizations (name, slug, display_name) VALUES ($1, $1, $1) RETURNING id::text AS id`, [`rem-exec-mig-${Date.now()}`])).rows[0].id;
    await q('SET LOCAL session_replication_role = replica');
    await q(`INSERT INTO remediation_executions (organization_id, workflow_id, approval_id, aws_connection_id) VALUES ($1, $2, $2, gen_random_uuid())`, [org, '00000000-0000-4000-8000-0000000000aa']);
    await q('SET LOCAL session_replication_role = origin');
    await q('ALTER TABLE remediation_executions ENABLE TRIGGER USER');
    expect(await refused(DOWN)).toMatch(/holds rows -- refusing to roll back/);
    await q('ROLLBACK TO SAVEPOINT run');
  } finally {
    await q('ROLLBACK').catch(() => undefined);
    await client.end();
  }
}, 60_000);

describe('with two connected accounts in one workspace, as devcontrol', () => {
  const client = new Client(dbConfig());
  const q = (text: string, values?: unknown[]) => client.query(text, values);
  /** The service's own transactions, inside this test's. */
  const NESTED: Record<string, string> = { BEGIN: 'SAVEPOINT nested', COMMIT: 'RELEASE SAVEPOINT nested', ROLLBACK: 'ROLLBACK TO SAVEPOINT nested' };
  const source = { connect: async () => ({ query: (text: string, values?: unknown[]) => q(NESTED[text] ?? text, values), release: () => undefined }) };
  const deps = { source } as unknown as access.RemediationAccessDeps & service.RemediationApprovalDeps;
  const outcome = async (text: string, values: unknown[]): Promise<string> => {
    await q('SAVEPOINT o');
    try {
      await q(text, values);
      return 'allowed';
    } catch (error) {
      const e = error as { code: string; constraint?: string };
      return e.constraint ?? e.code;
    } finally {
      await q('ROLLBACK TO SAVEPOINT o');
    }
  };
  let ws: { id: string; owner: string; connections: string[] };
  let elsewhere: string;

  const insert = async (sql: string, values: unknown[]): Promise<string> => (await q(`${sql} RETURNING id::text AS id`, values)).rows[0].id;
  const org = () => insert('INSERT INTO organizations (name, slug, display_name) VALUES ($1, $1, $1)', [`rem-two-${Math.random().toString(36).slice(2)}`]);
  const connect = (orgId: string, accountId: string) => insert(
    `INSERT INTO aws_accounts (org_id, role_arn, account_id, region, connected_at, status) VALUES ($1, $2, $3, 'us-east-1', now(), 'active')`,
    [orgId, `arn:aws:iam::${accountId}:role/DevControlRole`, accountId]);

  beforeAll(() => client.connect());
  afterAll(() => client.end());
  beforeEach(async () => {
    await q('BEGIN');
    await q(DOWN);
    await q(ACCOUNTS_INDEX);
    await q(UP);
    // One connection per workspace is the rule today; it is what a second account lifts.
    await q('ALTER TABLE aws_accounts DROP CONSTRAINT IF EXISTS aws_accounts_org_id_key, DROP CONSTRAINT IF EXISTS aws_accounts_org_id_unique');
    await q('DROP INDEX IF EXISTS aws_accounts_live_org_uidx');
    const id = await org();
    const owner = await insert(`INSERT INTO users (email, password_hash, full_name) VALUES ($1, 'x', 'Two Accounts')`, [`${id}@example.com`]);
    await q(`INSERT INTO organization_memberships (organization_id, user_id, role, joined_at, is_active) VALUES ($1, $2, 'owner', now(), true)`, [id, owner]);
    ws = { id, owner, connections: [await connect(id, '111122223333'), await connect(id, '444455556666')] };
    elsewhere = await connect(await org(), '777777777777');
    await q(`SELECT set_config('app.current_organization_id', $1, true)`, [id]);
    await q('SET LOCAL ROLE devcontrol');
    await expect(accounts.findEligibleAwsAccount({ query: q }, id)).rejects.toBeInstanceOf(accounts.AwsAccountAmbiguousError);
  });
  afterEach(() => q('ROLLBACK'));

  const EVENT = 'INSERT INTO remediation_events (organization_id, event, actor_type, aws_connection_id) VALUES ($1, $2, $3, $4)';
  const stored = async () => (await q('SELECT event, reason_code AS reason, approval_id AS approval, aws_connection_id::text AS connection FROM remediation_events ORDER BY seq')).rows;

  it('pausing and resuming still work, and their events name neither an approval nor a connection (E1)', async () => {
    expect(await service.pause(deps, ws.id, ws.owner)).toMatchObject({ state: { paused: true, epoch: 1 } });
    expect(await service.resume(deps, ws.id, ws.owner)).toMatchObject({ paused: false, epoch: 1 });
    expect(await stored()).toEqual(['pause.paused', 'pause.resumed'].map((event) => ({ event, reason: null, approval: null, connection: null })));
  });

  it('any other event with neither is refused; a connection must be one of this workspace (E1)', async () => {
    const events = /event IN \(([^)]+)\)/.exec(PR1.slice(PR1.indexOf('CREATE TABLE public.remediation_events')))?.[1].match(/[a-z_]+\.[a-z_]+/g) ?? [];
    expect(events).toHaveLength(20);
    for (const event of events) {
      expect([event, await outcome(EVENT, [ws.id, event, 'system', null])]).toEqual([event, event.startsWith('pause.') ? 'allowed' : 'remediation_events_whose']);
    }
    for (const connection of ws.connections) expect(await outcome(EVENT, [ws.id, 'role.checked', 'system', connection])).toBe('allowed');
    for (const connection of [elsewhere, '00000000-0000-4000-8000-0000000000aa']) {
      expect(await outcome(EVENT, [ws.id, 'role.checked', 'system', connection])).toBe('remediation_events_connection_fk');
    }
  });

  it('removing the role: one event for each connection that had one; that history then holds its connection and stops the rollback (E1)', async () => {
    for (const [i, connection] of ws.connections.entries()) {
      await q(`INSERT INTO remediation_access_roles (organization_id, aws_connection_id, aws_account_id, role_name, template_version) VALUES ($1, $2, $3, 'DevControlRemediation', 1)`,
        [ws.id, connection, ['111122223333', '444455556666'][i]]);
    }
    expect(await access.removeAccess(deps, ws.id, ws.owner)).toEqual({ approvalsVoided: 0 });
    const written = await stored();
    expect(written).toHaveLength(2);
    expect(written).toEqual(expect.arrayContaining(ws.connections.map((connection) => ({ event: 'role.checked', reason: 'removed', approval: null, connection }))));
    await q('RESET ROLE');
    expect(await outcome('DELETE FROM aws_accounts WHERE id = $1', [ws.connections[0]])).toBe('remediation_events_connection_fk');
    await expect(q(DOWN)).rejects.toThrow(/remediation_events holds rows that name an AWS connection -- refusing to roll back/);
  });

  it('refuses to apply over an event that says of nobody whose it is; one of a pause is no obstacle (E1)', async () => {
    await q('RESET ROLE');
    await q(DOWN);
    const event = (name: string) => q(`INSERT INTO remediation_events (organization_id, event, actor_type) VALUES ($1, $2, 'system')`, [ws.id, name]);
    await event('pause.paused');
    await q('SAVEPOINT paused');
    await q(UP);
    await q('ROLLBACK TO SAVEPOINT paused');
    await event('role.checked');
    await expect(q(UP)).rejects.toThrow(/1 remediation event\(s\) name no approval .* refusing to proceed/);
  });

  it("a run's checks read its own account's finding, never another's, under the AWS account rule of 202701031200 (PR2-X, M8 V1-A)", async () => {
    await q('RESET ROLE');
    const [resourceId, region] = ['i-0123456789abcdef0', 'us-east-1'];
    const evaluatedAt = new Date(Date.now() - 3_600_000).toISOString();
    // The first account's. No column default: with two accounts and none chosen it is an error.
    await q(`INSERT INTO cost_recommendations (organization_id, resource_id, resource_type, issue, severity, status, aws_region, potential_savings, metadata, aws_account_ref)
             VALUES ($1, $2, 'EC2', $3, 'MEDIUM', 'ACTIVE', $4, 50, $5, public.aws_account_ref('111122223333'))`,
      [ws.id, resourceId, ISSUE_EC2_IDLE_INSTANCE, region, JSON.stringify({
        rule_version: LOW_ACTIVITY_RULE.version, rule: { id: LOW_ACTIVITY_RULE.id, version: LOW_ACTIVITY_RULE.version },
        low_activity: { evaluated_at: evaluatedAt, window_start: evaluatedAt, window_end: evaluatedAt, worst: { cpu_peak_percent: 2 } },
      })]);
    await q('SET LOCAL ROLE devcontrol');
    // The database's rule is in force here: without a chosen account the read itself is refused.
    expect(await outcome('SELECT 1 FROM cost_recommendations WHERE organization_id = $1', [ws.id])).toBe('DC409');

    const clients = jest.fn(async () => { throw new Error('no AWS in this test'); });
    const sent: string[] = [];
    const recorded = { connect: async () => { const c = await source.connect(); return { ...c, query: (text: string, values?: unknown[]) => { sent.push(text); return c.query(text, values); } }; } };
    const runDeps = { source: recorded, enabled: () => true, executionEnabled: () => true, now: () => new Date(), clients } as unknown as service.RemediationApprovalDeps;
    const checked = async (i: number) => (await service.runChecks(runDeps, ws.id, {
      connectionId: ws.connections[i], awsAccountId: ['111122223333', '444455556666'][i], resourceId, region, findingRuleVersion: LOW_ACTIVITY_RULE.version,
      status: 'executing', expired: false, pauseEpoch: 0, approvedBy: ws.owner,
    } as unknown as Parameters<typeof service.runChecks>[2], 'before_snapshot', { inRun: true, roleReady: true })).codes;
    const [own, other] = [await checked(0), await checked(1)];
    for (const codes of [own, other]) expect(codes).not.toContain('connection_changed');
    expect(own).not.toContain('finding_not_eligible');
    expect(other).toContain('finding_not_eligible');
    // The account is chosen for one transaction only, so there must be one: this test's own would hide its absence.
    const chosen = sent.findIndex((text) => /set_config\('app\.current_aws_account_id', \$1, true\)/.test(text));
    expect(sent.slice(0, chosen)).toContain('BEGIN');
    expect(sent.filter((text) => /current_aws_account_id/.test(text))).toHaveLength(2);
  });

  /** An approval as the application stores one. */
  const APPROVAL = `INSERT INTO remediation_approvals (organization_id, aws_connection_id, aws_account_id, region, resource_id, finding_id, finding_rule_version, finding_evaluated_at,
      evidence, evidence_sha256, risk_level, risk_reasons, risk_rules_version, mode, approved_by, approved_by_display_name, approved_at, expires_at, pause_epoch)
    VALUES ($1, $2, $3, 'us-east-1', 'i-0123456789abcdef0', gen_random_uuid(), 2, now(), '{}', sha256('x'), 'low', '{}', 'test', 'approve_only', $4, 'Two Accounts', now(), now(), 0)`;

  it("an approval names its own connection's account: another connected account, another workspace's and an unknown connection are refused (E2)", async () => {
    const [a, b] = ws.connections;
    for (const [connection, account, want] of [
      [a, '111122223333', 'allowed'], [b, '444455556666', 'allowed'], [a, '444455556666', 'RM004'], [b, '111122223333', 'RM004'],
      [elsewhere, '777777777777', 'RM004'], [a, '777777777777', 'RM004'], ['00000000-0000-4000-8000-0000000000aa', '111122223333', 'RM004'],
    ]) expect([connection, account, await outcome(APPROVAL, [ws.id, connection, account, ws.owner])]).toEqual([connection, account, want]);
  });

  it('refuses to apply over an approval of another account than its connection, and applies over one that matches (E2)', async () => {
    await q('RESET ROLE');
    await q(DOWN);
    await q(APPROVAL, [ws.id, ws.connections[0], '111122223333', ws.owner]);
    await q('SAVEPOINT matching');
    await q(UP);
    await q('ROLLBACK TO SAVEPOINT matching');
    await q('ALTER TABLE aws_accounts RENAME TO aws_accounts_not_there');
    await expect(q(UP)).rejects.toThrow(/1 remediation approval\(s\) name an AWS account that is not the account of their connection/);
    await q('ROLLBACK TO SAVEPOINT matching');
    await q(APPROVAL, [ws.id, ws.connections[1], '111122223333', ws.owner]);
    await expect(q(UP)).rejects.toThrow(/1 remediation approval\(s\) name an AWS account that is not the account of their connection -- refusing to proceed/);
  });
});
