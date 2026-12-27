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

/** `answer` with the account ID in every `field`, at any depth, as `role` reads it. Every other field is as it was. */
function withAccountIdsFor<T>(role: unknown, answer: T, field: string): T {
  if (isOwner(role)) return answer;
  const copy = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(copy);
    if (!isPlainObject(value)) return value;
    return Object.fromEntries(Object.entries(value).map(([key, item]) =>
      [key, key === field ? accountIdFor(role, typeof item === 'string' ? item : null) : copy(item)]));
  };
  return copy(answer) as T;
}

/** An answer's evidence scopes (`connectedAccountId`) as `role` reads them. */
export const scopesFor = <T>(role: unknown, answer: T): T => withAccountIdsFor(role, answer, 'connectedAccountId');

/** A spend-anomaly answer (`awsAccountId` on days, groups, coverage and runs) as `role` reads it. */
export const anomaliesFor = <T>(role: unknown, answer: T): T => withAccountIdsFor(role, answer, 'awsAccountId');
