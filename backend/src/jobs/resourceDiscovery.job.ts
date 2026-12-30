import cron from 'node-cron';
import { Pool } from 'pg';
import { AWSResourceDiscoveryService } from '../services/awsResourceDiscovery';
import { Soc2EvidenceService } from '../services/soc2-evidence.service';
import { isPlatformAwsCredentialsUnavailable, isPlatformCredentialFailure } from '../services/platform-sts';
import { readAwsAccountConnection, type AwsAccountRow } from '../repositories/aws-accounts.repository';
import { listEligibleAwsAccounts, runInAwsAccount } from '../services/aws-account-selection';
import { LeaseSession, LeaseTiming, isScanAlreadyRunning, onTaggedConnection, openDiscoveryJobSession } from '../services/scan-session';
import { awsErrorForLog } from '../utils/aws-error-log';
import { DEMO_EXCLUSION_SQL } from '../demo/demo-workspace';
import { ACTIVE_WORKSPACE_SQL, isWorkspaceNotActive } from '../organizations/active-workspace';
import { workspaceTagSql } from '../config/aws-account-scope';

/**
 * One scheduled run's outcome. scanned, failed, locked and platformFailed count AWS
 * accounts (M8 V1-B); skipped, inactive and notAttempted count organizations. With one
 * account each, every organization lands in exactly one count.
 */
export interface DiscoveryRunSummary {
  /** Organizations this run was given. */
  organizations: number;
  /** Active AWS accounts of the organizations it reached. */
  accounts: number;
  /** Discovery ran to completion (its own sub-step errors included). */
  scanned: number;
  /**
   * Organizations with nothing to discover, no job row, no AWS calls: no aws_accounts
   * row, or the workspace was deleted or deactivated after this run picked it.
   */
  skipped: number;
  /** Organizations with aws_accounts rows, none of them eligible (status 'active'): no job row, no AWS calls. */
  inactive: number;
  /**
   * Discovery failed for the account's own reasons (e.g. its role refused AssumeRole),
   * or an organization's accounts could not be read.
   */
  failed: number;
  /**
   * Not scanned this run because another worker holds the account (multi-region plan
   * M4b, §4.3): its job lease (another process is running this cycle for it, or ran it
   * within the last five hours), or its scan lease (a manual Sync or Analyze is
   * running). Nothing is written for it.
   */
  locked: number;
  /**
   * Discovery failed on the platform's side: its own AWS identity could not
   * be resolved, or its own IAM policies refused the AssumeRole.
   */
  platformFailed: number;
  /**
   * Organizations after the point where the run stopped early, never checked:
   * connected or not, nothing is known about them this run.
   */
  notAttempted: number;
}

/**
 * Consecutive organizations whose discovery failed because the platform's
 * credentials could not be resolved, after which the run stops: every other
 * organization would fail the same way. Two, so that one transient failure
 * (e.g. an instance metadata timeout) does not cost the whole cycle.
 */
const CREDENTIAL_FAILURE_STOP_STREAK = 2;

type AwsConnections = { kind: 'none' } | { kind: 'inactive'; status: string | null } | { kind: 'active'; accounts: AwsAccountRow[] };

/**
 * How one account's visit ended, as far as the run is concerned:
 *   attempted            discovery was tried and it was not the platform's credentials that failed
 *   credentials_failed   the platform's own credentials could not be resolved
 *   not_attempted        nothing was tried (a lease was held, or could not be taken)
 *   workspace_ended      the workspace is no longer active: its other accounts are not visited
 */
type AccountOutcome = 'attempted' | 'credentials_failed' | 'not_attempted' | 'workspace_ended';

/**
 * Resource Discovery Background Job
 * Runs every 6 hours to discover AWS resources across all active organizations
 *
 * PHASE 5: also the sole production trigger for SOC 2 evidence computation
 * (Soc2EvidenceService.computeAndPersistEvidence) -- see runDiscoveryForAllOrganizations()
 * for the exact per-organization sequencing and failure-isolation reasoning. No other
 * discovery entry point (synchronous /api/services/discover, fire-and-forget
 * /api/aws/accounts connect, or legacy /api/aws-resources/discover) triggers SOC 2
 * computation -- this is deliberate (Option B from the Phase 5 audit), not an oversight.
 */
export class ResourceDiscoveryJob {
  private service: AWSResourceDiscoveryService;
  private soc2EvidenceService: Soc2EvidenceService;
 private task: ReturnType<typeof cron.schedule> | null = null;
  // How the job lease is renewed (scan-session.ts). The defaults are production's; tests shorten them.
  private leaseTiming: LeaseTiming = {};

