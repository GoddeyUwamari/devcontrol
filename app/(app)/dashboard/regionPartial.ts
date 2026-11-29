/**
 * "Some regions partly checked" (PR A, design §1 and §8): when the header shows
 * the link, and the "What this scan covers" Resources sentence. Read from the
 * same GET /api/services/coverage response the Services page reads, with its
 * helpers (multiRegionOf, organisingLine, the no-view warning code); never a
 * state worked out here that the response does not state.
 *
 * Partial trigger:
 * - multi-region organization: regions_checked.partial, by_state.checked_with_warnings
 *   or scan.regions_zero_with_warnings above 0 (see regionsPartlyChecked);
 * - home region only: the home row's status is 'partial'.
 *
 * The sentence names Resource Explorer's missing default view only when the
 * scan recorded that code:
 * - multi-region: N = distinct regions in region_warnings with
 *   resource_explorer_no_view, M = multi_region.scan.regions_checked;
 * - home only: N = region_status rows whose last_error_code is that code,
 *   M = home_only_coverage.regions_checked.
 * When the warnings list is incomplete (region_warnings_complete false), the
 * code is unattributed (region_warnings_unattributed), or M is unknown, the
 * sentence has no numbers. A partial region with no no-view code at all gets
 * the first sentence only: its gap is something else, which the Services page
 * describes. Regions that were not checked at all are not "partly checked";
 * they keep the Services page's own wording (organisingLine).
 */
import type { ServicesCoverage } from '@/lib/services/aws-services.service'
import { DISCOVERY_WARNING_RESOURCE_EXPLORER_NO_VIEW } from '../services/coverage'
import { multiRegionOf, organisingLine, REGION_COVERAGE_HREF } from '../services/redesignModel'

export { REGION_COVERAGE_HREF }

export const SOME_REGIONS_PARTLY_CHECKED = 'Some regions partly checked'
export const REGIONS_PARTLY_CHECKED_LEAD = 'Some regions were partly checked.'
const RESOURCE_TYPES = 'so some resource types (such as ECS, VPC and DynamoDB) couldn\'t be listed there. Other checks still ran normally.'

export function noViewSentence(counts: { n: number; m: number } | null): string {
  const where = counts ? `in ${counts.n} of ${counts.m} ${counts.m === 1 ? 'region' : 'regions'}` : 'in some regions'
  return `${REGIONS_PARTLY_CHECKED_LEAD} Resource Explorer doesn't have a default view ${where}, ${RESOURCE_TYPES}`
}

/**
 * Whether the scan left some region partly checked (the header link and the Resources sentence).
 *
 * Multi-region: regions_checked.partial counts only last_scan_status 'partial'. A region whose
 * Resource Explorer has no default view is written 'ok' with error_code resource_explorer_no_view
 * (state checked_with_warnings, the Services page's "Partial"), so it is not in that count; it is
 * in by_state.checked_with_warnings and, when it found nothing, in scan.regions_zero_with_warnings
 * (the organising line's "N partly checked"). Any of the three above 0 is partly checked.
 */
export function regionsPartlyChecked(coverage: ServicesCoverage | undefined): boolean {
  if (!coverage) return false
  const mr = multiRegionOf(coverage)
  if (mr) {
    return (mr.regions_checked?.partial ?? 0) > 0
      || (mr.regions_checked?.by_state?.checked_with_warnings ?? 0) > 0
      || (mr.scan?.regions_zero_with_warnings ?? 0) > 0
  }
  return (coverage.region_status ?? []).some((r) => r.home && r.status === 'partial')
}

/**
 * The no-view counts: { n, m } when both are exact, 'unknown' when the code is
 * present but N or M cannot be stated exactly, null when the scan recorded no
 * no-view code.
 */
export function noViewCounts(coverage: ServicesCoverage): { n: number; m: number } | 'unknown' | null {
  const mr = multiRegionOf(coverage)
  if (mr) {
    const regions = new Set(mr.region_warnings.filter((w) => w.code === DISCOVERY_WARNING_RESOURCE_EXPLORER_NO_VIEW).map((w) => w.region))
    const unattributed = mr.region_warnings_unattributed.includes(DISCOVERY_WARNING_RESOURCE_EXPLORER_NO_VIEW)
    if (!mr.region_warnings_complete || unattributed) return 'unknown'
    if (regions.size === 0) return null
    const m = mr.scan?.regions_checked
    return typeof m === 'number' && m >= regions.size ? { n: regions.size, m } : 'unknown'
  }
  const n = (coverage.region_status ?? []).filter((r) => r.last_error_code === DISCOVERY_WARNING_RESOURCE_EXPLORER_NO_VIEW).length
  if (n === 0) return null
  const m = coverage.home_only_coverage?.regions_checked
  return typeof m === 'number' && m >= n ? { n, m } : 'unknown'
}

/** The partly-checked sentence for "What this scan covers", or null when no region was partly checked. */
export function regionPartialSentence(coverage: ServicesCoverage | undefined): string | null {
  if (!coverage || !regionsPartlyChecked(coverage)) return null
  const counts = noViewCounts(coverage)
  if (counts === null) return REGIONS_PARTLY_CHECKED_LEAD
  return noViewSentence(counts === 'unknown' ? null : counts)
}

/** The Resources row: the Services page's own organising line, then the partly-checked sentence when there is one. */
export function resourcesCoverageLines(coverage: ServicesCoverage | undefined): string[] {
  if (!coverage) return []
  const partial = regionPartialSentence(coverage)
  return [organisingLine(coverage).text, ...(partial ? [partial] : [])]
}
