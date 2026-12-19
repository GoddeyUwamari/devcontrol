'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import sloService from '@/lib/services/slo.service'
import { tierRequiredOf, type TierRequiredReason } from '@/lib/plan/tier-required'
import type { OutsideHomeSloChecks, PlanInfo, SloState } from './observabilityTypes'
import { outsideHomeSloChecks, outsideHomeSloSkips, sloStateFor } from './operationalHealthModel'

type Result =
  | { state: 'idle' }
  | { state: 'loading' }
  | { state: 'ok'; statuses: string[]; outsideChecked?: OutsideHomeSloChecks; outsideNotChecked?: OutsideHomeSloChecks }
  | { state: 'plan_required'; holdReason?: TierRequiredReason }
  | { state: 'error' }

/**
 * The SLO row (O1 decision D13): GET /api/slos/evaluate once per page load, only
 * when the plan is known to be Enterprise (as the SLO page does), never on the
 * poll or Refresh. A TIER_REQUIRED answer means "On Revenue Protection"; any
 * other failure is "Couldn't check" with Retry, never 0.
 */
export function useSloSummary(plan: PlanInfo): { slo: SloState; retry: () => void } {
  const [result, setResult] = useState<Result>({ state: 'idle' })
  const started = useRef(false)
  const mounted = useRef(true)
  const enterprise = plan.status === 'known' && plan.tier === 'enterprise'

  const fetchSlos = useCallback(() => {
    sloService
      .evaluateAll()
      .then((items) => {
        if (!mounted.current) return
        // PR-5a (FD-C): the outside-home SLO checks this load actually made, from each evaluation's read region.
        const outsideChecked = outsideHomeSloChecks(items.map((i) => i.evaluation))
        // PR-5b review L-4 (PR-5a board 0 row 12): the SLOs skipped by scope while OFF.
        const outsideNotChecked = outsideHomeSloSkips(items.map((i) => i.evaluation))
        setResult({
          state: 'ok',
          statuses: items.map((i) => i.evaluation.status),
          ...(outsideChecked ? { outsideChecked } : {}),
          ...(outsideNotChecked ? { outsideNotChecked } : {}),
        })
      })
      .catch((err) => {
        if (!mounted.current) return
        // D11 (A6): keep a billing hold's reason (details.reason), which was dropped before.
        const refused = tierRequiredOf(err)
        setResult(refused ? { state: 'plan_required', ...(refused.reason ? { holdReason: refused.reason } : {}) } : { state: 'error' })
      })
  }, [])

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  // The first load needs no loading state: 'idle' already reads as loading for Enterprise.
  useEffect(() => {
    if (!enterprise || started.current) return
    started.current = true
    fetchSlos()
  }, [enterprise, fetchSlos])

  const retry = useCallback(() => {
    setResult({ state: 'loading' })
    fetchSlos()
  }, [fetchSlos])

  return { slo: sloStateFor(plan, result), retry }
}
