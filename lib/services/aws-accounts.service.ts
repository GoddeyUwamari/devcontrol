import api, { handleApiResponse } from '@/lib/api'

export interface AwsAccount {
  id: number
  org_id: string
  /** Full for the organization owner; the last four digits ("…3333") for every other role. */
  account_id: string
  /** Full for the owner; for every other role its account segment is the last four digits. */
  role_arn: string
  nickname: string | null
  /** Present for the organization owner only; absent for every other role. */
  external_id?: string | null
  region: string
  connected_at: string
  status: string
}

export interface ConnectInitData {
  externalId: string
  platformAccountId: string
  trustPolicy: object
  /**
   * The CloudFormation quick-create link, template version and hosted template URL, sent only
   * when the server switch is on and the template configuration is valid (AWS connect PR D2).
   * Otherwise absent, and the Connect AWS page's CloudFormation card stays hidden. The page
   * checks both URLs before rendering them (connect-aws/launchStackUrl.ts).
   */
  launchStack?: { url: string; templateVersion: string; templateUrl?: string }
}

export interface ConnectAwsPayload {
  roleArn: string
  nickname?: string
}

/**
 * One operation the post-connect permission check tested (backend connect-permission-check.ts).
 * not_ready (Cost Explorer not-ready fix, F5): ce:GetCostAndUsage only. Cost Explorer isn't available
 * for the account yet: waiting on AWS, neither passed nor failed.
 */
export type PermissionCheckStatus = 'verified' | 'denied' | 'not_verified' | 'not_ready'
export interface PermissionCheckEntry {
  action: string
  status: PermissionCheckStatus
  /**
   * Only on a denied entry: the call AWS refused when it was not `action` itself but a call
   * made before it (the Resource Explorer check's GetIndex or GetDefaultView, region-access PR 1 N-1).
   */
  refusedAction?: string
  /** Only 'transient', only on a not_verified ce:GetCostAndUsage entry: AWS didn't answer the check (F6). */
  cause?: 'transient'
}
export interface PermissionCheckReport {
  checks: PermissionCheckEntry[]
}

export interface ConnectAwsResult {
  account: AwsAccount
  /** Absent only from a server older than the permission check. */
  permissionCheck: PermissionCheckReport | null
}

/**
 * Whether the organization has an active AWS connection, as the server decides
 * it (GET /api/aws/accounts `connection.state`, backend routes/aws.routes.ts
 * readConnectionState): exactly one eligible ('active') aws_accounts row.
 *
 *   connected      the one active connection exists
 *   not_connected  none: no row, or only rows that are not active
 *   ambiguous      more than one active row: the server scans none of them
 *
 * Never derived from how many rows the list has, nor from any AWS-derived data
 * (stats, resources, spend): historical data left from an earlier connection
 * says nothing about the current one.
 */
export type AwsConnectionState = 'connected' | 'not_connected' | 'ambiguous'

export interface AwsAccountsAndConnection {
  accounts: AwsAccount[]
  connection: AwsConnectionState
  /** `connection.health` (AWS connect PR D1); null from a server without it, or when it couldn't be read. */
  health?: ConnectionHealthSummary | null
  /** The home-region keys of the same body (HR-1 + PR 3c G9); absent from an older server. */
  homeRegion?: HomeRegionAccountView
}

// ── Home region (HR-1; multi-region PR 3c) ──

/**
 * GET /api/aws/accounts `home_region_proposal.state` (backend home-region-proposal.ts
 * HomeRegionProposalView). The page shows a banner only for `proposed` and `split`,
 * exactly as the server says: it never works a state out from shares or amounts.
 */
export type HomeRegionProposalState =
  | 'proposed' | 'waiting' | 'not_applicable' | 'split' | 'split_waiting'
  | 'accepted' | 'dismissed' | 'superseded' | 'no_signal' | 'unavailable'
const PROPOSAL_STATES: readonly string[] = ['proposed', 'waiting', 'not_applicable', 'split', 'split_waiting', 'accepted', 'dismissed', 'superseded', 'no_signal', 'unavailable']

export interface RegionSpendShare { region: string; share: number; amount: number }

