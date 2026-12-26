/**
 * The remediation retention purge (202612251200) and its operator script.
 * Serial: a delete pass removes every eligible workspace's rows, not only this
 * file's (jest.serial-files.js). Rows are aged by a superuser with triggers off.
 */
import { Client } from 'pg';
import { withOrgTransaction } from '../github-app/db';
import * as service from '../remediation-approvals/service';
import { adminPool, dbConfig, devcontrolPool, fakeClients, Fixtures, prepare, setSelfProtection, Workspace } from '../remediation-approvals/__tests__/fixtures';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { run } = require('../../../scripts/purge-remediation-records.js');

const admin = adminPool();
const app = devcontrolPool();
const fx = new Fixtures(admin);
const operator = new Client(dbConfig());
let restoreEnv: () => void;
const deps = (ws: Workspace): service.RemediationApprovalDeps => ({ source: app, enabled: () => true, now: () => new Date(), clients: async () => fakeClients(ws) });

const FAMILY = ['remediation_approvals', 'remediation_executions', 'remediation_step_claims', 'remediation_verifications', 'remediation_snapshots', 'remediation_events'];
const WORKSPACE_ROWS = ['remediation_pause_states', 'remediation_access_roles', 'aws_org_remediation_external_ids'];

async function counts(orgId: string): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const t of [...FAMILY, ...WORKSPACE_ROWS]) out[t] = (await admin.query(`SELECT count(*)::int AS n FROM ${t} WHERE organization_id = $1`, [orgId])).rows[0].n;
  return out;
}
const total = async (orgId: string) => Object.values(await counts(orgId)).reduce((a, b) => a + b, 0);

/** An approval with one of everything linked to it, plus the workspace's own rows. */
async function full(): Promise<{ ws: Workspace; approvalId: string }> {
  const ws = await fx.workspace();
  const approvalId = await service.approve(deps(ws), ws.id, ws.admin, { findingId: ws.findingId });
  const { executionId } = await service.claimApproval(deps(ws), ws.id, ws.admin, approvalId);
  await service.claimStep(deps(ws), ws.id, executionId, 'create_snapshot');
  await withOrgTransaction(app, ws.id, async (c) => {
    await c.query(`INSERT INTO remediation_verifications (organization_id, execution_id) VALUES ($1, $2)`, [ws.id, executionId]);
    await c.query(`INSERT INTO remediation_snapshots (organization_id, execution_id, region, snapshot_id, volume_id) VALUES ($1, $2, 'us-east-1', 'snap-0123456789abcdef0', 'vol-0123456789abcdef0')`, [ws.id, executionId]);
    await c.query(`INSERT INTO remediation_access_roles (organization_id, aws_connection_id, aws_account_id, role_name, template_version) VALUES ($1, $2, $3, 'DevControlRemediationRole', 1)`, [ws.id, ws.accountRowId, ws.accountId]);
    await c.query(`INSERT INTO aws_org_remediation_external_ids (organization_id, external_id) VALUES ($1, $2)`, [ws.id, ws.id.replace(/-/g, '')]);
  });
  return { ws, approvalId };
}
const close = (orgId: string, ago: string) => admin.query(`UPDATE organizations SET deleted_at = now() - $2::interval, is_active = false WHERE id = $1`, [orgId, ago]);

async function purge(mode: string | undefined, over: Record<string, unknown> = {}) {
  const lines: string[] = [];
  const errors: string[] = [];
  const exit = await run({ client: operator, ...(mode === undefined ? {} : { mode }), log: (l: string) => lines.push(l), error: (l: string) => errors.push(l), ...over });
  return { exit, out: lines.join('\n'), err: errors.join('\n') };
}

beforeAll(async () => {
  restoreEnv = setSelfProtection();
  await prepare(admin);
  await operator.connect();
});
afterAll(async () => {
  restoreEnv();
  await fx.cleanup();
  await operator.end();
  await app.end();
  await admin.end();
});

