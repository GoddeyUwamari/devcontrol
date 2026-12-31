'use client'

import type { CSSProperties, ReactNode } from 'react'
import { displayIssue, isLowActivityFinding } from '@/lib/finding-display'
import { formatRecommendationSavings } from '@/lib/savings-basis'
import { formatSavingsCents } from '@/lib/utils'
import type { CostRecommendation } from '@/lib/types'
import type { ListedApproval } from '@/lib/services/remediation-approvals.service'
import { consoleHref, COST_OPTIMIZATION_HREF, dateTime, dotted, riskName, timeLeft, type IdleFinding, type Whose } from '../_lib/model'
import { fixedBody, keptSnapshot, place, type EndedKind, type Outcome, type Tone } from '../_lib/outcomes'
import { useApprovalDetail } from '../_lib/queries'
import { BoxLink, Button, StatusLine } from './ui'

export const STOP_TITLE = 'Stop idle EC2 instance'
const DIVIDER = '1px solid #F1F5F9'
const PLAIN_BUTTON: CSSProperties = { display: 'block', width: '100%', border: 'none', background: 'transparent', padding: 0, margin: 0, font: 'inherit', color: 'inherit', textAlign: 'left', cursor: 'pointer' }
const small = (color: string): CSSProperties => ({ margin: 0, fontSize: 12, color })

/** The States board's row: the fix, its state in one line, and one action. */
export function StateRow({ title = STOP_TITLE, subtitle, tone, status, children, action, onOpen, phone }: {
  title?: string; subtitle: string; tone: Tone; status: ReactNode; children?: ReactNode; action?: ReactNode; onOpen?: () => void; phone: boolean
}) {
  const heading = (
    <>
      <span style={{ display: 'block', margin: '0 0 3px', fontSize: 14, fontWeight: 600 }}>{title}</span>
      <span style={{ display: 'block', fontSize: 12, color: '#64748B' }}>{subtitle}</span>
    </>
  )
  return (
    <div
      data-testid="fix-row"
      style={{ padding: phone ? '14px 16px' : '16px 20px', borderTop: DIVIDER, display: 'grid', gridTemplateColumns: phone ? 'minmax(0, 1fr)' : 'minmax(0, 1.6fr) minmax(0, 2.4fr) auto', gap: phone ? 10 : 16, alignItems: 'center' }}
    >
      <div style={{ minWidth: 0, overflowWrap: 'anywhere' }}>{onOpen ? <button type="button" onClick={onOpen} style={PLAIN_BUTTON}>{heading}</button> : heading}</div>
      <div style={{ minWidth: 0 }}>
        <StatusLine tone={tone}>{status}</StatusLine>
        <div style={{ fontSize: 12, color: '#475569', lineHeight: 1.5, overflowWrap: 'anywhere' }}>{children}</div>
      </div>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>{action}</div>
    </div>
  )
}

/** The backend's run.message, word for word. The list has none, so this row's detail is read. */
function BackendSentence({ approval }: { approval: ListedApproval }) {
  const { data, isError, refetch } = useApprovalDetail(approval, true)
  if (data?.run && data.approval.status === approval.status) return <>{data.run.message}</>
  if (isError) {
    return <span role="alert">Something went wrong loading this page. <Button height={28} onClick={() => refetch()}>Try again</Button></span>
  }
  return <span aria-busy="true">Loading…</span>
}

/** An outcome's body: its fixed text with the snapshot line, or the backend's sentence. */
export function OutcomeBody({ outcome, approval }: { outcome: Outcome; approval: ListedApproval }) {
  return <>{fixedBody(outcome, approval.run && keptSnapshot(approval.run)) ?? <BackendSentence approval={approval} />}</>
}

export const outcomeTitle = (outcome: Outcome, finishedAt: string | null | undefined) =>
  (outcome.timed && finishedAt ? `${outcome.title} · ${dateTime(finishedAt)}` : outcome.title)

export const ConsoleLink = ({ approval }: { approval: Pick<ListedApproval, 'region' | 'resourceId'> }) => (
  <BoxLink external href={consoleHref(approval.region, approval.resourceId)}>Open in AWS console</BoxLink>
)