export interface HomeRegionProposalView {
  state: HomeRegionProposalState
  region: string | null
  /** [start, end) as Cost Explorer dates (end is exclusive). */
  period: { start: string; end: string } | null
  shares: RegionSpendShare[]
  other_regions: { count: number; share: number; amount: number } | null
  current: RegionSpendShare | null
  non_region_amount: number | null
}

export interface HomeRegionAccountView {
  proposal: HomeRegionProposalView | null
  previousHomeRegion: string | null
  homeRegionChangedAt: string | null
  /** G9: the caller's CURRENT membership is owner. Anything but `true` reads false (absent = false). */
  canChangeHomeRegion: boolean
}

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)
const isShare = (v: unknown): v is RegionSpendShare => {
  const s = v as RegionSpendShare | null
  return !!s && typeof s.region === 'string' && isNum(s.share) && isNum(s.amount)
}
const isDay = (v: unknown): v is string => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v)

/** `home_region_proposal` of a GET /api/aws/accounts body, as sent; null when absent or not recognized (no banner). */
export function parseHomeRegionProposal(body: unknown): HomeRegionProposalView | null {
  const p = body as Record<string, unknown> | null | undefined
  if (!p || typeof p !== 'object' || typeof p.state !== 'string' || !PROPOSAL_STATES.includes(p.state)) return null
  const period = p.period as { start?: unknown; end?: unknown } | null | undefined
  const other = p.other_regions as { count?: unknown; share?: unknown; amount?: unknown } | null | undefined
  return {
    state: p.state as HomeRegionProposalState,
    region: typeof p.region === 'string' ? p.region : null,
    period: period && isDay(period.start) && isDay(period.end) ? { start: period.start, end: period.end } : null,
    shares: Array.isArray(p.shares) ? p.shares.filter(isShare).map(({ region, share, amount }) => ({ region, share, amount })) : [],
    other_regions: other && isNum(other.count) && isNum(other.share) && isNum(other.amount) ? { count: other.count, share: other.share, amount: other.amount } : null,
    current: isShare(p.current) ? { region: p.current.region, share: p.current.share, amount: p.current.amount } : null,
    non_region_amount: isNum(p.non_region_amount) ? p.non_region_amount : null,
  }
}

/** The home-region keys of a GET /api/aws/accounts body. */
export function parseHomeRegionAccount(body: Record<string, unknown>): HomeRegionAccountView {
  return {
    proposal: parseHomeRegionProposal(body.home_region_proposal),
    previousHomeRegion: typeof body.previous_home_region === 'string' ? body.previous_home_region : null,
    homeRegionChangedAt: isDateOrNull(body.home_region_changed_at) ? body.home_region_changed_at : null,
    canChangeHomeRegion: body.can_change_home_region === true,
  }
}

/** GET /api/aws/accounts/home-region[?region=] (owner): what the change dialog shows. */
export interface HomeRegionPreview {
  current_home_region: string
  multi_region: boolean
  scan_in_progress: boolean
  regions: Array<{ region: string; opt_in_status: string | null; current: boolean; refusal: 'region_not_enabled' | 'region_excluded' | null }>
  target?: {
    region: string
    /** Null when a change to it would be accepted now; otherwise the refusal's name (not a code). */
    refusal: string | null
    cost_findings_leaving: { total: number; by_issue: Record<string, number> }
    /** Multi-region off: the resources that stay listed in the old home region; null with multi-region on. */
    resources_kept_in_old_region: number | null
  }
}

/** PUT /api/aws/accounts/home-region 200 `data`. */
export interface HomeRegionChangeResult {
  from: string
  to: string
  source: 'proposal' | 'split_choice' | 'manual'
  cost_findings_removed: { total: number; by_issue: Record<string, number> }
  /** True only when the follow-up scan took the scan lease (review L-6). */
  scan_started: boolean
}

/**
 * A refused or failed home-region request. `code` is the server's error code
 * (SCAN_IN_PROGRESS, REGION_NOT_ENABLED, HOME_REGION_OWNER_ONLY, NO_OPEN_PROPOSAL, …),
 * or null when the response carried none (a network error, an older server).
 * The page maps by code, never by HTTP status alone.
 */
