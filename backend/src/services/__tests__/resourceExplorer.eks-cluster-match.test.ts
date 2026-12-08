/**
 * EKS health truth, backend fix round 2, founder ruling R4 (Dec 7): Resource Explorer's
 * fallback match for EKS clusters. A Search result is an EKS cluster when its
 * CfnResourceType is `AWS::EKS::Cluster` OR its ResourceType is `eks:cluster`, recorded once
 * per ARN. No other type's matching changes.
 *
 * Which field AWS actually fills for an EKS cluster is unverified (P-2): that sandbox
 * confirmation stays on the FD-10 checklist. Every identifier here is a placeholder.
 */
import { Resource as REResource } from '@aws-sdk/client-resource-explorer-2';
import { ResourceExplorerService } from '../resourceExplorer.service';

const REGION = 'us-east-1';
const ACCOUNT_ID = '111122223333';
const clusterArn = (name: string) => `arn:aws:eks:${REGION}:${ACCOUNT_ID}:cluster/${name}`;
const tags = [{ Name: 'tags', Data: [] }];

const normalize = (resources: Partial<REResource>[]) =>
  new ResourceExplorerService().normalize(resources as REResource[], REGION);
const eksEntries = (resources: Partial<REResource>[]) =>
  normalize(resources).genericEntries.filter((e) => e.resourceType === 'eks');

