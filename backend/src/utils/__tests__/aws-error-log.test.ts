/**
 * S-1 (review-logs/connect/ce-not-ready-stage-a.md §5): the shared log formatter for
 * errors that can come from an AWS SDK call. Its output may carry the error's name or
 * code, HTTP status, fault, retry count and request ID, never AWS's message, an ARN,
 * an account ID or an email. Identifiers here are AWS's documented placeholders.
 */
import { CostExplorerServiceException, DataUnavailableException } from '@aws-sdk/client-cost-explorer';
import { awsErrorForLog, awsErrorLogFields, errorStackFrames } from '../aws-error-log';

const ACCOUNT = '111122223333';
const ROLE_ARN = `arn:aws:iam::${ACCOUNT}:role/DevControlReadOnly`;
const SESSION_ARN = `arn:aws:sts::${ACCOUNT}:assumed-role/DevControlReadOnly/devcontrol-session`;
const EMAIL = 'billing-owner@example.com';
const REQUEST_ID = 'abcdabcd-abcd-4abc-8abc-abcdabcdabcd';

function sdkError(name: string, message: string, extra: { status?: number; fault?: 'client' | 'server'; attempts?: number; requestId?: string } = {}) {
  return new CostExplorerServiceException({
    name,
    message,
    $fault: extra.fault ?? 'client',
    $metadata: { httpStatusCode: extra.status, attempts: extra.attempts, requestId: extra.requestId },
  });
}

const accessDenied = sdkError(
  'AccessDeniedException',
  `User: ${SESSION_ARN} is not authorized to perform: ce:GetCostAndUsage on resource: ${ROLE_ARN} (contact ${EMAIL})`,
  { status: 400, attempts: 1, requestId: REQUEST_ID }
);
const scpDenied = sdkError(
  'AccessDeniedException',
  `User: ${SESSION_ARN} is not authorized to perform: ce:GetCostAndUsage with an explicit deny in a service control policy`,
  { status: 403, attempts: 1, requestId: REQUEST_ID }
);
const dataUnavailable = new DataUnavailableException({
  message: `Data is not available for account ${ACCOUNT}. Please try again later.`,
  $metadata: { httpStatusCode: 400, attempts: 1, requestId: REQUEST_ID },
});
const throttled = sdkError('ThrottlingException', `Rate exceeded for account ${ACCOUNT}`, { status: 400, attempts: 3, requestId: REQUEST_ID });
const plain = new Error(`could not read s3://customer-bucket-name for ${ACCOUNT} (${EMAIL})`);

const CASES: Array<{ label: string; error: unknown; expected: string; message?: string }> = [
  { label: 'AccessDenied with an ARN and account ID', error: accessDenied, expected: `AccessDeniedException (http=400, fault=client, retries=0, requestId=${REQUEST_ID})`, message: accessDenied.message },
  { label: 'an SCP denial', error: scpDenied, expected: `AccessDeniedException (http=403, fault=client, retries=0, requestId=${REQUEST_ID})`, message: scpDenied.message },
  { label: 'DataUnavailableException', error: dataUnavailable, expected: `DataUnavailableException (http=400, fault=client, retries=0, requestId=${REQUEST_ID})`, message: dataUnavailable.message },
  { label: 'throttling after retries', error: throttled, expected: `ThrottlingException (http=400, fault=client, retries=2, requestId=${REQUEST_ID})`, message: throttled.message },
  { label: 'a plain Error', error: plain, expected: 'Error', message: plain.message },
  { label: 'a string', error: `AccessDenied for ${ROLE_ARN} (${EMAIL})`, expected: 'non-error value (string)', message: `AccessDenied for ${ROLE_ARN} (${EMAIL})` },
  { label: 'null', error: null, expected: 'unknown error' },
  { label: 'undefined', error: undefined, expected: 'unknown error' },
];

function expectLogSafe(line: string, message?: string): void {
  if (message) expect(line).not.toContain(message);
  expect(line).not.toMatch(/arn:/i);
  expect(line).not.toMatch(/[0-9]{12}/);
  expect(line).not.toMatch(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/);
  expect(line).not.toMatch(/not authorized|service control policy|Rate exceeded|Data is not available|customer-bucket-name/);
}

