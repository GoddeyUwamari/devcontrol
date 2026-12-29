import { Router, Request, Response, NextFunction } from 'express'
import awsCostService from '../services/aws-cost.service'
import { pool } from '../config/database'
import { withConnectionChange, withConnectionFence } from '../services/aws-connection-fence'
import {
  AWS_ACCOUNT_AMBIGUOUS_MESSAGE,
  awsConnectionIdentity,
  findEligibleAwsAccount,
  homeRegionOf,
  isAwsAccountAmbiguous,
  isAwsAccountInUseViolation,
  recordConnectedAccount,
  type AwsAccountRow,
} from '../repositories/aws-accounts.repository'
import {
  CHECK_AGAIN_COOLDOWN_MS,
  applyAssumeOutcome,
  claimCheckAgain,
  connectionChecksView,
  isChecksTableMissing,
  logChecksWriteFailure,
  readConnectionChecksOrNull,
  readComputeOptimizerReadiness,
  readComputeOptimizerReadinessOrNull,
  isComputeOptimizerReadinessUnavailable,
  saveComputeOptimizerReadinessSoft,
  saveCheckResults,
  saveHomeRegionProposal,
  isHomeRegionProposalUnavailable,
  readHomeRegionProposal,
  dismissHomeRegionProposal,
} from '../repositories/aws-connection-checks.repository'
import { isConnectionChanged } from '../services/aws-connection-fence'
import { AWS_NOT_CONNECTED_CODE, AWS_NOT_CONNECTED_MESSAGE } from '../services/aws-connection-messages'
import { compareRolePolicies, type IamSender, type PolicyCompareResult } from '../services/connect-policy-compare'
import { OFFERED_ROLE_CONTRACT } from '../services/customer-role-template'
import { IAMClient } from '@aws-sdk/client-iam'
import { MEMBERSHIP_REVOKED_CODE, authenticate } from '../middleware/auth.middleware'
import { activeWorkspaceGuard, assertActiveWorkspaceForWrite, isWorkspaceNotActive } from '../organizations/active-workspace'
import { AWSResourceDiscoveryService } from '../services/awsResourceDiscovery'
import { isScanAlreadyRunning } from '../services/scan-session'
import { trackFunnelEvent, trackFunnelEventOnce } from '../services/analyticsEvents'
import { notifyAwsConnectedAlert } from '../services/founder-alerts.service'
import { OrganizationAccessError, requireCurrentRole } from '../services/organization-authorization'
import { auditEvents, auditRequestContext } from '../services/auditEvents.service'
import { checkNewConnectionRoleArn, DEVCONTROL_ROLE_NAME_PREFIX } from '../utils/devcontrolRoleArn'
import { logFailedSave } from '../utils/failure-reference'
import { awsAccountLast4, parseAccountIdFromArn, parseAwsAccountId } from '../utils/awsAccountId'
import { PLATFORM_AWS_UNAVAILABLE_MESSAGE } from '../services/platform-sts'
import { checkConnectRole, type RoleCheckFailure, type RoleCheckPolicy } from '../services/connect-role-check'
import { rightsizingProbeOutcome, runPermissionCheck, type OptionalProbeClients, type PermissionCheckReport, type ProbeClients } from '../services/connect-permission-check'
import { isComputeOptimizerEligible } from '../services/aws-client-factory.service'
import { isEc2RightsizingEnabled } from '../config/ec2-rightsizing-rule'
import { connectionRowFor } from '../services/account-privacy'
import { computeOptimizerView, storedReadiness, type ComputeOptimizerView, type ReadinessTrigger, type StoredComputeOptimizerReadiness } from '../services/compute-optimizer-readiness'
import { resolveOrganizationExternalId } from '../repositories/aws-external-id.repository'
import { ConnectCheckSlots, type ConnectSlotRefusal } from '../services/connect-check-slots'
import { releaseRequestConnection } from '../middleware/request-lifecycle'
import { buildTrustPolicy } from '../services/customer-role-trust-policy'
import { launchStackFor } from '../services/launch-stack'
import { CostExplorerClient } from '@aws-sdk/client-cost-explorer'
import {
  evaluateHomeRegionProposal,
  homeRegionProposalView,
  type CostExplorerSender,
  type EvaluatedProposal,
  type HomeRegionProposalView,
} from '../services/home-region-proposal'
import { listAccountRegions } from '../repositories/multi-region-foundation.repository'
import {
  REFUSAL_RESPONSES as HOME_REGION_REFUSALS,
  changeHomeRegion,
  isHomeRegionChangeRefused,
  previewHomeRegionChange,
  readHomeRegionChange,
} from '../services/home-region.service'
import { invalidateNLQueryCacheForOrganization } from '../services/nl-query.service'
import { awsErrorForLog } from '../utils/aws-error-log'

const router = Router()
const discoveryService = new AWSResourceDiscoveryService(pool)

// All /api/aws/* routes require authentication
router.use(authenticate)

/**
 * Binding the organization's AWS account decides which account every later
 * discovery, cost, and remediation call targets, and there is no disconnect
 * route to undo it -- so it is owner-only, checked against the caller's
 * CURRENT membership (not their JWT role claim).
 */
function requireCurrentOwnerWith(forbiddenMessage: string) {
  return async function requireOwner(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      if (!req.user) {
        res.status(401).json({ success: false, message: 'Authentication required' })
        return
      }
      await requireCurrentRole(pool, req.user.organizationId, req.user.userId, ['owner'])
      next()
    } catch (err: unknown) {
      if (err instanceof OrganizationAccessError && err.statusCode === 403) {
        res.status(403).json({ success: false, message: forbiddenMessage })
        return
      }
      console.error('[aws] owner check error:', err)
      res.status(500).json({ success: false, message: 'Failed to verify permissions' })
    }
  }
}

const requireCurrentOwner = requireCurrentOwnerWith('Only an organization owner can connect an AWS account')

/** The home region is changed by the owner only (home region HR-D4; wording HR-S15). */
export const HOME_REGION_FORBIDDEN_MESSAGE = 'Only an organization owner can change the home region.'
/**
 * The code of that refusal (PR 3c, founder decision Nov 17): the change dialog maps
 * errors by code, never by HTTP status alone. Only the three home-region routes
 * send it; requireCurrentOwnerWith (every other owner-only route) is unchanged.
 */
export const HOME_REGION_OWNER_ONLY_CODE = 'HOME_REGION_OWNER_ONLY'

/**
 * The owner check of the home-region routes: the same check as
 * requireCurrentOwnerWith (the CURRENT membership, never the JWT role claim), with
 * the 403 body { success: false, code: HOME_REGION_OWNER_ONLY, message: HR-S15 }.
 */
async function requireCurrentOwnerForHomeRegion(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    if (!req.user) {
      res.status(401).json({ success: false, message: 'Authentication required' })
      return
    }
    await requireCurrentRole(pool, req.user.organizationId, req.user.userId, ['owner'])
    next()
  } catch (err: unknown) {
    if (err instanceof OrganizationAccessError && err.statusCode === 403) {
      res.status(403).json({ success: false, code: HOME_REGION_OWNER_ONLY_CODE, message: HOME_REGION_FORBIDDEN_MESSAGE })
      return
    }
    console.error('[aws] owner check error:', err)
    res.status(500).json({ success: false, message: 'Failed to verify permissions' })
  }
}

/** Check again is owner-only too (B4, approved copy). */
export const CHECK_AGAIN_FORBIDDEN_MESSAGE = 'Only an organization owner can check the AWS connection again.'
const requireCurrentOwnerForCheck = requireCurrentOwnerWith(CHECK_AGAIN_FORBIDDEN_MESSAGE)

