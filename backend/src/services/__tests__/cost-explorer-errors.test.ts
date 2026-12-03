/**
 * classifyCostExplorerError (Cost Explorer not-ready fix, ce-not-ready-stage-a.md §4; founder
 * rulings F1, F3): the unit table. No AWS call. Fixtures use the documentation account
 * 111122223333 only.
 *
 * F1 fail-safe: a denial without AWS's exact "User not enabled for cost explorer access"
 * phrase (case-insensitive) is `denied`, exactly as today, whatever else the message says
 * and whatever its HTTP status or code.
 */
import {
  BillingViewHealthStatusException,
  CostExplorerServiceException,
  DataUnavailableException,
  LimitExceededException,
} from '@aws-sdk/client-cost-explorer';
import {
  COST_EXPLORER_NOT_READY_REASON,
  NOT_ENABLED_PHRASE,
  classifyCostExplorerError,
  isCostExplorerNotReady,
  type CostExplorerRead,
} from '../cost-explorer-errors';

const NOT_ENABLED_MESSAGE = 'User not enabled for cost explorer access';
const PRINCIPAL = 'arn:aws:sts::111122223333:assumed-role/DevControlRole/devcontrol-validation';
const IAM_DENIAL = `User: ${PRINCIPAL} is not authorized to perform: ce:GetCostAndUsage on resource: arn:aws:ce:us-east-1:111122223333:/GetCostAndUsage because no identity-based policy allows the ce:GetCostAndUsage action`;
const SCP_DENIAL = `User: ${PRINCIPAL} is not authorized to perform: ce:GetCostAndUsage on resource: arn:aws:ce:us-east-1:111122223333:/GetCostAndUsage with an explicit deny in a service control policy`;
const BOUNDARY_DENIAL = `User: ${PRINCIPAL} is not authorized to perform: ce:GetCostAndUsage on resource: arn:aws:ce:us-east-1:111122223333:/GetCostAndUsage because no permissions boundary allows the ce:GetCostAndUsage action`;

/** The repo's plain fixture pattern: Object.assign(new Error(msg), { name, $metadata }). */
function plain(name: string, message: string, status?: number): Error {
  return Object.assign(new Error(message), { name, ...(status ? { $metadata: { httpStatusCode: status } } : {}) });
}

/** AccessDeniedException is not modelled by the Cost Explorer client: the SDK's own service exception with that name. */
function sdkAccessDenied(message: string, status = 400): CostExplorerServiceException {
  return new CostExplorerServiceException({ name: 'AccessDeniedException', $fault: 'client', message, $metadata: { httpStatusCode: status } });
}

const READS: CostExplorerRead[] = ['connect_check', 'month_to_date', 'cost_range'];

