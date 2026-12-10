/**
 * Multi-region default-on PR-1: the founder-approved copy (C-1 to C-9) for a workspace whose
 * multi-region discovery is off (its own setting, or the platform switch) while it still lists
 * resources an earlier scan found outside its home region.
 *
 * Shown ONLY when GET /api/services/coverage has no multi_region key and has earlier_regions
 * (Billing: usage.awsResources.notCountedFromEarlierScans, set under the same condition).
 * Every other workspace keeps today's strings byte-identical.
 *
 * C-2 says "checked", not "listed": S3 buckets are listed account-wide and each bucket's
 * security checks run in its own region on every scan, whatever the setting
 * (backend/src/services/awsResourceDiscovery.ts:1772-1780, :1971-1974, :1997-2013; the
 * multi-region gates are :1709, :1755, :1808, :1872 and :1952 only).
 */
import type { ServicesCoverage } from '@/lib/services/aws-services.service'

export const EARLIER_SCAN_COPY = {
  /** C-1 */
  noteTitle: 'Resource discovery is limited to your home region right now.',
  /** C-2 */
  noteBody: "Resources in your other regions are from an earlier scan. They stay listed but aren't updated, and they don't count toward your plan's resource limit. S3 buckets are still checked in every region.",
  /** C-3 */
  rowStatus: 'Not scanned now',
  /** C-4 */
  rowDetails: "Not scanned now. Resources here, other than S3 buckets, are from an earlier scan and aren't counted on this page or toward your plan's resource limit.",
  /** C-6, as the legend shows it: "<label>: <text>". */
  legend: { label: 'Not scanned now', text: 'resources listed here are from an earlier scan' },
  /** C-7 */
  groupDetail: "These regions aren't scanned right now. Resources found there by an earlier scan, other than S3 buckets, stay listed but aren't counted on this page or toward your plan's resource limit.",
  /** C-8 */
  regionOption: (region: string, n: number) => `${region} (${n}) · from an earlier scan`,
  /** C-9 */
  billingLine: "Resources from earlier scans of regions that aren't scanned now aren't counted.",
} as const

/** The earlier-scan regions, only in the state the copy is for (no multi_region key); [] otherwise. */
export function earlierRegionsOf(c: Pick<ServicesCoverage, 'multi_region' | 'earlier_regions'> | null | undefined) {
  if (!c || c.multi_region || !Array.isArray(c.earlier_regions)) return []
  return c.earlier_regions
}

/** Whether the earlier-scan copy applies to this coverage answer. */
export function showsEarlierScanCopy(c: Pick<ServicesCoverage, 'multi_region' | 'earlier_regions'> | null | undefined): boolean {
  return earlierRegionsOf(c).length > 0
}
