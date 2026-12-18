'use client'

import Link from 'next/link'
import { CAN_START_EVALUATION, EVALUATION_COPY, SEE_PLANS, START_PROBLEM_TEXT, type StartProblem } from '@/lib/compliance/evaluation'
import { SECURITY_COPY, type FrameworksView } from './securityModel'
import { PAGE_COPY, PAGE_HREF } from './securityCopy'
import { enterpriseHoldNotice } from '@/lib/plan/billing-hold-copy'
import { canManageBillingRole, type TierRequiredReason } from '@/lib/plan/tier-required'

const LINK = 'inline-flex min-h-11 w-fit items-center text-ui font-semibold text-ink-accent hover:underline'
const ACTION = 'inline-flex min-h-11 w-fit items-center rounded-lg border border-slate-200 bg-white px-3 text-ui font-semibold text-ink-accent hover:bg-slate-50 disabled:cursor-not-allowed disabled:border-slate-200 disabled:bg-slate-100 disabled:text-ink-muted'

/** The server's member floor on POST /:id/scan (requireMember), shared with the Compliance page. */
export { CAN_START_EVALUATION }

/**
 * Each framework's state (M5). Out of date and not found show "Re-evaluate now", Failed "Try again", Never evaluated
 * "Evaluate now" (F2c); F3 starts the evaluation in place. A role not read yet fails closed (disabled, no reason);
 * a viewer sees "Viewers can't start an evaluation". A start that didn't happen keeps the state and says why.
 */
export function Frameworks({ view, role, starting, problems, holdReasons = {}, planHoldReason, cardHoldReason, onStart }: {
  view: FrameworksView
  role: string | null
  starting: ReadonlySet<string>
  problems: Readonly<Record<string, StartProblem>>
  /** D11 (A5): a 402 start's billing-hold reason, by framework. */
  holdReasons?: Readonly<Record<string, TierRequiredReason>>
  /** D11 (A5): usePlan().holdReasonFor('enterprise'), for a 402 that carried no reason. */
  planHoldReason?: TierRequiredReason
  /** D11 (M-1): the frameworks read's 402 billing-hold reason, else the plan's: the plan card says billing. */
  cardHoldReason?: TierRequiredReason
  onStart: (frameworkId: string) => void
}) {
  const canStart = role !== null && CAN_START_EVALUATION.includes(role)
  const roleReason = role !== null && !canStart ? EVALUATION_COPY.viewerCantStart : null
  // D11 (M-1; the Compliance card's held treatment, locked mock A5Card): a plan card refused by a billing hold shows
  // the billing sentence, then "Go to billing" for an owner/admin or "Ask an organization owner or admin…"; never See plans.
  const heldCard = view.status === 'plan' && cardHoldReason ? enterpriseHoldNotice(cardHoldReason, canManageBillingRole(role)) : null
  return (
    <section aria-labelledby="security-frameworks-heading" aria-busy={view.status === 'loading' || undefined} className="flex flex-col gap-3 rounded-xl border border-slate-200 bg-white p-4 sm:p-6">
      <div className="flex items-center justify-between gap-3">
        <h2 id="security-frameworks-heading" className="m-0 text-section text-ink">{PAGE_COPY.frameworksHeading}</h2>
        <Link href={PAGE_HREF.frameworks} className={LINK}>{PAGE_COPY.manage}</Link>
      </div>
      {heldCard ? (<>
        <p className="m-0 text-body text-ink-body">{heldCard.text}</p>
        {heldCard.link ? <Link href={heldCard.link.href} className={LINK}>{heldCard.link.label}</Link> : <p className="m-0 text-body text-ink-body">{heldCard.note}</p>}
      </>) : (<>
        {view.note && <p className="m-0 text-body text-ink-body">{view.note}</p>}
        {view.action && <Link href={view.action.href} className={LINK}>{view.action.label}</Link>}
      </>)}
      {view.status === 'ready' && view.frameworks.length === 0 && <p className="m-0 text-body text-ink-body">{SECURITY_COPY.noFrameworks}</p>}
      {view.frameworks.length > 0 && (
        <ul className="m-0 flex list-none flex-col gap-3 p-0">
          {view.frameworks.map((f) => {
            const problem = problems[f.id]
            // D11 (A5, locked mock A5Security): a 402 start while held says billing, never "See plans".
            const holdReason = problem === 'plan' ? holdReasons[f.id] ?? planHoldReason : undefined
            const held = holdReason ? enterpriseHoldNotice(holdReason, canManageBillingRole(role)) : null
            const reason = roleReason ?? (held ? (held.note ? `${held.text} ${held.note}` : held.text) : problem ? START_PROBLEM_TEXT[problem] : null)
            const reasonId = `security-framework-reason-${f.id}`
            const busy = starting.has(f.id)
            return (
              <li key={f.id} data-testid="security-framework" data-state={f.state} className="flex flex-col gap-1 border-t border-slate-100 pt-3 first:border-t-0 first:pt-0">
                <div className="flex flex-wrap items-baseline justify-between gap-x-3">
                  <span className="text-ui font-semibold text-ink">{f.name}</span>
                  <span className="text-meta text-ink-muted">{f.label}</span>
                </div>
                <p className="m-0 text-meta text-ink-body">{f.text}</p>
                {f.scoreNote && <p className="m-0 text-meta text-ink-muted">{f.scoreNote}</p>}
                {f.action && (
                  <button
                    type="button"
                    onClick={() => onStart(f.id)}
                    disabled={!canStart || busy}
                    aria-busy={busy || undefined}
                    aria-describedby={reason ? reasonId : undefined}
                    className={ACTION}
                  >
                    {f.action.label}
                  </button>
                )}
                {f.action && reason && (
                  <p id={reasonId} role={problem && !roleReason ? 'alert' : undefined} className="m-0 text-meta text-ink-muted">{reason}</p>
                )}
                {f.action && !roleReason && problem === 'plan' && !held && <Link href={SEE_PLANS.href} className={LINK}>{SEE_PLANS.label}</Link>}
                {f.action && !roleReason && held?.link && <Link href={held.link.href} className={LINK}>{held.link.label}</Link>}
              </li>
            )
          })}
        </ul>
      )}
    </section>
  )
}