/**
 * The platform's AWS account ID: the principal in the trust policy every
 * organization creates for DevControl. Required configuration with no
 * default (validateEnv requires it in production) -- a fallback would hand
 * customers a policy trusting whatever account it named. Read per request;
 * null unless it is a 12-digit AWS account ID.
 */
function platformAwsAccountId(): string | null {
  return parseAwsAccountId(process.env.AWS_ACCOUNT_ID)
}

/**
 * What the owner is told when the role check fails (connect-role-check.ts): an
 * HTTP status, a stable code and a fixed message. Never AWS's own text, which
 * names the platform's principal, and never the ExternalId.
 */
export const ROLE_CHECK_RESPONSES: Record<RoleCheckFailure, { status: number; code: string; message: string }> = {
  platform_unavailable: { status: 503, code: 'PLATFORM_AWS_UNAVAILABLE', message: PLATFORM_AWS_UNAVAILABLE_MESSAGE },
  role_not_assumable: {
    status: 422,
    code: 'ROLE_NOT_ASSUMABLE',
    message: "DevControl couldn't assume this role. If you just created it, AWS can take a minute to make it usable: wait a moment, then try again. If it still fails, check that the role's trust policy allows DevControl's AWS account with the External ID shown on this page, and that the Role ARN is from the AWS account you want to connect.",
  },
  aws_unavailable: {
    status: 503,
    code: 'AWS_UNAVAILABLE',
    message: "AWS didn't respond while we checked your role. Nothing was saved. Please try again in a minute.",
  },
  role_not_found: {
    status: 422,
    code: 'ROLE_NOT_FOUND',
    message: 'Role ARN not found — verify the ARN is correct and the role exists in your account.',
  },
  role_check_failed: {
    status: 422,
    code: 'ROLE_CHECK_FAILED',
    message: 'Could not assume this role. Check the trust policy and Role ARN, then try again.',
  },
  // The next two say nothing about the role (PR-P2b). withReference() adds the reference.
  devcontrol_side: {
    status: 503,
    code: 'ROLE_CHECK_NOT_COMPLETED',
    message: "DevControl couldn't check this role because of a problem on DevControl's side, not a problem with your role. Nothing was saved. Try again. If it keeps happening, contact support with the reference.",
  },
  unconfirmed: {
    status: 503,
    code: 'ROLE_CHECK_UNCONFIRMED',
    message: "AWS returned an error DevControl didn't recognize, so this role couldn't be checked. Nothing was saved. Try again. If it keeps happening, contact support with the reference.",
  },
  cancelled: {
    status: 503,
    code: 'CONNECT_CANCELLED',
    message: 'The connection check was cancelled. Nothing was saved.',
  },
}

/** A role check's text, ending with its reference when it has one. */
const withReference = (message: string, reference: string | undefined): string => (reference ? `${message} Reference: ${reference}.` : message)

/**
 * Admission for connect checks: one per organization, and a cap per PROCESS
 * (connect-check-slots.ts; not a platform-wide limit).
 */
const connectCheckSlots = new ConnectCheckSlots()

/** What the owner is told when a connect check is not admitted. */
export const CONNECT_SLOT_RESPONSES: Record<ConnectSlotRefusal, { status: number; code: string; message: string }> = {
  org_busy: {
    status: 409,
    code: 'CONNECT_CHECK_IN_PROGRESS',
    message: 'A connection check is already running for this workspace. Try again in a minute.',
  },
  at_capacity: {
    status: 503,
    code: 'CONNECT_CHECK_BUSY',
    message: 'DevControl is busy checking other connections. Nothing was saved. Try again in a minute.',
  },
}

/** A database failure before anything was saved: fixed text, the cause stays in the server log. */
export const CONNECT_STATE_UNAVAILABLE_MESSAGE = "We couldn't start the connection check. Nothing was saved. Please try again."

/**
 * Test seams for the connect flow's AWS calls. Production uses the defaults;
 * a suite sets them and restores them with resetConnectTestHooks().
 */
export const connectTestHooks: {
  roleCheckPolicy?: RoleCheckPolicy
  probeClients?: ProbeClients & OptionalProbeClients
  slots?: ConnectCheckSlots
  iam?: IamSender
  costExplorer?: CostExplorerSender
} = {}
export function resetConnectTestHooks(): void {
  delete connectTestHooks.roleCheckPolicy
  delete connectTestHooks.probeClients
  delete connectTestHooks.slots
  delete connectTestHooks.iam
  delete connectTestHooks.costExplorer
}

/**
 * The Cost Explorer the home-region proposal reads with (us-east-1, the connect
 * check's credentials, one attempt), or null for none (no request, no proposal).
 * A suite that stubs the probes stubs AWS: it never reaches Cost Explorer either,
 * unless it sets its own.
 */
function costExplorerFor(credentials: { accessKeyId: string; secretAccessKey: string; sessionToken: string } | null): CostExplorerSender | null {
  if (connectTestHooks.costExplorer) return connectTestHooks.costExplorer
  if (connectTestHooks.probeClients || !credentials) return null
  return new CostExplorerClient({ region: 'us-east-1', credentials, maxAttempts: 1 })
}

/**
 * The home region proposed to a new connection (home region HR-1,
 * home-region-proposal.ts): one Cost Explorer request, run beside the probes.
 * Never throws; without credentials there is no request and no proposal.
 */
async function proposeHomeRegion(
  credentials: { accessKeyId: string; secretAccessKey: string; sessionToken: string } | null,
  connected: { role_arn: string; account_id: string | null; region: string | null },
  at: Date
): Promise<EvaluatedProposal | null> {
  const ce = costExplorerFor(credentials)
  const accountId = parseAccountIdFromArn(connected.role_arn ?? '') ?? null
  if (!ce || !accountId) return null
  return evaluateHomeRegionProposal(ce, accountId, homeRegionOf(connected), at)
}

/** What the owner is told when the organization already has a connection (B1, approved copy). */
export const ALREADY_CONNECTED_MESSAGE = 'This organization already has a connected AWS account. To disconnect or change accounts, contact us.'

/**
 * What the owner is told when the AWS account is already connected to a workspace
 * (FD-6, approved copy). One text for every case, including an account whose old
 * workspace was deleted, so it reveals nothing about that workspace.
 */
export const AWS_ACCOUNT_IN_USE_MESSAGE = 'This AWS account is connected to another DevControl workspace. Disconnect it there first, or contact us.'

/** Check again (AWS connect PR D1), approved copy B5-B8. */
export const CHECK_AGAIN_MESSAGES = {
  cooldown: (time: string) => `DevControl checked this connection a few minutes ago. Try again after ${time}.`,
  connectionChanged: 'Your AWS connection changed while DevControl was checking it. Nothing was saved. Refresh the page.',
  roleRefused: "DevControl couldn't assume your role. Its health on this page now shows the failure.",
  awsUnavailable: "AWS didn't respond while we checked your role. Nothing was changed. Please try again in a minute.",
  devcontrolSide: "DevControl couldn't check your role because of a problem on DevControl's side, not a problem with your role. Your connection's health wasn't changed. Try again. If it keeps happening, contact support with the reference.",
  unconfirmed: "AWS returned an error DevControl didn't recognize, so your role couldn't be checked. Your connection's health wasn't changed. Try again. If it keeps happening, contact support with the reference.",
  externalIdMissing: "This connection is missing its External ID, so DevControl can't use its role. Contact us to set it up again.",
} as const

