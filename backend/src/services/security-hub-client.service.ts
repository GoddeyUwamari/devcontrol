/**
 * Narrow Security Hub API wrapper. Read-only: GetEnabledStandards, DescribeStandards,
 * GetFindings, DescribeStandardsControls. No write operations (no BatchUpdateFindings,
 * no UpdateFindingAggregator) -- none are needed by this feature and none are requested.
 *
 * Deliberately does NOT call BatchGetStandardsControlAssociations or
 * ListFindingAggregators/GetFindingAggregator: the former isn't needed once
 * Compliance.SecurityControlId is read directly off each finding (see
 * SecurityHubFindingEvidence), and aggregation-region discovery is explicitly out of
 * scope for v1 (approved decision) -- this client always operates against the org's
 * single configured `aws_accounts.region`, exactly like every other AWSClientFactory
 * consumer.
 *
 * Credentials: reuses AWSClientFactory.createClients() as-is -- same STS AssumeRole
 * flow, same role_arn/external_id/region lookup, no second credential path, no new
 * caching introduced here.
 */
import {
  SecurityHubClient,
  GetEnabledStandardsCommand,
  DescribeStandardsCommand,
  GetFindingsCommand,
  type Standard,
  type StandardsSubscription,
  type AwsSecurityFinding,
} from '@aws-sdk/client-securityhub';
import type { PublicErrorCode } from '../config/public-error-messages';
import { publicErrorCode, reportError, storedError } from './error-reference';
import {
  SecurityHubCapabilityResult,
  SecurityHubCapabilityStatus,
  SecurityHubFindingEvidence,
  SecurityHubStandardSummary,
} from '../types/security-hub-foundation.types';

const SEVERITY_MAP: Record<string, SecurityHubFindingEvidence['severity']> = {
  CRITICAL: 'critical',
  HIGH: 'high',
  MEDIUM: 'medium',
  LOW: 'low',
  INFORMATIONAL: 'informational',
};

/** Classifies a thrown AWS SDK error into the capability taxonomy, never fabricating ENABLED. Its text is only tested, never returned. */
function classifyError(err: unknown): { status: SecurityHubCapabilityStatus; code: PublicErrorCode } {
  const name = (err as { name?: string })?.name ?? '';
  const message = err instanceof Error ? err.message : String(err);

  const code = publicErrorCode(err);
  if (code === 'access_denied') return { status: 'NOT_GRANTED', code };
  // Security Hub returns InvalidAccessException when it isn't turned on for the account and
  // Region ("Account … is not subscribed to AWS Security Hub"), and also for an account
  // without permission, so its text decides.
  if (/Security Hub\b.*\bnot (enabled|subscribed)|\bnot (enabled|subscribed)\b.*\bSecurity Hub/i.test(message)) {
    return { status: 'NOT_AVAILABLE', code: 'security_hub_not_enabled' };
  }
  return name === 'InvalidAccessException' ? { status: 'NOT_GRANTED', code: 'access_denied' } : { status: 'ERROR', code };
}

/** A finding and the account AWS says it belongs to, which is checked and then dropped: it is never stored or returned. */
export type NormalizedFinding = SecurityHubFindingEvidence & { awsAccountId: string | null };

/**
 * The finding fields DevControl keeps, copied one by one; everything else on the
 * finding (resource details, product fields, descriptions) is never read. Applied
 * to each GetFindings page right after the call (see
 * __tests__/aws-response-classification.static.test.ts).
 */
export function normalizeFinding(finding: AwsSecurityFinding): NormalizedFinding | null {
  if (!finding.Id || !finding.ProductArn || !finding.CreatedAt || !finding.UpdatedAt) {
    // Malformed response from AWS -- skip rather than store a partially-identified row.
    return null;
  }
  const resource = finding.Resources?.[0];
  return {
    awsAccountId: finding.AwsAccountId ?? null,
    findingId: finding.Id,
    productArn: finding.ProductArn,
    region: finding.Region ?? null,
    title: finding.Title ?? '',
    severity: SEVERITY_MAP[finding.Severity?.Label ?? ''] ?? 'informational',
    complianceStatus: finding.Compliance?.Status ?? null,
    recordState: finding.RecordState === 'ARCHIVED' ? 'ARCHIVED' : 'ACTIVE',
    workflowStatus: finding.Workflow?.Status ?? null,
    securityControlId: finding.Compliance?.SecurityControlId ?? null,
    associatedStandardIds: (finding.Compliance?.AssociatedStandards ?? [])
      .map((s) => s.StandardsId)
      .filter((id): id is string => !!id),
    relatedRequirements: finding.Compliance?.RelatedRequirements ?? [],
    resourceType: resource?.Type ?? null,
    resourceId: resource?.Id ?? null,
    securityHubCreatedAt: finding.CreatedAt,
    securityHubUpdatedAt: finding.UpdatedAt,
    lastSeenAt: new Date().toISOString(),
  };
}

