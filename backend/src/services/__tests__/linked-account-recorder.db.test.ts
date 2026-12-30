/**
 * Recording the linked accounts of a bill (multi-account S2-2a), from the Cost
 * Explorer answer to the rows and on to the AI guard, on the real database as a
 * role row security applies to. Cost Explorer and STS are stubs. Account IDs are
 * made at run time, because an account can be connected once in the shared
 * test database. The bill read itself is covered by billing-scope.test.ts.
 */
import type { Pool, PoolClient } from 'pg';

const mockPools: { app?: Pool } = {};
jest.mock('../../config/database', () => {
  const actual = jest.requireActual('../../config/database');
  return { ...actual, get pool() { return mockPools.app; } };
});
const mockSend = jest.fn();
jest.mock('@aws-sdk/client-cost-explorer', () => ({
  ...jest.requireActual('@aws-sdk/client-cost-explorer'),
  CostExplorerClient: class { send = (...args: unknown[]) => mockSend(...args); },
}));
jest.mock('@aws-sdk/client-sts', () => ({
  ...jest.requireActual('@aws-sdk/client-sts'),
  STSClient: class { send = jest.fn(async () => ({ Credentials: { AccessKeyId: 'ASIATESTTEMP', SecretAccessKey: 'test-secret', SessionToken: 'test-session' } })); },
}));

import { EvidenceDb } from '../ai/evidence/__tests__/db-fixture';
import { guardModelRequest } from '../ai/account-id-guard';
import { AWSCostService } from '../aws-cost.service';
import { currentConnectionIdentity, withConnectionChange } from '../aws-connection-fence';
import { recordLinkedAccounts } from '../linked-account-recorder';
import { recordBilledAccounts, recordConnectedAccount, retireConnection } from '../../repositories/aws-accounts.repository';
import { ceLedgerResponse, isBillingScopeInput } from '../../controllers/__tests__/dashboard-money-fixtures';

const db = new EvidenceDb();
const orgs: string[] = [];
const newAccount = () => String(200_000_000_000 + Math.floor(Math.random() * 799_999_999_999));
const newAccounts = (n: number) => Array.from({ length: n }, newAccount).sort();
const roleOf = (account: string) => `arn:aws:iam::${account}:role/fixture`;
interface Workspace { id: string; account: string }

