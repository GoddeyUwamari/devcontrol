/**
 * Remediation approvals against the real database, AS THE devcontrol ROLE:
 * grants, forced row level security and the migration's triggers apply as in
 * production. The acceptance demonstrations of PR-1, each through the service
 * and, where the database is the last defence, by direct SQL too. AWS is faked.
 */
import type { PoolClient } from 'pg';
import * as accounts from '../../../repositories/aws-accounts.repository';
import * as repo from '../../../repositories/remediation-approvals.repository';
import { withOrgClient, withOrgTransaction } from '../../github-app/db';
import * as service from '../service';
import { adminPool, devcontrolPool, FakeAws, fakeClients, Fixtures, instanceOf, prepare, setSelfProtection, Workspace } from './fixtures';

const admin = adminPool();
const app = devcontrolPool();
const fx = new Fixtures(admin);
let restoreEnv: () => void;

function deps(ws: Workspace, aws: FakeAws = {}, over: Partial<service.RemediationApprovalDeps> = {}): service.RemediationApprovalDeps {
  return { source: app, enabled: () => true, executionEnabled: () => true, now: () => new Date(), alert: () => undefined, clients: async () => fakeClients(ws, aws), ...over };
}
const approve = (ws: Workspace, by = ws.admin, aws: FakeAws = {}, confirm?: string) => service.approve(deps(ws, aws), ws.id, by, { findingId: ws.findingId, confirm });
/** A step claimed as the worker does: under its lease, once what must come first is recorded. */
const claim = async (ws: Workspace, executionId: string, step: 'create_snapshot' | 'stop_instances') =>
  service.claimStep(deps(ws), ws.id, executionId, step, await fx.readyFor(step, executionId));
const code = (p: Promise<unknown>) => p.then(() => 'allowed', (e) => e.code ?? String(e));
/** Direct SQL as devcontrol, tagged for `orgId`, always rolled back. */
const sql = (orgId: string, text: string, values: unknown[] = []) =>
  withOrgClient(app, orgId, async (c: PoolClient) => {
    await c.query('BEGIN');
    try { return await c.query(text, values); } finally { await c.query('ROLLBACK'); }
  });
/** A second approval copied from $1, asking for its own times, epoch and status. */
const COPY_APPROVAL = `INSERT INTO remediation_approvals (organization_id, aws_connection_id, aws_account_id, region, resource_id, finding_id, finding_rule_version, finding_evaluated_at,
          evidence, evidence_sha256, risk_level, risk_reasons, risk_rules_version, mode, approved_by, approved_by_display_name, approved_at, expires_at, pause_epoch, status)
       SELECT organization_id, aws_connection_id, aws_account_id, region, resource_id, finding_id, finding_rule_version, finding_evaluated_at, evidence, evidence_sha256,
              risk_level, risk_reasons, risk_rules_version, mode, approved_by, approved_by_display_name, '2030-01-01', '2030-01-02', 99, 'executed'
         FROM remediation_approvals WHERE id = $1 RETURNING approved_at, pause_epoch, status`;
const stored = async (id: string) => (await admin.query('SELECT * FROM remediation_approvals WHERE id = $1', [id])).rows[0];
const events = async (orgId: string) => (await admin.query('SELECT event FROM remediation_events WHERE organization_id = $1 ORDER BY seq', [orgId])).rows.map((r) => r.event);

beforeAll(async () => {
  restoreEnv = setSelfProtection();
  await prepare(admin);
});
beforeEach(() => { jest.spyOn(console, 'error').mockImplementation(() => undefined); });
afterEach(() => jest.restoreAllMocks());
afterAll(async () => {
  restoreEnv();
  await fx.cleanup();
  await app.end();
  await admin.end();
});

