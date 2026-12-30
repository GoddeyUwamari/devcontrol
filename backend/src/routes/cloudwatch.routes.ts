import { Router } from 'express'
import { authenticateToken } from '../middleware/auth.middleware'
import { cloudWatchService } from '../services/cloudwatch.service'
import { isPlatformAwsCredentialsUnavailable, PLATFORM_AWS_UNAVAILABLE_MESSAGE } from '../services/platform-sts'
import { clampPageSize, decodeCursor, paginateServices, InvalidCursorError } from '../services/cloudwatch-pagination.util'
import { partialPageCheckResults } from '../services/check-results-by-type'
import { accountIdFor } from '../services/account-privacy'
import { awsErrorForLog } from '../utils/aws-error-log'
import { isConnectionUseFailure } from '../services/aws-connection-failure'
import { errorResponse, reportError } from '../services/error-reference'
import { countEligibleAwsAccounts } from '../repositories/aws-accounts.repository'
import { pool } from '../config/database'

const router = Router()

// GET /api/cloudwatch/status
// Returns whether the org has a connected AWS account
router.get('/status', authenticateToken, async (req, res) => {
  try {
    const organizationId = (req as any).user?.organizationId
    if (!organizationId) {
      return res.status(401).json({ success: false, error: 'Unauthorized' })
    }
    const connected = await cloudWatchService.hasConnectedAccount(organizationId)
    res.json({ success: true, data: { connected } })
  } catch (err) {
    console.error('[CloudWatch] Status error:', awsErrorForLog(err))
    res.status(500).json({ success: false, error: 'Failed to check connection status' })
  }
})

// GET /api/cloudwatch/metrics
// Returns live CloudWatch metrics for the org's connected AWS account. Cached for 45s
// per (organization, range, connection) -- see CloudWatchService.getMetrics() -- unless the caller
// passes ?refresh=true, which is how a manual refresh is represented through this same
// existing endpoint: no separate route, just an explicit opt-out of the cache read.
//
// CloudWatch Scalability Phase 2D: `services` in the cached/computed CloudWatchMetrics
// is now the COMPLETE evaluated fleet (the per-type evaluation cap was removed in
// computeMetrics()). Pagination is applied HERE, after the cache read, via
// `?pageSize=`/`?cursor=` -- deliberately not inside getMetrics()/computeMetrics(), so
// the cache stays independent of them and paginating through a large fleet never
// triggers a redundant AWS evaluation. `healthSummary`/`systemStatus` on `metrics` are
// already complete-fleet-derived and pass through unchanged regardless of which page is
// requested.
//
// With no metrics, `reason: 'connection_failed'` says the organization HAS an account but its
// connection is broken (e.g. AWS refused the role), as GET /api/observability/resources
// does. Without it, no account is connected. A role that couldn't be used for any other
// reason (AWS throttling, DevControl's own side) answers 503, never `connected: false` (PR-P2b).
// Never on a successful response (frozen, D4).
//
// `checkResults` (additive): only when a counted resource couldn't be checked AND the page holds part
// of the fleet, the whole fleet's results by type. Otherwise the response is exactly what it was.
router.get('/metrics', authenticateToken, async (req, res) => {
  try {
    const organizationId = (req as any).user?.organizationId
    if (!organizationId) {
      return res.status(401).json({ success: false, error: 'Unauthorized' })
    }
    const range = typeof req.query.range === 'string' ? req.query.range : undefined
    const forceRefresh = req.query.refresh === 'true'
    const metrics = await cloudWatchService.getMetrics(organizationId, range, forceRefresh)
    if (!metrics) {
      const connectionFailed = (await countEligibleAwsAccounts(pool, organizationId)) > 0
      return res.json({ success: true, data: null, connected: false, ...(connectionFailed ? { reason: 'connection_failed' } : {}) })
    }

    let cursor
    try {
      cursor = decodeCursor(typeof req.query.cursor === 'string' ? req.query.cursor : undefined)
    } catch (err) {
      if (err instanceof InvalidCursorError) {
        return res.status(400).json({ success: false, error: 'Invalid pagination cursor' })
      }
      throw err
    }
    const pageSize = clampPageSize(req.query.pageSize)
    const { services, pagination } = paginateServices(metrics.services, cursor, pageSize)
    // OB2's observability states are served by GET /api/observability/resources only;
    // this response stays exactly what it was.
    const { observability: _observability, ...legacy } = metrics

    const checkResults = partialPageCheckResults(metrics.services, services.length)

    // The cached sweep is shared by every role: the account is shortened here, on a copy, for a non-owner.
    const accountId = accountIdFor(req.user?.role, legacy.accountId)

    res.json({ success: true, data: { ...legacy, accountId, services, pagination, ...(checkResults ? { checkResults } : {}) }, connected: true })
  } catch (err) {
    if (isPlatformAwsCredentialsUnavailable(err)) {
      return res.status(503).json({ success: false, error: PLATFORM_AWS_UNAVAILABLE_MESSAGE })
    }
    if (isConnectionUseFailure(err)) {
      return res.status(503).json(errorResponse(reportError('cloudwatch.metrics', err, { context: { org: req.user?.organizationId } })))
    }
    console.error('[CloudWatch] Metrics error:', awsErrorForLog(err))
    res.status(500).json({ success: false, error: 'Failed to fetch CloudWatch metrics' })
  }
})

export default router
