/**
 * EKS extended support findings go through the existing occurrence lifecycle
 * unchanged (no new table, column or schema): one ACTIVE row per (org, cluster
 * name, issue) however many scans find it (dedup); a Resolve/Dismiss decision
 * hides the finding; a cluster the detector could not check loses its ACTIVE
 * row (endActiveForUnknown) while its decision stays open; the issue is
 * reconciled in the home region only; two organizations with the same cluster
 * name keep separate rows (Stage A F17). The run record stores the check's
 * counts by reason with no cluster names, and the stored finding carries its
 * provenance chain.
 *
 * Live database, real reconcile under a real scan lease. Placeholders only.
 */
import { Pool } from 'pg';
import { CostRecommendationsRepository, HOME_REGION_SCOPED_ISSUE_LIST } from '../cost-recommendations.repository';
import { ISSUE_EKS_EXTENDED_SUPPORT } from '../../config/optimization-rules';
import type { DetectorObservation } from '../../services/cost-optimization.service';
import type { CreateRecommendationRequest } from '../../types';
import { TestLeases } from '../../services/__tests__/helpers/scan-source';
import { fakeClient } from '../../services/__tests__/helpers/low-activity-aws';
import costOptimizationService from '../../services/cost-optimization.service';
import { summarizeDetectors } from '../../services/cost-analysis-outcome';

const pool = new Pool({
  host: process.env.DB_HOST || 'localhost',
  port: parseInt(process.env.DB_PORT || '5432'),
  database: process.env.DB_NAME || 'platform_portal',
  user: process.env.DB_USER || 'postgres',
  password: process.env.DB_PASSWORD || 'postgres',
});
const repository = new CostRecommendationsRepository();
const leases = new TestLeases(pool);
const createdOrgIds: string[] = [];
const HOME = 'us-east-1';
const ACCOUNT = '123456789012';

async function insertOrg(): Promise<string> {
  const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const { rows } = await pool.query(
    `INSERT INTO organizations (name, slug, display_name, subscription_tier, subscription_status) VALUES ($1, $2, $1, 'free', 'free') RETURNING id`,
    [`EKS Lifecycle ${suffix}`, `eks-lifecycle-${suffix}`]
  );
  createdOrgIds.push(rows[0].id);
  await leases.hold(rows[0].id);
  return rows[0].id;
}

const eksFinding = (name: string, region = HOME): CreateRecommendationRequest => ({
  resource_id: name, resource_name: name, resource_type: 'EKS', issue: ISSUE_EKS_EXTENDED_SUPPORT, description: 'placeholder',
  potential_savings: 365, severity: 'HIGH', aws_region: region,
  metadata: { rule_version: 1, savings_basis: 'estimated: placeholder extended-support hourly list price' },
});
const eksObservation = (recs: CreateRecommendationRequest[], unknown: string[] = []): DetectorObservation =>
  ({ issue: ISSUE_EKS_EXTENDED_SUPPORT, success: true, recommendations: recs, unknownResourceIds: unknown, endActiveForUnknown: true });

const reconcile = (orgId: string, observations: DetectorObservation[]) =>
  repository.reconcileActiveRecommendations(orgId, observations, { homeRegion: HOME }, leases.of(orgId), null);

const rows = async (orgId: string) => (await pool.query(
  `SELECT resource_id, issue, resource_type, aws_region, status, occurrence_ended_at IS NOT NULL AS ended FROM cost_recommendations
    WHERE organization_id = $1 ORDER BY resource_id, status`, [orgId])).rows;
const decide = (orgId: string, resourceId: string, status: 'RESOLVED' | 'DISMISSED') =>
  pool.query(`UPDATE cost_recommendations SET status = $3, updated_at = NOW() WHERE organization_id = $1 AND resource_id = $2 AND issue = $4 AND status = 'ACTIVE'`, [orgId, resourceId, status, ISSUE_EKS_EXTENDED_SUPPORT]);

