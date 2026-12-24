/** C4b-on ON-2: the public cost finding mapper and the visibility helpers, pure cases (no database). */
import { ISSUE_EC2_AWS_IDLE, ISSUE_EC2_IDLE_INSTANCE, ISSUE_EC2_RIGHTSIZING } from '../../config/optimization-rules';
import { DETECTOR_METADATA_KEYS } from '../../config/cost-finding-metadata';
import * as accounts from '../../repositories/aws-accounts.repository';
import * as factory from '../aws-client-factory.service';
import { isVisibleCostIssue, visibleCostFindingSql, visibleRunChecks } from '../cost-finding-visibility';
import { NO_AWS_EVIDENCE, publicCostMetadata, toPublicCostFinding, toPublicCostFindings, type CostFindingAudience } from '../public-cost-finding';

const A = '111122223333';
const B = '444455556666';
const ORG = '00000000-0000-4000-8000-000000000001';
const metadataFrom = (account: unknown) => ({
  rule_version: 2,
  aws_idle_estimate: { monthly: { currency: 'USD', value: 10 } },
  c4b_server_identity: { aws_account_id: account, identity: `EC2|${String(account)}|us-east-1|i-1` },
  savings_basis: 'aws_estimate',
  aws_rightsizing_signal: { recommended_instance_type: 't3.small' },
  f1_default: { potential_savings: 50 },
  devcontrol_low_activity: { kind: 'low_activity' },
});
const served = (metadata: unknown, audience: CostFindingAudience) => Object.keys(publicCostMetadata(metadata, audience) as object);
const PLAIN = ['rule_version', 'savings_basis', 'devcontrol_low_activity'];
const WITH_AWS = ['rule_version', 'aws_idle_estimate', 'savings_basis', 'aws_rightsizing_signal', 'devcontrol_low_activity'];

afterEach(() => jest.restoreAllMocks());

describe('publicCostMetadata', () => {
  it.each([
    ['entitled, same account', { rightsizingVisible: true, connectedAwsAccountId: A }, A, WITH_AWS],
    ['entitled, another account', { rightsizingVisible: true, connectedAwsAccountId: B }, A, PLAIN],
    ['entitled, not connected', { rightsizingVisible: true, connectedAwsAccountId: null }, A, PLAIN],
    ['not entitled, same account', { rightsizingVisible: false, connectedAwsAccountId: A }, A, PLAIN],
    ['no stored account, not connected', { rightsizingVisible: true, connectedAwsAccountId: null }, null, PLAIN],
    ['a malformed stored account', { rightsizingVisible: true, connectedAwsAccountId: A }, 111122223333, PLAIN],
    ['an empty stored account', { rightsizingVisible: true, connectedAwsAccountId: A }, '', PLAIN],
  ])('%s', (_name, audience, stored, keys) => {
    expect(served(metadataFrom(stored), audience)).toEqual(keys);
  });

  it.each([
    ['the same account', { rightsizingVisible: true, connectedAwsAccountId: A }, A, true],
    ['another account', { rightsizingVisible: true, connectedAwsAccountId: B }, A, false],
    ['no stored account', { rightsizingVisible: true, connectedAwsAccountId: A }, undefined, false],
    ['not connected', { rightsizingVisible: true, connectedAwsAccountId: null }, A, false],
    ['not entitled', NO_AWS_EVIDENCE, A, false],
  ])('AWS\'s figures inside ec2_rightsizing, %s: the rest of it is always served, in order', (_name, audience, stored, figures) => {
    const estimate = { aws_compute_optimizer_estimate: { on_demand_monthly: { currency: 'USD', value: 58 } } };
    const metadata = { ec2_rightsizing: { source: 'x', ...estimate, disclosure: 'y' }, savings_basis: 'aws_estimate', c4b_server_identity: { aws_account_id: stored } };
    const before = JSON.stringify(metadata);
    expect(JSON.stringify(publicCostMetadata(metadata, audience)))
      .toBe(JSON.stringify({ ec2_rightsizing: { source: 'x', ...(figures ? estimate : {}), disclosure: 'y' }, savings_basis: 'aws_estimate' }));
    expect(JSON.stringify(metadata)).toBe(before);
  });

  it('drops any key nobody listed, and never changes its input', () => {
    const metadata = { savings_basis: 'x', something_new: { aws_account_id: A }, constructor: 1 };
    const before = JSON.stringify(metadata);
    expect(served(metadata, { rightsizingVisible: true, connectedAwsAccountId: A })).toEqual(['savings_basis']);
    expect(JSON.stringify(metadata)).toBe(before);
  });

  it('keeps every detector key, its value and the order', () => {
    const metadata = Object.fromEntries([...DETECTOR_METADATA_KEYS].reverse().map((key, i) => [key, { i }]));
    expect(JSON.stringify(publicCostMetadata(metadata, NO_AWS_EVIDENCE))).toBe(JSON.stringify(metadata));
  });

  it.each([[null], [undefined], ['text'], [3], [[1, 2]]])('returns %j as it is', (value) => {
    expect(publicCostMetadata(value, NO_AWS_EVIDENCE)).toBe(value);
  });
});

