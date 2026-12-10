/**
 * Multi-region default-on PR-1: the one resolver and the discovery scope, on a mocked
 * executor (no database). The live-Postgres half is multi-region-switch.live.test.ts.
 *
 *   - effective only when the platform switch AND the workspace's row are exactly true;
 *   - fail safe: a missing switch row, a missing workspace row, malformed values, more
 *     than one row, or a failed read are OFF; a failed read logs the existing token only;
 *   - account-aware (MA-D19): both account forms read the same statement and parameters;
 *   - one statement, the organization its only parameter;
 *   - the scope's predicates: '' unless limited (statements byte-identical), the home a
 *     checked literal, S3/CloudFront/global/region-less always in scope.
 */
import {
  MULTI_REGION_SWITCH_STATEMENT,
  findingInScope,
  findingInScopeSql,
  outOfScopeConditionOn,
  readDiscoveryScope,
  resolveMultiRegionDiscovery,
  resourceInScope,
  resourceInScopeSql,
  resourceOutOfScopeSql,
  settingFromRows,
  type DiscoveryScope,
  type MultiRegionDiscoverySetting,
} from '../multi-region-switch.repository';

const ORG = '11111111-1111-4111-8111-111111111111';
const ROW_ID = '22222222-2222-4222-8222-222222222222';

function executor(rows: unknown[] | Error) {
  const calls: Array<{ text: string; values: unknown[] }> = [];
  return {
    calls,
    query: jest.fn(async (text: string, values: unknown[] = []) => {
      calls.push({ text, values });
      if (rows instanceof Error) throw rows;
      return { rows };
    }),
  };
}

const ON: MultiRegionDiscoverySetting = { effective: true, platform: 'on', workspace: 'on', account: 'inherit' };

afterEach(() => jest.restoreAllMocks());

describe('settingFromRows: the truth table', () => {
  it.each([
    [true, true, 1, true, 'on', 'on'],
    [false, true, 1, false, 'off', 'on'],
    [true, false, 1, false, 'on', 'off'],
    [false, false, 1, false, 'off', 'off'],
    [true, null, 0, false, 'on', 'no_row'],
    [false, null, 0, false, 'off', 'no_row'],
  ])('global_enabled=%p org_enabled=%p org_rows=%p -> effective %p', (g, o, n, effective, platform, workspace) => {
    expect(settingFromRows([{ global_enabled: g, org_enabled: o, org_rows: n }])).toEqual({ effective, platform, workspace, account: 'inherit' });
  });

  it('a missing switch row (no row at all) is OFF, never on', () => {
    expect(settingFromRows([])).toEqual({ effective: false, platform: 'missing', workspace: 'not_read', account: 'inherit' });
  });

  it.each([
    ['global "true"', { global_enabled: 'true', org_enabled: true, org_rows: 1 }],
    ['global 1', { global_enabled: 1, org_enabled: true, org_rows: 1 }],
    ['global null', { global_enabled: null, org_enabled: true, org_rows: 1 }],
    ['global undefined', { org_enabled: true, org_rows: 1 }],
    ['org "true"', { global_enabled: true, org_enabled: 'true', org_rows: 1 }],
    ['org 1', { global_enabled: true, org_enabled: 1, org_rows: 1 }],
    ['org rows 2', { global_enabled: true, org_enabled: true, org_rows: 2 }],
    ['org rows "1" (string)', { global_enabled: true, org_enabled: true, org_rows: '1' }],
    ['org null with a row', { global_enabled: true, org_enabled: null, org_rows: 1 }],
  ])('malformed (%s) is OFF', (_label, row) => {
    expect(settingFromRows([row]).effective).toBe(false);
  });

  it('two switch rows, a null row or a non-array is OFF (malformed)', () => {
    const on = { global_enabled: true, org_enabled: true, org_rows: 1 };
    expect(settingFromRows([on, on])).toMatchObject({ effective: false, platform: 'malformed' });
    expect(settingFromRows([null])).toMatchObject({ effective: false, platform: 'malformed' });
    expect(settingFromRows('rows' as unknown as unknown[])).toMatchObject({ effective: false, platform: 'missing' });
  });
});

