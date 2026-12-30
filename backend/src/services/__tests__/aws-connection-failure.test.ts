/**
 * classifyAwsFailure (PR-P2b): the one rule for "is this AWS connection really broken?". Six
 * outcomes; only proven evidence from assuming the role, or a missing External ID, is
 * connection_broken; an error it doesn't know never is. Placeholders only.
 */
import { publicErrorMessage } from '../../config/public-error-messages';
import { AwsAccountAmbiguousError, AwsAccountNotConnectedError } from '../../repositories/aws-accounts.repository';
import { AwsCallTimeoutError } from '../../utils/awsCallPolicy';
import {
  AwsConnectionIncompleteError,
  classifyAwsFailure,
  isConnectionBroken,
  isConnectionUseFailure,
  type AwsFailureClass,
} from '../aws-connection-failure';
import { connectionUseReason } from '../aws-connection-messages';
import { publicErrorCode, publicErrorText } from '../error-reference';
import { PlatformAwsCredentialsUnavailableError, assumeRoleAsPlatform, isAssumeRoleError } from '../platform-sts';

const mockSend = jest.fn();
jest.mock('@aws-sdk/client-sts', () => ({
  STSClient: jest.fn().mockImplementation(() => ({ send: mockSend })),
  AssumeRoleCommand: jest.fn().mockImplementation((input: unknown) => ({ input })),
}));
jest.mock('../../config/database', () => ({ pool: { query: jest.fn(), connect: jest.fn() } }));

const ROLE = 'arn:aws:iam::123456789012:role/DevControlRole';
const aws = (name: string, status: number, message = 'synthetic', extra: object = {}) =>
  Object.assign(new Error(message), { name, $fault: status >= 500 ? 'server' : 'client', $metadata: { httpStatusCode: status } }, extra);

/** The error exactly as assuming the role throws it: through the real platform-sts.ts, which marks it. */
async function fromAssumeRole(error: unknown): Promise<unknown> {
  mockSend.mockRejectedValueOnce(error);
  return assumeRoleAsPlatform('us-east-1', { RoleArn: ROLE, RoleSessionName: 's', ExternalId: 'placeholder' }, 'test', { assertWorkspaceActive: async () => undefined })
    .then(() => { throw new Error('assumed'); }, (thrown: unknown) => thrown);
}

beforeEach(() => { jest.spyOn(console, 'error').mockImplementation(() => {}); });
afterEach(() => { jest.restoreAllMocks(); });

type Row = [label: string, error: unknown, failureClass: AwsFailureClass, code: string, health: string | null];

describe('an error from assuming the role', () => {
  it.each<Row>([
    ['refused', aws('AccessDenied', 403, `User: arn:aws:sts::111122223333:assumed-role/x/s is not authorized to perform: sts:AssumeRole on resource: ${ROLE}`), 'connection_broken', 'connection_failed', 'role_refused'],
    ['refused (Exception)', aws('AccessDeniedException', 403), 'connection_broken', 'connection_failed', 'role_refused'],
    ['no such role', aws('NoSuchEntity', 404), 'connection_broken', 'connection_failed', 'role_not_found'],
    ['the role ARN rejected', aws('ValidationError', 400, "1 validation error detected: Value 'x' at 'roleArn' failed to satisfy constraint"), 'connection_broken', 'connection_failed', 'role_error'],
    ['the External ID rejected', aws('ValidationError', 400, "Value at 'externalId' failed to satisfy constraint"), 'connection_broken', 'connection_failed', 'role_error'],
    ['throttled', aws('Throttling', 400), 'temporary', 'throttled', 'aws_unavailable'],
    ['throttled (Exception)', aws('ThrottlingException', 400), 'temporary', 'throttled', 'aws_unavailable'],
    ['an AWS 5xx', aws('InternalFailure', 500), 'temporary', 'aws_unavailable', 'aws_unavailable'],
    ['a timeout', Object.assign(new Error('x'), { name: 'TimeoutError' }), 'temporary', 'aws_unavailable', 'aws_unavailable'],
    ['a network failure', Object.assign(new Error('x'), { code: 'ECONNRESET' }), 'temporary', 'aws_unavailable', 'aws_unavailable'],
    ['the clock', aws('RequestTimeTooSkewed', 403), 'devcontrol_side', 'request_expired', null],
    ['the clock, its other name', aws('RequestExpired', 400), 'devcontrol_side', 'request_expired', null],
    ["DevControl's own code", new TypeError('x'), 'devcontrol_side', 'internal', null],
    ['a validation error naming something else', aws('ValidationError', 400, "Value at 'durationSeconds' failed to satisfy constraint"), 'unconfirmed', 'aws_error', null],
    ['a policy too large', aws('PackedPolicyTooLarge', 400), 'unconfirmed', 'aws_error', null],
    ['a Region turned off', aws('RegionDisabledException', 403), 'unconfirmed', 'aws_error', null],
    ['an unknown 403', aws('SomethingNew', 403), 'unconfirmed', 'aws_error', null],
    ['an unknown 400', aws('SomethingNew', 400), 'unconfirmed', 'aws_error', null],
    ['not an AWS error at all', new Error('x'), 'unconfirmed', 'aws_error', null],
  ])('%s', async (_label, error, failureClass, code, health) => {
    const thrown = await fromAssumeRole(error);
    expect(thrown).toBe(error);
    expect(isAssumeRoleError(thrown)).toBe(true);
    expect(classifyAwsFailure(thrown)).toEqual({ class: failureClass, code, health });
    expect(isConnectionBroken(thrown)).toBe(failureClass === 'connection_broken');
    expect(isConnectionUseFailure(thrown)).toBe(true);
    expect(publicErrorCode(thrown)).toBe(code);
  });

  it.each([
    ['no credentials', Object.assign(new Error('Could not load credentials'), { name: 'CredentialsProviderError' })],
    ['a signature refused for its time', aws('SignatureDoesNotMatch', 403, 'Signature expired: 20261228T000000Z is now earlier than 20261228T001500Z')],
  ])("DevControl's own identity (%s) is devcontrol_side, records nothing and is not the organization's role", async (_label, error) => {
    const thrown = await fromAssumeRole(error);
    expect(thrown).toBeInstanceOf(PlatformAwsCredentialsUnavailableError);
    expect(isAssumeRoleError(thrown)).toBe(false);
    expect(classifyAwsFailure(thrown)).toEqual({ class: 'devcontrol_side', code: 'internal', health: null });
  });
});

