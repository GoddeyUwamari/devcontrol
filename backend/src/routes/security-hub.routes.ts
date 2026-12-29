/**
 * Security Hub evidence/evaluation API -- deliberately a new, isolated namespace, not a
 * retrofit of compliance.routes.ts (hardcoded to soc2/hipaa, backed by the untouched
 * legacy ComplianceEngineService) or compliance-frameworks.routes.ts (the generic
 * user-authored custom-framework builder). Smallest surface needed: capability, manual
 * sync, and Security Hub-backed framework readiness (CIS, PCI DSS v4.0.1, NIST SP
 * 800-53 Rev. 5), all served by one parameterized route (see FRAMEWORK_EVALUATORS below).
 */
import { Router, Request, Response, NextFunction } from 'express';
import { authenticateToken } from '../middleware/auth.middleware';
import { requireAdmin } from '../middleware/rbac.middleware';
import { requireEntitlement } from '../middleware/subscription.middleware';
import type { PlanEntitlement } from '../config/plan-entitlements';
import { standardRateLimiter } from '../middleware/rateLimiter';
import { SecurityHubSyncService, type SecurityHubSyncOutcome } from '../services/security-hub-sync.service';
import { SecurityHubComplianceService } from '../services/security-hub-compliance.service';
import { SecurityHubStateRepository } from '../repositories/security-hub-state.repository';
import { AWS_NOT_CONNECTED_CODE, AWS_NOT_CONNECTED_MESSAGE } from '../services/aws-connection-messages';
import { errorFields, errorResponse, readStoredError, reportError } from '../services/error-reference';
import type { SecurityHubStandardSummary } from '../types/security-hub-foundation.types';

const router = Router();
const syncService = new SecurityHubSyncService();
const complianceService = new SecurityHubComplianceService();
const stateRepo = new SecurityHubStateRepository();

router.use(authenticateToken);

/**
 * A standard by its key and name (founder decision D5): never an ARN. The key is the
 * catalog's own path, e.g. "cis-aws-foundations-benchmark/v/5.0.0".
 */
function publicStandard(standard: SecurityHubStandardSummary): { key: string | null; name: string | null; enabled: boolean } {
  const key = /:(?:standards|ruleset)\/([a-z0-9./-]+)$/i.exec(standard.standardsArn)?.[1] ?? null;
  // The stored name falls back to the ARN when AWS gave none.
  return { key, name: standard.name.startsWith('arn:') ? key : standard.name, enabled: standard.enabled };
}

/** A sync's outcome with each failure as its fixed text, code and reference. */
function publicOutcome(outcome: SecurityHubSyncOutcome, organizationId: string) {
  const worded = (stored: string | null | undefined) => (outcome.connectionChanged ? changed : readStoredError(stored, 'security_hub.sync', organizationId));
  const changed = outcome.connectionChanged
    ? reportError('security_hub.sync', undefined, { code: 'connection_changed', context: { org: organizationId } })
    : null;
  const { capability } = outcome;
  return {
    ...outcome,
    ...errorFields(worded(outcome.error)),
    capability: capability.error ? { ...capability, ...errorFields(worded(capability.error)) } : capability,
  };
}

/** GET /api/security-hub/capability — last-known capability + sync bookkeeping, no AWS call. */
router.get('/capability', requireEntitlement('securityHubStatus'), async (req: Request, res: Response): Promise<void> => {
  try {
    const organizationId = req.organizationId;
    if (!organizationId) {
      res.status(401).json({ success: false, error: 'Unauthorized' });
      return;
    }

    const state = await stateRepo.get(organizationId);
    if (!state) {
      res.json({
        success: true,
        capabilityStatus: null,
        syncStatus: 'NEVER_RUN',
        checkedAt: null,
        error: null,
        enabledStandards: [],
      });
      return;
    }

    res.json({
      success: true,
      capabilityStatus: state.capabilityStatus,
      syncStatus: state.lastSyncStatus,
      checkedAt: state.capabilityCheckedAt,
      ...errorFields(state.capabilityError),
      enabledStandards: state.enabledStandards.map(publicStandard),
    });
  } catch (error: unknown) {
    res.status(500).json(errorResponse(reportError('security_hub.capability', error, { context: { org: req.organizationId } })));
  }
});

