/**
 * Multi-region default-on PR-1: the ONE reader of whether multi-region discovery is on,
 * and the discovery scope every in-scope count uses (founder rulings D1, D5, OD-2, OD-4,
 * OD-5, MA-D19; design: review-logs/multi-region/pr1-kill-switch-inventory.md §5).
 *
 *   resolveMultiRegionDiscovery   effective = the platform switch (platform_feature_switches,
 *                                 global_enabled: the kill switch) AND the workspace's own
 *                                 stored row (organization_feature_flags) AND the account's
 *                                 preference (MA-D19: a constant "inherit" until multi-account
 *                                 Stage 1a adds it). One statement, the organization its only
 *                                 parameter. Never throws, never caches, never writes.
 *   readDiscoveryScope            what a count may include while multi-region is effectively
 *                                 OFF: rows in the account's home region, S3 buckets and
 *                                 CloudFront distributions (checked everywhere on every scan),
 *                                 global and region-less rows. Every other row is "from an
 *                                 earlier scan": still listed, never counted.
 *
 * FAIL SAFE. A missing table, a missing switch row, a missing workspace row, a value that is
 * not exactly boolean true, more than one row, or any error resolves to OFF. A missing row is
 * never ON. OFF means today's home-region-only scan: home-region scanning never depends on it.
 *
 * Callers read it OUTSIDE any open transaction: an error inside one would leave it aborted.
 * Stored workspace rows are never written here. Only the staff script manage-org-feature-flag.js
 * writes them, plus the database function seed_new_org_feature_flags, which inserts a NEW
 * workspace's row inside its creation transaction (PR-2, new-workspace-defaults.repository.ts)
 * and never changes an existing one. So turning the platform switch back on restores every
 * workspace's own stored preference.
 *
 * Logging: only an unreadable read logs, with the existing token multi_region_flag_unreadable
 * and the caller's existing line shape (ruling OD-11: no new log line; PR-3 owns logs).
 */
import { MULTI_REGION_DISCOVERY_FLAG } from './multi-region-foundation.repository';
import { AwsAccountsQueryable, findEligibleAwsAccount, homeRegionOf } from './aws-accounts.repository';

// A constant, checked here once: only [a-z0-9_] can ever reach the statement text, so the
// statement's only parameter stays the organization (the tenant-scoping tests' rule).
const FLAG_LITERAL = /^[a-z][a-z0-9_]{0,63}$/.test(MULTI_REGION_DISCOVERY_FLAG) ? MULTI_REGION_DISCOVERY_FLAG : (() => {
  throw new Error('MULTI_REGION_DISCOVERY_FLAG is not a plain flag name');
})();

/** MA-D19: which AWS account a decision is for. One account per workspace today. */
export type AccountRef = { awsAccountRowId: string } | 'workspace_default';

export type PlatformSwitchState = 'on' | 'off' | 'missing' | 'malformed' | 'unreadable';
export type WorkspaceFlagState = 'on' | 'off' | 'no_row' | 'malformed' | 'not_read';

export interface MultiRegionDiscoverySetting {
  /** The only value a caller branches on. */
  effective: boolean;
  platform: PlatformSwitchState;
  workspace: WorkspaceFlagState;
  /** MA-D19: the account's own preference. A constant until multi-account Stage 1a. */
  account: 'inherit';
}

/** The resolver's one statement. Exported for the statement-shape and guard tests. */
export const MULTI_REGION_SWITCH_STATEMENT =
  `SELECT s.global_enabled,
          (SELECT f.enabled FROM organization_feature_flags f
            WHERE f.organization_id = $1 AND f.flag = '${FLAG_LITERAL}') AS org_enabled,
          (SELECT count(*) FROM organization_feature_flags f
            WHERE f.organization_id = $1 AND f.flag = '${FLAG_LITERAL}')::int AS org_rows
     FROM platform_feature_switches s
    WHERE s.flag = '${FLAG_LITERAL}'`;

const OFF = (platform: PlatformSwitchState, workspace: WorkspaceFlagState): MultiRegionDiscoverySetting =>
  ({ effective: false, platform, workspace, account: 'inherit' });

