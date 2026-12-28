/** Error codes, their texts and their reference IDs (PR-P2; founder decisions D1 and D2, safeguards 1 and 2). */
import { PUBLIC_ERROR_CODES, publicErrorMessage } from '../../config/public-error-messages';
import { AwsCallTimeoutError } from '../../utils/awsCallPolicy';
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
    ['connection_failed', awsError('AccessDenied', 403, `User: arn:aws:iam::${ACCOUNT}:user/x is not authorized to perform: sts:AssumeRole on resource: arn:aws:iam::${ACCOUNT}:role/r`)],
    ['connection_failed', new Error('AWS_NOT_CONNECTED: org x aws_accounts row is missing external_id')],
    ['throttled', awsError('ThrottlingException', 400)],
    ['aws_unavailable', Object.assign(new Error('x'), { name: 'TimeoutError' })],
    ['aws_unavailable', Object.assign(new Error('x'), { code: 'ECONNRESET' })],
    ['aws_unavailable', awsError('ServiceUnavailableException', 503)],
    ['aws_unavailable', new AwsCallTimeoutError(15000)],
    ['aws_unavailable', new Error('REGION_DEADLINE: region us-east-1 ran past its deadline')],
    ['aws_error', awsError('ExpiredToken', 403)],
    ['aws_error', awsError('ValidationException', 400)],
    ['internal', new Error('relation does not exist')],
    ['internal', 'text'],
    ['internal', undefined],
  ])('%s', (code, error) => expect(publicErrorCode(error)).toBe(code));
});

describe('the texts (D2)', () => {
  const text = (code: (typeof PUBLIC_ERROR_CODES)[number]) => publicErrorMessage(code);

  it('one text per code, all different, none holding an ID or an ARN', () => {
    const texts = PUBLIC_ERROR_CODES.map(text);
    expect(new Set(texts).size).toBe(PUBLIC_ERROR_CODES.length);
    for (const value of texts) expect(value).not.toMatch(/\d{3}|arn:/);
  });

  it('only a refused permission says to update the role; only a failed connection says to reconnect', () => {
    expect(PUBLIC_ERROR_CODES.filter((code) => /update the DevControl role/i.test(text(code)))).toEqual(['access_denied']);
    expect(PUBLIC_ERROR_CODES.filter((code) => /reconnect/i.test(text(code)))).toEqual(['connection_failed']);
  });

  it.each([
    ['access_denied', "AWS refused this request because DevControl's role doesn't have permission for it. Update the DevControl role in your AWS account, then try again. If your organization's AWS policies block this permission, ask your AWS administrator."],
    ['unspecified', "This failed earlier. Details of failures from before this update aren't shown. Run it again to get a current result."],
    ['discovery_incomplete', "Some discovery steps didn't complete, so these results may be incomplete. Run discovery again. If it keeps happening, contact support with the reference."],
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
    expect(lines).toEqual([
      `[ErrorReference] reference=${failure.reference} surface=test.surface code=access_denied org=org-1 detail=AccessDeniedException (http=403, fault=client, requestId=req-abc)`,
    ]);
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

  it('neither the line nor the answer has the message or the account ID, whatever is thrown', () => {
    for (const error of [awsError('AccessDenied', 403), new Error(DENIED), DENIED, { message: DENIED }, Object.assign(new Error(DENIED), { name: DENIED, code: ACCOUNT })]) {
      const failure = reportError('s', error);
      expect(JSON.stringify([lines, failure, errorResponse(failure)])).not.toMatch(new RegExp(`${ACCOUNT}|not authorized|assumed-role`));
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
    expect(lines.slice(0, 2)).toEqual(Array(2).fill(`[ErrorReference] reference=${first.reference} surface=surface code=unspecified row=row-1 detail=stored text withheld`));
  });

  it.each([null, undefined, ''])('%p is no error', (stored) => {
    expect(readStoredError(stored, 's', 'r')).toBeNull();
    expect(errorFields(null)).toEqual({ error: null });
  });

  it.each([`access_denied ${DENIED}`, 'access_denied DC-BCDFGHJKLMNP and more', 'no_such_code DC-BCDFGHJKLMNP', 'access_denied', 'access_denied DC-BCDFGHJKLMNP\nmore'])(
    'text that only starts like a stored code is still text: %s', (stored) => expect(parseStoredError(stored)).toBeNull());
});