export class HomeRegionRequestError extends Error {
  constructor(readonly code: string | null) {
    super(`HOME_REGION_REQUEST_FAILED${code ? `: ${code}` : ''}`)
    this.name = 'HomeRegionRequestError'
  }
}

function homeRegionError(err: unknown): HomeRegionRequestError {
  const code = errorResponse(err)?.data?.code
  return new HomeRegionRequestError(typeof code === 'string' ? code : null)
}

const CONNECTION_STATES: readonly string[] = ['connected', 'not_connected', 'ambiguous']

/**
 * The connection's health as the server displays it (backend services/connection-health.ts
 * displayHealth). `not_checked_recently` overrides every stored state once the last conclusive
 * check is more than 24 h old, so `ok` is always fresh.
 */
export type ConnectionHealthState = 'ok' | 'failing' | 'lost' | 'not_checked_recently' | 'not_checked_yet'
const HEALTH_STATES: readonly string[] = ['ok', 'failing', 'lost', 'not_checked_recently', 'not_checked_yet']

/** GET /api/aws/accounts `connection.health`: the display state and its date. */
export interface ConnectionHealthSummary {
  state: ConnectionHealthState
  since: string | null
}

const isDateOrNull = (value: unknown): value is string | null =>
  value === null || (typeof value === 'string' && !Number.isNaN(Date.parse(value)))

/**
 * `connection.health` of a GET /api/aws/accounts body. Null when absent (a server from
 * before PR D1, or a health row that couldn't be read) or not recognized: the caller
 * then shows what it showed before D1, never an error.
 */
export function parseConnectionHealth(connection: unknown): ConnectionHealthSummary | null {
  const health = (connection as { health?: unknown } | null | undefined)?.health as { state?: unknown; since?: unknown } | null | undefined
  if (!health || typeof health.state !== 'string' || !HEALTH_STATES.includes(health.state)) return null
  const since = health.since ?? null
  if (!isDateOrNull(since)) return null
  return { state: health.state as ConnectionHealthState, since }
}

/** One listing a scan was refused (backend aws-connection-checks.repository.ts SAVED_SCAN_SOURCES). */
export interface RefusedSource {
  source: string
  action: string
}

export type InlinePolicyVerdict = 'matches' | 'differs' | 'missing' | 'unreadable'
/** Why GetRolePolicy gave no document (PR-1b part 2, B5): AWS refused it, or it failed or timed out. */
export type UnreadableCause = 'denied' | 'failed'
/**
 * The role's standing against what DevControl offers (PR-1b part 2, B2). DECIDED BY THE SERVER ONLY:
 * the page passes the served value through and never derives it from the verdicts.
 */
export type RoleContractStatus = 'current' | 'supported' | 'partial' | 'differs' | 'capable' | 'unknown'

export type PolicyCheck =
  | {
      unreadable: false
      securityAudit: 'attached' | 'missing'
      viewOnlyAccess: 'attached' | 'missing'
      readExtras: InlinePolicyVerdict
      readOnlyAccess: boolean
      /** Other AWS-managed policies, by their public names. */
      otherAwsManaged: string[]
      /** Customer-managed and other inline policies: a count only, never their names. */
      otherCount: number
      /** Template v2's two inline policies (B1). null: not served (an older server or compare) or not a known verdict. */
      computeOptimizerRead: InlinePolicyVerdict | null
      denyExtras: InlinePolicyVerdict | null
      /** The server's recomputed standing; 'unknown' when not served or not a known value. */
      contractStatus: RoleContractStatus
      /** Each unreadable policy's stored cause, when the server has one. */
      unreadableCause: Partial<Record<'readExtras' | 'computeOptimizerRead' | 'denyExtras', UnreadableCause>>
      checkedAt: string
    }
  | { unreadable: true; checkedAt: string }

/**
 * GET /api/aws/accounts/checks (AWS connect PR D1): fixed verdicts and dates only. The server
 * never sends the role ID, a policy document, inline policy names or customer-managed ARNs,
 * and this type has no place for them.
 */
