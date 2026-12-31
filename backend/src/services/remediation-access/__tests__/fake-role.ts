/** The remediation role as IAM returns it after the template is installed. Rendered here on its own, not by contract.ts. */
import TEMPLATE from '../../../config/devcontrol-remediation.v1.template.json';

export const PLATFORM_ROLE_ARN = 'arn:aws:iam::111122223333:role/ExamplePlatformRemediation';
const encode = (value: unknown) => encodeURIComponent(JSON.stringify(value));

export function installedRole(accountId: string, externalId: string, change: { trust?: (d: any) => void; policy?: (d: any) => void } = {}): Record<string, any> {
  const properties = TEMPLATE.Resources.DevControlRemediationRole.Properties;
  const trust = JSON.parse(JSON.stringify(properties.AssumeRolePolicyDocument)
    .replace('{{PLATFORM_REMEDIATION_PRINCIPAL_ARN}}', PLATFORM_ROLE_ARN).replace('{"Ref":"RemediationExternalId"}', JSON.stringify(externalId)));
  const policy = JSON.parse(JSON.stringify(properties.Policies[0].PolicyDocument)
    .replace(/\{"Fn::Sub":("[^"]*")\}/g, '$1').replace(/\$\{AWS::Partition\}/g, 'aws').replace(/\$\{AWS::AccountId\}/g, accountId));
  change.trust?.(trust);
  change.policy?.(policy);
  return {
    GetRoleCommand: { Role: { Arn: `arn:aws:iam::${accountId}:role/DevControlRemediation`, AssumeRolePolicyDocument: encode(trust) } },
    ListAttachedRolePoliciesCommand: { AttachedPolicies: [], IsTruncated: false },
    ListRolePoliciesCommand: { PolicyNames: ['DevControlRemediationV1'], IsTruncated: false },
    GetRolePolicyCommand: { PolicyDocument: encode(policy) },
  };
}
