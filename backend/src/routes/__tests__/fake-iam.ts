/**
 * The IAM double for suites that connect an AWS account over the real route
 * (connectTestHooks.iam). Stubbing STS and the permission probes is not enough:
 * POST /accounts also compares the role's policies, and without this hook that
 * compare builds a real IAM client. It answers a role with the two recommended
 * managed policies and no inline policy.
 */
export function fakeIam() {
  return {
    send: jest.fn(async (command: any) => {
      const name = command?.constructor?.name;
      if (name === 'ListAttachedRolePoliciesCommand') {
        return { AttachedPolicies: [{ PolicyArn: 'arn:aws:iam::aws:policy/SecurityAudit' }, { PolicyArn: 'arn:aws:iam::aws:policy/job-function/ViewOnlyAccess' }], IsTruncated: false };
      }
      if (name === 'ListRolePoliciesCommand') return { PolicyNames: [], IsTruncated: false };
      throw new Error('unexpected IAM command');
    }),
  };
}