export interface ConnectionChecks {
  health: {
    state: ConnectionHealthState
    /** The stored result named when stale; null when never checked. */
    lastResult: 'ok' | 'failing' | 'lost' | null
    checkedAt: string | null
    failingSince: string | null
  }
  roleReplacedAt: string | null
  permissionCheck: { checks: PermissionCheckEntry[]; checkedAt: string } | null
  policyCheck: PolicyCheck | null
  refusedSources: { scannedAt: string; sources: RefusedSource[] } | null
  /** Present for the organization owner only: when Check again is next available (null: now). */
  checkAgain?: { availableAt: string | null }
  /**
   * Compute Optimizer PR-2 (D1): the EC2 rightsizing readiness data and the v1 -> v2 update
   * prompt, as the backend decided them. Parsed only: no page renders it before C4b-on.
   * Absent when the server sent none or sent one that isn't fully recognized.
   */
  computeOptimizer?: ComputeOptimizerData
}

/** backend compute-optimizer-readiness.ts ComputeOptimizerView, allowlisted. */
export interface ComputeOptimizerData {
  deliverable: boolean
  permission: 'v2_ready' | 'update_required' | 'not_capable' | 'unknown_role'
  regionAvailable: boolean
  updatePrompt: boolean
  readiness: ComputeOptimizerReadiness | null
  enrollment: string | null
  messageKey: string | null
  checkedAt: string | null
  /** C4b-on ON-7: the template v2 update links, unchecked: a page validates each (connect-aws/launchStackUrl.ts) before it is an href. Absent when not served. */
  connect?: { stacksUrl: string | null; templateV2Url: string | null }
}

export type ComputeOptimizerReadiness =
  | 'not_available_in_region' | 'update_required' | 'not_capable' | 'unknown_role' | 'not_enrolled'
  | 'enrollment_pending' | 'enrollment_failed' | 'active_not_ready' | 'available' | 'couldnt_check'

const CO_PERMISSIONS: readonly string[] = ['v2_ready', 'update_required', 'not_capable', 'unknown_role']
const CO_READINESS: readonly string[] = [
  'not_available_in_region', 'update_required', 'not_capable', 'unknown_role', 'not_enrolled',
  'enrollment_pending', 'enrollment_failed', 'active_not_ready', 'available', 'couldnt_check',
]
const CO_ENROLLMENT: readonly string[] = ['active', 'active_not_ready', 'inactive', 'pending', 'failed', 'unrecognized', 'not_checked', 'couldnt_check']
const CO_MESSAGE_KEYS: readonly string[] = [
  'not_available_in_region', 'update_connection', 'policies_incomplete', 'couldnt_check', 'turn_on_compute_optimizer',
  'turning_on', 'enrollment_failed', 'still_analysing', 'available',
]
const knownOrNull = (values: readonly string[], value: unknown): string | null | undefined =>
  value === null ? null : typeof value === 'string' && values.includes(value) ? value : undefined

/** The served Compute Optimizer data, every field checked; null unless all are recognized (never a guess). */
export function parseComputeOptimizerData(value: unknown): ComputeOptimizerData | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const v = value as Record<string, unknown>
  if (typeof v.deliverable !== 'boolean' || typeof v.regionAvailable !== 'boolean' || typeof v.updatePrompt !== 'boolean') return null
  if (typeof v.permission !== 'string' || !CO_PERMISSIONS.includes(v.permission)) return null
  const readiness = knownOrNull(CO_READINESS, v.readiness ?? null)
  const enrollment = knownOrNull(CO_ENROLLMENT, v.enrollment ?? null)
  const messageKey = knownOrNull(CO_MESSAGE_KEYS, v.messageKey ?? null)
  const checkedAt = v.checkedAt ?? null
  if (readiness === undefined || enrollment === undefined || messageKey === undefined || !isDateOrNull(checkedAt)) return null
  return {
    deliverable: v.deliverable,
    permission: v.permission as ComputeOptimizerData['permission'],
    regionAvailable: v.regionAvailable,
    // Never shown unless the server also says rightsizing is deliverable.
    updatePrompt: v.updatePrompt && v.deliverable,
    readiness: readiness as ComputeOptimizerReadiness | null,
    enrollment,
    messageKey,
    checkedAt: checkedAt as string | null,
    ...(v.connect && typeof v.connect === 'object' ? { connect: parseTemplateV2Links(v.connect as Record<string, unknown>) } : {}),
  }
}

