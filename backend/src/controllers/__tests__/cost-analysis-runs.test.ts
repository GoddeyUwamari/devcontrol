/**
 * Coverage for the manual "Run cost analysis" run-tracking gap fix:
 * POST /api/cost-recommendations/analyze previously left no server-side
 * trace of when it ran or whether it succeeded, unlike the scheduled
 * discovery cron (resource_discovery_jobs). This tests the new
 * cost_analysis_runs table + CostAnalysisRunsRepository +
 * CostRecommendationsController.analyze()'s run-tracking wrapper +
 * GET /api/cost-recommendations/analysis-runs.
 *
 * Same pattern as cost-recommendations-funnel-events.test.ts: real Postgres
 * throughout (including the real, unmocked advisory-lock-guarded
 * reconcileActiveRecommendations() for the concurrency test), with only the
 * AWS-SDK-touching costOptimizationService.analyzeAllResources() mocked.
 */
import { Request, Response } from 'express';
import { Pool } from 'pg';
import { CostRecommendationsController } from '../cost-recommendations.controller';
import { CostRecommendationsRepository } from '../../repositories/cost-recommendations.repository';
import costOptimizationService from '../../services/cost-optimization.service';
import { PlatformAwsCredentialsUnavailableError, PLATFORM_AWS_UNAVAILABLE_MESSAGE } from '../../services/platform-sts';
import type { RecommendationStats } from '../../types';
import { connectPlaceholderAccount, removePlaceholderAccounts } from '../../services/__tests__/helpers/scan-source';
import { brokenConnectionError } from '../../__tests__/helpers/aws-connection-errors';

function dbConfig() {
  return {
    host: process.env.DB_HOST || 'localhost',
    port: parseInt(process.env.DB_PORT || '5432'),
    database: process.env.DB_NAME || 'platform_portal',
    user: process.env.DB_USER || 'postgres',
    password: process.env.DB_PASSWORD || 'postgres',
  };
}

const pool = new Pool(dbConfig());
const createdOrgIds: string[] = [];

