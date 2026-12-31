import { isLowActivityFinding } from '@/lib/finding-display'
import type { AWSResource } from '@/lib/services/aws-resources.service'
import type { CostAnalysisRun } from '@/lib/services/cost-recommendations.service'
import type { ListedApproval, Risk, RiskReason, RoleAccess } from '@/lib/services/remediation-approvals.service'
import type { CostRecommendation } from '@/lib/types'
import { place } from './outcomes'

const HOUR_MS = 3_600_000
const DAY_MS = 24 * HOUR_MS
/** backend config/low-activity-rule.ts LOW_ACTIVITY_STOP_EVIDENCE_MAX_AGE_HOURS */
const EVIDENCE_MAX_AGE_MS = 13 * HOUR_MS
export const RECENT_DAYS = 30

export const COST_OPTIMIZATION_HREF = '/cost-optimization'

// ─── Times ──────────────────────────────────────────────────────────────────

const TIME: Intl.DateTimeFormatOptions = { hour: 'numeric', minute: '2-digit' }
const DAY: Intl.DateTimeFormatOptions = { month: 'short', day: 'numeric' }
const show = (iso: string, options: Intl.DateTimeFormatOptions) => new Date(iso).toLocaleString('en-US', options)

/** "Dec 30, 9:15 AM" */
export const dateTime = (iso: string) => show(iso, { ...DAY, ...TIME })
export const timeOnly = (iso: string) => show(iso, TIME)
export const dayOnly = (iso: string) => show(iso, DAY)
/** "today, 7:00 AM", else "Dec 30, 9:15 AM" */
export const checkedAt = (iso: string, now: Date) =>
  new Date(iso).toDateString() === now.toDateString() ? `today, ${timeOnly(iso)}` : dateTime(iso)

const count = (n: number, unit: string) => `${n} ${unit}${n === 1 ? '' : 's'}`
/** "18 hours", or minutes in the last hour. Never more than is left by over half an hour. */
export function timeLeft(iso: string, now: Date): string {
  const ms = Math.max(0, Date.parse(iso) - now.getTime())
  return ms >= HOUR_MS ? count(Math.round(ms / HOUR_MS), 'hour') : count(Math.max(1, Math.ceil(ms / 60_000)), 'minute')
}
export const minutesBetween = (from: string, to: string) => count(Math.max(1, Math.round((Date.parse(to) - Date.parse(from)) / 60_000)), 'minute')
export const withinRecentDays = (iso: string | null, now: Date) => iso !== null && now.getTime() - Date.parse(iso) <= RECENT_DAYS * DAY_MS

// ─── Tags and names ─────────────────────────────────────────────────────────

/** A tag's value, its key matched as the backend matches it (any case, trimmed); empty is missing. */
export function tagOf(tags: Record<string, string> | null | undefined, key: string): string | null {
  const found = Object.entries(tags ?? {}).find(([k, v]) => k.trim().toLowerCase() === key && typeof v === 'string' && v.trim() !== '')
  return found ? found[1].trim() : null
}

export type Inventory = ReadonlyMap<string, AWSResource>
const keyOf = (resourceId: string, region: string) => `${region} ${resourceId}`
export const inventoryOf = (resources: readonly AWSResource[]): Inventory => new Map(resources.map((r) => [keyOf(r.resource_id, r.region), r]))
export const resourceIn = (inventory: Inventory, resourceId: string, region: string) => inventory.get(keyOf(resourceId, region))

/** Environment and owner of a fix. `known` is false when the tags weren't read: then nothing is said about them. */
export interface Whose { known: boolean; environment: string | null; owner: string | null }
export function whoseOf(resource: AWSResource | undefined): Whose {
  return { known: resource !== undefined, environment: tagOf(resource?.tags, 'environment'), owner: tagOf(resource?.tags, 'owner') ?? tagOf(resource?.tags, 'team') }
}

export const lastFour = (accountId: string | null | undefined) => (accountId ? `…${accountId.slice(-4)}` : null)

/** Joined with " · ", leaving out what isn't known. */
export const dotted = (...parts: Array<string | null | undefined | false>) => parts.filter(Boolean).join(' · ')

// ─── Low-activity findings ──────────────────────────────────────────────────

const text = (value: unknown): string | null => (typeof value === 'string' && value.trim() !== '' ? value : null)

export interface IdleFinding {
  id: string
  resourceId: string
  name: string
  region: string
  instanceType: string | null
  launchTime: string | null
  evaluatedAt: string
  /** The smallest whole percent every day's CPU peak stayed under. */
  cpuUnder: number | null
  windowDays: number | null
}

