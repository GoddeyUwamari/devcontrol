/**
 * The errors the real code throws when an organization's AWS connection can't be used, for tests
 * that stub createClients or a Cost Explorer read. classifyAwsFailure classes by what the error is,
 * never by its text, so a plain Error with the old AWS_NOT_CONNECTED text stands for neither.
 */
import { publicErrorMessage, type PublicErrorCode } from '../../config/public-error-messages';
import { AwsAccountNotConnectedError } from '../../repositories/aws-accounts.repository';
import { AwsAssumeRoleFailedError } from '../../services/aws-client-factory.service';

const awsAnswer = (fields: object): Error => Object.assign(new Error('synthetic'), { $fault: 'client', $metadata: { httpStatusCode: 400 } }, fields);

/** The organization has no AWS account. */
export const noAccountError = (organizationId = 'org'): Error => new AwsAccountNotConnectedError(organizationId);

/** What createClients throws when STS answers `fields` for the organization's role. */
export const assumeRoleFailure = (fields: object, organizationId = 'org'): Error =>
  new AwsAssumeRoleFailedError(organizationId, awsAnswer(fields), new Date(), {});

export const ASSUME_ACCESS_DENIED = { name: 'AccessDenied', $metadata: { httpStatusCode: 403 } };

/** The role is refused: a connection that is really broken. */
export const brokenConnectionError = (organizationId = 'org'): Error => assumeRoleFailure(ASSUME_ACCESS_DENIED, organizationId);

/** Every kind of failure that must never read as a broken connection or change its stored health. */
export const NOT_BROKEN: ReadonlyArray<readonly [label: string, code: string, fields: object]> = [
  ['temporary: throttled', 'throttled', { name: 'Throttling' }],
  ['temporary: an AWS 5xx', 'aws_unavailable', { name: 'ServiceUnavailable', $fault: 'server', $metadata: { httpStatusCode: 503 } }],
  ['temporary: a timeout', 'aws_unavailable', { name: 'TimeoutError' }],
  ["DevControl's clock", 'request_expired', { name: 'RequestTimeTooSkewed', $metadata: { httpStatusCode: 403 } }],
  ["DevControl's own code", 'internal', { name: 'TypeError' }],
  ['unconfirmed', 'aws_error', { name: 'SomethingNew' }],
];

const escaped = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** A code's fixed text and its reference: what the live answer says and what a failed job stores. */
export const codedText = (code: PublicErrorCode): RegExp => new RegExp(`^${escaped(publicErrorMessage(code))} Reference: DC-[A-Z]{12}\\.$`);