describe('toPublicCostFindings', () => {
  const row = (metadata: unknown) => ({ id: 'r1', metadata, organization_id: ORG });

  it('reads neither the plan nor the connection for rows with no AWS evidence', async () => {
    const plan = jest.spyOn(factory, 'isComputeOptimizerEligible');
    const account = jest.spyOn(accounts, 'findEligibleAwsAccount');
    const rows = [row({ savings_basis: 'x', f1_default: 1 }), row(null)];
    expect(JSON.stringify(await toPublicCostFindings(ORG, rows))).toBe(JSON.stringify([row({ savings_basis: 'x' }), row(null)]));
    expect(plan).not.toHaveBeenCalled();
    expect(account).not.toHaveBeenCalled();
  });

  it('reads each once for many rows, and not the connection when the plan does not include it', async () => {
    const plan = jest.spyOn(factory, 'isComputeOptimizerEligible').mockResolvedValue(true);
    const account = jest.spyOn(accounts, 'findEligibleAwsAccount').mockResolvedValue({ role_arn: `arn:aws:iam::${A}:role/x` } as accounts.AwsAccountRow);
    const out = await toPublicCostFindings(ORG, [row(metadataFrom(A)), row(metadataFrom(B)), row(metadataFrom(A))]);
    expect(out.map((r) => Object.keys(r.metadata as object))).toEqual([WITH_AWS, PLAIN, WITH_AWS]);
    expect([plan.mock.calls, account.mock.calls.map(([, org]) => org)]).toEqual([[[ORG]], [ORG]]);

    plan.mockResolvedValue(false);
    account.mockClear();
    expect(Object.keys((await toPublicCostFinding(ORG, row(metadataFrom(A)))).metadata as object)).toEqual(PLAIN);
    expect(account).not.toHaveBeenCalled();
  });

  it('no row: null', async () => {
    expect(await toPublicCostFinding(ORG, null)).toBeNull();
  });
});

describe('visibility helpers', () => {
  it('filters exactly the two gated issues, and nothing for a plan that includes them', () => {
    expect(visibleCostFindingSql(true, 'cr')).toBe('');
    expect(visibleCostFindingSql(false)).toBe(" AND issue NOT IN ('EC2 Rightsizing', 'Idle instance, reported by AWS')");
    expect(visibleCostFindingSql(false, 'cr')).toBe(" AND cr.issue NOT IN ('EC2 Rightsizing', 'Idle instance, reported by AWS')");
    expect([ISSUE_EC2_RIGHTSIZING, ISSUE_EC2_AWS_IDLE, ISSUE_EC2_IDLE_INSTANCE].map((issue) => isVisibleCostIssue(issue, false))).toEqual([false, false, true]);
    expect(isVisibleCostIssue(ISSUE_EC2_RIGHTSIZING, true)).toBe(true);
  });

  it('run checks: the rightsizing check by rule or by issue; a run that recorded none stays null', () => {
    const idle = { rule_id: 'ec2_idle', issue: ISSUE_EC2_IDLE_INSTANCE };
    const checks = [idle, { rule_id: 'ec2_rightsizing', issue: 'renamed' }, { rule_id: null, issue: ISSUE_EC2_RIGHTSIZING }];
    expect(visibleRunChecks(checks, false)).toEqual([idle]);
    expect(visibleRunChecks(checks, true)).toBe(checks);
    expect(visibleRunChecks(null, false)).toBeNull();
  });
});