/** A low-activity finding's own evidence; null for any other finding, or one without its evaluation time. */
export function idleFindingOf(finding: CostRecommendation): IdleFinding | null {
  if (finding.status !== 'ACTIVE' || finding.resourceType !== 'EC2' || !isLowActivityFinding(finding)) return null
  const low = (finding.metadata?.low_activity ?? {}) as Record<string, unknown>
  const evaluatedAt = text(low.evaluated_at)
  if (!evaluatedAt || Number.isNaN(Date.parse(evaluatedAt)) || !finding.awsRegion) return null
  const peak = (low.worst as { cpu_peak_percent?: unknown } | undefined)?.cpu_peak_percent
  const days = Math.round((Date.parse(String(low.window_end)) - Date.parse(String(low.window_start))) / DAY_MS)
  return {
    id: finding.id, resourceId: finding.resourceId, name: finding.resourceName || finding.resourceId, region: finding.awsRegion,
    instanceType: text(finding.metadata?.instance_type), launchTime: text(low.launch_time), evaluatedAt,
    cpuUnder: typeof peak === 'number' && Number.isFinite(peak) ? Math.floor(peak) + 1 : null,
    windowDays: Number.isFinite(days) && days > 0 ? days : null,
  }
}

/**
 * Awaiting approval (canvas build rule): evidence at most 13 hours old and no
 * approval that is approved or being applied. A finding outlives its instance's
 * stop until the next scan, so one judged before that instance's last stopped,
 * gone or unconfirmed result is left out. Matched by instance and Region: each
 * scan gives a finding a new ID.
 */
export function isAwaiting(finding: IdleFinding, approvals: readonly ListedApproval[], now: Date): boolean {
  if (now.getTime() - Date.parse(finding.evaluatedAt) > EVIDENCE_MAX_AGE_MS) return false
  return approvals.every((approval) => {
    if (approval.resourceId !== finding.resourceId || approval.region !== finding.region) return true
    const { tab } = place(approval)
    if (tab === 'approved' || tab === 'applying') return false
    if (tab !== 'stopped' && tab !== 'couldnt_confirm') return true
    const ended = approval.run?.finishedAt ?? approval.closedAt
    return ended === null || Date.parse(finding.evaluatedAt) > Date.parse(ended)
  })
}

export const lastCompletedRun = (runs: readonly CostAnalysisRun[]) => runs.find((run) => run.status === 'completed' && run.completed_at !== null) ?? null

/** Whether every one of these findings was judged by that scan. */
export function allFromRun(findings: readonly IdleFinding[], run: CostAnalysisRun): boolean {
  return findings.length > 0 && findings.every(({ evaluatedAt }) => {
    const at = Date.parse(evaluatedAt)
    return at >= Date.parse(run.started_at) && at <= Date.parse(run.completed_at as string)
  })
}

// ─── Risk ───────────────────────────────────────────────────────────────────

const REASON_TEXT: Record<RiskReason, string> = {
  production: 'tagged production', no_environment_tag: 'no environment tag', no_owner: 'no owner', auto_assigned_public_ip: 'auto-assigned public IP',
}
export const riskName = ({ level }: Pick<Risk, 'level'>) => `${level.charAt(0).toUpperCase()}${level.slice(1)} risk`
export const riskText = (risk: Risk) => (risk.reasons.length === 0 ? riskName(risk) : `${riskName(risk)} · ${risk.reasons.map((r) => REASON_TEXT[r] ?? r).join(', ')}`)

// ─── The remediation role (MV-2) ────────────────────────────────────────────

const WONT_APPLY = "so DevControl won't apply anything with it. You can still apply fixes yourself."
/** backend services/remediation-access/role-check.ts: the specific problem, by code, then by status. */
const ROLE_PROBLEMS: Readonly<Record<string, string>> = {
  other_policies_attached: 'Other policies are attached to the role',
  role_not_found: 'The role was removed',
  removed: 'The role was removed',
  policy_differs: "The role's permissions policy no longer matches DevControl's template",
  trust_mismatch: "The role's trust policy differs from DevControl's template",
  assume_denied: "DevControl can't assume the role",
  account_mismatch: 'The role is in a different AWS account',
  policy_unreadable: "The role can't be read",
}

export type RoleState = { kind: 'ready' | 'not_set_up'; lastCheckedAt: string | null } | { kind: 'attention'; problem: string }

export function roleStateOf(access: RoleAccess): RoleState {
  if (access.status === 'ready' || access.status === 'not_set_up') return { kind: access.status, lastCheckedAt: access.lastCheckedAt }
  const problem = ROLE_PROBLEMS[access.statusCode ?? ''] ?? ROLE_PROBLEMS[access.status] ?? ROLE_PROBLEMS.policy_unreadable
  return { kind: 'attention', problem: `${problem}, ${WONT_APPLY}` }
}

/** The instance in the AWS console, in its own Region. */
export const consoleHref = (region: string, instanceId: string) =>
  `https://${region}.console.aws.amazon.com/ec2/home?region=${encodeURIComponent(region)}#InstanceDetails:instanceId=${encodeURIComponent(instanceId)}`
