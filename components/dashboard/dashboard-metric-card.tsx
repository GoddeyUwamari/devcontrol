import type { ReactNode } from 'react'
import type { LucideIcon } from 'lucide-react'
import { DASHBOARD_ICON_STROKE } from './icon-stroke'
import { Progress } from '@/components/ui/progress'
import { EvidenceBadge, type EvidenceBadgeProps } from './evidence-badge'
import { EvidenceInfo } from './evidence-info'
import { CardArrowLink } from './card-arrow-link'
import { DemoTag } from './demo-tag'

interface DashboardMetricCardProps {
  icon: LucideIcon
  iconColor: string
  iconBackground: string
  label: string
  /** Large metric value. Pass a string like "Calculating…"/"—" for an unavailable state. */
  value: string
  valueSuffix?: string
  /** Evidence state stays on the face as badges (status, comparison, Partial). */
  badges?: EvidenceBadgeProps[]
  /** The one concise basis line under the value; omitted when there is no evidence for it. Longer evidence goes in `info`. */
  caption?: string | null
  /** A second short line under the caption, only when the card has one (e.g. the previous month's spend). */
  secondaryCaption?: string | null
  /**
   * A comparison over time ("+7% vs same days last month"), as the mock's grey pill beside the
   * value, in neutral grey whatever its direction (PR A); omitted when there is no comparison.
   */
  changeLine?: { label: string; direction: 'up' | 'down' | 'flat'; testId?: string }
  /**
   * The spend tile's daily line at the foot of the card (launch fix 9): the path in a 300 × 40 box on a
   * $0 baseline, with its caption; or, with too little history, only the note. Omitted with no daily data.
   */
  sparkline?: { path: string; caption: string } | { note: string } | null
  /** Score bar; omitted whenever there is no real score. */
  progress?: { value: number; fillClassName: string; ariaValueText: string; trackClassName?: string }
  /** Content inside the tile under the captions (the Infrastructure tile's component breakdown). */
  children?: ReactNode
  /** Demo mode: the "Demo" tag beside the title (every card showing a number in demo mode). */
  demo?: boolean
  /** Detailed evidence, behind the info button -- never as paragraphs on the face. */
  info?: { content: ReactNode; align?: 'start' | 'end' }
  /** The card's one navigation control: an arrow button at the right edge of the header. */
  link?: { href: string; label: string }
}

/**
 * Shared KPI card for the Dashboard's top row: icon chip, title with its info
 * button beside it, an arrow button at the right edge (the card's only
 * navigation), primary value, status badges, a change line, one basis caption,
 * a sparkline when the caller has daily data, and a score bar. Detailed evidence lives in the info
 * panel, not on the face. Neither the card nor its title is a link.
 */
export function DashboardMetricCard({ icon: Icon, iconColor, iconBackground, label, value, valueSuffix, badges, changeLine, caption, secondaryCaption, sparkline, progress, children, demo = false, info, link }: DashboardMetricCardProps) {
  return (
    <div className="relative bg-[var(--surface-2)] rounded-2xl border border-border p-5 h-full flex flex-col" data-testid="kpi-card">
      <div className="flex items-center justify-between gap-2 mb-4">
        <div className="flex items-center gap-2.5 min-w-0">
          <div className="w-9 h-9 rounded-xl flex items-center justify-center shrink-0" style={{ background: iconBackground }}>
            <Icon size={16} strokeWidth={DASHBOARD_ICON_STROKE} style={{ color: iconColor }} aria-hidden="true" />
          </div>
          <p className="text-ui font-semibold text-ink truncate m-0" data-testid="kpi-title">{label}</p>
          {info && (
            <EvidenceInfo about={label} align={info.align ?? 'start'}>
              {info.content}
            </EvidenceInfo>
          )}
          {demo && <DemoTag />}
        </div>
        {link && <CardArrowLink href={link.href} label={link.label} />}
      </div>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <div className="text-kpi tabular-nums leading-none text-ink">
          {value}
          {valueSuffix && <span className="text-body text-ink-muted font-normal"> {valueSuffix}</span>}
        </div>
        {badges && badges.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5">
            {badges.map((b) => <EvidenceBadge key={b.label} {...b} />)}
          </div>
        )}
        {changeLine && (
          // The mock's grey pill, always the neutral secondary text colour (PR A): never red, amber or green, whatever the direction.
          <span className="text-label font-medium leading-snug px-2 py-0.5 rounded-md bg-slate-100" style={{ color: 'var(--text-secondary)' }} data-testid={changeLine.testId ?? 'kpi-change'} data-direction={changeLine.direction}>
            {changeLine.label}
          </span>
        )}
      </div>
      {caption && <p className="text-meta text-ink-muted leading-snug mt-2.5 mb-0" data-testid="kpi-caption">{caption}</p>}
      {secondaryCaption && <p className="text-meta text-ink-muted leading-snug mt-1 mb-0" data-testid="kpi-secondary-caption">{secondaryCaption}</p>}
      {children}
      <div className="mt-auto">
        {/* The mock's 11 px #94A3B8 caption is the app's label role in muted ink (typography-strict: no
            arbitrary sizes, no text below AA). */}
        {sparkline && (
          <div className="flex flex-col gap-1 mt-2.5" data-testid="kpi-sparkline-block">
            {'path' in sparkline ? (
              <>
                <svg viewBox="0 0 300 40" width="100%" preserveAspectRatio="none" aria-hidden="true" className="block h-8 sm:h-10" data-testid="kpi-sparkline">
                  <line x1={0} y1={39.5} x2={300} y2={39.5} stroke="var(--border)" strokeWidth={1} vectorEffect="non-scaling-stroke" data-testid="kpi-sparkline-baseline" />
                  <path d={sparkline.path} fill="none" stroke="var(--text-accent)" strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" vectorEffect="non-scaling-stroke" />
                </svg>
                <p className="text-label font-normal leading-snug text-ink-muted m-0" data-testid="kpi-sparkline-caption">{sparkline.caption}</p>
              </>
            ) : (
              <p className="text-label font-normal leading-snug text-ink-muted m-0" data-testid="kpi-sparkline-note">{sparkline.note}</p>
            )}
          </div>
        )}
        {progress && (
          <Progress
            value={progress.value}
            className={`mt-4 ${progress.trackClassName ?? 'h-2 bg-[color:var(--border)]'}`}
            indicatorClassName={progress.fillClassName}
            aria-label={`${label} score`}
            aria-valuenow={progress.value}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuetext={progress.ariaValueText}
          />
        )}
      </div>
    </div>
  )
}
