/**
 * What the last scan proves about the home region's Resource Explorer search: the
 * only source that lists ECS, EKS, DynamoDB and Aurora (backend
 * resourceExplorer.service.ts GENERIC_CFN_TYPE_MAP; DynamoDB and Aurora are then
 * only enriched, never listed on their own). Pure: no requests, no React.
 *
 * Read from the GET /api/services/coverage answer, with the helpers Services,
 * the Dashboard, Infrastructure, Security and Connect AWS already use, so this
 * page and those pages agree:
 * - homeRegionWarnings (services/coverage.ts): the newest scan's codes, a
 *   Resource Explorer code counted only when it is the home region's
 *   (Nov 21 founder ruling, RR-M2);
 * - homeRegionCheck (services/servicesTruth.ts): the home region's last result
 *   in the Services card's words (Checked, Partly checked, couldn't check, not
 *   scanned yet).
 * With the multi-region flag off, a region with no Resource Explorer index or
 * default view still has an `ok` home row with no code; only the scan's
 * warnings say it, so both are read.
 *
 * Nothing absent is read as success: a missing coverage answer, scan or warnings
 * list is 'unknown', never 'complete'.
 */
import type { ServicesCoverage } from '@/lib/services/aws-services.service'
import { DISCOVERY_WARNING_TRUNCATED_INDEX } from '@/components/aws/discovery-warning-notice'
import {
  DISCOVERY_WARNING_RESOURCE_EXPLORER_DENIED,
  DISCOVERY_WARNING_RESOURCE_EXPLORER_FAILED,
  DISCOVERY_WARNING_RESOURCE_EXPLORER_NO_INDEX,
  DISCOVERY_WARNING_RESOURCE_EXPLORER_NO_VIEW,
  DISCOVERY_WARNING_RESOURCE_EXPLORER_THROTTLED,
  homeRegionWarnings,
} from '../../../services/coverage'
import { homeRegionCheck, multiRegionOf } from '../../../services/servicesTruth'
import type { PlanInfo, Source } from './observabilityTypes'

/**
 * The page's types that only the home region's Resource Explorer search lists. API Gateway is
 * listed the same way but is "Not measured yet" whatever discovery found, so it isn't here.
 */
export const RESOURCE_EXPLORER_TYPES: ReadonlySet<string> = new Set(['ecs', 'eks', 'dynamodb', 'aurora'])

/**
 * Why the search can't be counted as complete.
 * A known gap (the search didn't run, or ran only in part, in the home region):
 * - no_index, no_view, denied, throttled, failed: the scan's Resource Explorer code;
 * - truncated: its results were cut off;
 * - home_not_checked: the home region couldn't be checked or isn't scanned yet.
 * Not confirmed (nothing says the search was incomplete, but nothing proves it complete):
 * - not_finished: the newest scan didn't complete, or a listing was cut off;
 * - unknown: the coverage answer didn't load, or lacks what this needs.
 */
export type ExplorerGap = 'no_index' | 'no_view' | 'denied' | 'throttled' | 'failed' | 'truncated' | 'home_not_checked' | 'not_finished' | 'unknown'

export type ExplorerEvidence =
  | { state: 'loading' }
  | { state: 'complete' }
  | { state: 'incomplete'; gap: ExplorerGap }

/** The gaps that prove the search didn't run in full; the others only fail to prove it did. */
const KNOWN_GAPS: ReadonlySet<ExplorerGap> = new Set(['no_index', 'no_view', 'denied', 'throttled', 'failed', 'truncated', 'home_not_checked'])

export const isKnownGap = (e: ExplorerEvidence): boolean => e.state === 'incomplete' && KNOWN_GAPS.has(e.gap)

/** A scan's Resource Explorer code → its gap, most actionable first (a missing index or view is the customer's to fix). */
const CODE_GAPS: ReadonlyArray<[string, ExplorerGap]> = [
  [DISCOVERY_WARNING_RESOURCE_EXPLORER_NO_INDEX, 'no_index'],
  [DISCOVERY_WARNING_RESOURCE_EXPLORER_NO_VIEW, 'no_view'],
  [DISCOVERY_WARNING_RESOURCE_EXPLORER_DENIED, 'denied'],
  [DISCOVERY_WARNING_RESOURCE_EXPLORER_THROTTLED, 'throttled'],
  [DISCOVERY_WARNING_RESOURCE_EXPLORER_FAILED, 'failed'],
  [DISCOVERY_WARNING_TRUNCATED_INDEX, 'truncated'],
]

/**
 * The evidence, from the resources answer's inventory_capped (exactly false: the newest scan
 * completed and nothing was cut off; observability-observations.repository.ts
 * readInventoryCapped) and the coverage answer.
 */
export function resourceExplorerEvidence(inventoryCapped: boolean | null | undefined, coverage: Source<ServicesCoverage>): ExplorerEvidence {
  if (coverage.state === 'loading') return { state: 'loading' }
  const gap = (g: ExplorerGap): ExplorerEvidence => ({ state: 'incomplete', gap: g })
  if (coverage.state === 'error') return gap('unknown')
  const c = coverage.data
  const last = c.last_scan
  if (!last) return gap('not_finished')
  if (!Array.isArray(last.warnings)) return gap('unknown')
  if (last.status !== 'completed') return gap('not_finished')

  const mr = multiRegionOf(c)
  const codes = homeRegionWarnings(c, last.warnings)
  for (const [code, g] of CODE_GAPS) {
    if (!codes.includes(code)) continue
    // Flagged, homeRegionWarnings attributes only the Resource Explorer region codes; a cut-off index is the home
    // region's only when its own row says so (another region's is the not-confirmed case below: inventory_capped).
    if (code === DISCOVERY_WARNING_TRUNCATED_INDEX && mr && mr.regions.find((r) => r.home)?.error_code !== code) continue
    return gap(g)
  }

  const check = homeRegionCheck(c)
  if (check?.kind === 'couldnt' || check?.kind === 'not_scanned') return gap('home_not_checked')
  // Flagged, the home row is the only per-region record: without it nothing says the home region was checked.
  // Flag off with no region list, the scan itself is the home region's (the Services card reads it the same way).
  if (!check && mr) return gap('unknown')

  if (inventoryCapped !== false) return gap('not_finished')
  // A partly checked home region with no Resource Explorer code and nothing cut off: its gap is something this
  // page can't name, so the search isn't counted as complete.
  if (check?.kind === 'partial') return gap('unknown')
  return { state: 'complete' }
}

/**
 * Whether the plan's discovery lists these types: on Free it doesn't, so the search's state says nothing
 * about them (the rows say "Not included in your plan"). Until the plan is known, it might.
 */
export const explorerTypesInPlan = (plan: PlanInfo): boolean => !(plan.status === 'known' && plan.tier === 'free')
