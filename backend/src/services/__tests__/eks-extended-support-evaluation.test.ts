/**
 * EKS extended support: the pure pieces of eks-extended-support-evaluation.ts
 * on their own -- the price text, the ARN parser, the version index, the date
 * check and the description. The detector's behaviour end to end is in
 * cost-optimization-eks-extended-support.test.ts. Placeholders only.
 */
import {
  datesContradictStatus,
  eksExtendedSupportDescription,
  eksExtendedSupportSavings,
  eksExtendedSupportSavingsBasis,
  eksVersionRowsByVersion,
  parseEksClusterArn,
  usdPerHour,
} from '../eks-extended-support-evaluation';

describe('usdPerHour: at least two decimals, never fewer than the price has', () => {
  it.each([
    [0.5, '$0.50'],
    [1, '$1.00'],
    [0.045, '$0.045'],
    [0.05015, '$0.05015'],
    [0.6, '$0.60'],
  ])('%p -> %s', (price, text) => {
    expect(usdPerHour(price)).toBe(text);
  });
});

describe('eksExtendedSupportSavings', () => {
  it('the region\'s own price x 730, rounded to cents; no price -> no estimate (never 0, never another region)', () => {
    expect(eksExtendedSupportSavings('us-east-1')).toEqual({ kind: 'estimate', pricePerHour: 0.5, monthly: 365 });
    expect(eksExtendedSupportSavings('ap-southeast-7')).toEqual({ kind: 'estimate', pricePerHour: 0.5, monthly: 365 });
    expect(eksExtendedSupportSavings('us-gov-west-1')).toEqual({ kind: 'none', note: 'no_price_for_region' });
  });

  it('the basis copy, exactly (Stage A §9 with ruling Q7: actual region, $0.50)', () => {
    expect(eksExtendedSupportSavingsBasis('ca-central-1', 0.5)).toBe('estimated: the ca-central-1 EKS extended-support hourly list price ($0.50/hour, 730 hours) for a cluster whose Kubernetes version AWS lists as in extended support; the standard cluster fee, nodes and upgrade work are not included; not billed cost');
  });
});

describe('parseEksClusterArn', () => {
  it('reads partition, region, account and name; anything else is null', () => {
    expect(parseEksClusterArn('arn:aws:eks:us-east-1:123456789012:cluster/cluster-placeholder-a')).toEqual({ partition: 'aws', region: 'us-east-1', accountId: '123456789012', name: 'cluster-placeholder-a' });
    for (const bad of [undefined, null, '', 'arn:aws:eks:us-east-1:123456789012:nodegroup/x/y/z', 'arn:aws:eks:us-east-1:12345:cluster/x', 'arn:aws:ecs:us-east-1:123456789012:cluster/x', 42]) {
      expect(parseEksClusterArn(bad)).toBeNull();
    }
  });
});

describe('eksVersionRowsByVersion', () => {
  it('keeps only clusterType "eks", keyed by the exact version string', () => {
    const rows = eksVersionRowsByVersion([
      { clusterVersion: '1.32', clusterType: 'eks', versionStatus: 'EXTENDED_SUPPORT' },
      { clusterVersion: '1.32', clusterType: 'other', versionStatus: 'STANDARD_SUPPORT' },
      { clusterVersion: '1.3', clusterType: 'eks', versionStatus: 'STANDARD_SUPPORT' },
      { clusterType: 'eks', versionStatus: 'STANDARD_SUPPORT' },
    ]);
    expect([...rows.keys()].sort()).toEqual(['1.3', '1.32']);
    expect(rows.get('1.32')).toHaveLength(1);
    expect(rows.get('1.30')).toBeUndefined();
  });
});

describe('datesContradictStatus (UTC instants)', () => {
  const at = new Date('2026-11-30T12:00:00.000Z');
  const before = new Date(at.getTime() - 1);
  const after = new Date(at.getTime() + 1);

  it('STANDARD_SUPPORT: contradicted from the end of standard support (inclusive)', () => {
    expect(datesContradictStatus('STANDARD_SUPPORT', { endOfStandardSupportDate: after }, at)).toBe(false);
    expect(datesContradictStatus('STANDARD_SUPPORT', { endOfStandardSupportDate: at }, at)).toBe(true);
    expect(datesContradictStatus('STANDARD_SUPPORT', { endOfExtendedSupportDate: before }, at)).toBe(true);
  });

  it('EXTENDED_SUPPORT: consistent in [end of standard, end of extended)', () => {
    expect(datesContradictStatus('EXTENDED_SUPPORT', { endOfStandardSupportDate: at, endOfExtendedSupportDate: after }, at)).toBe(false);
    expect(datesContradictStatus('EXTENDED_SUPPORT', { endOfStandardSupportDate: after }, at)).toBe(true);
    expect(datesContradictStatus('EXTENDED_SUPPORT', { endOfExtendedSupportDate: at }, at)).toBe(true);
    expect(datesContradictStatus('EXTENDED_SUPPORT', {}, at)).toBe(false);
  });

  it('UNSUPPORTED: contradicted only while extended support has not ended', () => {
    expect(datesContradictStatus('UNSUPPORTED', { endOfExtendedSupportDate: at }, at)).toBe(false);
    expect(datesContradictStatus('UNSUPPORTED', { endOfExtendedSupportDate: after }, at)).toBe(true);
  });

  it('a date that is not a valid time is a contradiction', () => {
    expect(datesContradictStatus('EXTENDED_SUPPORT', { endOfStandardSupportDate: new Date('x') }, at)).toBe(true);
    expect(datesContradictStatus('EXTENDED_SUPPORT', { endOfExtendedSupportDate: '2027-01-01' as unknown as Date }, at)).toBe(true);
  });
});

describe('eksExtendedSupportDescription', () => {
  it('the approved copy with the dates AWS returned, formatted in UTC; never a target version or a billing claim', () => {
    // 2026-03-23T00:00Z is still Mar 22 in US time zones: the date must be read in UTC.
    const text = eksExtendedSupportDescription('1.32', { endOfStandardSupportDate: new Date('2026-03-23T00:00:00Z'), endOfExtendedSupportDate: new Date('2027-03-23T00:00:00Z') });
    expect(text).toBe('Runs Kubernetes 1.32. AWS lists 1.32 as in extended support (standard support ended Mar 23, 2026; extended support ends Mar 23, 2027). AWS charges an extra hourly fee for clusters in extended support. The fee stops when the control plane runs a version in standard support.');
    expect(eksExtendedSupportDescription('1.33', { endOfExtendedSupportDate: new Date('2027-07-29T00:00:00Z') })).toBe('Runs Kubernetes 1.33. AWS lists 1.33 as in extended support (extended support ends Jul 29, 2027). AWS charges an extra hourly fee for clusters in extended support. The fee stops when the control plane runs a version in standard support.');
    expect(text).not.toMatch(/upgrade to|you are being billed|guarantee/i);
  });
});
