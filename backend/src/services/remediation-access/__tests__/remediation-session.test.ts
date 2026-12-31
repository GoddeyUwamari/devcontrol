/** assumeRemediationRole (platform-sts.ts): two steps, SourceIdentity, session policy, account proof. STS is faked. */
import { AssumeRoleCommand, GetCallerIdentityCommand, STSClient } from '@aws-sdk/client-sts';
import { assumeRemediationRole, isAssumeRoleError, isPlatformAwsCredentialsUnavailable, type RemediationRoleRequest, type StoredRemediationRole } from '../../platform-sts';

const request: RemediationRoleRequest = {
  platformRoleArn: 'arn:aws:iam::111122223333:role/Platform', roleArn: 'arn:aws:iam::444455556666:role/DevControlRemediation', externalId: 'external-id',
  sourceIdentity: '00000000-0000-4000-8000-00000000000a', sessionPolicy: '{"p":1}', accountId: '444455556666',
};
const credentials = (n: string) => ({ Credentials: { AccessKeyId: n, SecretAccessKey: 's', SessionToken: 't' } });
let send: jest.SpyInstance;
let answers: Array<() => unknown>;
const active = jest.fn(async () => undefined);
const { platformRoleArn, roleArn, externalId, accountId } = request;
const storedRole = jest.fn(async (_sourceIdentity: string): Promise<StoredRemediationRole | null> => ({ platformRoleArn, roleArn, externalId, accountId }));
const options = { assertWorkspaceActive: active, storedRole };
const sent = () => send.mock.calls.map(([c]) => c);
const denied = () => { throw Object.assign(new Error('User: arn:aws:sts::444455556666:assumed-role/x is not authorized'), { name: 'AccessDenied' }); };

beforeEach(() => {
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  active.mockClear();
  storedRole.mockClear();
  answers = [() => credentials('PLATFORM'), () => credentials('CUSTOMER'), () => ({ Account: '444455556666' })];
  send = jest.spyOn(STSClient.prototype, 'send').mockImplementation((async () => answers.shift()?.()) as never);
});
afterEach(() => jest.restoreAllMocks());

it("DevControl's role, then the customer's with External ID, SourceIdentity and a session policy, 15 minutes, then the account is proved", async () => {
  await expect(assumeRemediationRole(request, options)).resolves.toMatchObject({ accessKeyId: 'CUSTOMER' });
  const [platform, customer, identity] = sent();
  expect(platform).toBeInstanceOf(AssumeRoleCommand);
  expect(platform.input).toEqual({ RoleArn: request.platformRoleArn, RoleSessionName: 'devcontrol-remediation', DurationSeconds: 900 });
  expect(customer.input).toEqual({
    RoleArn: request.roleArn, RoleSessionName: 'devcontrol-remediation', DurationSeconds: 900, ExternalId: 'external-id', SourceIdentity: request.sourceIdentity, Policy: request.sessionPolicy,
  });
  expect(identity).toBeInstanceOf(GetCallerIdentityCommand);
  expect(active).toHaveBeenCalledTimes(1);
  expect(storedRole.mock.calls).toEqual([[request.sourceIdentity]]);
});

it('a closed workspace: STS is not called', async () => {
  await expect(assumeRemediationRole(request, { ...options, assertWorkspaceActive: async () => { throw new Error('closed'); } })).rejects.toThrow('closed');
  expect(send).not.toHaveBeenCalled();
});

it("DevControl's own step refused: DevControl's failure, never the customer's", async () => {
  answers[0] = denied;
  const error = await assumeRemediationRole(request, options).catch((e) => e);
  expect(isPlatformAwsCredentialsUnavailable(error)).toBe(true);
  expect(send).toHaveBeenCalledTimes(1);
});

it("the customer's role refusing is not marked as a failure of the workspace's connection", async () => {
  answers[1] = denied;
  const error = await assumeRemediationRole(request, options).catch((e) => e);
  expect(error.name).toBe('AccessDenied');
  expect([isAssumeRoleError(error), isPlatformAwsCredentialsUnavailable(error)]).toEqual([false, false]);
});

it('a session in another account is refused', async () => {
  answers[2] = () => ({ Account: '999999999999' });
  await expect(assumeRemediationRole(request, options)).rejects.toMatchObject({ code: 'REMEDIATION_ACCOUNT_MISMATCH' });
});

it.each<[string, Partial<RemediationRoleRequest>]>([
  ['another role in the same account', { roleArn: 'arn:aws:iam::444455556666:role/DevControlRole' }],
  ['the same role name in another account', { roleArn: 'arn:aws:iam::123456789012:role/DevControlRemediation' }],
  ['another account, role and all', { roleArn: 'arn:aws:iam::123456789012:role/DevControlRemediation', accountId: '123456789012' }],
  ['another External ID', { externalId: 'another-external-id' }],
  ["another role than DevControl's own remediation role first", { platformRoleArn: 'arn:aws:iam::111122223333:role/Another' }],
])('%s than the stored one: refused, STS is not called (K-1)', async (_label, change) => {
  const error = await assumeRemediationRole({ ...request, ...change }, options).catch((e) => e);
  expect(error.code).toBe('REMEDIATION_ROLE_NOT_STORED');
  expect(error.message).not.toMatch(/arn:|\d{12}|external-id/);
  expect(send).not.toHaveBeenCalled();
});

it('no role stored: refused, STS is not called (K-1)', async () => {
  storedRole.mockResolvedValueOnce(null);
  await expect(assumeRemediationRole(request, options)).rejects.toMatchObject({ code: 'REMEDIATION_ROLE_NOT_STORED' });
  expect(send).not.toHaveBeenCalled();
});
