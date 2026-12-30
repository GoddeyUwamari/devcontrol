/** The exact role check (Q7) and the narrow session policies (D-10). AWS is faked. */
import { PlatformAwsCredentialsUnavailableError, RemediationAccountMismatchError } from '../../platform-sts';
import { CHECK_SESSION_POLICY, snapshotSessionPolicy, stopSessionPolicy } from '../contract';
import { checkRole, type RoleTarget } from '../role-check';
import { installedRole, PLATFORM_ROLE_ARN } from './fake-role';

const ACCOUNT = '444455556666';
const EXTERNAL_ID = 'abcdefghijklmnopqrstuvwxyz012345';
const target: RoleTarget = { recordId: '00000000-0000-4000-8000-00000000000a', accountId: ACCOUNT, roleName: 'DevControlRemediation', externalId: EXTERNAL_ID, platformRoleArn: PLATFORM_ROLE_ARN };
const iamOf = (role: Record<string, any>, fail: Record<string, string> = {}) => ({
  send: async (command: object) => {
    const name = command.constructor.name;
    if (fail[name]) throw Object.assign(new Error('AWS text'), { name: fail[name] });
    return role[name];
  },
}) as never;
const session = { accessKeyId: 'x', secretAccessKey: 'y', sessionToken: 'z' };
const ok = jest.fn(async () => session);
const check = (role: Record<string, any>, fail?: Record<string, string>, assume: any = ok) => checkRole(iamOf(role, fail), assume, target);

beforeEach(() => { ok.mockClear(); jest.spyOn(console, 'error').mockImplementation(() => undefined); });
afterEach(() => jest.restoreAllMocks());

it("ready: the template's role, proved by a session that can do nothing", async () => {
  expect(await check(installedRole(ACCOUNT, EXTERNAL_ID))).toEqual({ status: 'ready', code: null });
  expect(ok).toHaveBeenCalledWith({ platformRoleArn: PLATFORM_ROLE_ARN, roleArn: `arn:aws:iam::${ACCOUNT}:role/DevControlRemediation`, externalId: EXTERNAL_ID, sourceIdentity: target.recordId, sessionPolicy: CHECK_SESSION_POLICY, accountId: ACCOUNT });
  expect(JSON.parse(CHECK_SESSION_POLICY).Statement).toEqual([{ Effect: 'Deny', Action: '*', Resource: '*' }]);
});

it('statement order, key order, Sids and one-element lists do not matter; a permissions boundary is only noted', async () => {
  const role = installedRole(ACCOUNT, EXTERNAL_ID, { policy: (d) => { d.Statement.reverse(); d.Statement[0].Sid = 'Renamed'; d.Statement[0].Resource = [d.Statement[0].Resource]; } });
  role.GetRoleCommand.Role.PermissionsBoundary = { PermissionsBoundaryArn: 'arn:aws:iam::aws:policy/x' };
  expect(await check(role)).toEqual({ status: 'ready', code: 'permissions_boundary' });
});

const allow = (Action: string) => (d: any) => { d.Statement.push({ Effect: 'Allow', Action, Resource: '*' }); };
it.each<[string, Parameters<typeof installedRole>[2]]>([
  ['another account trusted too', { trust: (d) => { d.Statement[0].Principal.AWS = [PLATFORM_ROLE_ARN, 'arn:aws:iam::999999999999:root']; } }],
  ['a whole account trusted', { trust: (d) => { d.Statement[0].Principal.AWS = 'arn:aws:iam::111122223333:root'; } }],
  ['the External ID dropped', { trust: (d) => { delete d.Statement[0].Condition.StringEquals; } }],
  ['another External ID', { trust: (d) => { d.Statement[0].Condition.StringEquals['sts:ExternalId'] = 'other'; } }],
  ['the SourceIdentity requirement dropped', { trust: (d) => { delete d.Statement[0].Condition.Null; } }],
  ['a second trust statement', { trust: (d) => { d.Statement.push({ Effect: 'Allow', Principal: '*', Action: 'sts:AssumeRole' }); } }],
])('trust_mismatch: %s', async (_label, change) => {
  expect(await check(installedRole(ACCOUNT, EXTERNAL_ID, change))).toMatchObject({ status: 'trust_mismatch' });
  expect(ok).not.toHaveBeenCalled();
});