describe('R4: an EKS cluster is matched by CfnResourceType or by ResourceType eks:cluster', () => {
  it.each([
    ['absent', {}],
    ['empty', { CfnResourceType: '' }],
  ])('1. CfnResourceType %s + ResourceType eks:cluster → the cluster is discovered', (_label, cfn) => {
    const arn = clusterArn('placeholder-cluster');
    const { allArns, genericEntries } = normalize([{ Arn: arn, Region: REGION, Service: 'eks', ResourceType: 'eks:cluster', Properties: tags, ...cfn }]);
    expect(genericEntries).toEqual([
      { arn, resourceType: 'eks', region: REGION, service: 'eks', tags: {}, tagsState: 'observed' },
    ]);
    expect([...allArns]).toEqual([arn]);
  });

  it('2. a cluster matching both fields appears exactly once, and once when the search returns it twice (either field)', () => {
    const arn = clusterArn('placeholder-cluster');
    const both = { Arn: arn, Region: REGION, Service: 'eks', CfnResourceType: 'AWS::EKS::Cluster', ResourceType: 'eks:cluster', Properties: tags };
    expect(eksEntries([both])).toHaveLength(1);
    expect(eksEntries([both, both])).toHaveLength(1);
    // Returned twice, matched once by each field.
    const cfnOnly = { Arn: arn, Region: REGION, Service: 'eks', CfnResourceType: 'AWS::EKS::Cluster', Properties: tags };
    const reOnly = { Arn: arn, Region: REGION, Service: 'eks', ResourceType: 'eks:cluster', Properties: tags };
    expect(eksEntries([cfnOnly, reOnly]).map((e) => e.arn)).toEqual([arn]);
    expect(eksEntries([reOnly, cfnOnly]).map((e) => e.arn)).toEqual([arn]);
    // Two different clusters stay two.
    const other = { ...reOnly, Arn: clusterArn('placeholder-cluster-2') };
    expect(eksEntries([both, other, cfnOnly]).map((e) => e.arn)).toEqual([arn, clusterArn('placeholder-cluster-2')]);
  });

  it('3. CfnResourceType AWS::EKS::Cluster alone → still discovered (existing behaviour)', () => {
    const arn = clusterArn('placeholder-cluster');
    expect(normalize([{ Arn: arn, Region: REGION, Service: 'eks', CfnResourceType: 'AWS::EKS::Cluster', Properties: tags }]).genericEntries).toEqual([
      { arn, resourceType: 'eks', region: REGION, service: 'eks', tags: {}, tagsState: 'observed' },
    ]);
  });

  it('4. VPC and SNS discovery are unchanged on the same fixtures as before', () => {
    // The Search results of awsResourceDiscovery.resource-truth-fixture.test.ts (2 VPCs, 1 topic,
    // 1 deep-monitored instance), plus m4c-partial-scan.test.ts's SNS result that carries only
    // ResourceType (no CfnResourceType): it was dropped from inventory before, and still is.
    const vpcArns = ['vpc-1234567890abcdef0', 'vpc-0123456789abcdef0'].map((id) => `arn:aws:ec2:${REGION}:${ACCOUNT_ID}:vpc/${id}`);
    const topicArn = `arn:aws:sns:${REGION}:${ACCOUNT_ID}:app-alerts`;
    const instanceArn = `arn:aws:ec2:${REGION}:${ACCOUNT_ID}:instance/i-1234567890abcdef0`;
    const reOnlyTopicArn = `arn:aws:sns:${REGION}:${ACCOUNT_ID}:topic-0-0`;
    const tagged = (Arn: string, CfnResourceType: string, Service: string) => ({ Arn, CfnResourceType, Service, Region: REGION, Properties: tags });
    const { allArns, genericEntries } = normalize([
      tagged(instanceArn, 'AWS::EC2::Instance', 'ec2'),
      ...vpcArns.map((arn) => tagged(arn, 'AWS::EC2::VPC', 'ec2')),
      tagged(topicArn, 'AWS::SNS::Topic', 'sns'),
      { Arn: reOnlyTopicArn, Region: REGION, Service: 'sns', ResourceType: 'sns:topic', Properties: [] },
    ]);
    expect(genericEntries).toEqual([
      { arn: vpcArns[0], resourceType: 'vpc', region: REGION, service: 'ec2', tags: {}, tagsState: 'observed' },
      { arn: vpcArns[1], resourceType: 'vpc', region: REGION, service: 'ec2', tags: {}, tagsState: 'observed' },
      { arn: topicArn, resourceType: 'sns', region: REGION, service: 'sns', tags: {}, tagsState: 'observed' },
    ]);
    expect([...allArns].sort()).toEqual([instanceArn, ...vpcArns, topicArn, reOnlyTopicArn].sort());
  });

  it('4b. duplicates of other types are recorded as before (the EKS de-duplication is EKS only)', () => {
    const vpc = { Arn: `arn:aws:ec2:${REGION}:${ACCOUNT_ID}:vpc/vpc-1234567890abcdef0`, Region: REGION, Service: 'ec2', CfnResourceType: 'AWS::EC2::VPC', Properties: tags };
    expect(normalize([vpc, vpc]).genericEntries.map((e) => e.resourceType)).toEqual(['vpc', 'vpc']);
  });

  it.each(['eks:nodegroup', 'eks:addon', 'eks:fargateprofile', 'eks:identityproviderconfig', 'eks:podidentityassociation', 'eks:access-entry', 'EKS:cluster', 'eks:cluster '])(
    'negative: a result with ResourceType %j and no CfnResourceType is not recorded as a cluster',
    (resourceType) => {
      const arn = `arn:aws:eks:${REGION}:${ACCOUNT_ID}:nodegroup/placeholder-cluster/placeholder-ng/placeholder-id`;
      const { allArns, genericEntries } = normalize([{ Arn: arn, Region: REGION, Service: 'eks', ResourceType: resourceType, Properties: tags }]);
      expect(genericEntries).toEqual([]);
      // Still a presence signal for reconcile, exactly as every unmatched result was before.
      expect(allArns.has(arn)).toBe(true);
    },
  );

  it('a CfnResourceType naming another known type wins over ResourceType eks:cluster (no other type changes)', () => {
    const vpcArn = `arn:aws:ec2:${REGION}:${ACCOUNT_ID}:vpc/vpc-1234567890abcdef0`;
    const instanceArn = `arn:aws:ec2:${REGION}:${ACCOUNT_ID}:instance/i-1234567890abcdef0`;
    const bucketArn = 'arn:aws:s3:::placeholder-bucket';
    const { genericEntries } = normalize([
      { Arn: vpcArn, Region: REGION, Service: 'ec2', CfnResourceType: 'AWS::EC2::VPC', ResourceType: 'eks:cluster', Properties: tags },
      // Deep-monitored and own-discovery types stay skipped.
      { Arn: instanceArn, Region: REGION, Service: 'ec2', CfnResourceType: 'AWS::EC2::Instance', ResourceType: 'eks:cluster', Properties: tags },
      { Arn: bucketArn, Region: REGION, Service: 's3', CfnResourceType: 'AWS::S3::Bucket', ResourceType: 'eks:cluster', Properties: tags },
    ]);
    expect(genericEntries.map((e) => [e.arn, e.resourceType])).toEqual([[vpcArn, 'vpc']]);
  });

  it('a fallback-matched cluster in another region is left to that region\'s own search (unchanged A4 rule)', () => {
    const arn = `arn:aws:eks:eu-west-1:${ACCOUNT_ID}:cluster/placeholder-cluster`;
    const { allArns, genericEntries } = normalize([{ Arn: arn, Region: 'eu-west-1', Service: 'eks', ResourceType: 'eks:cluster', Properties: tags }]);
    expect(genericEntries).toEqual([]);
    expect(allArns.size).toBe(0);
  });
});
