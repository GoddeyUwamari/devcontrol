/**
 * The All resources list (Phase 1, PR S1-D): its filters, the GET /api/services
 * request they make (S1-A's opt-in params), and the titles of its empty
 * states. Pure, so every filter → query rule is tested without rendering.
 */
import { EARLIER_SCAN_COPY } from '@/lib/multi-region/earlier-scan-copy'
import { PLAN_COUNT_COPY } from '@/lib/plan/plan-count-copy'
import type { AWSService, AWSServicesPage, AWSServicesPageRequest, AWSServicesStats } from '@/lib/services/aws-services.service'
import { TYPE_DISPLAY } from './resourceTypes'
import { REDESIGN_COPY } from './redesignModel'

/** Rows per page. The server caps a page at 100. */
export const ALL_RESOURCES_PAGE_SIZE = 50

/** The API rejects a tag search longer than this (MAX_TAG_SEARCH_LENGTH). */
export const MAX_SEARCH_LENGTH = 200

export type ShowFilter = 'all' | 'needs_attention' | 'unowned' | 'unknown'

export interface AllResourcesFilters {
  /** The committed (debounced) search. */
  search: string
  type: string
  /** 'all' or an aws_resources.region value from /stats. */
  region: string
  /** 'all' | 'production' | 'staging' | 'untagged' */
  env: string
  /** '' = every team ("Everyone"): never sent. */
  team: string
  show: ShowFilter
}

export const DEFAULT_FILTERS: AllResourcesFilters = { search: '', type: 'all', region: 'all', env: 'all', team: '', show: 'all' }

/**
 * The list request for one page. Always the attention order (Q20). The
 * search also matches tags; "Untagged" leaves out resources whose tags could
 * not be read (Q22); "Everyone" sends no team (an empty ?team is a 400).
 */
export function allResourcesRequest(filters: AllResourcesFilters, page: number): AWSServicesPageRequest {
  const request: AWSServicesPageRequest = { sort: 'attention', page, limit: ALL_RESOURCES_PAGE_SIZE }
  const search = filters.search.trim()
  if (search) { request.search = search; request.search_tags = true }
  if (filters.type !== 'all') request.type = filters.type
  if (filters.region !== 'all') request.region = filters.region
  if (filters.env !== 'all') {
    request.env = filters.env
    if (filters.env === 'untagged') request.tags_known = true
  }
  if (filters.team.trim()) request.team = filters.team.trim()
  if (filters.show === 'needs_attention') request.needs_attention = true
  if (filters.show === 'unowned' || filters.show === 'unknown') request.ownership = filters.show
  return request
}

export function hasActiveFilter(filters: AllResourcesFilters): boolean {
  return filters.search.trim() !== '' || filters.type !== 'all' || filters.region !== 'all'
    || filters.env !== 'all' || filters.team.trim() !== '' || filters.show !== 'all'
}

/**
 * Whether the list's counts cover less than the whole inventory. The counts
 * ignore needs_attention (they split the set by it), so Show = Needs attention
 * alone does not narrow them.
 */
export function countsAreNarrowed(filters: AllResourcesFilters): boolean {
  return hasActiveFilter({ ...filters, show: filters.show === 'needs_attention' ? 'all' : filters.show })
}

/** The "no flagged issues" count is hidden in the needs-only view: every listed row is flagged. */
export function showsNoFlaggedLine(filters: AllResourcesFilters): boolean {
  return filters.show !== 'needs_attention'
}

/** Show = Needs attention with nothing else set: an empty result is good news (E30). */
export function isPositiveEmpty(filters: AllResourcesFilters): boolean {
  return filters.show === 'needs_attention' && !hasActiveFilter({ ...filters, show: 'all' })
}

