/**
 * PR-P2b D5: the texts earlier releases stored for a scan that failed before finishing told the
 * customer to check the AWS connection whatever had failed. The real cause was never recorded, so
 * each now reads "This failed earlier...", with no data migration. A failure stored by this release
 * is a code's fixed text and its reference, shown exactly as it was answered live. The readiness
 * gate reads all of them as unrecognized (none starts with a discovery error prefix).
 */
import { PUBLIC_ERROR_CODES, publicErrorMessage } from '../../config/public-error-messages';
import {
  DISCOVERY_STEPS_INCOMPLETE_MESSAGE,
  OLD_DISCOVERY_FAILED_MESSAGES,
  approvedDiscoveryMessages,
  codedFailureText,
  COST_NO_CHECK_COMPLETED_MESSAGE,
  isWholeScanFailure,
  publicDiscoveryErrorMessage,
} from '../discovery-job-messages';
import { publicErrorText } from '../error-reference';
import { DISCOVERY_ERROR_PREFIXES, evaluateDiscoveryGate } from '../observability-readiness.service';
import { PLATFORM_AWS_UNAVAILABLE_MESSAGE } from '../platform-sts';
import { DISCOVERY_INTERRUPTED_MESSAGE, DISCOVERY_LEASE_LOST_MESSAGE } from '../scan-session';

const EARLIER = "This failed earlier. Details of failures from before this update aren't shown. Run it again to get a current result.";
const REFERENCE = 'DC-BCDFGHJKLMNP';

describe('a failed scan stored by an earlier release (D5)', () => {
  it('is exactly the three texts those releases stored, none of them written or approved any more', () => {
    expect(OLD_DISCOVERY_FAILED_MESSAGES).toEqual([
      'Discovery could not complete. Check the AWS connection under Integrations, then try again.',
      'Discovery could not complete. Check the AWS connection in Settings, then try again.',
      'Discovery could not complete. Check the AWS connection on the Connect AWS page, then try again.',
    ]);
    for (const old of OLD_DISCOVERY_FAILED_MESSAGES) expect(approvedDiscoveryMessages()).not.toContain(old);
    expect(publicErrorMessage('unspecified')).toBe(EARLIER);
  });

  it.each(OLD_DISCOVERY_FAILED_MESSAGES.map((m) => [m]))('%s', (old) => {
    expect(publicDiscoveryErrorMessage(old)).toBe(EARLIER);
    expect(publicDiscoveryErrorMessage(`${old}; ${PLATFORM_AWS_UNAVAILABLE_MESSAGE}`)).toBe(`${EARLIER}; ${PLATFORM_AWS_UNAVAILABLE_MESSAGE}`);
    expect(publicDiscoveryErrorMessage(`${old}; EC2: AccessDenied arn:aws:iam::123456789012:role/x`)).toBe(`${EARLIER}; ${DISCOVERY_STEPS_INCOMPLETE_MESSAGE}`);
    // The old text with something appended (no separator) is not the old text.
    expect(publicDiscoveryErrorMessage(`${old} arn:aws:iam::123456789012:role/x`)).toBe(DISCOVERY_STEPS_INCOMPLETE_MESSAGE);
  });
  it('two of them say it once', () => {
    expect(publicDiscoveryErrorMessage(OLD_DISCOVERY_FAILED_MESSAGES.join('; '))).toBe(EARLIER);
  });
});

describe('a failed scan stored by this release: saved text = live text', () => {
  it.each(PUBLIC_ERROR_CODES.map((c) => [c]))('%s', (code) => {
    const live = publicErrorText({ code, reference: REFERENCE });
    expect(publicDiscoveryErrorMessage(live)).toBe(live);
    expect(codedFailureText(live)).toEqual({ text: live, code, reference: REFERENCE });
    // Its failed steps are part of it.
    expect(publicDiscoveryErrorMessage(`${live}; EC2: access_denied`)).toBe(live);
    // Anything appended without the separator is not that text.
    expect(codedFailureText(`${live} arn:aws:iam::123456789012:role/x`)).toBeNull();
    expect(codedFailureText(publicErrorMessage(code))).toBeNull();
  });
});

it('the readiness gate reads every one of them as unrecognized', () => {
  for (const text of [...OLD_DISCOVERY_FAILED_MESSAGES, ...PUBLIC_ERROR_CODES.map((code) => publicErrorText({ code, reference: REFERENCE }))]) {
    expect(DISCOVERY_ERROR_PREFIXES.some((p) => text.startsWith(p))).toBe(false);
    const gate = evaluateDiscoveryGate({
      id: 'job', status: 'failed', startedAt: new Date(), completedAt: new Date(), resourceTypes: ['ec2'], errorMessage: text,
    }, 'ec2');
    expect(gate).toEqual({ kind: 'error', reason: 'the latest discovery run failed with an unrecognized error' });
  }
});

describe('isWholeScanFailure (M1): whether a joined failed job is a failure for the person who joined it', () => {
  const coded = publicErrorText({ code: 'throttled', reference: REFERENCE });
  it.each<[string | null]>([
    [null], [''], [coded], [`EC2: throttled; ${coded}`], [`${coded}; RDS: throttled`], [PLATFORM_AWS_UNAVAILABLE_MESSAGE],
    ...OLD_DISCOVERY_FAILED_MESSAGES.map((text): [string] => [text]), [DISCOVERY_LEASE_LOST_MESSAGE], [DISCOVERY_INTERRUPTED_MESSAGE], [publicErrorMessage('aws_unavailable')],
  ])('the scan stopped or no Region was checked: %s', (text) => expect(isWholeScanFailure(text)).toBe(true));
  it.each([
    ['EC2: access_denied'], ['EC2: access_denied; S3: throttled'], [`EC2: access_denied; ${COST_NO_CHECK_COMPLETED_MESSAGE}`],
    ['EC2: AccessDenied: User is not authorized; and more; S3: x'], [`EC2: ${coded}`],
  ])('only steps failed: %s', (text) => expect(isWholeScanFailure(text)).toBe(false));
});
