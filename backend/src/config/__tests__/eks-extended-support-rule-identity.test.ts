/**
 * EKS extended support: the rule's identity is pinned, like C2's
 * (c2-rule-identity.test.ts). Every finding stores the rule verbatim with
 * rule_version, so changing the evidence, the decision order, the policy gate
 * or the savings basis without bumping `version` would make old and new
 * findings claim the same rule. Add a pinned entry (never edit one) when the
 * rule changes.
 *
 * Also pins the regional extended-support price table: every value as
 * published in AWS's AmazonEKS price list, version 20261111153557
 * (2026-11-11T15:35:57Z), SKU ExtendedSupport / HAExtended /
 * <region>-AmazonEKS-Hours:extendedSupport -- Stage A evidence
 * eks-extended-support-evidence/eks-cluster-hour-prices.tsv -- and its lookup,
 * which never answers with another region's price, a single constant, 0 or a
 * non-number.
 */
import { EKS_EXTENDED_SUPPORT_RULE, EKS_RESOURCE_TYPE } from '../eks-extended-support-rule';
import {
  EKS_EXTENDED_SUPPORT_HOURLY_PRICE_SOURCE,
  EKS_EXTENDED_SUPPORT_HOURLY_USD_BY_REGION,
  NAT_GATEWAY_HOURLY_USD_BY_REGION,
  eksExtendedSupportHourlyPrice,
  regionalHourlyPrice,
} from '../aws-pricing';
import { OPTIMIZATION_RULE_SERVICES } from '../optimization-rules';
import { REGION_NAME_PATTERN } from '../../services/region-list';

const PINNED: Record<number, unknown> = {
  1: {
    id: 'eks_extended_support',
    version: 1,
    scope: { region: 'home', listing: 'eks:ListClusters', describe: 'eks:DescribeCluster' },
    version_evidence: {
      source: 'eks:DescribeClusterVersions',
      include_all: true,
      cluster_type: 'eks',
      status_field: 'versionStatus',
      deprecated_status_field: 'never_read',
      join: 'exact_version_string',
      on_missing_or_conflicting_row: 'couldnt_check',
    },
    dates: { role: 'consistency_check_only', clock: 'utc_instant', extended_period: 'end_of_standard <= now < end_of_extended', on_contradiction: 'couldnt_check' },
    decisions: {
      excluded: ['outposts_local', 'connected', 'deleting', 'not_found'],
      evaluated_cluster_status: 'ACTIVE',
      flagged: { version_status: 'EXTENDED_SUPPORT', upgrade_policy: 'EXTENDED' },
      not_flagged: { version_status: 'STANDARD_SUPPORT', upgrade_policy_standard: 'STANDARD' },
      unsupported: 'couldnt_check',
      upgrade_policy_missing_or_unrecognised: 'couldnt_check',
    },
    savings: {
      basis: 'estimate',
      price: 'regional_eks_extended_support_hourly',
      hours_per_month: 730,
      missing_price: 'no_estimate',
      excludes: ['standard_cluster_fee', 'nodes', 'upgrade_work'],
    },
  },
};

// AmazonEKS price list 20261111153557, extended-support SKU, "extended USD/h" column of
// eks-cluster-hour-prices.tsv: every commercial region. GovCloud (us-gov-east-1, us-gov-west-1)
// is in the price list too but is never a home region here, as in the NAT table.
const PUBLISHED_EXTENDED_SUPPORT_USD_PER_HOUR: Record<string, number> = {
  'af-south-1': 0.5, 'ap-east-1': 0.5, 'ap-east-2': 0.5,
  'ap-northeast-1': 0.5, 'ap-northeast-2': 0.5, 'ap-northeast-3': 0.5,
  'ap-south-1': 0.5, 'ap-south-2': 0.5,
  'ap-southeast-1': 0.5, 'ap-southeast-2': 0.5, 'ap-southeast-3': 0.5, 'ap-southeast-4': 0.5,
  'ap-southeast-5': 0.5, 'ap-southeast-6': 0.5, 'ap-southeast-7': 0.5,
  'ca-central-1': 0.5, 'ca-west-1': 0.5,
  'eu-central-1': 0.5, 'eu-central-2': 0.5, 'eu-north-1': 0.5,
  'eu-south-1': 0.5, 'eu-south-2': 0.5,
  'eu-west-1': 0.5, 'eu-west-2': 0.5, 'eu-west-3': 0.5,
  'il-central-1': 0.5, 'me-central-1': 0.5, 'me-south-1': 0.5, 'mx-central-1': 0.5,
  'sa-east-1': 0.5,
  'us-east-1': 0.5, 'us-east-2': 0.5, 'us-west-1': 0.5, 'us-west-2': 0.5,
};