/** The filter-miss title (E31 pattern; the new filters' titles per Q13). */
export function filterMissTitle(filters: AllResourcesFilters): string {
  const search = filters.search.trim()
  if (filters.show === 'needs_attention') return 'No resources that need attention match these filters'
  if (filters.show === 'unowned') return 'No unowned resources match these filters'
  if (filters.show === 'unknown') return 'No resources with unknown owner match these filters'
  if (filters.type !== 'all') return `No ${TYPE_DISPLAY[filters.type] ?? filters.type} resources found`
  if (filters.region !== 'all') return `No resources in ${filters.region}`
  if (filters.team.trim()) return `No resources owned by ${filters.team.trim()}`
  if (search) return `No resources match "${search}"`
  if (filters.env !== 'all') return `No ${filters.env} resources found`
  return 'No resources match these filters'
}

/**
 * The Region filter's option text: the stored region and how many resources are there.
 * `formerHome` (PR 3c, redesign, flag off only): the former home region, HR-S17.
 */
export function regionOptionLabel(region: string, count: number, homeRegion: string | null, formerHome: string | null = null, earlier: readonly string[] = []): string {
  // Default-on PR-1 (C-8): a region an earlier scan reached, not scanned now (never the former home).
  if (region !== homeRegion && region !== formerHome && earlier.includes(region)) return EARLIER_SCAN_COPY.regionOption(region, count)
  const what = region === 'global' ? 'global, CloudFront' : region === homeRegion ? `${region}, home` : region === formerHome ? `${region}, no longer scanned` : region
  return `${what} (${count})`
}

/**
 * The All resources header's count.
 * - With a filter active (founder FD-3): the rows the table lists, pagination.total of the same
 *   request, and how many of them are from an earlier scan (the server's counts.from_earlier_scan,
 *   over that same set; 0 when absent): "{n} resources matching current filters · {k} from an
 *   earlier scan", the k part only when k > 0.
 * - Unfiltered, while rows from an earlier scan of regions not scanned now are listed (coverage
 *   earlier_regions; default-on PR-1, D5): the server's counts, which leave them out; the pager
 *   keeps the listed total.
 * - Multi-region PR-6 (D6 (b), FD-2, L-4, FD-R2): rows kept from an earlier plan (not_on_plan) or held
 *   by a billing hold (billing_hold) are handled the same way: unfiltered, while the server reports
 *   them (counts.not_on_plan / counts.billing_hold present), the header shows the counted rows; with
 *   a filter, the listed rows and the held / not-on-plan parts (0 when absent).
 * - Otherwise the listed total, exactly as before.
 */
export function listHeaderCount(page: AWSServicesPage | null, filters: AllResourcesFilters, earlierScan: boolean): { total: number; fromEarlierScan: number } | undefined {
  if (!page) return undefined
  if (hasActiveFilter(filters)) return { total: page.pagination.total, fromEarlierScan: page.counts.from_earlier_scan ?? 0 }
  if (!earlierScan && !hasPlanMarks(page)) return { total: page.pagination.total, fromEarlierScan: 0 }
  return { total: page.counts.needs_attention + page.counts.no_flagged_issues, fromEarlierScan: 0 }
}

/** The filtered header's held and not-on-plan parts, from the same answer (0 when the key is absent). Filtered headers only. */
export function planHeaderParts(page: AWSServicesPage | null | undefined): { billingHold: number; notOnPlan: number } {
  return { billingHold: page?.counts.billing_hold ?? 0, notOnPlan: page?.counts.not_on_plan ?? 0 }
}

/** PR-6a (Q6): the server reports rows a billing hold keeps out or that are not on the plan (the key is present while any exist). */
export function hasPlanMarks(page: AWSServicesPage | null | undefined): boolean {
  return !!page && (page.counts.not_on_plan !== undefined || page.counts.billing_hold !== undefined)
}

/**
 * The filtered header's suffixes after "{n} resources matching current filters", in the D9 order
 * (founder Q5): from an earlier scan, then held, then not on the plan; each only when k > 0.
 */
export function filteredHeaderSuffix(header: { fromEarlierScan: number; billingHold: number; notOnPlan: number }): string {
  return fromEarlierScanSuffix(header.fromEarlierScan)
    + (header.billingHold > 0 ? PLAN_COUNT_COPY.filteredHold(header.billingHold) : '')
    + (header.notOnPlan > 0 ? PLAN_COUNT_COPY.filteredNotOnPlan(header.notOnPlan) : '')
}