describe('approving', () => {
  it('stores what the server read, for 24 hours by the database clock, and its history', async () => {
    const ws = await fx.workspace();
    const id = await approve(ws);
    const row = await stored(id);
    expect(row).toMatchObject({
      organization_id: ws.id, aws_connection_id: ws.accountRowId, aws_account_id: ws.accountId, resource_id: ws.instanceId, action: 'stop_instance',
      risk_level: 'low', risk_reasons: [], risk_rules_version: 'provisional-2026-12-19', mode: 'approve_only', status: 'approved',
      approved_by: ws.admin, approved_by_display_name: 'Rem admin', pause_epoch: 0,
    });
    expect(row.expires_at.getTime() - row.approved_at.getTime()).toBe(24 * 3_600_000);
    expect(row.evidence.savings).toEqual({ state: 'no_price', reason: 'ec2_pricing_not_available' });
    expect(await events(ws.id)).toEqual(['approval.created']);
    // History stays out of the general audit log.
    expect((await admin.query('SELECT count(*)::int AS n FROM audit_logs WHERE organization_id = $1', [ws.id])).rows[0].n).toBe(0);
  });

  it('the caller cannot choose its times, status or epoch, even by direct SQL', async () => {
    const ws = await fx.workspace();
    const id = await approve(ws);
    await service.revoke(deps(ws), ws.id, ws.admin, id);
    const { rows } = await sql(ws.id, COPY_APPROVAL, [id]);
    expect(rows[0]).toMatchObject({ pause_epoch: 0, status: 'approved' });
    expect(Math.abs(rows[0].approved_at.getTime() - Date.now())).toBeLessThan(60_000);
  });

  it('only owners and admins, by their role in the database', async () => {
    const ws = await fx.workspace();
    expect(await code(approve(ws, ws.member))).toBe('FORBIDDEN');
    expect(await code(approve(ws, ws.viewer))).toBe('FORBIDDEN');
    expect(await code(approve(ws, (await fx.workspace()).owner))).toBe('FORBIDDEN');
    expect(await code(approve(ws, ws.owner))).toBe('allowed');
  });

  it('one unused approval per instance, also for two people at once', async () => {
    const ws = await fx.workspace();
    const results = await Promise.all([code(approve(ws, ws.admin)), code(approve(ws, ws.owner))]);
    expect(results.sort()).toEqual(['ALREADY_APPROVED', 'allowed']);
  });

  it('production needs the last 4 characters of the instance ID', async () => {
    const ws = await fx.workspace();
    const prod = { instance: instanceOf(ws.instanceId, { Tags: [{ Key: 'Environment', Value: 'production' }, { Key: 'Owner', Value: 'x' }] }) };
    expect(await code(approve(ws, ws.admin, prod))).toBe('CONFIRMATION_REQUIRED');
    expect(await code(approve(ws, ws.admin, prod, 'zzzz'))).toBe('CONFIRMATION_REQUIRED');
    const id = await service.approve(deps(ws, prod), ws.id, ws.admin, { findingId: ws.findingId, confirm: ws.instanceId.slice(-4) });
    expect((await stored(id)).risk_level).toBe('high');
  });

  it('refuses and stores nothing: ineligible finding, unsafe instance, other account or region, unverified self-protection', async () => {
    const ws = await fx.workspace();
    const v1 = await fx.finding(ws.id, 'i-0aaaaaaaaaaaaaaaa', { rule_version: 1 });
    const elsewhere = await fx.finding(ws.id, 'i-0bbbbbbbbbbbbbbbb', {}, 'eu-west-1');
    const by = (findingId: string, aws: FakeAws = {}) => code(service.approve(deps(ws, aws), ws.id, ws.admin, { findingId }));
    expect(await by(v1)).toBe('FINDING_NOT_ELIGIBLE');
    expect(await by(elsewhere)).toBe('REGION_NOT_SUPPORTED');
    expect(await by(ws.findingId, { targets: [ws.instanceId] })).toBe('BEHIND_LOAD_BALANCER');
    expect(await by(ws.findingId, { accountId: '999999999999' })).toBe('INSTANCE_UNREADABLE');
    expect(await code(service.approve(deps(ws, {}, { clients: async () => { throw new Error('assume failed'); } }), ws.id, ws.admin, { findingId: ws.findingId }))).toBe('INSTANCE_UNREADABLE');
    const own = process.env.DEVCONTROL_PROD_INSTANCE_ID;
    delete process.env.DEVCONTROL_PROD_INSTANCE_ID;
    expect(await by(ws.findingId)).toBe('NOT_ALLOWED');
    process.env.DEVCONTROL_PROD_INSTANCE_ID = own;
    expect((await admin.query('SELECT count(*)::int AS n FROM remediation_approvals WHERE organization_id = $1', [ws.id])).rows[0].n).toBe(0);
  });

  describe('needs exactly one eligible AWS account with a 12-digit ID; otherwise says which, reads no AWS and stores nothing', () => {
    /** What approving answers for `ws`, whole. */
    const refusal = async (ws: Workspace) => {
      const clients = jest.fn(async () => fakeClients(ws));
      const error = await service.approve(deps(ws, {}, { clients }), ws.id, ws.admin, { findingId: ws.findingId }).then(() => 'allowed', (e) => e);
      expect(error).toBeInstanceOf(service.RemediationRefusal);
      expect(clients).not.toHaveBeenCalled();
      expect((await admin.query('SELECT count(*)::int AS n FROM remediation_approvals WHERE organization_id = $1', [ws.id])).rows[0].n).toBe(0);
      return { status: error.statusCode, code: error.code, message: error.message, details: error.details };
    };

    it('none: AWS_NOT_CONNECTED', async () => {
      const ws = await fx.workspace();
      await admin.query(`UPDATE aws_accounts SET status = 'inactive' WHERE org_id = $1`, [ws.id]);
      expect(await refusal(ws)).toEqual({ status: 409, code: 'AWS_NOT_CONNECTED', message: 'Connect one AWS account to use this. No change was made in AWS.', details: undefined });
    });

    it('more than one: MORE_THAN_ONE_ACCOUNT', async () => {
      const ws = await fx.workspace();
      // aws_accounts allows one row per workspace today, so the real rule is given two.
      const find = accounts.findEligibleAwsAccount;
      const spy = jest.spyOn(accounts, 'findEligibleAwsAccount').mockImplementation(async (db, organizationId) => {
        const row = await find(db, organizationId);
        return find({ query: async () => ({ rows: [row, row] }) } as unknown as typeof db, organizationId);
      });
      expect(await refusal(ws)).toEqual({ status: 409, code: 'MORE_THAN_ONE_ACCOUNT', message: 'Auto-Remediation works with one AWS account for now. No change was made in AWS.', details: undefined });
      expect(spy).toHaveBeenCalledTimes(1);
    });

    it('an account ID that is not 12 digits: 503 REMEDIATION_NOT_AVAILABLE', async () => {
      const ws = await fx.workspace();
      await admin.query('UPDATE aws_accounts SET account_id = $2 WHERE org_id = $1', [ws.id, `bad-${ws.instanceId.slice(-12)}`]);
      expect(await refusal(ws)).toEqual({ status: 503, code: 'REMEDIATION_NOT_AVAILABLE', message: "Remediation approvals aren't available right now.", details: undefined });
    });
  });

  it('the connection changing while AWS was being read refuses', async () => {
    const ws = await fx.workspace();
    const clients = async () => {
      await admin.query(`UPDATE aws_accounts SET status = 'inactive' WHERE org_id = $1`, [ws.id]);
      return fakeClients(ws);
    };
    expect(await code(service.approve(deps(ws, {}, { clients }), ws.id, ws.admin, { findingId: ws.findingId }))).toBe('CONNECTION_CHANGED');
  });
});

