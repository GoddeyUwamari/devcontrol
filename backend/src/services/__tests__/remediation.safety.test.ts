/**
 * Phase 4 verification for the automated-remediation safety guard added to
 * RemediationService.execute(): the ENABLE_AUTOMATED_REMEDIATION kill-switch
 * and the DevControl-own-infrastructure self-protection check.
 *
 * Deliberately mock-only — no real Pool, no real AWS credentials, no network
 * calls. These tests exist specifically so the guard can be verified without
 * ever making a live call against production or the real DevControl instance.
 */

import { RemediationService } from '../remediation.service';
import { eligibleStopFindingRow, isStopFindingRead } from '../../routes/__tests__/eligible-stop-finding';
import { PLACEHOLDER_OPERATIONAL_ORG_ID, PLACEHOLDER_PROTECTED_INSTANCE_ID } from '../../routes/__tests__/remediation-test-env';

/**
 * Minimal fake Pool — only .query() is used by RemediationService. The stop
 * workflow's finding read (FP PR 2a) answers with an eligible finding (shared
 * fixture), so the guards under test, not the stop rule, decide.
 */
function makeFakePool(workflowRow: Record<string, any>) {
  const query = jest.fn(async (sql: string, values: unknown[] = []) =>
    isStopFindingRead(sql)
      ? { rows: [eligibleStopFindingRow(values[0] as string, workflowRow.resource_id)] }
      : { rows: [workflowRow] }
  );
  return { query, connect: async () => ({ query, release: () => undefined }) } as any; // connect: the account check's own connection (M8 V1-B)
}

/** The kill-switch refused after reading only the workflow and its finding: no write, no AWS. */
function expectOnlyWorkflowAndFindingRead(query: jest.Mock) {
  expect(query).toHaveBeenCalledTimes(2);
  expect(query.mock.calls[0][0]).toMatch(/SELECT \* FROM remediation_workflows/);
  expect(isStopFindingRead(query.mock.calls[1][0])).toBe(true);
}

const IDLE_EC2_WORKFLOW = {
  id: 'wf-1',
  organization_id: 'org-normal',
  recommendation_id: 'rec-1',
  resource_id: 'i-harmlesstest123',
  resource_type: 'EC2',
  action_type: 'stop_instance',
  action_params: { resource_id: 'i-harmlesstest123', region: 'us-east-1' },
  estimated_savings: 30,
  risk_level: 'low',
  status: 'approved',
};