/** The setting from the statement's rows. Pure: every fail-safe rule is here. */
export function settingFromRows(rows: readonly unknown[]): MultiRegionDiscoverySetting {
  if (!Array.isArray(rows) || rows.length === 0) return OFF('missing', 'not_read');
  if (rows.length !== 1) return OFF('malformed', 'not_read');
  const row = rows[0] as Record<string, unknown> | null;
  if (!row || typeof row !== 'object') return OFF('malformed', 'not_read');
  const g = row.global_enabled;
  const platform: PlatformSwitchState = g === true ? 'on' : g === false ? 'off' : 'malformed';
  const o = row.org_enabled;
  const n = row.org_rows;
  const workspace: WorkspaceFlagState =
    n === 0 && (o === null || o === undefined) ? 'no_row'
      : n === 1 && o === true ? 'on'
      : n === 1 && o === false ? 'off'
      : 'malformed';
  return { effective: platform === 'on' && workspace === 'on', platform, workspace, account: 'inherit' };
}

export interface ResolveOptions {
  /** The caller's existing log label; null logs nothing (a read whose failure never logged before). */
  logLabel: string | null;
  /** Appended to the line, so a caller's existing line stays byte-identical. */
  logSuffix?: string;
}

/**
 * Whether multi-region discovery is on for this organization and account. Never throws:
 * anything but a clean "on" from both the platform switch and the workspace row is OFF.
 * `account` is the MA-D19 hook: with one account per workspace both forms read the same rows.
 */
export async function resolveMultiRegionDiscovery(
  db: AwsAccountsQueryable,
  organizationId: string,
  account: AccountRef,
  { logLabel, logSuffix = '' }: ResolveOptions
): Promise<MultiRegionDiscoverySetting> {
  void account; // MA-D19: the account's preference is "inherit" until multi-account Stage 1a.
  try {
    const { rows } = await db.query(MULTI_REGION_SWITCH_STATEMENT, [organizationId]);
    return settingFromRows(rows);
  } catch (error: unknown) {
    if (logLabel !== null) {
      console.warn(`${logLabel} multi_region_flag_unreadable: org ${organizationId} (${error instanceof Error ? error.name : 'unknown error'})${logSuffix}`);
    }
    return OFF('unreadable', 'not_read');
  }
}

// ─── D5: the discovery scope of counts ────────────────────────────────────────

/** Listed and checked in every region on every scan, whatever the setting: always counted. */
export const ALWAYS_COUNTED_TYPES: readonly string[] = ['s3', 'cloudfront'];
/** aws_resources.region of a global resource (CloudFront). */
const GLOBAL_REGION = 'global';
/** An AWS region code; anything else is never written into a statement. */
const REGION_CODE = /^[a-z]{2}(?:-gov)?-[a-z]+-\d{1,2}$/;

export interface DiscoveryScope {
  setting: MultiRegionDiscoverySetting;
  /** The account's home region while `limited`; null otherwise. */
  home: string | null;
  /**
   * True only when multi-region is effectively OFF, the account's home region is known, and
   * the workspace holds a resource or a security-group finding outside it (other than S3,
   * CloudFront and global rows). Otherwise every count is exactly as before.
   */
  limited: boolean;
}

const UNLIMITED = (setting: MultiRegionDiscoverySetting): DiscoveryScope => ({ setting, home: null, limited: false });

const col = (alias: string, name: string) => (alias ? `${alias}.${name}` : name);

function scopeConditionOn(home: string, type: string, region: string): string {
  return `(${type} IN ('s3', 'cloudfront') OR ${region} IS NULL OR ${region} = '${GLOBAL_REGION}' OR ${region} = '${home}')`;
}

function resourceScopeCondition(home: string, alias: string): string {
  return scopeConditionOn(home, col(alias, 'resource_type'), col(alias, 'region'));
}

/**
 * A limited scope for an account whose home region is already known (no read): for a
 * caller that counts the out-of-scope rows itself in its own statement. Not limited unless
 * the setting is effectively off and `home` is a region code.
 */
export function scopeForHome(setting: MultiRegionDiscoverySetting, home: string | null): DiscoveryScope {
  return !setting.effective && home !== null && REGION_CODE.test(home) ? { setting, home, limited: true } : UNLIMITED(setting);
}

