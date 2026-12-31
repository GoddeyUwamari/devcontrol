'use client'

import { useEffect, useRef, useState, type ReactNode } from 'react'
import { useQuery } from '@tanstack/react-query'
import {
  failureOf, remediationApprovalsService, type ApprovalDetail, type FindingPreview, type HistoryEvent, type ListedApproval,
} from '@/lib/services/remediation-approvals.service'
import type { AWSResource } from '@/lib/services/aws-resources.service'
import { dateTime, dayOnly, dotted, riskName, riskText, tagOf, timeOnly, type IdleFinding } from '../_lib/model'
import { fixedBody, inPlanName, outcomeOf } from '../_lib/outcomes'
import { useApprovalDetail } from '../_lib/queries'
import { ConsoleLink, outcomeTitle, STOP_TITLE } from './fix-rows'
import { ARROW, Button, CARD, Code, CROSS, EYEBROW, Icon, LoadFailed, Notice, Pill, RISK_PILL, StatusLine, TICK } from './ui'

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), summary, [tabindex="0"]'

/** The side panel both detail boards share: Escape and the backdrop close it, and focus stays inside. */
function Panel({ label, pills, subtitle, onClose, phone, children }: { label: string; pills: ReactNode; subtitle: string; onClose: () => void; phone: boolean; children: ReactNode }) {
  const panel = useRef<HTMLElement>(null)
  const close = useRef(onClose)
  useEffect(() => { close.current = onClose })
  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null
    const overflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    panel.current?.querySelector<HTMLElement>('button')?.focus()
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') close.current()
      if (event.key !== 'Tab' || !panel.current) return
      const stops = [...panel.current.querySelectorAll<HTMLElement>(FOCUSABLE)]
      const [first, last] = [stops[0], stops[stops.length - 1]]
      if (event.shiftKey ? document.activeElement === first : document.activeElement === last) {
        event.preventDefault();
        (event.shiftKey ? last : first)?.focus()
      }
    }
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('keydown', onKey)
      document.body.style.overflow = overflow
      opener?.focus?.()
    }
  }, [])
  return (
    <div style={{ position: 'fixed', inset: 0, zIndex: 1000, display: 'flex', justifyContent: 'flex-end', lineHeight: 'normal', letterSpacing: 'normal', color: '#0F172A' }}>
      <div data-testid="panel-backdrop" onClick={onClose} style={{ position: 'absolute', inset: 0, background: 'rgba(15,23,42,0.35)' }} />
      <aside
        ref={panel} role="dialog" aria-modal="true" aria-label={label}
        style={{ position: 'relative', width: '100%', maxWidth: 680, height: '100%', overflowY: 'auto', background: '#FFFFFF', boxShadow: '-8px 0 24px rgba(15,23,42,0.12)', padding: phone ? '20px 16px' : '28px 32px', boxSizing: 'border-box', display: 'flex', flexDirection: 'column', gap: 22 }}
      >
        <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 16 }}>
          <div style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
            <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8, marginBottom: 6 }}>{pills}</div>
            <h2 style={{ margin: '0 0 4px', fontSize: 20, fontWeight: 600 }}>{STOP_TITLE}</h2>
            <p style={{ margin: 0, fontSize: 13, color: '#64748B' }}>{subtitle}</p>
          </div>
          <button type="button" aria-label="Close" onClick={onClose} style={{ width: 44, height: 44, border: '1px solid #E2E8F0', background: '#FFFFFF', borderRadius: 8, display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0, cursor: 'pointer' }}>
            <Icon size={16} color="#475569">{CROSS}</Icon>
          </button>
        </div>
        {children}
      </aside>
    </div>
  )
}

const Heading = ({ children, gap = 8 }: { children: ReactNode; gap?: number }) => <p style={{ ...EYEBROW, margin: `0 0 ${gap}px` }}>{children}</p>
const Strong = ({ children }: { children: ReactNode }) => <strong style={{ fontWeight: 600 }}>{children}</strong>
const Grey = ({ children }: { children: ReactNode }) => <span style={{ color: '#64748B' }}>{children}</span>
const Then = () => <span style={{ color: '#CBD5E1' }}> → </span>
const LIST = { margin: 0, paddingLeft: 18, fontSize: 13, listStyle: 'disc' } as const