export interface ApprovalRowProps {
  approval: ListedApproval
  name: string
  now: Date
  phone: boolean
  /** Null: this person can't, or it isn't possible now. */
  onApply: (() => void) | null
  onRevoke: (() => void) | null
  onReviewAgain: (() => void) | null
  onOpen: () => void
  busy: boolean
}

export function ApprovalRow(props: ApprovalRowProps) {
  const { approval, name, now, phone, busy } = props
  const placed = place(approval)
  const tags = approval.evidence.tags
  const row = {
    phone,
    subtitle: dotted(name, approval.evidence.instance?.type, approval.region, `account …${approval.account.lastFour}`, tags?.environment, tags?.owner ?? tags?.team),
  }

  if (placed.tab === 'approved') {
    const who = approval.approvedByYou ? 'you' : approval.approvedBy.name
    return (
      <StateRow
        {...row} tone="active" status={`Approved${who ? ` by ${who}` : ''} · expires in ${timeLeft(approval.expiresAt, now)}`}
        action={<>
          {props.onApply && <Button kind="primary" disabled={busy} onClick={props.onApply}>Apply now</Button>}
          {props.onRevoke && <Button disabled={busy} onClick={props.onRevoke} style={{ fontWeight: 600 }}>Revoke</Button>}
        </>}
      >
        Approve only, {dateTime(approval.approvedAt)} · {riskName(approval.risk)} when approved. Checks run again before the stop.
      </StateRow>
    )
  }
  if (placed.tab === 'applying') {
    return (
      <StateRow {...row} tone="active" status="Applying" onOpen={props.onOpen} action={<Button onClick={props.onOpen}>Review</Button>}>
        <BackendSentence approval={approval} />
      </StateRow>
    )
  }
  const reviewAgain = props.onReviewAgain && <Button onClick={props.onReviewAgain}>Review again</Button>
  if (placed.tab === 'ended') {
    return <EndedRow {...row} approval={approval} ended={placed.ended} action={placed.ended === 'paused' ? null : reviewAgain} />
  }
  const { outcome } = placed
  return (
    <StateRow
      {...row} tone={outcome.tone} status={outcomeTitle(outcome, approval.run?.finishedAt)}
      action={outcome.action === 'aws_console' ? <ConsoleLink approval={approval} /> : outcome.action === 'review_again' ? reviewAgain : null}
    >
      <OutcomeBody outcome={outcome} approval={approval} />
    </StateRow>
  )
}

export const ENDED_TITLES: Record<EndedKind, string> = {
  expired: 'Approval expired',
  revoked: 'Approval revoked',
  role_removed: 'Cancelled because things changed',
  paused: 'Cancelled: remediation was paused',
}

function EndedRow({ approval, ended, ...row }: { approval: ListedApproval; ended: EndedKind; subtitle: string; phone: boolean; action: ReactNode }) {
  // Who revoked it is only in its history.
  const { data } = useApprovalDetail(approval, ended === 'revoked')
  const revokedBy = data?.history.find((h) => h.event === 'approval.revoked')?.actorName
  const approved = dateTime(approval.approvedAt)
  const body: Record<EndedKind, string> = {
    expired: `Approved ${approved} and not applied within 24 hours. Nothing was changed.`,
    revoked: `Revoked${approval.closedAt ? ` ${dateTime(approval.closedAt)}` : ''} before it was applied. Nothing was changed.`,
    role_removed: 'The remediation role was removed after approval, so the approval no longer applies. Nothing was changed.',
    paused: `Approved ${approved}, not applied before remediation was paused. Nothing was changed. Approve again after resuming.`,
  }
  return <StateRow {...row} tone="muted" status={ended === 'revoked' && revokedBy ? `${ENDED_TITLES.revoked} by ${revokedBy}` : ENDED_TITLES[ended]}>{body[ended]}</StateRow>
}

// ─── Awaiting approval ──────────────────────────────────────────────────────

/** "no environment tag" and "no owner" only when the tags were read. */
const environmentText = (whose: Whose) => whose.environment ?? (whose.known ? 'no environment tag' : null)
const ownerText = (whose: Whose) => whose.owner ?? (whose.known ? 'no owner' : null)
const idleFor = (days: number | null) => (days ? ` for ${days} days` : '')

