'use client'

import Link from 'next/link'
import { PLAN_COUNT_COPY } from '@/lib/plan/plan-count-copy'

/**
 * The legacy page's resource-limit prompt and plan banners (§17.5), in the
 * legacy order, with the legacy text, links and tones (type on the app roles). The legacy JSX is
 * inline in page.tsx, which flag-off forbids refactoring, so the text is
 * repeated here; test PB-1 fails if the two drift.
 *
 * Multi-region PR-6: the limit prompt has a held and a not-held sentence on both pages (R21-M1, FD-R3,
 * R22-N1; `held` = usePlan().billingHold). The Free banner's retained-types sentence is V2 only: the
 * legacy page filters those types out of its list, so its banner stays as before (PB-1 Free).
 */
export function PlanBanners({ limitReached, isFree, isStarter, isPro, held = false, retainedNotOnPlan = false }: {
  limitReached: boolean; isFree: boolean; isStarter: boolean; isPro: boolean
  /** A billing hold (organization.entitlementHold): the prompt says on-demand scans are paused, never "upgrade". */
  held?: boolean
  /** Rows of types the current plan doesn't include are listed (Billing notCountedNotOnPlan > 0; G-7). */
  retainedNotOnPlan?: boolean
}) {
  return (
    <>
      {limitReached && (
        <div data-testid="infra-limit-prompt" className="flex items-center justify-between gap-4 rounded-xl border border-amber-400 bg-amber-50 px-4 py-3">
          <div className="flex items-center gap-2">
            <span className="text-lg">⚠️</span>
            <span className="text-ui font-medium text-amber-800">{held ? PLAN_COUNT_COPY.infraOverLimitHold : PLAN_COUNT_COPY.infraOverLimit}</span>
          </div>
          <a href="/settings/billing/upgrade" className="shrink-0 whitespace-nowrap rounded-md bg-amber-600 px-4 py-1 text-meta font-semibold text-white no-underline">
            Upgrade plan
          </a>
        </div>
      )}
      {isFree && (
        <div data-testid="infra-free-banner" className="flex items-center justify-between rounded-xl border border-violet-200 bg-violet-50 px-4 py-3">
          <p className="text-ui font-medium text-violet-800">
            Visibility shows EC2, EBS, RDS and S3.{retainedNotOnPlan && ` ${PLAN_COUNT_COPY.freeBannerRetained}`}
            <span className="ml-1 font-normal text-ink-muted">Cost Control adds 12 more types (16 in total).</span>
          </p>
          <Link href="/settings/billing/upgrade" className="ml-4 shrink-0 rounded-lg bg-violet-700 px-4 py-1 text-label text-white no-underline">
            Upgrade →
          </Link>
        </div>
      )}
      {isStarter && !isPro && (
        <div data-testid="infra-starter-banner" className="flex items-center justify-between rounded-xl border border-blue-200 bg-blue-50 px-4 py-3">
          <p className="text-ui font-medium text-blue-800">
            Cost Control shows all 16 supported resource types.
          </p>
          <Link href="/settings/billing/upgrade" className="ml-4 shrink-0 rounded-lg bg-blue-600 px-4 py-1 text-label text-white no-underline">
            See plans
          </Link>
        </div>
      )}
    </>
  )
}
