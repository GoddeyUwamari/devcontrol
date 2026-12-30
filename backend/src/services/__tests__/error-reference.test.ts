/** Error codes, their texts and their reference IDs (PR-P2; founder decisions D1 and D2, safeguards 1 and 2). */
import { PUBLIC_ERROR_CODES, publicErrorMessage } from '../../config/public-error-messages';
import { execFileSync } from 'child_process';
import http from 'http';
import { AddressInfo } from 'net';
import { SecurityHubClient, GetEnabledStandardsCommand } from '@aws-sdk/client-securityhub';

jest.mock('../../config/database', () => ({ pool: { query: jest.fn(), connect: jest.fn() } }));

import { AwsCallTimeoutError } from '../../utils/awsCallPolicy';
import * as platformSts from '../platform-sts';
import { AWSClientFactory } from '../aws-client-factory.service';
import { AwsConnectionIncompleteError } from '../aws-connection-failure';
import { ERROR_REFERENCE_PATTERN, errorFields, errorResponse, parseStoredError, publicErrorCode, readStoredError, reportError, storedError } from '../error-reference';

const ACCOUNT = '111122223333';
const DENIED = `User: arn:aws:sts::${ACCOUNT}:assumed-role/DevControlRole/s is not authorized to perform: securityhub:GetFindings`;
const awsError = (name: string, httpStatusCode?: number, message = DENIED) => Object.assign(new Error(message), { name, $fault: 'client', $metadata: { httpStatusCode, requestId: 'req-abc' } });
const REFERENCE = new RegExp(`^${ERROR_REFERENCE_PATTERN}$`);

let lines: string[];
beforeEach(() => {
  lines = [];
  jest.spyOn(console, 'error').mockImplementation((...args) => { lines.push(args.map(String).join(' ')); });
});
afterEach(() => jest.restoreAllMocks());

describe('the code for an error', () => {
  it.each([
    ['access_denied', awsError('AccessDeniedException', 403)],
    ['access_denied', awsError('UnauthorizedOperation', 403)],
    // PR-P2b: a call made with the role, whatever its text names: only an error of assuming the role is connection_failed.
    ['access_denied', awsError('AccessDenied', 403, `User: arn:aws:iam::${ACCOUNT}:user/x is not authorized to perform: sts:AssumeRole on resource: arn:aws:iam::${ACCOUNT}:role/r`)],
    ['connection_failed', new AwsConnectionIncompleteError('x')],
    ['aws_error', new Error('AWS_NOT_CONNECTED: org x aws_accounts row is missing external_id')], // by class, never by text
    ['throttled', awsError('ThrottlingException', 400)],
    ['aws_unavailable', Object.assign(new Error('x'), { name: 'TimeoutError', $metadata: { attempts: 3 } })],
    ['aws_unavailable', Object.assign(new Error('x'), { code: 'ECONNRESET', $metadata: { attempts: 3 } })],
    ['aws_unavailable', awsError('ServiceUnavailableException', 503)],
    ['aws_unavailable', new AwsCallTimeoutError(15000)],
    ['aws_unavailable', new Error('REGION_DEADLINE: region us-east-1 ran past its deadline')],
    ['aws_error', awsError('ExpiredToken', 403)],
    ['aws_error', awsError('ValidationException', 400, 'x')],
    ['internal', new Error('relation does not exist')],
    ['internal', 'text'],
    ['internal', undefined],
  ])('%s', (code, error) => expect(publicErrorCode(error)).toBe(code));

  it.each(['RequestThrottled', 'RequestThrottledException', 'EC2ThrottledException', 'ProvisionedThroughputExceededException', 'LimitExceededException'])(
    'L2: %s at HTTP 400 is throttled', (name) => expect(publicErrorCode(awsError(name, 400, 'Rate exceeded'))).toBe('throttled'));

  it.each([
    ['service_not_turned_on', awsError('OptInRequired', 403, 'x')],
    ['service_not_turned_on', awsError('OptInRequired', 401, 'You are not authorized to use the requested service')],
    ['request_expired', awsError('RequestTimeTooSkewed', 403, 'x')],
    ['request_expired', awsError('RequestExpired', 400, 'x')],
    ['request_expired', awsError('SignatureDoesNotMatch', 403, 'Signature expired: 20261228T000000Z is now earlier than 20261228T001500Z')],
    ['request_expired', awsError('InvalidSignatureException', 400, 'Signature not yet current: 20261228T001500Z is still later than 20261228T000000Z')],
    ['aws_error', awsError('SignatureDoesNotMatch', 403, 'The request signature we calculated does not match')],
  ])('round 3: %s', (code, error) => expect(publicErrorCode(error)).toBe(code));

  it.each(['InvalidAccessKeyId', 'SomethingElse'])(
    'L3: a 403 that is not a permission denial is not access_denied: %s', (name) => expect(publicErrorCode(awsError(name, 403, 'placeholder'))).toBe('aws_error'));
  it('L3: a 401 that only says unauthorized is not one either (Resource Explorer answers it for a missing view)', () => {
    expect(publicErrorCode(awsError('UnauthorizedException', 401, 'placeholder'))).toBe('aws_error');
  });
  it('L3: a denial AWS words as one is access_denied whatever its name', () => {
    expect(publicErrorCode(awsError('ForbiddenException', 403))).toBe('access_denied');
  });
});

