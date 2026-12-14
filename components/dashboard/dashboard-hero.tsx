import type { CSSProperties, ReactNode } from 'react'
import Link from 'next/link'
import { Info } from 'lucide-react'
import { DASHBOARD_ICON_STROKE } from './icon-stroke'
import { PAGE_TITLE_CLASS } from '@/components/ui/typography'
import { cn } from '@/lib/utils'
import type { ConnectionHealthState } from '@/lib/services/aws-accounts.service'
import { DEMO_HEADER_LABEL } from './demo-tag'
import { InlineLiveStatus } from '@/components/live-updates-status'

/** See app/(app)/dashboard/dashboardAwsConnection.ts. */
type AwsConnection = 'connected' | 'unconnected' | 'unknown' | 'loading'

export const DASHBOARD_TITLE = 'Your AWS environment'
export const PARTLY_CHECKED_LINK = 'Some regions partly checked'

interface DashboardHeroProps {
  awsConnection: AwsConnection
  /**
   * The connection's health (GET /api/aws/accounts `connection.health`, AWS connect PR D1). null
   * or absent: a server from before D1, or a health that couldn't be read; the chip then reads connected.
   */
  awsHealth?: ConnectionHealthState | null
  /** The workspace name; null or empty leaves the part out (no "your organization" stand-in). */
  orgName: string | null
  /** "Last scan finished <time> · runs every 6 hours" (dashboardFreshness.ts headerStatusLine); null leaves it out. */
  statusLine?: string | null
  /** Where the "Some regions partly checked" link goes; null when no region was partly checked (regionPartial.ts). */
  partlyCheckedHref?: string | null
  /** PR-4 (R4-N4): the link's words (regionPartial.ts partlyCheckedLink); absent: "Some regions partly checked". */
  partlyCheckedLabel?: string
  /** Demo mode: the persistent "Demo data, sample figures" label. */
  isDemoActive?: boolean
  /**
   * The live-update channel's state (useWebSocket isConnected). Given, it shows at the end of
   * the scan line at phone width only, in place of the floating pill there (Option B, Dec 7);
   * null or absent leaves it out (and the floating pill stays).
   */
  liveUpdates?: boolean | null
}

/**
 * One phone line of the meta line (Option B, Dec 7): its own wrapping row below 640 px; from
 * sm up `contents`, so its parts sit in the one meta line exactly as before.
 */
const PHONE_ROW = 'flex flex-wrap items-center gap-x-2.5 gap-y-1.5 sm:contents'

const CHIP = 'inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-label font-semibold whitespace-nowrap'

const AMBER: CSSProperties = { background: 'var(--bg-warning)', borderColor: 'var(--border-warning)', color: 'var(--app-color-ink-warning-strong)' }
const GREEN: CSSProperties = { background: 'var(--bg-success)', borderColor: 'var(--border-success)', color: 'var(--app-color-ink-success-strong)' }

/** The connection chip's text and look for each health (PR A, founder L-3); only these conditions, no new thresholds. */
export const CONNECTION_CHIP: Record<ConnectionHealthState, { text: string; dataState: string; style?: CSSProperties; className?: string; dot: string; link: boolean }> = {
  ok: { text: 'AWS account connected', dataState: 'connected', style: GREEN, dot: 'var(--fill-success)', link: false },
  failing: { text: 'AWS connection failing', dataState: 'failing', style: AMBER, dot: 'var(--fill-warning)', link: true },
  lost: { text: 'AWS connection lost', dataState: 'lost', style: AMBER, dot: 'var(--fill-warning)', link: true },
  not_checked_recently: { text: 'AWS connection not checked recently', dataState: 'not-checked', className: 'border-border bg-transparent text-ink-muted', dot: 'currentColor', link: true },
  not_checked_yet: { text: 'AWS connection not checked recently', dataState: 'not-checked', className: 'border-border bg-transparent text-ink-muted', dot: 'currentColor', link: true },
}

/**
 * The connection chip, connected accounts only: "AWS account connected" (green) while the
 * health is ok or not sent (a server from before D1); amber for failing or lost, neutral for
 * not checked recently, each linking to /connect-aws, where any member can see the connection.
 * While the connection is loading or could not be determined there is no chip at all, and an
 * unconnected account gets the unconnected preview instead of this header.
 */