describe('an approval is used once (Q10)', () => {
  it('a second attempt is refused, whatever became of the first, also for two at once', async () => {
    const ws = await fx.workspace();
    const id = await approve(ws);
    const both = await Promise.all([1, 2].map(() => code(service.claimApproval(deps(ws), ws.id, ws.admin, id))));
    expect(both.sort()).toEqual(['APPROVAL_NOT_USABLE', 'allowed']);
    await admin.query(`UPDATE remediation_approvals SET status = 'failed', closed_at = now(), closed_reason = 'snapshot_failed' WHERE id = $1`, [id]);
    expect(await code(service.claimApproval(deps(ws), ws.id, ws.admin, id))).toBe('APPROVAL_NOT_USABLE');
    expect((await admin.query('SELECT count(*)::int AS n FROM remediation_executions WHERE approval_id = $1', [id])).rows[0].n).toBe(1);
  });

  it('the database refuses it too: no second execution, no way back to approved', async () => {
    const ws = await fx.workspace();
    const id = await approve(ws);
    const { executionId } = await service.claimApproval(deps(ws), ws.id, ws.admin, id);
    // Also once the first run has ended, when only the approval's own unique constraint is left to refuse it.
    await admin.query(`UPDATE remediation_executions SET state = 'failed' WHERE id = $1`, [executionId]);
    expect(await code(sql(ws.id, `INSERT INTO remediation_executions (organization_id, workflow_id, approval_id, aws_connection_id) VALUES ($1, $2, $2, $3)`, [ws.id, id, ws.accountRowId]))).toBe('23505');
    expect(await code(sql(ws.id, `UPDATE remediation_approvals SET status = 'approved' WHERE id = $1`, [id]))).toBe('RM004');
    expect(await code(sql(ws.id, `INSERT INTO remediation_executions (organization_id, workflow_id, approval_id, aws_connection_id) VALUES ($1, gen_random_uuid(), $2, $3)`, [ws.id, id, ws.accountRowId]))).toBe('23514');
  });
});