// ─── Review (Detail board, M-4, M-5, C1) ────────────────────────────────────

const CHECKS = [
  "You're allowed to approve and apply fixes in this workspace",
  'Your remediation role is ready and allows stopping this instance',
  "Remediation isn't paused (the 24-hour approval limit is checked when you click Apply)",
  'The instance is still running and still matches the finding',
  "It hasn't been restarted, resized or given a new root disk, and isn't busier",
  'Its risk is no higher than when you approved it',
  "It isn't Spot, behind a load balancer, or in Auto Scaling or EKS",
  'Its tags can be read and none is devcontrol:protect',
  'The root-disk snapshot finishes within 6 hours, before the stop',
]

export type ApproveChoice = 'approve_only' | 'approve_and_stop'
const CHOICE_LABELS: Record<ApproveChoice, string> = { approve_only: 'Approve only', approve_and_stop: 'Approve and stop instance' }

/** What the backend answered when approving was refused, and when. */
interface Refusal { sentence: string; code: string | null; at: number }

export interface ReviewPanelProps {
  finding: IdleFinding
  resource: AWSResource | undefined
  account: string | null
  canApprove: boolean
  /** Why nothing can be applied yet (the role's own title), in place of the buttons. */
  blocked: string | null
  phone: boolean
  /** When the pause was last read as over; 0 while paused. */
  notPausedAt: number
  /** Rejects with the request's error when approving is refused. */
  onApprove: (choice: ApproveChoice, confirm?: string) => Promise<void>
  /** The finding is no longer there: the page reads its lists again. */
  onGone: () => void
  onClose: () => void
}

export function ReviewPanel(props: ReviewPanelProps) {
  const { finding, canApprove, notPausedAt, onGone, phone, onClose } = props
  // Read live each time it is opened, once: each read counts against the workspace's 60 checks an hour.
  const preview = useQuery({
    queryKey: ['remediation-preview', finding.id],
    queryFn: () => remediationApprovalsService.preview(finding.id),
    enabled: canApprove, retry: false, staleTime: Infinity, gcTime: 0, refetchOnWindowFocus: false, refetchOnReconnect: false, refetchOnMount: false,
  })
  const [refusal, setRefusal] = useState<Refusal | null>(null)
  const failure = preview.isError ? failureOf(preview.error) : null
  const gone = failure?.status === 404
  useEffect(() => { if (gone) onGone() }, [gone, onGone])
  // "Applying is paused" is said only while it is: a preview it refused is then read again.
  const { refetch } = preview
  const readAgain = failure?.code === 'PAUSED' && notPausedAt > preview.errorUpdatedAt
  useEffect(() => { if (readAgain) refetch() }, [readAgain, refetch])
  const refusalOver = refusal?.code === 'PAUSED' && notPausedAt > refusal.at

  const shown = preview.data
  const refused = (refusalOver ? null : refusal?.sentence) ?? failure?.sentence ?? null
  return (
    <Panel
      label="Fix details" phone={phone} onClose={onClose}
      pills={<>
        <Pill color="amber">Awaiting approval</Pill>
        {shown && !refused && <Pill color={RISK_PILL[shown.risk.level]}>{shown.risk.level === 'low' ? `Low risk · ${shown.tags.environment}, has an owner` : riskText(shown.risk)} · checked live just now</Pill>}
      </>}
      subtitle={dotted(finding.name, finding.region, 'from the finding "Low-activity instance"')}
    >
      {!canApprove ? (
        <Notice>Risk is checked when an owner or admin reviews it. Owners and admins can approve this fix.</Notice>
      ) : refused ? (
        <Notice alert title={refused === SOMETHING_WRONG ? undefined : "This instance can't be stopped by DevControl right now"}>{inPlanName(refused)}</Notice>
      ) : failure && !gone ? (
        <LoadFailed onRetry={() => preview.refetch()} />
      ) : shown ? (
        <Review {...props} preview={shown} onRefused={setRefusal} />
      ) : (
        <p role="status" style={{ margin: 0, fontSize: 13, color: '#64748B' }}>Loading…</p>
      )}
    </Panel>
  )
}

