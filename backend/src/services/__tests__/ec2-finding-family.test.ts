/** C4b-on ON-6: the identity, the three reopen triggers and what may match, without a database (the lifecycle: c4b-on-6-identity.db.test.ts). */
import { ISSUE_EC2_AWS_IDLE, ISSUE_EC2_IDLE_INSTANCE, ISSUE_EC2_RIGHTSIZING } from '../../config/optimization-rules';
import { changeSince, fingerprintOf, judgeAgainstStored, storedFingerprint, withServerIdentity, type StoredEc2Finding } from '../ec2-finding-family';

const ACCOUNT = '111122223333';
const AT = '2026-12-28T12:00:00.000Z';
const metadata = (type: string | null, recommends: string | null, saving = 40) => ({
  instance_type: type, c4b_server_identity: { aws_account_id: ACCOUNT },
  ec2_rightsizing: { evaluated_at: AT, aws_evidence: { finding: 'placeholder' }, ...(recommends ? { aws_recommendation: { recommended_instance_type: recommends } } : {}), aws_compute_optimizer_estimate: { saving } },
});
const finding = (issue: string, type: string | null = 'm5.xlarge', recommends: string | null = null, saving = 40) =>
  withServerIdentity({ issue, resourceId: 'i-1', metadata: metadata(type, recommends, saving) as Record<string, any> }, 'us-east-1');
const row = (found: { issue: string; metadata?: unknown }, overrides: Partial<StoredEc2Finding> = {}): StoredEc2Finding =>
  ({ id: 'row', issue: found.issue, status: 'DISMISSED', createdAt: new Date('2026-12-01T00:00:00.000Z'), metadata: found.metadata, ...overrides });

it('the identity is account, region and instance, with the fingerprint; a finding without an account gets none', () => {
  expect(finding(ISSUE_EC2_RIGHTSIZING, 'm5.xlarge', 'm5.large').metadata!.c4b_server_identity).toEqual({
    aws_account_id: ACCOUNT, identity: `EC2|${ACCOUNT}|us-east-1|i-1`,
    fingerprint: { category: 'over_provisioned', instance_type: 'm5.xlarge', recommended_type: 'm5.large', evidence_hash: expect.stringMatching(/^[0-9a-f]{64}$/) },
  });
  const plain = { issue: ISSUE_EC2_IDLE_INSTANCE, resourceId: 'i-1', metadata: { instance_type: 'm5.xlarge' } };
  expect(withServerIdentity(plain, 'us-east-1')).toBe(plain);
});

it.each([
  ['nothing', [ISSUE_EC2_RIGHTSIZING, 'm5.xlarge', 'm5.large'], [ISSUE_EC2_RIGHTSIZING, 'm5.xlarge', 'm5.large'], null],
  ['only the form of an idle finding', [ISSUE_EC2_IDLE_INSTANCE, 'm5.xlarge', null], [ISSUE_EC2_AWS_IDLE, 'm5.xlarge', null], null],
  ['the category, before anything else', [ISSUE_EC2_RIGHTSIZING, 'm5.xlarge', 'm5.large'], [ISSUE_EC2_AWS_IDLE, 'm5.large', null], { kind: 'category', from: 'over_provisioned' }],
  ['the instance type, before the recommendation', [ISSUE_EC2_RIGHTSIZING, 'm5.xlarge', 'm5.large'], [ISSUE_EC2_RIGHTSIZING, 'm5.large', 'm5.medium'], { kind: 'instance_type', from: 'm5.xlarge' }],
  ['the recommended type', [ISSUE_EC2_RIGHTSIZING, 'm5.xlarge', 'm5.large'], [ISSUE_EC2_RIGHTSIZING, 'm5.xlarge', 'm6i.large'], { kind: 'recommended_type', from: 'm5.large' }],
  ['a type that is not known on one side', [ISSUE_EC2_AWS_IDLE, null, null], [ISSUE_EC2_AWS_IDLE, 'm5.xlarge', null], null],
] as Array<[string, [string, string | null, string | null], [string, string | null, string | null], unknown]>)('what changed: %s', (_name, was, now, change) => {
  const of = ([issue, type, recommends]: [string, string | null, string | null]) => fingerprintOf(issue, metadata(type, recommends));
  expect(changeSince(of(was), of(now))).toEqual(change);
});

it('a different saving is a different evidence hash and no change', () => {
  const [was, now] = [40, 90].map((saving) => fingerprintOf(ISSUE_EC2_RIGHTSIZING, metadata('m5.xlarge', 'm5.large', saving)));
  expect(was.evidence_hash).not.toBe(now.evidence_hash);
  expect(changeSince(was, now)).toBeNull();
});

it.each([
  ['none', undefined], ['no account', { identity: 'x', fingerprint: { category: 'idle' } }], ['an account that is none', { aws_account_id: 'x', fingerprint: { category: 'idle' } }],
  ['no fingerprint', { aws_account_id: ACCOUNT }], ['an unknown category', { aws_account_id: ACCOUNT, fingerprint: { category: 'x' } }],
])('a stored identity with %s matches nothing', (_name, identity) => {
  const stored = { ...metadata('m5.xlarge', null), c4b_server_identity: identity };
  expect(storedFingerprint(stored)).toBeNull();
  const verdict = judgeAgainstStored(finding(ISSUE_EC2_AWS_IDLE), [row({ issue: ISSUE_EC2_AWS_IDLE, metadata: stored })]);
  expect(verdict).toMatchObject({ kind: 'show', ended: [], metadata: { ec2_rightsizing: { first_found_at: AT } } });
});

it('an "Idle Instance" decision that stores no account answers the same form only', () => {
  const plain = row({ issue: ISSUE_EC2_IDLE_INSTANCE, metadata: { instance_type: 'm7i.large' } });
  expect(judgeAgainstStored(finding(ISSUE_EC2_IDLE_INSTANCE), [plain])).toMatchObject({ kind: 'hidden', status: 'DISMISSED', issue: ISSUE_EC2_IDLE_INSTANCE });
  expect(judgeAgainstStored(finding(ISSUE_EC2_AWS_IDLE), [plain])).toMatchObject({ kind: 'show', ended: [] });
});

it('the newest decision is the one in force; a trigger ends every open one', () => {
  const now = finding(ISSUE_EC2_RIGHTSIZING, 'm5.xlarge', 'm6i.large');
  const older = row(now, { id: 'older' });
  const newest = row(finding(ISSUE_EC2_RIGHTSIZING, 'm5.xlarge', 'm5.large'), { id: 'newest' });
  expect(judgeAgainstStored(now, [newest, older])).toMatchObject({ kind: 'show', ended: ['newest', 'older'], metadata: { ec2_rightsizing: { reopened: { kind: 'recommended_type', from: 'm5.large', at: AT } } } });
  expect(judgeAgainstStored(now, [older, newest]).kind).toBe('hidden');
});