describe('who may delete', () => {
  it('not devcontrol, not even the superuser as itself: only the purge role, which cannot log in', async () => {
    const asApp = await app.connect();
    try {
      await expect(asApp.query(`SELECT * FROM remediation_purge('delete', 10)`)).rejects.toMatchObject({ code: '42501' });
    } finally {
      asApp.release(true);
    }
    await expect(operator.query(`SELECT * FROM remediation_purge('delete', 10)`)).rejects.toMatchObject({ code: '42501' });
    expect((await admin.query(`SELECT rolcanlogin, rolsuper, rolbypassrls, pg_has_role('devcontrol', oid, 'MEMBER') AS app_is_member FROM pg_roles WHERE rolname = 'devcontrol_remediation_purge'`)).rows[0])
      .toEqual({ rolcanlogin: false, rolsuper: false, rolbypassrls: true, app_is_member: false });
  });

  it('the purge role reaches only the remediation tables and two organization columns', async () => {
    const { rows } = await admin.query(
      `SELECT c.relname AS t, string_agg(p, ',' ORDER BY p) AS privileges FROM pg_class c, unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE']) p
        WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r' AND has_table_privilege('devcontrol_remediation_purge', c.oid, p) GROUP BY 1 ORDER BY 1`);
    expect(rows).toEqual([...FAMILY, ...WORKSPACE_ROWS].sort().map((t) => ({ t, privileges: 'DELETE,SELECT' })));
    const columns = await admin.query(
      `SELECT attname FROM pg_attribute WHERE attrelid = 'organizations'::regclass AND attnum > 0 AND has_column_privilege('devcontrol_remediation_purge', attrelid, attnum, 'SELECT') ORDER BY 1`);
    expect(columns.rows.map((r) => r.attname)).toEqual(['deleted_at', 'id']);
  });
});

describe('two years from the approval being created', () => {
  it('a day short stays; at two years the whole family goes, and the open workspace keeps its own rows', async () => {
    const { ws, approvalId } = await full();
    await fx.ageApproval(approvalId, '2 years');
    await fx.withoutTriggers(`UPDATE remediation_approvals SET approved_at = approved_at + interval '1 day', expires_at = expires_at + interval '1 day' WHERE id = $1`, [approvalId]);
    await purge('delete');
    expect(Math.min(...Object.values(await counts(ws.id)))).toBeGreaterThan(0);

    await fx.ageApproval(approvalId, '1 day');
    expect(await purge('delete')).toMatchObject({ exit: 0 });
    expect(await counts(ws.id)).toEqual({ ...Object.fromEntries(FAMILY.map((t) => [t, 0])), ...Object.fromEntries(WORKSPACE_ROWS.map((t) => [t, 1])) });
  });

  it('counts from creation, not from when the approval ended', async () => {
    const { ws, approvalId } = await full();
    await fx.ageApproval(approvalId, '2 years');
    await fx.withoutTriggers(`UPDATE remediation_approvals SET status = 'executed', closed_at = now(), closed_reason = 'done' WHERE id = $1`, [approvalId]);
    await purge('delete');
    expect((await counts(ws.id)).remediation_approvals).toBe(0);
  });

  it("the workspace's own events age from their own creation", async () => {
    const ws = await fx.workspace();
    await service.pause(deps(ws), ws.id, ws.owner);
    await service.resume(deps(ws), ws.id, ws.owner);
    await fx.withoutTriggers(`UPDATE remediation_events SET created_at = created_at - interval '2 years' WHERE organization_id = $1 AND event = 'pause.paused'`, [ws.id]);
    await purge('delete');
    expect((await admin.query('SELECT event FROM remediation_events WHERE organization_id = $1', [ws.id])).rows).toEqual([{ event: 'pause.resumed' }]);
  });
});