describe('RemediationService safety guard (Phase 2/4)', () => {
  const ORIGINAL_ENV = { ...process.env };

  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
    jest.restoreAllMocks();
  });

  describe('(1) kill-switch dry-run fallback', () => {
    it('blocks execution and makes zero AWS calls when ENABLE_AUTOMATED_REMEDIATION is unset', async () => {
      delete process.env.ENABLE_AUTOMATED_REMEDIATION;
      delete process.env.DEVCONTROL_PROD_INSTANCE_ID;
      delete process.env.DEVCONTROL_OPERATIONAL_ORG_ID;

      const pool = makeFakePool(IDLE_EC2_WORKFLOW);
      const service = new RemediationService(pool);

      await expect(
        service.execute('wf-1', 'org-normal', 'user-1')
      ).rejects.toThrow(/^DRY_RUN_MODE:/);

      // Only the getWorkflow SELECT and the stop rule's finding read ran — no
      // status update to 'executing', no STS/EC2 call, nothing else touched the DB or AWS.
      expectOnlyWorkflowAndFindingRead(pool.query);
    });

    it('blocks execution when ENABLE_AUTOMATED_REMEDIATION=false explicitly', async () => {
      process.env.ENABLE_AUTOMATED_REMEDIATION = 'false';
      delete process.env.DEVCONTROL_PROD_INSTANCE_ID;
      delete process.env.DEVCONTROL_OPERATIONAL_ORG_ID;

      const pool = makeFakePool(IDLE_EC2_WORKFLOW);
      const service = new RemediationService(pool);

      await expect(
        service.execute('wf-1', 'org-normal', 'user-1')
      ).rejects.toThrow(/^DRY_RUN_MODE:/);
      expectOnlyWorkflowAndFindingRead(pool.query);
    });

    it('logs the [REMEDIATION BLOCKED] dry-run message', async () => {
      delete process.env.ENABLE_AUTOMATED_REMEDIATION;
      const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});

      const pool = makeFakePool(IDLE_EC2_WORKFLOW);
      const service = new RemediationService(pool);

      await expect(service.execute('wf-1', 'org-normal', 'user-1')).rejects.toThrow();

      expect(logSpy).toHaveBeenCalledWith(
        expect.stringContaining('[REMEDIATION BLOCKED] Dry-run mode enabled')
      );
    });
  });

  describe('(2) self-protection guard — DevControl operational infrastructure', () => {
    it('blocks when resource_id matches DEVCONTROL_PROD_INSTANCE_ID, even with the kill-switch ON', async () => {
      // Kill-switch enabled on purpose: proves the self-protection guard is
      // independent of it and still blocks, per the "regardless of what the
      // kill-switch env var says" requirement.
      process.env.ENABLE_AUTOMATED_REMEDIATION = 'true';
      process.env.DEVCONTROL_PROD_INSTANCE_ID = PLACEHOLDER_PROTECTED_INSTANCE_ID;
      delete process.env.DEVCONTROL_OPERATIONAL_ORG_ID;

      const protectedWorkflow = { ...IDLE_EC2_WORKFLOW, resource_id: PLACEHOLDER_PROTECTED_INSTANCE_ID };
      const pool = makeFakePool(protectedWorkflow);
      const service = new RemediationService(pool);

      await expect(
        service.execute('wf-1', 'org-normal', 'user-1')
      ).rejects.toThrow(/^REMEDIATION_BLOCKED:.*DEVCONTROL_PROD_INSTANCE_ID/);

      // Blocked before the kill-switch check even runs, and before any
      // AWS SDK call (STS AssumeRole, EC2 DescribeInstances, etc.) fires.
      expect(pool.query).toHaveBeenCalledTimes(1);
    });

    it('blocks when organization_id matches DEVCONTROL_OPERATIONAL_ORG_ID, even with the kill-switch ON', async () => {
      process.env.ENABLE_AUTOMATED_REMEDIATION = 'true';
      delete process.env.DEVCONTROL_PROD_INSTANCE_ID;
      process.env.DEVCONTROL_OPERATIONAL_ORG_ID = PLACEHOLDER_OPERATIONAL_ORG_ID;

      const ownOrgWorkflow = {
        ...IDLE_EC2_WORKFLOW,
        organization_id: PLACEHOLDER_OPERATIONAL_ORG_ID,
      };
      const pool = makeFakePool(ownOrgWorkflow);
      const service = new RemediationService(pool);

      await expect(
        service.execute('wf-1', PLACEHOLDER_OPERATIONAL_ORG_ID, 'user-1')
      ).rejects.toThrow(/^REMEDIATION_BLOCKED:.*DEVCONTROL_OPERATIONAL_ORG_ID/);

      expect(pool.query).toHaveBeenCalledTimes(1);
    });

    it('does NOT block an unrelated instance/org even when both protected env vars are set', async () => {
      // Negative control — confirms the guard is a targeted match, not a
      // false-positive that blocks everything once the env vars are set.
      process.env.ENABLE_AUTOMATED_REMEDIATION = 'false'; // stop before any real AWS call
      process.env.DEVCONTROL_PROD_INSTANCE_ID = PLACEHOLDER_PROTECTED_INSTANCE_ID;
      process.env.DEVCONTROL_OPERATIONAL_ORG_ID = PLACEHOLDER_OPERATIONAL_ORG_ID;

      const pool = makeFakePool(IDLE_EC2_WORKFLOW); // resource_id/org_id both unrelated
      const service = new RemediationService(pool);

      // Falls through the self-protection guard cleanly and hits the
      // kill-switch block instead — proves the guard doesn't over-match.
      await expect(
        service.execute('wf-1', 'org-normal', 'user-1')
      ).rejects.toThrow(/^DRY_RUN_MODE:/);
    });
  });
});