/** The backend's own words for an unexpected failure (routes errorAnswer), when an answer carries none. */
export const SOMETHING_WRONG = 'Something went wrong. Try again.'

function ownerOf(preview: FindingPreview, resource: AWSResource | undefined): { value: string; from: string | null } {
  if (preview.tags.owner) return { value: preview.tags.owner, from: 'owner tag' }
  if (preview.risk.reasons.includes('no_owner')) return { value: 'No owner', from: null }
  // A team tag counts as an owner; the preview doesn't return it, the inventory has it.
  return { value: tagOf(resource?.tags, 'team') ?? 'Has a team tag', from: 'team tag' }
}

function Review({ finding, resource, account, preview, blocked, onApprove, onRefused }: ReviewPanelProps & { preview: FindingPreview; onRefused: (refusal: Refusal) => void }) {
  const owner = ownerOf(preview, resource)
  const [name, service] = [tagOf(resource?.tags, 'name'), tagOf(resource?.tags, 'service')]
  const publicIp = [preview.autoAssignedPublicIp && 'Auto-assigned (not an Elastic IP)', preview.elasticIp && 'Elastic IP'].filter(Boolean).join(' · ') || 'None'
  return (
    <>
      <div>
        <Heading gap={10}>Where and whose</Heading>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: '8px 24px', fontSize: 13, overflowWrap: 'anywhere' }}>
          <Fact label="AWS account">{account && <><Strong>{account}</Strong> · </>}{finding.region}</Fact>
          <Fact label="Environment">{preview.tags.environment ? <><Strong>{preview.tags.environment}</Strong> <Grey>(Environment tag)</Grey></> : <Strong>No environment tag</Strong>}</Fact>
          <Fact label="Owner"><Strong>{owner.value}</Strong>{owner.from && <> <Grey>({owner.from})</Grey></>}</Fact>
          {(name || service) && (
            <Fact label="Workload"><Strong>{dotted(name, service)}</Strong> <Grey>({name && service ? 'Name and service tags' : name ? 'Name tag' : 'service tag'})</Grey></Fact>
          )}
          <Fact label="Instance">{dotted(finding.instanceType, finding.launchTime && `launched ${dayOnly(finding.launchTime)}`, !preview.instanceStore && 'EBS only, no instance store')}</Fact>
          <Fact label="Public IP">{publicIp}</Fact>
        </div>
        <p style={{ margin: '8px 0 0', fontSize: 12, color: '#64748B' }}>Shown from the instance&apos;s tags. When a tag is missing, this says &quot;No owner&quot; or &quot;No environment tag&quot;, and the fix isn&apos;t marked Low risk.</p>
      </div>

      <div>
        <Heading gap={10}>What will change</Heading>
        <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) auto minmax(0, 1fr)', gap: 12, alignItems: 'stretch' }}>
          <Side label="Now" title={dotted('Running', finding.instanceType)} color="#64748B" background="#F8FAFC" border="#E2E8F0">Instance-hours billed · no price yet</Side>
          <div style={{ display: 'flex', alignItems: 'center' }}><Icon size={20} color="#94A3B8">{ARROW}</Icon></div>
          <Side label="After" title="Stopped" color="#6D28D9" background="#F5F3FF" border="#DDD6FE">No compute billed · root volume still billed · new snapshot</Side>
        </div>
      </div>

      <p style={{ margin: 0, fontSize: 13, color: '#475569', lineHeight: 1.55 }}>
        <strong style={{ fontWeight: 600, color: '#334155' }}>Saving:</strong> No price here yet. Compute stops being billed while the instance is stopped; the root volume and the new snapshot are still billed.
      </p>

      <div style={{ background: '#FFFBEB', border: '1px solid #FDE68A', borderRadius: 10, padding: '14px 16px' }}>
        <p style={{ margin: '0 0 6px', fontSize: 13, fontWeight: 600, color: '#78350F' }}>Before you approve: what stopping does</p>
        <ul style={{ ...LIST, color: '#78350F', lineHeight: 1.65 }}>
          <li>Anything running on it stops immediately, including scheduled jobs.</li>
          <li>If it has an auto-assigned public IP, that IP is released; it gets a new one when started again. An Elastic IP stays.{publicIp === 'None' && ' (This instance has neither.)'}</li>
          <li>Its private IP stays.</li>
          <li>Its EBS volumes are kept. (DevControl refuses instances with instance-store disks, which stopping would wipe.)</li>
          <li>A snapshot of the root volume is taken first, so the disk can be restored if something goes wrong. It stays in your account, billed at AWS snapshot prices until you delete it. DevControl never deletes it.</li>
        </ul>
      </div>

      <div>
        <Heading>Why DevControl recommends it</Heading>
        <ul style={{ ...LIST, color: '#334155', lineHeight: 1.7 }}>
          {finding.cpuUnder !== null && finding.windowDays !== null && <li>CPU under {finding.cpuUnder}% and almost no network traffic for the last {finding.windowDays} days (CloudWatch).</li>}
          <li>Not tagged <Code>devcontrol:protect</Code>.</li>
        </ul>
      </div>

      <div>
        <Heading>What will happen</Heading>
        <p style={{ margin: 0, fontSize: 14, color: '#334155' }}><Strong>Snapshot the root volume</Strong><Then /><Strong>Stop the instance</Strong><Then /><Strong>Check AWS reports it stopped</Strong> <Grey>(30-minute window)</Grey></p>
      </div>

      <details style={{ border: '1px solid #E2E8F0', borderRadius: 10, padding: '12px 16px' }}>
        <summary style={{ cursor: 'pointer', minHeight: 24, fontSize: 13, fontWeight: 600, color: '#334155' }}>Checks run right before the stop ({CHECKS.length}) · if any fails, nothing is stopped</summary>
        <div style={{ marginTop: 12, display: 'flex', flexDirection: 'column', gap: 6, fontSize: 13, color: '#334155' }}>
          {CHECKS.map((check) => (
            <p key={check} style={{ margin: 0, display: 'flex', gap: 8, alignItems: 'center' }}><Icon size={14} color="#64748B" style={{ flexShrink: 0 }}><circle cx="12" cy="12" r="9" /></Icon>{check}</p>
          ))}
        </div>
        <p style={{ margin: '8px 0 0', fontSize: 12, color: '#64748B' }}>If any check fails, the instance isn&apos;t stopped and the fix shows &quot;Not stopped&quot; with the reason. A snapshot already taken is kept.</p>
      </details>

      <GreyBox title="Undo">Start the instance again in the AWS console; billing for its instance-hours resumes. DevControl can&apos;t start instances, and it never deletes the snapshot.</GreyBox>

      <div>
        <Heading>Timeline</Heading>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8, fontSize: 13 }}>
          <p style={{ margin: 0, color: '#334155' }}><Strong>{dateTime(finding.evaluatedAt)}</Strong> · The cost scan found it idle (evidence from this scan)</p>
          <p style={{ margin: 0, color: '#94A3B8' }}>Approve → Apply → Confirm stopped (not yet)</p>
        </div>
      </div>

      <div style={{ marginTop: 'auto', paddingTop: 16, borderTop: '1px solid #F1F5F9', display: 'flex', flexDirection: 'column', gap: 12 }}>
        {blocked ? <p style={{ margin: 0, fontSize: 13, fontWeight: 600, color: '#334155' }}>{blocked}</p> : <ApproveFooter finding={finding} highRisk={preview.risk.level === 'high'} onApprove={onApprove} onRefused={onRefused} />}
      </div>
    </>
  )
}