/** Text or nothing: a malformed link is no link. */
function parseTemplateV2Links({ stacksUrl, templateV2Url }: Record<string, unknown>): NonNullable<ComputeOptimizerData['connect']> {
  const text = (value: unknown) => (typeof value === 'string' && value !== '' ? value : null)
  return { stacksUrl: text(stacksUrl), templateV2Url: text(templateV2Url) }
}

/** What a 409 NOT_CONNECTED from /checks means: the server has no checks for an eligible connection. */
export const NO_CONNECTION_CHECKS: ConnectionChecks = {
  health: { state: 'not_checked_yet', lastResult: null, checkedAt: null, failingSince: null },
  roleReplacedAt: null,
  permissionCheck: null,
  policyCheck: null,
  refusedSources: null,
}

const LAST_RESULTS: readonly string[] = ['ok', 'failing', 'lost']
const PERMISSION_STATUSES: readonly string[] = ['verified', 'denied', 'not_verified']
/** The one action that can be not_ready or carry a cause (backend COST_EXPLORER_ACTION). */
const COST_EXPLORER_ACTION = 'ce:GetCostAndUsage'

/** A status the page keeps for `action`: the three permission states, and not_ready on ce:GetCostAndUsage only. */
function knownStatus(action: string, status: unknown): boolean {
  return PERMISSION_STATUSES.includes(status as string) || (status === 'not_ready' && action === COST_EXPLORER_ACTION)
}
/** The only refusedAction values the backend sends (connect-permission-check.ts PREREQUISITE_ACTIONS). */
const REFUSED_PREREQUISITES: readonly string[] = ['resource-explorer-2:GetIndex', 'resource-explorer-2:GetDefaultView']

/**
 * One saved permission entry as the page uses it: a refusedAction is kept only on a denied Resource
 * Explorer entry, and only when known; a cause only as 'transient' on a not_verified Cost Explorer entry.
 */
function permissionEntry({ action, status, refusedAction, cause }: PermissionCheckEntry): PermissionCheckEntry {
  if (action === 'resource-explorer-2:Search' && status === 'denied' && typeof refusedAction === 'string' && REFUSED_PREREQUISITES.includes(refusedAction)) {
    return { action, status, refusedAction }
  }
  return action === COST_EXPLORER_ACTION && status === 'not_verified' && cause === 'transient' ? { action, status, cause } : { action, status }
}

/** The permission entries the page renders: each with a string action and a known status, through permissionEntry. */
function permissionEntries(checks: readonly unknown[]): PermissionCheckEntry[] {
  return checks
    .filter((c): c is PermissionCheckEntry =>
      !!c && typeof (c as PermissionCheckEntry).action === 'string' && knownStatus((c as PermissionCheckEntry).action, (c as PermissionCheckEntry).status))
    .map(permissionEntry)
}

/**
 * The connect response's permission check (region-access PR 1 review RC-N1): parsed with the
 * same allowlist as the saved checks (permissionEntries), so the page right after a connect
 * never shows an entry or a refusedAction the saved-checks view would drop. Null when absent
 * or not a `{ checks: [...] }` object.
 */
export function parsePermissionCheckReport(value: unknown): PermissionCheckReport | null {
  const checks = (value as { checks?: unknown } | null | undefined)?.checks
  if (!value || typeof value !== 'object' || !Array.isArray(checks)) return null
  return { checks: permissionEntries(checks) }
}

/**
 * The only action each refused listing may name (backend aws-connection-checks.repository.ts
 * SAVED_SCAN_SOURCES; region-access PR (b), B4: Resource Explorer also its GetIndex and
 * GetDefaultView calls). An entry naming anything else is dropped, never shown as another call.
 */