  constructor(private pool: Pool) {
    this.service = new AWSResourceDiscoveryService(pool);
    this.soc2EvidenceService = new Soc2EvidenceService(pool);
  }

  /**
   * Start the resource discovery job
   * Runs every 6 hours (at minute 0 of hours 0, 6, 12, 18)
   */
  start(): void {
    if (this.task) {
      console.log('[Resource Discovery Job] Already running');
      return;
    }

    // Run every 6 hours: '0 */6 * * *' (at minute 0 of every 6th hour)
    // For testing, you can use '*/5 * * * *' (every 5 minutes)
    this.task = cron.schedule('0 */6 * * *', async () => {
      console.log('[Resource Discovery Job] Starting scheduled discovery scan...');
      try {
        await this.runDiscoveryForAllOrganizations();
        console.log('[Resource Discovery Job] Scan completed successfully');
      } catch (error: any) {
        console.error('[Resource Discovery Job] Error during scan:', awsErrorForLog(error));
      }
    });

    console.log('[Resource Discovery Job] Started - scanning resources every 6 hours');

    // Optionally run immediately on start (commented out to avoid immediate scan)
    // this.runDiscoveryForAllOrganizations()
    //   .then(() => console.log('[Resource Discovery Job] Initial scan completed'))
    //   .catch((error: any) => console.error('[Resource Discovery Job] Initial scan failed:', error.message));
  }

  /**
   * Run discovery for every active workspace (organizations/active-workspace.ts),
   * never the demo.
   */
  private async runDiscoveryForAllOrganizations(): Promise<void> {
    // Get all active organizations
    const result = await this.pool.query(
      `SELECT o.id, o.name FROM organizations o WHERE ${ACTIVE_WORKSPACE_SQL} AND ${DEMO_EXCLUSION_SQL}`
    );

    const organizations = result.rows;
    console.log(`[Resource Discovery Job] Found ${organizations.length} active organizations`);

    await this.scanOrganizations(organizations);
  }

  /**
   * Discovery, then SOC 2 evidence, for each AWS account of each organization in
   * turn (M8 V1-B), and one summary line for the run. One account's failure never
   * stops the next one.
   *
   * An organization with no aws_accounts row is skipped before anything else
   * happens, and one with rows but none active gets a single warning: neither
   * gets a discovery job row or any AWS call. Every other failure stays an
   * error: the account's own (its role refused AssumeRole) counts as failed,
   * the platform's own (its credentials could not be resolved, or its IAM
   * policies refused the AssumeRole) counts as platform_failed.
   *
   * The run stops early only when the platform's credentials could not be
   * resolved for CREDENTIAL_FAILURE_STOP_STREAK organizations in a row:
   * organizations, not accounts, so one with several accounts never stops the run
   * alone. A platform IAM denial never stops it: the platform's policy may allow
   * some organizations' roles and not others (e.g. a role name outside the
   * allowed pattern). Any other attempted outcome resets the streak;
   * organizations skipped before any AWS call leave it unchanged.
   */
  async scanOrganizations(organizations: Array<{ id: string; name: string }>): Promise<DiscoveryRunSummary> {
    const summary: DiscoveryRunSummary = {
      organizations: organizations.length, accounts: 0, scanned: 0, skipped: 0, inactive: 0, failed: 0, locked: 0, platformFailed: 0, notAttempted: 0,
    };
    let credentialFailureStreak = 0;

    for (const [index, org] of organizations.entries()) {
      let connections: AwsConnections;
      try {
        connections = await this.getAwsConnections(org.id);
      } catch (error: unknown) {
        const { name, message } = error instanceof Error ? error : { name: 'Error', message: String(error) };
        console.error(`[Resource Discovery Job] Failed for org ${org.id}: could not read its AWS connection (${name}):`, message);
        summary.failed++;
        continue;
      }
      if (connections.kind === 'none') {
        summary.skipped++;
        continue;
      }
      if (connections.kind === 'inactive') {
        console.warn(`[Resource Discovery Job] Skipping org ${org.id}: AWS connection status is ${connections.status ?? 'null'}, not active`);
        summary.inactive++;
        continue;
      }

      const { accounts } = connections;
      summary.accounts += accounts.length;
      const outcomes: AccountOutcome[] = [];
      for (const { id: connectionId } of accounts) {
        // The connection ID, never the AWS account ID, and only where it tells two accounts apart.
        const label = accounts.length > 1 ? `org ${org.id}, connection ${connectionId}` : `org ${org.id}`;
        let outcome: AccountOutcome;
        try {
          outcome = await runInAwsAccount(this.pool, org.id, connectionId, (account) => this.scanAccount(org, account, label, summary));
        } catch (error: unknown) {
          // The connection ended since it was listed, or could not be checked. The next account still runs.
          console.error(`[Resource Discovery Job] Failed for ${label}: its AWS connection could not be used (${awsErrorForLog(error)})`);
          summary.failed++;
          outcome = 'not_attempted';
        }
        outcomes.push(outcome);
        if (outcome === 'workspace_ended') break;
      }

      if (outcomes.includes('attempted')) credentialFailureStreak = 0;
      else if (outcomes.includes('credentials_failed')) credentialFailureStreak++;
      const stopping = credentialFailureStreak >= CREDENTIAL_FAILURE_STOP_STREAK;
      for (const [i, outcome] of outcomes.entries()) {
        // With one account the stop line below says it.
        if (outcome !== 'credentials_failed' || (stopping && accounts.length === 1)) continue;
        const label = accounts.length > 1 ? `org ${org.id}, connection ${accounts[i].id}` : `org ${org.id}`;
        console.error(`[Resource Discovery Job] Failed for ${label}: PlatformAwsCredentialsUnavailableError: platform AWS credentials unavailable`);
      }
      if (stopping) {
        summary.notAttempted = organizations.length - index - 1;
        console.error(
          `[Resource Discovery Job] Platform AWS credentials unavailable for ${credentialFailureStreak} organizations in a row (last org ${org.id}); ` +
          `stopping this run, ${summary.notAttempted} remaining organizations not checked`
        );
        break;
      }
    }

    console.log(
      `[Resource Discovery Job] Scanned ${summary.scanned}, skipped ${summary.skipped} (no AWS connection or workspace deleted), ` +
      `inactive ${summary.inactive}, failed ${summary.failed}, locked ${summary.locked}, platform_failed ${summary.platformFailed}` +
      (summary.notAttempted > 0 ? `, ${summary.notAttempted} remaining not checked (stopped early)` : '') +
      `; ${summary.accounts} AWS account(s) in ${summary.organizations} organization(s)`
    );
    return summary;
  }