describe('classifyCostExplorerError', () => {
  it('the phrase constant is the exact phrase, lower case', () => {
    expect(NOT_ENABLED_PHRASE).toBe(NOT_ENABLED_MESSAGE.toLowerCase());
  });

  describe('1. not_enabled: AccessDeniedException with "User not enabled for cost explorer access"', () => {
    it.each([
      ['plain, 400', plain('AccessDeniedException', NOT_ENABLED_MESSAGE, 400)],
      ['plain, 403', plain('AccessDeniedException', NOT_ENABLED_MESSAGE, 403)],
      ['the SDK service exception, 400', sdkAccessDenied(NOT_ENABLED_MESSAGE, 400)],
      ['the SDK service exception, 403', sdkAccessDenied(NOT_ENABLED_MESSAGE, 403)],
      ['upper case', plain('AccessDeniedException', NOT_ENABLED_MESSAGE.toUpperCase(), 400)],
      ['mixed case', plain('AccessDeniedException', 'user Not Enabled for Cost Explorer Access', 400)],
      ['inside a longer message', plain('AccessDeniedException', `${NOT_ENABLED_MESSAGE}.`, 400)],
      ['by Code', Object.assign(new Error(NOT_ENABLED_MESSAGE), { name: 'Error', Code: 'AccessDeniedException' })],
      ['by code', Object.assign(new Error(NOT_ENABLED_MESSAGE), { name: 'Error', code: 'AccessDeniedException' })],
      ['AccessDenied', plain('AccessDenied', NOT_ENABLED_MESSAGE, 403)],
      ['a 5xx status does not make it transient', plain('AccessDeniedException', NOT_ENABLED_MESSAGE, 503)],
    ])('%s', (_label, error) => {
      for (const read of READS) expect(classifyCostExplorerError(error, read)).toBe('not_enabled');
    });
  });

  describe('2. denied: a real IAM, SCP or permissions boundary denial', () => {
    it.each([
      ['no identity-based policy allows', plain('AccessDeniedException', IAM_DENIAL, 403)],
      ['explicit deny in a service control policy', plain('AccessDeniedException', SCP_DENIAL, 403)],
      ['permissions boundary', plain('AccessDeniedException', BOUNDARY_DENIAL, 403)],
      ['the SDK service exception, SCP', sdkAccessDenied(SCP_DENIAL, 400)],
      ['UnauthorizedOperation', plain('UnauthorizedOperation', IAM_DENIAL, 403)],
      ['by Code', Object.assign(new Error(IAM_DENIAL), { name: 'Error', Code: 'AccessDenied' })],
    ])('%s', (_label, error) => {
      for (const read of READS) expect(classifyCostExplorerError(error, read)).toBe('denied');
    });
  });

  describe('3. the fail-safe (F1): any other text on a denial is denied, as today', () => {
    it.each([
      ['an empty message', plain('AccessDeniedException', '', 400)],
      ['no message at all', Object.assign(Object.create(Error.prototype), { name: 'AccessDeniedException' })],
      ['a non-string message', { name: 'AccessDeniedException', message: 42 }],
      ['reworded: "Cost Explorer is disabled"', plain('AccessDeniedException', 'Cost Explorer is disabled', 400)],
      ['part of the phrase only', plain('AccessDeniedException', 'not enabled for cost explorer', 400)],
      ['the phrase with other spacing', plain('AccessDeniedException', 'User not enabled for  cost explorer access', 400)],
      ['the phrase in another field than the message', { name: 'AccessDeniedException', message: '', detail: NOT_ENABLED_MESSAGE }],
      ['a denial at a 5xx status', plain('AccessDeniedException', IAM_DENIAL, 503)],
      ['a denial whose code is a network code', Object.assign(plain('AccessDeniedException', IAM_DENIAL), { code: 'ETIMEDOUT' })],
    ])('%s', (_label, error) => {
      for (const read of READS) expect(classifyCostExplorerError(error, read)).toBe('denied');
    });

    it('the phrase on an error that is not a denial is never not_enabled', () => {
      expect(classifyCostExplorerError(plain('ValidationException', NOT_ENABLED_MESSAGE, 400), 'connect_check')).toBe('other');
      expect(classifyCostExplorerError(plain('ThrottlingException', NOT_ENABLED_MESSAGE, 400), 'connect_check')).toBe('transient');
    });
  });

  describe('4. data_not_ready: DataUnavailableException, BillingViewHealthStatusException (F3 scope)', () => {
    const sdkData = new DataUnavailableException({ $metadata: { httpStatusCode: 400 }, message: 'The requested data is unavailable.' });
    const sdkHealth = new BillingViewHealthStatusException({ $metadata: { httpStatusCode: 400 }, message: 'The billing view status must be HEALTHY to perform this action.' });
    it.each([
      ['DataUnavailableException (SDK class)', sdkData],
      ['BillingViewHealthStatusException (SDK class)', sdkHealth],
      ['DataUnavailableException (plain)', plain('DataUnavailableException', 'placeholder', 400)],
      ['by Code', Object.assign(new Error('x'), { name: 'Error', Code: 'DataUnavailableException' })],
    ])('%s: data_not_ready on the connect check and the month to date', (_label, error) => {
      expect(classifyCostExplorerError(error, 'connect_check')).toBe('data_not_ready');
      expect(classifyCostExplorerError(error, 'month_to_date')).toBe('data_not_ready');
    });
    it.each([['DataUnavailableException', sdkData], ['BillingViewHealthStatusException', sdkHealth]])(
      '%s on a longer-range cost read keeps today\'s handling: other',
      (_label, error) => {
        expect(classifyCostExplorerError(error, 'cost_range')).toBe('other');
      }
    );
  });

  describe('5. transient: throttling, 5xx, timeouts, aborts, network errors', () => {
    it.each([
      ['ThrottlingException', plain('ThrottlingException', 'Rate exceeded', 400)],
      ['LimitExceededException (SDK class)', new LimitExceededException({ $metadata: { httpStatusCode: 400 }, message: 'You made too many calls' })],
      ['TooManyRequestsException', plain('TooManyRequestsException', 'x', 429)],
      ['ServiceUnavailable', plain('ServiceUnavailable', 'x', 503)],
      ['InternalFailure', plain('InternalFailure', 'x', 500)],
      ['an unknown name at 500', plain('SomethingElse', 'x', 500)],
      ['an unknown name at 503', plain('SomethingElse', 'x', 503)],
      ['RequestTimeoutException', plain('RequestTimeoutException', 'x', 408)],
      ['TimeoutError (the probe\'s own timeout)', plain('TimeoutError', 'permission check exceeded 5000 ms')],
      ['AbortError', plain('AbortError', 'This operation was aborted')],
      ['ECONNRESET', Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' })],
      ['ETIMEDOUT', Object.assign(new Error('x'), { code: 'ETIMEDOUT' })],
      ['EAI_AGAIN', Object.assign(new Error('x'), { code: 'EAI_AGAIN' })],
    ])('%s', (_label, error) => {
      for (const read of READS) expect(classifyCostExplorerError(error, read)).toBe('transient');
    });
  });

  describe('6. other: anything else (today\'s not_verified)', () => {
    it.each([
      ['UnrecognizedClientException', plain('UnrecognizedClientException', 'The security token included in the request is invalid', 400)],
      ['ValidationException', plain('ValidationException', 'x', 400)],
      ['an unknown name', plain('SomethingElse', 'x', 400)],
      ['a 403 with another name', plain('Forbidden', 'x', 403)],
      ['null', null],
      ['undefined', undefined],
      ['a string', 'AccessDeniedException'],
      ['a number', 403],
      ['{}', {}],
    ])('%s', (_label, error) => {
      for (const read of READS) expect(classifyCostExplorerError(error, read)).toBe('other');
    });
  });

  describe('7. the message is read in memory only', () => {
    it('never logs, and returns only the kind (no AWS text, ARN or account ID)', () => {
      const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => jest.spyOn(console, m).mockImplementation(() => {}));
      try {
        const results = [
          plain('AccessDeniedException', NOT_ENABLED_MESSAGE, 400),
          plain('AccessDeniedException', SCP_DENIAL, 403),
          sdkAccessDenied(BOUNDARY_DENIAL),
          plain('DataUnavailableException', 'The requested data is unavailable.', 400),
          plain('ThrottlingException', 'Rate exceeded', 400),
        ].map((error) => classifyCostExplorerError(error, 'connect_check'));
        expect(results).toEqual(['not_enabled', 'denied', 'denied', 'data_not_ready', 'transient']);
        for (const result of results) {
          expect(JSON.stringify(result)).not.toMatch(/111122223333|arn:|not authorized|not enabled for/i);
        }
        for (const spy of spies) expect(spy).not.toHaveBeenCalled();
      } finally {
        for (const spy of spies) spy.mockRestore();
      }
    });
  });

  it('isCostExplorerNotReady: not_enabled and data_not_ready only (F2: one state)', () => {
    expect(['not_enabled', 'data_not_ready', 'denied', 'transient', 'other'].map((k) => isCostExplorerNotReady(k as never))).toEqual([true, true, false, false, false]);
    expect(COST_EXPLORER_NOT_READY_REASON).toBe("AWS Cost Explorer isn't enabled or its data isn't ready yet");
  });
});