describe("one run per approval, whatever the application does (review M-1)", () => {
  /** Two used approvals in one workspace, each with its run; the first run has claimed the stop. */
  async function twoRuns() {
    const ws = await fx.workspace();
    const used = await approve(ws);
    const { executionId } = await service.claimApproval(deps(ws), ws.id, ws.admin, used);
    const { fencingToken } = await claim(ws, executionId, 'stop_instances');
    await admin.query(`UPDATE remediation_approvals SET status = 'executed', closed_at = now(), closed_reason = 'done' WHERE id = $1`, [used]);
    const other = await approve(ws);
    return { ws, used, other, executionId, fencingToken };
  }

  it("the review's attack, as devcontrol by direct SQL: a used run cannot be moved to another approval, so no second stop is claimed", async () => {
    const ws = await fx.workspace();
    const used = await approve(ws);
    const { executionId } = await service.claimApproval(deps(ws), ws.id, ws.admin, used);
    await claim(ws, executionId, 'stop_instances');
    // An unused approval of a second instance, to move the used run to.
    const instanceId = 'i-0dddddddddddddddd';
    const second = { ...ws, instanceId, findingId: await fx.finding(ws.id, instanceId) };
    const spare = await approve(second);
    await withOrgClient(app, ws.id, async (c) => {
      await c.query('BEGIN');
      // Each statement on its own savepoint, so the attack goes on as far as it can.
      const attempt = async (text: string, values: unknown[]) => {
        await c.query('SAVEPOINT s');
        const result = await code(c.query(text, values));
        if (result !== 'allowed') await c.query('ROLLBACK TO SAVEPOINT s');
        return result;
      };
      const newRun = 'INSERT INTO remediation_executions (organization_id, workflow_id, approval_id, aws_connection_id) VALUES ($1, $2, $2, $3)';
      const newStop = `INSERT INTO remediation_step_claims (organization_id, execution_id, step)
                       SELECT organization_id, id, 'stop_instances' FROM remediation_executions WHERE approval_id = $1`;
      try {
        expect(await attempt(newRun, [ws.id, used, ws.accountRowId])).toBe('23505');
        expect(await attempt('UPDATE remediation_executions SET approval_id = $2, workflow_id = $2 WHERE id = $1', [executionId, spare])).toBe('42501');
        expect(await attempt(newRun, [ws.id, used, ws.accountRowId])).toBe('23505');
        expect(await attempt(newStop, [used])).toBe('23505');
        // The same through the claim: moving it, or renaming its step, to free its place.
        expect(await attempt(`UPDATE remediation_step_claims SET step = 'create_snapshot' WHERE execution_id = $1`, [executionId])).toBe('42501');
        expect(await attempt(newStop, [used])).toBe('23505');
        expect((await c.query(`SELECT count(*)::int AS n FROM remediation_step_claims WHERE step = 'stop_instances'`)).rows[0].n).toBe(1);
      } finally {
        await c.query('ROLLBACK');
      }
    });
  });

  it('devcontrol may update no link, identity or start time of a run or a claim', async () => {
    const { ws, other, executionId, fencingToken } = await twoRuns();
    for (const change of [`approval_id = '${other}'`, `workflow_id = '${other}'`, 'organization_id = organization_id', 'id = gen_random_uuid()', 'aws_connection_id = gen_random_uuid()', `kind = 'execute'`, 'started_at = now()']) {
      expect({ change, code: await code(sql(ws.id, `UPDATE remediation_executions SET ${change} WHERE id = $1`, [executionId])) }).toEqual({ change, code: '42501' });
    }
    for (const change of ['execution_id = gen_random_uuid()', 'organization_id = organization_id', `step = 'create_snapshot'`, 'attempt = 1', 'claimed_at = now()']) {
      expect({ change, code: await code(sql(ws.id, `UPDATE remediation_step_claims SET ${change} WHERE fencing_token = $1`, [fencingToken])) }).toEqual({ change, code: '42501' });
    }
  });

  it('nor may the table owner, by trigger', async () => {
    const { other, executionId, fencingToken } = await twoRuns();
    for (const change of [`approval_id = '${other}', workflow_id = '${other}'`, 'id = gen_random_uuid()', 'aws_connection_id = gen_random_uuid()', `started_at = started_at - interval '1 hour'`]) {
      expect({ change, code: await code(admin.query(`UPDATE remediation_executions SET ${change} WHERE id = $1`, [executionId])) }).toEqual({ change, code: 'RM003' });
    }
    for (const change of ['execution_id = gen_random_uuid()', `step = 'create_snapshot'`, `claimed_at = claimed_at - interval '1 hour'`]) {
      expect({ change, code: await code(admin.query(`UPDATE remediation_step_claims SET ${change} WHERE fencing_token = $1`, [fencingToken])) }).toEqual({ change, code: 'RM003' });
    }
  });

  it('a run needs an approval that is being used: not one never claimed, ended, or of another workspace', async () => {
    const { ws, used, other } = await twoRuns();
    const insert = (org: string, approval: string) => code(sql(org, 'INSERT INTO remediation_executions (organization_id, workflow_id, approval_id, aws_connection_id) VALUES ($1, $2, $2, $3)', [org, approval, ws.accountRowId]));
    expect(await insert(ws.id, other)).toBe('RM004');
    expect(await insert(ws.id, used)).toBe('RM004');
    const stranger = await fx.workspace();
    expect(await insert(stranger.id, other)).toBe('RM004');
  });

  it('normal status updates work as devcontrol; an ended run or claim does not go back', async () => {
    const ws = await fx.workspace();
    const { executionId } = await service.claimApproval(deps(ws), ws.id, ws.admin, await approve(ws));
    const { fencingToken } = await claim(ws, executionId, 'create_snapshot');
    await withOrgTransaction(app, ws.id, async (c) => {
      expect((await c.query(`UPDATE remediation_step_claims SET state = 'in_flight_at_disconnect', marked_in_flight_at = now() WHERE fencing_token = $1`, [fencingToken])).rowCount).toBe(1);
      expect((await c.query(`UPDATE remediation_step_claims SET state = 'succeeded', outcome_at = now(), outcome_code = 'ok' WHERE fencing_token = $1`, [fencingToken])).rowCount).toBe(1);
      expect((await c.query(`UPDATE remediation_executions SET phase = 'waiting_for_snapshot' WHERE id = $1`, [executionId])).rowCount).toBe(1);
      expect((await c.query(`UPDATE remediation_executions SET state = 'failed', phase = 'done', outcome_code = 'snapshot_failed', finished_at = now() WHERE id = $1`, [executionId])).rowCount).toBe(1);
    });
    expect(await code(sql(ws.id, `UPDATE remediation_executions SET state = 'running' WHERE id = $1`, [executionId]))).toBe('RM004');
    expect(await code(sql(ws.id, `UPDATE remediation_step_claims SET state = 'claimed' WHERE fencing_token = $1`, [fencingToken]))).toBe('RM004');
  });

  it.each(['completed', 'failed', 'cancelled', 'stopped_by_disconnect', 'outcome_unknown'])('a run that ended as %s cannot run again', async (ended) => {
    const ws = await fx.workspace();
    const { executionId } = await service.claimApproval(deps(ws), ws.id, ws.admin, await approve(ws));
    await withOrgTransaction(app, ws.id, async (c) => {
      expect((await c.query('UPDATE remediation_executions SET state = $2, finished_at = now() WHERE id = $1', [executionId, ended])).rowCount).toBe(1);
    });
    expect(await code(sql(ws.id, `UPDATE remediation_executions SET state = 'running' WHERE id = $1`, [executionId]))).toBe('RM004');
    expect(await code(admin.query(`UPDATE remediation_executions SET state = 'running' WHERE id = $1`, [executionId]))).toBe('RM004');
  });

  /** An approval in use without its run yet, as between the service's two statements; `then` runs as devcontrol and is rolled back. */
  async function inUse(then: (ws: Workspace, insertRun: (connectionId: string, state: string) => Promise<string>) => Promise<void>) {
    const ws = await fx.workspace();
    const id = await approve(ws);
    await withOrgClient(app, ws.id, async (c) => {
      await c.query('BEGIN');
      try {
        await c.query(`UPDATE remediation_approvals SET status = 'executing' WHERE id = $1`, [id]);
        await then(ws, async (connectionId, state) => {
          await c.query('SAVEPOINT s');
          const result = await code(c.query('INSERT INTO remediation_executions (organization_id, workflow_id, approval_id, aws_connection_id, state) VALUES ($1, $2, $2, $3, $4)', [ws.id, id, connectionId, state]));
          await c.query('ROLLBACK TO SAVEPOINT s');
          return result;
        });
      } finally {
        await c.query('ROLLBACK');
      }
    });
  }

  it("a new run uses its approval's AWS connection (N-10)", async () => {
    const stranger = await fx.workspace();
    await inUse(async (ws, insertRun) => {
      expect(await insertRun(stranger.accountRowId, 'running')).toBe('RM004');
      expect(await insertRun(ws.accountRowId, 'running')).toBe('allowed');
    });
  });

  it('a new run cannot arrive already ended (N-10)', async () => {
    await inUse(async (ws, insertRun) => {
      for (const ended of ['completed', 'failed', 'cancelled', 'stopped_by_disconnect', 'outcome_unknown']) {
        expect({ ended, code: await insertRun(ws.accountRowId, ended) }).toEqual({ ended, code: 'RM004' });
      }
      expect(await insertRun(ws.accountRowId, 'running')).toBe('allowed');
    });
  });

  it("the service's own run is running, on the approval's connection", async () => {
    const ws = await fx.workspace();
    const { executionId } = await service.claimApproval(deps(ws), ws.id, ws.admin, await approve(ws));
    expect((await admin.query('SELECT state, aws_connection_id FROM remediation_executions WHERE id = $1', [executionId])).rows[0]).toEqual({ state: 'running', aws_connection_id: ws.accountRowId });
  });
});