/** The IAM client the policy compare uses on a check's temporary credentials (IAM is global). */
function iamClientFor(credentials: { accessKeyId: string; secretAccessKey: string; sessionToken: string } | null): IamSender | null {
  if (connectTestHooks.iam) return connectTestHooks.iam
  if (!credentials) return null
  return new IAMClient({ region: 'us-east-1', credentials, maxAttempts: 1 })
}

/**
 * Compute Optimizer PR-2 (D1, D4): the connection's Compute Optimizer data for the checks
 * responses. Computed from the saved compare at read time; the stored readiness is read only
 * while the EC2 rightsizing gate is on (never today), and a missing column reads as none.
 * `deliverable` is false while the gate is off, and nothing renders it before C4b-on.
 */
async function computeOptimizerViewFor(
  orgId: string,
  account: { id: string; region: string | null },
  row: { policy_result: PolicyCompareResult | null } | null
): Promise<ComputeOptimizerView> {
  const gateOn = isEc2RightsizingEnabled()
  let stored: StoredComputeOptimizerReadiness | null = null
  if (gateOn) {
    try {
      stored = await readComputeOptimizerReadinessOrNull(pool, orgId, account.id)
    } catch (err: unknown) {
      console.warn(`[ComputeOptimizer] readiness not read for org ${orgId} (${err instanceof Error ? err.name : 'unknown error'})`)
    }
  }
  return computeOptimizerView({ policyResult: row?.policy_result, stored, region: account.region ?? 'us-east-1', gateOn, offered: OFFERED_ROLE_CONTRACT })
}

/** The stored readiness Check again's probe needs (D5 throttling), fenced; null when the gate is off, none is stored, or the column is missing. */
async function storedReadinessForCheck(orgId: string, identity: string, accountRowId: string): Promise<StoredComputeOptimizerReadiness | null> {
  if (!isEc2RightsizingEnabled()) return null
  try {
    return await withConnectionFence(pool, orgId, identity, (client) => readComputeOptimizerReadiness(client, orgId, accountRowId))
  } catch (err: unknown) {
    if (!isComputeOptimizerReadinessUnavailable(err)) console.warn(`[ComputeOptimizer] readiness not read for org ${orgId} (${err instanceof Error ? err.name : 'unknown error'})`)
    return null
  }
}

/** Saves what the gate-on rightsizing probe found (nothing while the gate is off), fenced, fail-soft. */
async function saveProbeReadiness(orgId: string, identity: string, accountRowId: string, report: PermissionCheckReport, at: Date, trigger: ReadinessTrigger): Promise<void> {
  const probe = rightsizingProbeOutcome(report)
  if (!probe) return
  await saveComputeOptimizerReadinessSoft(orgId, identity, accountRowId, storedReadiness({ ...probe, at, trigger }))
}

/** The policy compare with a check's credentials; `unreadable` without them. Never throws. */
async function comparePoliciesWith(
  credentials: { accessKeyId: string; secretAccessKey: string; sessionToken: string } | null,
  account: { role_arn: string; account_id: string | null },
  context: string
): Promise<PolicyCompareResult> {
  const iam = iamClientFor(credentials)
  if (!iam) return { unreadable: true, contractVersion: OFFERED_ROLE_CONTRACT, roleContractVersion: 'unknown' }
  return compareRolePolicies({ iam, roleArn: account.role_arn, accountId: account.account_id ?? '', context })
}

// GET /api/aws/costs/monthly
router.get('/costs/monthly', async (req: Request, res: Response) => {
  try {
    const orgId = req.user!.organizationId
    const costs = await awsCostService.fetchMonthlyCosts(orgId)
    res.json(costs)
  } catch (error) {
    // The real error stays in the server log: AWS messages can name ARNs and
    // account IDs, so the response carries only a fixed message.
    console.error('Error fetching monthly costs:', awsErrorForLog(error))
    res.status(500).json({
      error: 'Failed to fetch monthly costs',
      message: 'Monthly cost data is unavailable right now. Please try again later.',
    })
  }
})

// GET /api/aws/resources and POST /api/aws/sync were removed here: both
// predated the per-org STS architecture below (POST /accounts,
// AWSResourceDiscoveryService.discoverAllResources) and used platform-level
// static credentials with no org scoping at all — GET /resources returned
// the same platform-wide resource list to any authenticated user regardless
// of org, and POST /sync's INSERT referenced columns
// (service/resource_id/resource_name/region/tags) that don't exist on
// infrastructure_resources (it's service_id/aws_id/aws_region/metadata),
// so it has never successfully run. No frontend caller referenced either
// route. Real, per-org-scoped discovery already exists via
// AWSResourceDiscoveryService (wired through POST /accounts and
// POST /api/services/discover).

// GET /api/aws/accounts/connect-init
// Returns the organization's one stable External ID (aws-external-id.repository.ts),
// recorded on first use and never changed, and the trust policy built from it.
// Must be registered before GET /accounts to avoid shadowing.
router.get('/accounts/connect-init', requireCurrentOwner, async (req: Request, res: Response) => {
  res.set('Cache-Control', 'private, no-store')
  const orgId = req.user!.organizationId

  // Without the platform account there is no trust policy to show: fail
  // before creating a session or recording the funnel event.
  const platformAccountId = platformAwsAccountId()
  if (!platformAccountId) {
    console.error('[connect-init] AWS_ACCOUNT_ID is missing or not a 12-digit AWS account ID; cannot build the trust policy')
    return res.status(500).json({ success: false, message: 'Failed to initialise connect session.' })
  }

  try {
    // The same value on every visit, so a role or stack built with it keeps
    // matching: it never expires and is never regenerated.
    const externalId = await resolveOrganizationExternalId(pool, orgId)

    // Funnel: the org has entered the AWS connection flow -- not that it
    // succeeded (that's aws_connection_completed, on POST /accounts).
    // trackFunnelEventOnce's own per-org dedup makes every later visit a no-op.
    await trackFunnelEventOnce({
      organizationId: orgId,
      userId: req.user!.userId,
      eventName: 'aws_connection_started',
    })

    // The CloudFormation link (PR D2): present only when its server switch and
    // template configuration are valid; otherwise the response is unchanged.
    const launchStack = launchStackFor(externalId)
    return res.json({
      success: true,
      data: {
        externalId,
        platformAccountId,
        trustPolicy: buildTrustPolicy(externalId, platformAccountId),
        ...(launchStack ? { launchStack } : {}),
      },
    })
  } catch (err: any) {
    console.error('[connect-init]', err)
    return res.status(500).json({ success: false, message: 'Failed to initialise connect session.' })
  }
})