export function AwaitingRow({ finding, whose, account, canApprove, onOpen, phone }: {
  finding: IdleFinding; whose: Whose; account: string | null; canApprove: boolean; onOpen: () => void; phone: boolean
}) {
  const environment = environmentText(whose)
  if (phone) {
    return (
      <button type="button" data-testid="fix-row" onClick={onOpen} style={{ ...PLAIN_BUTTON, padding: '14px 16px', borderTop: DIVIDER, overflowWrap: 'anywhere' }}>
        <span style={{ display: 'block', margin: '0 0 4px', fontSize: 15, fontWeight: 600 }}>{STOP_TITLE}</span>
        <span style={{ display: 'block', margin: '0 0 4px', fontSize: 13, color: '#64748B' }}>{dotted(finding.name, finding.instanceType, finding.region, finding.windowDays !== null && `idle ${finding.windowDays} days`)}</span>
        <span style={{ display: 'block', margin: '0 0 8px', fontSize: 13, color: '#334155' }}>{account && `Account ${account}`}{environment && <> · <strong style={{ fontWeight: 600 }}>{environment}</strong></>}{ownerText(whose) && ` · ${ownerText(whose)}`}</span>
        <span style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' }}>
          <span style={{ fontSize: 12, color: '#64748B' }}>{canApprove ? 'Risk checked when opened' : 'Risk is checked when an owner or admin reviews it.'}</span>
          <span style={{ fontSize: 13, color: '#475569' }}>Undo: in AWS console</span>
          <span style={{ marginLeft: 'auto', fontSize: 14, fontWeight: 600 }}>No price</span>
        </span>
      </button>
    )
  }
  if (!canApprove) {
    return (
      <StateRow
        phone={phone} tone="muted" status="Awaiting approval" onOpen={onOpen}
        subtitle={dotted(finding.name, finding.instanceType, finding.region, account && `account ${account}`, environment, ownerText(whose))}
      >
        Risk is checked when an owner or admin reviews it.
      </StateRow>
    )
  }
  return (
    <div data-testid="fix-row" style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 2.2fr) minmax(0, 1.3fr) minmax(0, 1fr) minmax(0, 1fr) auto', gap: 16, alignItems: 'center', padding: '16px 20px', borderTop: DIVIDER }}>
      <div style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
        <p style={{ margin: '0 0 3px', fontSize: 14, fontWeight: 600 }}>{STOP_TITLE}</p>
        <p style={{ ...small('#64748B'), marginBottom: 3 }}>
          {dotted(finding.name, finding.instanceType, finding.region, finding.cpuUnder !== null && `CPU under ${finding.cpuUnder}%${idleFor(finding.windowDays)}`, `evidence from ${dateTime(finding.evaluatedAt)}`)}
        </p>
        <WhoseLine account={account} whose={whose} />
      </div>
      <FromFinding label="Low-activity instance" />
      <div>
        <p style={{ ...small('#64748B'), marginBottom: 2 }}>Est. saving</p>
        <p style={{ margin: 0, fontSize: 14, fontWeight: 600 }}>No price</p>
        <p style={{ ...small('#64748B'), marginTop: 2 }}>No price here yet</p>
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 4, alignItems: 'flex-start' }}>
        <span style={small('#64748B')}>Risk is checked live when you open it</span>
        {environment && <span style={small('#475569')}>{environment.charAt(0).toUpperCase() + environment.slice(1)}</span>}
        <span style={small('#475569')}>Undo: start it in the AWS console</span>
      </div>
      <button type="button" onClick={onOpen} style={{ border: 'none', background: '#6D28D9', color: '#FFFFFF', borderRadius: 8, padding: '9px 14px', fontSize: 13, fontWeight: 600, fontFamily: 'inherit', cursor: 'pointer' }}>Review</button>
    </div>
  )
}

function WhoseLine({ account, whose }: { account: string | null; whose: Whose }) {
  const environment = environmentText(whose)
  const owner = whose.owner ? `owner: ${whose.owner}` : ownerText(whose)
  return (
    <p style={small('#334155')}>
      {account && `AWS account ${account}`}
      {environment && <> · <span style={{ fontWeight: 600 }}>{environment}</span></>}
      {owner && ` · ${owner}`}
    </p>
  )
}

