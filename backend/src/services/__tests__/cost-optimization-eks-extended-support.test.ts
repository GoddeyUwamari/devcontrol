/**
 * EKS extended support: the detector (config/eks-extended-support-rule.ts,
 * eks-extended-support-evaluation.ts) against fake ListClusters,
 * DescribeCluster and DescribeClusterVersions answers. No network, no AWS. The
 * clock is pinned to 2026-11-30T12:00Z (Stage A §13).
 *
 * Version rows mirror the live DescribeClusterVersions field names and values
 * the founder's G-E1 read returned on 2026-11-30 (includeAll): clusterType
 * "eks"; versionStatus STANDARD_SUPPORT / EXTENDED_SUPPORT / UNSUPPORTED; 1.31
 * UNSUPPORTED, 1.32 and 1.33 EXTENDED_SUPPORT, 1.34-1.37 STANDARD_SUPPORT; the
 * deprecated `status` upper-case. Support dates appear only where Stage A
 * recorded them from AWS's kubernetes-versions page (1.31 extended end
 * 2026-11-26; 1.32 standard end 2026-03-23 and extended end 2027-03-23; 1.34
 * standard end 2026-12-02); other rows carry none (AWS documents every field
 * as optional). Cluster names, ARNs and the account are placeholders.
 *
 * Covers Stage A §13 F1-F19 and the brief's fixtures 1-16: the status join,
 * includeAll, the policy gate, unsupported/unknown handling, dates and their
 * UTC boundary, pricing and the basis, severity, identity, region, provenance,
 * de-duplication, failures, the counts, metadata hygiene, and home-region
 * wiring in analyzeAllResources.
 */
import costOptimizationService from '../cost-optimization.service';
import { AWSClientFactory } from '../aws-client-factory.service';
import { OptimizationRuleConfigService } from '../optimization-rule-config.service';
import { EKS_EXTENDED_SUPPORT_RULE } from '../../config/eks-extended-support-rule';
import { ISSUE_EKS_EXTENDED_SUPPORT } from '../../config/optimization-rules';
import { HOME_REGION_SCOPED_ISSUE_LIST } from '../../repositories/cost-recommendations.repository';
import { classifySavingsBasis } from '../estimated-savings';
import { summarizeDetectors } from '../cost-analysis-outcome';
import { AwsCallTimeoutError } from '../../utils/awsCallPolicy';
import { pool } from '../../config/database';
import { fakeClient, accessDenied } from './helpers/low-activity-aws';

const service = costOptimizationService as any;
const NOW = new Date('2026-11-30T12:00:00.000Z');
const ACCOUNT = '123456789012';
const OTHER_ACCOUNT = '111122223333';
const HOME = 'us-east-1';
const DAY = 86_400_000;

// ─── Fixtures ───────────────────────────────────────────────────────────────

const d = (iso: string) => new Date(iso);
type Row = Record<string, unknown>;

/** The includeAll answer as G-E1 described it (dates only where Stage A recorded them). */
const V131: Row = { clusterVersion: '1.31', clusterType: 'eks', versionStatus: 'UNSUPPORTED', status: 'UNSUPPORTED', endOfExtendedSupportDate: d('2026-11-26T00:00:00Z') };
const V132: Row = { clusterVersion: '1.32', clusterType: 'eks', versionStatus: 'EXTENDED_SUPPORT', status: 'EXTENDED_SUPPORT', endOfStandardSupportDate: d('2026-03-23T00:00:00Z'), endOfExtendedSupportDate: d('2027-03-23T00:00:00Z') };
const V133: Row = { clusterVersion: '1.33', clusterType: 'eks', versionStatus: 'EXTENDED_SUPPORT', status: 'EXTENDED_SUPPORT' };
const V134: Row = { clusterVersion: '1.34', clusterType: 'eks', versionStatus: 'STANDARD_SUPPORT', status: 'STANDARD_SUPPORT', endOfStandardSupportDate: d('2026-12-02T00:00:00Z') };
const V135: Row = { clusterVersion: '1.35', clusterType: 'eks', versionStatus: 'STANDARD_SUPPORT', status: 'STANDARD_SUPPORT' };
const V136: Row = { clusterVersion: '1.36', clusterType: 'eks', versionStatus: 'STANDARD_SUPPORT', status: 'STANDARD_SUPPORT' };
const V137: Row = { clusterVersion: '1.37', clusterType: 'eks', versionStatus: 'STANDARD_SUPPORT', status: 'STANDARD_SUPPORT' };
const INCLUDE_ALL: Row[] = [V137, V136, V135, V134, V133, V132, V131];

const SECRET_ENDPOINT = 'https://PLACEHOLDER-ENDPOINT.gr7.us-east-1.eks.amazonaws.com';
const SECRET_CA = 'PLACEHOLDER-CERTIFICATE-AUTHORITY-DATA';
const SECRET_ROLE = `arn:aws:iam::${ACCOUNT}:role/placeholder-cluster-role`;
const SECRET_TAG = 'placeholder-tag-value';

function cluster(name: string, overrides: Row = {}, region = HOME, account = ACCOUNT): Row {
  return {
    name,
    arn: `arn:aws:eks:${region}:${account}:cluster/${name}`,
    status: 'ACTIVE',
    version: '1.32',
    upgradePolicy: { supportType: 'EXTENDED' },
    platformVersion: 'eks.1',
    createdAt: d('2025-01-15T00:00:00Z'),
    // Never read, never stored (F16).
    endpoint: SECRET_ENDPOINT,
    certificateAuthority: { data: SECRET_CA },
    roleArn: SECRET_ROLE,
    resourcesVpcConfig: { vpcId: 'vpc-placeholder-a', subnetIds: ['subnet-placeholder-a'], securityGroupIds: ['sg-placeholder'] },
    tags: { team: SECRET_TAG },
    ...overrides,
  };
}

type Answer<T> = T | Error | 'incomplete';
interface FakeEks {
  /** ListClusters pages (each a list of names), an error, or a listing that never ends. */
  list?: Answer<string[][]>;
  /** DescribeCluster answer per name: a cluster, an error, or `undefined` for an answer with no cluster. */
  clusters?: Record<string, Row | Error | undefined>;
  /** DescribeClusterVersions pages, an error, or an answer that never ends. */
  versions?: Answer<Row[][]>;
}

