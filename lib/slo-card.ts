/**
 * Multi-region PR-5b: the SLO card's region and outcome sentences (locked mock board 4, founder rulings at lock).
 * Pure: no React, no requests. The SLO page and Operational Health's SLO row read the same rules from here.
 */
import type { SloEvaluationResult, SloEvaluationStatus, SloResourceType } from '@/lib/services/slo.service'
import { ROW_REASON, ROW_STATUS } from '@/app/(app)/admin/monitoring/operational-health/operationalHealthCopy'

/**
 * The statuses of an SLO whose resource was actually read (never skipped, failed, ambiguous, "not found" or "not
 * connected"). Operational Health counts the checks outside the home region from these (PR-5a FD-C); the SLO card
 * shows its outside-home disclosure on these only.
 */
export const SLO_READ_STATUSES: ReadonlySet<SloEvaluationStatus | string> = new Set(['healthy', 'breached', 'insufficient_data'])

/** Locked (board 4, F4): a required CloudWatch query of the SLO failed. */
export const SLO_CHECK_FAILED_TEXT = "A CloudWatch request for this resource failed, so there's no result for this window."

/** The region line the locked board-4 sentences start with: "In {r}, outside your home region, {home}." */
export function sloOutsideHomeRegionLine(region: string, home: string): string {
  return `In ${region}, outside your home region, ${home}.`
}

/** Locked (board 4, FD-C): an SLO read outside the home region while multi-region is ON. */
export function sloCheckedOutsideHomeText(region: string, home: string): string {
  return `${sloOutsideHomeRegionLine(region, home)} Checked because you set up this SLO.`
}

/** Locked (board 4, FD-3): an SLO skipped while multi-region is OFF. */
export function sloNotCheckedText(region: string, home: string): string {
  return `${sloOutsideHomeRegionLine(region, home)} Not checked right now.`
}

/**
 * PR-5b review L-8 (founder, Dec 11): the card of an SLO whose resource has no recorded region (no read, ON and
 * OFF). PR-5a's locked text, from Operational Health's own strings: "Not checked · Region not recorded" (U+00B7).
 */
export const SLO_REGION_NOT_RECORDED_TEXT = `${ROW_STATUS.not_checked} · ${ROW_REASON.regionNotRecorded}`

/**
 * The outside-home disclosure for a card whose resource was read in another region (the backend's resourceRegion
 * differs from its homeRegion); null otherwise. A read status gets the full locked sentence. PR-5b review L-5
 * (founder, Dec 11, option a): a check_failed card whose read was attempted outside the home region gets the region
 * line ONLY, never "Checked because you set up this SLO.".
 */
export function sloOutsideHomeDisclosure(evaluation: Pick<SloEvaluationResult, 'status' | 'resourceRegion' | 'homeRegion'>): string | null {
  const { resourceRegion, homeRegion } = evaluation
  const failed = evaluation.status === 'check_failed'
  if (!failed && !SLO_READ_STATUSES.has(evaluation.status)) return null
  if (typeof resourceRegion !== 'string' || resourceRegion === '' || typeof homeRegion !== 'string' || homeRegion === '' || resourceRegion === homeRegion) return null
  return failed ? sloOutsideHomeRegionLine(resourceRegion, homeRegion) : sloCheckedOutsideHomeText(resourceRegion, homeRegion)
}

/**
 * The OFF not-checked card's sentence, from the backend's resourceRegion / homeRegion (null when either is missing:
 * the badge alone says "Not checked").
 */
export function sloNotCheckedSentence(evaluation: Pick<SloEvaluationResult, 'resourceRegion' | 'homeRegion'>): string | null {
  const { resourceRegion, homeRegion } = evaluation
  if (typeof resourceRegion !== 'string' || resourceRegion === '' || typeof homeRegion !== 'string' || homeRegion === '') return null
  return sloNotCheckedText(resourceRegion, homeRegion)
}

/**
 * The not-checked card's sentence for either not-checked status (null for every other status): OFF outside home
 * (sloNotCheckedSentence) or no recorded region (SLO_REGION_NOT_RECORDED_TEXT).
 */
export function sloNotCheckedCardText(evaluation: Pick<SloEvaluationResult, 'status' | 'resourceRegion' | 'homeRegion'>): string | null {
  if (evaluation.status === 'not_checked_outside_region') return sloNotCheckedSentence(evaluation)
  if (evaluation.status === 'not_checked_region_not_recorded') return SLO_REGION_NOT_RECORDED_TEXT
  return null
}

/**
 * What one resource of an SLO's type is called in the ambiguous sentence, in the one locked structure (board 4).
 * Locked: "Lambda function". Founder rulings Dec 11: "load balancer" (Decision 2) and "EC2 instance" (review L-3).
 */
const AMBIGUOUS_NOUN: Record<SloResourceType, string> = {
  lambda: 'Lambda function',
  'load-balancer': 'load balancer',
  ec2: 'EC2 instance',
}

/** "a", "a and b", "a, b and c". */
function listed(items: readonly string[]): string {
  if (items.length <= 1) return items.join('')
  return `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`
}

/**
 * Locked (board 4, FD-B): "More than one Lambda function named worker was found, in us-east-1 and eu-west-1. DevControl
 * didn't pick one, so this SLO wasn't checked." The regions are the backend's (each once, home region first); with
 * none recorded the sentence names none. Never an account claim.
 */
export function sloAmbiguousSentence(resourceType: SloResourceType, resourceId: string, regions: readonly string[] | undefined): string {
  const where = regions && regions.length > 0 ? `, in ${listed(regions)}` : ''
  return `More than one ${AMBIGUOUS_NOUN[resourceType] ?? 'resource'} named ${resourceId} was found${where}. DevControl didn't pick one, so this SLO wasn't checked.`
}
