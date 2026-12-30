/** assumeRemediationRole (platform-sts.ts): two steps, SourceIdentity, session policy, account proof. STS is faked. */
import { AssumeRoleCommand, GetCallerIdentityCommand, STSClient } from '@aws-sdk/client-sts';
import { assumeRemediationRole, isAssumeRoleError, isPlatformAwsCredentialsUnavailable, type RemediationRoleRequest } from '../../platform-sts';

const request: RemediationRoleRequest = {
  platformRoleArn: 'arn:aws:iam::111122223333:role/Platform', roleArn: 'arn:aws:iam::444455556666:role/DevControlRemediation', externalId: 'external-id',
  sourceIdentity: '00000000-0000-4000-8000-00000000000a', sessionPolicy: '{"p":1}', accountId: '444455556666',
};
const credentials = (n: string) => ({ Credentials: { AccessKeyId: n, SecretAccessKey: 's', SessionToken: 't' } });
let send: jest.SpyInstance;
let answers: Array<() => unknown>;
const active = jest.fn(async () => undefined);
const sent = () => send.mock.calls.map(([c]) => c);
const denied = () => { throw Object.assign(new Error('User: arn:aws:sts::444455556666:assumed-role/x is not authorized'), { name: 'AccessDenied' }); };

beforeEach(() => {
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  active.mockClear();
  answers = [() => credentials('PLATFORM'), () => credentials('CUSTOMER'), () => ({ Account: '444455556666' })];
  send = jest.spyOn(STSClient.prototype, 'send').mockImplementation((async () => answers.shift()?.()) as never);
});
afterEach(() => jest.restoreAllMocks());

it("DevControl's role, then the customer's with External ID, SourceIdentity and a session policy, 15 minutes, then the account is proved", async () => {
  await expect(assumeRemediationRole(request, { assertWorkspaceActive: active })).resolves.toMatchObject({ accessKeyId: 'CUSTOMER' });
  const [platform, customer, identity] = sent();
  expect(platform).toBeInstanceOf(AssumeRoleCommand);
  expect(platform.input).toEqual({ RoleArn: request.platformRoleArn, RoleSessionName: 'devcontrol-remediation', DurationSeconds: 900 });
  expect(customer.input).toEqual({
    RoleArn: request.roleArn, RoleSessionName: 'devcontrol-remediation', DurationSeconds: 900, ExternalId: 'external-id', SourceIdentity: request.sourceIdentity, Policy: request.sessionPolicy,
  });
  expect(identity).toBeInstanceOf(GetCallerIdentityCommand);
  expect(active).toHaveBeenCalledTimes(1);
});

it('a closed workspace: STS is not called', async () => {
  await expect(assumeRemediationRole(request, { assertWorkspaceActive: async () => { throw new Error('closed'); } })).rejects.toThrow('closed');
  expect(send).not.toHaveBeenCalled();
});

it("DevControl's own step refused: DevControl's failure, never the customer's", async () => {
  answers[0] = denied;
  const error = await assumeRemediationRole(request, { assertWorkspaceActive: active }).catch((e) => e);
  expect(isPlatformAwsCredentialsUnavailable(error)).toBe(true);
  expect(send).toHaveBeenCalledTimes(1);
});

it("the customer's role refusing is not marked as a failure of the workspace's connection", async () => {
  answers[1] = denied;
  const error = await assumeRemediationRole(request, { assertWorkspaceActive: active }).catch((e) => e);
  expect(error.name).toBe('AccessDenied');
  expect([isAssumeRoleError(error), isPlatformAwsCredentialsUnavailable(error)]).toEqual([false, false]);
});

it('a session in another account is refused', async () => {
  answers[2] = () => ({ Account: '999999999999' });
  await expect(assumeRemediationRole(request, { assertWorkspaceActive: active })).rejects.toMatchObject({ code: 'REMEDIATION_ACCOUNT_MISMATCH' });
});