/**
 * POST /api/security-hub/sync — manual trigger, in-flight-deduplicated. The plan
 * (PLAN_ENTITLEMENTS.securityHubSync) is checked first, then owner/admin.
 */
router.post('/sync', requireEntitlement('securityHubSync'), requireAdmin, standardRateLimiter, async (req: Request, res: Response): Promise<void> => {
  try {
    const organizationId = req.organizationId;
    if (!organizationId) {
      res.status(401).json({ success: false, error: 'Unauthorized' });
      return;
    }

    const outcome = await syncService.sync(organizationId);
    if (outcome.notConnected) {
      res.status(409).json({ success: false, code: AWS_NOT_CONNECTED_CODE, error: AWS_NOT_CONNECTED_MESSAGE });
      return;
    }
    res.json({ success: true, message: 'Security Hub sync completed', outcome: publicOutcome(outcome, organizationId) });
  } catch (error: unknown) {
    res.status(500).json(errorResponse(reportError('security_hub.sync', error, { context: { org: req.organizationId } })));
  }
});

/**
 * GET /api/security-hub/frameworks/:framework — readiness with full coverage breakdown
 * for one Security Hub-backed framework. Parameterized (not three copy-pasted handlers)
 * so a fourth framework never repeats this boilerplate a third time -- see the dispatch
 * table below. An unrecognized `framework` value is a 400, not a 404/500, since it's a
 * client input-validation failure, not a missing route or server error.
 */
const FRAMEWORK_EVALUATORS: Record<string, (organizationId: string) => ReturnType<SecurityHubComplianceService['evaluateCis']>> = {
  cis: (organizationId) => complianceService.evaluateCis(organizationId),
  pci: (organizationId) => complianceService.evaluatePci(organizationId),
  nist: (organizationId) => complianceService.evaluateNist(organizationId),
};

/**
 * Each standard's own plan entry. An unknown framework value has none and goes
 * on to the handler's 400, which reads nothing.
 */
const FRAMEWORK_ENTITLEMENTS: Record<string, PlanEntitlement> = {
  cis: 'securityHubCis',
  pci: 'securityHubPci',
  nist: 'securityHubNist',
};
const FRAMEWORK_PLAN_GATES = Object.fromEntries(
  Object.entries(FRAMEWORK_ENTITLEMENTS).map(([framework, entitlement]) => [framework, requireEntitlement(entitlement)])
);

function requireFrameworkEntitlement(req: Request, res: Response, next: NextFunction): void {
  const gate = Object.prototype.hasOwnProperty.call(FRAMEWORK_PLAN_GATES, req.params.framework)
    ? FRAMEWORK_PLAN_GATES[req.params.framework]
    : null;
  if (!gate) {
    next();
    return;
  }
  void gate(req, res, next);
}

router.get('/frameworks/:framework', requireFrameworkEntitlement, async (req: Request, res: Response): Promise<void> => {
  try {
    const organizationId = req.organizationId;
    if (!organizationId) {
      res.status(401).json({ success: false, error: 'Unauthorized' });
      return;
    }

    const evaluate = FRAMEWORK_EVALUATORS[req.params.framework];
    if (!evaluate) {
      res.status(400).json({ success: false, error: `Unknown framework "${req.params.framework}". Supported: ${Object.keys(FRAMEWORK_EVALUATORS).join(', ')}.` });
      return;
    }

    const result = await evaluate(organizationId);
    res.json({ success: true, result });
  } catch (error: unknown) {
    res.status(500).json(errorResponse(reportError('security_hub.framework', error, { context: { org: req.organizationId } })));
  }
});

export default router;
