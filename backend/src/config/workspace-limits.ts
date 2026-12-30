/**
 * Workspace-creation limits (L8; founder rulings F4-F9 and F11, 2026-12-27).
 *
 * They apply ONLY to POST /api/organizations (OrganizationService.createOrganization).
 * Never to signup (auth.service.ts) and never to accepting an invitation.
 */

/**
 * The most workspaces one user may OWN and still create another: active owner
 * memberships on workspaces that are not deleted, the signup workspace
 * included. One number for every plan (F6), no per-user exceptions (F8). A
 * user already over it keeps every workspace; only creating is refused (F7).
 */
export const MAX_OWNED_WORKSPACES = 3;

export const WORKSPACE_LIMIT_REACHED_CODE = 'WORKSPACE_LIMIT_REACHED';

/** Shown to the customer; approved text (F11). It names the number: change both together. */
export const WORKSPACE_LIMIT_REACHED_MESSAGE =
  "You can't create another workspace. The limit is 3 workspaces that you own. Your existing workspaces are not affected.";

/** Workspace creations per user per day (F9). In memory only: see workspaceCreationRateLimiter. */
export const WORKSPACE_CREATIONS_PER_DAY = 5;