const CONFIRM_CHARACTERS = 4

function ApproveFooter({ finding, highRisk, onApprove, onRefused }: Pick<ReviewPanelProps, 'finding' | 'onApprove'> & { highRisk: boolean; onRefused: (refusal: Refusal) => void }) {
  const [checked, setChecked] = useState(false)
  const [busy, setBusy] = useState(false)
  const [confirming, setConfirming] = useState<ApproveChoice | null>(null)
  const [typed, setTyped] = useState('')
  const lastCharacters = finding.resourceId.slice(-CONFIRM_CHARACTERS)

  const send = async (choice: ApproveChoice, confirm?: string) => {
    setBusy(true)
    try {
      await onApprove(choice, confirm)
    } catch (error) {
      const { code, sentence } = failureOf(error)
      // It became a production instance since the preview: ask, as the backend does.
      if (code === 'CONFIRMATION_REQUIRED' && confirm === undefined) setConfirming(choice)
      else onRefused({ sentence: sentence ?? SOMETHING_WRONG, code, at: Date.now() })
      setBusy(false)
    }
  }
  const choose = (choice: ApproveChoice) => (highRisk ? setConfirming(choice) : send(choice))

  if (confirming) {
    return (
      <section aria-labelledby="confirm-title" style={{ ...CARD, padding: '20px 24px', maxWidth: 640 }}>
        <p id="confirm-title" style={{ margin: '0 0 4px', fontSize: 14, fontWeight: 600 }}>Approve stopping a production instance</p>
        <p style={{ margin: '0 0 14px', fontSize: 13, color: '#475569', lineHeight: 1.55 }}>{finding.name} is tagged production. To confirm, type the last 4 characters of its instance ID (i-…{lastCharacters}).</p>
        <label htmlFor="confirm-last4" style={{ display: 'block', margin: '0 0 6px', fontSize: 12, fontWeight: 600, color: '#334155' }}>Last 4 characters</label>
        <input id="confirm-last4" type="text" autoFocus autoComplete="off" autoCapitalize="none" spellCheck={false} maxLength={CONFIRM_CHARACTERS} value={typed} placeholder={lastCharacters} onChange={(e) => setTyped(e.target.value)}
          style={{ width: 160, minHeight: 44, boxSizing: 'border-box', padding: '0 12px', border: '1px solid #CBD5E1', borderRadius: 8, fontSize: 14, fontFamily: 'inherit' }} />
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 14 }}>
          <Button kind="primary" height={44} disabled={busy || typed !== lastCharacters} onClick={() => send(confirming, typed)} style={{ padding: '0 16px' }}>{CHOICE_LABELS[confirming]}</Button>
          <Button height={44} disabled={busy} onClick={() => { setConfirming(null); setTyped('') }} style={{ padding: '0 16px' }}>Cancel</Button>
        </div>
        <p style={{ margin: '10px 0 0', fontSize: 12, color: '#64748B' }}>The button stays disabled until the 4 characters match.</p>
      </section>
    )
  }
  return (
    <>
      <label style={{ display: 'flex', gap: 10, alignItems: 'flex-start', fontSize: 13, color: '#334155', lineHeight: 1.5 }}>
        <input type="checkbox" checked={checked} onChange={(e) => setChecked(e.target.checked)} style={{ width: 18, height: 18, marginTop: 1, accentColor: '#6D28D9', flexShrink: 0 }} />
        I&apos;ve checked this instance isn&apos;t needed while it&apos;s stopped.
      </label>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
        <Button kind="primary" height={44} disabled={!checked || busy} onClick={() => choose('approve_and_stop')} style={{ padding: '0 18px' }}>{CHOICE_LABELS.approve_and_stop}</Button>
        <Button height={44} disabled={!checked || busy} onClick={() => choose('approve_only')} style={{ padding: '0 18px' }}>{CHOICE_LABELS.approve_only}</Button>
      </div>
      <p style={{ margin: 0, fontSize: 12, color: '#64748B' }}>&quot;Approve and stop instance&quot; approves and starts at once. &quot;Approve only&quot; keeps it ready to apply for 24 hours; after that it expires and needs approving again. One attempt per approval.</p>
    </>
  )
}

