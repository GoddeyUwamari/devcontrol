/**
 * Test fixture for RemediationService's containment gates (PR-0). Not a test
 * file itself.
 *
 * - Self-protection fails closed: with DEVCONTROL_PROD_INSTANCE_ID or
 *   DEVCONTROL_OPERATIONAL_ORG_ID unset, nothing can reach AWS. Tests that
 *   drive a workflow past the kill-switch for another reason set both to
 *   placeholders that match no test resource or organization.
 * - A workflow row must carry the current workflow_generation to be approved,
 *   executed or rolled back. Tests that write a row directly (to put it in a
 *   given state) stamp it with currentWorkflowParams().
 * - Execution and rollback need a dedicated execution role for the
 *   organization, and nothing configures one yet (PR-1 builds it), so with the
 *   real code every execute and rollback is refused. Tests of the code behind
 *   that gate (tag guard, write allow-list, stop flow, status bookkeeping)
 *   call standInForExecutionRole() in a beforeEach; the refusal itself is
 *   tested without it (remediation-containment.gates.test.ts section I and
 *   remediation-containment.routes.test.ts).
 *
 * The placeholders are documentation-style values, so the repository's
 * ID-literal guard (config/__tests__/aws-account-id-literals.test.ts) accepts them.
 */
import { CURRENT_WORKFLOW_GENERATION, RemediationService, WORKFLOW_GENERATION_KEY } from '../../services/remediation.service';

export const PLACEHOLDER_PROTECTED_INSTANCE_ID = 'i-0bbbbbbbbbbbbbbbb';
export const PLACEHOLDER_OPERATIONAL_ORG_ID = '00000000-0000-4000-8000-0000000000ff';

/** Both self-protection variables set, to values no test resource or organization has. */
export function configureSelfProtectionPlaceholders(): void {
  process.env.DEVCONTROL_PROD_INSTANCE_ID = PLACEHOLDER_PROTECTED_INSTANCE_ID;
  process.env.DEVCONTROL_OPERATIONAL_ORG_ID = PLACEHOLDER_OPERATIONAL_ORG_ID;
}

/** action_params as RemediationService.createWorkflow() stores them: stamped with the current generation. */
export function currentWorkflowParams<T extends Record<string, unknown>>(params: T): T & { workflow_generation: number } {
  return { ...params, [WORKFLOW_GENERATION_KEY]: CURRENT_WORKFLOW_GENERATION } as T & { workflow_generation: number };
}

/**
 * Test-only stand-in for PR-1's per-organization execution role: every
 * organization is treated as having one. Restored by jest.restoreAllMocks().
 * Production code has no way to make this true.
 */
export function standInForExecutionRole(): jest.SpyInstance {
  return jest.spyOn(RemediationService.prototype as any, 'hasDedicatedExecutionRole').mockReturnValue(true);
}
