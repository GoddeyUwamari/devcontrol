/**
 * Organization Routes
 */

import { Router, Request, Response, NextFunction } from 'express';
import { organizationController } from '../controllers/organization.controller';
import { authenticate } from '../middleware/auth.middleware';
import { workspaceCreationRateLimiter } from '../middleware/rateLimiter';
import {
  requireOwner,
  requireAdmin,
  requireMember,
  requirePermission,
} from '../middleware/rbac.middleware';
import { checkResourceLimit } from '../middleware/subscription.middleware';
import { validateParams } from '../middleware/validation';
import { refuseWorkspaceClosure } from '../middleware/workspace-closure.middleware';
import { organizationMemberParamsSchema } from '../validators/schemas';
import { DEMO_EXCLUSION_SQL } from '../demo/demo-workspace';
import { ACTIVE_WORKSPACE_SQL } from '../organizations/active-workspace';

const router = Router();

// authenticate only proves who the caller is and which org their own JWT
// belongs to — requireAdmin/requireOwner (rbac.middleware.ts) only check
// that role against the CALLER's own org, never against :id in the URL. Every
// route below that targets a specific organization by id needs this too, or
// any authenticated user (from any org) can read/modify/delete a
// *different* org purely by putting its UUID in the URL — including
// deleting it or reading/replacing its AWS credentials. 404 (not 403) to
// match how every other org-scoped resource in this codebase responds to a
// cross-tenant id, rather than confirming the target org exists.
function requireOwnOrg(req: Request, res: Response, next: NextFunction): void {
  if (!req.user || req.params.id !== req.user.organizationId) {
    res.status(404).json({ success: false, error: 'Organization not found' });
    return;
  }
  next();
}

// Public endpoint — no auth required
router.get('/founding-count', async (req, res) => {
  try {
    const { pool } = await import('../config/database');
    const result = await pool.query(
      // The demo organization is stored on free (its CHECK); excluded all the same.
      // A deleted or inactive workspace is not a founding member.
      `SELECT COUNT(*)::int AS count FROM organizations o
       WHERE o.subscription_tier != 'free' AND o.subscription_tier IS NOT NULL
         AND ${ACTIVE_WORKSPACE_SQL} AND ${DEMO_EXCLUSION_SQL}`
    );
    res.json({ count: result.rows[0].count });
  } catch {
    // No invented number: the pricing page hides the counter without a real count.
    res.status(503).json({ count: null });
  }
});

// All organization routes require authentication
router.use(authenticate);

// Organization CRUD
// Per-user creation limit, on this route only; the owned-workspace cap is in the service.
router.post(
  '/',
  workspaceCreationRateLimiter,
  organizationController.createOrganization.bind(organizationController)
);
router.get('/', organizationController.getOrganizations.bind(organizationController));
router.get('/:id', requireOwnOrg, organizationController.getOrganization.bind(organizationController));
// Slug isn't the org id, so requireOwnOrg can't gate this one up front — the
// controller resolves slug -> org and checks ownership itself.
router.get('/slug/:slug', organizationController.getOrganizationBySlug.bind(organizationController));

// Organization updates (requires admin or owner)
router.patch(
  '/:id',
  requireOwnOrg,
  requireAdmin,
  organizationController.updateOrganization.bind(organizationController)
);

// Organization deletion (requires owner only). Temporarily refused for owners
// too (FD-18): refuseWorkspaceClosure answers before the controller runs.
router.delete(
  '/:id',
  requireOwnOrg,
  requireOwner,
  refuseWorkspaceClosure,
  organizationController.deleteOrganization.bind(organizationController)
);

// Member management
router.get('/:id/members', requireOwnOrg, organizationController.getMembers.bind(organizationController));

// Invite users (requires admin or owner, checks user limit). requireAdmin is a
// coarse gate on the caller's current role; the service re-authorizes inside
// its transaction against the specific role being granted.
router.post(
  '/:id/invite',
  requireOwnOrg,
  requireAdmin,
  checkResourceLimit('users', 1),
  organizationController.inviteUser.bind(organizationController)
);

// Accept invitation (any authenticated user) — deliberately NOT gated by
// requireOwnOrg: this is how a user joins an org they aren't a member of yet,
// so the target org legitimately differs from their current one. For the same
// reason the seat limit is NOT checked here by checkResourceLimit (which
// counts the caller's own org): acceptInvitation() checks the org being
// joined, inside its transaction.
router.post(
  '/accept-invitation',
  organizationController.acceptInvitation.bind(organizationController)
);

// Remove users (requires admin or owner). A malformed :userId is rejected
// with a 400 before the controller runs any query.
router.delete(
  '/:id/members/:userId',
  requireOwnOrg,
  requireAdmin,
  validateParams(organizationMemberParamsSchema),
  organizationController.removeUser.bind(organizationController)
);

// Update user roles (requires admin or owner)
router.patch(
  '/:id/members/:userId/role',
  requireOwnOrg,
  requireAdmin,
  validateParams(organizationMemberParamsSchema),
  organizationController.updateUserRole.bind(organizationController)
);

// Retired: AWS is connected with an IAM role (/api/aws/accounts). Every role
// in the organization gets 410; the request body is never read.
router.post('/:id/aws-credentials', requireOwnOrg, (_req: Request, res: Response): void => {
  res.status(410).json({
    success: false,
    error: 'Access-key connections have been retired. Connect AWS with an IAM role at /connect-aws.',
  });
});

router.get(
  '/:id/aws-credentials',
  requireOwnOrg,
  requireAdmin,
  organizationController.getAWSCredentials.bind(organizationController)
);

router.delete(
  '/:id/aws-credentials',
  requireOwnOrg,
  requireOwner,
  organizationController.deleteAWSCredentials.bind(organizationController)
);

export default router;
