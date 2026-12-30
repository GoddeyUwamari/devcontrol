/**
 * /api/remediation-approvals (Auto-Remediation PR-1). Separate from the legacy
 * /api/remediation workflows, which are unchanged. The workspace and the caller
 * come from the session only.
 *
 * Always available to a signed-in member, whatever the plan or the flags:
 *   GET  /pause               paused or not, by whom, since when
 *   POST /pause               owner or admin
 *   POST /resume              owner only
 *
 * Then the Enterprise plan (402), then REMEDIATION_APPROVALS_ENABLED (503
 * REMEDIATION_APPROVALS_NOT_ENABLED), before any table or AWS client is touched:
 *   GET  /                    approvals, newest first
 *   GET  /:id                 one approval and its history
 *   POST /                    approve only: { findingId, confirm? }
 *   POST /:id/revoke          owner or admin
 *   POST /:id/precheck        what the checks say now; stores nothing
 *   POST /:id/apply           always refuses (PR-1)
 *
 * Another workspace's id, or one that is not a UUID, answers 404. No answer
 * carries a full AWS account number, an ARN, or a database or AWS message. The
 * approver's name goes to every member; their email to owners and admins (Q21).
 */
import { NextFunction, Request, Response, Router } from 'express';
import { RISK_RULES_PROVISIONAL } from '../config/remediation-approvals';
import { authenticateToken } from '../middleware/auth.middleware';
import { remediationCheckRateLimiter } from '../middleware/rateLimiter';
import { requireAdmin, requireOwner } from '../middleware/rbac.middleware';
import { requireEnterprise } from '../middleware/subscription.middleware';
import type { ApprovalRow, PauseState } from '../repositories/remediation-approvals.repository';
import * as service from '../services/remediation-approvals/service';

export const REMEDIATION_APPROVALS_NOT_ENABLED = 'REMEDIATION_APPROVALS_NOT_ENABLED';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LIST_LIMIT = 200;

function pauseView(s: PauseState) {
  return { paused: s.paused, pausedBy: s.pausedBy, pausedAt: s.pausedAt, resumedBy: s.resumedBy, resumedAt: s.resumedAt };
}

export function approvalView(a: ApprovalRow, viewer: { userId: string; role: string }) {
  const showEmail = viewer.role === 'owner' || viewer.role === 'admin';
  return {
    id: a.id,
    status: a.status,
    mode: a.mode,
    action: a.action,
    resourceId: a.resourceId,
    region: a.region,
    account: { nickname: a.evidence.instance?.account_nickname ?? null, lastFour: a.awsAccountId.slice(-4) },
    findingId: a.findingId,
    evidence: a.evidence,
    risk: { level: a.riskLevel, reasons: a.riskReasons, rulesVersion: a.riskRulesVersion, provisional: RISK_RULES_PROVISIONAL },
    approvedBy: { name: a.approvedByName, ...(showEmail ? { email: a.approvedByEmail } : {}) },
    approvedByYou: a.approvedBy === viewer.userId,
    approvedAt: a.approvedAt,
    expiresAt: a.expiresAt,
    closedAt: a.closedAt,
    closedReason: a.closedReason,
  };
}

/**
 * What a failed request answers. Only a RemediationRefusal speaks for itself:
 * its code, text and details are fixed by the service. Any other error answers
 * fixed text, and nothing of the error.
 */
export function errorAnswer(error: unknown): { status: number; body: Record<string, unknown> } {
  if (error instanceof service.RemediationRefusal) {
    return { status: error.statusCode, body: { success: false, code: error.code, error: error.message, ...(error.details ? { details: error.details } : {}) } };
  }
  if ((error as { code?: unknown } | null)?.code === '42P01') {
    return { status: 503, body: { success: false, code: 'REMEDIATION_NOT_AVAILABLE', error: "Remediation approvals aren't available right now." } };
  }
  return { status: 500, body: { success: false, error: 'Something went wrong. Try again.' } };
}

/** An id that is not a UUID answers as an unknown one does, before any query. */
function requireUuid(req: Request, res: Response, next: NextFunction): void {
  if (!UUID.test(req.params.id)) {
    res.status(404).json({ success: false, code: 'NOT_FOUND', error: 'Not found.' });
    return;
  }
  next();
}

