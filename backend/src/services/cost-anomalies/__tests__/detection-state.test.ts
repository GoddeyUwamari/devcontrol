/**
 * Dashboard launch fixes item 1: whether the live spend-anomaly detector is
 * checking the organization's CONNECTED account (detection-state.ts). No
 * database: the account lookup and the tenant-tagged run read are fakes.
 */
jest.mock('../../../config/database', () => ({ pool: { query: jest.fn(), connect: jest.fn() } }));

import { anomalyDetectionState, anomalyDetectionStateOf } from '../detection-state';

const ORG = '7c1e4a2b-9d3f-4b6a-8e5c-2f0d1a3b4c5d';
const CONNECTED = '123456789012';
const OLD = '111122223333';

type RunRow = { aws_account_id: string; kind: string; outcome: 'ok' | 'failed'; account_history_days: number | null };

function runRow(p: Partial<RunRow> = {}) {
  return {
    id: 'run', aws_account_id: CONNECTED, kind: 'detection', run_trigger: 'daily', outcome: 'ok', error_code: null,
    finished_at: new Date('2026-12-02T20:00:00Z'), ce_fetched_at: null, finished_through: '2026-11-28', evaluated_from: '2026-10-30',
    services_seen: 6, services_evaluated: 6, account_history_days: 90, services_too_new: [], months_from: null, months_to: null, ...p,
  };
}

/** The account lookup answers `account`; the run read answers `runs` (ok-only when the query asks for it). */
function deps(opts: { enabled?: boolean; account?: { account_id: string | null } | null; runs?: ReturnType<typeof runRow>[]; accountsFail?: boolean }) {
  const accountQuery = jest.fn(async () => {
    if (opts.accountsFail) throw new Error('db down: connection detail that must not be logged');
    return { rows: opts.account ? [{ id: 'a', org_id: ORG, role_arn: 'x', external_id: null, region: null, nickname: null, status: 'active', ...opts.account }] : [] };
  });
  const clientQuery = jest.fn(async (sql: string, values?: unknown[]) => {
    if (sql.includes('set_config')) return { rows: [] };
    const okOnly = values?.[1] === true;
    return { rows: (opts.runs ?? []).filter((r) => !okOnly || r.outcome === 'ok') };
  });
  const connect = jest.fn(async () => ({ query: clientQuery, release: jest.fn() }));
  return {
    overrides: { enabled: () => opts.enabled ?? true, accounts: { query: accountQuery }, source: { connect } as never },
    accountQuery, clientQuery, connect,
  };
}

afterEach(() => jest.restoreAllMocks());

describe('anomalyDetectionStateOf: the decision', () => {
  const ok = (p: { awsAccountId?: string; accountHistoryDays?: number | null } = {}) =>
    ({ awsAccountId: CONNECTED, kind: 'detection' as const, accountHistoryDays: 90, ...p });

  it('off whenever the switch is off, whatever the runs say', () => {
    expect(anomalyDetectionStateOf(false, CONNECTED, [ok()])).toBe('off');
  });
  it('on: the connected account has a successful detection with enough history', () => {
    expect(anomalyDetectionStateOf(true, CONNECTED, [ok()])).toBe('on');
  });
  it('collecting: its latest successful run had less history than the rule needs (14 days)', () => {
    expect(anomalyDetectionStateOf(true, CONNECTED, [ok({ accountHistoryDays: 13 })])).toBe('collecting');
    expect(anomalyDetectionStateOf(true, CONNECTED, [ok({ accountHistoryDays: 14 })])).toBe('on');
  });
  it('not_run: no account connected, no successful run, or only a former account ran', () => {
    expect(anomalyDetectionStateOf(true, null, [ok()])).toBe('not_run');
    expect(anomalyDetectionStateOf(true, CONNECTED, [])).toBe('not_run');
    expect(anomalyDetectionStateOf(true, CONNECTED, [ok({ awsAccountId: OLD })])).toBe('not_run');
    expect(anomalyDetectionStateOf(true, CONNECTED, [{ awsAccountId: CONNECTED, kind: 'credit_evidence', accountHistoryDays: null }])).toBe('not_run');
  });
});

describe('anomalyDetectionState: what it reads', () => {
  it('switch off: "off", and nothing is read', async () => {
    const d = deps({ enabled: false, account: { account_id: CONNECTED }, runs: [runRow()] });
    await expect(anomalyDetectionState(ORG, d.overrides)).resolves.toBe('off');
    expect(d.accountQuery).not.toHaveBeenCalled();
    expect(d.connect).not.toHaveBeenCalled();
  });

  it('on: the connected account\'s latest successful run, read on a connection tagged for the organization', async () => {
    const d = deps({ account: { account_id: CONNECTED }, runs: [runRow({ outcome: 'failed' }), runRow()] });
    await expect(anomalyDetectionState(ORG, d.overrides)).resolves.toBe('on');
    expect(d.clientQuery.mock.calls[0]).toEqual([expect.stringContaining("set_config('app.current_organization_id'"), [ORG]]);
    const runSql = d.clientQuery.mock.calls.slice(1).map(([sql]) => sql as string);
    expect(runSql.every((sql) => sql.includes('FROM cost_anomaly_runs') && sql.includes('organization_id = $1'))).toBe(true);
  });

  it('only a former account ran: "not_run" (its runs say nothing about today\'s account)', async () => {
    const d = deps({ account: { account_id: CONNECTED }, runs: [runRow({ aws_account_id: OLD })] });
    await expect(anomalyDetectionState(ORG, d.overrides)).resolves.toBe('not_run');
  });

  it('no connected account: "not_run", and no run is read', async () => {
    const d = deps({ account: null });
    await expect(anomalyDetectionState(ORG, d.overrides)).resolves.toBe('not_run');
    expect(d.connect).not.toHaveBeenCalled();
  });

  it('collecting history', async () => {
    const d = deps({ account: { account_id: CONNECTED }, runs: [runRow({ account_history_days: 9 })] });
    await expect(anomalyDetectionState(ORG, d.overrides)).resolves.toBe('collecting');
  });

  it('a read failure is "unknown" (never "on"), logged without the error detail', async () => {
    const log = jest.spyOn(console, 'error').mockImplementation(() => {});
    const d = deps({ accountsFail: true });
    await expect(anomalyDetectionState(ORG, d.overrides)).resolves.toBe('unknown');
    expect(log).toHaveBeenCalledWith('[cost-anomalies] detection state read failed');
    expect(JSON.stringify(log.mock.calls)).not.toContain('connection detail');
  });
});
