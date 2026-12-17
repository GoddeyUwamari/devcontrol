/**
 * C3b (review N-1, plan §7): log retention (Rule A) findings in the existing
 * occurrence lifecycle, from the real detector to stored rows. The real
 * detectLogGroups() runs on fake CloudWatch Logs / CloudWatch clients (no AWS
 * SDK client, no network); its two results become observations exactly as
 * analyzeAllResources() builds them, and each scan is reconciled under a real
 * scan lease and its own cost_analysis_runs row.
 *
 * One log group walks the lifecycle: open -> resolved -> still detected (no new
 * ACTIVE row; the detection recorded under the run) -> couldn't check (Rule B
 * undecided, so Rule A unknown: the decision stays open, recorded as unknown)
 * -> yields to Rule B (absent from Rule A's present and unknown lists: the Rule
 * A occurrence ends, and the unused card is inserted). A second group with an
 * ACTIVE Rule A row shows that row removed on couldn't check
 * (endActiveForUnknown) and on yielding.
 *
 * Live database. Placeholder names and synthetic sizes only.
 */
import { Pool } from 'pg';
import { CostRecommendationsRepository } from '../cost-recommendations.repository';
import { ISSUE_CLOUDWATCH_LOG_GROUP_NO_RETENTION, ISSUE_CLOUDWATCH_LOG_GROUP_UNUSED } from '../../config/optimization-rules';
import { BYTES_PER_GB } from '../../config/cloudwatch-logs-size';
import type { DetectorObservation } from '../../services/cost-optimization.service';
import type { CreateRecommendationRequest } from '../../types';
import costOptimizationService from '../../services/cost-optimization.service';
import { logGroupUnusedWindow } from '../../services/cloudwatch-logs-unused-evaluation';
import { summarizeDetectors } from '../../services/cost-analysis-outcome';
import { TestLeases } from '../../services/__tests__/helpers/scan-source';
import { fakeClient } from '../../services/__tests__/helpers/low-activity-aws';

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
const DAY = 24 * 3_600_000;
const NOW = new Date('2026-12-16T12:00:00.000Z');
const WINDOW = logGroupUnusedWindow(NOW);
const OLD = WINDOW.start.getTime() - 30 * DAY;
const BEFORE = WINDOW.start.getTime() - 5 * DAY;

const WALKER = '/placeholder/c3b-lifecycle';
const OTHER = '/placeholder/c3b-lifecycle-other';
const RETENTION = ISSUE_CLOUDWATCH_LOG_GROUP_NO_RETENTION;
const UNUSED = ISSUE_CLOUDWATCH_LOG_GROUP_UNUSED;

const service = costOptimizationService as unknown as {
  detectLogGroups(clients: unknown, region: string, now?: Date): Promise<{ unused: DetectorResultView; retention: DetectorResultView }>;
};
interface DetectorResultView {
  success: boolean;
  failureReason?: DetectorObservation['failureReason'];
  issues: Array<{ resourceId: string; resourceName: string; resourceType: string; issue: string; description: string; potentialSavings: number; severity: CreateRecommendationRequest['severity']; awsRegion: string; metadata: Record<string, unknown> }>;
  unknownResourceIds?: string[];
  endActiveForUnknown?: boolean;
  runUnknownCount?: number;
  cloudwatchLogsUnused?: DetectorObservation['cloudwatchLogsUnused'];
  cloudwatchLogsRetention?: DetectorObservation['cloudwatchLogsRetention'];
}

/** What Rule B sees for a group this scan: ingesting (not unused), quiet (unused), or a failed metric read (undecided). */
type GroupState = 'active' | 'unused' | 'undecided';

async function insertOrg(): Promise<string> {
  const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const { rows } = await pool.query(
    `INSERT INTO organizations (name, slug, display_name, subscription_tier, subscription_status) VALUES ($1, $2, $1, 'free', 'free') RETURNING id`,
    [`C3b Lifecycle ${suffix}`, `c3b-lifecycle-${suffix}`]
  );
  createdOrgIds.push(rows[0].id);
  await leases.hold(rows[0].id);
  return rows[0].id;
}