/**
 * The lines under the All resources header (unfiltered only; MK-3, MK-4): how many listed rows are held
 * by a billing hold and how many are not on the plan (0 = no line). Hold first, D9 (founder Q5).
 */
export function planListLines(page: AWSServicesPage | null, filters: AllResourcesFilters): { billingHold: number; notOnPlan: number } {
  if (!page || hasActiveFilter(filters)) return { billingHold: 0, notOnPlan: 0 }
  return { billingHold: page.counts.billing_hold ?? 0, notOnPlan: page.counts.not_on_plan ?? 0 }
}

/**
 * Every LISTED resource of the organization, unfiltered (founder Q2, L-3, FD-B): the sum of /stats'
 * regions facet, which the server computes over every listed row (rows from an earlier scan, kept from
 * an earlier plan and held by a billing hold included; services.routes.ts), unlike /stats' total,
 * which is the counted total. For "anything listed?" decisions only, never shown as a number.
 * Falls back to total when the facet is absent (a response from before it existed).
 */
export function listedResourcesOf(stats: Pick<AWSServicesStats, 'total' | 'regions'> | null | undefined): number | undefined {
  if (!stats) return undefined
  if (Array.isArray(stats.regions)) return stats.regions.reduce((sum, r) => sum + (Number.isFinite(r.count) ? r.count : 0), 0)
  return typeof stats.total === 'number' ? stats.total : undefined
}

/** FD-3 / FD-1: " · {k} from an earlier scan" after a count of listed rows, or '' when k is 0. */
export function fromEarlierScanSuffix(k: number): string {
  return k > 0 ? ` · ${k.toLocaleString('en-US')} ${REDESIGN_COPY.fromEarlier}` : ''
}

const SEVERITY_RANK: Record<string, number> = { critical: 0, high: 1, medium: 2, low: 3 }

/**
 * Demo mode: one page of the placeholder fixture with the filters applied the
 * way the API applies them, so the demo never makes a request.
 */
export function demoAllResourcesPage(rows: AWSService[], filters: AllResourcesFilters, page: number): AWSServicesPage {
  const search = filters.search.trim().toLowerCase()
  const team = filters.team.trim().toLowerCase()
  const env = filters.env.toLowerCase()
  const matching = rows.filter((r) => {
    if (filters.type !== 'all' && r.type !== filters.type) return false
    if (filters.region !== 'all' && r.aws_region !== filters.region) return false
    if (env === 'untagged' ? (r.environment !== null || r.ownership === 'unknown') : env !== 'all' && r.environment?.toLowerCase() !== env) return false
    if (team && (r.ownership === 'unknown' || r.team?.toLowerCase() !== team)) return false
    if ((filters.show === 'unowned' || filters.show === 'unknown') && r.ownership !== filters.show) return false
    if (search && !r.name.toLowerCase().includes(search) && !r.id.toLowerCase().includes(search)) return false
    return true
  })
  const needs = matching.filter((r) => r.needs_attention)
  const selected = (filters.show === 'needs_attention' ? needs : matching).slice().sort((a, b) => {
    const ra = a.needs_attention ? SEVERITY_RANK[a.priority_severity ?? 'low'] : 4
    const rb = b.needs_attention ? SEVERITY_RANK[b.priority_severity ?? 'low'] : 4
    return ra - rb || a.name.localeCompare(b.name, 'en') || (a.id < b.id ? -1 : 1)
  })
  const limit = ALL_RESOURCES_PAGE_SIZE
  const total = selected.length
  return {
    services: selected.slice((page - 1) * limit, page * limit),
    pagination: { page, limit, total, total_pages: Math.ceil(total / limit), has_more: page * limit < total },
    counts: { needs_attention: needs.length, no_flagged_issues: matching.length - needs.length },
  }
}