describe('a verification result is recorded once (review L-3)', () => {
  /** A run whose verification is recorded as devcontrol, and a second run without one. */
  async function recorded(outcome: 'verifying' | 'verified') {
    const ws = await fx.workspace();
    const { executionId } = await service.claimApproval(deps(ws), ws.id, ws.admin, await approve(ws));
    const instanceId = 'i-0eeeeeeeeeeeeeeee';
    if (outcome === 'verified') await claim(ws, executionId, 'stop_instances');
    if (outcome === 'verified') await admin.query(`UPDATE remediation_step_claims SET state = 'succeeded', outcome_code = 'accepted', outcome_at = now() WHERE execution_id = $1 AND step = 'stop_instances'`, [executionId]);
    const second = { ...ws, instanceId, findingId: await fx.finding(ws.id, instanceId) };
    const { executionId: otherRun } = await service.claimApproval(deps(second), ws.id, ws.admin, await approve(second));
    await withOrgTransaction(app, ws.id, async (c) => {
      await c.query(`INSERT INTO remediation_verifications (organization_id, execution_id, observed_state, outcome, verified_at)
                     VALUES ($1, $2, $3, $4::text, CASE WHEN $4::text = 'verified' THEN now() END)`, [ws.id, executionId, outcome === 'verified' ? 'stopped' : 'stopping', outcome]);
    });
    return { ws, executionId, otherRun };
  }
  const REWRITE = `outcome = 'failed', verified_at = NULL, observed_state = 'running'`;

  it("the review's attack, as devcontrol by direct SQL: neither moved to another run nor rewritten", async () => {
    const { ws, executionId, otherRun } = await recorded('verified');
    const attempt = async (change: string) => ({ change, code: await code(sql(ws.id, `UPDATE remediation_verifications SET ${change} WHERE execution_id = $1`, [executionId])) });
    for (const change of [`execution_id = '${otherRun}'`, 'id = gen_random_uuid()', 'organization_id = organization_id', 'started_at = now()']) expect(await attempt(change)).toEqual({ change, code: '42501' });
    // The worker may write these while verifying (PR-2); once recorded, the trigger refuses.
    for (const change of [REWRITE, 'last_polled_at = now()', 'polls = 1', `outcome = 'not_confirmed', verified_at = NULL`, 'verified_at = now()']) expect(await attempt(change)).toEqual({ change, code: 'RM003' });
    expect((await admin.query('SELECT outcome, observed_state FROM remediation_verifications WHERE execution_id = $1', [executionId])).rows).toEqual([{ outcome: 'verified', observed_state: 'stopped' }]);
  });

  it('nor by the table owner, by trigger', async () => {
    const { executionId, otherRun } = await recorded('verified');
    for (const change of [REWRITE, 'polls = polls + 1', `verified_at = verified_at + interval '1 hour'`, `execution_id = '${otherRun}'`]) {
      expect({ change, code: await code(admin.query(`UPDATE remediation_verifications SET ${change} WHERE execution_id = $1`, [executionId])) }).toEqual({ change, code: 'RM003' });
    }
  });

  it('while verifying, its run is fixed but its result can still be recorded, once', async () => {
    const { executionId, otherRun } = await recorded('verifying');
    const change = (set: string) => code(admin.query(`UPDATE remediation_verifications SET ${set} WHERE execution_id = $1`, [executionId]));
    for (const set of [`execution_id = '${otherRun}'`, 'id = gen_random_uuid()', `started_at = started_at - interval '1 hour'`]) expect({ set, code: await change(set) }).toEqual({ set, code: 'RM003' });
    expect(await change('polls = polls + 1, last_polled_at = now()')).toBe('allowed');
    expect(await change(`outcome = 'not_confirmed'`)).toBe('allowed');
    expect(await change(`outcome = 'verified', observed_state = 'stopped', verified_at = now()`)).toBe('RM003');
  });
});

describe('only the original approver applies "Approve only" (Q23)', () => {
  it("anyone else's attempt is refused and uses nothing up", async () => {
    const ws = await fx.workspace();
    const id = await approve(ws, ws.admin);
    expect(await code(service.claimApproval(deps(ws), ws.id, ws.owner, id))).toBe('FORBIDDEN');
    expect((await stored(id)).status).toBe('approved');
    expect(await code(service.claimApproval(deps(ws), ws.id, ws.admin, id))).toBe('allowed');
  });

  it('nor the approver once they are no longer an owner or admin', async () => {
    const ws = await fx.workspace();
    const id = await approve(ws, ws.admin);
    await admin.query(`UPDATE organization_memberships SET role = 'member' WHERE organization_id = $1 AND user_id = $2`, [ws.id, ws.admin]);
    expect(await code(service.claimApproval(deps(ws), ws.id, ws.admin, id))).toBe('FORBIDDEN');
    expect((await stored(id)).status).toBe('approved');
  });
});

describe('approvals expire after 24 hours', () => {
  it('usable before, refused after, and a new one can then be given', async () => {
    const ws = await fx.workspace();
    const id = await approve(ws);
    await fx.ageApproval(id, '23 hours 59 minutes');
    expect((await service.detail(deps(ws), ws.id, id)).approval.status).toBe('approved');
    await fx.ageApproval(id, '1 minute');
    expect((await service.detail(deps(ws), ws.id, id)).approval.status).toBe('expired');
    expect((await stored(id)).status).toBe('approved'); // the database must refuse it by the clock, not by a job having run
    expect(await code(sql(ws.id, `UPDATE remediation_approvals SET status = 'executing' WHERE id = $1`, [id]))).toBe('RM002');
    expect(await code(service.claimApproval(deps(ws), ws.id, ws.admin, id))).toBe('APPROVAL_EXPIRED');
    expect((await stored(id)).status).toBe('expired');
    expect(await code(approve(ws))).toBe('allowed');
    expect(await events(ws.id)).toEqual(['approval.created', 'approval.expired', 'approval.created']);
  });

  it('approving again closes the expired one by itself; one that has not expired cannot be marked expired', async () => {
    const ws = await fx.workspace();
    const first = await approve(ws);
    expect(await code(sql(ws.id, `UPDATE remediation_approvals SET status = 'expired', closed_at = now() WHERE id = $1`, [first]))).toBe('RM004');
    await fx.ageApproval(first, '25 hours');
    await approve(ws);
    expect((await stored(first)).status).toBe('expired');
  });
});