async function workspace(): Promise<Workspace> {
  const name = `linked-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const id = (await db.admin.query('INSERT INTO organizations (name, slug, display_name) VALUES ($1, $1, $1) RETURNING id', [name])).rows[0].id;
  orgs.push(id);
  const account = newAccount();
  await db.admin.query("INSERT INTO aws_accounts (org_id, role_arn, account_id, external_id, region, status) VALUES ($1, $2, $3, 'fixture-external-id', 'us-east-1', 'active')", [id, roleOf(account), account]);
  await recordConnectedAccount(db.admin, id, account, 'main');
  return { id, account };
}
const rows = async (id: string) => (await db.admin.query('SELECT * FROM workspace_aws_accounts WHERE organization_id = $1 ORDER BY aws_account_id', [id])).rows;
const linked = async (id: string) => (await rows(id)).filter((r) => r.state === 'billing_visible').map((r) => r.aws_account_id);
const identity = async (id: string) => (await currentConnectionIdentity(db.admin, id))!;
const sorted = (...ids: string[]) => [...ids].sort();

/** One Cost Explorer for all workspaces: `accounts` is on whatever bill is read next. */
let accounts: string[] = [];
async function readBill(id: string, onBill: string[]): Promise<void> {
  accounts = onBill;
  const service = new AWSCostService(db.rolePool);
  await service.fetchMonthlyCosts(id);
  await service.settleBillingScopeReads();
}
const guarded = async (id: string, text: string) =>
  (await guardModelRequest(id, { model: 'm', max_tokens: 1, messages: [{ role: 'user', content: text }] })).messages[0].content as string;
const spaced = (id: string) => id.replace(/(\d{4})(?=\d)/g, '$1 ');

let logs: string[];
beforeAll(async () => { await db.setUp(); });
afterAll(async () => {
  await db.admin.query('DELETE FROM aws_accounts WHERE org_id = ANY($1)', [orgs]);
  await db.admin.query('DELETE FROM organizations WHERE id = ANY($1)', [orgs]);
  await db.tearDown();
});
beforeEach(() => {
  mockPools.app = db.rolePool;
  logs = [];
  for (const method of ['log', 'warn', 'error'] as const) {
    jest.spyOn(console, method).mockImplementation((...args: unknown[]) => { logs.push(args.map((a) => (a instanceof Error ? `${a.message} ${(a as { detail?: string }).detail}` : typeof a === 'string' ? a : JSON.stringify(a))).join(' ')); });
  }
  mockSend.mockReset().mockImplementation(async (command: { input: any }) => (!isBillingScopeInput(command.input)
    ? ceLedgerResponse(command.input, new Date().toISOString().slice(0, 10))
    : { ResultsByTime: [{ TimePeriod: { Start: command.input.TimePeriod.Start, End: command.input.TimePeriod.End }, Groups: accounts.map((id) => ({ Keys: [id], Metrics: {} })) }] }));
});
afterEach(() => { jest.restoreAllMocks(); });

describe('from the bill read', () => {
  it('two workspaces, several linked accounts each: each gets its own, with no request more than before', async () => {
    const [a, b] = [await workspace(), await workspace()];
    const [onA, onB] = [newAccounts(3), newAccounts(2)];
    await readBill(a.id, [a.account, ...onA]);
    expect(mockSend).toHaveBeenCalledTimes(2); // the month to date, and the scope read that was already there
    await readBill(b.id, [b.account, ...onB]);
    expect(mockSend).toHaveBeenCalledTimes(4);
    expect(await linked(a.id)).toEqual(onA);
    expect(await linked(b.id)).toEqual(onB);
    expect((await rows(a.id)).find((r) => r.aws_account_id === onA[0])).toMatchObject({
      organization_id: a.id, state: 'billing_visible', first_seen_source: 'billing', is_primary: false, nickname: null, first_connected_at: null, disconnected_at: null,
    });
    expect(logs.join('\n')).not.toMatch(/linked-accounts/);
  });

  it('a second read adds what is new and changes no row; an account that left the bill stays', async () => {
    const a = await workspace();
    const [first, second, third] = newAccounts(3);
    await readBill(a.id, [a.account, first, second]);
    const before = await rows(a.id);
    await readBill(a.id, [a.account, second, third]);
    expect((await rows(a.id)).filter((r) => r.aws_account_id !== third)).toEqual(before);
    expect(await linked(a.id)).toEqual([first, second, third]);
  });

  it('never the connected account: when its row is missing, AI keeps stopping (D-4)', async () => {
    const a = await workspace();
    await db.admin.query('DELETE FROM workspace_aws_accounts WHERE organization_id = $1', [a.id]);
    const other = newAccount();
    await readBill(a.id, [a.account, other]);
    expect(await linked(a.id)).toEqual([other]);
    await expect(guarded(a.id, 'q')).rejects.toMatchObject({ reason: 'accounts_disagree' });
  });

  it('a failed write changes neither the cost nor the scope, and logs a code without an ID', async () => {
    const a = await workspace();
    const other = newAccount();
    accounts = [a.account, other];
    const service = new AWSCostService(db.rolePool);
    // From the bill's answer on, no connection can be had: the recorder's is the only one still wanted.
    const answer = mockSend.getMockImplementation()!;
    mockSend.mockImplementation(async (command: { input: any }) => {
      if (isBillingScopeInput(command.input)) jest.spyOn(db.rolePool, 'connect').mockImplementationOnce((async () => { throw Object.assign(new Error(`no room for ${other}`), { code: '53300', detail: `Key (${other})` }); }) as never);
      return answer(command);
    });
    expect((await service.fetchMonthlyCosts(a.id)).total).toBeGreaterThan(0);
    await service.settleBillingScopeReads();
    expect(await service.cachedBillingScope(a.id)).toMatchObject({ scope: 'consolidated', linkedAccountCount: 1 });
    expect(await linked(a.id)).toEqual([]);
    expect(logs.filter((l) => l.startsWith('[linked-accounts]'))).toEqual([`[linked-accounts] not recorded: {"organizationId":"${a.id}","reason":"53300"}`]);
    expect(logs.join('\n')).not.toContain(other);
  });
});

describe('replacement and deletion', () => {
  it("the connection was replaced after the bill was read: the old connection's accounts are not written", async () => {
    const a = await workspace();
    const old = await identity(a.id);
    const [next, other] = newAccounts(2);
    await db.admin.query('UPDATE aws_accounts SET account_id = $2, role_arn = $3 WHERE org_id = $1', [a.id, next, roleOf(next)]);
    const before = await rows(a.id);
    await recordLinkedAccounts(db.rolePool, a.id, old, [other]);
    expect(await rows(a.id)).toEqual(before);
    expect(logs).toEqual([`[linked-accounts] not recorded: {"organizationId":"${a.id}","reason":"connection_changed"}`]);
  });

  it('rows from before a replacement stay, and stay hidden', async () => {
    const a = await workspace();
    const [other, next] = [newAccount(), newAccount()];
    await readBill(a.id, [a.account, other]);
    await db.admin.query('UPDATE aws_accounts SET account_id = $2, role_arn = $3 WHERE org_id = $1', [a.id, next, roleOf(next)]);
    await recordBilledAccounts(db.admin, a.id, [next]);
    expect(await guarded(a.id, `logs-${other}`)).toBe(`logs-…${other.slice(8)}`);
  });

  it('a former or connected account on the bill keeps its row exactly; a linked one connected later reuses its row', async () => {
    const a = await workspace();
    const [former, later] = newAccounts(2);
    await db.admin.query("INSERT INTO workspace_aws_accounts (organization_id, aws_account_id, state, disconnected_at, first_seen_source, nickname) VALUES ($1, $2, 'disconnected', NOW(), 'switch', 'old')", [a.id, former]);
    const before = await rows(a.id);
    await recordLinkedAccounts(db.rolePool, a.id, await identity(a.id), [former, a.account]);
    expect(await rows(a.id)).toEqual(before);
    await recordLinkedAccounts(db.rolePool, a.id, await identity(a.id), [later]);
    const { id } = (await rows(a.id)).find((r) => r.aws_account_id === later);
    await recordConnectedAccount(db.admin, a.id, later, null);
    expect((await rows(a.id)).find((r) => r.aws_account_id === later)).toMatchObject({ id, state: 'connected', first_seen_source: 'billing' });
  });

  it('a closed workspace gets nothing, whether its connection was retired or only the workspace closed', async () => {
    const [a, b] = [await workspace(), await workspace()];
    const [forA, forB] = [await identity(a.id), await identity(b.id)];
    await withConnectionChange(db.admin, a.id, (client) => retireConnection(client, a.id, '00000000-0000-4000-8000-000000000001'));
    await db.admin.query('UPDATE organizations SET deleted_at = NOW(), is_active = false WHERE id = $1', [b.id]);
    await recordLinkedAccounts(db.rolePool, a.id, forA, newAccounts(1));
    await recordLinkedAccounts(db.rolePool, b.id, forB, newAccounts(1));
    expect([await linked(a.id), await linked(b.id)]).toEqual([[], []]);
    expect(logs.map((l) => /"reason":"(\w+)"/.exec(l)?.[1])).toEqual(['connection_changed', 'workspace_not_active']);
  });

  it('the demo workspace may hold no row: none is written and nothing fails', async () => {
    const client = await db.admin.connect();
    try {
      await client.query('BEGIN');
      const demo = (await client.query('SELECT id FROM organizations WHERE is_demo')).rows[0]
        ?? (await client.query("INSERT INTO organizations (name, slug, display_name, is_demo) VALUES ('linked-demo', 'linked-demo', 'linked-demo', true) RETURNING id")).rows[0];
      expect(await recordBilledAccounts(client, demo.id, newAccounts(2))).toBe(0);
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });
});

describe('at the same moment', () => {
  it('a connection change in progress: the write waits, sees the new connection, and writes nothing', async () => {
    const a = await workspace();
    const old = await identity(a.id);
    const next = newAccount();
    let writing: Promise<void> | undefined;
    await withConnectionChange(db.admin, a.id, async (client) => {
      let done = false;
      writing = recordLinkedAccounts(db.rolePool, a.id, old, newAccounts(2)).then(() => { done = true; });
      await new Promise((r) => setTimeout(r, 150));
      expect(done).toBe(false);
      await client.query('UPDATE aws_accounts SET account_id = $2, role_arn = $3 WHERE org_id = $1', [a.id, next, roleOf(next)]);
    });
    await writing;
    expect(await linked(a.id)).toEqual([]);
  });

  it('many writes and AI requests together: one row per account, no request refused, and each hides what was committed before it', async () => {
    const a = await workspace();
    const all = newAccounts(12);
    const connection = await identity(a.id);
    await recordLinkedAccounts(db.rolePool, a.id, connection, all.slice(0, 2));
    const text = all.slice(0, 2).map(spaced).join(' / ');
    const seen = await Promise.all(Array.from({ length: 24 }, async (_, i) => {
      if (i % 2 === 0) await recordLinkedAccounts(db.rolePool, a.id, connection, i % 4 === 0 ? all : [...all].reverse());
      return guarded(a.id, text);
    }));
    expect(new Set(seen)).toEqual(new Set([all.slice(0, 2).map((id) => `ending ${id.slice(8)}`).join(' / ')]));
    expect(await linked(a.id)).toEqual(all);
    expect(logs).toEqual([]);
  });
});

describe('isolation', () => {
  it("a workspace's AI requests use its own recorded accounts and never another's", async () => {
    const [a, b] = [await workspace(), await workspace()];
    const [onA, onB] = [newAccount(), newAccount()];
    await readBill(a.id, [a.account, onA]);
    await readBill(b.id, [b.account, onB]);
    // In groups with spaces only a recorded ID is hidden.
    const text = `${spaced(onA)} and ${spaced(onB)}`;
    expect(await guarded(a.id, text)).toBe(`ending ${onA.slice(8)} and ${spaced(onB)}`);
    expect(await guarded(b.id, text)).toBe(`${spaced(onA)} and ending ${onB.slice(8)}`);
  });

  it("the database refuses a write or a read of another workspace's rows, whatever the statement says", async () => {
    const [a, b] = [await workspace(), await workspace()];
    const mine = newAccount();
    await recordLinkedAccounts(db.rolePool, a.id, await identity(a.id), [mine]);
    const client: PoolClient = await db.rolePool.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('app.current_organization_id', $1, true)", [b.id]);
      expect((await client.query('SELECT 1 FROM workspace_aws_accounts WHERE organization_id = $1', [a.id])).rows).toEqual([]);
      await expect(recordBilledAccounts(client, a.id, [newAccount()])).rejects.toMatchObject({ code: '42501' });
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
    expect(await linked(a.id)).toEqual([mine]);
    expect(sorted(...(await rows(b.id)).map((r) => r.aws_account_id))).toEqual([b.account]);
  });
});