// POST /api/aws/accounts
// Checks the role via STS with the organization's External ID, writes a row
// scoped to this org, then runs the permission check (a warning, never a block).
router.post('/accounts', requireCurrentOwner, async (req: Request, res: Response) => {
  const orgId = req.user!.organizationId
  const { roleArn, nickname } = req.body

  const decodedRoleArn = roleArn
    ?.replace(/&#x2F;/g, '/')
    ?.replace(/&amp;/g, '&')
    ?.replace(/&lt;/g, '<')
    ?.replace(/&gt;/g, '>')

  if (!decodedRoleArn) {
    return res.status(400).json({ success: false, code: 'ROLE_ARN_REQUIRED', message: 'roleArn is required' })
  }
  const arnCheck = checkNewConnectionRoleArn(decodedRoleArn)
  if (!arnCheck.ok && arnCheck.reason === 'malformed') {
    return res.status(400).json({ success: false, code: 'ROLE_ARN_MALFORMED', message: 'Invalid Role ARN format. Expected: arn:aws:iam::123456789012:role/DevControlRole' })
  }
  if (!arnCheck.ok) {
    return res.status(422).json({
      success: false,
      code: 'ROLE_NAME_PREFIX',
      message: `The IAM role name must start with "${DEVCONTROL_ROLE_NAME_PREFIX}" (for example ${DEVCONTROL_ROLE_NAME_PREFIX} or ${DEVCONTROL_ROLE_NAME_PREFIX}-Prod) and the role must not use an IAM path. IAM roles can't be renamed, so create a new role with a matching name, then paste its ARN.`,
    })
  }
  const accountId = arnCheck.accountId

  // Admission before any AWS call: one check per organization -- the
  // authenticated one, from the verified token -- and a process-wide cap.
  // Released in finally on every outcome: success, error, timeout, disconnect.
  const admission = (connectTestHooks.slots ?? connectCheckSlots).tryAcquire(orgId)
  if (!admission.ok) {
    const response = CONNECT_SLOT_RESPONSES[admission.reason]
    return res.status(response.status).json({ success: false, code: response.code, message: response.message })
  }
  try {
    return await connectAdmitted(req, res, orgId, decodedRoleArn, accountId, nickname)
  } finally {
    admission.slot.release()
  }
})

/**
 * The role was not assumed, or nothing was saved, because the workspace is deleted: the
 * answer authenticate gives this user's next request. Otherwise the workspace could not be read.
 */
function workspaceGuardRefused(res: Response, orgId: string, err: unknown) {
  if (isWorkspaceNotActive(err)) {
    console.log(`[Connect AWS] Org ${orgId} is no longer an active workspace; nothing saved`)
    return res.status(401).json({ success: false, error: 'Organization membership is not active', code: MEMBERSHIP_REVOKED_CODE })
  }
  console.error(`[Connect AWS] Could not check the workspace for org ${orgId}:`, awsErrorForLog(err))
  return res.status(500).json({ success: false, code: 'CONNECT_STATE_UNAVAILABLE', message: CONNECT_STATE_UNAVAILABLE_MESSAGE })
}

/**
 * The connect flow once admitted. The request's pooled connection is given back
 * before the first AWS call and never held while waiting on AWS; each database
 * statement after that borrows a fresh connection tagged for this organization
 * and returns it at once (releaseRequestConnection, request-lifecycle.ts).
 */
async function connectAdmitted(req: Request, res: Response, orgId: string, decodedRoleArn: string, accountId: string, nickname: unknown) {
  // Already connected: refused before any AWS call (AWS connect PR D1, D1-D14).
  // "Any row" mirrors what the INSERT below conflicts on, the full UNIQUE(org_id)
  // (backend/migrations/020_add_org_id_and_connect_sessions.sql); C-2 must change
  // the two together. The INSERT's ON CONFLICT stays as the race backstop.
  try {
    const existing = await pool.query(`SELECT 1 FROM aws_accounts WHERE org_id = $1 LIMIT 1`, [orgId])
    if (existing.rows.length > 0) {
      return res.status(409).json({ success: false, code: 'ALREADY_CONNECTED', message: ALREADY_CONNECTED_MESSAGE })
    }
  } catch (dbError: unknown) {
    console.error(`[Connect AWS] Could not read the connection state for org ${orgId}:`, dbError instanceof Error ? dbError.message : String(dbError))
    return res.status(500).json({ success: false, code: 'CONNECT_STATE_UNAVAILABLE', message: CONNECT_STATE_UNAVAILABLE_MESSAGE })
  }

  // The organization's one External ID: what connect-init showed and what the
  // role's trust policy must name. A database failure here is answered, never
  // left as an unhandled rejection.
  let externalId: string
  try {
    externalId = await resolveOrganizationExternalId(pool, orgId)
  } catch (dbError: unknown) {
    console.error(`[Connect AWS] Could not read the External ID for org ${orgId}:`, dbError instanceof Error ? dbError.message : String(dbError))
    return res.status(500).json({ success: false, code: 'CONNECT_STATE_UNAVAILABLE', message: CONNECT_STATE_UNAVAILABLE_MESSAGE })
  }

  // No pooled connection is held while AWS is called (up to ~25 s for the role
  // check, then the permission probes).
  releaseRequestConnection(res)

  // Stop retrying once the owner's browser has gone away.
  const cancel = new AbortController()
  const onClose = () => { if (!res.writableEnded) cancel.abort() }
  res.on('close', onClose)

  let roleCheck: Awaited<ReturnType<typeof checkConnectRole>>
  const roleCheckStartedAt = new Date()
  try {
    roleCheck = await checkConnectRole({
      region: process.env.AWS_REGION ?? 'us-east-1',
      roleArn: decodedRoleArn,
      externalId,
      context: `Connect AWS org ${orgId}`,
      assertWorkspaceActive: activeWorkspaceGuard(pool, orgId),
      signal: cancel.signal,
      policy: connectTestHooks.roleCheckPolicy,
    })
  } catch (guardError: unknown) {
    return workspaceGuardRefused(res, orgId, guardError)
  } finally {
    res.off('close', onClose)
  }
  if (!roleCheck.ok) {
    const response = ROLE_CHECK_RESPONSES[roleCheck.failure]
    return res.status(response.status).json({
      success: false,
      code: response.code,
      message: withReference(response.message, roleCheck.reference),
      ...(roleCheck.reference ? { reference: roleCheck.reference } : {}),
    })
  }

  // Persist with org_id.
  // ON CONFLICT (org_id) DO NOTHING + check rowCount → 409 if already connected.
  // A change of the active connection (AWS connect PR B): the INSERT runs under the
  // organization's connection lock taken EXCLUSIVE (aws-connection-fence.ts), so it
  // waits for every in-flight fenced write and every write fenced after it sees the
  // new connection. A lock wait past its limit fails like any save error (500,
  // SAVE_FAILED) and saves nothing. Deleting the workspace takes the same lock, so the
  // workspace is checked again under it: one deleted during the role check above gets no
  // connection, and one deleted after this commits has the new connection retired.
  try {
    const result = await withConnectionChange(pool, orgId, async (client) => {
      await assertActiveWorkspaceForWrite(client, orgId)
      const inserted = await client.query(
        `INSERT INTO aws_accounts (org_id, role_arn, account_id, nickname, external_id, region, connected_at, status)
         VALUES ($1, $2, $3, $4, $5, 'us-east-1', NOW(), 'active')
         ON CONFLICT (org_id) DO NOTHING
         RETURNING id, org_id, account_id, role_arn, nickname, external_id, region, connected_at, status`,
        [orgId, decodedRoleArn, accountId, nickname ?? null, externalId]
      )
      // The account's own row, in the same transaction and not behind a savepoint: both
      // are saved or neither is.
      if (inserted.rows.length > 0) {
        await recordConnectedAccount(client, orgId, inserted.rows[0].account_id, inserted.rows[0].nickname)
      }
      // The connection's first health (ok) and its role ID baseline, in the same
      // transaction (AWS connect PR D1). Behind a savepoint: if it cannot be written
      // (the table not there yet, D1-D13), the connection is still saved.
      if (inserted.rows.length > 0) {
        await client.query('SAVEPOINT connection_checks')
        try {
          await applyAssumeOutcome(client, orgId, inserted.rows[0].id, {
            at: roleCheckStartedAt,
            succeeded: true,
            roleUniqueId: roleCheck.ok ? roleCheck.roleUniqueId : null,
            source: 'connect',
          })
          await client.query('RELEASE SAVEPOINT connection_checks')
        } catch (checksError: unknown) {
          await client.query('ROLLBACK TO SAVEPOINT connection_checks')
          logChecksWriteFailure('connect health', orgId, checksError)
        }
      }
      return inserted
    })

    if (result.rows.length === 0) {
      return res.status(409).json({ success: false, code: 'ALREADY_CONNECTED', message: ALREADY_CONNECTED_MESSAGE })
    }

    // Funnel: this INSERT's own ON CONFLICT (org_id) DO NOTHING + non-empty
    // RETURNING already guarantees this branch executes exactly once per
    // org (a second attempt hits the 409 above instead), so no additional
    // dedupe guard is needed.
    const last4 = awsAccountLast4(accountId)
    await trackFunnelEvent({
      organizationId: orgId,
      userId: req.user!.userId,
      eventName: 'aws_connection_completed',
      // MA-D13: the last four digits only. The audit event below keeps the full ID.
      properties: last4 ? { accountLast4: last4 } : {},
    })

    // Founder alert (growth PR-A): only past the successful INSERT above (the
    // 409 paths return before this line), fire-and-forget on a later
    // microtask, never awaited, so this response never depends on it. It gets
    // no AWS identifier: first vs reconnect is decided from funnel rows older
    // than this row's connected_at (founder-alerts.service.ts).
    Promise.resolve()
      .then(() =>
        notifyAwsConnectedAlert({
          organizationId: orgId,
          userId: req.user!.userId,
          connectedAt: result.rows[0].connected_at,
        })
      )
      .catch(() => undefined)

    // resource_id stays null: it is a UUID column and aws_accounts ids are not
    // guaranteed to be UUIDs. Never the ExternalId or any credential.
    await auditEvents.record({
      organizationId: orgId,
      actorId: req.user!.userId,
      action: 'aws_account.connected',
      resourceType: 'aws_account',
      resourceId: null,
      metadata: { awsAccountId: accountId },
      request: auditRequestContext(req),
    })

    // Clean up a legacy connect session (aws_connect_sessions, written by the
    // release before the stable External ID) holding this value. A failure only
    // leaves a row nothing reads once the stable value exists -- log it (org id
    // and message only, never the ExternalId) and keep the 201.
    try {
      await pool.query(
        `DELETE FROM aws_connect_sessions WHERE org_id = $1 AND external_id = $2`,
        [orgId, externalId]
      )
    } catch (sessionError: unknown) {
      console.error(
        `[Connect AWS] Failed to clear connect session for org ${orgId}:`,
        sessionError instanceof Error ? sessionError.message : String(sessionError)
      )
    }

    // Kick off initial resource discovery in the background.
    // Fire-and-forget so we don't block the 201 response (a full scan can take 30-120s).
    // A scan for this account already running (multi-region plan M4b, §4.6) is skipped.
    discoveryService.discoverAllResources(orgId).catch(err => {
      if (isScanAlreadyRunning(err)) {
        console.log(`[Connect AWS] Initial discovery skipped for org ${orgId}: a scan for this account is already running`)
        return
      }
      console.error(`[Connect AWS] Initial discovery failed for org ${orgId}:`, awsErrorForLog(err))
    })

    // A warning for the owner, never a block: the connection is already saved.
    // The six probes and the policy compare run on the connect check's own
    // credentials, then are saved for the connection (CP-D3, CP-D4), fail-soft.
    const connected = result.rows[0]
    const checkedAt = new Date()
    // PR-2: the compare runs beside the six probes; only the Compute Optimizer probe (gate on) waits for it.
    // C4b-on ON-1: and only for an organization whose plan includes EC2 rightsizing (the gate and
    // the plan, failing closed, asked once here): otherwise no Compute Optimizer client, no call, no readiness.
    const rightsizingEligible = await isComputeOptimizerEligible(orgId)
    const policyPromise = comparePoliciesWith(roleCheck.credentials, connected, `Connect AWS org ${orgId}`)
    const [permissionCheck, policyResult, proposal] = await Promise.all([
      runPermissionCheck({
        credentials: roleCheck.credentials,
        region: connected.region ?? 'us-east-1',
        context: `Connect AWS org ${orgId}`,
        clients: connectTestHooks.probeClients,
        rightsizingEnabled: () => rightsizingEligible,
        rightsizing: { compare: policyPromise, caller: 'connect' },
      }),
      policyPromise,
      proposeHomeRegion(roleCheck.credentials, connected, checkedAt),
    ])
    // The home-region proposal (HR-D6): saved once for this new connection, fenced on it, fail-soft.
    if (proposal) {
      if (proposal.state === 'unavailable') {
        console.warn(`[HomeRegion] proposal unavailable for org ${orgId} (${proposal.reason}${proposal.errorName ? `, ${proposal.errorName}` : ''})`)
      }
      try {
        await saveHomeRegionProposal(orgId, awsConnectionIdentity(connected), connected.id, { state: proposal.state, proposal: proposal.proposal, at: checkedAt })
      } catch (proposalError: unknown) {
        if (isHomeRegionProposalUnavailable(proposalError)) console.warn(`[HomeRegion] proposal not recorded for org ${orgId} (columns not there yet)`)
        else logChecksWriteFailure('home region proposal', orgId, proposalError)
      }
    }
    let checks = null
    try {
      await saveCheckResults(orgId, awsConnectionIdentity(connected), connected.id, {
        permission: { checks: permissionCheck.checks, at: checkedAt, trigger: 'connect' },
        policy: { result: policyResult, at: checkedAt, trigger: 'connect' },
      })
      await saveProbeReadiness(orgId, awsConnectionIdentity(connected), connected.id, permissionCheck, checkedAt, 'connect')
      const savedChecks = await readConnectionChecksOrNull(pool, orgId, connected.id)
      checks = { ...connectionChecksView(savedChecks, new Date()), computeOptimizer: await computeOptimizerViewFor(orgId, connected, savedChecks) }
    } catch (checksError: unknown) {
      logChecksWriteFailure('connect checks', orgId, checksError)
    }

    return res.status(201).json({
      success: true,
      data: connected,
      permissionCheck,
      checks,
      message: 'AWS account connected successfully',
    })
  } catch (dbError: any) {
    if (isWorkspaceNotActive(dbError)) {
      // Deleted while the role was being checked. Nothing was saved; the answer is the
      // one authenticate gives this user's next request.
      return workspaceGuardRefused(res, orgId, dbError)
    }
    if (isAwsAccountInUseViolation(dbError)) {
      // Only reached once the role check proved the caller controls this AWS account.
      // Nothing about the other workspace is returned or logged, nor the account ID.
      console.log(`[Connect AWS] Org ${orgId}: the AWS account is already connected to a workspace; nothing saved`)
      return res.status(409).json({ success: false, code: 'AWS_ACCOUNT_IN_USE', message: AWS_ACCOUNT_IN_USE_MESSAGE })
    }
    const reference = logFailedSave({
      surface: 'aws_connect_save',
      code: 'SAVE_FAILED',
      route: 'POST /api/aws/accounts',
      organizationId: orgId,
      detail: awsErrorForLog(dbError),
    })
    return res.status(500).json({
      success: false,
      code: 'SAVE_FAILED',
      message: `Your AWS account was validated, but DevControl couldn't save the connection. Try again. If it keeps happening, contact support with the reference. Reference: ${reference}.`,
      reference,
    })
  }
}

/**
 * Whether the caller is the organization's owner, by the same current-membership
 * check requireCurrentOwner applies. Only a 403 means "not the owner"; any other
 * failure is rethrown.
 */
async function isCurrentOwner(req: Request): Promise<boolean> {
  try {
    await requireCurrentRole(pool, req.user!.organizationId, req.user!.userId, ['owner'])
    return true
  } catch (err: unknown) {
    if (err instanceof OrganizationAccessError && err.statusCode === 403) return false
    throw err
  }
}

/**
 * Whether the organization has an active AWS connection, as the server decides it
 * for every scan, fence and cache (AWS connect PR B): its eligible aws_accounts
 * rows (findEligibleAwsAccount, status 'active').
 *
 *   connected      exactly one eligible row
 *   not_connected  none (no row, or only rows that are not eligible)
 *   ambiguous      more than one eligible row: nothing scans it (AWS_ACCOUNT_AMBIGUOUS)
 *
 * The state only: never a credential, External ID, role ARN or row id. Derived from
 * server state alone, never from the rows' count or from any AWS-derived data.
 */
export type AwsConnectionState = 'connected' | 'not_connected' | 'ambiguous'

async function readConnectionState(organizationId: string): Promise<{ state: AwsConnectionState; account: AwsAccountRow | null }> {
  try {
    const account = await findEligibleAwsAccount(pool, organizationId)
    return { state: account ? 'connected' : 'not_connected', account }
  } catch (err: unknown) {
    if (isAwsAccountAmbiguous(err)) return { state: 'ambiguous', account: null }
    throw err
  }
}

/**
 * The connected account's health summary for GET /accounts (`connection.health`):
 * the display state and the date it is "since" (failing/lost: failing since; ok and
 * stale: last checked). Absent when it cannot be read; it never fails the request.
 */
async function readHealthSummary(organizationId: string, account: AwsAccountRow): Promise<{ state: string; since: string | null } | undefined> {
  try {
    const health = connectionChecksView(await readConnectionChecksOrNull(pool, organizationId, account.id), new Date()).health
    const since = health.state === 'failing' || health.state === 'lost' ? health.failingSince : health.checkedAt
    return { state: health.state, since }
  } catch (err: unknown) {
    console.error('[aws/accounts GET] health not read:', err instanceof Error ? err.name : 'unknown error')
    return undefined
  }
}

/**
 * The organization's one eligible connection, or the response that ends the
 * request: 409 NOT_CONNECTED (none) or 409 AWS_ACCOUNT_AMBIGUOUS (more than one).
 */
async function eligibleAccountOrRespond(res: Response, organizationId: string): Promise<AwsAccountRow | null> {
  try {
    const account = await findEligibleAwsAccount(pool, organizationId)
    if (!account) {
      res.status(409).json({ success: false, code: AWS_NOT_CONNECTED_CODE, message: AWS_NOT_CONNECTED_MESSAGE })
      return null
    }
    return account
  } catch (err: unknown) {
    if (isAwsAccountAmbiguous(err)) {
      res.status(409).json({ success: false, code: 'AWS_ACCOUNT_AMBIGUOUS', message: AWS_ACCOUNT_AMBIGUOUS_MESSAGE })
      return null
    }
    throw err
  }
}

/** When the owner may start Check again next; null when now. */
function checkAgainAvailableAt(startedAt: Date | string | null | undefined, now: Date): string | null {
  if (!startedAt) return null
  const at = new Date(new Date(startedAt).getTime() + CHECK_AGAIN_COOLDOWN_MS)
  return at.getTime() > now.getTime() ? at.toISOString() : null
}

// GET /api/aws/accounts/checks (AWS connect PR D1)
// The connection's health, saved permission probes, policy compare, refused scan
// sources and role-replaced date, for any member. Fixed verdicts and dates only:
// never the role ID, a policy document, inline policy names or customer-managed
// ARNs. The owner also gets when Check again is next available.
router.get('/accounts/checks', async (req: Request, res: Response) => {
  res.set('Cache-Control', 'private, no-store')
  const orgId = req.user!.organizationId
  try {
    const account = await eligibleAccountOrRespond(res, orgId)
    if (!account) return
    const row = await readConnectionChecksOrNull(pool, orgId, account.id)
    const now = new Date()
    const view = { ...connectionChecksView(row, now), computeOptimizer: await computeOptimizerViewFor(orgId, account, row) }
    const owner = await isCurrentOwner(req)
    return res.json({
      success: true,
      data: owner ? { ...view, checkAgain: { availableAt: checkAgainAvailableAt(row?.check_again_started_at, now) } } : view,
    })
  } catch (err: unknown) {
    console.error('[aws/accounts/checks GET]', err instanceof Error ? err.name : 'unknown error')
    return res.status(500).json({ success: false, message: 'Failed to retrieve the AWS connection checks.' })
  }
})

// POST /api/aws/accounts/check-again (AWS connect PR D1)
// Owner only. Re-runs, for the stored connection, the AssumeRole (recorded as
// health), the six probes (one is a Cost Explorer call AWS bills to the
// customer, USD 0.01) and the policy compare, then saves them in one fenced
// transaction. At most one start per connection every 5 minutes across every
// process (claimed in the database before any AWS call), and one check per
// organization at a time in this process (shared with connect).
router.post('/accounts/check-again', requireCurrentOwnerForCheck, async (req: Request, res: Response) => {
  const orgId = req.user!.organizationId
  const admission = (connectTestHooks.slots ?? connectCheckSlots).tryAcquire(orgId)
  if (!admission.ok) {
    const response = CONNECT_SLOT_RESPONSES[admission.reason]
    return res.status(response.status).json({ success: false, code: response.code, message: response.message })
  }
  try {
    return await checkAgainAdmitted(req, res, orgId)
  } finally {
    admission.slot.release()
  }
})

async function checkAgainAdmitted(req: Request, res: Response, orgId: string) {
  let account: AwsAccountRow | null
  let identity: string
  try {
    account = await eligibleAccountOrRespond(res, orgId)
    if (!account) return
    identity = awsConnectionIdentity(account)
    const claim = await claimCheckAgain(orgId, identity, account.id)
    if (!claim.ok) {
      res.set('Retry-After', String(Math.max(1, Math.ceil((claim.availableAt.getTime() - Date.now()) / 1000))))
      return res.status(429).json({
        success: false,
        code: 'CHECK_COOLDOWN',
        message: CHECK_AGAIN_MESSAGES.cooldown(claim.availableAt.toISOString().slice(11, 16) + ' UTC'),
        availableAt: claim.availableAt.toISOString(),
      })
    }
  } catch (err: unknown) {
    if (isConnectionChanged(err)) {
      return res.status(409).json({ success: false, code: 'CONNECTION_CHANGED', message: CHECK_AGAIN_MESSAGES.connectionChanged })
    }
    console.error(`[Check again] Could not start for org ${orgId}:`, isChecksTableMissing(err) ? 'table_missing' : err instanceof Error ? err.name : 'unknown error')
    return res.status(500).json({ success: false, code: 'CONNECT_STATE_UNAVAILABLE', message: CONNECT_STATE_UNAVAILABLE_MESSAGE })
  }
  // Billing scope (ruling Q7; review L-3): an admitted Check again (past the cooldown) marks this
  // connection's cached scope stale, so the next month-to-date fill reads it again; until then the
  // last known value stays. No request here.
  awsCostService.clearBillingScope(orgId, identity)
  if (!account.external_id) {
    return res.status(409).json({ success: false, code: 'EXTERNAL_ID_MISSING', message: CHECK_AGAIN_MESSAGES.externalIdMissing })
  }

  // No pooled connection is held while AWS is called.
  releaseRequestConnection(res)
  const cancel = new AbortController()
  const onClose = () => { if (!res.writableEnded) cancel.abort() }
  res.on('close', onClose)

  const startedAt = new Date()
  let roleCheck: Awaited<ReturnType<typeof checkConnectRole>>
  try {
    roleCheck = await checkConnectRole({
      region: process.env.AWS_REGION ?? 'us-east-1',
      roleArn: account.role_arn,
      externalId: account.external_id,
      context: `Check again org ${orgId}`,
      assertWorkspaceActive: activeWorkspaceGuard(pool, orgId),
      signal: cancel.signal,
      policy: connectTestHooks.roleCheckPolicy,
      sessionName: 'devcontrol-check',
    })
  } catch (guardError: unknown) {
    return workspaceGuardRefused(res, orgId, guardError)
  } finally {
    res.off('close', onClose)
  }

  const fenceFailure = (err: unknown) => {
    if (isConnectionChanged(err)) {
      return res.status(409).json({ success: false, code: 'CONNECTION_CHANGED', message: CHECK_AGAIN_MESSAGES.connectionChanged })
    }
    logChecksWriteFailure('check again', orgId, err)
    return res.status(500).json({ success: false, code: 'CONNECT_STATE_UNAVAILABLE', message: CONNECT_STATE_UNAVAILABLE_MESSAGE })
  }

  if (!roleCheck.ok) {
    const { classified } = roleCheck
    if (classified && classified.health !== null) {
      try {
        await saveCheckResults(orgId, identity, account.id, { outcome: { at: startedAt, failure: classified, source: 'check_again' } })
      } catch (err: unknown) {
        return fenceFailure(err)
      }
    }
    const base = ROLE_CHECK_RESPONSES[roleCheck.failure]
    const message =
      roleCheck.failure === 'aws_unavailable' ? CHECK_AGAIN_MESSAGES.awsUnavailable
        : roleCheck.failure === 'devcontrol_side' ? withReference(CHECK_AGAIN_MESSAGES.devcontrolSide, roleCheck.reference)
          : roleCheck.failure === 'unconfirmed' ? withReference(CHECK_AGAIN_MESSAGES.unconfirmed, roleCheck.reference)
            : classified?.class === 'connection_broken' ? CHECK_AGAIN_MESSAGES.roleRefused
              : base.message
    return res.status(base.status).json({ success: false, code: base.code, message, ...(roleCheck.reference ? { reference: roleCheck.reference } : {}) })
  }

  const checkedAt = new Date()
  // PR-2: the compare runs beside the six probes; only the Compute Optimizer probe (gate on) waits for it.
  // Check again bypasses DevControl's holds, except one left by AWS throttling (D5).
  // C4b-on ON-1: and only for an organization whose plan includes EC2 rightsizing (the gate and
  // the plan, failing closed, asked once here): otherwise no Compute Optimizer client, no call, no readiness.
  const rightsizingEligible = await isComputeOptimizerEligible(orgId)
  const policyPromise = comparePoliciesWith(roleCheck.credentials, account, `Check again org ${orgId}`)
  const [permissionCheck, policyResult] = await Promise.all([
    storedReadinessForCheck(orgId, identity, account.id).then((stored) => runPermissionCheck({
      credentials: roleCheck.credentials,
      region: account.region ?? 'us-east-1',
      context: `Check again org ${orgId}`,
      clients: connectTestHooks.probeClients,
      rightsizingEnabled: () => rightsizingEligible,
      rightsizing: { compare: policyPromise, caller: 'check_again', stored },
    })),
    policyPromise,
  ])
  try {
    await saveCheckResults(orgId, identity, account.id, {
      outcome: { at: startedAt, succeeded: true, roleUniqueId: roleCheck.roleUniqueId, source: 'check_again' },
      permission: { checks: permissionCheck.checks, at: checkedAt, trigger: 'check_again' },
      policy: { result: policyResult, at: checkedAt, trigger: 'check_again' },
    })
  } catch (err: unknown) {
    return fenceFailure(err)
  }
  await saveProbeReadiness(orgId, identity, account.id, permissionCheck, checkedAt, 'check_again')

  // Never the role ARN, the External ID or any AWS value.
  await auditEvents.record({
    organizationId: orgId,
    actorId: req.user!.userId,
    action: 'aws_account.checked',
    resourceType: 'aws_account',
    resourceId: null,
    metadata: { awsAccountId: account.account_id },
    request: auditRequestContext(req),
  })

  const now = new Date()
  const row = await readConnectionChecksOrNull(pool, orgId, account.id)
  return res.json({
    success: true,
    data: {
      ...connectionChecksView(row, now),
      computeOptimizer: await computeOptimizerViewFor(orgId, account, row),
      checkAgain: { availableAt: checkAgainAvailableAt(row?.check_again_started_at, now) },
    },
  })
}

/**
 * Home region (HR-1, home-region-step1.md §D). Owner only (HR-D4). Codes only in
 * every answer: the change dialog (multi-region PR 3) owns the words.
 *
 * GET /accounts/home-region[?region=<code>]: what the dialog shows. The current
 * home region, the stored region list with what can be chosen, whether a scan is
 * running, and for `region`: whether a change would be accepted now, how many
 * cost findings of the old home region would leave the totals (per issue), and,
 * with multi-region off, how many resources stay listed there, no longer scanned.
 * Reads only.
 *
 * PUT /accounts/home-region { region }: the change, in one transaction under the
 * connection lock (home-region.service.ts). 200 with { from, to, source,
 * cost_findings_removed, scan_started }; every refusal changes nothing. A scan of
 * the new home region starts after commit; scan_started is true only when it took
 * the scan lease (review L-6).
 */
router.get('/accounts/home-region', requireCurrentOwnerForHomeRegion, async (req: Request, res: Response) => {
  res.set('Cache-Control', 'private, no-store')
  const region = typeof req.query.region === 'string' ? req.query.region : undefined
  try {
    const preview = await previewHomeRegionChange(req.user!.organizationId, region)
    return res.json({ success: true, data: preview })
  } catch (err: unknown) {
    if (isHomeRegionChangeRefused(err)) {
      const response = HOME_REGION_REFUSALS[err.refusal]
      return res.status(response.status).json({ success: false, code: response.code })
    }
    console.error(`[aws/accounts/home-region GET] org ${req.user!.organizationId}:`, err instanceof Error ? err.name : 'unknown error')
    return res.status(500).json({ success: false, code: 'HOME_REGION_UNAVAILABLE' })
  }
})

router.put('/accounts/home-region', requireCurrentOwnerForHomeRegion, async (req: Request, res: Response) => {
  res.set('Cache-Control', 'private, no-store')
  const orgId = req.user!.organizationId
  const region = req.body?.region
  if (typeof region !== 'string') {
    return res.status(400).json({ success: false, code: HOME_REGION_REFUSALS.invalid_region.code })
  }
  // The change uses connections of its own (it may wait up to 15 s for the connection lock).
  releaseRequestConnection(res)
  let changed: Awaited<ReturnType<typeof changeHomeRegion>>
  try {
    changed = await changeHomeRegion({ organizationId: orgId, actorId: req.user!.userId, to: region, request: auditRequestContext(req) })
  } catch (err: unknown) {
    if (isHomeRegionChangeRefused(err)) {
      const response = HOME_REGION_REFUSALS[err.refusal]
      return res.status(response.status).json({ success: false, code: response.code })
    }
    console.error(`[aws/accounts/home-region PUT] org ${orgId}:`, err instanceof Error ? err.name : 'unknown error')
    return res.status(500).json({ success: false, code: 'HOME_REGION_CHANGE_FAILED' })
  }
  // No cached parse of this organization's questions outlives the change (review L-5).
  invalidateNLQueryCacheForOrganization(orgId)
  // A scan of the new home region, as after a connect (HR-D15). scan_started says
  // whether it actually took the scan lease (review L-6).
  const scanStarted = await startFollowUpScan(orgId)
  return res.json({ success: true, data: { ...changed, scan_started: scanStarted } })
})

/** How long the PUT waits to learn whether its follow-up scan took the lease (review L-6). */
export const HOME_REGION_SCAN_ADMISSION_WAIT_MS = 10_000

/**
 * Test seam (re-check RR-L1): the wait above, so a suite can exercise the
 * "not confirmed within the wait" path without waiting 10 s. Production uses the
 * default; a suite restores it with resetHomeRegionTestHooks().
 */
export const homeRegionTestHooks: { scanAdmissionWaitMs?: number } = {}
export function resetHomeRegionTestHooks(): void {
  delete homeRegionTestHooks.scanAdmissionWaitMs
}

/**
 * Starts the scan after a home region change and resolves, at the latest after
 * `waitMs`, with whether it actually started: true once it took the scan lease
 * (or finished), false when another scan held the lease (skipped), when it failed
 * before the lease (e.g. AssumeRole), or when that was not known within `waitMs`
 * (logged; the scan itself goes on). The scan is never awaited to its end.
 */
function startFollowUpScan(orgId: string, waitMs = homeRegionTestHooks.scanAdmissionWaitMs ?? HOME_REGION_SCAN_ADMISSION_WAIT_MS): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false
    const settle = (started: boolean) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(started)
    }
    const timer = setTimeout(() => {
      console.warn(`[HomeRegion] scan after the change for org ${orgId}: not confirmed started within ${waitMs} ms`)
      settle(false)
    }, waitMs)
    discoveryService
      .discoverAllResources(orgId, { onLeaseOutcome: (outcome) => settle(outcome === 'started') })
      .then(() => settle(true))
      .catch((err) => {
        if (isScanAlreadyRunning(err)) {
          console.log(`[HomeRegion] scan after the change skipped for org ${orgId}: a scan for this account is already running`)
        } else {
          console.error(`[HomeRegion] scan after the change failed for org ${orgId}:`, err instanceof Error ? err.name : 'unknown error')
        }
        settle(false)
      })
  })
}