  /**
   * One account's cycle, inside runInAwsAccount: its job lease, its scan, then its
   * SOC 2 evidence. Everything it reads and writes is this account's. Counts its own
   * outcome in `summary`; a failed scan is logged and counted here, never thrown.
   */
  private async scanAccount(org: { id: string; name: string }, account: AwsAccountRow, label: string, summary: DiscoveryRunSummary): Promise<AccountOutcome> {
    // The account's job lease for this cycle (multi-region plan M4b, §4.3), so each
    // account is scanned once per cycle across every process and host -- and across
    // overlapping ticks of this one (node-cron's noOverlap defaults to false). Held,
    // or completed within the last five hours: skipped.
    let jobSession: LeaseSession | null;
    try {
      jobSession = await onTaggedConnection(this.pool, org.id, (client) => openDiscoveryJobSession(this.pool, client, org.id, account, this.leaseTiming));
    } catch (error: unknown) {
      const { name, message } = error instanceof Error ? error : { name: 'Error', message: String(error) };
      console.error(`[Resource Discovery Job] Failed for ${label}: could not take its job lease (${name}):`, message);
      summary.failed++;
      return 'not_attempted';
    }
    if (!jobSession) {
      console.log(`[Resource Discovery Job] Skipping ${label}: its discovery is already running or ran within the last cycle (job lease held)`);
      summary.locked++;
      return 'not_attempted';
    }
    // Released without completion when the scan lease was held (a manual scan is
    // running): the next cycle tries again. Completed otherwise, scan succeeded or not.
    let scanLeaseHeld = false;

    try {
      try {
        console.log(`[Resource Discovery Job] Scanning organization: ${org.name} (${label.replace(/^org /, '')})`);
        const discoveryResult = await this.service.discoverAllResources(org.id);
        summary.scanned++;
        console.log(
          `[Resource Discovery Job] ${org.name}: ` +
          `Discovered ${discoveryResult.resources_discovered}, ` +
          `Updated ${discoveryResult.resources_updated}, ` +
          `Errors: ${discoveryResult.errors.length}`
        );
      } catch (error: any) {
        // Any failure here skips SOC 2 computation for the account this cycle:
        // discoverAllResources() throwing means it never reached its own
        // resource_discovery_jobs completion write for this attempt, so there is
        // nothing new for this cycle to compute from.
        if (isScanAlreadyRunning(error)) {
          console.log(`[Resource Discovery Job] Skipping ${label}: a scan for its AWS account is already running (scan lease held)`);
          scanLeaseHeld = true;
          summary.locked++;
          return 'not_attempted';
        }
        if (isWorkspaceNotActive(error)) {
          console.log(`[Resource Discovery Job] Skipping ${label}: its workspace is no longer active`);
          summary.skipped++;
          return 'workspace_ended';
        }
        if (isPlatformAwsCredentialsUnavailable(error) && isPlatformCredentialFailure(error.cause)) {
          summary.platformFailed++;
          return 'credentials_failed'; // logged by scanOrganizations, which may stop the run instead
        }
        if (isPlatformAwsCredentialsUnavailable(error)) {
          summary.platformFailed++;
          console.error(`[Resource Discovery Job] Failed for ${label}: ${error.name}: the platform's IAM policies refused AssumeRole for this organization's role`);
        } else {
          summary.failed++;
          console.error(`[Resource Discovery Job] Failed for ${label} (${awsErrorForLog(error)})`);
        }
        return 'attempted';
      }

      // PHASE 5 -- SOC 2 evidence computation. Runs strictly after this account's
      // discovery attempt has finished and persisted its own completion state
      // (resource_discovery_jobs, aws_resources, account_security_findings).
      //
      // Deliberately its own try/catch, entirely separate from discovery's above: a
      // SOC 2 computation failure must never be reported as, or mistaken for, a
      // discovery failure, and must never stop the run from reaching the next
      // account -- discovery for this account already succeeded/was recorded above
      // regardless of what happens next.
      //
      // No separate completeness gate is re-implemented here on purpose:
      // computeAndPersistEvidence() already consults the one structurally-persisted
      // completeness signal (Soc2EvidenceRepository.isLatestDiscoveryComplete(), i.e.
      // resource_discovery_jobs.compliance_scan_completed) internally, per criterion,
      // to decide whether an absence of findings may become SUPPORTS or must stay
      // UNKNOWN. A second, cruder gate here (e.g. skipping computation whenever
      // discoveryResult.errors is non-empty) would be wrong, not just redundant: that
      // errors array also covers cost-analysis and orphaned-resource detection, which
      // have nothing to do with SOC 2's actual evidence sources, and would
      // needlessly withhold evidence for an account whose aws_resources /
      // account_security_findings are otherwise fine and fresh -- the same
      // whole-job-status pitfall onboarding.service.ts already avoids by checking
      // aws_resources directly instead of resource_discovery_jobs.status.
      try {
        const soc2StartedAt = Date.now();
        // F14: its one transaction is fenced with this account's job lease.
        const lease = jobSession;
        lease.checkpoint();
        await lease.watch(() => this.soc2EvidenceService.computeAndPersistEvidence(org.id, lease.lease));
        console.log(
          `[Resource Discovery Job] ${org.name}: SOC 2 evidence computed (${Date.now() - soc2StartedAt}ms)`
        );
      } catch (error: any) {
        console.error(
          `[Resource Discovery Job] SOC 2 evidence computation failed for ${org.name}:`,
          error.message
        );
        // Non-fatal: this account's discovery result above is unaffected, and the
        // run continues to the next account regardless.
      }
      return 'attempted';
    } finally {
      if (scanLeaseHeld) await jobSession.end();
      else await jobSession.complete();
    }
  }

