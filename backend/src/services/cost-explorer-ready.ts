/**
 * Cost Explorer not-ready fix (review-logs/connect/ce-not-ready-stage-a.md; founder rulings
 * F4 and F7, Dec 2): what a SUCCESSFUL Cost Explorer read for a connection updates.
 *
 * F4. The connection's saved ce:GetCostAndUsage check, when it is not_ready, becomes verified
 *     (markCostExplorerCheckVerified): no AWS request, fenced on the connection the read used,
 *     for that organization's connected account only, idempotent, never over a denied entry
 *     or a check saved after the read started.
 *
 * F7. Only when THAT write changed the entry (so at most once per not_ready check), and no
 *     home-region proposal was ever made for the connection (none saved, or the connect-time
 *     one was unavailable): the existing proposal logic runs once, under its existing
 *     eligibility conditions (a Cost Explorer client and an account ID parsed from the role
 *     ARN, as proposeHomeRegion in aws.routes.ts requires), with the read's own Cost Explorer
 *     client (one GetCostAndUsage request, USD 0.01, as at connect). A result that is again
 *     unavailable is not saved (the stored unavailable stays). A decided proposal is saved
 *     fenced, only while none was ever made (saveRetriedHomeRegionProposal).
 *
 * Never throws and never fails or delays the read that called it (the caller does not wait).
 * Logs fixed text, the organization ID and error names only: never an AWS message.
 */
import { pool as defaultPool } from '../config/database';
import { awsConnectionIdentity, homeRegionOf, type AwsAccountRow } from '../repositories/aws-accounts.repository';
import {
  homeRegionProposalNeverMade,
  isHomeRegionProposalUnavailable,
  logChecksWriteFailure,
  markCostExplorerCheckVerified,
  readHomeRegionProposal,
  saveRetriedHomeRegionProposal,
} from '../repositories/aws-connection-checks.repository';
import { withConnectionFence, type FenceConnectionSource } from './aws-connection-fence';
import { evaluateHomeRegionProposal, type CostExplorerSender } from './home-region-proposal';
import { parseAccountIdFromArn } from '../utils/awsAccountId';

export type CostReadFollowUp = {
  /** Whether this call turned the saved not_ready check into verified. */
  flipped: boolean;
  /** What the F7 retry did: not_run (no flip, or a proposal exists), not_eligible, unavailable, saved, not_saved. */
  proposal: 'not_run' | 'not_eligible' | 'unavailable' | 'saved' | 'not_saved';
};

export async function afterCostExplorerReadSucceeded(params: {
  organizationId: string;
  /** The aws_accounts row whose credentials made the read. */
  account: AwsAccountRow;
  /** When the read started: a check saved later is never overwritten. */
  readStartedAt: Date;
  /** The read's own Cost Explorer client (for the F7 retry only); null: no retry. */
  costExplorer: CostExplorerSender | null;
  source?: FenceConnectionSource;
  now?: () => Date;
}): Promise<CostReadFollowUp> {
  const { organizationId, account } = params;
  const source = params.source ?? defaultPool;
  const identity = awsConnectionIdentity(account);
  let flipped: boolean;
  try {
    flipped = await markCostExplorerCheckVerified(organizationId, identity, account.id, params.readStartedAt, source);
  } catch (error: unknown) {
    logChecksWriteFailure('Cost Explorer check update', organizationId, error);
    return { flipped: false, proposal: 'not_run' };
  }
  if (!flipped) return { flipped, proposal: 'not_run' };
  console.log(`[Connection checks] Cost Explorer check for org ${organizationId}: not_ready -> verified (a cost read succeeded)`);
  return { flipped, proposal: await retryHomeRegionProposal(params, identity, source) };
}

async function retryHomeRegionProposal(
  params: Parameters<typeof afterCostExplorerReadSucceeded>[0],
  identity: string,
  source: FenceConnectionSource
): Promise<CostReadFollowUp['proposal']> {
  const { organizationId, account } = params;
  try {
    const stored = await withConnectionFence(source, organizationId, identity, (client) => readHomeRegionProposal(client, organizationId, account.id));
    if (!homeRegionProposalNeverMade(stored)) return 'not_run';
    const accountId = parseAccountIdFromArn(account.role_arn ?? '') ?? null;
    if (!params.costExplorer || !accountId) return 'not_eligible';
    const at = (params.now ?? (() => new Date()))();
    const proposal = await evaluateHomeRegionProposal(params.costExplorer, accountId, homeRegionOf(account), at);
    if (proposal.state === 'unavailable') {
      console.warn(`[HomeRegion] proposal retry unavailable for org ${organizationId} (${proposal.reason}${proposal.errorName ? `, ${proposal.errorName}` : ''})`);
      return 'unavailable';
    }
    const saved = await saveRetriedHomeRegionProposal(organizationId, identity, account.id, { state: proposal.state, proposal: proposal.proposal, at }, source);
    console.log(`[HomeRegion] proposal retry for org ${organizationId}: ${saved ? proposal.state : 'not saved (a proposal exists)'}`);
    return saved ? 'saved' : 'not_saved';
  } catch (error: unknown) {
    if (isHomeRegionProposalUnavailable(error)) console.warn(`[HomeRegion] proposal retry not recorded for org ${organizationId} (columns not there yet)`);
    else logChecksWriteFailure('home region proposal retry', organizationId, error);
    return 'not_saved';
  }
}
