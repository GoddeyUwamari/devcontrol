/**
 * Multi-region PR-5b: the SLO card's region and outcome sentences (locked mock board 4, founder rulings at lock).
 * Pure: no React, no requests. The SLO page and Operational Health's SLO row read the same rules from here.
 */
import type { SloEvaluationResult, SloEvaluationStatus, SloResourceType } from '@/lib/services/slo.service'

/**
 * The statuses of an SLO whose resource was actually read (never skipped, failed, ambiguous, "not found" or "not
 * connected"). Operational Health counts the checks outside the home region from these (PR-5a FD-C); the SLO card
 * shows its outside-home disclosure on these only.
 */
export const SLO_READ_STATUSES: ReadonlySet<SloEvaluationStatus | string> = new Set(['healthy', 'breached', 'insufficient_data'])

/** Locked (board 4, F4): a required CloudWatch query of the SLO failed. */
export const SLO_CHECK_FAILED_TEXT = "A CloudWatch request for this resource failed, so there's no result for this window."

/** Locked (board 4, FD-C): an SLO read outside the home region while multi-region is ON. */
export function sloCheckedOutsideHomeText(region: string, home: string): string {
  return `In ${region}, outside your home region, ${home}. Checked because you set up this SLO.`
}

/** Locked (board 4, FD-3): an SLO skipped while multi-region is OFF. */
export function sloNotCheckedText(region: string, home: string): string {
  return `In ${region}, outside your home region, ${home}. Not checked right now.`
}

/**
 * The outside-home disclosure for a card whose resource was read in another region (a read status, and the backend's
 * resourceRegion differs from its homeRegion); null otherwise.
 */
export function sloOutsideHomeDisclosure(evaluation: Pick<SloEvaluationResult, 'status' | 'resourceRegion' | 'homeRegion'>): string | null {
  const { resourceRegion, homeRegion } = evaluation
  if (!SLO_READ_STATUSES.has(evaluation.status)) return null
  if (typeof resourceRegion !== 'string' || resourceRegion === '' || typeof homeRegion !== 'string' || homeRegion === '' || resourceRegion === homeRegion) return null
  return sloCheckedOutsideHomeText(resourceRegion, homeRegion)
}

/**
 * The not-checked card's sentence, from the backend's resourceRegion / homeRegion (null when either is missing:
 * the badge alone says "Not checked").
 */
export function sloNotCheckedSentence(evaluation: Pick<SloEvaluationResult, 'resourceRegion' | 'homeRegion'>): string | null {
  const { resourceRegion, homeRegion } = evaluation
  if (typeof resourceRegion !== 'string' || resourceRegion === '' || typeof homeRegion !== 'string' || homeRegion === '') return null
  return sloNotCheckedText(resourceRegion, homeRegion)
}

/**
 * What one resource of an SLO's type is called in the ambiguous sentence. Locked: "Lambda function" (board 4).
 * The load balancer and EC2 forms follow the same template (review L-5: not mocked; flagged in the build report).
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
