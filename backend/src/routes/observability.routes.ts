import { Router } from 'express'
import { authenticateToken }
  from '../middleware/auth.middleware'
import {
  ObservabilityReadinessService,
} from '../services/observability-readiness.service'
import { scopesFor }
  from '../services/account-privacy'
import intelligenceService
  from '../services/system-intelligence.service'

const router = Router()
const readinessService =
  new ObservabilityReadinessService()

// GET /api/observability/readiness
router.get(
  '/readiness',
  authenticateToken,
  async (req, res) => {
    try {
      const organizationId =
        (req as any).user?.organizationId
      if (!organizationId) {
        return res.status(401).json({
          success: false,
          error: 'Unauthorized',
        })
      }

      const result =
        await readinessService
          .getReadiness(organizationId)

      // connected:false only when no AWS account row exists. A credential or
      // evidence failure is data.state 'error'; connected is null when the
      // account lookup itself failed.
      if (!result) {
        return res.json({
          success: true,
          data: null,
          connected: false,
        })
      }

      res.json({
        success: true,
        // The scopes name the connected account: last four digits for a non-owner.
        data: scopesFor(req.user?.role, result),
        connected: result.connected,
      })
    } catch (err) {
      console.error(
        '[Observability] Readiness error:',
        err
      )
      res.status(500).json({
        success: false,
        error:
          'Failed to compute readiness',
      })
    }
  }
)

// GET /api/observability/intelligence
router.get(
  '/intelligence',
  authenticateToken,
  async (req, res) => {
    try {
      const organizationId =
        (req as any).user?.organizationId
      if (!organizationId) {
        return res.status(401).json({
          success: false,
          error: 'Unauthorized',
        })
      }

      const result =
        await intelligenceService
          .getSystemIntelligence(
            organizationId
          )

      res.json({
        success: true,
        data: result,
      })
    } catch (err) {
      console.error(
        '[System] Intelligence error:',
        err
      )
      res.status(500).json({
        success: false,
        error:
          'Failed to compute system intelligence',
      })
    }
  }
)

export default router