export function ConnectionChip({ awsConnection, awsHealth = null }: { awsConnection: AwsConnection; awsHealth?: ConnectionHealthState | null }) {
  if (awsConnection !== 'connected') return null
  const chip = CONNECTION_CHIP[awsHealth ?? 'ok']
  const body = (
    <>
      <span className="w-1.5 h-1.5 rounded-full shrink-0" style={{ background: chip.dot }} aria-hidden="true" />
      {chip.text}
    </>
  )
  return chip.link ? (
    <Link
      href="/connect-aws"
      className={cn(CHIP, 'no-underline transition-colors hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--text-accent)]', chip.className)}
      style={chip.style}
      data-testid="connection-chip"
      data-state={chip.dataState}
    >
      {body}
    </Link>
  ) : (
    <span className={cn(CHIP, chip.className)} style={chip.style} data-testid="connection-chip" data-state={chip.dataState}>
      {body}
    </span>
  )
}

/**
 * Page header (PR A): "Your AWS environment", then one meta line: the
 * workspace name, the connection chip, the last scan with its schedule, and
 * (only when a region was partly checked) a muted link to the Services page's
 * region coverage. Each part is left out without its source. Demo mode adds a
 * persistent "Demo data, sample figures" label.
 *
 * Phone width (< 640 px, Option B, founder Dec 7): the meta line stacks as three lines: the
 * workspace name and the chip (the chip wraps below a long name as one unit), the scan line
 * ending in the live status, then the partly-checked link. No line starts with "·": the
 * separators are desktop only. Desktop renders exactly as before.
 */
export function DashboardHero({ awsConnection, awsHealth = null, orgName, statusLine = null, partlyCheckedHref = null, partlyCheckedLabel = PARTLY_CHECKED_LINK, isDemoActive = false, liveUpdates = null }: DashboardHeroProps) {
  const sep = <span aria-hidden="true" className="text-ink-muted max-sm:hidden">·</span>
  const parts: { key: string; node: ReactNode }[] = []
  if (orgName) parts.push({ key: 'org', node: <span className="font-medium text-ink" data-testid="dashboard-workspace">{orgName}</span> })
  if (awsConnection === 'connected') parts.push({ key: 'chip', node: <ConnectionChip awsConnection={awsConnection} awsHealth={awsHealth} /> })
  if (statusLine) parts.push({ key: 'scan', node: <span data-testid="dashboard-header-status">{statusLine}</span> })
  if (partlyCheckedHref) {
    parts.push({
      key: 'partial',
      node: (
        <Link
          href={partlyCheckedHref}
          className="inline-flex items-center gap-1 text-ink-muted underline decoration-dotted underline-offset-4 hover:text-ink"
          data-testid="dashboard-partly-checked"
        >
          {partlyCheckedLabel}
          <Info size={12} strokeWidth={DASHBOARD_ICON_STROKE} aria-hidden="true" />
        </Link>
      ),
    })
  }
  const rendered = parts.map((p, i) => ({
    key: p.key,
    el: (
      <span key={p.key} className="inline-flex items-center gap-2">
        {i > 0 && sep}
        {p.node}
      </span>
    ),
  }))
  const pick = (...keys: string[]) => rendered.filter((r) => keys.includes(r.key)).map((r) => r.el)
  const identity = pick('org', 'chip')
  const scan = pick('scan')
  const partial = pick('partial')
  const live = liveUpdates == null ? null : <InlineLiveStatus isConnected={liveUpdates} />
  return (
    <div className="mb-6">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2 mb-2">
        <h1 className={cn(PAGE_TITLE_CLASS, 'm-0')}>{DASHBOARD_TITLE}</h1>
        {isDemoActive && (
          <span className="inline-flex items-center rounded-full border border-dashed border-border px-2.5 py-0.5 text-label font-semibold text-ink-muted whitespace-nowrap" data-testid="demo-header-label">
            {DEMO_HEADER_LABEL}
          </span>
        )}
      </div>
      {(parts.length > 0 || live) && (
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5 text-meta text-ink-muted max-sm:flex-col max-sm:items-start max-sm:gap-y-2" data-testid="dashboard-meta-line">
          {identity.length > 0 && <div className={PHONE_ROW} data-testid="dashboard-meta-identity">{identity}</div>}
          {(scan.length > 0 || live) && (
            <div className={PHONE_ROW} data-testid="dashboard-meta-scan">
              {scan}
              {live}
            </div>
          )}
          {partial}
        </div>
      )}
    </div>
  )
}
