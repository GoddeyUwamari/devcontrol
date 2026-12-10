/**
 * Multi-region default-on PR-1: the founder-approved copy (C-1 to C-9) for a workspace whose
 * multi-region discovery is off (its own setting, or the platform switch) while it still lists
 * resources an earlier scan found outside its home region.
 *
 * Shown ONLY when GET /api/services/coverage has no multi_region key and has earlier_regions
 * (Billing: usage.awsResources.notCountedFromEarlierScans, set under the same condition), or
 * (founder FD-2) has multi_region_setting { stored: true, effective: false }: a workspace whose own
 * setting is on while multi-region is off, even with no resources from an earlier scan (then the
 * note is C-1 with only C-2's S3 sentence). Every other workspace keeps today's strings byte-identical.
 *
 * C-2 says "checked", not "listed": S3 buckets are listed account-wide and each bucket's
 * security checks run in its own region on every scan, whatever the setting
 * (backend/src/services/awsResourceDiscovery.ts:1772-1780, :1971-1974, :1997-2013; the
 * multi-region gates are :1709, :1755, :1808, :1872 and :1952 only).
 */
import type { ServicesCoverage } from '@/lib/services/aws-services.service'

/** C-2, sentence by sentence: the earlier-scan sentences, then the S3 sentence (FD-2 shows the S3 one alone). */
const C2_EARLIER = "Resources in your other regions are from an earlier scan. They stay listed but aren't updated, and they don't count toward your plan's resource limit."
const C2_S3 = 'S3 buckets are still checked in every region.'

export const EARLIER_SCAN_COPY = {
  /** C-1 */
  noteTitle: 'Resource discovery is limited to your home region right now.',
  /** C-2 */
  noteBody: `${C2_EARLIER} ${C2_S3}`,
  /** C-2's last sentence alone (FD-2: no resources from an earlier scan are listed, so only this one is true). */
  noteBodyS3Only: C2_S3,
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

/**
 * Founder FD-2: the workspace's STORED multi-region setting is on and the EFFECTIVE one is off, as
 * the server's resolver says (coverage.multi_region_setting, present only in that state). Never
 * inferred from region rows or copy.
 */
export function isStoredOnEffectiveOff(c: Pick<ServicesCoverage, 'multi_region' | 'multi_region_setting'> | null | undefined): boolean {
  return !!c && !c.multi_region && c.multi_region_setting?.stored === true && c.multi_region_setting.effective === false
}

/**
 * Whether the OFF presentation applies (C-1 title, "Not scanned now" region rows, no "until
 * multi-region scanning reaches your account"): resources from an earlier scan are listed, or
 * (FD-2) the stored setting is on while the effective setting is off, with or without them.
 */
export function showsOffPresentation(c: Pick<ServicesCoverage, 'multi_region' | 'earlier_regions' | 'multi_region_setting'> | null | undefined): boolean {
  return showsEarlierScanCopy(c) || isStoredOnEffectiveOff(c)
}

/**
 * The OFF note's body: C-2 whole while resources from an earlier scan are listed; otherwise (FD-2
 * with none listed) only C-2's S3 sentence, the one that is true then.
 */
export function offNoteBody(c: Pick<ServicesCoverage, 'multi_region' | 'earlier_regions'> | null | undefined): string {
  return showsEarlierScanCopy(c) ? EARLIER_SCAN_COPY.noteBody : EARLIER_SCAN_COPY.noteBodyS3Only
}