const REFUSED_SOURCE_ACTIONS: Readonly<Record<string, readonly string[]>> = {
  ec2: ['ec2:DescribeInstances'],
  ebs: ['ec2:DescribeVolumes'],
  rds: ['rds:DescribeDBInstances'],
  s3: ['s3:ListAllMyBuckets'],
  lambda: ['lambda:ListFunctions'],
  'load-balancer': ['elasticloadbalancing:DescribeLoadBalancers'],
  cloudfront: ['cloudfront:ListDistributions'],
  'resource-explorer': ['resource-explorer-2:Search', 'resource-explorer-2:GetIndex', 'resource-explorer-2:GetDefaultView'],
}

function isKnownRefusedSource(s: unknown): s is RefusedSource {
  const { source, action } = (s ?? {}) as { source?: unknown; action?: unknown }
  return typeof source === 'string' && typeof action === 'string'
    && Object.prototype.hasOwnProperty.call(REFUSED_SOURCE_ACTIONS, source) && REFUSED_SOURCE_ACTIONS[source].includes(action)
}
const ATTACHED: readonly string[] = ['attached', 'missing']
const READ_EXTRAS: readonly string[] = ['matches', 'differs', 'missing', 'unreadable']
const CONTRACT_STATUSES: readonly string[] = ['current', 'supported', 'partial', 'differs', 'capable', 'unknown']
const UNREADABLE_CAUSES: readonly string[] = ['denied', 'failed']
const INLINE_FIELDS = ['readExtras', 'computeOptimizerRead', 'denyExtras'] as const
const inlineVerdict = (value: unknown): InlinePolicyVerdict | null =>
  typeof value === 'string' && READ_EXTRAS.includes(value) ? (value as InlinePolicyVerdict) : null

/** The served causes: known causes only, and only for a verdict that is unreadable. */
function unreadableCauses(policy: Record<string, unknown>, verdicts: Record<(typeof INLINE_FIELDS)[number], InlinePolicyVerdict | null>) {
  const served = (policy.unreadableCause && typeof policy.unreadableCause === 'object' ? policy.unreadableCause : {}) as Record<string, unknown>
  const out: Partial<Record<(typeof INLINE_FIELDS)[number], UnreadableCause>> = {}
  for (const field of INLINE_FIELDS) {
    const cause = served[field]
    if (verdicts[field] === 'unreadable' && typeof cause === 'string' && UNREADABLE_CAUSES.includes(cause)) out[field] = cause as UnreadableCause
  }
  return out
}

/** The date a display state needs (null: none), so a state is never shown without it. */
function healthDateFor(state: string, health: Record<string, unknown>): unknown {
  if (state === 'failing' || state === 'lost') return health.failingSince
  if (state === 'ok' || state === 'not_checked_recently') return health.checkedAt
  return null
}

/**
 * Only the fields the page renders, each checked; anything unrecognized is null (or the whole
 * body is, when the health itself isn't recognized), never a guess.
 */
