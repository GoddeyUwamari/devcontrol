/**
 * AWS's own monthly figure on a cost finding (C4b-on ON-3; build plan §4, §9). It is AWS's
 * estimate as AWS returned it: never recomputed, converted or added to any total. This module
 * only says whether a finding carries one, and how the activity feed words it.
 *
 * Pass metadata that has been through publicCostMetadata (public-cost-finding.ts), so a figure
 * §5 rule (d) withholds isn't there to read.
 */
import { AWS_IDLE_ESTIMATE_KEY } from '../config/cost-finding-metadata';
import { ISSUE_EC2_AWS_IDLE, ISSUE_EC2_IDLE_INSTANCE, ISSUE_EC2_RIGHTSIZING } from '../config/optimization-rules';
import { formatSavingsCents } from '../utils/formatSavingsCurrency';
import { LESS_THAN_ONE_CENT } from './estimated-savings';

const record = (value: unknown): Record<string, unknown> =>
  (typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {});

/** A USD amount above $0, else null: another currency is never converted, and $0 is no figure (D4). */
function usdAboveZero(reported: unknown): number | null {
  const { currency, value } = record(reported);
  return currency === 'USD' && typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
}

/**
 * AWS's USD/month figure on this finding, or null. Rightsizing: the after-discounts amount
 * when AWS supplied one, else On-Demand (B2); an after-discounts $0 is not replaced by the
 * On-Demand amount. Idle: the amount stored with AWS's idle verdict. No other issue has one.
 */
export function awsMonthlyFigure(issue: string, metadata: unknown): number | null {
  if (issue === ISSUE_EC2_RIGHTSIZING) {
    const estimate = record(record(record(metadata).ec2_rightsizing).aws_compute_optimizer_estimate);
    return usdAboveZero(estimate.after_discounts_monthly ?? estimate.on_demand_monthly);
  }
  if (issue === ISSUE_EC2_AWS_IDLE || issue === ISSUE_EC2_IDLE_INSTANCE) {
    return usdAboveZero(record(record(metadata)[AWS_IDLE_ESTIMATE_KEY]).monthly);
  }
  return null;
}

/** /stats aws_figure_findings: how many findings carry a figure of AWS's. A count, never a sum. */
export function countAwsFigureFindings(findings: ReadonlyArray<{ issue: string; metadata?: unknown }>): number {
  return findings.filter(({ issue, metadata }) => awsMonthlyFigure(issue, metadata) !== null).length;
}

/** The locked mock's activity phrases (render.tsx actAws, actNone), at cent precision as the feed. */
export const NO_AWS_FIGURE_PHRASE = 'no AWS figure';
export function awsEstimatePhrase(figure: number | null): string {
  if (figure === null) return NO_AWS_FIGURE_PHRASE;
  return `AWS estimate ${figure < 0.01 ? LESS_THAN_ONE_CENT : formatSavingsCents(figure)}/mo`;
}
