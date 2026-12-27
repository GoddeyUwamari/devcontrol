/**
 * How a member who is not an owner reads the organization's own AWS connection
 * in an API answer (PR-P, M-5 amendment; founder decision FD-11): the account
 * ID as its last four digits ("…3333"), and a role ARN with only its account
 * segment shortened ("arn:aws:iam::…3333:role/DevControlRole"). An owner reads
 * full values. Resource ARNs are never touched (FD-5), nor is any other
 * 12-digit value: only the fields named here are shortened.
 *
 * `role` is always the caller's current membership role (`authenticate`, or a
 * fresh membership read), never a value the caller sent. Nothing stored or
 * cached is changed: every function returns a copy.
 */
import crypto from 'crypto';
import { shortAccountId, shortRoleArn } from './audit-privacy';
import { parseAwsAccountId } from '../utils/awsAccountId';

const isOwner = (role: unknown): boolean => role === 'owner';

/** An account ID as `role` reads it. A stored value that isn't a 12-digit ID is null to a non-owner, never shown or guessed. */
export function accountIdFor<T extends string | null>(role: unknown, accountId: T): T | string | null {
  if (isOwner(role)) return accountId;
  const id = parseAwsAccountId(accountId);
  return id === null ? null : shortAccountId(id);
}

/** An aws_accounts row's account ID and role ARN as `role` reads them. A role ARN of an unknown shape is null to a non-owner. */
export function connectionRowFor<T extends { account_id: string | null; role_arn: string | null }>(role: unknown, row: T): T {
  if (isOwner(role)) return row;
  const arn = row.role_arn === null ? null : shortRoleArn(row.role_arn);
  return { ...row, account_id: accountIdFor(role, row.account_id), role_arn: arn === row.role_arn ? null : arn };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype;
}

/**
 * `answer` with the account ID in every `field`, at any depth, as `role` reads it. Every other field is as it was.
 * With `keyOf`, a non-owner also gets `accountKey` beside each shortened ID, to tell two accounts with the same last four digits apart.
 */
function withAccountIdsFor<T>(role: unknown, answer: T, field: string, keyOf?: (accountId: string) => string): T {
  if (isOwner(role)) return answer;
  const copy = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(copy);
    if (!isPlainObject(value)) return value;
    return Object.fromEntries(Object.entries(value).flatMap(([key, item]): Array<[string, unknown]> => {
      if (key !== field) return [[key, copy(item)]];
      const id = typeof item === 'string' ? item : null;
      return [[key, accountIdFor(role, id)], ...(keyOf && id !== null ? [['accountKey', keyOf(id)] as [string, unknown]] : [])];
    }));
  };
  return copy(answer) as T;
}

/** An answer's evidence scopes (`connectedAccountId`) as `role` reads them. */
export const scopesFor = <T>(role: unknown, answer: T): T => withAccountIdsFor(role, answer, 'connectedAccountId');

const ACCOUNT_KEY_INFO = 'devcontrol/anomaly-account-key/v1';

/**
 * An opaque key per (organization, account): the same on every request, different in every other organization.
 * A keyed hash, because a plain hash of a 12-digit ID can be reversed by trying every ID. Its key is derived
 * (HKDF) from JWT_SECRET, so it changes when that secret does: a page may compare keys, never store them.
 */
function accountKeys(organizationId: string): (accountId: string) => string {
  const secret = process.env.JWT_SECRET;
  if (!secret) throw new Error('JWT_SECRET is not set; cannot make account keys');
  const key = Buffer.from(crypto.hkdfSync('sha256', secret, Buffer.alloc(0), ACCOUNT_KEY_INFO, 32));
  return (accountId) => crypto.createHmac('sha256', key).update(`${organizationId}\n${accountId}`).digest('base64url');
}

/**
 * A spend-anomaly answer (`awsAccountId` on days, groups, coverage and runs) as `role` reads it: unchanged for an
 * owner; for everyone else the last four digits, plus `accountKey`, which the pages group and match by.
 */
export const anomaliesFor = <T>(role: unknown, organizationId: string, answer: T): T =>
  (isOwner(role) ? answer : withAccountIdsFor(role, answer, 'awsAccountId', accountKeys(organizationId)));