export class SecurityHubClientService {
  /**
   * Cheap capability probe -- one GetEnabledStandards call. Run this before any
   * findings pagination so NOT_GRANTED/NOT_AVAILABLE/ERROR short-circuit early.
   */
  static async checkCapability(client: SecurityHubClient, organizationId?: string): Promise<SecurityHubCapabilityResult> {
    try {
      await client.send(new GetEnabledStandardsCommand({ MaxResults: 1 }));
      return { status: 'ENABLED', checkedAt: new Date().toISOString(), error: null };
    } catch (err: unknown) {
      const { status, code } = classifyError(err);
      return { status, checkedAt: new Date().toISOString(), error: storedError(reportError('security_hub.capability', err, { code, context: { org: organizationId } })) };
    }
  }

  /**
   * Enabled standards for this account/region, joined with DescribeStandards for
   * human-readable names. Both calls are cheap/unpaginated in practice (an account has
   * at most a handful of standards enabled) but pagination is still honored rather than
   * assuming a single page.
   */
  static async getEnabledStandards(client: SecurityHubClient): Promise<SecurityHubStandardSummary[]> {
    const subscriptions: StandardsSubscription[] = [];
    let nextToken: string | undefined;
    do {
      const resp = await client.send(new GetEnabledStandardsCommand({ NextToken: nextToken, MaxResults: 100 }));
      subscriptions.push(...(resp.StandardsSubscriptions ?? []));
      nextToken = resp.NextToken;
    } while (nextToken);

    const allStandards: Standard[] = [];
    let standardsNextToken: string | undefined;
    do {
      const resp = await client.send(new DescribeStandardsCommand({ NextToken: standardsNextToken, MaxResults: 100 }));
      allStandards.push(...(resp.Standards ?? []));
      standardsNextToken = resp.NextToken;
    } while (standardsNextToken);

    const nameByArn = new Map(allStandards.map((s) => [s.StandardsArn, s.Name ?? s.StandardsArn ?? '']));

    return subscriptions
      .filter((s): s is StandardsSubscription & { StandardsArn: string } => !!s.StandardsArn)
      .map((s) => ({
        standardsArn: s.StandardsArn,
        name: nameByArn.get(s.StandardsArn) ?? s.StandardsArn,
        enabled: true, // GetEnabledStandards only ever returns subscriptions that exist/are enabled
      }));
  }

  /**
   * Paginated ACTIVE-finding retrieval. Yields one normalized page at a time so the
   * caller (SecurityHubSyncService) can persist incrementally and stop safely on a
   * mid-pagination failure without losing already-fetched pages. Filters server-side to
   * RecordState=ACTIVE only -- archived findings are already resolved by Security Hub
   * itself and are of no evaluation value in v1; see security-hub-sync.service.ts for
   * why this avoids ever needing to auto-resolve findings locally.
   *
   * Only `awsAccountId`'s findings (M8 V1-B, D3): a delegated administrator account, or
   * one with members, returns its whole organization's. Security Hub is asked for that
   * account alone, and a finding that names another account, or none, is dropped and
   * counted all the same.
   *
   * Bounded by MAX_PAGES as an internal runaway-loop safety valve only (not a product
   * limit on finding volume) -- 100 pages * 100 results/page = 10,000 findings.
   */
  static async *getActiveFindingsPaged(
    client: SecurityHubClient,
    awsAccountId: string
  ): AsyncGenerator<{ pageIndex: number; findings: SecurityHubFindingEvidence[]; otherAccount: number }> {
    const MAX_PAGES = 100;
    let nextToken: string | undefined;
    let pageIndex = 0;

    do {
      const resp = await client.send(
        new GetFindingsCommand({
          Filters: {
            RecordState: [{ Value: 'ACTIVE', Comparison: 'EQUALS' }],
            AwsAccountId: [{ Value: awsAccountId, Comparison: 'EQUALS' }],
          },
          MaxResults: 100,
          NextToken: nextToken,
        })
      );

      const normalized = (resp.Findings ?? [])
        .map(normalizeFinding)
        .filter((f): f is NormalizedFinding => f !== null);
      const findings = normalized
        .filter((f) => f.awsAccountId === awsAccountId)
        .map(({ awsAccountId: _checked, ...finding }): SecurityHubFindingEvidence => finding);

      yield { pageIndex, findings, otherAccount: normalized.length - findings.length };

      nextToken = resp.NextToken;
      pageIndex += 1;
    } while (nextToken && pageIndex < MAX_PAGES);
  }
}

export { classifyError as classifySecurityHubError };