describe('a closed workspace', () => {
  it('stays until day 7, then every row goes, however new', async () => {
    const { ws } = await full();
    const before = await counts(ws.id);
    expect(Math.min(...Object.values(before))).toBeGreaterThan(0);
    for (const early of ['6 days', '6 days 23 hours']) {
      await close(ws.id, early);
      await purge('delete');
      expect({ early, rows: await counts(ws.id) }).toEqual({ early, rows: before });
    }
    await close(ws.id, '7 days');
    expect(await purge('delete')).toMatchObject({ exit: 0 });
    expect(await total(ws.id)).toBe(0);
  });

  it('an open workspace is never touched by it', async () => {
    const [{ ws: open }, { ws: closed }] = [await full(), await full()];
    const before = await counts(open.id);
    await close(closed.id, '20 days');
    await purge('delete');
    expect(await counts(open.id)).toEqual(before);
    expect(await total(closed.id)).toBe(0);
  });

  it('alerts at day 25 when rows remain (dry run), not at day 24, and not once they are gone', async () => {
    const { ws } = await full();
    await close(ws.id, '24 days 23 hours');
    expect((await purge('dry_run')).exit).toBe(0);
    await close(ws.id, '25 days');
    const alert = await purge('dry_run');
    expect(alert.exit).toBe(2);
    expect(alert.err).toMatch(/^ALERT remediation purge: records of 1 workspace\(s\) closed 25 or more days ago remain, and of 0 on hold\.$/);
    expect(await purge('delete')).toMatchObject({ exit: 0, err: '' });
  });
});

describe('modes', () => {
  it('dry run is the default, counts what delete would remove, and deletes nothing', async () => {
    const { ws } = await full();
    await close(ws.id, '15 days');
    const before = await counts(ws.id);
    const previous = process.env.REMEDIATION_PURGE_MODE;
    delete process.env.REMEDIATION_PURGE_MODE;
    const dry = await purge(undefined);
    if (previous !== undefined) process.env.REMEDIATION_PURGE_MODE = previous;
    expect(dry).toMatchObject({ exit: 0, err: '' });
    expect(dry.out).toMatch(/^Remediation purge \(dry_run\): approvals=1 executions=1 step_claims=1 verifications=1 snapshots=1 events=3 workspace_rows=3 held_workspaces=0$/);
    expect(await counts(ws.id)).toEqual(before);
    expect((await purge('delete')).out).toBe(dry.out.replace('dry_run', 'delete'));
    expect(await total(ws.id)).toBe(0);
  });

  it('off does nothing; any other value is refused, also by the function', async () => {
    expect(await purge('off')).toMatchObject({ exit: 0 });
    expect(await purge('Delete')).toMatchObject({ exit: 1, out: '' });
    await operator.query('BEGIN; SET LOCAL ROLE devcontrol_remediation_purge');
    await expect(operator.query(`SELECT * FROM remediation_purge('DELETE', 10)`)).rejects.toMatchObject({ code: '22023' });
    await operator.query('ROLLBACK');
  });

  it('works in bounded passes until nothing is left', async () => {
    const [one, two, three] = [await full(), await full(), await full()];
    for (const { ws } of [one, two, three]) await close(ws.id, '16 days');
    expect((await purge('delete', { batch: 1, maxBatches: 1 })).out).toMatch(/approvals=1 .*\(more remain\)$/);
    expect(await purge('delete', { batch: 1 })).toMatchObject({ exit: 0 });
    for (const { ws } of [one, two, three]) expect(await total(ws.id)).toBe(0);
  });
});

describe('the legal-hold hook', () => {
  it.each([
    ['true', 'SELECT TRUE'], ['NULL', 'SELECT NULL::boolean'], ['an error', 'SELECT (1 / (CASE WHEN $1 IS NULL THEN 1 ELSE 0 END)) = 1'],
  ])('answering %s keeps that workspace, and day 25 still alerts', async (_name, body) => {
    const { ws } = await full();
    await close(ws.id, '26 days');
    const original = (await admin.query(`SELECT pg_get_functiondef('remediation_purge_is_held(uuid)'::regprocedure) AS def`)).rows[0].def;
    const before = await counts(ws.id);
    try {
      await admin.query(`CREATE OR REPLACE FUNCTION public.remediation_purge_is_held(p_organization_id UUID) RETURNS BOOLEAN LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $f$ ${body} $f$`);
      const held = await purge('delete');
      expect(held).toMatchObject({ exit: 2 });
      expect(held.err).toMatch(/of 0 workspace\(s\) .* and of 1 on hold/);
      expect(await counts(ws.id)).toEqual(before);
    } finally {
      await admin.query(original);
    }
    expect(await purge('delete')).toMatchObject({ exit: 0 });
    expect(await total(ws.id)).toBe(0);
  });
});