/**
 * POST /accounts/home-region/proposal/dismiss: the owner keeps the current home
 * region (HR-S3 "Keep", HR-D16). The open proposal becomes dismissed for good,
 * with its audit event, fenced on the current connection. 409 NO_OPEN_PROPOSAL
 * when there is none to dismiss.
 */
router.post('/accounts/home-region/proposal/dismiss', requireCurrentOwnerForHomeRegion, async (req: Request, res: Response) => {
  res.set('Cache-Control', 'private, no-store')
  const orgId = req.user!.organizationId
  let account: AwsAccountRow | null
  try {
    account = await findEligibleAwsAccount(pool, orgId)
  } catch (err: unknown) {
    if (isAwsAccountAmbiguous(err)) return res.status(409).json({ success: false, code: HOME_REGION_REFUSALS.ambiguous.code })
    console.error(`[aws/accounts/home-region/proposal/dismiss] org ${orgId}:`, err instanceof Error ? err.name : 'unknown error')
    return res.status(500).json({ success: false, code: 'HOME_REGION_PROPOSAL_FAILED' })
  }
  if (!account) return res.status(409).json({ success: false, code: HOME_REGION_REFUSALS.not_connected.code })
  try {
    const dismissed = await dismissHomeRegionProposal(orgId, awsConnectionIdentity(account), account.id, { userId: req.user!.userId, request: auditRequestContext(req) })
    if (!dismissed) return res.status(409).json({ success: false, code: 'NO_OPEN_PROPOSAL' })
    return res.json({ success: true, data: { state: 'dismissed' } })
  } catch (err: unknown) {
    if (isConnectionChanged(err)) return res.status(409).json({ success: false, code: HOME_REGION_REFUSALS.connection_changed.code })
    if (isHomeRegionProposalUnavailable(err)) return res.status(503).json({ success: false, code: 'HOME_REGION_PROPOSAL_UNAVAILABLE' })
    console.error(`[aws/accounts/home-region/proposal/dismiss] org ${orgId}:`, err instanceof Error ? err.name : 'unknown error')
    return res.status(500).json({ success: false, code: 'HOME_REGION_PROPOSAL_FAILED' })
  }
})

