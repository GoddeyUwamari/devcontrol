/** PR-P2b: two places that use the AWS connection and have no route test of their own for it. No database, no AWS. */
import type { Pool } from 'pg';
import { NOT_BROKEN, assumeRoleFailure, brokenConnectionError, noAccountError } from '../../__tests__/helpers/aws-connection-errors';
import { AwsConnectionIncompleteError, classifyAwsFailure } from '../aws-connection-failure';
import * as platformSts from '../platform-sts';
import { RemediationService } from '../remediation.service';
import { ReportGeneratorService } from '../report-generator.service';

beforeEach(() => { jest.spyOn(console, 'error').mockImplementation(() => undefined); });
afterEach(() => jest.restoreAllMocks());

describe('the Cost Summary report says why billed spend is missing', () => {
  const reasonFor = async (error: Error): Promise<unknown> => {
    const service = new ReportGeneratorService({} as Pool, () => Promise.reject(error));
    return (service as unknown as { billedSpendHeadline(org: string): Promise<unknown> }).billedSpendHeadline('org');
  };

  it('no account', async () => {
    expect(await reasonFor(noAccountError())).toEqual({ state: 'unavailable', reason: 'no connected AWS account' });
  });
  it.each([['the role is refused', brokenConnectionError()], ['no External ID is stored', new AwsConnectionIncompleteError('org')]])(
    'a broken connection (%s): T14', async (_label, error) => {
      expect(await reasonFor(error)).toEqual({ state: 'unavailable', reason: "DevControl couldn't use its role in your AWS account" });
    });
  it.each(NOT_BROKEN)('%s: a failed request, never about the connection', async (_label, _code, fields) => {
    expect(await reasonFor(assumeRoleFailure(fields))).toEqual({ state: 'unavailable', reason: 'the AWS Cost Explorer request failed' });
  });
});

describe('remediation credentials', () => {
  it('a connection with no External ID is broken, not missing, and AWS is not asked', async () => {
    const assume = jest.spyOn(platformSts, 'assumeRoleAsPlatform');
    const service = new RemediationService({} as Pool) as unknown as {
      assertExecutionGate(): void;
      getAWSCredentials(workflow: object, operation: string, account: object): Promise<unknown>;
    };
    // The gate refuses every workflow today, so the check behind it is reached only here.
    jest.spyOn(service, 'assertExecutionGate').mockImplementation(() => undefined);
    const error = await service
      .getAWSCredentials({ organization_id: 'org' }, 'test', { role_arn: 'arn:aws:iam::123456789012:role/DevControlRole', external_id: null })
      .then(() => null, (e: unknown) => e);
    expect(error).toBeInstanceOf(AwsConnectionIncompleteError);
    expect(classifyAwsFailure(error).class).toBe('connection_broken');
    expect(assume).not.toHaveBeenCalled();
  });
});
