/**
 * GET /api/platform/costs/fargate (StatsController.getFargateSpend):
 *   - flag off: 503 FARGATE_SPEND_NOT_ENABLED and the service is never called;
 *   - flag on: the breakdown, unchanged; no connected account -> data null with
 *     reason not_connected; ambiguous account -> 409; any other failure -> 502
 *     (never an empty or $0 breakdown), including a call refused by the
 *     negative cache after a failed read (FARGATE_SPEND_RECENTLY_FAILED, M-3).
 * The route itself: authentication only, like /costs/trend and /costs/summary.
 * No AWS and no database: the cost service is stubbed. Figures are fixtures.
 */
import fs from 'fs';
import path from 'path';
import { Request, Response } from 'express';
import { StatsController } from '../stats.controller';
import awsCostService from '../../services/aws-cost.service';
import { FARGATE_SPEND_BREAKDOWN_ENABLED_ENV } from '../../config/fargate-spend';
import { AWS_ACCOUNT_AMBIGUOUS_MESSAGE, AwsAccountAmbiguousError } from '../../repositories/aws-accounts.repository';
import { FARGATE_SPEND_BASIS, FARGATE_SPEND_BUCKETS, type FargateSpend } from '../../services/fargate-spend';
import { NOT_BROKEN, assumeRoleFailure, brokenConnectionError, codedText, noAccountError } from '../../__tests__/helpers/aws-connection-errors';

const ORG_ID = '00000000-0000-0000-0000-0000000000f1';

function mockReqRes(organizationId: string | null = ORG_ID) {
  const req = { user: organizationId ? { organizationId } : undefined, query: {} } as unknown as Request;
  const json = jest.fn();
  const status = jest.fn().mockReturnValue({ json });
  const res = { json, status } as unknown as Response;
  return { req, res, json, status };
}

const SPEND = { period: { start: '2026-12-01', end: '2026-12-05' }, basis: FARGATE_SPEND_BASIS, buckets: FARGATE_SPEND_BUCKETS, fetchedAt: '2026-12-04T10:00:00.000Z', days: [], totals: null, byUsageType: [], dayCounts: { final: 0, updating: 0, notReported: 0 }, lineItems: 0, unrecognisedUsageTypes: [] } as FargateSpend;

let fetch: jest.SpyInstance;

beforeEach(() => {
  jest.spyOn(console, 'error').mockImplementation(() => {});
  fetch = jest.spyOn(awsCostService, 'fetchFargateSpend');
});

afterEach(() => {
  delete process.env[FARGATE_SPEND_BREAKDOWN_ENABLED_ENV];
  jest.restoreAllMocks();
});

describe('flag off', () => {
  it('503 FARGATE_SPEND_NOT_ENABLED, and the cost service is never called', async () => {
    const { req, res, status, json } = mockReqRes();
    await new StatsController().getFargateSpend(req, res);
    expect(status).toHaveBeenCalledWith(503);
    expect(json).toHaveBeenCalledWith({ success: false, code: 'FARGATE_SPEND_NOT_ENABLED', error: 'The Fargate spend breakdown is not available yet' });
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('flag on', () => {
  beforeEach(() => {
    process.env[FARGATE_SPEND_BREAKDOWN_ENABLED_ENV] = 'true';
  });

  it('returns the breakdown unchanged', async () => {
    fetch.mockResolvedValue(SPEND);
    const { req, res, json } = mockReqRes();
    await new StatsController().getFargateSpend(req, res);
    expect(fetch).toHaveBeenCalledWith(ORG_ID);
    expect(json).toHaveBeenCalledWith({ success: true, data: SPEND });
  });

  it('no organization: 401, no read', async () => {
    const { req, res, status } = mockReqRes(null);
    await new StatsController().getFargateSpend(req, res);
    expect(status).toHaveBeenCalledWith(401);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('no connected account: data null with reason not_connected', async () => {
    fetch.mockRejectedValue(noAccountError());
    const { req, res, json } = mockReqRes();
    await new StatsController().getFargateSpend(req, res);
    expect(json).toHaveBeenCalledWith({ success: true, data: null, reason: 'not_connected' });
  });

  it('PR-P2b: a broken connection says so: 502 with its code and reference, never not_connected', async () => {
    fetch.mockRejectedValue(brokenConnectionError());
    const { req, res, status, json } = mockReqRes();
    await new StatsController().getFargateSpend(req, res);
    expect(status).toHaveBeenCalledWith(502);
    expect(json).toHaveBeenCalledWith({ success: false, code: 'connection_failed', error: expect.stringMatching(codedText('connection_failed')), reference: expect.any(String) });
  });

  it.each(NOT_BROKEN)('PR-P2b: %s is a failed read, never "not connected"', async (_label, _code, fields) => {
    fetch.mockRejectedValue(assumeRoleFailure(fields));
    const { req, res, status, json } = mockReqRes();
    await new StatsController().getFargateSpend(req, res);
    expect(status).toHaveBeenCalledWith(502);
    expect(json).toHaveBeenCalledWith({ success: false, error: 'The Fargate spend breakdown could not be retrieved' });
  });

  it('more than one eligible account: 409', async () => {
    fetch.mockRejectedValue(new AwsAccountAmbiguousError(ORG_ID, 2));
    const { req, res, status, json } = mockReqRes();
    await new StatsController().getFargateSpend(req, res);
    expect(status).toHaveBeenCalledWith(409);
    expect(json).toHaveBeenCalledWith({ success: false, error: AWS_ACCOUNT_AMBIGUOUS_MESSAGE });
  });

  it('a call refused by the negative cache: 502 with the same body, never data or $0', async () => {
    fetch.mockRejectedValue(new Error('FARGATE_SPEND_RECENTLY_FAILED: the last read failed less than 30 minutes ago; not retried yet'));
    const { req, res, status, json } = mockReqRes();
    await new StatsController().getFargateSpend(req, res);
    expect(status).toHaveBeenCalledWith(502);
    expect(json).toHaveBeenCalledWith({ success: false, error: 'The Fargate spend breakdown could not be retrieved' });
  });

  it('any other failure: 502, never an empty breakdown', async () => {
    fetch.mockRejectedValue(new Error('ThrottlingException'));
    const { req, res, status, json } = mockReqRes();
    await new StatsController().getFargateSpend(req, res);
    expect(status).toHaveBeenCalledWith(502);
    expect(json).toHaveBeenCalledWith({ success: false, error: 'The Fargate spend breakdown could not be retrieved' });
  });
});

describe('route', () => {
  it('is registered with authentication only, as /costs/trend and /costs/summary', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', '..', 'routes', 'platform.routes.ts'), 'utf8');
    expect(src).toContain("router.get('/costs/fargate', authenticateToken, (req, res) => controller.getFargateSpend(req, res));");
    expect(src).toContain("router.get('/costs/trend', authenticateToken, (req, res) => controller.getCostTrend(req, res));");
  });
});
