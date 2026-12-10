import Link from 'next/link'
import { formatDistanceToNow } from 'date-fns'
import { ShieldCheck } from 'lucide-react'
import { DASHBOARD_ICON_STROKE } from './icon-stroke'
import { Skeleton } from '@/components/ui/skeleton'
import { HIGH_PILL_CLASS, toneText } from './evidence-badge'
import { DemoTag } from './demo-tag'
import type { AccountSecurityFinding, ComplianceSeverity } from '@/lib/services/account-security-findings.service'
import { openFindingsInOrder } from '@/app/(app)/dashboard/recommendedAction'
import { REDESIGN_COPY } from '@/app/(app)/services/redesignModel'

export const SECURITY_FINDINGS_TITLE = 'Security findings'
/** How many open findings the card lists. */
export const TOP_FINDINGS = 4
const FINDINGS_HREF = '/security#findings'

// High is the mock's red pill (HIGH_PILL_CLASS, no inline colour); Medium stays the mock's amber.
const PILL: Record<ComplianceSeverity, { label: string; color: string; background: string; className?: string }> = {
  critical: { label: 'Critical', color: 'var(--text-danger)', background: 'var(--bg-danger)' },
  high: { label: 'High', color: '', background: '', className: HIGH_PILL_CLASS },
  medium: { label: 'Medium', color: 'var(--text-warning)', background: 'var(--bg-warning)' },
  low: { label: 'Low', color: 'var(--text-secondary)', background: 'var(--surface-1)' },
}

/**
 * The top open findings by severity: the first TOP_FINDINGS open findings of the
 * account-findings list (the Security page's own cache), in the repository's
 * severity order. Never the API's `?limit`, which returns the newest rows.
 */
export function topOpenFindings(findings: readonly AccountSecurityFinding[]): AccountSecurityFinding[] {
  return openFindingsInOrder(findings).slice(0, TOP_FINDINGS)
}

/**
 * The small grey line under a finding's title (match-mock), only from the finding's own
 * fields: its category ("Security group", with the rule's direction from its evidence, or
 * "Account-level finding" for IAM) and when it was detected.
 */
export function findingCategoryLine(f: Pick<AccountSecurityFinding, 'category' | 'evidence' | 'detected_at'>, now: Date = new Date()): string {
  const parts: string[] = []
  if (f.category === 'networking') {
    parts.push('Security group')
    const direction = f.evidence && 'direction' in f.evidence ? f.evidence.direction : null
    if (direction === 'ingress') parts.push('inbound rule')
    else if (direction === 'egress') parts.push('outbound rule')
  } else {
    parts.push('Account-level finding')
  }
  const detected = f.detected_at ? new Date(f.detected_at) : null
  if (detected && !Number.isNaN(detected.getTime()) && detected.getTime() <= now.getTime()) {
    parts.push(`detected ${formatDistanceToNow(detected, { addSuffix: true })}`)
  }
  return parts.join(' · ')
}

/**
 * Security findings (PR A, design §6): the top open findings with severity
 * pills, the summary line (open counts by severity and resource issues,
 * securityScopeCaption), and "View all →". Loading is a skeleton, a failed
 * request "Unavailable", never the empty text. Demo mode has no finding list:
 * only the sample counts' summary line, tagged "Demo".
 */
export function SecurityFindingsCard({ findings, isLoading, isError, summary, isDemoActive = false }: {
  findings: readonly AccountSecurityFinding[] | undefined
  isLoading: boolean
  isError: boolean
  /** securityScopeCaption over the open counts; null when there is nothing to summarize. */
  summary: string | null
  isDemoActive?: boolean
}) {
  const top = findings ? topOpenFindings(findings) : []
  return (
    <section className="bg-[var(--surface-2)] rounded-2xl border border-border p-5 h-full" data-testid="security-findings" aria-labelledby="security-findings-title">
      <div className="flex items-center flex-wrap justify-between gap-x-3 gap-y-1 mb-2">
        <div className="flex items-center gap-2.5">
          <div className="w-9 h-9 rounded-xl flex items-center justify-center shrink-0 bg-[var(--bg-accent)]">
            <ShieldCheck size={16} strokeWidth={DASHBOARD_ICON_STROKE} aria-hidden="true" style={{ color: 'var(--text-accent)' }} />
          </div>
          <h2 id="security-findings-title" className="text-section text-ink m-0">{SECURITY_FINDINGS_TITLE}</h2>
          {isDemoActive && <DemoTag />}
        </div>
        <Link href={FINDINGS_HREF} className="text-label font-semibold no-underline whitespace-nowrap" style={{ color: 'var(--text-accent)' }}>
          View all →
        </Link>
      </div>

      {summary && <p className="text-meta text-ink-muted m-0 mb-1" data-testid="security-findings-summary">{summary}</p>}

      {isDemoActive ? null : isLoading ? (
        <div data-testid="security-findings-loading">
          {[0, 1].map((i) => (
            <div key={i} className="flex items-center gap-3 py-3 border-b border-border last:border-b-0">
              <Skeleton className="h-5 w-14 rounded-full shrink-0" />
              <Skeleton className="h-3.5 w-2/3" />
            </div>
          ))}
        </div>
      ) : isError ? (
        <p className="py-3 m-0 text-meta text-ink-muted" data-testid="security-findings-unavailable">Account-level findings: Unavailable</p>
      ) : top.length === 0 ? (
        <p className="py-3 m-0 text-meta text-ink-muted" data-testid="security-findings-empty">No open account-level findings recorded yet.</p>
      ) : (
        <ul className="list-none m-0 p-0" data-testid="security-findings-rows">
          {top.map((f) => (
            <li key={f.id} className="flex items-start gap-3 py-3 border-b border-border last:border-b-0" data-testid="security-finding-row" data-severity={f.severity}>
              <span
                className={`text-label font-semibold px-2 py-0.5 rounded-full whitespace-nowrap shrink-0${PILL[f.severity].className ? ` ${PILL[f.severity].className}` : ''}`}
                style={PILL[f.severity].className ? undefined : { color: toneText(PILL[f.severity].color), background: PILL[f.severity].background }}
                data-testid="security-finding-pill"
              >
                {PILL[f.severity].label}
              </span>
              {/* The full title, wrapped at word breaks to at most two lines (the whole title in the tooltip), then its category line. */}
              <span className="flex flex-col gap-0.5 min-w-0">
                <span className="text-ui font-semibold text-ink leading-snug line-clamp-2 break-words" title={f.title} data-testid="security-finding-title">{f.title}</span>
                <span className="text-label font-normal text-ink-muted" data-testid="security-finding-category">{findingCategoryLine(f)}</span>
                {/* RC-M1 (multi-region default-on PR-1, OD-5): a finding of a region not scanned now says so (C-5). */}
                {f.from_earlier_scan && <span className="text-label font-normal text-ink-muted" data-testid="from-earlier-scan">{REDESIGN_COPY.fromEarlier}</span>}
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}