function uniqueSuffix(): string {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

async function insertOrg(): Promise<string> {
  const suffix = uniqueSuffix();
  const { rows } = await pool.query(
    `INSERT INTO organizations (name, slug, display_name, subscription_tier, subscription_status)
     VALUES ($1, $2, $3, 'free', 'free')
     RETURNING id`,
    [`Cost Analysis Run Org ${suffix}`, `cost-analysis-run-org-${suffix}`, `Cost Analysis Run Org ${suffix}`]
  );
  createdOrgIds.push(rows[0].id);
  // A scan leases this account and its fences check it (multi-region plan M4b).
  await connectPlaceholderAccount(pool, rows[0].id);
  return rows[0].id as string;
}

async function fetchRuns(orgId: string) {
  const { rows } = await pool.query(
    `SELECT * FROM cost_analysis_runs WHERE organization_id = $1 ORDER BY created_at ASC`,
    [orgId]
  );
  return rows;
}

async function discoveryJobCount(orgId: string): Promise<number> {
  const { rows } = await pool.query(
    `SELECT COUNT(*)::int AS count FROM resource_discovery_jobs WHERE organization_id = $1`,
    [orgId]
  );
  return rows[0].count;
}

function fakeStats(totalPotentialSavings: number, activeRecommendations = 1): RecommendationStats {
  return {
    total_recommendations: activeRecommendations,
    active_recommendations: activeRecommendations,
    total_potential_savings: totalPotentialSavings,
    potential_savings_by_resource_type: {}, potential_savings_ceiling: 0, potential_savings_ceiling_by_resource_type: {}, estimated_findings: 0, unestimated_findings: 0, aws_figure_findings: 0,
    by_severity: { high: 0, medium: 0, low: activeRecommendations },
  };
}

function mockReqRes(organizationId: string, query: any = {}) {
  const req = { user: { organizationId, userId: 'test-user' }, query, params: {}, body: {} } as unknown as Request;
  const json = jest.fn();
  const status = jest.fn().mockReturnValue({ json });
  const res = { json, status } as unknown as Response;
  return { req, res, json, status };
}

afterAll(async () => {
  if (createdOrgIds.length > 0) {
    await removePlaceholderAccounts(pool, createdOrgIds);
    await pool.query('DELETE FROM organizations WHERE id = ANY($1)', [createdOrgIds]);
  }
  await pool.end();
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('CostRecommendationsController.analyze -> cost_analysis_runs tracking', () => {
  it('1. persists correct completion metadata on success', async () => {
    const orgId = await insertOrg();
    const controller = new CostRecommendationsController();

    jest.spyOn(costOptimizationService, 'analyzeAllResources').mockResolvedValue({
      observations: [
        { issue: 'Idle Instance', success: true, recommendations: [] },
        { issue: 'Oversized Instance', success: true, recommendations: [] },
        { issue: 'Unused Elastic IP', success: true, recommendations: [] },
      ],
      riRecommendations: [],
      riSucceeded: true,
    });
    jest.spyOn(CostRecommendationsRepository.prototype, 'reconcileActiveRecommendations').mockResolvedValue({ insertedCount: 3 });
    jest.spyOn(CostRecommendationsRepository.prototype, 'replaceReservedInstanceRecommendations').mockResolvedValue({ deletedCount: 0, insertedCount: 0 });
    jest.spyOn(CostRecommendationsRepository.prototype, 'createBulk').mockResolvedValue(0);
    jest.spyOn(CostRecommendationsRepository.prototype, 'getStats').mockResolvedValue(fakeStats(42.5, 3));

    const { req, res } = mockReqRes(orgId);
    await controller.analyze(req, res);

    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));

    const runs = await fetchRuns(orgId);
    expect(runs).toHaveLength(1);
    expect(runs[0].status).toBe('completed');
    expect(runs[0].recommendations_found).toBe(3);
    expect(parseFloat(runs[0].total_potential_savings)).toBe(42.5);
    expect(runs[0].completed_at).not.toBeNull();
    expect(runs[0].error_message).toBeNull();
  });

  it('1a. C4b-on ON-6: reconciles as the AWS account the analysis read, and answers without it', async () => {
    const orgId = await insertOrg();
    await pool.query(
      `INSERT INTO cost_recommendations (organization_id, resource_id, resource_type, issue, potential_savings, severity, aws_region, metadata, status)
       VALUES ($1, 'i-placeholder', 'EC2', 'EC2 Rightsizing', 0, 'LOW', 'eu-west-1', '{"c4b_server_identity":{"aws_account_id":"111122223333"}}', 'ACTIVE')`,
      [orgId]
    );
    jest.spyOn(costOptimizationService, 'analyzeAllResources').mockResolvedValue({
      observations: [{ issue: 'Oversized Instance', success: true, recommendations: [] }], riRecommendations: [], riSucceeded: true, homeRegion: 'us-east-1', awsAccountId: '444455556666',
    });
    const { req, res } = mockReqRes(orgId);
    await new CostRecommendationsController().analyze(req, res);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
    expect(JSON.stringify((res.json as jest.Mock).mock.calls)).not.toMatch(/444455556666|awsAccountId/);
    expect((await pool.query('SELECT id FROM cost_recommendations WHERE organization_id = $1', [orgId])).rows).toEqual([]);
  });

  it('1b. S3 and DynamoDB ceilings stay out of the run total; each is reported on its own as an upper bound', async () => {
    const orgId = await insertOrg();
    const controller = new CostRecommendationsController();

    jest.spyOn(costOptimizationService, 'analyzeAllResources').mockResolvedValue({ observations: [], riRecommendations: [], riSucceeded: true });
    jest.spyOn(CostRecommendationsRepository.prototype, 'reconcileActiveRecommendations').mockResolvedValue({ insertedCount: 2 });
    jest.spyOn(CostRecommendationsRepository.prototype, 'replaceReservedInstanceRecommendations').mockResolvedValue({ deletedCount: 0, insertedCount: 0 });
    jest.spyOn(CostRecommendationsRepository.prototype, 'createBulk').mockResolvedValue(0);
    jest.spyOn(CostRecommendationsRepository.prototype, 'getStats').mockResolvedValue({
      ...fakeStats(12.4, 2), potential_savings_ceiling: 61.27, potential_savings_ceiling_by_resource_type: { DynamoDB: 20, S3: 41.27 },
    });

    const { req, res } = mockReqRes(orgId);
    await controller.analyze(req, res);

    const body = (res.json as jest.Mock).mock.calls[0][0];
    expect(body.data.totalPotentialSavings).toBe(12.4);
    expect(body.data.totalPotentialSavingsCeiling).toBe(61.27);
    // Placeholder-costs PR 2 (Q-D): the product's savings formatter (formatSavingsCurrency), as the cards show it.
    expect(body.message).toBe(
      'Analysis complete. Found 2 optimization opportunities with estimated potential savings of $12/month. ' +
      'Plus up to $41/month if S3 data qualifies for Standard-IA (upper bound, not included above). ' +
      'Plus up to $20/month if DynamoDB provisioned capacity were cut to its observed peak (upper bound, not included above).'
    );
    const [run] = await fetchRuns(orgId);
    expect(parseFloat(run.total_potential_savings)).toBe(12.4);
  });

  it('2. persists correct failure state when analyzeAllResources() throws, without marking it completed', async () => {
    const orgId = await insertOrg();
    const controller = new CostRecommendationsController();

    jest.spyOn(costOptimizationService, 'analyzeAllResources').mockRejectedValue(brokenConnectionError());

    const { req, res } = mockReqRes(orgId);
    await controller.analyze(req, res);

    expect(res.status).toHaveBeenCalledWith(400);

    const runs = await fetchRuns(orgId);
    expect(runs).toHaveLength(1);
    expect(runs[0].status).toBe('failed');
    expect(runs[0].completed_at).not.toBeNull();
    expect(runs[0].recommendations_found).toBeNull();
    expect(runs[0].total_potential_savings).toBeNull();
    // The failure's code and reference; the safe detail is in the server log (PR-P2 re-check R1).
    expect(runs[0].error_message).toMatch(/^connection_failed DC-[A-Z]{12}$/);
  });

  it('2b. the platform identity unavailable: 503 and "try again", not "no AWS account connected", in the response and the run history', async () => {
    const orgId = await insertOrg();
    const controller = new CostRecommendationsController();
    jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.spyOn(costOptimizationService, 'analyzeAllResources').mockRejectedValue(
      new PlatformAwsCredentialsUnavailableError(new Error('Could not load credentials from any providers'))
    );

    const { req, res, json } = mockReqRes(orgId);
    await controller.analyze(req, res);

    expect(res.status).toHaveBeenCalledWith(503);
    expect(json).toHaveBeenCalledWith({ success: false, error: PLATFORM_AWS_UNAVAILABLE_MESSAGE });

    const { req: listReq, res: listRes, json: listJson } = mockReqRes(orgId);
    await controller.getAnalysisRuns(listReq, listRes);
    const returnedRun = listJson.mock.calls[0][0].data[0];
    expect(returnedRun.status).toBe('failed');
    expect(returnedRun.error_message).toBe(PLATFORM_AWS_UNAVAILABLE_MESSAGE);
  });

  it('3. does not write a resource_discovery_jobs row -- manual analysis is never mislabeled as resource discovery', async () => {
    const orgId = await insertOrg();
    const controller = new CostRecommendationsController();

    jest.spyOn(costOptimizationService, 'analyzeAllResources').mockResolvedValue({ observations: [], riRecommendations: [], riSucceeded: true });
    jest.spyOn(CostRecommendationsRepository.prototype, 'reconcileActiveRecommendations').mockResolvedValue({ insertedCount: 0 });
    jest.spyOn(CostRecommendationsRepository.prototype, 'replaceReservedInstanceRecommendations').mockResolvedValue({ deletedCount: 0, insertedCount: 0 });
    jest.spyOn(CostRecommendationsRepository.prototype, 'createBulk').mockResolvedValue(0);
    jest.spyOn(CostRecommendationsRepository.prototype, 'getStats').mockResolvedValue(fakeStats(0, 0));

    expect(await discoveryJobCount(orgId)).toBe(0);

    const { req, res } = mockReqRes(orgId);
    await controller.analyze(req, res);

    expect(await discoveryJobCount(orgId)).toBe(0);
    expect((await fetchRuns(orgId))).toHaveLength(1);
  });

  it('6. two concurrent manual analyses for the same org each get their own honest, real run record (real advisory lock, not mocked)', async () => {
    const orgId = await insertOrg();
    const controllerA = new CostRecommendationsController();
    const controllerB = new CostRecommendationsController();

    jest.spyOn(costOptimizationService, 'analyzeAllResources').mockResolvedValue({
      observations: [
        { issue: 'Idle Instance', success: true, recommendations: [{ resource_id: `i-${uniqueSuffix()}`, resource_name: 'x', resource_type: 'EC2', issue: 'Idle Instance', description: 'x', potential_savings: 10, severity: 'LOW', aws_region: 'us-east-1', metadata: {} }] },
        { issue: 'Oversized Instance', success: true, recommendations: [] },
        { issue: 'Unused Elastic IP', success: true, recommendations: [] },
      ],
      riRecommendations: [],
      riSucceeded: true,
    });
    // reconcileActiveRecommendations, replaceReservedInstanceRecommendations, getStats
    // all run FOR REAL here (unmocked) -- this is what proves the existing
    // per-org pg_advisory_lock still safely serializes two concurrent manual
    // requests, not just two mocked calls.

    const first = mockReqRes(orgId);
    const second = mockReqRes(orgId);

    await Promise.all([
      controllerA.analyze(first.req, first.res),
      controllerB.analyze(second.req, second.res),
    ]);

    expect(first.res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
    expect(second.res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));

    const runs = await fetchRuns(orgId);
    expect(runs).toHaveLength(2);
    expect(runs.every((r) => r.status === 'completed')).toBe(true);

    // Real reconciliation ran twice with identical findings -- the second
    // call's insert is suppressed by idx_cost_recommendations_active_identity's
    // ON CONFLICT DO NOTHING, so exactly one ACTIVE row survives, not two --
    // the same real safety property cost-recommendations-occurrence-lifecycle
    // .test.ts already covers, now proven to hold with the run-tracking wrapper
    // around it too.
    const { rows: activeRows } = await pool.query(
      `SELECT COUNT(*)::int AS count FROM cost_recommendations WHERE organization_id = $1 AND status = 'ACTIVE'`,
      [orgId]
    );
    expect(activeRows[0].count).toBe(1);
  });
});

describe('CostRecommendationsController.getAnalysisRuns', () => {
  it('returns a sanitized error message, never the raw stored error', async () => {
    const orgId = await insertOrg();
    const controller = new CostRecommendationsController();

    jest.spyOn(costOptimizationService, 'analyzeAllResources').mockRejectedValue(
      new Error('AccessDenied: arn:aws:iam::123456789012:role/secret-role is not authorized to perform: ec2:DescribeInstances')
    );

    const { req: analyzeReq, res: analyzeRes } = mockReqRes(orgId);
    await controller.analyze(analyzeReq, analyzeRes);

    // Confirm the raw, sensitive detail really did land in the DB column
    // (server-side diagnostics still work)...
    const runs = await fetchRuns(orgId);
    expect(runs[0].error_message).toContain('arn:aws:iam::123456789012');

    // ...but the read endpoint the frontend calls never echoes it back.
    const { req: listReq, res: listRes, json } = mockReqRes(orgId);
    await controller.getAnalysisRuns(listReq, listRes);

    expect(json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
    const responseBody = json.mock.calls[0][0];
    const returnedRun = responseBody.data[0];
    expect(returnedRun.status).toBe('failed');
    expect(JSON.stringify(returnedRun)).not.toContain('arn:aws:iam');
    expect(JSON.stringify(returnedRun)).not.toContain('123456789012');
    expect(returnedRun.error_message).toBe('The analysis did not complete due to an unexpected error.');
  });

  it('orders latest-first and scopes strictly to the requesting organization', async () => {
    const orgA = await insertOrg();
    const orgB = await insertOrg();
    const controller = new CostRecommendationsController();

    jest.spyOn(costOptimizationService, 'analyzeAllResources').mockResolvedValue({ observations: [], riRecommendations: [], riSucceeded: true });
    jest.spyOn(CostRecommendationsRepository.prototype, 'reconcileActiveRecommendations').mockResolvedValue({ insertedCount: 0 });
    jest.spyOn(CostRecommendationsRepository.prototype, 'replaceReservedInstanceRecommendations').mockResolvedValue({ deletedCount: 0, insertedCount: 0 });
    jest.spyOn(CostRecommendationsRepository.prototype, 'createBulk').mockResolvedValue(0);
    jest.spyOn(CostRecommendationsRepository.prototype, 'getStats').mockResolvedValue(fakeStats(0, 0));

    await controller.analyze(mockReqRes(orgA).req, mockReqRes(orgA).res);
    await new Promise((r) => setTimeout(r, 10));
    await controller.analyze(mockReqRes(orgA).req, mockReqRes(orgA).res);
    await controller.analyze(mockReqRes(orgB).req, mockReqRes(orgB).res);

    const { req, res, json } = mockReqRes(orgA);
    await controller.getAnalysisRuns(req, res);
    const data = json.mock.calls[0][0].data;

    expect(data).toHaveLength(2);
    expect(new Date(data[0].created_at).getTime()).toBeGreaterThanOrEqual(new Date(data[1].created_at).getTime());
  });
});
