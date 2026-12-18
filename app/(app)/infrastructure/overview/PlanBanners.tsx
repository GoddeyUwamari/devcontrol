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
 *
 * D11 (locked mock r2.1 InfraHeld): while held, no "Upgrade plan" or "See plans"; "Update billing" once per
 * view for an owner/admin with a Stripe subscription; the Starter banner becomes the hold line (k > 0) or
 * is hidden. The legacy page draws the same with its own classes.
 */
export function PlanBanners({ limitReached, isFree, isStarter, isPro, held = false, retainedNotOnPlan = false, heldRows = null, updateBilling = null }: {
  limitReached: boolean; isFree: boolean; isStarter: boolean; isPro: boolean
  /** A billing hold (organization.entitlementHold, or the 402's own hold reason): the prompt says on-demand scans are paused, never "upgrade". */
  held?: boolean
  /** Rows of types the current plan doesn't include are listed (Billing notCountedNotOnPlan > 0; G-7). */
  retainedNotOnPlan?: boolean
  /** D11 (Q5, M-8): while held, the rows the hold keeps out (Billing notCountedBillingHold); null when unread or unreadable. */
  heldRows?: number | null
  /** D11 (mock canUpdate): "Update billing" for an owner/admin with a Stripe subscription; null for everyone else. Shown once per view. */
  updateBilling?: { onClick: () => void; busy: boolean } | null
}) {
  const updateBillingButton = (className: string) => updateBilling && (
    <button type="button" data-action="open-customer-portal" onClick={updateBilling.onClick} disabled={updateBilling.busy} className={className}>
      {PLAN_COUNT_COPY.updateBilling}
    </button>
  )
  return (
    <>
      {limitReached && (
        <div data-testid="infra-limit-prompt" className="flex items-center justify-between gap-4 rounded-xl border border-amber-400 bg-amber-50 px-4 py-3">
          <div className="flex items-center gap-2">
            <span className="text-lg">⚠️</span>
            <span className="text-ui font-medium text-amber-800">{held ? PLAN_COUNT_COPY.infraOverLimitHold : PLAN_COUNT_COPY.infraOverLimit}</span>
          </div>
          {/* D11 (Q4, mock InfraHeld): while held, Update billing for the owner, nothing for anyone else; never "Upgrade plan". */}
          {held ? updateBillingButton('shrink-0 whitespace-nowrap rounded-md bg-amber-600 px-4 py-1 text-meta font-semibold text-white') : (
            <a href="/settings/billing/upgrade" className="shrink-0 whitespace-nowrap rounded-md bg-amber-600 px-4 py-1 text-meta font-semibold text-white no-underline">
              Upgrade plan
            </a>
          )}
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
      {/* D11 (Q5, M-8, mock InfraHeld): while held, the Starter banner is the locked hold line when rows are held
          (its Update billing only when the amber prompt isn't shown), otherwise hidden. */}
      {isStarter && !isPro && held && (heldRows ?? 0) > 0 && (
        <div data-testid="infra-hold-line" className="flex items-center justify-between rounded-xl border border-blue-200 bg-blue-50 px-4 py-3">
          <p className="text-ui font-medium text-blue-800">
            {PLAN_COUNT_COPY.holdLine(heldRows ?? 0)}
            {!limitReached && updateBilling && <>{' '}{updateBillingButton('whitespace-nowrap font-medium text-violet-700 underline')}</>}
          </p>
        </div>
      )}
      {isStarter && !isPro && !held && (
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