describe('the same names from a call made with the role say nothing about the connection', () => {
  it.each<Row>([
    ['access denied', aws('AccessDenied', 403), 'service_permission_denied', 'access_denied', null],
    ['access denied, even naming sts:AssumeRole', aws('AccessDenied', 403, `not authorized to perform: sts:AssumeRole on resource: ${ROLE}`), 'service_permission_denied', 'access_denied', null],
    ['UnauthorizedOperation', aws('UnauthorizedOperation', 403), 'service_permission_denied', 'access_denied', null],
    ['NoSuchEntity', aws('NoSuchEntity', 404), 'unconfirmed', 'aws_error', null],
    ['the clock', aws('RequestTimeTooSkewed', 403), 'devcontrol_side', 'request_expired', null],
    ['throttled', aws('ThrottlingException', 400), 'temporary', 'throttled', null],
    ['an AWS 5xx', aws('ServiceUnavailable', 503), 'temporary', 'aws_unavailable', null],
    ["DevControl's own limit", new AwsCallTimeoutError(15000), 'temporary', 'aws_unavailable', null],
    ['a service not turned on', aws('OptInRequired', 403), 'unconfirmed', 'service_not_turned_on', null],
    ["DevControl's database", Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }), 'devcontrol_side', 'internal', null],
    ['nothing', undefined, 'devcontrol_side', 'internal', null],
  ])('%s', (_label, error, failureClass, code, health) => {
    expect(classifyAwsFailure(error)).toEqual({ class: failureClass, code, health });
    expect(isConnectionBroken(error)).toBe(false);
    expect(isConnectionUseFailure(error)).toBe(false);
  });
});

describe('the connection itself', () => {
  it('no account is never_connected; a missing External ID is broken; neither records health', () => {
    expect(classifyAwsFailure(new AwsAccountNotConnectedError('org'))).toEqual({ class: 'never_connected', code: 'connection_failed', health: null });
    expect(classifyAwsFailure(new AwsConnectionIncompleteError('org'))).toEqual({ class: 'connection_broken', code: 'connection_failed', health: null });
    expect(isConnectionUseFailure(new AwsConnectionIncompleteError('org'))).toBe(true);
    expect(isConnectionUseFailure(new AwsAccountNotConnectedError('org'))).toBe(false);
  });
  it('more than one account is not a broken connection', () => {
    expect(classifyAwsFailure(new AwsAccountAmbiguousError('org', 2)).class).toBe('devcontrol_side');
  });
  it('the old text on an error proves nothing: class, never text', () => {
    expect(isConnectionBroken(new Error('AWS_NOT_CONNECTED: org x has not connected an AWS account'))).toBe(false);
  });
});

describe('the words', () => {
  it('D6: the broken-connection text is the approved one', () => {
    expect(publicErrorMessage('connection_failed')).toBe("DevControl couldn't use its role in your AWS account. Check that the DevControl role still exists and hasn't been changed. If it was removed, or you need to set the connection up again, contact support with the reference.");
  });
  it('T6: the text of a scan in which no Region was checked', () => {
    expect(publicErrorText({ code: 'regions_not_checked', reference: 'DC-BCDFGHJKLMNP' })).toBe("DevControl couldn't check any AWS Region in this scan. Run it again. If it keeps happening, contact support with the reference. Reference: DC-BCDFGHJKLMNP.");
  });
  it('T8-T10', () => {
    expect([connectionUseReason('connection_broken'), connectionUseReason('temporary'), connectionUseReason('devcontrol_side'), connectionUseReason('unconfirmed')]).toEqual([
      "DevControl couldn't use its role in your AWS account", 'AWS was unavailable or limiting requests', "DevControl couldn't complete the AWS request", "DevControl couldn't complete the AWS request"]);
  });
});