describe('M2, L6: aws_unavailable needs an error from an AWS call', () => {
  it.each(['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'ENOTFOUND', 'EPIPE', 'ENETUNREACH'])('%s from a database or another service is internal', (code) => {
    expect(publicErrorCode(Object.assign(new Error(`connect ${code} 127.0.0.1:5432`), { code, syscall: 'connect', port: 5432 }))).toBe('internal');
  });
  it.each(['TimeoutError', 'AbortError', 'ScanDeadlineError'])("%s that isn't AWS's is internal", (name) => {
    expect(publicErrorCode(Object.assign(new Error('x'), { name }))).toBe('internal');
  });
  it.each([['AbortError', { name: 'AbortError' }], ['ENETUNREACH', { code: 'ENETUNREACH' }], ['EHOSTUNREACH', { code: 'EHOSTUNREACH' }]])('%s from an AWS call is aws_unavailable', (_name, fields) => {
    expect(publicErrorCode(Object.assign(new Error('x'), fields, { $metadata: { attempts: 1 } }))).toBe('aws_unavailable');
  });

  // The rule rests on the SDK marking what it throws, so the real SDK is asked, against this machine only.
  describe('what the real SDK throws', () => {
    it('a refused connection', () => {
      // In plain Node: under jest the SDK takes Node's own errors for non-errors and replaces them.
      const script = `const { SecurityHubClient: C, GetEnabledStandardsCommand: G } = require('@aws-sdk/client-securityhub');
        new C({ region: 'us-east-1', endpoint: 'http://127.0.0.1:9', maxAttempts: 1, credentials: { accessKeyId: 'x', secretAccessKey: 'y' } })
          .send(new G({})).catch((e) => console.log(JSON.stringify({ code: e.code, $metadata: e.$metadata })));`;
      const thrown = JSON.parse(execFileSync(process.execPath, ['-e', script], { cwd: __dirname, stdio: ['ignore', 'pipe', 'ignore'] }).toString());
      expect(thrown).toEqual({ code: 'ECONNREFUSED', $metadata: expect.any(Object) });
      expect(publicErrorCode(Object.assign(new Error('x'), thrown))).toBe('aws_unavailable');
    });

    it('an aborted call', async () => {
      const server = http.createServer(() => { /* never answers */ });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const { port } = server.address() as AddressInfo;
      const abort = new AbortController();
      const client = new SecurityHubClient({ region: 'us-east-1', endpoint: `http://127.0.0.1:${port}`, maxAttempts: 1, credentials: { accessKeyId: 'x', secretAccessKey: 'y' } });
      const pending = client.send(new GetEnabledStandardsCommand({}), { abortSignal: abort.signal }).catch((e) => e);
      setTimeout(() => abort.abort(), 50);
      const aborted = await pending;
      expect(aborted.name).toBe('AbortError');
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      expect(publicErrorCode(aborted)).toBe('aws_unavailable');
    });
  });
});