it.each<[string, Parameters<typeof installedRole>[2]]>([
  ['ec2:StartInstances added', { policy: allow('ec2:StartInstances') }],
  ['the protect Deny removed', { policy: (d) => { d.Statement = d.Statement.filter((s: any) => s.Sid !== 'NeverStopProtected'); } }],
  ['the deny-all-else removed', { policy: (d) => { d.Statement = d.Statement.filter((s: any) => s.Sid !== 'NothingElse'); } }],
  ['another policy version', { policy: (d) => { d.Version = '2008-10-17'; } }],
  ['an unknown key', { policy: (d) => { d.Statement[0].NotPrincipal = '*'; } }],
])('policy_differs: %s', async (_label, change) => {
  expect(await check(installedRole(ACCOUNT, EXTERNAL_ID, change))).toEqual({ status: 'policy_differs', code: 'policy_document_differs' });
});

it('policy_differs: AdministratorAccess attached, a second inline policy, a truncated list', async () => {
  const base = installedRole(ACCOUNT, EXTERNAL_ID);
  expect(await check({ ...base, ListAttachedRolePoliciesCommand: { AttachedPolicies: [{ PolicyName: 'AdministratorAccess' }] } })).toMatchObject({ status: 'policy_differs', code: 'other_policies_attached' });
  expect(await check({ ...base, ListRolePoliciesCommand: { PolicyNames: ['DevControlRemediationV1', 'Extra'] } })).toMatchObject({ status: 'policy_differs', code: 'inline_policies_differ' });
  expect(await check({ ...base, ListRolePoliciesCommand: { PolicyNames: ['DevControlRemediationV1'], IsTruncated: true } })).toMatchObject({ status: 'policy_differs' });
});

it.each(['GetRoleCommand', 'ListAttachedRolePoliciesCommand', 'ListRolePoliciesCommand', 'GetRolePolicyCommand'])('unreadable is never a match: %s denied', async (name) => {
  expect(await check(installedRole(ACCOUNT, EXTERNAL_ID), { [name]: 'AccessDenied' })).toEqual({ status: 'policy_unreadable', code: 'role_unreadable' });
  expect(await check({ ...installedRole(ACCOUNT, EXTERNAL_ID), [name]: {} })).not.toMatchObject({ status: 'ready' });
});

it('missing role, role of another account, refused session, wrong account, DevControl\'s own failure: each its own status', async () => {
  const role = installedRole(ACCOUNT, EXTERNAL_ID);
  const failing = (error: Error) => async () => { throw error; };
  expect(await check(role, { GetRoleCommand: 'NoSuchEntityException' })).toEqual({ status: 'assume_denied', code: 'role_not_found' });
  expect(await check(installedRole('999999999999', EXTERNAL_ID))).toMatchObject({ status: 'account_mismatch' });
  expect(await check(role, {}, failing(Object.assign(new Error('x'), { name: 'AccessDenied' })))).toEqual({ status: 'assume_denied', code: 'access_denied' });
  expect(await check(role, {}, failing(new RemediationAccountMismatchError()))).toMatchObject({ status: 'account_mismatch' });
  expect(await check(role, {}, failing(new PlatformAwsCredentialsUnavailableError(new Error('x'))))).toMatchObject({ status: 'platform_unavailable' });
});

it('each session is narrowed to one volume or one instance', () => {
  expect(JSON.parse(stopSessionPolicy({ region: 'us-east-1', accountId: ACCOUNT, instanceId: 'i-1' })).Statement)
    .toEqual([{ Effect: 'Allow', Action: 'ec2:StopInstances', Resource: `arn:aws:ec2:us-east-1:${ACCOUNT}:instance/i-1` }]);
  const snapshot = JSON.parse(snapshotSessionPolicy({ region: 'us-east-1', accountId: ACCOUNT, volumeId: 'vol-1' })).Statement;
  expect(snapshot.flatMap((s: any) => s.Action).sort()).toEqual(['ec2:CreateSnapshot', 'ec2:CreateTags']);
  expect(snapshot[0].Resource).toEqual([`arn:aws:ec2:us-east-1:${ACCOUNT}:volume/vol-1`, 'arn:aws:ec2:us-east-1::snapshot/*']);
});
