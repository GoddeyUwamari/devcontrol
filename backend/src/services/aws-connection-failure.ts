/**
 * The one rule for "is this AWS connection really broken?" (PR-P2b; plan
 * review-logs/security/pr-p2b-plan.md §2).
 *
 * Every backend place that failed to use an organization's AWS connection asks
 * classifyAwsFailure() and nothing else: never an error's text, never its own list of
 * names. It answers with one of six outcomes, the customer-facing code (whose fixed
 * text is in config/public-error-messages.ts), and what connection health may record:
 *
 *   never_connected            no eligible account row. No AWS call was made.
 *   connection_broken          proven: AWS refused sts:AssumeRole and names no policy of
 *                              DevControl's; the role isn't there (NoSuchEntity); AWS
 *                              rejected the role ARN or External ID itself; or the stored
 *                              connection has no External ID.
 *   service_permission_denied  the role worked, and one service refused it.
 *   temporary                  throttling, an AWS 5xx, a timeout, a network failure.
 *   devcontrol_side            DevControl's own identity, clock, request, code or database.
 *   unconfirmed                anything else. Never "broken" (fail safe).
 *
 * Only connection_broken may move health toward failing or lost, and only an error
 * that came from assuming the role can be connection_broken. platform-sts.ts marks those
 * errors; an unmarked error is a service call, whatever its name or text says.
 */
import type { PublicErrorCode } from '../config/public-error-messages';
import { isWorkspaceGuardRefusal } from '../organizations/active-workspace';
import { isAwsAccountNotConnected } from '../repositories/aws-accounts.repository';
import { AwsCallTimeoutError, isThrottlingError } from '../utils/awsCallPolicy';
import { awsErrorLogFields } from '../utils/aws-error-log';
import { auditErrorCode } from './audit-privacy';
import type { AssumeResult } from './connection-health';
import { isAssumeRoleError, isPlatformAwsCredentialsUnavailable, isPlatformIamDenial } from './platform-sts';

export type AwsFailureClass =
  | 'never_connected'
  | 'connection_broken'
  | 'service_permission_denied'
  | 'temporary'
  | 'devcontrol_side'
  | 'unconfirmed';

/** Type-only: nothing outside this file can write an AwsFailure down (PR-P2b M2). */
declare const classified: unique symbol;

export interface AwsFailure {
  readonly [classified]: true;
  class: AwsFailureClass;
  /** Its fixed text is what a customer may read. */
  code: PublicErrorCode;
  /** What connection health may record; null: nothing is written. */
  health: Extract<AssumeResult, 'role_refused' | 'role_not_found' | 'role_error' | 'aws_unavailable'> | null;
}

/** The organization has an account row, but it can't be used: no External ID is stored. AWS was not asked. */
export class AwsConnectionIncompleteError extends Error {
  constructor(organizationId: string) {
    super(`AWS_NOT_CONNECTED: org ${organizationId} aws_accounts row is missing external_id`);
    this.name = 'AwsConnectionIncompleteError';
  }
}

/**
 * What AWS answered, beside an error that must not carry it (AwsAssumeRoleFailedError; H-1).
 * Read for its class and the log line only. Only a failed AssumeRole has one, so having one
 * also says that the error came from assuming the role.
 */
const causes = new WeakMap<object, unknown>();
export function rememberCause<T extends object>(error: T, cause: unknown): T {
  causes.set(error, cause);
  return error;
}
export const causeOf = (error: unknown): unknown =>
  (typeof error === 'object' && error !== null ? causes.get(error) : undefined) ?? error;

/** Whether an AWS SDK call threw `error`: the SDK puts $metadata on everything it throws, a refused connection or an abort included. */
export function fromAwsCall(error: unknown): boolean {
  return typeof error === 'object' && error !== null && ('$metadata' in error || '$fault' in error);
}

export const messageOf = (error: unknown): string => {
  const message = (error as { message?: unknown } | null | undefined)?.message;
  return typeof message === 'string' ? message : '';
};

/** AWS refusing a request for its time. A bad signature is one only when AWS says the time is why. */
const EXPIRED_NAME = /^(RequestTimeTooSkewed|RequestExpired)$/;
const EXPIRED_TEXT = /^Signature (expired|not yet current)\b/i;

/** The names AWS gives a refused permission. Its other 403s (a clock that is off, an unknown key, a service not opted into) are not one. */
const DENIAL_NAME = /^(AccessDenied(Exception)?|UnauthorizedOperation|NotAuthorized|AuthorizationError(Exception)?)$/;
/** The sentence every IAM refusal has, whatever the service names it. */
const DENIAL_TEXT = /\bnot authorized to perform\b/i;

const NOT_FOUND_NAME = /^NoSuchEntity(Exception)?$/;
const VALIDATION_NAME = /^Validation(Error|Exception)$/;
/** STS naming the connection's own values: "... at 'roleArn' failed to satisfy constraint", "Request ARN is invalid", "<role ARN> is invalid". */
const NAMES_ROLE_OR_EXTERNAL_ID = /\brole ?Arn\b|\bexternal ?Id\b|\bRequest ARN is invalid\b|\barn:[\w-]*:iam::\S* is invalid\b/i;

/** Network failures the audit codes don't name. */
const OTHER_NETWORK_NAME = /^(EHOSTUNREACH|EPROTO)$/;

/** AWS rejecting DevControl's own request: its keys, its signature or its shape. Never the organization's role. */
const OWN_REQUEST_NAME = /^(IncompleteSignature|InvalidSignatureException|UnrecognizedClientException|InvalidAccessKeyId|MissingAuthenticationToken|NotAuthorizedException|MalformedQueryString)$/;
/** Errors the language throws: DevControl's own code. */
const CODE_ERROR_NAME = /^(TypeError|RangeError|ReferenceError|SyntaxError)$/;