const Fact = ({ label, children }: { label: string; children: ReactNode }) => <p style={{ margin: 0 }}><Grey>{label}</Grey><br />{children}</p>

function Side({ label, title, color, background, border, children }: { label: string; title: string; color: string; background: string; border: string; children: ReactNode }) {
  return (
    <div style={{ background, border: `1px solid ${border}`, borderRadius: 10, padding: 14 }}>
      <p style={{ margin: '0 0 6px', fontSize: 12, fontWeight: 600, color }}>{label}</p>
      <p style={{ margin: '0 0 2px', fontSize: 14, fontWeight: 600 }}>{title}</p>
      <p style={{ margin: 0, fontSize: 13, color: '#475569' }}>{children}</p>
    </div>
  )
}

const GreyBox = ({ title, children }: { title: string; children: ReactNode }) => (
  <div style={{ background: '#F8FAFC', border: '1px solid #E2E8F0', borderRadius: 10, padding: '14px 16px' }}>
    <p style={{ margin: '0 0 4px', fontSize: 13, fontWeight: 600 }}>{title}</p>
    <p style={{ margin: 0, fontSize: 13, color: '#475569', lineHeight: 1.55 }}>{children}</p>
  </div>
)

// ─── Applying (Applying board, M-8) ─────────────────────────────────────────