function fakeEks(spec: FakeEks) {
  return fakeClient((command: any) => {
    const name = command.constructor.name;
    if (name === 'ListClustersCommand') {
      const list = spec.list ?? [Object.keys(spec.clusters ?? {})];
      if (list instanceof Error) throw list;
      if (list === 'incomplete') return { clusters: ['cluster-placeholder-x'], nextToken: 'always-more' };
      const page = command.input.nextToken ? Number(command.input.nextToken) : 0;
      return { clusters: list[page] ?? [], ...(page + 1 < list.length ? { nextToken: String(page + 1) } : {}) };
    }
    if (name === 'DescribeClusterCommand') {
      const answer = (spec.clusters ?? {})[command.input.name];
      if (answer instanceof Error) throw answer;
      return answer === undefined ? {} : { cluster: answer };
    }
    if (name === 'DescribeClusterVersionsCommand') {
      const versions = spec.versions ?? [INCLUDE_ALL];
      if (versions instanceof Error) throw versions;
      if (versions === 'incomplete') return { clusterVersions: [], nextToken: 'always-more' };
      const page = command.input.nextToken ? Number(command.input.nextToken) : 0;
      return { clusterVersions: versions[page] ?? [], ...(page + 1 < versions.length ? { nextToken: String(page + 1) } : {}) };
    }
    throw new Error(`unexpected ${name}`);
  });
}

const awsError = (name: string, status = 400) => Object.assign(new Error(name), { name, $metadata: { httpStatusCode: status } });
const notFound = () => awsError('ResourceNotFoundException', 404);
const throttled = () => awsError('ThrottlingException');

async function detect(spec: FakeEks, options: { region?: string; account?: string | undefined; now?: Date } = {}) {
  const eks = fakeEks(spec);
  const account = 'account' in options ? options.account : ACCOUNT;
  const result = await service.detectEksExtendedSupport({ eks }, options.region ?? HOME, account, options.now ?? NOW);
  return { result, eks };
}

const ids = (result: any) => result.issues.map((i: any) => i.resourceId).sort();
const sumCounts = (c: any) =>
  c.flagged + [c.not_flagged, c.couldnt_check, c.excluded].reduce((sum: number, bucket: Record<string, number>) => sum + Object.values(bucket).reduce((a, b) => a + b, 0), 0);
const sentOf = (eks: any, name: string) => eks.send.mock.calls.filter(([c]: any[]) => c.constructor.name === name).map(([c]: any[]) => c.input);

const BASIS_US_EAST_1 = 'estimated: the us-east-1 EKS extended-support hourly list price ($0.50/hour, 730 hours) for a cluster whose Kubernetes version AWS lists as in extended support; the standard cluster fee, nodes and upgrade work are not included; not billed cost';
const DESCRIPTION_132 = 'Runs Kubernetes 1.32. AWS lists 1.32 as in extended support (standard support ended Mar 23, 2026; extended support ends Mar 23, 2027). AWS charges an extra hourly fee for clusters in extended support. The fee stops when the control plane runs a version in standard support.';