describe('M1: an AssumeRole failure as the real factory throws it', () => {
  const account = { id: 'row', org_id: 'org-1', role_arn: `arn:aws:iam::${ACCOUNT}:role/r`, external_id: 'placeholder' };
  const wrapped = (cause: unknown) => {
    jest.spyOn(platformSts, 'assumeRoleAsPlatform').mockRejectedValue(cause);
    return AWSClientFactory.assumeAccountRole('org-1', account).then(() => { throw new Error('assumed'); }, (error: Error) => error);
  };
  it.each([
    ['throttled', awsError('Throttling', 400, 'Rate exceeded')],
    ['aws_unavailable', awsError('ServiceUnavailable', 503, 'x')],
    ['aws_unavailable', Object.assign(new Error('x'), { code: 'ECONNRESET', $metadata: {} })],
    ['aws_unavailable', Object.assign(new Error('x'), { name: 'TimeoutError' })],
    ['connection_failed', awsError('AccessDenied', 403)],
    ['connection_failed', awsError('NoSuchEntity', 404, 'x')],
    ['connection_failed', awsError('ValidationError', 400, "Value at 'roleArn' failed to satisfy constraint")],
    ['aws_error', awsError('ValidationError', 400, 'x')], // names neither the role nor the External ID: unconfirmed
    ['request_expired', awsError('RequestTimeTooSkewed', 403, 'x')],
    ['aws_error', awsError('PackedPolicyTooLarge', 400, 'x')],
    ['internal', new TypeError('x')],
  ])('%s', async (code, cause) => {
    const error = await wrapped(cause);
    expect(error.message).toMatch(/^AWS_NOT_CONNECTED:/);
    expect(publicErrorCode(error)).toBe(code);
  });

  it('its log line has what AWS said, redacted; the error itself still carries none of it', async () => {
    const error = await wrapped(awsError('AccessDenied', 403));
    lines = [];
    reportError('s', error);
    expect(lines[0]).toContain('AccessDenied (http=403');
    expect(lines[0]).toContain('is not authorized to perform: securityhub:GetFindings');
    expect(lines[0]).not.toContain(ACCOUNT);
    expect(JSON.stringify(error) + error.stack).not.toMatch(/not authorized|securityhub/);
  });
});

describe('the texts (D2)', () => {
  const text = (code: (typeof PUBLIC_ERROR_CODES)[number]) => publicErrorMessage(code);

  it('one text per code, all different, none holding an ID or an ARN', () => {
    const texts = PUBLIC_ERROR_CODES.map(text);
    expect(new Set(texts).size).toBe(PUBLIC_ERROR_CODES.length);
    for (const value of texts) expect(value).not.toMatch(/\d{3}|arn:/);
  });

  it('only a refused permission says to update the role; none says to reconnect (D6: there is no self-serve reconnect)', () => {
    expect(PUBLIC_ERROR_CODES.filter((code) => /update the DevControl role/i.test(text(code)))).toEqual(['access_denied']);
    expect(PUBLIC_ERROR_CODES.filter((code) => /reconnect/i.test(text(code)))).toEqual([]);
  });

  it.each([
    ['access_denied', "AWS refused this request because DevControl's role doesn't have permission for it. Update the DevControl role in your AWS account, then try again. If your organization's AWS policies block this permission, ask your AWS administrator."],
    ['connection_failed', "DevControl couldn't use its role in your AWS account. Check that the DevControl role still exists and hasn't been changed. If it was removed, or you need to set the connection up again, contact support with the reference."],
    ['request_expired', "AWS refused this request because of a timing problem on DevControl's side. Your AWS account doesn't need any change. Try again. If it keeps happening, contact support with the reference."],
    ['service_not_turned_on', "AWS refused this request because this AWS account hasn't turned on this service or this Region. Turn it on in the AWS console, then try again."],
    ['mail_service_failed', "The report was created, but DevControl's email service couldn't send it. Your recipient list doesn't need any change. Running it again sends a new report by every delivery method on the schedule, including any that worked this time."],
    ['mail_service_and_slack_failed', "The report was created, but DevControl's email service couldn't send it, and it couldn't be delivered to Slack. Check the Slack connection. Running it again sends a new report by every delivery method on the schedule, including any that worked this time."],
    ['unspecified', "This failed earlier. Details of failures from before this update aren't shown. Run it again to get a current result."],
    ['discovery_incomplete', "Some discovery steps didn't complete, so these results may be incomplete. Run discovery again. If it keeps happening, contact support with the reference."],
    ['billing_access_denied', 'Only workspace owners and admins can see invoices, payments and refunds. Ask a workspace owner or admin.'],
    ['cost_explorer_not_enabled', "AWS Cost Explorer isn't turned on for this account. Turn it on in the AWS Billing console. AWS can take up to 24 hours to show cost data after that."],
  ] as const)('%s is the founder-ruled text (2026-12-28)', (code, ruled) => expect(text(code)).toBe(ruled));

  it('a failed delivery names the method that failed, and says a new run uses every method', () => {
    expect(text('delivery_failed_email')).toMatch(/delivered by email\. (?!.*Slack)/);
    expect(text('delivery_failed_slack')).toMatch(/delivered to Slack\. (?!.*email)/);
    expect(text('delivery_failed')).toContain('by email or to Slack.');
    for (const code of ['delivery_failed_email', 'delivery_failed_slack', 'delivery_failed'] as const) {
      expect(text(code)).toMatch(/Running it again sends a new report by every delivery method on the schedule, including any that worked this time\.$/);
    }
  });

  it('only the temporary AWS failures say they are temporary', () => {
    expect(PUBLIC_ERROR_CODES.filter((code) => /temporary/i.test(text(code)))).toEqual(['throttled', 'aws_unavailable']);
  });
});