const toRequest = (issue: DetectorResultView['issues'][number]): CreateRecommendationRequest => ({
  resource_id: issue.resourceId, resource_name: issue.resourceName, resource_type: issue.resourceType, issue: issue.issue,
  description: issue.description, potential_savings: issue.potentialSavings, severity: issue.severity, aws_region: issue.awsRegion, metadata: issue.metadata,
});

/** One scan: the real detector over fake clients, both observations as analyzeAllResources builds them, reconciled under a run row. */
async function scan(orgId: string, states: Record<string, GroupState>) {
  const groups = Object.keys(states).map((name) => ({ logGroupName: name, creationTime: OLD, storedBytes: 100 * BYTES_PER_GB, logGroupClass: 'STANDARD' }));
  const cloudWatchLogs = fakeClient((command: { constructor: { name: string } }) => {
    if (command.constructor.name === 'DescribeLogGroupsCommand') return { logGroups: groups };
    if (command.constructor.name === 'DescribeLogStreamsCommand') return { logStreams: [{ lastEventTimestamp: BEFORE, lastIngestionTime: BEFORE }] };
    throw new Error(`unexpected ${command.constructor.name}`);
  });
  const cloudWatch = fakeClient((command: { input: { MetricDataQueries?: Array<{ Id: string; MetricStat?: { Metric?: { Dimensions?: Array<{ Value?: string }> } } }> } }) => ({
    MetricDataResults: (command.input.MetricDataQueries ?? []).map((q) => {
      const state = states[q.MetricStat?.Metric?.Dimensions?.[0]?.Value ?? ''];
      if (state === 'undecided') return { Id: q.Id, Timestamps: [], Values: [], StatusCode: 'Forbidden' };
      if (state === 'active') return { Id: q.Id, Timestamps: [new Date(WINDOW.start.getTime() + DAY)], Values: [1], StatusCode: 'Complete' };
      return { Id: q.Id, Timestamps: [], Values: [], StatusCode: 'Complete' };
    }),
  }));
  const { unused, retention } = await service.detectLogGroups({ cloudWatchLogs, cloudWatch }, HOME, NOW);
  const observations: DetectorObservation[] = [
    {
      issue: UNUSED, success: unused.success, failureReason: unused.failureReason, recommendations: unused.issues.map(toRequest),
      unknownResourceIds: unused.unknownResourceIds, endActiveForUnknown: unused.endActiveForUnknown, cloudwatchLogsUnused: unused.cloudwatchLogsUnused,
    },
    {
      issue: RETENTION, success: retention.success, failureReason: retention.failureReason, recommendations: retention.issues.map(toRequest),
      unknownResourceIds: retention.unknownResourceIds, endActiveForUnknown: retention.endActiveForUnknown,
      runUnknownCount: retention.runUnknownCount, cloudwatchLogsRetention: retention.cloudwatchLogsRetention,
    },
  ];
  const { rows: run } = await pool.query(
    `INSERT INTO cost_analysis_runs (organization_id, status, source, checks, lease_acquired_at, created_at, completed_at)
     VALUES ($1, 'completed', 'discovery', $2::jsonb, NOW(), NOW(), NOW()) RETURNING id`,
    [orgId, JSON.stringify(summarizeDetectors(observations, true, []).checks)]
  );
  const runId = run[0].id as string;
  const result = await repository.reconcileActiveRecommendations(orgId, observations, { homeRegion: HOME }, leases.of(orgId), runId);
  return { runId, unused, retention, counts: result.counts };
}

const rows = async (orgId: string) => (await pool.query(
  `SELECT resource_id, issue, status, occurrence_ended_at IS NOT NULL AS ended FROM cost_recommendations
    WHERE organization_id = $1`, [orgId])).rows.map((r) => `${r.resource_id} ${r.issue} ${r.status}${r.ended ? ' ended' : ''}`).sort();
