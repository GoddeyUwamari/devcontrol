import type { ScanCoverageRow } from '@/app/(app)/dashboard/scanCoverage'

export const SCAN_COVERAGE_TITLE = 'What this scan covers'

/** What this scan covers (PR A, design §8): Resources, Security, Costs and Alerts, each only with data. */
export function ScanCoverageCard({ rows }: { rows: ScanCoverageRow[] }) {
  if (rows.length === 0) return null
  return (
    <section className="bg-[var(--surface-2)] rounded-2xl border border-border p-5 mb-6" data-testid="scan-coverage" aria-labelledby="scan-coverage-title">
      <h2 id="scan-coverage-title" className="text-section text-ink m-0 mb-2">{SCAN_COVERAGE_TITLE}</h2>
      <dl className="m-0 grid grid-cols-1 sm:grid-cols-[8rem_1fr] gap-x-4">
        {rows.map((row) => (
          <div key={row.key} className="contents" data-testid={`scan-coverage-${row.key}`}>
            <dt className="text-meta font-semibold text-ink pt-2.5 sm:py-2.5 sm:border-b border-border">{row.label}</dt>
            <dd className="m-0 text-meta text-ink-muted pb-2.5 sm:py-2.5 border-b border-border">
              {row.lines.map((line) => <p key={line} className="m-0">{line}</p>)}
            </dd>
          </div>
        ))}
      </dl>
    </section>
  )
}
