/**
 * Demo mode labelling (PR A): the header's persistent "Demo data, sample
 * figures" label, and a small "Demo" tag on every card that shows a number, so
 * a sample figure is never read as the organization's own. Demo figures are
 * never mixed with real data: in demo mode no real query runs.
 */
export const DEMO_HEADER_LABEL = 'Demo data, sample figures'
export const DEMO_TAG = 'Demo'

export function DemoTag({ className = '' }: { className?: string }) {
  return (
    <span
      className={`inline-flex items-center rounded-full border border-dashed border-border px-2 py-0.5 text-label font-semibold text-ink-muted whitespace-nowrap ${className}`}
      data-testid="demo-tag"
    >
      {DEMO_TAG}
    </span>
  )
}
