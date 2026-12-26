/**
 * Cost Explorer not-ready fix, F4 and F7 (cost-explorer-ready.ts), over the real database:
 *
 *   F4  a successful cost read turns the connection's saved not_ready ce:GetCostAndUsage
 *       entry into verified: that organization's connected account only (two orgs, two
 *       accounts), fenced on the connection the read used, idempotent, monotonic (never over
 *       a check saved after the read started), and never over a denied (or any other) entry;
 *       every other entry, the order, the check's date and its trigger are kept.
 *   F7  only when that write changed the entry and no proposal was ever made (none, or
 *       unavailable): the existing proposal logic, under its existing eligibility (a Cost
 *       Explorer client, an account ID in the role ARN), runs ONCE; a decided proposal is
 *       never replaced; a result that is again unavailable is not saved.
 *   The reader round trip: what saveCheckResults writes, connectionChecksView serves.
 *
 * No AWS call: the proposal's Cost Explorer is a double. Placeholders only.
 */
import { Pool } from 'pg';
import { GetCostAndUsageCommand } from '@aws-sdk/client-cost-explorer';
import { pool as appPool } from '../../config/database';
import { ensureSharedFixtureTable } from '../../routes/__tests__/shared-fixture-tables';
import { afterCostExplorerReadSucceeded } from '../cost-explorer-ready';
import { awsConnectionIdentity, type AwsAccountRow } from '../../repositories/aws-accounts.repository';
import { connectionChecksView, readConnectionChecks, saveCheckResults } from '../../repositories/aws-connection-checks.repository';
import type { PermissionCheckEntry } from '../connect-permission-check';

function dbConfig() {
  return {
    host: process.env.DB_HOST || 'localhost',
    port: parseInt(process.env.DB_PORT || '5432'),
    database: process.env.DB_NAME || 'platform_portal',
    user: process.env.DB_USER || 'postgres',
    password: process.env.DB_PASSWORD || 'postgres',
  };
}