  /**
   * The organization's active AWS accounts, primary first (listEligibleAwsAccounts),
   * or, when it has none, whether it has rows that are not eligible. Read inside a
   * transaction tagged for that organization (the tag ends with it) and filtered by
   * it, so the answer never comes from another organization's row.
   */
  private async getAwsConnections(organizationId: string): Promise<AwsConnections> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(workspaceTagSql({ local: true }), [organizationId]);
      const accounts = await listEligibleAwsAccounts(client, organizationId);
      const ineligible = accounts.length > 0 ? [] : (await readAwsAccountConnection(client, organizationId)).ineligibleStatuses;
      await client.query('COMMIT');
      if (accounts.length > 0) return { kind: 'active', accounts };
      if (ineligible.length === 0) return { kind: 'none' };
      return { kind: 'inactive', status: ineligible.length === 1 ? ineligible[0] : ineligible.map((status) => status ?? 'null').join(', ') };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Stop the resource discovery job
   */
  stop(): void {
    if (this.task) {
      this.task.stop();
      this.task = null;
      console.log('[Resource Discovery Job] Stopped');
    }
  }

  /**
   * Check if the job is running
   */
  isRunning(): boolean {
    return this.task !== null;
  }

  /**
   * Manually trigger discovery for all organizations (for testing)
   */
  async triggerManualScan(): Promise<void> {
    console.log('[Resource Discovery Job] Manual scan triggered');
    await this.runDiscoveryForAllOrganizations();
  }
}
