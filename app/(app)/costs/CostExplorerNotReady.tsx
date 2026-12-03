/**
 * Copy bundle item 5 (follow-up N-4 to #407): when the cost summary says Cost Explorer isn't enabled for the account
 * or its data isn't ready yet (costExplorerCode, one state for both codes), the Costs, By Team and Efficiency pages use
 * the Connect page's customer-facing copy and state: its neutral note (Connect's "permission-pending" blue note) with
 * STATUS_COST_EXPLORER_NOT_READY and COST_EXPLORER_NOT_READY_HELP, imported from the Connect page's copy, never
 * copied. A genuinely denied or failed read (no such code) keeps each page's wording.
 */
import { COST_EXPLORER_NOT_READY_HELP, STATUS_COST_EXPLORER_NOT_READY } from '../connect-aws/connectAwsCopy'
import { isCostExplorerNotReadyCode, type SpendDisplay } from './cost-display'
import type { CostSummary } from '@/lib/types'

export { STATUS_COST_EXPLORER_NOT_READY }

/** Not ready: the summary answered (no error) with a not-ready Cost Explorer code. Never in demo. */
export function costExplorerNotReady(summary: CostSummary | undefined, { isError, isDemo }: { isError: boolean; isDemo: boolean }): boolean {
  return !isDemo && !isError && isCostExplorerNotReadyCode(summary?.costExplorerCode)
}

/** The spend tile: with no figure, Connect's sentence in place of a failure line; a figure (an estimate) is kept. */
export function withNotReadySpend(spend: SpendDisplay, notReady: boolean): SpendDisplay {
  return notReady && spend.amount === null && spend.sub !== 'Loading…' ? { ...spend, sub: STATUS_COST_EXPLORER_NOT_READY } : spend
}

export function CostExplorerNotReadyNote({ className = '' }: { className?: string }) {
  return (
    <div role="note" data-testid="cost-explorer-not-ready" className={`px-4 py-3 bg-blue-50 border border-blue-200 rounded-xl ${className}`}>
      <p className="m-0 text-ui font-medium text-ink">{STATUS_COST_EXPLORER_NOT_READY}</p>
      <p className="m-0 mt-0.5 text-meta text-ink-muted" data-testid="cost-explorer-not-ready-help">{COST_EXPLORER_NOT_READY_HELP}</p>
    </div>
  )
}