const detections = async (orgId: string) => (await pool.query(
  `SELECT resource_id, issue, outcome, run_id FROM cost_finding_detections WHERE organization_id = $1 ORDER BY resource_id, issue`, [orgId])).rows;
const resolve = (orgId: string, resourceId: string) =>
  pool.query(`UPDATE cost_recommendations SET status = 'RESOLVED', updated_at = NOW() WHERE organization_id = $1 AND resource_id = $2 AND issue = $3 AND status = 'ACTIVE'`, [orgId, resourceId, RETENTION]);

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

describe('C3b: a log retention finding through the occurrence lifecycle (live database)', () => {
  it('open -> resolved -> still detected -> couldn\'t check -> yields to the unused card', async () => {
    const org = await insertOrg();

    // 1. Open: both groups are ingesting (Rule B: not unused) and never expire, so Rule A flags both.
    const first = await scan(org, { [WALKER]: 'active', [OTHER]: 'active' });
    expect(first.retention.issues.map((i) => i.resourceId).sort()).toEqual([WALKER, OTHER].sort());
    expect(first.counts).toMatchObject({ detected: 2, new: 2, persisted: 2 });
    expect(await rows(org)).toEqual([`${WALKER} ${RETENTION} ACTIVE`, `${OTHER} ${RETENTION} ACTIVE`].sort());

    // 2. Resolved, and the next scan still flags it: no new ACTIVE row; the detection is recorded under that run.
    await resolve(org, WALKER);
    const second = await scan(org, { [WALKER]: 'active', [OTHER]: 'active' });
    expect(second.counts).toMatchObject({ detected: 2, persisted: 1, refreshed: 1, suppressedResolved: 1 });
    expect(await rows(org)).toEqual([`${WALKER} ${RETENTION} RESOLVED`, `${OTHER} ${RETENTION} ACTIVE`].sort());
    expect(await detections(org)).toEqual([{ resource_id: WALKER, issue: RETENTION, outcome: 'detected', run_id: second.runId }]);

    // 3. Couldn't check: Rule B can't decide (a failed metric read), so Rule A reports couldn't check (plan Q1).
    //    The decision stays open and is recorded as unknown under the run; the other group's ACTIVE row is removed.
    const third = await scan(org, { [WALKER]: 'undecided', [OTHER]: 'undecided' });
    expect(third.retention.issues).toEqual([]);
    expect(third.retention.unknownResourceIds?.slice().sort()).toEqual([WALKER, OTHER].sort());
    expect(third.unused.issues).toEqual([]);
    expect(await rows(org)).toEqual([`${WALKER} ${RETENTION} RESOLVED`]);
    expect(await detections(org)).toEqual([{ resource_id: WALKER, issue: RETENTION, outcome: 'unknown', run_id: third.runId }]);

    // 4. Yields to Rule B: both groups are now unused. Rule A lists neither as present nor unknown, so its
    //    resolved occurrence ends; the unused cards are inserted. Never two cards for one log group (ruling D8).
    const fourth = await scan(org, { [WALKER]: 'unused', [OTHER]: 'unused' });
    expect(fourth.retention.issues).toEqual([]);
    expect(fourth.retention.unknownResourceIds).toEqual([]);
    expect(fourth.retention.cloudwatchLogsRetention?.yielded.unused).toBe(2);
    expect(fourth.unused.issues.map((i) => i.resourceId).sort()).toEqual([WALKER, OTHER].sort());
    expect(await rows(org)).toEqual([
      `${WALKER} ${UNUSED} ACTIVE`,
      `${WALKER} ${RETENTION} RESOLVED ended`,
      `${OTHER} ${UNUSED} ACTIVE`,
    ].sort());
  });

  it('an ACTIVE log retention row is removed when its group yields to the unused card', async () => {
    const org = await insertOrg();
    await scan(org, { [OTHER]: 'active' });
    expect(await rows(org)).toEqual([`${OTHER} ${RETENTION} ACTIVE`]);
    await scan(org, { [OTHER]: 'unused' });
    expect(await rows(org)).toEqual([`${OTHER} ${UNUSED} ACTIVE`]);
  });
});