let errorLog: jest.SpyInstance;
beforeEach(() => {
  errorLog = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

// ─── The priced case ────────────────────────────────────────────────────────

describe('EKS extended support: a cluster AWS lists as in extended support (F2, fixtures 2, 9, 11-15)', () => {
  it('flags 1.32 EXTENDED_SUPPORT with policy EXTENDED: cluster name + EKS, home region, $365.00 estimate, HIGH', async () => {
    const { result } = await detect({ clusters: { 'cluster-placeholder-a': cluster('cluster-placeholder-a') } });
    expect(result.success).toBe(true);
    expect(result.endActiveForUnknown).toBe(true);
    expect(result.unknownResourceIds).toEqual([]);
    expect(result.issues).toHaveLength(1);
    const [finding] = result.issues;
    expect(finding).toEqual({
      resourceId: 'cluster-placeholder-a',
      resourceName: 'cluster-placeholder-a',
      resourceType: 'EKS',
      issue: ISSUE_EKS_EXTENDED_SUPPORT,
      description: DESCRIPTION_132,
      potentialSavings: 365,
      severity: 'HIGH',
      awsRegion: HOME,
      metadata: {
        rule_version: 1,
        rule: JSON.parse(JSON.stringify(EKS_EXTENDED_SUPPORT_RULE)),
        eks_extended_support: {
          evaluated_at: NOW.toISOString(),
          region: HOME,
          cluster_version: '1.32',
          cluster_type: 'eks',
          version_status: 'EXTENDED_SUPPORT',
          end_of_standard_support_date: '2026-03-23T00:00:00.000Z',
          end_of_extended_support_date: '2027-03-23T00:00:00.000Z',
          upgrade_policy: 'EXTENDED',
        },
        savings_basis: BASIS_US_EAST_1,
        price_per_hour: 0.5,
        price_region: HOME,
        price_source: 'https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AmazonEKS/20261111153557/index.json',
        price_published: '2026-11-11T15:35:57Z',
      },
    });
    expect(classifySavingsBasis(finding.metadata.savings_basis)).toBe('estimate');
  });

  it('severity is the shared calculateSeverity of the estimate (ruling Q4): calculateSeverity(365) = HIGH', async () => {
    expect(service.calculateSeverity(365)).toBe('HIGH');
    const { result } = await detect({ clusters: { 'cluster-placeholder-a': cluster('cluster-placeholder-a') } });
    expect(result.issues[0].severity).toBe(service.calculateSeverity(365));
  });

  it('severity comes from the shared calculateSeverity, not a fixed value: a spy returning MEDIUM makes the finding MEDIUM', async () => {
    const severity = jest.spyOn(service, 'calculateSeverity').mockReturnValue('MEDIUM');
    const { result } = await detect({ clusters: { 'cluster-placeholder-a': cluster('cluster-placeholder-a') } });
    expect(result.issues).toHaveLength(1);
    expect(result.issues[0].severity).toBe('MEDIUM');
    expect(severity).toHaveBeenCalledWith(365);
  });

  it('1.33 EXTENDED_SUPPORT with no dates in the answer: a finding; the description shows no dates it was not given', async () => {
    const { result } = await detect({ clusters: { 'cluster-placeholder-b': cluster('cluster-placeholder-b', { version: '1.33' }) } });
    expect(ids(result)).toEqual(['cluster-placeholder-b']);
    expect(result.issues[0].description).toBe('Runs Kubernetes 1.33. AWS lists 1.33 as in extended support. AWS charges an extra hourly fee for clusters in extended support. The fee stops when the control plane runs a version in standard support.');
    expect(result.issues[0].metadata.eks_extended_support).toMatchObject({ cluster_version: '1.33', end_of_standard_support_date: null, end_of_extended_support_date: null });
    expect(result.issues[0].potentialSavings).toBe(365);
  });

  it('the basis names the account\'s actual home region and "$0.50/hour" (never us-east-1 hard-coded, never "$0.5")', async () => {
    const region = 'eu-west-2';
    const { result } = await detect({ clusters: { 'cluster-placeholder-eu': cluster('cluster-placeholder-eu', {}, region) } }, { region });
    const [finding] = result.issues;
    expect(finding.awsRegion).toBe(region);
    expect(finding.metadata.price_region).toBe(region);
    expect(finding.metadata.eks_extended_support.region).toBe(region);
    expect(finding.metadata.savings_basis).toBe(BASIS_US_EAST_1.replace('the us-east-1 ', 'the eu-west-2 '));
    expect(finding.metadata.savings_basis).toContain('($0.50/hour, 730 hours)');
    expect(finding.metadata.savings_basis).not.toMatch(/\$0\.5\//);
    expect(finding.metadata.savings_basis).not.toContain('us-east-1');
  });

  it('the estimate is the surcharge alone: upgrade work, nodes and the standard fee are named as not included; not billed cost', async () => {
    const { result } = await detect({ clusters: { 'cluster-placeholder-a': cluster('cluster-placeholder-a') } });
    const { savings_basis: basis } = result.issues[0].metadata;
    expect(basis).toMatch(/^estimated: /);
    expect(basis).toContain('the standard cluster fee, nodes and upgrade work are not included');
    expect(basis).toMatch(/not billed cost$/);
    // Never AWS's savings figure, never billed or confirmed, never a target version.
    const text = `${basis} ${result.issues[0].description}`;
    expect(text).not.toMatch(/you are being billed|is being billed|guarantee|confirmed saving|saved|AWS savings/i);
    expect(text).not.toMatch(/upgrade to|1\.3[4-9]|1\.4\d/);
    expect(result.issues[0].potentialSavings).toBe(Math.round(0.5 * 730 * 100) / 100);
  });
});

// ─── The G-E1 answer ────────────────────────────────────────────────────────

describe('EKS extended support: the includeAll answer as G-E1 returned it (fixtures 7-10)', () => {
  it('sends DescribeClusterVersions with includeAll (and nothing that narrows it), ListClusters and DescribeCluster as documented', async () => {
    const { eks } = await detect({ clusters: { 'cluster-placeholder-a': cluster('cluster-placeholder-a') } });
    expect(sentOf(eks, 'ListClustersCommand')).toEqual([{ maxResults: 100, nextToken: undefined }]);
    expect(sentOf(eks, 'DescribeClusterCommand')).toEqual([{ name: 'cluster-placeholder-a' }]);
    expect(sentOf(eks, 'DescribeClusterVersionsCommand')).toEqual([{ includeAll: true, maxResults: 100, nextToken: undefined }]);
  });

  it('1.31 UNSUPPORTED -> couldn\'t check; 1.32 and 1.33 EXTENDED -> findings; 1.34 and 1.36 STANDARD -> no finding', async () => {
    const { result } = await detect({
      clusters: {
        'cluster-placeholder-131': cluster('cluster-placeholder-131', { version: '1.31' }),
        'cluster-placeholder-132': cluster('cluster-placeholder-132', { version: '1.32' }),
        'cluster-placeholder-133': cluster('cluster-placeholder-133', { version: '1.33' }),
        'cluster-placeholder-134': cluster('cluster-placeholder-134', { version: '1.34' }),
        'cluster-placeholder-136': cluster('cluster-placeholder-136', { version: '1.36' }),
      },
    });
    expect(ids(result)).toEqual(['cluster-placeholder-132', 'cluster-placeholder-133']);
    expect(result.unknownResourceIds).toEqual(['cluster-placeholder-131']);
    expect(result.eksExtendedSupport).toMatchObject({ evaluated: 5, flagged: 2, not_flagged: { standard_support: 2, upgrade_policy_standard: 0 } });
    expect(result.eksExtendedSupport.couldnt_check.unsupported_version).toBe(1);
    expect(result.issues.every((i: any) => i.potentialSavings === 365)).toBe(true);
  });

  it('versions split over two pages are read whole', async () => {
    const { result, eks } = await detect({
      clusters: { 'cluster-placeholder-a': cluster('cluster-placeholder-a', { version: '1.32' }) },
      versions: [[V137, V136, V135, V134], [V133, V132, V131]],
    });
    expect(ids(result)).toEqual(['cluster-placeholder-a']);
    expect(sentOf(eks, 'DescribeClusterVersionsCommand').map((i: any) => i.nextToken)).toEqual([undefined, '1']);
    expect(sentOf(eks, 'DescribeClusterVersionsCommand').every((i: any) => i.includeAll === true)).toBe(true);
  });

  it('F19: a row of another clusterType is ignored -- neither a match nor a conflict', async () => {
    const other = { clusterVersion: '1.32', clusterType: 'eks-local-outposts', versionStatus: 'STANDARD_SUPPORT' };
    const both = await detect({ clusters: { 'cluster-placeholder-a': cluster('cluster-placeholder-a') }, versions: [[other, V132]] });
    expect(ids(both.result)).toEqual(['cluster-placeholder-a']);
    const onlyOther = await detect({ clusters: { 'cluster-placeholder-a': cluster('cluster-placeholder-a') }, versions: [[{ ...other, versionStatus: 'EXTENDED_SUPPORT' }]] });
    expect(ids(onlyOther.result)).toEqual([]);
    expect(onlyOther.result.eksExtendedSupport.couldnt_check.version_not_listed).toBe(1);
    const noType = await detect({ clusters: { 'cluster-placeholder-a': cluster('cluster-placeholder-a') }, versions: [[{ ...V132, clusterType: undefined }]] });
    expect(noType.result.eksExtendedSupport.couldnt_check.version_not_listed).toBe(1);
  });
});

// ─── No finding ─────────────────────────────────────────────────────────────

describe('EKS extended support: no finding (F1, F6; fixtures 1, 5)', () => {
  it('F1: 1.36 STANDARD_SUPPORT with policy EXTENDED -> no finding (a policy is never a status)', async () => {
    const { result } = await detect({ clusters: { 'cluster-placeholder-a': cluster('cluster-placeholder-a', { version: '1.36' }) } });
    expect(result.issues).toEqual([]);
    expect(result.unknownResourceIds).toEqual([]);
    expect(result.eksExtendedSupport.not_flagged.standard_support).toBe(1);
  });

  it('F6 / ruling Q1: EXTENDED_SUPPORT with policy STANDARD -> no finding (AWS: no extended-support charge)', async () => {
    const { result } = await detect({ clusters: { 'cluster-placeholder-a': cluster('cluster-placeholder-a', { upgradePolicy: { supportType: 'STANDARD' } }) } });
    expect(result.issues).toEqual([]);
    expect(result.unknownResourceIds).toEqual([]);
    expect(result.eksExtendedSupport.not_flagged.upgrade_policy_standard).toBe(1);
  });

  it('F6: EXTENDED_SUPPORT with the policy missing or unrecognised -> couldn\'t check (no default is assumed)', async () => {
    for (const overrides of [{ upgradePolicy: undefined }, { upgradePolicy: {} }, { upgradePolicy: { supportType: 'UNKNOWN' } }, { upgradePolicy: { supportType: 'extended' } }]) {
      const { result } = await detect({ clusters: { 'cluster-placeholder-a': cluster('cluster-placeholder-a', overrides) } });
      expect(result.issues).toEqual([]);
      expect(result.unknownResourceIds).toEqual(['cluster-placeholder-a']);
      expect(result.eksExtendedSupport.couldnt_check.upgrade_policy_unknown).toBe(1);
    }
  });

  it('STANDARD_SUPPORT with policy STANDARD, missing or unknown -> no finding (the status decides first)', async () => {
    for (const upgradePolicy of [{ supportType: 'STANDARD' }, undefined, { supportType: 'UNKNOWN' }]) {
      const { result } = await detect({ clusters: { 'cluster-placeholder-a': cluster('cluster-placeholder-a', { version: '1.35', upgradePolicy }) } });
      expect(result.issues).toEqual([]);
      expect(result.eksExtendedSupport.not_flagged.standard_support).toBe(1);
    }
  });
});

// ─── Couldn't check ─────────────────────────────────────────────────────────

describe('EKS extended support: couldn\'t check, counted, never priced (F3-F5, F12; fixtures 3, 4, 6, 16)', () => {
  const unknownOnly = (result: any, reason: string, id = 'cluster-placeholder-a') => {
    expect(result.success).toBe(true);
    expect(result.issues).toEqual([]);
    expect(result.unknownResourceIds).toEqual([id]);
    expect(result.eksExtendedSupport.couldnt_check[reason]).toBe(1);
    expect(sumCounts(result.eksExtendedSupport)).toBe(result.eksExtendedSupport.evaluated);
  };

  it('F5 / ruling Q2: UNSUPPORTED (1.31) -> couldn\'t check, counted; no finding and no $0', async () => {
    const { result } = await detect({ clusters: { 'cluster-placeholder-a': cluster('cluster-placeholder-a', { version: '1.31' }) } });
    unknownOnly(result, 'unsupported_version');
  });

  it('F3: a version absent from the includeAll answer -> couldn\'t check', async () => {
    unknownOnly((await detect({ clusters: { 'cluster-placeholder-a': cluster('cluster-placeholder-a', { version: '1.29' }) } })).result, 'version_not_listed');
  });

  it('F3: exact string match only -- "1.3" is not "1.30", "1.32.0" is not "1.32", "1.30" is not "1.3"', async () => {
    const v130 = { clusterVersion: '1.30', clusterType: 'eks', versionStatus: 'EXTENDED_SUPPORT' };
    unknownOnly((await detect({ clusters: { 'cluster-placeholder-a': cluster('cluster-placeholder-a', { version: '1.3' }) }, versions: [[v130]] })).result, 'version_not_listed');
    unknownOnly((await detect({ clusters: { 'cluster-placeholder-a': cluster('cluster-placeholder-a', { version: '1.32.0' }) } })).result, 'version_not_listed');
    unknownOnly((await detect({ clusters: { 'cluster-placeholder-a': cluster('cluster-placeholder-a', { version: '1.30' }) }, versions: [[{ ...v130, clusterVersion: '1.3' }]] })).result, 'version_not_listed');
    unknownOnly((await detect({ clusters: { 'cluster-placeholder-a': cluster('cluster-placeholder-a', { version: ' 1.32' }) } })).result, 'version_not_listed');
  });

  it('F4: versionStatus missing, unrecognised, lower-case, or only the deprecated `status` -> couldn\'t check (status is never read)', async () => {
    const variants: Row[] = [
      { clusterVersion: '1.32', clusterType: 'eks' },
      { clusterVersion: '1.32', clusterType: 'eks', versionStatus: 'EXTENDED' },
      { clusterVersion: '1.32', clusterType: 'eks', versionStatus: 'extended_support' },
      { clusterVersion: '1.32', clusterType: 'eks', status: 'EXTENDED_SUPPORT' },
      { clusterVersion: '1.32', clusterType: 'eks', status: 'extended-support' },
    ];
    for (const row of variants) {
      unknownOnly((await detect({ clusters: { 'cluster-placeholder-a': cluster('cluster-placeholder-a') }, versions: [[row]] })).result, 'version_status_unrecognised');
    }
  });

  it('the deprecated `status` disagreeing with versionStatus changes nothing: versionStatus decides', async () => {
    const { result } = await detect({ clusters: { 'cluster-placeholder-a': cluster('cluster-placeholder-a') }, versions: [[{ ...V132, status: 'STANDARD_SUPPORT' }]] });
    expect(ids(result)).toEqual(['cluster-placeholder-a']);
    const standard = await detect({ clusters: { 'cluster-placeholder-a': cluster('cluster-placeholder-a', { version: '1.36' }) }, versions: [[{ ...V136, status: 'EXTENDED_SUPPORT' }]] });
    expect(standard.result.issues).toEqual([]);
    expect(standard.result.eksExtendedSupport.not_flagged.standard_support).toBe(1);
  });

  it('F12: cluster status CREATING / UPDATING / PENDING / FAILED / unrecognised / missing -> couldn\'t check (only ACTIVE is evaluated)', async () => {
    for (const status of ['CREATING', 'UPDATING', 'PENDING', 'FAILED', 'active', 'SOMETHING_NEW', undefined]) {
      unknownOnly((await detect({ clusters: { 'cluster-placeholder-a': cluster('cluster-placeholder-a', { status }) } })).result, 'cluster_status');
    }
  });

  it('a cluster with no version -> couldn\'t check; a describe answer with no cluster -> couldn\'t check', async () => {
    for (const version of [undefined, '', 132]) {
      unknownOnly((await detect({ clusters: { 'cluster-placeholder-a': cluster('cluster-placeholder-a', { version }) } })).result, 'version_missing');
    }
    unknownOnly((await detect({ list: [['cluster-placeholder-a']], clusters: { 'cluster-placeholder-a': undefined } })).result, 'describe_failed');
  });

  it('a version call is made only when there is a candidate cluster', async () => {
    const { eks } = await detect({ clusters: { 'cluster-placeholder-a': cluster('cluster-placeholder-a', { status: 'UPDATING' }) } });
    expect(sentOf(eks, 'DescribeClusterVersionsCommand')).toEqual([]);
  });
});

describe('EKS extended support: the cluster is this scan\'s (F10)', () => {
  const unknownIdentity = async (overrides: Row) => {
    const { result } = await detect({ clusters: { 'cluster-placeholder-a': cluster('cluster-placeholder-a', overrides) } });
    expect(result.issues).toEqual([]);
    expect(result.unknownResourceIds).toEqual(['cluster-placeholder-a']);
    expect(result.eksExtendedSupport.couldnt_check.identity_mismatch).toBe(1);
  };

  it('an ARN of another account -> couldn\'t check', async () => {
    await unknownIdentity({ arn: `arn:aws:eks:${HOME}:${OTHER_ACCOUNT}:cluster/cluster-placeholder-a` });
  });
  it('an ARN of another region -> couldn\'t check', async () => {
    await unknownIdentity({ arn: `arn:aws:eks:eu-west-1:${ACCOUNT}:cluster/cluster-placeholder-a` });
  });
  it('no ARN, a malformed ARN, another service\'s ARN -> couldn\'t check', async () => {
    await unknownIdentity({ arn: undefined });
    await unknownIdentity({ arn: 'not-an-arn' });
    await unknownIdentity({ arn: `arn:aws:ecs:${HOME}:${ACCOUNT}:cluster/cluster-placeholder-a` });
  });
  it('an ARN or a name for another cluster -> couldn\'t check', async () => {
    await unknownIdentity({ arn: `arn:aws:eks:${HOME}:${ACCOUNT}:cluster/cluster-placeholder-other` });
    await unknownIdentity({ name: 'cluster-placeholder-other' });
  });
});

describe('EKS extended support: excluded (F11)', () => {
  it('Outposts local, connected, DELETING, and gone between list and describe (NotFound) are excluded, not unknown', async () => {
    const { result, eks } = await detect({
      clusters: {
        'cluster-placeholder-outpost': cluster('cluster-placeholder-outpost', { outpostConfig: { outpostArns: ['arn:aws:outposts:us-east-1:123456789012:outpost/op-placeholder'], controlPlaneInstanceType: 'm5.large' } }),
        'cluster-placeholder-connected': cluster('cluster-placeholder-connected', { connectorConfig: { activationId: 'placeholder', activationCode: 'PLACEHOLDER-ACTIVATION-CODE', provider: 'OTHER' } }),
        'cluster-placeholder-deleting': cluster('cluster-placeholder-deleting', { status: 'DELETING' }),
        'cluster-placeholder-gone': notFound(),
      },
    });
    expect(result.issues).toEqual([]);
    expect(result.unknownResourceIds).toEqual([]);
    expect(result.eksExtendedSupport.excluded).toEqual({ outposts_local: 1, connected: 1, deleting: 1, not_found: 1 });
    expect(result.eksExtendedSupport.evaluated).toBe(4);
    // No candidate: no version call.
    expect(sentOf(eks, 'DescribeClusterVersionsCommand')).toEqual([]);
    expect(JSON.stringify(result)).not.toContain('PLACEHOLDER-ACTIVATION-CODE');
  });

  it('the exclusions come before status and version: an Outposts cluster on an extended version is still excluded', async () => {
    const { result } = await detect({ clusters: { 'cluster-placeholder-a': cluster('cluster-placeholder-a', { outpostConfig: {}, status: 'UPDATING' }) } });
    expect(result.eksExtendedSupport.excluded.outposts_local).toBe(1);
  });
});

// ─── Dates ──────────────────────────────────────────────────────────────────

describe('EKS extended support: dates are a consistency check, in UTC (F13)', () => {
  const at = (iso: string) => ({ now: new Date(iso) });

  it('1.31 listed EXTENDED_SUPPORT past its extended end (2026-11-26) -> couldn\'t check, never a finding', async () => {
    const stale = { ...V131, versionStatus: 'EXTENDED_SUPPORT', status: 'EXTENDED_SUPPORT', endOfStandardSupportDate: d('2025-11-26T00:00:00Z') };
    const { result } = await detect({ clusters: { 'cluster-placeholder-a': cluster('cluster-placeholder-a', { version: '1.31' }) }, versions: [[stale]] });
    expect(result.issues).toEqual([]);
    expect(result.eksExtendedSupport.couldnt_check.dates_contradict_status).toBe(1);
  });

  it('EXTENDED_SUPPORT before its end of standard support -> couldn\'t check', async () => {
    const early = { ...V132, endOfStandardSupportDate: d('2026-12-15T00:00:00Z') };
    const { result } = await detect({ clusters: { 'cluster-placeholder-a': cluster('cluster-placeholder-a') }, versions: [[early]] });
    expect(result.eksExtendedSupport.couldnt_check.dates_contradict_status).toBe(1);
  });

  it('STANDARD_SUPPORT past its end of standard support -> couldn\'t check (1.34 on 2026-12-02)', async () => {
    const { result } = await detect({ clusters: { 'cluster-placeholder-a': cluster('cluster-placeholder-a', { version: '1.34' }) } }, at('2026-12-02T00:00:00.000Z'));
    expect(result.issues).toEqual([]);
    expect(result.eksExtendedSupport.couldnt_check.dates_contradict_status).toBe(1);
  });

  it('the exact UTC boundary: standard support ends AT 00:00Z on its date (inclusive), not a millisecond earlier', async () => {
    const before = await detect({ clusters: { 'cluster-placeholder-a': cluster('cluster-placeholder-a', { version: '1.34' }) } }, at('2026-12-01T23:59:59.999Z'));
    expect(before.result.eksExtendedSupport.not_flagged.standard_support).toBe(1);
    const extendedEdge = { ...V132, endOfStandardSupportDate: NOW };
    const atEdge = await detect({ clusters: { 'cluster-placeholder-a': cluster('cluster-placeholder-a') }, versions: [[extendedEdge]] });
    expect(ids(atEdge.result)).toEqual(['cluster-placeholder-a']);
    const justBefore = await detect({ clusters: { 'cluster-placeholder-a': cluster('cluster-placeholder-a') }, versions: [[{ ...V132, endOfStandardSupportDate: new Date(NOW.getTime() + 1) }]] });
    expect(justBefore.result.eksExtendedSupport.couldnt_check.dates_contradict_status).toBe(1);
  });

  it('the exact UTC boundary: extended support has ended AT its end date (exclusive)', async () => {
    const atEnd = await detect({ clusters: { 'cluster-placeholder-a': cluster('cluster-placeholder-a') }, versions: [[{ ...V132, endOfExtendedSupportDate: NOW }]] });
    expect(atEnd.result.eksExtendedSupport.couldnt_check.dates_contradict_status).toBe(1);
    const justBefore = await detect({ clusters: { 'cluster-placeholder-a': cluster('cluster-placeholder-a') }, versions: [[{ ...V132, endOfExtendedSupportDate: new Date(NOW.getTime() + 1) }]] });
    expect(ids(justBefore.result)).toEqual(['cluster-placeholder-a']);
  });

  it('UNSUPPORTED while its extended support has not ended -> couldn\'t check by date, never a finding', async () => {
    const { result } = await detect({ clusters: { 'cluster-placeholder-a': cluster('cluster-placeholder-a', { version: '1.31' }) }, versions: [[{ ...V131, endOfExtendedSupportDate: d('2027-01-01T00:00:00Z') }]] });
    expect(result.issues).toEqual([]);
    expect(result.eksExtendedSupport.couldnt_check.dates_contradict_status).toBe(1);
  });

  it('missing dates do not block a finding; a date that is not a valid time does', async () => {
    const noDates = await detect({ clusters: { 'cluster-placeholder-a': cluster('cluster-placeholder-a') }, versions: [[{ clusterVersion: '1.32', clusterType: 'eks', versionStatus: 'EXTENDED_SUPPORT' }]] });
    expect(ids(noDates.result)).toEqual(['cluster-placeholder-a']);
    for (const bad of [new Date('not a date'), '2026-03-23', 0]) {
      const { result } = await detect({ clusters: { 'cluster-placeholder-a': cluster('cluster-placeholder-a') }, versions: [[{ ...V132, endOfStandardSupportDate: bad }]] });
      expect(result.issues).toEqual([]);
      expect(result.eksExtendedSupport.couldnt_check.dates_contradict_status).toBe(1);
    }
  });
});

// ─── Price ──────────────────────────────────────────────────────────────────

describe('EKS extended support: no price for the region (F7, fixture 16)', () => {
  it.each(['us-gov-west-1', 'xx-test-1'])('%s: a finding with no dollar figure (no basis), a note, fixed Low -- never $0 as a figure', async (region) => {
    const { result } = await detect({ clusters: { 'cluster-placeholder-a': cluster('cluster-placeholder-a', {}, region) } }, { region });
    expect(result.issues).toHaveLength(1);
    const [finding] = result.issues;
    expect(finding.potentialSavings).toBe(0);
    expect(finding.severity).toBe('LOW');
    expect(finding.metadata.savings_basis).toBeUndefined();
    expect(finding.metadata.savings_note).toBe('no_price_for_region');
    expect(finding.metadata.severity_basis).toBe('fixed_low_unknown_price');
    for (const key of ['price_per_hour', 'price_region', 'price_source', 'price_published']) expect(finding.metadata).not.toHaveProperty(key);
    expect(classifySavingsBasis(finding.metadata.savings_basis)).toBeNull();
    expect(`${finding.description}`).not.toContain('$');
  });
});

// ─── De-duplication ─────────────────────────────────────────────────────────

describe('EKS extended support: one finding per cluster (F9, F8)', () => {
  it('the same name on two ListClusters pages is described once and flagged once', async () => {
    const { result, eks } = await detect({ list: [['cluster-placeholder-a', 'cluster-placeholder-b'], ['cluster-placeholder-a']], clusters: { 'cluster-placeholder-a': cluster('cluster-placeholder-a'), 'cluster-placeholder-b': cluster('cluster-placeholder-b', { version: '1.36' }) } });
    expect(ids(result)).toEqual(['cluster-placeholder-a']);
    expect(sentOf(eks, 'DescribeClusterCommand').map((i: any) => i.name).sort()).toEqual(['cluster-placeholder-a', 'cluster-placeholder-b']);
    expect(result.eksExtendedSupport.evaluated).toBe(2);
    expect(sentOf(eks, 'ListClustersCommand').map((i: any) => i.nextToken)).toEqual([undefined, '1']);
  });

  it('a duplicate version row that agrees is one answer; one that disagrees (status or a date) is couldn\'t check', async () => {
    const same = await detect({ clusters: { 'cluster-placeholder-a': cluster('cluster-placeholder-a') }, versions: [[V132, { ...V132 }]] });
    expect(ids(same.result)).toEqual(['cluster-placeholder-a']);
    const status = await detect({ clusters: { 'cluster-placeholder-a': cluster('cluster-placeholder-a') }, versions: [[V132, { ...V132, versionStatus: 'STANDARD_SUPPORT' }]] });
    expect(status.result.issues).toEqual([]);
    expect(status.result.eksExtendedSupport.couldnt_check.version_conflict).toBe(1);
    const date = await detect({ clusters: { 'cluster-placeholder-a': cluster('cluster-placeholder-a') }, versions: [[V132, { ...V132, endOfExtendedSupportDate: d('2027-04-01T00:00:00Z') }]] });
    expect(date.result.eksExtendedSupport.couldnt_check.version_conflict).toBe(1);
    // Rows that differ only in endOfStandardSupportDate conflict too (Stage A §9: conflicting rows -> couldn't check).
    const standardDate = await detect({ clusters: { 'cluster-placeholder-a': cluster('cluster-placeholder-a') }, versions: [[V132, { ...V132, endOfStandardSupportDate: d('2026-03-24T00:00:00Z') }]] });
    expect(standardDate.result.issues).toEqual([]);
    expect(standardDate.result.eksExtendedSupport.couldnt_check.version_conflict).toBe(1);
    const dropped = await detect({ clusters: { 'cluster-placeholder-a': cluster('cluster-placeholder-a') }, versions: [[V132, { ...V132, endOfExtendedSupportDate: undefined }]] });
    expect(dropped.result.eksExtendedSupport.couldnt_check.version_conflict).toBe(1);
  });

  it('F8: three clusters, mixed -> one finding, one unknown, one not flagged; counts sum, and carry no names', async () => {
    const { result } = await detect({
      clusters: {
        'cluster-placeholder-ext': cluster('cluster-placeholder-ext', { version: '1.32' }),
        'cluster-placeholder-std': cluster('cluster-placeholder-std', { version: '1.36' }),
        'cluster-placeholder-unk': cluster('cluster-placeholder-unk', { version: '1.28' }),
      },
    });
    expect(ids(result)).toEqual(['cluster-placeholder-ext']);
    expect(result.unknownResourceIds).toEqual(['cluster-placeholder-unk']);
    expect(result.eksExtendedSupport).toEqual({
      evaluated: 3,
      flagged: 1,
      not_flagged: { standard_support: 1, upgrade_policy_standard: 0 },
      couldnt_check: {
        describe_failed: 0, identity_mismatch: 0, cluster_status: 0, version_missing: 0, version_not_listed: 1,
        version_conflict: 0, version_status_unrecognised: 0, dates_contradict_status: 0, unsupported_version: 0, upgrade_policy_unknown: 0,
      },
      excluded: { outposts_local: 0, connected: 0, deleting: 0, not_found: 0 },
    });
    expect(sumCounts(result.eksExtendedSupport)).toBe(3);
    expect(JSON.stringify(result.eksExtendedSupport)).not.toContain('cluster-placeholder');
  });
});

// ─── Failures ───────────────────────────────────────────────────────────────

describe('EKS extended support: failures (F14, F15)', () => {
  it('F15: no clusters -> complete, nothing found, and no describe or version call', async () => {
    const { result, eks } = await detect({ list: [[]] });
    expect(result).toEqual({ success: true, issues: [], unknownResourceIds: [], endActiveForUnknown: true, eksExtendedSupport: expect.objectContaining({ evaluated: 0, flagged: 0 }) });
    expect(eks.calls).toEqual(['ListClustersCommand']);
  });

  it.each([
    ['denied', accessDenied(), 'permissions'],
    ['throttled', throttled(), 'rate_limited'],
    ['timed out', new AwsCallTimeoutError(1000), 'timeout'],
    ['failed', new Error('boom'), 'error'],
  ])('ListClusters %s -> the whole check fails (%s), never "no clusters"', async (_label, error, reason) => {
    const { result, eks } = await detect({ list: error as Error });
    expect(result).toEqual({ success: false, issues: [], failureReason: reason });
    expect(eks.calls).toEqual(['ListClustersCommand']);
  });

  it('ListClusters stopping at its page cap -> too_many_resources, never "no clusters"', async () => {
    const { result } = await detect({ list: 'incomplete' });
    expect(result).toEqual({ success: false, issues: [], failureReason: 'too_many_resources' });
  });

  it.each([
    ['denied', accessDenied(), 'permissions'],
    ['throttled', throttled(), 'rate_limited'],
    ['failed', new Error('boom'), 'error'],
  ])('DescribeClusterVersions %s with a candidate -> the whole check fails (%s), never "all standard"', async (_label, error, reason) => {
    const { result } = await detect({ clusters: { 'cluster-placeholder-a': cluster('cluster-placeholder-a'), 'cluster-placeholder-b': cluster('cluster-placeholder-b', { version: '1.36' }) }, versions: error as Error });
    expect(result).toEqual({ success: false, issues: [], failureReason: reason });
  });

  it('DescribeClusterVersions incomplete with a candidate -> too_many_resources', async () => {
    const { result } = await detect({ clusters: { 'cluster-placeholder-a': cluster('cluster-placeholder-a') }, versions: 'incomplete' });
    expect(result).toEqual({ success: false, issues: [], failureReason: 'too_many_resources' });
  });

  it('every DescribeCluster denied -> the whole check fails with "permissions"', async () => {
    const { result, eks } = await detect({ list: [['cluster-placeholder-a', 'cluster-placeholder-b']], clusters: { 'cluster-placeholder-a': accessDenied(), 'cluster-placeholder-b': accessDenied() } });
    expect(result).toEqual({ success: false, issues: [], failureReason: 'permissions' });
    expect(sentOf(eks, 'DescribeClusterVersionsCommand')).toEqual([]);
  });

  it('one DescribeCluster denied or failing -> that cluster is couldn\'t check; the other is still flagged', async () => {
    for (const error of [accessDenied(), throttled(), new Error('boom')]) {
      const { result } = await detect({ clusters: { 'cluster-placeholder-a': cluster('cluster-placeholder-a'), 'cluster-placeholder-b': error } });
      expect(ids(result)).toEqual(['cluster-placeholder-a']);
      expect(result.unknownResourceIds).toEqual(['cluster-placeholder-b']);
      expect(result.eksExtendedSupport.couldnt_check.describe_failed).toBe(1);
    }
  });

  it('no EKS client, or the scan\'s account not known -> the check fails before any call', async () => {
    expect(await service.detectEksExtendedSupport({}, HOME, ACCOUNT, NOW)).toEqual({ success: false, issues: [], failureReason: 'error' });
    for (const account of [undefined, '', '12345', 'not-an-account']) {
      const { result, eks } = await detect({ clusters: { 'cluster-placeholder-a': cluster('cluster-placeholder-a') } }, { account });
      expect(result).toEqual({ success: false, issues: [], failureReason: 'error' });
      expect(eks.calls).toEqual([]);
    }
  });
});

// ─── Hygiene ────────────────────────────────────────────────────────────────

describe('EKS extended support: what is stored and logged (F16, F18)', () => {
  it('F16: never the endpoint, certificate, role ARN, VPC configuration, tags or cluster ARN -- in metadata or in logs', async () => {
    const { result } = await detect({
      clusters: { 'cluster-placeholder-a': cluster('cluster-placeholder-a'), 'cluster-placeholder-b': new Error(`failed for ${SECRET_ENDPOINT}`) },
    });
    const stored = JSON.stringify(result);
    const logged = JSON.stringify(errorLog.mock.calls);
    for (const secret of [SECRET_ENDPOINT, SECRET_CA, SECRET_ROLE, SECRET_TAG, 'vpc-placeholder-a', 'subnet-placeholder-a', 'sg-placeholder', `cluster/cluster-placeholder-a`, ACCOUNT]) {
      expect(stored).not.toContain(secret);
      expect(logged).not.toContain(secret);
    }
    expect(Object.keys(result.issues[0].metadata).sort()).toEqual(['eks_extended_support', 'price_per_hour', 'price_published', 'price_region', 'price_source', 'rule', 'rule_version', 'savings_basis']);
    expect(Object.keys(result.issues[0].metadata.eks_extended_support).sort()).toEqual(['cluster_type', 'cluster_version', 'end_of_extended_support_date', 'end_of_standard_support_date', 'evaluated_at', 'region', 'upgrade_policy', 'version_status']);
  });

  it('F18: the inventory (and its $73 placeholder) is never read -- no database call, and the figure is the surcharge, $365.00', async () => {
    const connect = jest.spyOn(pool, 'connect').mockImplementation(() => { throw new Error('the EKS detector must not touch the database'); });
    const { result } = await detect({ clusters: { 'cluster-placeholder-a': cluster('cluster-placeholder-a') } });
    expect(connect).not.toHaveBeenCalled();
    expect(result.issues[0].potentialSavings).toBe(365);
    expect(result.issues[0].metadata.price_per_hour).toBe(0.5);
    expect(JSON.stringify(result.issues[0])).not.toMatch(/\b73\b|0\.10\b|0\.60\b/);
  });
});

// ─── Wiring ─────────────────────────────────────────────────────────────────

describe('EKS extended support: wiring in analyzeAllResources (home region, run record)', () => {
  const OTHER_DETECTORS = [
    'detectLowActivityEC2Instances', 'detectUnusedElasticIPs', 'detectUnattachedEBSVolumes', 'detectGp2ToGp3Migrations',
    'detectS3LifecycleOptimization', 'detectLowUsageLambdaFunctions', 'detectDynamoDBCapacityOptimization',
    'detectDynamoDBOnDemandVsProvisionedOptimization', 'detectReservedInstanceOpportunities', 'detectIdleRDSInstances', 'detectOldEBSSnapshots',
    'detectIdleNatGateways', 'detectUnusedLogGroups',
  ];

  function homeClients(region: string, eks: unknown, regional: jest.Mock) {
    const clients = { enabled: true, region, accountId: ACCOUNT, ec2: {}, rds: {}, s3: {}, lambda: {}, cloudWatch: {}, backup: {}, eks, getEKSClientForRegion: regional };
    jest.spyOn(AWSClientFactory, 'createClients').mockResolvedValue(clients as any);
    jest.spyOn(OptimizationRuleConfigService.prototype, 'resolveEffectiveConfig').mockResolvedValue({ ruleId: 'lambda_low_usage', parameterId: 'max_invocations', value: 10, source: 'default' } as any);
    // C3b: the unused log group check also carries the log retention result (the commit-D stub shape).
    for (const detector of OTHER_DETECTORS) {
      jest.spyOn(service, detector).mockResolvedValue(
        detector === 'detectUnusedLogGroups' ? { success: true, issues: [], logGroupRetention: { success: true, issues: [] } } : { success: true, issues: [] },
      );
    }
  }

  it('the issue is home-region scoped (reconciled in the home region, moved with a home region change)', () => {
    expect(HOME_REGION_SCOPED_ISSUE_LIST).toContain(ISSUE_EKS_EXTENDED_SUPPORT);
  });

  it('runs on the home-region EKS client with the scan\'s account; never a regional EKS client; the finding reaches reconciliation', async () => {
    const regional = jest.fn(() => { throw new Error('a regional EKS client must not be used'); });
    const eks = fakeEks({ clusters: { 'cluster-placeholder-a': cluster('cluster-placeholder-a', {}, 'eu-west-1') } });
    homeClients('eu-west-1', eks, regional);
    const spy = jest.spyOn(service, 'detectEksExtendedSupport');

    const analysis = await costOptimizationService.analyzeAllResources('org-eks-wiring');

    expect(analysis.homeRegion).toBe('eu-west-1');
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0][1]).toBe('eu-west-1');
    expect(spy.mock.calls[0][2]).toBe(ACCOUNT);
    expect(regional).not.toHaveBeenCalled();
    expect(eks.calls).toEqual(['ListClustersCommand', 'DescribeClusterCommand', 'DescribeClusterVersionsCommand']);
    const observation = analysis.observations.find((o) => o.issue === ISSUE_EKS_EXTENDED_SUPPORT)!;
    expect(observation).toMatchObject({ success: true, unknownResourceIds: [], endActiveForUnknown: true, eksExtendedSupport: expect.objectContaining({ evaluated: 1, flagged: 1 }) });
    expect(observation.recommendations).toHaveLength(1);
    expect(observation.recommendations[0]).toMatchObject({
      resource_id: 'cluster-placeholder-a', resource_name: 'cluster-placeholder-a', resource_type: 'EKS', issue: ISSUE_EKS_EXTENDED_SUPPORT,
      aws_region: 'eu-west-1', potential_savings: 365, severity: 'HIGH',
    });
    expect(observation.recommendations[0].metadata!.savings_basis).toContain('the eu-west-1 EKS extended-support hourly list price ($0.50/hour, 730 hours)');

    const check = summarizeDetectors(analysis.observations, true, []).checks.find((c) => c.issue === ISSUE_EKS_EXTENDED_SUPPORT)!;
    expect(check).toMatchObject({ rule_id: 'eks_extended_support', outcome: 'complete', detected: 1, unknown: 0 });
    expect(check.eks_extended_support).toMatchObject({ evaluated: 1, flagged: 1 });
    expect(JSON.stringify(check)).not.toContain('cluster-placeholder');
  });

  it('a failed check carries its failure class to the run record (failure_reason, never error text), with no counts', async () => {
    homeClients('eu-west-1', fakeEks({ list: accessDenied() }), jest.fn());
    const analysis = await costOptimizationService.analyzeAllResources('org-eks-wiring');
    const observation = analysis.observations.find((o) => o.issue === ISSUE_EKS_EXTENDED_SUPPORT)!;
    expect(observation).toMatchObject({ success: false, failureReason: 'permissions', recommendations: [] });
    const check = summarizeDetectors(analysis.observations, true, []).checks.find((c) => c.issue === ISSUE_EKS_EXTENDED_SUPPORT)!;
    expect(check).toMatchObject({ rule_id: 'eks_extended_support', outcome: 'failed', failure_reason: 'permissions' });
    expect(check).not.toHaveProperty('eks_extended_support');
  });

  it('couldn\'t-check clusters reach reconciliation as unknown, with endActiveForUnknown (a finding never outlives its evidence)', async () => {
    homeClients('eu-west-1', fakeEks({ clusters: { 'cluster-placeholder-a': cluster('cluster-placeholder-a', { version: '1.31' }, 'eu-west-1') } }), jest.fn());
    const analysis = await costOptimizationService.analyzeAllResources('org-eks-wiring');
    const observation = analysis.observations.find((o) => o.issue === ISSUE_EKS_EXTENDED_SUPPORT)!;
    expect(observation).toMatchObject({ success: true, recommendations: [], unknownResourceIds: ['cluster-placeholder-a'], endActiveForUnknown: true });
  });
});