/**
 * The bare NOT (<in scope>) condition over named columns (a CTE's own names), or null when
 * the scope is not limited. The home region is a checked literal: no parameter is added.
 */
export function outOfScopeConditionOn(scope: DiscoveryScope, typeColumn: string, regionColumn: string): string | null {
  if (!scope.limited || !scope.home || !REGION_CODE.test(scope.home)) return null;
  return `NOT ${scopeConditionOn(scope.home, typeColumn, regionColumn)}`;
}

function findingScopeCondition(home: string, alias: string): string {
  return `(${col(alias, 'category')} <> 'networking' OR ${col(alias, 'region')} IS NULL OR ${col(alias, 'region')} = '${home}')`;
}

/**
 * ` AND (<in scope>)` for an aws_resources row, or '' when the scope is not limited (the
 * statement is then byte-identical to before). The home region is a checked literal.
 */
export function resourceInScopeSql(scope: DiscoveryScope, alias = ''): string {
  if (!scope.limited || !scope.home || !REGION_CODE.test(scope.home)) return '';
  return ` AND ${resourceScopeCondition(scope.home, alias)}`;
}

/** ` AND NOT (<in scope>)`: the rows from an earlier scan that no count includes, or '' when not limited. */
export function resourceOutOfScopeSql(scope: DiscoveryScope, alias = ''): string {
  if (!scope.limited || !scope.home || !REGION_CODE.test(scope.home)) return '';
  return ` AND NOT ${resourceScopeCondition(scope.home, alias)}`;
}

/** ` AND (<in scope>)` for an account_security_findings row (networking findings carry their region), or ''. */
export function findingInScopeSql(scope: DiscoveryScope, alias = ''): string {
  if (!scope.limited || !scope.home || !REGION_CODE.test(scope.home)) return '';
  return ` AND ${findingScopeCondition(scope.home, alias)}`;
}

/** The same rule as resourceInScopeSql, for a row already read. */
export function resourceInScope(scope: DiscoveryScope, row: { resource_type?: string | null; type?: string | null; region?: string | null }): boolean {
  if (!scope.limited || !scope.home) return true;
  const type = row.resource_type ?? row.type ?? null;
  if (type !== null && ALWAYS_COUNTED_TYPES.includes(type)) return true;
  return row.region === null || row.region === undefined || row.region === GLOBAL_REGION || row.region === scope.home;
}

/** The same rule as findingInScopeSql, for a finding already read. */
export function findingInScope(scope: DiscoveryScope, row: { category?: string | null; region?: string | null }): boolean {
  if (!scope.limited || !scope.home) return true;
  return row.category !== 'networking' || row.region === null || row.region === undefined || row.region === scope.home;
}

/**
 * The discovery scope of this organization's counts. Never throws: a scope that cannot be
 * worked out is not limited (every count as before). `settingIn` reuses a setting already
 * resolved in the same request.
 */
export async function readDiscoveryScope(
  db: AwsAccountsQueryable,
  organizationId: string,
  options: ResolveOptions & { setting?: MultiRegionDiscoverySetting }
): Promise<DiscoveryScope> {
  const setting = options.setting ?? await resolveMultiRegionDiscovery(db, organizationId, 'workspace_default', options);
  if (setting.effective) return UNLIMITED(setting);
  try {
    const account = await findEligibleAwsAccount(db, organizationId);
    if (!account) return UNLIMITED(setting);
    const home = homeRegionOf(account);
    if (!REGION_CODE.test(home)) return UNLIMITED(setting);
    const { rows } = await db.query(
      `SELECT EXISTS (SELECT 1 FROM aws_resources r
                       WHERE r.organization_id = $1 AND r.status != 'terminated' AND NOT ${resourceScopeCondition(home, 'r')})
           OR EXISTS (SELECT 1 FROM account_security_findings f
                       WHERE f.organization_id = $1 AND f.status = 'active' AND NOT ${findingScopeCondition(home, 'f')}) AS limited`,
      [organizationId]
    );
    return rows[0]?.limited === true ? { setting, home, limited: true } : UNLIMITED(setting);
  } catch {
    return UNLIMITED(setting);
  }
}