export function parseConnectionChecks(body: unknown): ConnectionChecks | null {
  if (!body || typeof body !== 'object') return null
  const data = body as Record<string, unknown>
  const health = (data.health ?? null) as Record<string, unknown> | null
  if (!health || typeof health.state !== 'string' || !HEALTH_STATES.includes(health.state)) return null
  const state = health.state as ConnectionHealthState
  const lastResult = health.lastResult ?? null
  if (lastResult !== null && !(typeof lastResult === 'string' && LAST_RESULTS.includes(lastResult))) return null
  if (state === 'not_checked_recently' && lastResult === null) return null
  const checkedAt = health.checkedAt ?? null
  const failingSince = health.failingSince ?? null
  if (!isDateOrNull(checkedAt) || !isDateOrNull(failingSince)) return null
  if (state !== 'not_checked_yet' && healthDateFor(state, { checkedAt, failingSince }) === null) return null

  const roleReplacedAt = isDateOrNull(data.roleReplacedAt ?? null) ? ((data.roleReplacedAt as string | null | undefined) ?? null) : null

  const permission = data.permissionCheck as { checks?: unknown; checkedAt?: unknown } | null | undefined
  const permissionCheck =
    permission && Array.isArray(permission.checks) && typeof permission.checkedAt === 'string' && isDateOrNull(permission.checkedAt)
      ? {
          checks: permissionEntries(permission.checks),
          checkedAt: permission.checkedAt,
        }
      : null

  const policy = data.policyCheck as Record<string, unknown> | null | undefined
  let policyCheck: PolicyCheck | null = null
  if (policy && typeof policy.checkedAt === 'string' && isDateOrNull(policy.checkedAt)) {
    if (policy.unreadable === true) {
      policyCheck = { unreadable: true, checkedAt: policy.checkedAt }
    } else if (
      typeof policy.securityAudit === 'string' && ATTACHED.includes(policy.securityAudit)
      && typeof policy.viewOnlyAccess === 'string' && ATTACHED.includes(policy.viewOnlyAccess)
      && typeof policy.readExtras === 'string' && READ_EXTRAS.includes(policy.readExtras)
    ) {
      const readExtras = policy.readExtras as InlinePolicyVerdict
      const computeOptimizerRead = inlineVerdict(policy.computeOptimizerRead)
      const denyExtras = inlineVerdict(policy.denyExtras)
      policyCheck = {
        unreadable: false,
        securityAudit: policy.securityAudit as 'attached' | 'missing',
        viewOnlyAccess: policy.viewOnlyAccess as 'attached' | 'missing',
        readExtras,
        readOnlyAccess: policy.readOnlyAccess === true,
        otherAwsManaged: Array.isArray(policy.otherAwsManaged) ? policy.otherAwsManaged.filter((n): n is string => typeof n === 'string') : [],
        otherCount: typeof policy.otherCount === 'number' && Number.isInteger(policy.otherCount) && policy.otherCount > 0 ? policy.otherCount : 0,
        computeOptimizerRead,
        denyExtras,
        // Passed through as served (B2: the server decides it); anything else is 'unknown'.
        contractStatus: typeof policy.contractStatus === 'string' && CONTRACT_STATUSES.includes(policy.contractStatus) ? (policy.contractStatus as RoleContractStatus) : 'unknown',
        unreadableCause: unreadableCauses(policy, { readExtras, computeOptimizerRead, denyExtras }),
        checkedAt: policy.checkedAt,
      }
    }
  }

  const refused = data.refusedSources as { scannedAt?: unknown; sources?: unknown } | null | undefined
  const refusedSources =
    refused && typeof refused.scannedAt === 'string' && isDateOrNull(refused.scannedAt) && Array.isArray(refused.sources)
      ? {
          scannedAt: refused.scannedAt,
          sources: refused.sources
            .filter(isKnownRefusedSource)
            .map(({ source, action }) => ({ source, action })),
        }
      : null

  const checks: ConnectionChecks = {
    health: { state, lastResult: lastResult as ConnectionChecks['health']['lastResult'], checkedAt, failingSince },
    roleReplacedAt,
    permissionCheck,
    policyCheck,
    refusedSources,
  }
  const checkAgain = data.checkAgain as { availableAt?: unknown } | null | undefined
  if (checkAgain && typeof checkAgain === 'object') {
    const availableAt = checkAgain.availableAt ?? null
    checks.checkAgain = { availableAt: isDateOrNull(availableAt) ? availableAt : null }
  }
  const computeOptimizer = parseComputeOptimizerData(data.computeOptimizer)
  if (computeOptimizer) checks.computeOptimizer = computeOptimizer
  return checks
}

/** The HTTP status and body of a failed request (axios shape), or null when there was no response. */
function errorResponse(err: unknown): { status?: number; data?: { code?: unknown } } | null {
  return (err as { response?: { status?: number; data?: { code?: unknown } } } | null)?.response ?? null
}

/**
 * The connection state of a GET /api/aws/accounts body. A server from before the
 * `connection` field (a deploy where this frontend ships first) is answered by
 * the same rule from its rows' own status: exactly one 'active' row. Anything
 * else is an error, never "not connected".
 */
