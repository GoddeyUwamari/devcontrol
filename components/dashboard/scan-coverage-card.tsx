import Link from 'next/link'
import { SCAN_COVERAGE_STATUS_LABEL, type ScanCoverageRow, type ScanCoverageStatus } from '@/app/(app)/dashboard/scanCoverage'
import { REGIONS_PARTLY_CHECKED_LEAD } from '@/app/(app)/dashboard/regionPartial'

export const SCAN_COVERAGE_TITLE = 'What this scan covers'

/** The mock's chips: green Checked, amber Partly checked, grey Not checked (each on its own tint, -strong ink). */
const CHIP: Record<ScanCoverageStatus, { color: string; className: string }> = {
  checked: { color: 'var(--app-color-ink-success-strong)', className: 'bg-[var(--bg-success)]' },
  partial: { color: 'var(--app-color-ink-warning-strong)', className: 'bg-[var(--bg-warning)]' },
  not_checked: { color: 'var(--text-secondary)', className: 'bg-slate-100' },
  // Launch fixes item 3: grey, as Not checked; no link, no upsell.
  not_on_plan: { color: 'var(--text-secondary)', className: 'bg-slate-100' },
}

/** One line; the partly-checked sentence's lead in bold, as in the mock. */
function Line({ text }: { text: string }) {
  if (!text.startsWith(REGIONS_PARTLY_CHECKED_LEAD)) return <>{text}</>
  return <><strong className="font-semibold text-ink-body">{REGIONS_PARTLY_CHECKED_LEAD}</strong>{text.slice(REGIONS_PARTLY_CHECKED_LEAD.length)}</>
}

/**
 * What this scan covers (PR A, design §8; match-mock): Costs, Resources, Security,
 * Alerts and Not checked, each with its status chip (scanCoverage.ts). Desktop:
 * label · chip · text in three columns; phone: label and chip on one line, the text under them.
 */
export function ScanCoverageCard({ rows }: { rows: ScanCoverageRow[] }) {
  if (rows.length === 0) return null
  return (
    <section className="bg-[var(--surface-2)] rounded-2xl border border-border p-5" data-testid="scan-coverage" aria-labelledby="scan-coverage-title">
      <h2 id="scan-coverage-title" className="text-section text-ink m-0 mb-2">{SCAN_COVERAGE_TITLE}</h2>
      <dl className="m-0 flex flex-col gap-2.5">
        {rows.map((row) => (
          <div
            key={row.key}
            className="grid grid-cols-[minmax(0,1fr)_auto] sm:grid-cols-[5.75rem_7.5rem_minmax(0,1fr)] gap-x-3 gap-y-0.5 items-start"
            data-testid={`scan-coverage-${row.key}`}
            data-status={row.status ?? undefined}
          >
            <dt className="contents">
              <span className="text-meta font-semibold text-ink">{row.label}</span>
              {row.status ? (
                <span
                  className={`justify-self-end sm:justify-self-start text-label font-semibold px-2 py-0.5 rounded-full whitespace-nowrap ${CHIP[row.status].className}`}
                  style={{ color: CHIP[row.status].color }}
                  data-testid={`scan-coverage-${row.key}-status`}
                >
                  {SCAN_COVERAGE_STATUS_LABEL[row.status]}
                </span>
              ) : <span aria-hidden="true" />}
            </dt>
            <dd className="col-span-2 sm:col-span-1 m-0 text-meta text-ink-muted">
              {row.lines.map((line, index) => (
                <p key={line} className="m-0">
                  <Line text={line} />
                  {row.link && index === row.lines.length - 1 && (
                    <>{' '}<Link href={row.link.href} className="font-semibold no-underline" style={{ color: 'var(--text-accent)' }} data-testid={`scan-coverage-${row.key}-link`}>{row.link.label}</Link></>
                  )}
                </p>
              ))}
            </dd>
          </div>
        ))}
      </dl>
    </section>
  )
}