export function createRemediationApprovalsRoutes(overrides: Partial<service.RemediationApprovalDeps> = {}): Router {
  const deps: service.RemediationApprovalDeps = { ...service.defaultDeps, ...overrides };
  const router = Router();

  const caller = (req: Request) => ({ organizationId: req.organizationId as string, userId: req.user?.userId as string, role: req.user?.role as string });

  const handle = (name: string, fn: (req: Request, res: Response) => Promise<void>) => async (req: Request, res: Response): Promise<void> => {
    try {
      await fn(req, res);
    } catch (error) {
      if (!(error instanceof service.RemediationRefusal)) {
        const state = (error as { code?: unknown } | null)?.code;
        console.error(`[Remediation approvals] ${name} failed${typeof state === 'string' ? ` (${state})` : ''}`);
      }
      const { status, body } = errorAnswer(error);
      res.status(status).json(body);
    }
  };

  router.use(authenticateToken);

  router.get('/pause', handle('pause state', async (req, res) => {
    res.json({ success: true, data: pauseView(await service.readPause(deps, caller(req).organizationId)) });
  }));
  router.post('/pause', requireAdmin, handle('pause', async (req, res) => {
    const { organizationId, userId } = caller(req);
    const { state, ...result } = await service.pause(deps, organizationId, userId);
    res.json({ success: true, data: { ...pauseView(state), ...result } });
  }));
  router.post('/resume', requireOwner, handle('resume', async (req, res) => {
    const { organizationId, userId } = caller(req);
    res.json({ success: true, data: pauseView(await service.resume(deps, organizationId, userId)) });
  }));

  router.use(requireEnterprise);
  router.use((_req: Request, res: Response, next: NextFunction) => {
    if (!deps.enabled()) {
      res.status(503).json({ success: false, code: REMEDIATION_APPROVALS_NOT_ENABLED, error: "Remediation approvals aren't enabled." });
      return;
    }
    next();
  });
  router.get('/', handle('list', async (req, res) => {
    const who = caller(req);
    const rows = await service.list(deps, who.organizationId, LIST_LIMIT + 1);
    res.json({ success: true, data: { approvals: rows.slice(0, LIST_LIMIT).map((a) => approvalView(a, who)), truncated: rows.length > LIST_LIMIT } });
  }));
  router.get('/:id', requireUuid, handle('detail', async (req, res) => {
    const who = caller(req);
    const { approval, events } = await service.detail(deps, who.organizationId, req.params.id);
    res.json({ success: true, data: { approval: approvalView(approval, who), history: events } });
  }));
  router.post('/', requireAdmin, remediationCheckRateLimiter, handle('approve', async (req, res) => {
    const who = caller(req);
    const { findingId, confirm } = (req.body ?? {}) as { findingId?: unknown; confirm?: unknown };
    if (typeof findingId !== 'string' || !UUID.test(findingId) || (confirm !== undefined && typeof confirm !== 'string')) {
      res.status(400).json({ success: false, code: 'INVALID_REQUEST', error: 'Invalid request.' });
      return;
    }
    const id = await service.approve(deps, who.organizationId, who.userId, { findingId, confirm });
    const { approval } = await service.detail(deps, who.organizationId, id);
    res.status(201).json({ success: true, data: { approval: approvalView(approval, who) } });
  }));
  router.post('/:id/revoke', requireUuid, requireAdmin, handle('revoke', async (req, res) => {
    const who = caller(req);
    await service.revoke(deps, who.organizationId, who.userId, req.params.id);
    res.json({ success: true });
  }));
  router.post('/:id/precheck', requireUuid, requireAdmin, remediationCheckRateLimiter, handle('precheck', async (req, res) => {
    res.json({ success: true, data: await service.previewPrecheck(deps, caller(req).organizationId, req.params.id) });
  }));
  router.post('/:id/apply', requireUuid, requireAdmin, handle('apply', async (req) => {
    const { organizationId, userId } = caller(req);
    await service.refuseApply(deps, organizationId, userId, req.params.id);
  }));

  return router;
}