export function parseAwsConnection(connection: unknown, accounts: unknown): AwsConnectionState {
  const state = (connection as { state?: unknown } | null | undefined)?.state
  if (typeof state === 'string' && CONNECTION_STATES.includes(state)) return state as AwsConnectionState
  if (connection !== undefined) throw new Error('The AWS connection state was not recognized')
  if (!Array.isArray(accounts)) throw new Error('The AWS accounts response was not a list')
  const active = accounts.filter((account) => (account as { status?: unknown } | null)?.status === 'active').length
  return active === 0 ? 'not_connected' : active === 1 ? 'connected' : 'ambiguous'
}

const awsAccountsService = {
  async connectInit(): Promise<ConnectInitData> {
    const response = await api.get<{ success: boolean; data: ConnectInitData }>(
      '/api/aws/accounts/connect-init'
    )
    return handleApiResponse(response)
  },

  async connect(payload: ConnectAwsPayload): Promise<ConnectAwsResult> {
    const response = await api.post<{ success: boolean; data: AwsAccount; message: string; permissionCheck?: PermissionCheckReport }>(
      '/api/aws/accounts',
      payload
    )
    const account = handleApiResponse(response)
    // RC-N1: the same allowlist as the saved checks (parsePermissionCheckReport).
    return { account, permissionCheck: parsePermissionCheckReport(response.data.permissionCheck) }
  },

  /** The organization's account rows and the server's connection state (parseAwsConnection). */
  async getAccountsAndConnection(): Promise<AwsAccountsAndConnection> {
    const response = await api.get<{ success: boolean; data: AwsAccount[]; connection?: unknown }>(
      '/api/aws/accounts'
    )
    const accounts = handleApiResponse(response)
    return {
      accounts,
      connection: parseAwsConnection(response.data.connection, accounts),
      health: parseConnectionHealth(response.data.connection),
      homeRegion: parseHomeRegionAccount(response.data as unknown as Record<string, unknown>),
    }
  },

  /** The change dialog's data (owner only). Throws HomeRegionRequestError with the server's code. */
  async getHomeRegionPreview(region?: string): Promise<HomeRegionPreview> {
    try {
      const response = await api.get<{ success: boolean; data: HomeRegionPreview }>('/api/aws/accounts/home-region', region === undefined ? undefined : { params: { region } })
      return handleApiResponse(response)
    } catch (err: unknown) {
      throw homeRegionError(err)
    }
  },

  /** Changes the home region (owner only). Throws HomeRegionRequestError with the server's code; nothing changed then. */
  async changeHomeRegion(region: string): Promise<HomeRegionChangeResult> {
    try {
      const response = await api.put<{ success: boolean; data: HomeRegionChangeResult }>('/api/aws/accounts/home-region', { region })
      return handleApiResponse(response)
    } catch (err: unknown) {
      throw homeRegionError(err)
    }
  },

  /** Keeps the current home region: closes the open proposal or split prompt (owner only). */
  async dismissHomeRegionProposal(): Promise<void> {
    try {
      await api.post('/api/aws/accounts/home-region/proposal/dismiss', {})
    } catch (err: unknown) {
      throw homeRegionError(err)
    }
  },

  /**
   * The connection's saved checks (GET /api/aws/accounts/checks, AWS connect PR D1).
   *   - 409 NOT_CONNECTED: no eligible connection, so no checks yet (NO_CONNECTION_CHECKS);
   *   - 404 (a server from before PR D1) or a body that isn't recognized: null, and the page
   *     shows what it showed before D1;
   *   - anything else throws.
   */
  async getConnectionChecks(): Promise<ConnectionChecks | null> {
    try {
      const response = await api.get<{ success: boolean; data: unknown }>('/api/aws/accounts/checks')
      return parseConnectionChecks(handleApiResponse(response))
    } catch (err: unknown) {
      const response = errorResponse(err)
      if (response?.status === 409 && response.data?.code === 'NOT_CONNECTED') return NO_CONNECTION_CHECKS
      if (response?.status === 404) return null
      throw err
    }
  },

  /** Check again (owner only): the saved checks after it ran. A refusal throws the axios error. */
  async checkAgain(): Promise<ConnectionChecks | null> {
    const response = await api.post<{ success: boolean; data: unknown }>('/api/aws/accounts/check-again')
    return parseConnectionChecks(handleApiResponse(response))
  },
}

export default awsAccountsService