beforeEach(() => {
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());
afterAll(async () => {
  await leases.cleanup();
  if (createdOrgIds.length > 0) await pool.query('DELETE FROM organizations WHERE id = ANY($1)', [createdOrgIds]);
  await pool.end();
});

describe('EKS extended support findings in the occurrence lifecycle', () => {
  it('the issue is home-region scoped', () => {
    expect(HOME_REGION_SCOPED_ISSUE_LIST).toContain(ISSUE_EKS_EXTENDED_SUPPORT);
  });

  it('dedup: the same cluster on three scans leaves one ACTIVE row; gone from a successful scan, its occurrence ends', async () => {
    const org = await insertOrg();
    const observations = [eksObservation([eksFinding('cluster-placeholder-a')])];
    expect((await reconcile(org, observations)).counts).toMatchObject({ detected: 1, new: 1, persisted: 1 });
    await reconcile(org, observations);
    expect((await reconcile(org, observations)).counts).toMatchObject({ detected: 1, new: 0, refreshed: 1, persisted: 1 });
    expect(await rows(org)).toEqual([
      { resource_id: 'cluster-placeholder-a', issue: ISSUE_EKS_EXTENDED_SUPPORT, resource_type: 'EKS', aws_region: HOME, status: 'ACTIVE', ended: false },
    ]);
    await reconcile(org, [eksObservation([])]);
    expect((await rows(org)).every((r) => r.ended)).toBe(true);
  });

  it('a decision hides the finding on the next scan', async () => {
    const org = await insertOrg();
    await reconcile(org, [eksObservation([eksFinding('cluster-placeholder-a')])]);
    await decide(org, 'cluster-placeholder-a', 'DISMISSED');
    const again = await reconcile(org, [eksObservation([eksFinding('cluster-placeholder-a')])]);
    expect(again.counts).toMatchObject({ detected: 1, persisted: 0, suppressedDismissed: 1 });
    expect((await rows(org)).filter((r) => r.status === 'ACTIVE')).toEqual([]);
  });

  it('couldn\'t check: the ACTIVE row is removed (endActiveForUnknown); a decision stays open', async () => {
    const org = await insertOrg();
    await reconcile(org, [eksObservation([eksFinding('cluster-placeholder-a'), eksFinding('cluster-placeholder-b')])]);
    await decide(org, 'cluster-placeholder-b', 'RESOLVED');
    await reconcile(org, [eksObservation([], ['cluster-placeholder-a', 'cluster-placeholder-b'])]);
    const after = (await rows(org)).map((r) => [r.resource_id, r.status, r.ended]);
    expect(after).not.toContainEqual(['cluster-placeholder-a', 'ACTIVE', false]);
    expect(after).toContainEqual(['cluster-placeholder-b', 'RESOLVED', false]);
  });

  it('home region only: a row in another region is not this scan\'s to delete or end', async () => {
    const org = await insertOrg();
    await pool.query(
      `INSERT INTO cost_recommendations (organization_id, resource_id, resource_type, issue, potential_savings, severity, status, aws_region)
       VALUES ($1, 'cluster-placeholder-eu', 'EKS', $2, 365, 'HIGH', 'ACTIVE', 'eu-west-1')`,
      [org, ISSUE_EKS_EXTENDED_SUPPORT]
    );
    await reconcile(org, [eksObservation([])]);
    expect((await rows(org)).map((r) => [r.resource_id, r.status, r.ended])).toEqual([['cluster-placeholder-eu', 'ACTIVE', false]]);
  });

  it('F17: two organizations with the same cluster name keep separate rows; one scan never touches the other\'s', async () => {
    const mine = await insertOrg();
    const theirs = await insertOrg();
    await reconcile(theirs, [eksObservation([eksFinding('cluster-placeholder-prod')])]);
    await reconcile(mine, [eksObservation([eksFinding('cluster-placeholder-prod')])]);
    expect((await rows(mine)).map((r) => [r.resource_id, r.status, r.ended])).toEqual([['cluster-placeholder-prod', 'ACTIVE', false]]);
    expect((await rows(theirs)).map((r) => [r.resource_id, r.status, r.ended])).toEqual([['cluster-placeholder-prod', 'ACTIVE', false]]);
    // Mine can't check it, and later doesn't find it: theirs is untouched.
    await reconcile(mine, [eksObservation([], ['cluster-placeholder-prod'])]);
    await reconcile(mine, [eksObservation([])]);
    expect((await rows(theirs)).map((r) => [r.resource_id, r.status, r.ended])).toEqual([['cluster-placeholder-prod', 'ACTIVE', false]]);
  });
});

describe('EKS extended support on the run record and the stored finding', () => {
  it('stores counts by reason with no cluster names; the finding keeps cluster -> version -> status -> price -> estimate', async () => {
    const org = await insertOrg();
    const service = costOptimizationService as any;
    const arn = (name: string) => `arn:aws:eks:${HOME}:${ACCOUNT}:cluster/${name}`;
    const clusters: Record<string, unknown> = {
      'cluster-placeholder-ext': { name: 'cluster-placeholder-ext', arn: arn('cluster-placeholder-ext'), status: 'ACTIVE', version: '1.32', upgradePolicy: { supportType: 'EXTENDED' } },
      'cluster-placeholder-std': { name: 'cluster-placeholder-std', arn: arn('cluster-placeholder-std'), status: 'ACTIVE', version: '1.36', upgradePolicy: { supportType: 'EXTENDED' } },
      'cluster-placeholder-old': { name: 'cluster-placeholder-old', arn: arn('cluster-placeholder-old'), status: 'ACTIVE', version: '1.31', upgradePolicy: { supportType: 'EXTENDED' } },
    };
    const eks = fakeClient((command: any) => {
      const name = command.constructor.name;
      if (name === 'ListClustersCommand') return { clusters: Object.keys(clusters) };
      if (name === 'DescribeClusterCommand') return { cluster: clusters[command.input.name] };
      return { clusterVersions: [
        { clusterVersion: '1.36', clusterType: 'eks', versionStatus: 'STANDARD_SUPPORT' },
        { clusterVersion: '1.32', clusterType: 'eks', versionStatus: 'EXTENDED_SUPPORT', endOfStandardSupportDate: new Date('2026-03-23T00:00:00Z'), endOfExtendedSupportDate: new Date('2027-03-23T00:00:00Z') },
        { clusterVersion: '1.31', clusterType: 'eks', versionStatus: 'UNSUPPORTED', endOfExtendedSupportDate: new Date('2026-11-26T00:00:00Z') },
      ] };
    });
    const result = await service.detectEksExtendedSupport({ eks }, HOME, ACCOUNT, new Date('2026-11-30T12:00:00Z'));

    const toRequest = (issue: any): CreateRecommendationRequest => ({
      resource_id: issue.resourceId, resource_name: issue.resourceName, resource_type: issue.resourceType, issue: issue.issue,
      description: issue.description, potential_savings: issue.potentialSavings, severity: issue.severity, aws_region: issue.awsRegion, metadata: issue.metadata,
    });
    const observations: DetectorObservation[] = [
      { issue: ISSUE_EKS_EXTENDED_SUPPORT, success: result.success, recommendations: result.issues.map(toRequest), unknownResourceIds: result.unknownResourceIds, endActiveForUnknown: result.endActiveForUnknown, eksExtendedSupport: result.eksExtendedSupport },
    ];
    const { rows: inserted } = await pool.query(
      `INSERT INTO cost_analysis_runs (organization_id, status, source, checks, lease_acquired_at, created_at, completed_at)
       VALUES ($1, 'completed', 'discovery', $2::jsonb, NOW(), NOW(), NOW()) RETURNING id`,
      [org, JSON.stringify(summarizeDetectors(observations, true, []).checks)]
    );
    await repository.reconcileActiveRecommendations(org, observations, { homeRegion: HOME }, leases.of(org), inserted[0].id);

    const { rows: stored } = await pool.query('SELECT checks FROM cost_analysis_runs WHERE id = $1', [inserted[0].id]);
    const check = stored[0].checks.find((c: any) => c.issue === ISSUE_EKS_EXTENDED_SUPPORT);
    expect(check).toMatchObject({ rule_id: 'eks_extended_support', outcome: 'complete', detected: 1, unknown: 1 });
    expect(check.eks_extended_support).toMatchObject({ evaluated: 3, flagged: 1, not_flagged: { standard_support: 1 } });
    expect(check.eks_extended_support.couldnt_check.unsupported_version).toBe(1);
    expect(JSON.stringify(stored[0].checks)).not.toMatch(/cluster-placeholder|arn:aws/);

    const { rows: recs } = await pool.query(`SELECT resource_id, resource_type, aws_region, potential_savings, severity, metadata FROM cost_recommendations WHERE organization_id = $1`, [org]);
    expect(recs).toHaveLength(1);
    expect(recs[0]).toMatchObject({ resource_id: 'cluster-placeholder-ext', resource_type: 'EKS', aws_region: HOME, severity: 'HIGH' });
    expect(Number(recs[0].potential_savings)).toBe(365);
    expect(recs[0].metadata.eks_extended_support).toMatchObject({ region: HOME, cluster_version: '1.32', version_status: 'EXTENDED_SUPPORT', upgrade_policy: 'EXTENDED' });
    expect(recs[0].metadata).toMatchObject({ price_per_hour: 0.5, price_region: HOME, rule_version: 1 });
    expect(recs[0].metadata.savings_basis).toMatch(/^estimated: the us-east-1 EKS extended-support hourly list price \(\$0\.50\/hour, 730 hours\)/);
  });
});