describe('pause applying', () => {
  it('owners and admins pause; it voids unused approvals and blocks approving and applying', async () => {
    const ws = await fx.workspace();
    const id = await approve(ws);
    for (const who of [ws.member, ws.viewer]) expect(await code(service.pause(deps(ws), ws.id, who))).toBe('FORBIDDEN');
    expect(await service.pause(deps(ws), ws.id, ws.admin)).toMatchObject({ state: { paused: true, epoch: 1, pausedBy: 'Rem admin' }, approvalsVoided: 1, runsCancelled: 0, stopsAlreadySent: 0 });
    expect(await stored(id)).toMatchObject({ status: 'voided', closed_reason: 'paused' });
    expect(await code(approve(ws))).toBe('PAUSED');
    expect(await code(service.claimApproval(deps(ws), ws.id, ws.admin, id))).toBe('PAUSED');
    expect(await events(ws.id)).toEqual(['approval.created', 'pause.paused', 'approval.voided']);
    // The database refuses a new approval while paused, whatever the service does.
    expect(await code(sql(ws.id, COPY_APPROVAL, [id]))).toBe('RM001');
    // Again: nothing changes.
    expect(await service.pause(deps(ws), ws.id, ws.owner)).toMatchObject({ state: { epoch: 1, pausedBy: 'Rem admin' }, approvalsVoided: 0 });
  });

  it('works with the feature flag off', async () => {
    const ws = await fx.workspace('free');
    expect(await service.pause(deps(ws, {}, { enabled: () => false }), ws.id, ws.owner)).toMatchObject({ state: { paused: true } });
  });

  it('only an owner resumes, and the old approval stays dead: a fresh one is needed', async () => {
    const ws = await fx.workspace();
    const old = await approve(ws);
    await service.pause(deps(ws), ws.id, ws.admin);
    for (const who of [ws.admin, ws.member, ws.viewer]) expect(await code(service.resume(deps(ws), ws.id, who))).toBe('FORBIDDEN');
    expect((await service.readPause(deps(ws), ws.id)).paused).toBe(true);
    expect(await service.resume(deps(ws), ws.id, ws.owner)).toMatchObject({ paused: false, epoch: 1, resumedBy: 'Rem owner' });
    expect(await code(service.claimApproval(deps(ws), ws.id, ws.admin, old))).toBe('APPROVAL_NOT_USABLE');
    const fresh = await approve(ws);
    expect((await stored(fresh)).pause_epoch).toBe(1);
    expect(await code(service.claimApproval(deps(ws), ws.id, ws.admin, fresh))).toBe('allowed');
  });

  it('an approval from before the pause cannot be used after it even if voiding it was missed', async () => {
    const ws = await fx.workspace();
    const id = await approve(ws);
    // A pause and resume that never touched the approval.
    await admin.query('UPDATE remediation_pause_states SET paused = TRUE, paused_at = now(), pause_epoch = pause_epoch + 1 WHERE organization_id = $1', [ws.id]);
    await admin.query('UPDATE remediation_pause_states SET paused = FALSE WHERE organization_id = $1', [ws.id]);
    expect((await stored(id)).status).toBe('approved');
    expect((await service.detail(deps(ws), ws.id, id)).approval.status).toBe('voided');
    expect(await code(sql(ws.id, `UPDATE remediation_approvals SET status = 'executing' WHERE id = $1`, [id]))).toBe('RM001');
    expect(await code(service.claimApproval(deps(ws), ws.id, ws.admin, id))).toBe('APPROVAL_NOT_USABLE');
  });

  const PAUSED = { code: 'paused', message: 'Applying is paused for this workspace. After it is resumed, a new approval is needed. No change was made in AWS.' };
  const NOT_USABLE = { code: 'approval_not_usable', message: 'This approval was already used, or it was revoked or cancelled. Approve again to apply. No change was made in AWS.' };
  const refusedApply = async (ws: Workspace, id: string) => {
    const e = await service.claimApproval(deps(ws), ws.id, ws.admin, id).then(() => 'allowed', (error) => error);
    expect(e).toBeInstanceOf(service.RemediationRefusal);
    return { status: e.statusCode, code: e.code, message: e.message, details: e.details };
  };
  const only = (reason: typeof PAUSED) => ({ status: 409, code: reason.code.toUpperCase(), message: reason.message, details: { refusals: [reason] } });

  it('applying an approval that a pause voided, still paused: says that applying is paused (N-6)', async () => {
    const ws = await fx.workspace();
    const id = await approve(ws);
    await service.pause(deps(ws), ws.id, ws.owner);
    expect(await refusedApply(ws, id)).toEqual(only(PAUSED));
  });

  it('applying an approval that a pause voided, since resumed: says that it cannot be used, not that applying is paused (N-6)', async () => {
    const ws = await fx.workspace();
    const id = await approve(ws);
    await service.pause(deps(ws), ws.id, ws.owner);
    await service.resume(deps(ws), ws.id, ws.owner);
    expect(await refusedApply(ws, id)).toEqual(only(NOT_USABLE));
    // Paused again: that is true again.
    await service.pause(deps(ws), ws.id, ws.owner);
    expect(await refusedApply(ws, id)).toEqual(only(PAUSED));
  });

  it.each<[string, boolean, typeof PAUSED]>([
    ['a pause and its resume both land during one pre-check: says that the approval cannot be used, not that applying is paused (N-7)', true, NOT_USABLE],
    ['only a pause lands during a pre-check: says that applying is paused', false, PAUSED],
  ])('%s', async (_name, resumed, reason) => {
    const ws = await fx.workspace();
    const id = await approve(ws);
    const calls: string[] = [];
    let connections = 0;
    // The first connection reads the approval, still good. The pause lands before the next one, which goes on to judge it.
    const source = { connect: async () => {
      connections += 1;
      if (connections === 2) {
        await service.pause(deps(ws), ws.id, ws.owner);
        if (resumed) await service.resume(deps(ws), ws.id, ws.owner);
      }
      return app.connect();
    } } as service.RemediationApprovalDeps['source'];
    const result = await service.previewPrecheck(deps(ws, {}, { source, clients: async () => fakeClients(ws, {}, calls) }), ws.id, id);
    expect(connections).toBeGreaterThan(2); // It did go on after the pause.
    expect(result).toEqual({ passed: false, instanceChecked: false, refusals: [reason] });
    expect(calls).toEqual([]);
    expect(await service.readPause(deps(ws), ws.id)).toMatchObject({ paused: !resumed, epoch: 1 });
  });

  it('cancels a run that has not claimed the stop; the run can then claim nothing', async () => {
    const ws = await fx.workspace();
    const id = await approve(ws);
    const { executionId } = await service.claimApproval(deps(ws), ws.id, ws.admin, id);
    await claim(ws, executionId, 'create_snapshot');
    expect(await service.pause(deps(ws), ws.id, ws.owner)).toMatchObject({ runsCancelled: 1, stopsAlreadySent: 0 });
    expect((await admin.query('SELECT state, outcome_code FROM remediation_executions WHERE id = $1', [executionId])).rows[0]).toEqual({ state: 'cancelled', outcome_code: 'paused' });
    expect((await stored(id)).status).toBe('voided');
    expect(await code(claim(ws, executionId, 'stop_instances'))).toBe('LEASE_LOST');
    await service.resume(deps(ws), ws.id, ws.owner);
    expect(await code(claim(ws, executionId, 'stop_instances'))).toBe('LEASE_LOST');
  });

  it('a stop already claimed cannot be recalled: the run goes on and the pause says so', async () => {
    const ws = await fx.workspace();
    const { executionId } = await service.claimApproval(deps(ws), ws.id, ws.admin, await approve(ws));
    await claim(ws, executionId, 'stop_instances');
    expect(await service.pause(deps(ws), ws.id, ws.owner)).toMatchObject({ runsCancelled: 0, stopsAlreadySent: 1 });
    expect((await admin.query('SELECT state FROM remediation_executions WHERE id = $1', [executionId])).rows[0].state).toBe('running');
  });

  it('a pause and a stop claim at once: whichever commits first decides, never both', async () => {
    for (let i = 0; i < 5; i += 1) {
      const ws = await fx.workspace();
      const { executionId } = await service.claimApproval(deps(ws), ws.id, ws.admin, await approve(ws));
      const lease = await fx.readyFor('stop_instances', executionId);
      const [claimed, pause] = await Promise.all([code(service.claimStep(deps(ws), ws.id, executionId, 'stop_instances', lease)), service.pause(deps(ws), ws.id, ws.owner)]);
      expect(claimed === 'allowed' ? pause : { ...pause, claim: claimed }).toMatchObject(claimed === 'allowed' ? { runsCancelled: 0, stopsAlreadySent: 1 } : { runsCancelled: 1, stopsAlreadySent: 0, claim: 'LEASE_LOST' });
    }
  });

  it('the epoch goes up exactly at a pause', async () => {
    const ws = await fx.workspace();
    await withOrgTransaction(app, ws.id, (c) => repo.lockPause(c, ws.id, 'UPDATE'));
    expect(await code(sql(ws.id, 'UPDATE remediation_pause_states SET paused = TRUE, paused_at = now()'))).toBe('RM004');
    expect(await code(sql(ws.id, 'UPDATE remediation_pause_states SET pause_epoch = pause_epoch + 1'))).toBe('RM004');
  });
});