/**
 * The eligible connection's home-region proposal for GET /api/aws/accounts
 * (home-region-proposal.ts homeRegionProposalView), or null: no eligible
 * connection, no proposal, or the HR-0 columns not there yet. Fail-soft: a
 * failed read is logged by name and reads null, never failing the response.
 */
async function readProposalView(orgId: string, account: AwsAccountRow | null): Promise<HomeRegionProposalView | null> {
  if (!account) return null
  try {
    const stored = await readHomeRegionProposal(pool, orgId, account.id)
    if (!stored || stored.state === null) return null
    const awsAccountId = parseAccountIdFromArn(account.role_arn ?? '')
    const regions = awsAccountId ? await listAccountRegions(pool, orgId, awsAccountId) : []
    return homeRegionProposalView(stored, homeRegionOf(account), regions)
  } catch (err: unknown) {
    if (!isHomeRegionProposalUnavailable(err)) console.error(`[aws/accounts GET] home region proposal for org ${orgId}:`, err instanceof Error ? err.name : 'unknown error')
    return null
  }
}

// GET /api/aws/accounts
// Returns only the accounts belonging to the calling org. external_id is
// included for the owner only; for every other role the field is absent, and
// account_id and role_arn's account are their last four digits (FD-11).
// `connection` (readConnectionState) is the server's own answer to "is AWS
// connected": consumers use it, never `data.length`.
// The response depends on the caller, so it is never stored.
router.get('/accounts', async (req: Request, res: Response) => {
  res.set('Cache-Control', 'private, no-store')
  try {
    const result = await pool.query(
      `SELECT id, org_id, account_id, role_arn, nickname, external_id, region, connected_at, status
       FROM aws_accounts
       WHERE org_id = $1
       ORDER BY connected_at DESC`,
      [req.user!.organizationId]
    )
    const owner = await isCurrentOwner(req)
    const data = owner
      ? result.rows
      : result.rows.map(({ external_id: _externalId, ...account }) => connectionRowFor('member', account))
    const { state, account } = await readConnectionState(req.user!.organizationId)
    const health = state === 'connected' && account ? await readHealthSummary(req.user!.organizationId, account) : undefined
    const connection = health ? { state, health } : { state }
    // Home region HR-1: the eligible connection's proposal (state, region and its evidence: shares, other regions, amounts), or null.
    const home_region_proposal = state === 'connected' ? await readProposalView(req.user!.organizationId, account ?? null) : null
    // Home region HR-1: the former home region and when it changed (latest audit event of this connection), or null.
    const change = state === 'connected' && account ? await readHomeRegionChange(pool, req.user!.organizationId, account) : null
    return res.json({
      success: true,
      data,
      connection,
      home_region_proposal,
      previous_home_region: change?.previous_home_region ?? null,
      home_region_changed_at: change?.home_region_changed_at ?? null,
      // PR 3c (G9): whether the caller may change the home region, from the CURRENT
      // membership (the same check as the home-region routes); the page shows Change,
      // Use/Keep and Choose/Keep only when true. The routes refuse anyone else anyway.
      can_change_home_region: owner,
    })
  } catch (err: any) {
    console.error('[aws/accounts GET]', err)
    return res.status(500).json({ success: false, message: 'Failed to retrieve AWS accounts.' })
  }
})

export default router