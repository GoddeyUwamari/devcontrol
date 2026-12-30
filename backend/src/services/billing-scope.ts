/**
 * Billing scope (billing-scope truth fix, founder ruling 2026-12-04): whether the
 * connected account's Cost Explorer scope is one AWS account or a consolidated bill
 * that also covers linked (member) accounts.
 *
 * Detected with the permission every connection already has (ce:GetCostAndUsage)
 * and the command DevControl already sends (GetCostAndUsageCommand): ONE MONTHLY
 * request for the UTC month to date, grouped by the LINKED_ACCOUNT dimension, with no
 * filter. No Organizations call, no IAM change.
 *
 * Two things leave this module. The scope is a COUNT, never an ID: what every page,
 * answer and cache uses. The linked accounts' IDs (linkedAccountIdsFromResults) go only
 * to the recorder (linked-account-recorder.ts), so the AI guard can hide them. The
 * response's DimensionValueAttributes (AWS account names) are never read. Nothing here
 * logs.
 *
 * - consolidated: the bill shows at least one account other than the connected one.
 *   linkedAccountCount = those other accounts; accountCount = linkedAccountCount + 1
 *   (the connected account itself, whether or not it had spend this month).
 * - single_account: the only account on the bill is the connected account.
 * - unknown: never read, the read failed, or it showed nothing to decide from (no
 *   groups yet, e.g. the first hours of a UTC month). Unknown changes no copy: a scope
 *   DevControl hasn't seen is never claimed.
 */
import type { GetCostAndUsageCommandInput, ResultByTime } from '@aws-sdk/client-cost-explorer'
import { Granularity, Metric } from '@aws-sdk/client-cost-explorer'
import { parseAccountIdFromArn, parseAwsAccountId } from '../utils/awsAccountId'

export type BillingScope =
  | { scope: 'consolidated'; accountCount: number; linkedAccountCount: number }
  | { scope: 'single_account' }
  | { scope: 'unknown' }

export const UNKNOWN_BILLING_SCOPE: BillingScope = Object.freeze({ scope: 'unknown' })

/**
 * A failed read is held this long per organization + connection + UTC day (the
 * Fargate pattern, FARGATE_SPEND_FAILURE_TTL_MS): no retry inside the window.
 */
export const BILLING_SCOPE_FAILURE_TTL_MS = 30 * 60 * 1000

/** The one request: the UTC month to date, MONTHLY, grouped by linked account, no filter. */
export function billingScopeRequest(monthToDate: { start: string; end: string }): GetCostAndUsageCommandInput {
  return {
    TimePeriod: { Start: monthToDate.start, End: monthToDate.end },
    Granularity: Granularity.MONTHLY,
    Metrics: [Metric.UNBLENDED_COST],
    GroupBy: [{ Type: 'DIMENSION', Key: 'LINKED_ACCOUNT' }],
  }
}

/** The group keys of the month to date. */
function accountsOnBill(results: readonly ResultByTime[], monthToDate: { start: string }): Set<string> {
  const current = results.find((r) => r.TimePeriod?.Start === monthToDate.start)
  const accounts = new Set<string>()
  for (const group of current?.Groups ?? []) {
    const key = group.Keys?.[0]
    if (typeof key === 'string' && key.trim() !== '') accounts.add(key.trim())
  }
  return accounts
}

/**
 * The IDs of the OTHER accounts on the bill, sorted, from the same results; a key that
 * isn't 12 digits is no account ID and is left out. Never the connection's own account
 * (its account_id, and the one its role names): recording that is connect's job, and a
 * row from here would hide that connect's is missing, which must stop AI (ruling D-4).
 */
export function linkedAccountIdsFromResults(
  results: readonly ResultByTime[],
  monthToDate: { start: string },
  connection: { account_id: string | null; role_arn: string },
): string[] {
  const own = new Set([connection.account_id?.trim(), parseAccountIdFromArn(connection.role_arn)])
  return [...accountsOnBill(results, monthToDate)].filter((id) => parseAwsAccountId(id) === id && !own.has(id)).sort()
}

/**
 * The scope from the request's results (every page, merged). Only the result for
 * the month to date is read. `connectedAccountId` is the connection's own 12-digit
 * ID (aws_accounts.account_id); when it is unknown the founder's literal rule
 * applies (more than one group: consolidated, counting the connected account among
 * them; exactly one: single account).
 */
export function billingScopeFromResults(
  results: readonly ResultByTime[],
  monthToDate: { start: string },
  connectedAccountId: string | null,
): BillingScope {
  const accounts = accountsOnBill(results, monthToDate)
  if (accounts.size === 0) return UNKNOWN_BILLING_SCOPE

  if (connectedAccountId === null) {
    return accounts.size > 1
      ? { scope: 'consolidated', accountCount: accounts.size, linkedAccountCount: accounts.size - 1 }
      : { scope: 'single_account' }
  }
  accounts.delete(connectedAccountId)
  const linkedAccountCount = accounts.size
  return linkedAccountCount === 0
    ? { scope: 'single_account' }
    : { scope: 'consolidated', accountCount: linkedAccountCount + 1, linkedAccountCount }
}

/**
 * The scope's fields on the evidence contract's CostExplorerScope
 * (ai-context-contract.ts): consolidatedBilling true / false / 'unknown', and the
 * linked-account count only when true. Never an account ID or name.
 */
export function costExplorerScopeBillingFields(scope: BillingScope):
  | { consolidatedBilling: true; linkedAccountCount: number }
  | { consolidatedBilling: false }
  | { consolidatedBilling: 'unknown' } {
  if (scope.scope === 'consolidated') return { consolidatedBilling: true, linkedAccountCount: scope.linkedAccountCount }
  if (scope.scope === 'single_account') return { consolidatedBilling: false }
  return { consolidatedBilling: 'unknown' }
}