describe('steps', () => {
  it('each known step once per run; nothing that starts an instance exists (Q5)', async () => {
    const ws = await fx.workspace();
    const { executionId } = await service.claimApproval(deps(ws), ws.id, ws.admin, await approve(ws));
    await claim(ws, executionId, 'create_snapshot');
    expect(await code(claim(ws, executionId, 'create_snapshot'))).toBe('23505');
    expect(await code(claim(ws, executionId, 'start_instances' as never))).toBe('23514');
    await admin.query(`UPDATE remediation_executions SET state = 'failed' WHERE id = $1`, [executionId]);
    expect(await code(claim(ws, executionId, 'stop_instances'))).toBe('LEASE_LOST');
  });

  it('verified means AWS reported the instance as stopped', async () => {
    const ws = await fx.workspace();
    const { executionId } = await service.claimApproval(deps(ws), ws.id, ws.admin, await approve(ws));
    await claim(ws, executionId, 'stop_instances');
    await admin.query(`UPDATE remediation_step_claims SET state = 'succeeded', outcome_code = 'accepted', outcome_at = now() WHERE execution_id = $1 AND step = 'stop_instances'`, [executionId]);
    const verify = (state: string | null) => code(sql(ws.id,
      `INSERT INTO remediation_verifications (organization_id, execution_id, observed_state, outcome, verified_at) VALUES ($1, $2, $3, 'verified', now())`, [ws.id, executionId, state]));
    expect([await verify('stopping'), await verify(null), await verify('stopped')]).toEqual(['23514', '23514', 'allowed']);
  });

  it('with the flag off, nothing can be claimed', async () => {
    const ws = await fx.workspace();
    const id = await approve(ws);
    expect(await code(service.claimApproval(deps(ws, {}, { enabled: () => false }), ws.id, ws.admin, id))).toBe('APPROVALS_DISABLED');
  });
});

describe('history cannot be changed (Q13)', () => {
  it('devcontrol can change no content, and delete nothing', async () => {
    const ws = await fx.workspace();
    const id = await approve(ws);
    for (const change of [`risk_level = 'low'`, `evidence = '{}'`, `expires_at = expires_at + interval '1 day'`, 'approved_by = NULL', `approved_by_display_name = 'x'`]) {
      expect(await code(sql(ws.id, `UPDATE remediation_approvals SET ${change} WHERE id = $1`, [id]))).toBe('42501');
    }
    for (const t of ['approvals', 'events', 'executions', 'step_claims', 'verifications', 'snapshots', 'pause_states', 'access_roles']) {
      expect({ t, code: await code(sql(ws.id, `DELETE FROM remediation_${t}`)) }).toEqual({ t, code: '42501' });
    }
    expect(await code(sql(ws.id, 'DELETE FROM aws_org_remediation_external_ids'))).toBe('42501');
    expect(await code(sql(ws.id, `UPDATE remediation_events SET reason_code = 'x'`))).toBe('42501');
    expect(await code(sql(ws.id, 'TRUNCATE remediation_events'))).toBe('42501');
  });

  it('nor the table owner, by trigger', async () => {
    const ws = await fx.workspace();
    const id = await approve(ws);
    for (const change of [`risk_level = 'high'`, `evidence = '{}'`, 'approved_by = NULL', `approved_by = '${ws.owner}'`]) {
      expect(await code(admin.query(`UPDATE remediation_approvals SET ${change} WHERE id = $1`, [id]))).toBe('RM003');
    }
  });

  it('deleting the approver clears the link and keeps the name', async () => {
    const ws = await fx.workspace();
    const id = await approve(ws, ws.admin);
    await service.pause(deps(ws), ws.id, ws.admin);
    await admin.query('DELETE FROM organization_memberships WHERE user_id = $1', [ws.admin]);
    await admin.query('DELETE FROM users WHERE id = $1', [ws.admin]);
    expect(await stored(id)).toMatchObject({ approved_by: null, approved_by_display_name: 'Rem admin' });
    const { approval, events: history } = await service.detail(deps(ws), ws.id, id);
    expect(approval).toMatchObject({ approvedBy: null, approvedByName: 'Rem admin', approvedByEmail: null });
    expect(history[0]).toMatchObject({ event: 'approval.created', actorName: 'Rem admin' });
  });
});

