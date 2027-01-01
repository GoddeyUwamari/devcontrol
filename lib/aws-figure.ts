/**
 * What a cost finding may say about AWS's own monthly figure (C4b-on ON-8, founder ruling N-4). AWS's amount is
 * never recomputed, converted or added to a total. "No AWS figure" is only for a finding AWS gave none:
 *
 *   amount     a USD amount above $0
 *   no_saving  a USD amount of $0 or below (an after-discounts $0 is never replaced by the On-Demand amount)
 *   not_usd    an amount in another currency
 *   none       AWS gave none: the served key is there and holds null
 *   withheld   not served (the key is absent: a previous AWS account's, say), or not readable: nothing may be
 *              said about AWS's figure
 */
export type AwsFigureKind = 'after' | 'ondemand'
export type AwsFigure =
  | { state: 'amount'; amount: number; kind: AwsFigureKind; source: string | null }
  | { state: 'no_saving'; kind: AwsFigureKind }
  | { state: 'not_usd' }
  | { state: 'none' }
  | { state: 'withheld' }

/** The stored issues of the EC2 rightsizing check's two findings, and of DevControl's own low-activity check (backend optimization-rules.ts). */
export const ISSUE_EC2_RIGHTSIZING = 'EC2 Rightsizing'
export const ISSUE_EC2_AWS_IDLE = 'Idle instance, reported by AWS'
const ISSUE_EC2_IDLE_INSTANCE = 'Idle Instance'

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

type Finding = { issue?: string | null; metadata?: Record<string, unknown> | null }
const WITHHELD: AwsFigure = { state: 'withheld' }

/** One reported amount ({ currency, value }, or null) as a figure. */
function figureOf(reported: unknown, kind: unknown, source: unknown): AwsFigure {
  if (reported === null) return { state: 'none' }
  if (!isRecord(reported) || typeof reported.value !== 'number' || !Number.isFinite(reported.value) || typeof reported.currency !== 'string') return WITHHELD
  if (reported.currency !== 'USD') return { state: 'not_usd' }
  if (kind !== 'after' && kind !== 'ondemand') return WITHHELD
  return reported.value > 0
    ? { state: 'amount', amount: reported.value, kind, source: typeof source === 'string' ? source : null }
    : { state: 'no_saving', kind }
}

/** AWS's monthly figure on this finding. Any other check's finding has none to speak of: withheld. */
export function awsFigureOf({ issue, metadata }: Finding): AwsFigure {
  if (issue === ISSUE_EC2_RIGHTSIZING) {
    const rightsizing = metadata?.ec2_rightsizing
    const estimate = isRecord(rightsizing) ? rightsizing.aws_compute_optimizer_estimate : undefined
    if (!isRecord(estimate)) return WITHHELD
    const after = estimate.after_discounts_monthly ?? null
    return after === null
      ? figureOf(estimate.on_demand_monthly, 'ondemand', estimate.savings_estimation_source)
      : figureOf(after, 'after', estimate.savings_estimation_source)
  }
  if (issue === ISSUE_EC2_AWS_IDLE || issue === ISSUE_EC2_IDLE_INSTANCE) return storedFigure(metadata?.aws_idle_estimate)
  return WITHHELD
}

/** AWS's figure beside a low-activity finding it calls over-provisioned. */
export function awsSignalFigureOf({ metadata }: Finding): AwsFigure {
  return storedFigure(metadata?.aws_rightsizing_signal)
}

/** { monthly, kind, source } as the scan stores it. */
function storedFigure(estimate: unknown): AwsFigure {
  return isRecord(estimate) ? figureOf(estimate.monthly, estimate.kind, estimate.source) : WITHHELD
}

/** Whether the response carries any of AWS's own evidence on this finding. Never while the gate is off. */
export function carriesAwsEvidence({ metadata }: Finding): boolean {
  const rightsizing = metadata?.ec2_rightsizing
  return isRecord(metadata?.aws_idle_estimate) || isRecord(metadata?.aws_rightsizing_signal)
    || (isRecord(rightsizing) && isRecord(rightsizing.aws_compute_optimizer_estimate))
}
