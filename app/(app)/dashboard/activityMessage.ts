/**
 * Recent activity's display wording (launch fixes 6 and 7). Display only: the
 * feed's stored message (GET /api/platform/activity, backend
 * activity-feed.service.ts) is unchanged, and any message that doesn't have the
 * expected shape is shown exactly as it came.
 *
 * - Fix 6: a security finding's severity and category are cased for display:
 *   "Security finding detected · medium iam issue" reads "… · Medium IAM issue".
 * - Fix 7: a cost opportunity is shortened so it fits one line:
 *   "Cost optimization found · S3 Lifecycle Optimization — up to $0.01/month opportunity"
 *   reads "Cost opportunity found · S3 lifecycle, up to $0.01/mo". The amount and
 *   its kind ("up to", "~", "less than", "no dollar estimate", default estimate)
 *   are the feed's own; only the wording around them is shorter.
 *
 * Pure and in its own module (a Next.js page may export only its component).
 */
import type { ActivityEvent } from '@/lib/services/activity-feed.service'

const SEVERITY_LABEL: Record<string, string> = {
  critical: 'Critical',
  high: 'High',
  medium: 'Medium',
  low: 'Low',
}

/** account_security_findings categories (AccountFindingCategory) as they are written in prose. */
const CATEGORY_LABEL: Record<string, string> = {
  iam: 'IAM',
  networking: 'networking',
}

const SECURITY_MESSAGE = /^Security finding (detected|resolved) · (\S+) (.+) issue$/

/** "Security finding detected · Medium IAM issue"; any other message unchanged. */
export function securityActivityMessage(message: string): string {
  const m = SECURITY_MESSAGE.exec(message)
  if (!m) return message
  const [, verb, severity, category] = m
  const severityLabel = SEVERITY_LABEL[severity.toLowerCase()]
  if (!severityLabel) return message
  return `Security finding ${verb} · ${severityLabel} ${CATEGORY_LABEL[category.toLowerCase()] ?? category} issue`
}

/**
 * The short name of each cost check's stored issue text (backend
 * config/optimization-rules.ts ISSUE_*, and the low-activity rule's display
 * label). An issue not listed keeps its own text.
 */
export const SHORT_COST_ISSUE: Record<string, string> = {
  'S3 Lifecycle Optimization': 'S3 lifecycle',
  'Idle Instance': 'Idle instance',
  'Low-activity instance': 'Low-activity instance',
  'Oversized Instance': 'Oversized instance',
  'Unused Elastic IP': 'Unused Elastic IP',
  'Reserved Instance Opportunity': 'Reserved Instances',
  'Unattached EBS Volume': 'Unattached EBS volume',
  'gp2 to gp3 Migration Opportunity': 'gp2 to gp3',
  'Old-Generation Instance': 'Old-generation instance',
  'Low-Usage Lambda Function': 'Low-usage Lambda',
  'DynamoDB Capacity Review Opportunity': 'DynamoDB capacity',
  'DynamoDB Capacity Mode Comparison': 'DynamoDB capacity mode',
  'Idle RDS Instance': 'Idle RDS instance',
  'Old EBS Snapshot': 'Old EBS snapshot',
  'Idle NAT Gateway': 'Idle NAT gateway',
  'Unused Log Group': 'Unused log group',
  'Log Group With No Retention Limit': 'Log group with no retention limit',
  'EC2 Rightsizing': 'EC2 rightsizing',
  'Idle instance, reported by AWS': 'Idle instance (AWS)',
  'EKS Extended Support': 'EKS extended support',
}

const COST_PREFIX = 'Cost optimization found · '
const COST_SEPARATOR = ' — '

/** The feed's savings phrase, shorter: "/month opportunity" → "/mo"; the default-estimate note kept, shorter. */
function shortSavingsPhrase(phrase: string): string {
  return phrase
    .replace(' (upper bound)', '')
    .replace(' (default estimate, price unknown)', ' (default estimate)')
    .replace('/month opportunity', '/mo')
    .replace('/month', '/mo')
}

/** "Cost opportunity found · S3 lifecycle, up to $0.01/mo"; any other message unchanged. */
export function costActivityMessage(message: string): string {
  if (!message.startsWith(COST_PREFIX)) return message
  const rest = message.slice(COST_PREFIX.length)
  const at = rest.lastIndexOf(COST_SEPARATOR)
  if (at <= 0) return message
  const issue = rest.slice(0, at)
  const phrase = rest.slice(at + COST_SEPARATOR.length)
  if (!phrase) return message
  return `Cost opportunity found · ${SHORT_COST_ISSUE[issue] ?? issue}, ${shortSavingsPhrase(phrase)}`
}

/** The row's title line, as Recent activity shows it. */
export function activityDisplayMessage(event: Pick<ActivityEvent, 'type' | 'message'>): string {
  if (event.type === 'security') return securityActivityMessage(event.message)
  if (event.type === 'optimization') return costActivityMessage(event.message)
  return event.message
}