interface Step { title: string; body?: string; current?: boolean }

const eventOf = (history: readonly HistoryEvent[], event: string, reason?: string) =>
  history.find((h) => h.event === event && (reason === undefined || h.reason === reason))

/**
 * The steps the run's own history shows as done, then the current one. Before the
 * stop, and when AWS's reply to it was lost, the current step is run.message.
 */
export function stepsOf({ run, history }: Pick<ApprovalDetail, 'run' | 'history'>): Step[] {
  if (!run) return []
  const steps: Step[] = []
  if (eventOf(history, 'precheck.passed')) steps.push({ title: 'Checks passed', body: 'Still running, unchanged since approval, not busier, risk not higher, not protected.' })
  if (run.snapshot?.state === 'completed') {
    steps.push({ title: 'Snapshot of the root disk finished', body: dotted(run.snapshot.id, run.snapshot.sizeGb !== null && `${run.snapshot.sizeGb} GiB`, 'kept in your account until you delete it') })
  }
  const accepted = eventOf(history, 'step.succeeded', 'stop_instances')
  if (accepted) {
    steps.push({ title: 'Stop sent', body: `AWS accepted the stop request at ${timeOnly(accepted.createdAt)}.` })
    steps.push({ title: 'Confirming AWS reports it stopped', body: 'Checking the instance state · up to 30 minutes', current: true })
  } else if (eventOf(history, 'step.outcome_unknown', 'stop_instances')) {
    steps.push({ title: "Stop sent; AWS's reply was lost", body: run.message, current: true })
  } else {
    steps.push({ title: run.message, current: true })
  }
  return steps
}

/** Only what the approval's own history records. */
export function timelineOf({ approval, run, history }: ApprovalDetail): Array<{ at: string; text: string }> {
  const lines: Array<{ at: string; text: string }> = []
  const found = approval.evidence.finding?.evaluated_at
  if (found) lines.push({ at: found, text: 'The cost scan found it idle' })
  const started = eventOf(history, 'execution.started')
  // "Approve and stop instance" approves and applies at once: one line, as the mock has it.
  const together = started !== undefined && Date.parse(started.createdAt) - Date.parse(approval.approvedAt) < 60_000
  const by = (name: string | null | undefined) => (name ? ` by ${name}` : '')
  if (!together) lines.push({ at: approval.approvedAt, text: `Approved${by(approval.approvedBy.name)}` })
  for (const { event, reason, createdAt: at, actorName } of history) {
    if (event === 'execution.started') lines.push({ at, text: `${together ? 'Approved and applied' : 'Applied'}${by(actorName)}` })
    if (event === 'precheck.passed') lines.push({ at, text: 'Checks passed' })
    if (event === 'snapshot.state_changed' && reason === 'completed') lines.push({ at, text: `Snapshot ${run?.snapshot ? `${run.snapshot.id} ` : ''}finished` })
    if (event === 'step.succeeded' && reason === 'stop_instances') lines.push({ at, text: 'Stop sent; AWS accepted it' })
    if (event === 'step.outcome_unknown' && reason === 'stop_instances') lines.push({ at, text: "Stop sent; AWS's reply was lost" })
  }
  return lines
}