describe('EKS_EXTENDED_SUPPORT_RULE identity', () => {
  it('matches the pinned definition of its version exactly (bump the version on any change)', () => {
    expect(EKS_EXTENDED_SUPPORT_RULE.id).toBe('eks_extended_support');
    expect(JSON.parse(JSON.stringify(EKS_EXTENDED_SUPPORT_RULE))).toEqual(PINNED[EKS_EXTENDED_SUPPORT_RULE.version]);
  });

  it('cannot be changed at run time', () => {
    expect(Object.isFrozen(EKS_EXTENDED_SUPPORT_RULE)).toBe(true);
    expect(Object.isFrozen(EKS_EXTENDED_SUPPORT_RULE.version_evidence)).toBe(true);
    expect(Object.isFrozen(EKS_EXTENDED_SUPPORT_RULE.decisions.excluded)).toBe(true);
    expect(Object.isFrozen(EKS_EXTENDED_SUPPORT_RULE.savings)).toBe(true);
  });

  it('writes the EKS resource type, its catalog service (ruling Q3: cluster name + EKS)', () => {
    expect(EKS_RESOURCE_TYPE).toBe('EKS');
    expect(OPTIMIZATION_RULE_SERVICES).toContain(EKS_RESOURCE_TYPE);
  });
});

describe('regional EKS extended-support hourly price table', () => {
  it('names its source: the price-list version, SKU keys, publication and retrieval dates', () => {
    expect(EKS_EXTENDED_SUPPORT_HOURLY_PRICE_SOURCE).toEqual({
      url: 'https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AmazonEKS/20261111153557/index.json',
      sku: { operation: 'ExtendedSupport', tiertype: 'HAExtended', usagetype_suffix: 'AmazonEKS-Hours:extendedSupport' },
      published: '2026-11-11T15:35:57Z',
      retrieved: '2026-11-30',
    });
  });

  it('holds exactly the 34 commercial regions AWS published a price for, at the published price (the NAT table\'s regions)', () => {
    const table = EKS_EXTENDED_SUPPORT_HOURLY_USD_BY_REGION;
    expect({ ...table }).toEqual(PUBLISHED_EXTENDED_SUPPORT_USD_PER_HOUR);
    expect(Object.keys(table)).toHaveLength(34);
    expect(Object.keys(table).sort()).toEqual(Object.keys(NAT_GATEWAY_HOURLY_USD_BY_REGION).sort());
    for (const region of Object.keys(table)) {
      expect(region).toMatch(REGION_NAME_PATTERN);
      expect(region.startsWith('us-gov-')).toBe(false);
    }
    expect(Object.isFrozen(table)).toBe(true);
  });

  it('answers a region only with its own price, never another region\'s or a default', () => {
    expect(eksExtendedSupportHourlyPrice('us-east-1')).toBe(0.5);
    expect(eksExtendedSupportHourlyPrice('ap-southeast-7')).toBe(0.5);
    for (const region of ['us-gov-west-1', 'us-gov-east-1', 'cn-north-1', 'xx-nowhere-1', 'toString', '__proto__', 'constructor', '']) {
      expect(eksExtendedSupportHourlyPrice(region)).toBeNull();
    }
    expect(eksExtendedSupportHourlyPrice(undefined)).toBeNull();
    expect(eksExtendedSupportHourlyPrice(null)).toBeNull();
  });

  it('a table entry that is 0, negative, NaN, infinite or not a number gives no price (never $0)', () => {
    const table = { 'xx-zero-1': 0, 'xx-neg-1': -0.5, 'xx-nan-1': NaN, 'xx-inf-1': Infinity, 'xx-str-1': '0.5' as unknown as number, 'xx-ok-1': 0.5 };
    for (const region of ['xx-zero-1', 'xx-neg-1', 'xx-nan-1', 'xx-inf-1', 'xx-str-1', 'xx-missing-1']) {
      expect(regionalHourlyPrice(table, region)).toBeNull();
    }
    expect(regionalHourlyPrice(table, 'xx-ok-1')).toBe(0.5);
  });
});