const FromFinding = ({ label }: { label: string }) => (
  <div style={{ minWidth: 0 }}>
    <p style={{ ...small('#64748B'), marginBottom: 2 }}>From finding</p>
    <a href={COST_OPTIMIZATION_HREF} style={{ fontSize: 13, textDecoration: 'none', color: '#6D28D9' }}>{label}</a>
  </div>
)

// ─── Fixes you apply yourself ───────────────────────────────────────────────

/** The action's name where the mock has one; any other finding shows under its own label. */
const MANUAL_TITLES: Readonly<Record<string, string>> = {
  'Unattached EBS Volume': 'Delete unattached EBS volume',
  'Unused Elastic IP': 'Release unused Elastic IP',
  'Old EBS Snapshot': 'Delete old EBS snapshot',
}

export function ManualRow({ finding, whose, account, phone }: { finding: CostRecommendation; whose: Whose; account: string | null; phone: boolean }) {
  const idle = isLowActivityFinding(finding)
  const elasticIp = finding.issue === 'Unused Elastic IP'
  const label = displayIssue(finding) ?? 'Finding'
  const title = idle ? STOP_TITLE : MANUAL_TITLES[finding.issue] ?? label
  const size = finding.metadata?.size_gb
  const type = finding.metadata?.volume_type
  const volume = finding.issue === 'Unattached EBS Volume' && typeof size === 'number' ? `${size} GiB${!phone && typeof type === 'string' ? ` ${type}` : ''}` : null
  const what = dotted(elasticIp ? (phone ? 'Not attached' : 'Not attached to anything') : finding.resourceName || finding.resourceId, volume, finding.awsRegion)
  const saving = idle ? 'No price' : formatRecommendationSavings(finding, formatSavingsCents)

  if (phone) {
    return (
      <a href={COST_OPTIMIZATION_HREF} data-testid="manual-row" style={{ display: 'block', padding: '14px 16px', borderTop: DIVIDER, textDecoration: 'none', color: 'inherit', overflowWrap: 'anywhere' }}>
        <p style={{ margin: '0 0 4px', fontSize: 15, fontWeight: 600 }}>{title}</p>
        <p style={{ margin: '0 0 6px', fontSize: 13, color: '#64748B' }}>{dotted(what, account, environmentText(whose), ownerText(whose))}</p>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <span style={{ fontSize: 14, color: '#6D28D9', fontWeight: 500 }}>View in Cost Optimization</span>
          <span style={{ marginLeft: 'auto', fontSize: 14, fontWeight: 600 }}>{saving}</span>
        </div>
      </a>
    )
  }
  return (
    <div data-testid="manual-row" style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 2.2fr) minmax(0, 1.3fr) minmax(0, 1fr) auto', gap: 16, alignItems: 'center', padding: '16px 20px', borderTop: DIVIDER }}>
      <div style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
        <p style={{ margin: '0 0 3px', fontSize: 14, fontWeight: 600 }}>{title}</p>
        <p style={{ ...small('#64748B'), marginBottom: 3 }}>{what}</p>
        <WhoseLine account={account} whose={whose} />
      </div>
      <FromFinding label={label} />
      <div>
        <p style={{ ...small('#64748B'), marginBottom: 2 }}>Est. saving</p>
        <p style={{ margin: 0, fontSize: 14, fontWeight: 600, fontVariantNumeric: 'tabular-nums' }}>{saving}</p>
        {idle && <p style={{ ...small('#64748B'), marginTop: 2 }}>No price here yet</p>}
      </div>
      <BoxLink href={COST_OPTIMIZATION_HREF} height={36}>View in Cost Optimization</BoxLink>
    </div>
  )
}

/** A4: DevControl can't apply in this Region. Shown on that fix only. */
export function OtherRegionRow({ finding, whose, account, phone }: { finding: IdleFinding; whose: Whose; account: string | null; phone: boolean }) {
  return (
    <StateRow
      phone={phone} tone="muted" status="Can't be applied in this Region"
      subtitle={dotted(finding.name, finding.instanceType, finding.region, account && `account ${account}`, environmentText(whose), ownerText(whose))}
      action={<BoxLink href={COST_OPTIMIZATION_HREF}>View in Cost Optimization</BoxLink>}
    >
      DevControl can&apos;t apply fixes in {finding.region} yet. You can apply it yourself.
    </StateRow>
  )
}
