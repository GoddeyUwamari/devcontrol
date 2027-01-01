'use client'

import type { ReactNode } from 'react'
import { useQueries } from '@tanstack/react-query'
import type { ApprovalDetail, ListedApproval } from '@/lib/services/remediation-approvals.service'
import { dateTime, dotted, minutesBetween, timeLeft } from '../_lib/model'
import { finishedSnapshot, place } from '../_lib/outcomes'
import { detailQuery } from '../_lib/queries'
import { ENDED_TITLES } from './fix-rows'
import { CARD, TONES } from './ui'

/** The newest approvals only: their history is one request each. */
const NEWEST = 5

interface Entry { at: string; label: string; color: string; text: string }

/** What one approval's own record shows. Nothing is said that its status, run or history doesn't have. */
export function entriesOf(approval: ListedApproval, detail: ApprovalDetail | undefined, name: string, now: Date): Entry[] {
  const placed = place(approval)
  const { run } = approval
  const by = approval.approvedBy.name && `by ${approval.approvedBy.name}`
  if (placed.tab === 'approved') {
    return [{
      at: approval.approvedAt, label: 'Approved, not applied', color: '#B45309',
      text: `${dotted(name, `approve only${by ? `, ${by}` : ''}`)} · expires in ${timeLeft(approval.expiresAt, now)}`,
    }]
  }
  if (placed.tab === 'ended') {
    return approval.closedAt || placed.ended === 'expired'
      ? [{ at: approval.closedAt ?? approval.expiresAt, label: ENDED_TITLES[placed.ended], color: TONES.muted.text, text: name }]
      : []
  }
  const entries: Entry[] = []
  if (run) {
    const snapshot = finishedSnapshot(run)
    entries.push({ at: run.startedAt, label: 'Approved and applied', color: '#334155', text: dotted(name, by, snapshot && `snapshot ${snapshot} taken first`) })
  }
  if (placed.tab !== 'applying' && run?.finishedAt) {
    const { outcome } = placed
    const sent = detail?.history.find((h) => h.event === 'step.claimed' && h.reason === 'stop_instances')?.createdAt
    const confirmed = outcome.board === 'R1' ? detail?.run?.confirmedStoppedAt : null
    entries.push({
      at: run.finishedAt, label: outcome.title, color: TONES[outcome.tone].text,
      text: dotted(name, sent && confirmed && `AWS reported it stopped ${minutesBetween(sent, confirmed)} after the stop was sent`),
    })
  }
  return entries
}

export function RecentActivity({ approvals, nameOf, now }: { approvals: readonly ListedApproval[]; nameOf: (approval: ListedApproval) => string; now: Date }) {
  const newest = approvals.slice(0, NEWEST)
  const details = useQueries({ queries: newest.map((a) => ({ ...detailQuery(a), refetchInterval: false as const, enabled: a.run?.code === 'stopped_by_devcontrol' })) })
  const entries = newest
    .flatMap((approval, i) => entriesOf(approval, details[i].data, nameOf(approval), now))
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at))
    .slice(0, NEWEST)
  if (entries.length === 0) return null
  const cell = (color: string, children: ReactNode, bold = false) => <span style={{ color, fontWeight: bold ? 600 : undefined, minWidth: 0, overflowWrap: 'anywhere' }}>{children}</span>
  return (
    <section aria-labelledby="recent-activity" style={{ ...CARD, overflow: 'hidden' }}>
      <div style={{ padding: '16px 20px' }}><h2 id="recent-activity" style={{ margin: 0, fontSize: 15, fontWeight: 600 }}>Recent activity</h2></div>
      {entries.map((entry, i) => (
        <div key={i} style={{ display: 'grid', gridTemplateColumns: '150px 200px minmax(0, 1fr)', gap: 16, padding: '12px 20px', borderTop: '1px solid #F1F5F9', fontSize: 13 }}>
          {cell('#64748B', dateTime(entry.at))}{cell(entry.color, entry.label, true)}{cell('#475569', entry.text)}
        </div>
      ))}
    </section>
  )
}