const pool = new Pool(dbConfig());
const createdOrgIds: string[] = [];
const uniqueSuffix = () => `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const uniqueAccountId = () => String(100000000000 + Math.floor(Math.random() * 899999999999));

const CHECKED_AT = new Date('2026-12-01T10:00:00.000Z');
const READ_AT = new Date('2026-12-02T09:00:00.000Z');

/** A proposal already made (placeholder evidence, the stored shape). */
const EXISTING_PROPOSAL = {
  rule_version: 2, basis: 'cost_explorer_30d_usage', period: { start: '2026-10-31', end: '2026-11-30' }, region: 'eu-central-1', current: 'us-east-1',
  outcome: 'proposed', total_amount: 50, top: [{ region: 'eu-central-1', share: 100, amount: 50 }], other_regions: null, current_share: 0, current_amount: 0, non_region_amount: 0,
};

const ACTIONS = ['ec2:DescribeRegions', 's3:ListAllMyBuckets', 'lambda:ListFunctions', 'cloudwatch:GetMetricData', 'ce:GetCostAndUsage', 'resource-explorer-2:Search'];
/** Six entries: the five others verified, Cost Explorer in `ce` (and `s3` for the mixed case). */
function results(ce: Partial<PermissionCheckEntry>, s3: Partial<PermissionCheckEntry> = { status: 'verified' }): PermissionCheckEntry[] {
  return ACTIONS.map((action) => ({
    action,
    status: 'verified',
    ...(action === 'ce:GetCostAndUsage' ? ce : action === 's3:ListAllMyBuckets' ? s3 : {}),
  })) as PermissionCheckEntry[];
}

async function connection(opts: {
  permission: PermissionCheckEntry[] | null;
  checkedAt?: Date;
  proposalState?: string | null;
  roleArn?: (accountId: string) => string;
}): Promise<{ orgId: string; account: AwsAccountRow }> {
  const suffix = uniqueSuffix();
  const orgId = (await pool.query(
    `INSERT INTO organizations (name, slug, display_name, subscription_tier, subscription_status) VALUES ($1, $2, $1, 'free', 'free') RETURNING id`,
    [`CE Ready ${suffix}`, `ce-ready-${suffix}`])).rows[0].id as string;
  createdOrgIds.push(orgId);
  const accountId = uniqueAccountId();
  const roleArn = (opts.roleArn ?? ((id) => `arn:aws:iam::${id}:role/DevControlRole`))(accountId);
  const account = (await pool.query(
    `INSERT INTO aws_accounts (org_id, role_arn, account_id, external_id, region, status, connected_at)
     VALUES ($1, $2, $3, 'placeholder-external-id', 'us-east-1', 'active', now())
     RETURNING id::text AS id, org_id::text AS org_id, account_id, role_arn, external_id, region, nickname, status, connected_at`,
    [orgId, roleArn, accountId])).rows[0] as AwsAccountRow;
  // The proposal columns as the app writes them (the CHECK constraints of 202611161200_add_aws_connection_checks_home_region_proposal): a time with any
  // state, an object for a decided or open proposal, a decision time for accepted/dismissed/superseded.
  const state = opts.proposalState ?? null;
  const withProposal = state !== null && state !== 'unavailable';
  const decided = state === 'accepted' || state === 'dismissed' || state === 'superseded';
  await pool.query(
    `INSERT INTO aws_connection_checks (aws_account_id, organization_id, permission_results, permission_checked_at, permission_trigger,
                                        home_region_proposal_state, home_region_proposal, home_region_proposed_at, home_region_decided_at)
     VALUES ($1, $2, $3::jsonb, $4, 'connect', $5, $6::jsonb, $7, $8)`,
    [
      account.id, orgId, opts.permission === null ? null : JSON.stringify(opts.permission), opts.permission === null ? null : (opts.checkedAt ?? CHECKED_AT),
      state, withProposal ? JSON.stringify(EXISTING_PROPOSAL) : null, state === null ? null : CHECKED_AT, decided ? CHECKED_AT : null,
    ]
  );
  return { orgId, account };
}

const row = async (orgId: string) =>
  (await pool.query(
    `SELECT permission_results, permission_checked_at, permission_trigger, updated_at, home_region_proposal_state AS proposal_state,
            home_region_proposal AS proposal, home_region_proposed_at AS proposed_at
       FROM aws_connection_checks WHERE organization_id = $1`, [orgId])).rows[0];

/** The proposal's Cost Explorer double: one page with these region amounts. */
function costExplorer(groups: Record<string, string> | Error, Unit = 'USD') {
  return {
    send: jest.fn(async (command: GetCostAndUsageCommand) => {
      expect(command).toBeInstanceOf(GetCostAndUsageCommand);
      if (groups instanceof Error) throw groups;
      return {
        $metadata: {},
        ResultsByTime: [{ Groups: Object.entries(groups).map(([region, amount]) => ({ Keys: [region], Metrics: { UnblendedCost: { Amount: amount, Unit } } })) }],
      };
    }),
  };
}
/** A clear leader outside the home region (us-east-1): proposed. */
const CLEAR_LEADER = { 'eu-west-1': '90.00', 'us-east-1': '10.00' };

const read = (orgId: string, account: AwsAccountRow, ce: ReturnType<typeof costExplorer> | null = null, readStartedAt = READ_AT) =>
  afterCostExplorerReadSucceeded({ organizationId: orgId, account, readStartedAt, costExplorer: ce, now: () => READ_AT });

let logs: jest.SpyInstance[];
beforeAll(async () => {
  await ensureSharedFixtureTable(pool, 'aws_accounts');
});
beforeEach(() => {
  logs = (['log', 'warn', 'error'] as const).map((m) => jest.spyOn(console, m).mockImplementation(() => {}));
});
afterEach(() => jest.restoreAllMocks());
afterAll(async () => {
  await pool.query('DELETE FROM aws_accounts WHERE org_id = ANY($1)', [createdOrgIds]);
  await pool.query('DELETE FROM organizations WHERE id = ANY($1)', [createdOrgIds]);
  await pool.end();
  await appPool.end();
});

describe('F4: a successful cost read turns a saved not_ready Cost Explorer check into verified', () => {
  it('that connection\'s entry only; every other entry, the order, the date and the trigger kept', async () => {
    const a = await connection({ permission: results({ status: 'not_ready' }, { status: 'denied' }) });
    const before = await row(a.orgId);
    // No proposal was ever saved here, and the read passes no client: the F7 retry is not eligible.
    expect(await read(a.orgId, a.account)).toEqual({ flipped: true, proposal: 'not_eligible' });
    const after = await row(a.orgId);
    expect(after.permission_results).toEqual(results({ status: 'verified' }, { status: 'denied' }));
    expect(after.permission_checked_at).toEqual(before.permission_checked_at);
    expect(after.permission_trigger).toBe('connect');
  });

  it('two organizations, two accounts: a read for one never touches the other\'s check', async () => {
    const a = await connection({ permission: results({ status: 'not_ready' }) });
    const b = await connection({ permission: results({ status: 'not_ready' }) });
    const bBefore = await row(b.orgId);
    expect((await read(a.orgId, a.account)).flipped).toBe(true);
    expect((await row(a.orgId)).permission_results).toEqual(results({ status: 'verified' }));
    expect(await row(b.orgId)).toEqual(bBefore);
    expect((await read(b.orgId, b.account)).flipped).toBe(true);
    expect((await row(b.orgId)).permission_results).toEqual(results({ status: 'verified' }));
  });

  it('fenced on the connection the read used: another organization\'s account, or a connection that changed, writes nothing', async () => {
    const a = await connection({ permission: results({ status: 'not_ready' }) });
    const b = await connection({ permission: results({ status: 'not_ready' }) });
    const [aBefore, bBefore] = [await row(a.orgId), await row(b.orgId)];
    // B's account read "for" A: the fence sees A's own connection, not B's: nothing for either.
    expect(await read(a.orgId, b.account)).toEqual({ flipped: false, proposal: 'not_run' });
    expect(await row(a.orgId)).toEqual(aBefore);
    expect(await row(b.orgId)).toEqual(bBefore);
    // A's connection changed after the read started (another role ARN, same row): nothing.
    await pool.query(`UPDATE aws_accounts SET role_arn = role_arn || '-replaced' WHERE id = $1`, [a.account.id]);
    expect(await read(a.orgId, a.account)).toEqual({ flipped: false, proposal: 'not_run' });
    expect(await row(a.orgId)).toEqual(aBefore);
    const warned = logs[1].mock.calls.map((c) => c.join(' '));
    expect(warned).toEqual(expect.arrayContaining([`[Connection checks] Cost Explorer check update not recorded for org ${a.orgId} (connection_changed)`]));
  });

  it('idempotent: a second successful read changes nothing (not even updated_at)', async () => {
    const a = await connection({ permission: results({ status: 'not_ready' }) });
    expect((await read(a.orgId, a.account)).flipped).toBe(true);
    const once = await row(a.orgId);
    expect(await read(a.orgId, a.account)).toEqual({ flipped: false, proposal: 'not_run' });
    expect(await read(a.orgId, a.account, null, new Date(READ_AT.getTime() + 3600e3))).toEqual({ flipped: false, proposal: 'not_run' });
    expect(await row(a.orgId)).toEqual(once);
  });

  it.each([
    ['denied', { status: 'denied' }],
    ['not_verified', { status: 'not_verified' }],
    ['not_verified (transient)', { status: 'not_verified', cause: 'transient' }],
    ['already verified', { status: 'verified' }],
  ] as const)('a %s Cost Explorer entry never flips', async (_label, ce) => {
    const a = await connection({ permission: results(ce as Partial<PermissionCheckEntry>) });
    const before = await row(a.orgId);
    expect(await read(a.orgId, a.account, costExplorer(CLEAR_LEADER))).toEqual({ flipped: false, proposal: 'not_run' });
    expect(await row(a.orgId)).toEqual(before);
  });

  it('entry by entry: in a stored list with both a denied and a not_ready Cost Explorer entry, only the not_ready one flips', async () => {
    // The probe never writes two Cost Explorer entries; the stored JSONB is still read defensively.
    const mixed = [{ action: 'ce:GetCostAndUsage', status: 'denied' }, ...results({ status: 'not_ready' })] as PermissionCheckEntry[];
    const a = await connection({ permission: mixed });
    expect((await read(a.orgId, a.account)).flipped).toBe(true);
    expect((await row(a.orgId)).permission_results).toEqual([{ action: 'ce:GetCostAndUsage', status: 'denied' }, ...results({ status: 'verified' })]);
  });

  it('no saved check, or a check saved after the read started (a newer Check again): nothing changes', async () => {
    const none = await connection({ permission: null });
    expect((await read(none.orgId, none.account)).flipped).toBe(false);
    expect((await row(none.orgId)).permission_results).toBeNull();
    const newer = await connection({ permission: results({ status: 'not_ready' }), checkedAt: new Date(READ_AT.getTime() + 1000) });
    const before = await row(newer.orgId);
    expect((await read(newer.orgId, newer.account)).flipped).toBe(false);
    expect(await row(newer.orgId)).toEqual(before);
    // A read that started at the check's own time (or later) does flip it.
    expect((await read(newer.orgId, newer.account, null, new Date(READ_AT.getTime() + 1000))).flipped).toBe(true);
  });

  it('never throws: a database it cannot reach is logged by name and reported as not flipped', async () => {
    const a = await connection({ permission: results({ status: 'not_ready' }) });
    const broken = { connect: () => Promise.reject(Object.assign(new Error('connect ECONNREFUSED'), { name: 'Error' })) };
    await expect(afterCostExplorerReadSucceeded({ organizationId: a.orgId, account: a.account, readStartedAt: READ_AT, costExplorer: null, source: broken })).resolves.toEqual({ flipped: false, proposal: 'not_run' });
    expect((await row(a.orgId)).permission_results).toEqual(results({ status: 'not_ready' }));
  });
});

describe('F7: the home-region proposal retry, after the flip only, once', () => {
  it('unavailable at connect: the existing proposal logic runs once with the read\'s client, and the decided proposal is saved', async () => {
    const a = await connection({ permission: results({ status: 'not_ready' }), proposalState: 'unavailable' });
    const ce = costExplorer(CLEAR_LEADER);
    expect(await read(a.orgId, a.account, ce)).toEqual({ flipped: true, proposal: 'saved' });
    expect(ce.send).toHaveBeenCalledTimes(1);
    // The existing request: the connected account only, usage charges only.
    expect(ce.send.mock.calls[0][0].input.Filter).toEqual({
      And: [
        { Dimensions: { Key: 'LINKED_ACCOUNT', Values: [a.account.account_id] } },
        { Dimensions: { Key: 'RECORD_TYPE', Values: ['Usage'] } },
      ],
    });
    const saved = await row(a.orgId);
    expect(saved).toMatchObject({ proposal_state: 'proposed', proposal: { region: 'eu-west-1', current: 'us-east-1', outcome: 'proposed' } });
    expect(saved.proposed_at).toEqual(READ_AT);

    // Runs once: later successful reads find nothing to flip, so no second request.
    expect(await read(a.orgId, a.account, ce)).toEqual({ flipped: false, proposal: 'not_run' });
    expect(ce.send).toHaveBeenCalledTimes(1);
    // A later not_ready (a new Check again) flips again, but a proposal now exists: no request, nothing replaced.
    await pool.query(`UPDATE aws_connection_checks SET permission_results = $2::jsonb WHERE organization_id = $1`, [a.orgId, JSON.stringify(results({ status: 'not_ready' }))]);
    expect(await read(a.orgId, a.account, ce)).toEqual({ flipped: true, proposal: 'not_run' });
    expect(ce.send).toHaveBeenCalledTimes(1);
    expect((await row(a.orgId)).proposal).toEqual(saved.proposal);
  });

  it('no proposal saved at all (state null) is "never made" too: retried', async () => {
    const a = await connection({ permission: results({ status: 'not_ready' }), proposalState: null });
    const ce = costExplorer(CLEAR_LEADER);
    expect(await read(a.orgId, a.account, ce)).toEqual({ flipped: true, proposal: 'saved' });
    expect((await row(a.orgId)).proposal_state).toBe('proposed');
  });

  it.each(['proposed', 'split', 'no_signal', 'accepted', 'dismissed', 'superseded'])('a proposal already made (%s): no request, nothing changed', async (state) => {
    const a = await connection({ permission: results({ status: 'not_ready' }), proposalState: state });
    const ce = costExplorer(CLEAR_LEADER);
    expect(await read(a.orgId, a.account, ce)).toEqual({ flipped: true, proposal: 'not_run' });
    expect(ce.send).not.toHaveBeenCalled();
    expect((await row(a.orgId)).proposal_state).toBe(state);
  });

  it('eligibility as at connect: no Cost Explorer client, or no account ID in the role ARN: no request, nothing saved', async () => {
    const noClient = await connection({ permission: results({ status: 'not_ready' }), proposalState: 'unavailable' });
    expect(await read(noClient.orgId, noClient.account, null)).toEqual({ flipped: true, proposal: 'not_eligible' });
    expect((await row(noClient.orgId)).proposal_state).toBe('unavailable');

    const noAccountId = await connection({ permission: results({ status: 'not_ready' }), proposalState: 'unavailable', roleArn: () => 'arn:aws:iam::role/DevControlRole' });
    const ce = costExplorer(CLEAR_LEADER);
    expect(await read(noAccountId.orgId, noAccountId.account, ce)).toEqual({ flipped: true, proposal: 'not_eligible' });
    expect(ce.send).not.toHaveBeenCalled();
    expect((await row(noAccountId.orgId)).proposal_state).toBe('unavailable');
  });

  it('no flip, no retry: a denied check with an unavailable proposal sends nothing', async () => {
    const a = await connection({ permission: results({ status: 'denied' }), proposalState: 'unavailable' });
    const ce = costExplorer(CLEAR_LEADER);
    expect(await read(a.orgId, a.account, ce)).toEqual({ flipped: false, proposal: 'not_run' });
    expect(ce.send).not.toHaveBeenCalled();
  });

  it('a retry answered in EUR is not saved (FD-7): the stored unavailable stays, without a proposal', async () => {
    const { orgId, account } = await connection({ permission: results({ status: 'not_ready' }), proposalState: 'unavailable' });
    expect(await read(orgId, account, costExplorer(CLEAR_LEADER, 'EUR'))).toEqual({ flipped: true, proposal: 'unavailable' });
    expect(await row(orgId)).toMatchObject({ proposal_state: 'unavailable', proposal: null });
  });

  it('a retry that is unavailable again is not saved, and logs the error name only', async () => {
    const a = await connection({ permission: results({ status: 'not_ready' }), proposalState: 'unavailable' });
    const before = await row(a.orgId);
    const message = 'User: arn:aws:sts::111122223333:assumed-role/DevControlRole/x is not authorized to perform: ce:GetCostAndUsage';
    const ce = costExplorer(Object.assign(new Error(message), { name: 'AccessDeniedException' }));
    expect(await read(a.orgId, a.account, ce)).toEqual({ flipped: true, proposal: 'unavailable' });
    expect(ce.send).toHaveBeenCalledTimes(1);
    const after = await row(a.orgId);
    expect([after.proposal_state, after.proposal, after.proposed_at]).toEqual([before.proposal_state, before.proposal, before.proposed_at]);
    const text = JSON.stringify(logs.map((s) => s.mock.calls));
    expect(text).toContain(`[HomeRegion] proposal retry unavailable for org ${a.orgId} (denied, AccessDeniedException)`);
    expect(text).not.toMatch(/not authorized|111122223333/);
  });
});

describe('the reader round trip: what the writer saves, the reader serves', () => {
  it('not_ready and a transient cause survive saveCheckResults -> readConnectionChecks -> connectionChecksView', async () => {
    const a = await connection({ permission: null });
    const checks = results({ status: 'not_ready' }, { status: 'denied' });
    await saveCheckResults(a.orgId, awsConnectionIdentity(a.account), a.account.id, { permission: { checks, at: CHECKED_AT, trigger: 'check_again' } }, pool);
    const client = await pool.connect();
    try {
      const view = connectionChecksView(await readConnectionChecks(client, a.orgId, a.account.id), READ_AT);
      expect(view.permissionCheck).toEqual({ checks, checkedAt: CHECKED_AT.toISOString(), trigger: 'check_again' });
    } finally {
      client.release();
    }

    const b = await connection({ permission: null });
    const busy = results({ status: 'not_verified', cause: 'transient' });
    await saveCheckResults(b.orgId, awsConnectionIdentity(b.account), b.account.id, { permission: { checks: busy, at: CHECKED_AT, trigger: 'connect' } }, pool);
    expect((await row(b.orgId)).permission_results).toEqual(busy);
  });
});