describe('tenant isolation, as devcontrol', () => {
  it("another workspace's rows cannot be read, changed, written or linked to", async () => {
    const [a, b] = [await fx.workspace(), await fx.workspace()];
    const id = await approve(a);
    const { executionId } = await service.claimApproval(deps(a), a.id, a.admin, id);
    await claim(a, executionId, 'create_snapshot');
    await sql(a.id, 'SELECT 1');
    await withOrgTransaction(app, a.id, async (c) => {
      await c.query(`INSERT INTO remediation_verifications (organization_id, execution_id) VALUES ($1, $2)`, [a.id, executionId]);
      await c.query(`INSERT INTO remediation_snapshots (organization_id, execution_id, region, snapshot_id, volume_id) VALUES ($1, $2, 'us-east-1', 'snap-0123456789abcdef0', 'vol-0123456789abcdef0')`, [a.id, executionId]);
    });
    for (const t of ['remediation_approvals', 'remediation_events', 'remediation_executions', 'remediation_step_claims', 'remediation_verifications',
      'remediation_snapshots', 'remediation_pause_states', 'remediation_access_roles', 'aws_org_remediation_external_ids']) {
      // No filter in the SQL: row level security alone.
      expect({ t, own: (await sql(a.id, `SELECT 1 FROM ${t}`)).rows.length > 0, others: (await sql(b.id, `SELECT 1 FROM ${t} WHERE organization_id = $1`, [a.id])).rows.length }).toEqual({ t, own: true, others: 0 });
    }
    expect((await sql(b.id, `UPDATE remediation_approvals SET status = 'revoked', closed_at = now() WHERE id = $1`, [id])).rowCount).toBe(0);
    expect((await sql(b.id, `UPDATE remediation_pause_states SET paused = TRUE WHERE organization_id = $1`, [a.id])).rowCount).toBe(0);
    expect(await code(sql(b.id, `INSERT INTO remediation_events (organization_id, event, actor_type) VALUES ($1, 'pause.paused', 'system')`, [a.id]))).toBe('42501');
    expect(await code(sql(b.id, `INSERT INTO remediation_events (organization_id, approval_id, event, actor_type) VALUES ($1, $2, 'approval.revoked', 'system')`, [b.id, id]))).toBe('23503');
    for (const attempt of [() => service.detail(deps(b), b.id, id), () => service.revoke(deps(b), b.id, b.owner, id), () => service.claimApproval(deps(b), b.id, b.owner, id), () => service.previewPrecheck(deps(b), b.id, id)]) {
      expect(await code(attempt())).toBe('NOT_FOUND');
    }
    expect(await service.list(deps(b), b.id, 10)).toEqual([]);
    expect(await code(service.approve(deps(b), b.id, b.owner, { findingId: a.findingId }))).toBe('NOT_FOUND');
  });

  it('with no workspace set, nothing is visible', async () => {
    const c = await app.connect();
    try {
      expect((await c.query('SELECT count(*)::int AS n FROM remediation_approvals')).rows[0].n).toBe(0);
    } finally {
      c.release();
    }
  });
});

describe('revoking and the pre-check preview', () => {
  it('any owner or admin revokes an unused approval, once', async () => {
    const ws = await fx.workspace();
    const id = await approve(ws, ws.admin);
    expect(await code(service.revoke(deps(ws), ws.id, ws.member, id))).toBe('FORBIDDEN');
    await service.revoke(deps(ws), ws.id, ws.owner, id);
    expect(await code(service.revoke(deps(ws), ws.id, ws.owner, id))).toBe('APPROVAL_NOT_USABLE');
    expect(await code(service.claimApproval(deps(ws), ws.id, ws.admin, id))).toBe('APPROVAL_NOT_USABLE');
  });

  it('reports every refusal and uses nothing up; without the allowlist and a ready role it never passes', async () => {
    const ws = await fx.workspace('enterprise', { ready: false });
    await fx.allowlist(ws.id, true);
    const id = await approve(ws);
    const codes = async (aws: FakeAws = {}) => (await service.previewPrecheck(deps(ws, aws), ws.id, id)).refusals.map((r) => r.code);
    expect(await codes()).toEqual(['role_not_ready']);
    expect(await codes({ instance: instanceOf(ws.instanceId, { InstanceType: 't3.large', Tags: [{ Key: 'devcontrol:protect', Value: '' }] }) }))
      .toEqual(['role_not_ready', 'protected', 'instance_changed', 'risk_changed']);
    expect((await stored(id)).status).toBe('approved');
    expect(await events(ws.id)).toEqual(['approval.created']);
    await admin.query(`UPDATE organization_memberships SET is_active = false WHERE organization_id = $1 AND user_id = $2`, [ws.id, ws.admin]);
    expect(await codes()).toContain('approver_not_allowed');
  });

  it('reads no AWS once the workspace itself rules it out', async () => {
    const ws = await fx.workspace();
    const id = await approve(ws);
    const clients = jest.fn();
    const check = () => service.previewPrecheck(deps(ws, {}, { clients }), ws.id, id);
    await fx.allowlist(ws.id, false);
    expect(await check()).toMatchObject({ passed: false, instanceChecked: false, refusals: [{ code: 'not_allowlisted' }] });
    await fx.allowlist(ws.id, true);
    await service.pause(deps(ws), ws.id, ws.owner);
    expect(await check()).toMatchObject({ passed: false, instanceChecked: false });
    expect(clients).not.toHaveBeenCalled();
  });
});