/** The results this file made: a copy, a literal or a cast is not one. */
const issued = new WeakSet<object>();
function failure(failureClass: AwsFailureClass, code: PublicErrorCode, health: AwsFailure['health'] = null): AwsFailure {
  const result = Object.freeze({ class: failureClass, code, health }) as AwsFailure;
  issued.add(result);
  return result;
}

/** Whether classifyAwsFailure itself returned `value`. The one writer of connection health asks this (aws-connection-checks.repository.ts). */
export const isClassifiedFailure = (value: unknown): value is AwsFailure => typeof value === 'object' && value !== null && issued.has(value);

/** How an error from sts:AssumeRole into the organization's role is classed. */
function assumeRoleFailure(error: unknown): AwsFailure {
  const { name, code } = awsErrorLogFields(error);
  const named = (pattern: RegExp) => pattern.test(name) || pattern.test(code ?? '');
  const text = messageOf(error);
  const audit = auditErrorCode(error);
  const status = (error as { $metadata?: { httpStatusCode?: unknown } } | null | undefined)?.$metadata?.httpStatusCode;

  if (named(EXPIRED_NAME) || EXPIRED_TEXT.test(text)) return failure('devcontrol_side', 'request_expired');
  if (isPlatformIamDenial(error)) return failure('devcontrol_side', 'internal');
  if (named(DENIAL_NAME)) return failure('connection_broken', 'connection_failed', 'role_refused');
  if (named(NOT_FOUND_NAME)) return failure('connection_broken', 'connection_failed', 'role_not_found');
  if (isThrottlingError(error) || audit === 'throttled') return failure('temporary', 'throttled', 'aws_unavailable');
  if (audit === 'timeout' || audit === 'network' || named(OTHER_NETWORK_NAME) || (typeof status === 'number' && status >= 500)) {
    return failure('temporary', 'aws_unavailable', 'aws_unavailable');
  }
  if (named(VALIDATION_NAME) && NAMES_ROLE_OR_EXTERNAL_ID.test(text)) return failure('connection_broken', 'connection_failed', 'role_error');
  if (audit === 'credentials' || named(OWN_REQUEST_NAME) || named(CODE_ERROR_NAME)) return failure('devcontrol_side', 'internal');
  return failure('unconfirmed', 'aws_error');
}

/** How any other error is classed. It never says anything about the connection, so `health` is always null. */
function serviceFailure(error: unknown): AwsFailure {
  const text = messageOf(error);
  // DevControl's own limits: one AWS call, or a Region's calls, ran past the time allowed.
  if (error instanceof AwsCallTimeoutError || text.startsWith('REGION_DEADLINE:')) return failure('temporary', 'aws_unavailable');
  const { name, code, httpStatus, fault } = awsErrorLogFields(error);
  const named = (pattern: RegExp) => pattern.test(name) || pattern.test(code ?? '');
  if (named(DENIAL_NAME)) return failure('service_permission_denied', 'access_denied');
  if (named(EXPIRED_NAME) || (fromAwsCall(error) && EXPIRED_TEXT.test(text))) return failure('devcontrol_side', 'request_expired');
  if (named(/^OptInRequired$/)) return failure('unconfirmed', 'service_not_turned_on');
  // The same codes come from DevControl's own database and mail connections.
  const network = () => (fromAwsCall(error) ? failure('temporary', 'aws_unavailable') : failure('devcontrol_side', 'internal'));
  if (named(OTHER_NETWORK_NAME)) return network();
  switch (auditErrorCode(error)) {
    case 'throttled':
      return failure('temporary', 'throttled');
    case 'timeout':
    case 'network':
      return network();
    case 'credentials':
      return failure('unconfirmed', 'aws_error');
    // Any other 403.
    case 'access_denied':
    case 'aws_service':
      // A 5xx is AWS's own failure, which passes; a 4xx may not.
      if (fault === 'server' || (httpStatus ?? 0) >= 500) return failure('temporary', 'aws_unavailable');
      return DENIAL_TEXT.test(text) ? failure('service_permission_denied', 'access_denied') : failure('unconfirmed', 'aws_error');
    default:
      return failure('devcontrol_side', 'internal');
  }
}

/**
 * What `error` says about the organization's AWS connection. `phase: 'assume_role'` is
 * for the one caller whose own time limit fires outside platform-sts.ts (the Connect and
 * Check again role check); everywhere else the mark on the error decides.
 */
export function classifyAwsFailure(error: unknown, options: { phase?: 'assume_role' } = {}): AwsFailure {
  if (isAwsAccountNotConnected(error)) return failure('never_connected', 'connection_failed');
  if (error instanceof AwsConnectionIncompleteError) return failure('connection_broken', 'connection_failed');
  if (isPlatformAwsCredentialsUnavailable(error) || isWorkspaceGuardRefusal(error)) return failure('devcontrol_side', 'internal');
  const cause = causeOf(error);
  return options.phase === 'assume_role' || cause !== error || isAssumeRoleError(cause) ? assumeRoleFailure(cause) : serviceFailure(cause);
}

/** Whether the connection itself is proven broken: the only answer that may tell a customer to check it. */
export const isConnectionBroken = (error: unknown): boolean => classifyAwsFailure(error).class === 'connection_broken';

/**
 * Whether `error` is a failure to use the connection of an organization that has one
 * (its role could not be taken, for whatever reason, or its External ID is missing), and
 * not a failure of a call made with it.
 */
export function isConnectionUseFailure(error: unknown): boolean {
  return error instanceof AwsConnectionIncompleteError || causeOf(error) !== error || isAssumeRoleError(error);
}