describe('awsErrorForLog', () => {
  it.each(CASES)('$label -> name and metadata only', ({ error, expected, message }) => {
    const line = awsErrorForLog(error);
    expect(line).toBe(expected);
    expectLogSafe(line, message);
  });

  it('logs the code when it differs from the name, and a Node or pg code', () => {
    const e = Object.assign(new Error('connect ECONNRESET 10.0.0.1:443'), { code: 'ECONNRESET' });
    expect(awsErrorForLog(e)).toBe('Error (code=ECONNRESET)');
    const pg = Object.assign(new Error(`duplicate key value violates unique constraint (${EMAIL})`), { name: 'error', code: '23505' });
    expect(awsErrorForLog(pg)).toBe('error (code=23505)');
    expect(awsErrorForLog(Object.assign(new Error('x'), { name: 'AccessDenied', Code: 'AccessDenied' }))).toBe('AccessDenied');
  });

  it('drops a name, code or request ID that carries an account ID or other text', () => {
    const e = Object.assign(new Error('m'), {
      name: `Denied ${ROLE_ARN}`,
      code: `AccessDenied-${ACCOUNT}`,
      $metadata: { requestId: `req-${ACCOUNT}`, httpStatusCode: 403 },
    });
    const line = awsErrorForLog(e);
    expect(line).toBe('Error (http=403)');
    expectLogSafe(line);
    expect(awsErrorForLog({ name: `${ACCOUNT}` })).toBe('Error');
    expect(awsErrorForLog({ name: 'x', $metadata: { requestId: `${ROLE_ARN}` } })).toBe('x');
  });

  it('ignores values that are not a status, fault or attempt count', () => {
    const e = { name: 'ServiceUnavailable', $fault: 'customer', $metadata: { httpStatusCode: '503', attempts: 0 } };
    expect(awsErrorLogFields(e)).toEqual({ name: 'ServiceUnavailable' });
    expect(awsErrorForLog(42)).toBe('non-error value (number)');
    expect(awsErrorForLog({ $metadata: null })).toBe('Error');
  });

  it('never reads the message (beyond a leading code), the stack, the cause or $response', () => {
    const e = sdkError('AccessDeniedException', ROLE_ARN, { status: 403 });
    Object.assign(e, { cause: new Error(ROLE_ARN), $response: { body: `${ACCOUNT} ${EMAIL}` }, stack: `AccessDeniedException: ${ROLE_ARN}\n    at x (f.ts:1:1)` });
    const line = awsErrorForLog(e);
    expect(line).toBe('AccessDeniedException (http=403, fault=client)');
    expectLogSafe(line, ROLE_ARN);
  });
});

describe('awsErrorForLog: DevControl\'s leading code token', () => {
  it('logs only the token before the colon, never what follows', () => {
    const e = new Error(`AWS_NOT_CONNECTED: org ${ROLE_ARN.replace('DevControlReadOnly', 'x')} has not connected (${EMAIL})`);
    const line = awsErrorForLog(e);
    expect(line).toBe('Error (tag=AWS_NOT_CONNECTED)');
    expect(line).toContain('AWS_NOT_CONNECTED');
    expectLogSafe(line, e.message);
    expect(line).not.toContain('has not connected');
  });

  it('keeps the token alongside the SDK fields, and the code when it differs', () => {
    const e = Object.assign(new Error(`PLATFORM_AWS_CREDENTIALS_UNAVAILABLE: ${ROLE_ARN}`), { name: 'PlatformAwsCredentialsUnavailableError', code: 'PLATFORM_AWS_CREDENTIALS_UNAVAILABLE', $metadata: { httpStatusCode: 403 } });
    expect(awsErrorForLog(e)).toBe('PlatformAwsCredentialsUnavailableError (tag=PLATFORM_AWS_CREDENTIALS_UNAVAILABLE, code=PLATFORM_AWS_CREDENTIALS_UNAVAILABLE, http=403)');
  });

  it.each([
    ['mixed-case AWS text', `AccessDenied: User ${SESSION_ARN} is not authorized`, 'AccessDeniedException'],
    ['a lowercase prefix', `aws_not_connected: org ${ROLE_ARN}`, 'Error'],
    ['a token with no colon', 'AWS_NOT_CONNECTED', 'Error'],
    ['a token after leading text', `failed: AWS_NOT_CONNECTED: ${ROLE_ARN}`, 'Error'],
    ['a two-character token', `OK: ${ROLE_ARN}`, 'Error'],
    ['a token holding an account-ID-like run', `A${ACCOUNT}: ${ROLE_ARN}`, 'Error'],
  ])('%s: no token and no message', (_label, message, name) => {
    const e = Object.assign(new Error(message), { name });
    const line = awsErrorForLog(e);
    expect(line).toBe(name);
    expectLogSafe(line, message);
  });

  it('a token-only message logs the token', () => {
    expect(awsErrorForLog(new Error('DRY_RUN_MODE:'))).toBe('Error (tag=DRY_RUN_MODE)');
    expect(awsErrorLogFields(new Error('COST_CHECKS_FAILED: no cost check completed'))).toEqual({ name: 'Error', tag: 'COST_CHECKS_FAILED' });
  });

  it('never reads a thrown string, even one that starts with a token', () => {
    expect(awsErrorForLog(`AWS_NOT_CONNECTED: ${ROLE_ARN}`)).toBe('non-error value (string)');
  });
});

describe('errorStackFrames', () => {
  it('keeps the at-frames and drops the first line (the message)', () => {
    const e = new Error(`AccessDenied for ${ROLE_ARN} (${EMAIL})`);
    const frames = errorStackFrames(e);
    expect(frames).toMatch(/^\s+at /);
    expectLogSafe(frames, e.message);
  });

  it('drops a multi-line message and anything that is not a frame', () => {
    const e = { stack: `Error: line one ${ROLE_ARN}\nline two ${EMAIL}\n    at a (a.ts:1:1)\n    at b (b.ts:2:2)\nCaused by: ${ACCOUNT}` };
    expect(errorStackFrames(e)).toBe('    at a (a.ts:1:1)\n    at b (b.ts:2:2)');
    expect(errorStackFrames('a string')).toBe('(no stack)');
    expect(errorStackFrames(null)).toBe('(no stack)');
  });
});