describe('resolveMultiRegionDiscovery', () => {
  it('runs one statement, the organization its only parameter, the flag a literal', async () => {
    const db = executor([{ global_enabled: true, org_enabled: true, org_rows: 1 }]);
    expect(await resolveMultiRegionDiscovery(db, ORG, 'workspace_default', { logLabel: '[x]' })).toEqual(ON);
    expect(db.calls).toEqual([{ text: MULTI_REGION_SWITCH_STATEMENT, values: [ORG] }]);
    expect(MULTI_REGION_SWITCH_STATEMENT).toMatch(/FROM platform_feature_switches s\s+WHERE s\.flag = 'multi_region_discovery'/);
    expect(MULTI_REGION_SWITCH_STATEMENT.match(/\$\d/g)).toEqual(['$1', '$1']);
  });

  it('is account-aware (MA-D19): a named account and the workspace default read the same rows today', async () => {
    const a = executor([{ global_enabled: true, org_enabled: true, org_rows: 1 }]);
    const b = executor([{ global_enabled: true, org_enabled: true, org_rows: 1 }]);
    const named = await resolveMultiRegionDiscovery(a, ORG, { awsAccountRowId: ROW_ID }, { logLabel: null });
    const ws = await resolveMultiRegionDiscovery(b, ORG, 'workspace_default', { logLabel: null });
    expect(named).toEqual(ws);
    expect(named.account).toBe('inherit');
    expect(a.calls).toEqual(b.calls);
  });

  it('the platform switch off overrides a workspace row that says on (the kill)', async () => {
    const db = executor([{ global_enabled: false, org_enabled: true, org_rows: 1 }]);
    expect(await resolveMultiRegionDiscovery(db, ORG, 'workspace_default', { logLabel: null })).toEqual(
      { effective: false, platform: 'off', workspace: 'on', account: 'inherit' }
    );
  });

  it('an unreadable setting is OFF, never throws, and logs the existing token with the caller label and suffix', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const error = Object.assign(new Error('relation "platform_feature_switches" does not exist'), { name: 'DatabaseError' });
    const setting = await resolveMultiRegionDiscovery(executor(error), ORG, 'workspace_default', { logLabel: '⚠️  [Discovery]', logSuffix: '; the home region is scanned as before' });
    expect(setting).toEqual({ effective: false, platform: 'unreadable', workspace: 'not_read', account: 'inherit' });
    expect(warn.mock.calls).toEqual([[`⚠️  [Discovery] multi_region_flag_unreadable: org ${ORG} (DatabaseError); the home region is scanned as before`]]);
  });

  it('with no log label an unreadable setting logs nothing (no new log line, OD-11)', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const log = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    expect((await resolveMultiRegionDiscovery(executor(new Error('x')), ORG, 'workspace_default', { logLabel: null })).effective).toBe(false);
    expect(warn).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
  });

  it('never caches: each call reads again', async () => {
    const db = executor([{ global_enabled: true, org_enabled: true, org_rows: 1 }]);
    await resolveMultiRegionDiscovery(db, ORG, 'workspace_default', { logLabel: null });
    await resolveMultiRegionDiscovery(db, ORG, 'workspace_default', { logLabel: null });
    expect(db.query).toHaveBeenCalledTimes(2);
  });
});