export function ApplyingPanel({ approval, name, phone, onEnded, onClose }: { approval: ListedApproval; name: string; phone: boolean; onEnded: () => void; onClose: () => void }) {
  const { data, isError, refetch } = useApprovalDetail(approval, true)
  const ended = data !== undefined && data.approval.status !== 'executing'
  // It ended after the list was last read: the list is read again.
  const listIsBehind = ended && approval.status === 'executing'
  useEffect(() => { if (listIsBehind) onEnded() }, [listIsBehind, onEnded])
  const tags = approval.evidence.tags
  return (
    <Panel
      label="Fix details, applying" phone={phone} onClose={onClose}
      pills={<>{!ended && <Pill color="violet">Applying</Pill>}<Pill color={RISK_PILL[approval.risk.level]}>{riskName(approval.risk)}</Pill></>}
      subtitle={dotted(name, approval.region, `AWS account …${approval.account.lastFour}`, tags?.environment, tags?.owner ?? tags?.team)}
    >
      {data ? <Applying detail={data} ended={ended} /> : isError ? <LoadFailed onRetry={() => refetch()} /> : <p role="status" style={{ margin: 0, fontSize: 13, color: '#64748B' }}>Loading…</p>}
    </Panel>
  )
}

function Applying({ detail, ended }: { detail: ApprovalDetail; ended: boolean }) {
  const { run, history } = detail
  const started = eventOf(history, 'execution.started')
  return (
    <>
      {started && <p style={{ margin: 0, fontSize: 13, color: '#334155' }}>Approved and applied{started.actorName && <> by <Strong>{started.actorName}</Strong></>} · {dateTime(started.createdAt)}</p>}
      {ended && run ? <Ended detail={detail} /> : (
        <>
          <div>
            <Heading gap={12}>Progress</Heading>
            <div aria-live="polite" style={{ display: 'flex', flexDirection: 'column', gap: 14, border: '1px solid #E2E8F0', borderRadius: 10, padding: '16px 18px' }}>
              {stepsOf(detail).map(({ title, body, current }) => (
                <div key={title} style={{ display: 'flex', gap: 12, alignItems: 'flex-start' }}>
                  <span style={{ marginTop: 2, flexShrink: 0 }}>
                    {current ? <Icon size={16} color="#6D28D9" width={2.5}><circle cx="12" cy="12" r="8" strokeDasharray="4 3" /></Icon> : <Icon size={16} color="#047857" width={2.5}>{TICK}</Icon>}
                  </span>
                  <div>
                    <p style={{ margin: '0 0 2px', fontSize: 14, fontWeight: 600, color: current ? '#5B21B6' : '#0F172A' }}>{title}</p>
                    {body && <p style={{ margin: 0, fontSize: 13, color: '#64748B', lineHeight: 1.5 }}>{body}</p>}
                  </div>
                </div>
              ))}
            </div>
            <p style={{ margin: '10px 0 0', fontSize: 12, color: '#64748B' }}>You can close this panel; it keeps going. If AWS doesn&apos;t report the instance stopped within the confirmation window, this shows &quot;Couldn&apos;t confirm&quot; and asks you to check it in AWS.</p>
          </div>
          <GreyBox title="Need to stop this?">Pause remediation from the main page. A fix that hasn&apos;t sent its stop yet is cancelled; a stop already sent to AWS can&apos;t be called back.</GreyBox>
        </>
      )}
      <div>
        <Heading>Timeline</Heading>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8, fontSize: 13, color: '#334155' }}>
          {timelineOf(detail).map(({ at, text }, i) => <p key={i} style={{ margin: 0 }}><Strong>{dateTime(at)}</Strong> · {text}</p>)}
        </div>
      </div>
    </>
  )
}

/** It ended while the panel was open: the same result the list shows, from the same table. */
function Ended({ detail: { approval, run } }: { detail: ApprovalDetail }) {
  if (!run) return null
  const outcome = outcomeOf(run.code)
  const kept = run.snapshot && ['pending', 'completed'].includes(run.snapshot.state) ? run.snapshot.id : null
  return (
    <div role="status" style={{ border: '1px solid #E2E8F0', borderRadius: 10, padding: '16px 18px' }}>
      <StatusLine tone={outcome.tone}>{outcomeTitle(outcome, run.finishedAt)}</StatusLine>
      <p style={{ margin: 0, fontSize: 13, color: '#475569', lineHeight: 1.5 }}>{fixedBody(outcome, kept) ?? inPlanName(run.message)}</p>
      {outcome.action === 'aws_console' && <div style={{ marginTop: 12 }}><ConsoleLink approval={approval} /></div>}
    </div>
  )
}