describe('the reference', () => {
  it('is in the log line that holds the safe detail, and in the answer', () => {
    const failure = reportError('test.surface', awsError('AccessDeniedException', 403), { context: { org: 'org-1' } });
    expect(failure.reference).toMatch(REFERENCE);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(new RegExp(`^\\[ErrorReference\\] reference=${failure.reference} surface=test\\.surface code=access_denied time=\\d{4}-\\d\\d-\\d\\dT[\\d:.]+Z route=none org=org-1 detail=`));
    expect(lines[0]).toMatch(/ detail=AccessDeniedException \(http=403, fault=client, requestId=req-abc\) awsCode=AccessDeniedException message="User: \[arn:sts:assumed-role\] is not authorized to perform: securityhub:GetFindings"$/);
    expect(errorResponse(failure)).toEqual({
      success: false, error: `${publicErrorMessage('access_denied')} Reference: ${failure.reference}.`, code: 'access_denied', reference: failure.reference,
    });
  });

  it('is letters only after its prefix, and different for each failure', () => {
    const made = Array.from({ length: 200 }, () => reportError('s', new Error('x')).reference);
    expect(new Set(made).size).toBe(200);
    for (const reference of made) expect(reference).toMatch(REFERENCE);
  });

  it('an error answered by two layers keeps one reference and one line', () => {
    const error = awsError('AccessDenied', 403);
    expect(reportError('outer', error)).toBe(reportError('inner', error));
    expect(lines).toHaveLength(1);
  });

  it('the answer never has the message, the line has only an AWS error\'s, and neither has the account ID', () => {
    for (const error of [awsError('AccessDenied', 403), new Error(DENIED), DENIED, { message: DENIED }, Object.assign(new Error(DENIED), { name: DENIED, code: ACCOUNT })]) {
      const failure = reportError('s', error);
      expect(JSON.stringify([failure, errorResponse(failure)])).not.toMatch(new RegExp(`${ACCOUNT}|not authorized|assumed-role`));
      expect(lines.join('\n')).not.toMatch(new RegExp(`${ACCOUNT}|DevControlRole`));
      expect(lines.filter((line) => line.includes('not authorized')).length).toBeLessThanOrEqual(1);
    }
  });
});

describe('stored errors', () => {
  it('what is stored is the code and reference, and reads back without a new line in the log', () => {
    const failure = reportError('s', awsError('ThrottlingException', 400));
    lines = [];
    expect(storedError(failure)).toBe(`throttled ${failure.reference}`);
    expect(readStoredError(storedError(failure), 's', 'row-1')).toEqual(failure);
    expect(lines).toEqual([]);
  });

  it('older text becomes `unspecified`, with a reference that is the same on every read and always in the log', () => {
    const first = readStoredError(DENIED, 'surface', 'row-1')!;
    expect(first).toEqual({ code: 'unspecified', reference: expect.stringMatching(REFERENCE) });
    expect(readStoredError(DENIED, 'surface', 'row-1')).toEqual(first);
    expect(readStoredError(DENIED, 'surface', 'row-2')!.reference).not.toBe(first.reference);
    expect(lines.slice(0, 2)).toEqual(Array(2).fill(expect.stringMatching(new RegExp(`^\\[ErrorReference\\] reference=${first.reference} surface=surface code=unspecified time=\\S+ route=none row=row-1 detail=stored text withheld$`))));
  });

  it.each([null, undefined, ''])('%p is no error', (stored) => {
    expect(readStoredError(stored, 's', 'r')).toBeNull();
    expect(errorFields(null)).toEqual({ error: null });
  });

  it.each([`access_denied ${DENIED}`, 'access_denied DC-BCDFGHJKLMNP and more', 'no_such_code DC-BCDFGHJKLMNP', 'access_denied', 'access_denied DC-BCDFGHJKLMNP\nmore'])(
    'text that only starts like a stored code is still text: %s', (stored) => expect(parseStoredError(stored)).toBeNull());
});