describe('the scope predicates', () => {
  const limited: DiscoveryScope = { setting: { ...ON, effective: false, platform: 'off' }, home: 'eu-west-2', limited: true };
  const unlimited: DiscoveryScope = { setting: ON, home: null, limited: false };

  it('are empty unless the scope is limited, so every statement stays byte-identical', () => {
    expect(resourceInScopeSql(unlimited)).toBe('');
    expect(resourceOutOfScopeSql(unlimited, 'r')).toBe('');
    expect(findingInScopeSql(unlimited)).toBe('');
  });

  it('key on limited, not on a known home: a scope that is not limited never filters, even with a home', () => {
    // readDiscoveryScope builds every unlimited scope with home null; the predicates must not
    // depend on that (an unlimited scope with a home would otherwise filter with multi-region on).
    const homeButUnlimited: DiscoveryScope = { setting: ON, home: 'eu-west-2', limited: false };
    expect(resourceInScopeSql(homeButUnlimited, 'r')).toBe('');
    expect(resourceOutOfScopeSql(homeButUnlimited, 'r')).toBe('');
    expect(findingInScopeSql(homeButUnlimited, 'f')).toBe('');
    expect(outOfScopeConditionOn(homeButUnlimited, 'type', 'region')).toBeNull();
    expect(resourceInScope(homeButUnlimited, { resource_type: 'ec2', region: 'us-east-1' })).toBe(true);
    expect(findingInScope(homeButUnlimited, { category: 'networking', region: 'us-east-1' })).toBe(true);
  });

  it('count the home region, S3, CloudFront, global and region-less rows; nothing else', () => {
    expect(resourceInScopeSql(limited, 'r')).toBe(
      " AND (r.resource_type IN ('s3', 'cloudfront') OR r.region IS NULL OR r.region = 'global' OR r.region = 'eu-west-2')"
    );
    expect(resourceOutOfScopeSql(limited)).toBe(
      " AND NOT (resource_type IN ('s3', 'cloudfront') OR region IS NULL OR region = 'global' OR region = 'eu-west-2')"
    );
    expect(findingInScopeSql(limited, 'f')).toBe(" AND (f.category <> 'networking' OR f.region IS NULL OR f.region = 'eu-west-2')");
    for (const [row, expected] of [
      [{ resource_type: 'ec2', region: 'eu-west-2' }, true],
      [{ resource_type: 'ec2', region: 'us-east-1' }, false],
      [{ resource_type: 's3', region: 'us-east-1' }, true],
      [{ resource_type: 'cloudfront', region: 'global' }, true],
      [{ type: 'lambda', region: 'ap-south-1' }, false],
      [{ resource_type: 'vpc', region: null }, true],
      [{ resource_type: 'sqs', region: 'global' }, true],
    ] as const) {
      expect(resourceInScope(limited, row)).toBe(expected);
      expect(resourceInScope(unlimited, row)).toBe(true);
    }
    expect(findingInScope(limited, { category: 'networking', region: 'us-east-1' })).toBe(false);
    expect(findingInScope(limited, { category: 'networking', region: 'eu-west-2' })).toBe(true);
    expect(findingInScope(limited, { category: 'iam', region: 'us-east-1' })).toBe(true);
    expect(findingInScope(limited, { category: 'networking', region: null })).toBe(true);
  });

  it('never write a home that is not a region code into a statement', () => {
    const bad: DiscoveryScope = { ...limited, home: "eu-west-2' OR '1'='1" };
    expect(resourceInScopeSql(bad)).toBe('');
    expect(resourceOutOfScopeSql(bad)).toBe('');
    expect(findingInScopeSql(bad)).toBe('');
  });
});

describe('readDiscoveryScope', () => {
  function scripted(responses: Array<unknown[] | Error>) {
    const texts: string[] = [];
    return {
      texts,
      query: jest.fn(async (text: string) => {
        texts.push(text);
        const next = responses.shift();
        if (next instanceof Error) throw next;
        return { rows: next ?? [] };
      }),
    };
  }
  const account = { id: ROW_ID, org_id: ORG, status: 'active', region: 'eu-west-2', role_arn: 'arn:aws:iam::123456789012:role/DevControlRole' };

  it('with multi-region on: not limited, and nothing else is read', async () => {
    const db = scripted([]);
    expect(await readDiscoveryScope(db, ORG, { logLabel: null, setting: ON })).toEqual({ setting: ON, home: null, limited: false });
    expect(db.query).not.toHaveBeenCalled();
  });

  it('off with earlier-scan rows outside the home region: limited to the home region', async () => {
    const db = scripted([[account], [{ limited: true }]]);
    const scope = await readDiscoveryScope(db, ORG, { logLabel: null, setting: { ...ON, effective: false, platform: 'off' } });
    expect(scope).toMatchObject({ home: 'eu-west-2', limited: true });
    expect(db.texts[1]).toMatch(/FROM aws_resources r[\s\S]*FROM account_security_findings f/);
  });

  it('off with nothing outside the home region, with no account, or on a failed read: not limited', async () => {
    const off = { ...ON, effective: false, platform: 'off' as const };
    expect((await readDiscoveryScope(scripted([[account], [{ limited: false }]]), ORG, { logLabel: null, setting: off })).limited).toBe(false);
    expect((await readDiscoveryScope(scripted([[]]), ORG, { logLabel: null, setting: off })).limited).toBe(false);
    expect((await readDiscoveryScope(scripted([new Error('x')]), ORG, { logLabel: null, setting: off })).limited).toBe(false);
  });

  it('resolves the setting itself when none is given (OFF on an unreadable read)', async () => {
    const db = scripted([new Error('x'), [account], [{ limited: true }]]);
    const scope = await readDiscoveryScope(db, ORG, { logLabel: null });
    expect(scope.setting.platform).toBe('unreadable');
    expect(scope.limited).toBe(true);
    expect(db.texts[0]).toBe(MULTI_REGION_SWITCH_STATEMENT);
  });
});
