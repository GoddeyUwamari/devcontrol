'use client'

import { useCallback, useState, type ReactNode } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { NotConnectedCard } from '@/components/aws/not-connected'
import { PlanLoadingState, WorkspaceLoadError } from '@/components/plan/plan-status'
import { isLowActivityFinding } from '@/lib/finding-display'
import { useCurrentRole } from '@/lib/hooks/use-current-role'
import { usePlan } from '@/lib/hooks/use-plan'
import { PLAN_DISPLAY_NAME } from '@/lib/plan/plan-names'
import { SEE_PLANS, tierRequiredOf } from '@/lib/plan/tier-required'
import { usePlanNotice } from '@/lib/plan/use-plan-notice'
import { logError } from '@/lib/safe-log'
import awsAccountsService from '@/lib/services/aws-accounts.service'
import { awsResourcesService, type AWSResource } from '@/lib/services/aws-resources.service'
import { costRecommendationsService } from '@/lib/services/cost-recommendations.service'
import { failureOf, isNotEnabled, remediationApprovalsService, type ApprovalList, type ListedApproval } from '@/lib/services/remediation-approvals.service'
import { ApplyingPanel, ReviewPanel, SOMETHING_WRONG, type ApproveChoice } from './_components/fix-panel'
import { ApprovalRow, AwaitingRow, ManualRow, OtherRegionRow } from './_components/fix-rows'
import { RecentActivity } from './_components/recent-activity'
import { HowItWorks, SafetyRules, WhatDevControlCanDo } from './_components/static-sections'
import { Banner, Button, CARD, EYEBROW, Icon, INFO, LoadFailed, LOCK, Notice, PAUSE, REFRESH, SHIELD, useIsPhone, WARNING } from './_components/ui'
import {
  allFromRun, checkedAt, COST_OPTIMIZATION_HREF, dateTime, idleFindingOf, inventoryOf, isAwaiting, lastCompletedRun, lastFour, resourceIn, roleStateOf, whoseOf, withinRecentDays,
  type IdleFinding, type RoleState,
} from './_lib/model'
import { inPlanName, place, PLAN_SENTENCE, type Tab } from './_lib/outcomes'
import { APPROVALS_KEY, POLL_MS } from './_lib/queries'

/** The shared Cost Optimization query (the same cache entry): its limit is that page's. */
const FINDINGS_LIMIT = 100
/** Rows of "Fixes you apply yourself" shown here; Cost Optimization has them all. */
const MANUAL_SHOWN = 10
const INVENTORY_LIMIT = 1000
/** backend homeRegionOf: an account stored without a Region is this one's. */
const DEFAULT_REGION = 'us-east-1'

const TITLE = 'Auto-Remediation'
const SUBTITLE = 'Stop idle EC2 instances after you approve it, then check AWS reports them stopped. Every other fix is yours to apply; DevControl explains what it found.'

const TABS: Array<{ key: Tab; label: string; phoneLabel: string }> = [
  { key: 'awaiting', label: 'Awaiting approval', phoneLabel: 'Awaiting' },
  { key: 'approved', label: 'Approved', phoneLabel: 'Approved' },
  { key: 'applying', label: 'Applying', phoneLabel: 'Applying' },
  { key: 'stopped', label: 'Stopped', phoneLabel: 'Stopped' },
  { key: 'not_stopped', label: 'Not stopped', phoneLabel: 'Not stopped' },
  { key: 'couldnt_confirm', label: "Couldn't confirm", phoneLabel: "Couldn't confirm" },
  { key: 'ended', label: 'Ended', phoneLabel: 'Ended' },
]
/** The phone board draws four tabs; the rest are behind "More". */
const PHONE_TABS = 4

const ROLE_TITLES = { not_set_up: "Remediation role isn't set up", attention: 'Remediation role needs attention' } as const

export default function RemediationPage() {
  const plan = usePlan()
  const role = useCurrentRole()
  const phone = useIsPhone()
  // Only a known Enterprise plan loads anything of the approvals; unknown is never treated as free.
  const entitled = plan.isKnown && plan.isEnterprise

  // The server's connection state (the same query and cache entry as Costs and Cost Optimization).
  const accounts = useQuery({
    queryKey: ['aws-accounts'], queryFn: awsAccountsService.getAccountsAndConnection, staleTime: 30_000, refetchOnWindowFocus: false, enabled: plan.isKnown,
  })
  const list = useQuery<ApprovalList>({
    queryKey: [...APPROVALS_KEY, 'list'],
    queryFn: remediationApprovalsService.list,
    enabled: entitled,
    staleTime: 0,
    retry: (failures, error) => failures < 1 && failureOf(error).status === null,
    // Not once the server has refused for the plan, or applying isn't enabled.
    refetchInterval: (query) => (tierRequiredOf(query.state.error) || isNotEnabled(query.state.error) ? false : POLL_MS),
  })
  const tierRequired = tierRequiredOf(list.error)
  const planNotice = usePlanNotice(tierRequired)

  if (plan.status === 'loading') return <PlanLoadingState />
  if (plan.status === 'error') return <WorkspaceLoadError onRetry={plan.retry} />
  // Until the connection check answers: neither the plan lock, the card nor the page.
  if (accounts.isPending) return <PlanLoadingState />

  if (!entitled || tierRequired) {
    return (
      <Frame phone={phone}>
        <Header phone={phone} />
        {accounts.data?.connection === 'not_connected' ? <NotConnectedCard /> : (
          <section style={{ ...CARD, padding: '48px 24px', textAlign: 'center' }}>
            <div style={{ width: 48, height: 48, borderRadius: 12, background: '#F1F5F9', display: 'flex', alignItems: 'center', justifyContent: 'center', margin: '0 auto 16px' }}><Icon size={24} color="#64748B">{LOCK}</Icon></div>
            <h2 style={{ margin: '0 0 4px', fontSize: 14, fontWeight: 600 }}>{planNotice?.text ?? `Available on ${PLAN_DISPLAY_NAME.enterprise}`}</h2>
            {!planNotice && <p style={{ margin: 0, fontSize: 13, color: '#475569', lineHeight: 1.55 }}>{PLAN_SENTENCE}</p>}
            {/* True until switch-on (U-4, M-1): goes with the other "coming later" texts when the flags are turned on. */}
            <p style={{ margin: '4px 0 0', fontSize: 13, color: '#475569', lineHeight: 1.55 }}>Applying fixes from DevControl is coming later and will need your explicit approval and a separate permission.</p>
            {planNotice?.note && <p style={{ margin: 0, fontSize: 13, color: '#475569' }}>{planNotice.note}</p>}
            {(!planNotice || planNotice.link) && <PrimaryLink {...(planNotice?.link ?? SEE_PLANS)} />}
          </section>
        )}
      </Frame>
    )
  }
  if (list.isPending) return <PlanLoadingState />
  const notEnabled = isNotEnabled(list.error)
  if (accounts.isError || (list.data === undefined && !notEnabled)) {
    return (
      <Frame phone={phone}>
        <Header phone={phone} />
        <LoadFailed onRetry={() => { accounts.refetch(); list.refetch() }} />
      </Frame>
    )
  }
  const account = accounts.data.accounts.find((a) => a.status === 'active')
  return (
    <Fixes
      phone={phone} role={role} connection={accounts.data.connection}
      account={accounts.data.connection === 'connected' && account ? { lastFour: lastFour(account.account_id), region: account.region || DEFAULT_REGION } : null}
      list={notEnabled ? null : list.data ?? null}
    />
  )
}

// ─── The page, on the plan ──────────────────────────────────────────────────

type Open = { kind: 'review'; findingId: string } | { kind: 'applying'; approvalId: string } | null
/** What the last action answered. `title` is N-5's, only for an Apply that was refused. */
interface Message { title?: string; text: string; code?: string | null; at?: number }

function Fixes({ phone, role, connection, account, list }: {
  phone: boolean
  role: string | null
  connection: 'connected' | 'not_connected' | 'ambiguous'
  account: { lastFour: string | null; region: string } | null
  /** Null: the approvals aren't enabled on this server. */
  list: ApprovalList | null
}) {
  const queries = useQueryClient()
  const [tab, setTab] = useState<Tab | null>(null)
  const [moreTabs, setMoreTabs] = useState(false)
  const [open, setOpen] = useState<Open>(null)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<Message | null>(null)

  const connected = connection === 'connected'
  const enabled = list?.applyingEnabled === true
  const canApprove = role === 'owner' || role === 'admin'

  const pause = useQuery({ queryKey: [...APPROVALS_KEY, 'pause'], queryFn: remediationApprovalsService.pauseState, enabled: list !== null, staleTime: 0, refetchInterval: 6 * POLL_MS })
  const access = useQuery({ queryKey: [...APPROVALS_KEY, 'access'], queryFn: remediationApprovalsService.access, enabled: enabled && connected, staleTime: 60_000 })
  // Every open EC2 finding: the shared list below is cut by savings, and these may have none.
  const ec2Findings = useQuery({
    queryKey: ['cost-recommendations', 'ACTIVE', 'EC2'], queryFn: () => costRecommendationsService.getAll({ status: 'ACTIVE', resourceType: 'EC2' }), enabled: connected, staleTime: 60_000,
  })
  const findings = useQuery({
    queryKey: ['cost-recommendations', 'ACTIVE', FINDINGS_LIMIT], queryFn: () => costRecommendationsService.getAll({ status: 'ACTIVE', limit: FINDINGS_LIMIT }), enabled: connected, staleTime: 60_000,
  })
  // Extras: names and tags, and the last scan's time. Without them the page says less, never something else.
  const runs = useQuery({ queryKey: ['cost-analysis-runs', 'all', 5], queryFn: () => costRecommendationsService.getAnalysisRuns(5, 'all'), enabled: connected, staleTime: 60_000 })
  const inventoryQuery = useQuery({
    queryKey: ['aws-resources', 'remediation'],
    queryFn: async () => {
      const pages = await Promise.all(['ec2', 'ebs'].map((resource_type) => awsResourcesService.getAll({ resource_type, limit: INVENTORY_LIMIT }) as Promise<{ resources: AWSResource[] }>))
      return pages.flatMap((page) => page.resources)
    },
    staleTime: 60_000,
  })

  const refreshAll = useCallback(() => {
    for (const queryKey of [APPROVALS_KEY, ['cost-recommendations'], ['cost-analysis-runs'], ['aws-resources', 'remediation'], ['aws-accounts']]) queries.invalidateQueries({ queryKey })
  }, [queries])
  const refreshApprovals = useCallback(() => queries.invalidateQueries({ queryKey: APPROVALS_KEY }), [queries])
  const reviewGone = useCallback(() => { setOpen(null); refreshAll() }, [refreshAll])

  const needed = [...(list ? [pause] : []), ...(enabled && connected ? [access] : []), ...(connected ? [ec2Findings, findings] : [])]
  if (needed.some((q) => q.data === undefined && q.isError)) {
    return <Frame phone={phone}><Header phone={phone} /><LoadFailed onRetry={refreshAll} /></Frame>
  }
  if (needed.some((q) => q.isPending)) return <PlanLoadingState />

  const now = new Date()
  const inventory = inventoryOf(inventoryQuery.data ?? [])
  const paused = pause.data?.paused === true
  // When the pause was last read as over. "Applying is paused" is said only until then.
  const notPausedAt = pause.data?.paused === false ? pause.dataUpdatedAt : 0
  const roleState: RoleState | null = access.data ? roleStateOf(access.data) : null
  const approvals = list?.approvals ?? []
  const canApply = enabled && connected && canApprove && !paused && roleState?.kind === 'ready'

  // Awaiting approval, or a Region DevControl can't apply in. With applying off, every fix is the user's own.
  const idle = (ec2Findings.data ?? []).flatMap((finding) => idleFindingOf(finding) ?? [])
  const inRegion = (finding: IdleFinding) => finding.region === account?.region
  const awaiting = enabled && connected ? idle.filter((finding) => inRegion(finding) && isAwaiting(finding, approvals, now)) : []
  const otherRegion = enabled ? idle.filter((finding) => !inRegion(finding)) : []
  const manual = (findings.data ?? []).filter((finding) => !enabled || !isLowActivityFinding(finding))
  const manualCount = otherRegion.length + manual.length
  const manualCut = (findings.data ?? []).length >= FINDINGS_LIMIT

  const placed = approvals.map((approval) => ({ approval, place: place(approval) }))
  const inTab = (key: Tab) => placed.filter((p) => p.place.tab === key).map((p) => p.approval)
  // The list is the newest 200 approvals; what an older one would add isn't known.
  const atLeast = (n: number) => `${n}${list?.truncated ? '+' : ''}`
  const countOf = (key: Tab) => (key === 'awaiting' ? String(awaiting.length) : atLeast(inTab(key).length))
  const recently = (rows: ListedApproval[]) => rows.filter((a) => withinRecentDays(a.run?.finishedAt ?? a.closedAt, now)).length

  const tabs = enabled && connected ? TABS : TABS.filter(({ key }) => key !== 'awaiting')
  const currentTab = tab !== null && tabs.some(({ key }) => key === tab) ? tab : (enabled && connected ? 'awaiting' : tabs.find(({ key }) => inTab(key).length > 0)?.key ?? 'approved')
  // With nothing to offer and nothing ever approved, there is no list to show.
  const showList = (enabled && connected) || approvals.length > 0

  const nameOf = (approval: ListedApproval) =>
    idle.find((f) => f.resourceId === approval.resourceId && f.region === approval.region)?.name
    ?? (resourceIn(inventory, approval.resourceId, approval.region)?.resource_name || approval.resourceId)

  const act = async (work: () => Promise<void>) => {
    setBusy(true)
    setMessage(null)
    try {
      await work()
    } catch (error) {
      logError('[Remediation] action failed', error)
      const { sentence, code } = failureOf(error)
      setMessage({ text: sentence ?? SOMETHING_WRONG, code, at: Date.now() })
    } finally {
      await refreshApprovals()
      setBusy(false)
    }
  }

  /** Apply, then the approval as the server has it now: that decides what is said, not the failed request alone. */
  const apply = async (id: string) => {
    let failure: unknown = null
    try {
      await remediationApprovalsService.apply(id)
    } catch (error) {
      logError('[Remediation] apply failed', error)
      failure = error
    }
    const read = await queries.fetchQuery({ queryKey: [...APPROVALS_KEY, 'list'], queryFn: remediationApprovalsService.list, staleTime: 0 }).catch(() => null)
    // Why it was refused can be the role or a pause since this page was read.
    for (const part of ['access', 'pause']) queries.invalidateQueries({ queryKey: [...APPROVALS_KEY, part] })
    const current = read?.approvals.find((a) => a.id === id)
    if (failure === null || current?.status === 'executing') {
      setTab('applying')
      setOpen({ kind: 'applying', approvalId: id })
      return
    }
    setTab(current ? place(current).tab : 'approved')
    const { code, sentence, status } = failureOf(failure)
    // Used or revoked elsewhere: its row says what happened. The sentence would speak for that run too.
    if (code === 'APPROVAL_NOT_USABLE') return
    // No answer at all, and it isn't known whether it started.
    if (status === null && !current) return setMessage({ text: SOMETHING_WRONG })
    const stays = current?.status === 'approved' ? ' The approval stays until it expires.' : ''
    setMessage({ title: "Couldn't apply this fix", text: `${sentence ?? SOMETHING_WRONG}${stays}`, code, at: Date.now() })
  }

  const revoke = (id: string) => act(async () => {
    try {
      await remediationApprovalsService.revoke(id)
    } catch (error) {
      if (failureOf(error).code !== 'APPROVAL_NOT_USABLE') throw error
      // As in apply: its row says what happened, and the sentence would speak for that run too (P3-2).
      logError('[Remediation] revoke refused', error)
      const read = await queries.fetchQuery({ queryKey: [...APPROVALS_KEY, 'list'], queryFn: remediationApprovalsService.list, staleTime: 0 }).catch(() => null)
      const current = read?.approvals.find((a) => a.id === id)
      if (current) setTab(place(current).tab)
    }
  })

  const applyNow = async (id: string) => {
    setBusy(true)
    setMessage(null)
    try { await apply(id) } finally { setBusy(false) }
  }

  const approve = async (findingId: string, choice: ApproveChoice, confirm?: string) => {
    setMessage(null)
    let id: string
    try {
      id = (await remediationApprovalsService.approve(findingId, confirm)).id
    } catch (error) {
      if (failureOf(error).code !== 'CONFIRMATION_REQUIRED') refreshApprovals()
      throw error
    }
    setOpen(null)
    if (choice === 'approve_and_stop') return applyNow(id)
    setTab('approved')
    await refreshApprovals()
  }

  const reviewAgain = (approval: ListedApproval) => {
    const finding = awaiting.find((f) => f.resourceId === approval.resourceId && f.region === approval.region)
    return finding && canApprove ? () => setOpen({ kind: 'review', findingId: finding.id }) : null
  }

  const lastRun = lastCompletedRun(runs.data ?? [])
  const reviewing = open?.kind === 'review' ? idle.find((f) => f.id === open.findingId) : undefined
  const applying = open?.kind === 'applying' ? approvals.find((a) => a.id === open.approvalId) : undefined
  const canPause = canApprove && list !== null && !paused && ((enabled && connected) || inTab('applying').length > 0)
  const pauseNow = () => act(remediationApprovalsService.pause)

  return (
    <Frame phone={phone}>
      <Header
        phone={phone}
        lastScan={lastRun && `Last scan ${dateTime(lastRun.completed_at as string)}${allFromRun(awaiting, lastRun) ? ' · fixes use evidence from that scan' : ''}`}
        actions={<>
          {canPause && <HeaderButton icon={PAUSE} disabled={busy} onClick={pauseNow}>Pause remediation</HeaderButton>}
          <HeaderButton icon={REFRESH} onClick={refreshAll}>Refresh</HeaderButton>
        </>}
      />
      {phone && <HowItWorks />}

      {paused && (
        <Banner
          look="violet" icon={PAUSE} title="Remediation is paused"
          action={role === 'owner' && <Button kind="primary" height={44} disabled={busy} onClick={() => act(remediationApprovalsService.resume)} style={{ padding: '0 16px' }}>Resume remediation</Button>}
        >
          {pause.data?.pausedAt && `Paused${pause.data.pausedBy ? ` by ${pause.data.pausedBy}` : ''} on ${dateTime(pause.data.pausedAt)}. `}
          DevControl won&apos;t apply anything until an owner resumes. Fixes that hadn&apos;t sent their stop were cancelled; a stop already sent to AWS can&apos;t be called back.
        </Banner>
      )}
      {connection === 'not_connected' ? <NotConnectedCard />
        : connection === 'ambiguous' ? <Notice title="More than one AWS account">Auto-Remediation works with one AWS account for now. Fixes are still listed in Cost Optimization.</Notice>
        : !enabled ? <Banner look="plain" icon={INFO} title="Applying fixes from DevControl isn't enabled for your workspace">You can apply every fix yourself. Nothing on this page changes your AWS account.</Banner>
        : <>
            {roleState && <RoleBanner state={roleState} phone={phone} now={now} busy={busy} onCheck={canApprove ? () => act(remediationApprovalsService.checkAccess) : null} onPause={phone && canPause ? pauseNow : null} />}
            {role !== null && !canApprove && <Banner look="plain" icon={INFO} title="You can view fixes but not approve them">Only workspace owners and admins can approve and apply fixes. Ask one of them, or apply a fix yourself.</Banner>}
          </>}
      {phone && canPause && roleState?.kind !== 'ready' && <div><Button disabled={busy} onClick={pauseNow}>Pause remediation</Button></div>}

      {message && !(message.code === 'PAUSED' && notPausedAt > (message.at ?? 0)) && <Notice alert title={message.title}>{inPlanName(message.text)}</Notice>}

      {showList && (
        <section aria-label="Counts" style={{ display: 'grid', gridTemplateColumns: `repeat(${phone ? 2 : 4}, minmax(0, 1fr))`, gap: phone ? 10 : 16 }}>
          <Tile phone={phone} label={phone ? 'Awaiting' : 'Awaiting approval'} value={String(awaiting.length)} note={phone ? 'Needs approval' : 'Eligible, no approval yet'} color={awaiting.length > 0 ? '#B45309' : undefined} />
          <Tile phone={phone} label={phone ? 'Approved' : 'Approved, not applied'} value={countOf('approved')} note={phone ? 'Expire after 24 h' : 'Approvals expire after 24 hours'} />
          <Tile phone={phone} label={phone ? 'Stopped' : 'Stopped by DevControl'} value={atLeast(recently(approvals.filter((a) => a.run?.code === 'stopped_by_devcontrol')))} note={phone ? 'By DevControl · 30 days' : 'Last 30 days · AWS reports it stopped'} />
          <Tile phone={phone} label="Couldn't confirm" value={atLeast(recently(inTab('couldnt_confirm')))} note={phone ? 'Check in AWS' : 'Last 30 days · check these in AWS'} />
        </section>
      )}

      {showList && (
        <section aria-labelledby="devcontrol-fixes" style={{ ...CARD, overflow: 'hidden' }}>
          <div style={{ display: phone ? 'block' : 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 12, padding: phone ? '14px 16px' : '16px 20px' }}>
            <h2 id="devcontrol-fixes" style={{ margin: phone ? '0 0 10px' : 0, fontSize: phone ? 16 : 15, fontWeight: 600 }}>Fixes DevControl can apply</h2>
            <Tabs phone={phone} tabs={tabs} current={currentTab} countOf={countOf} more={moreTabs} onMore={() => setMoreTabs(true)} onSelect={(key) => { setTab(key); setMessage(null) }} />
          </div>
          {currentTab === 'awaiting' ? (
            awaiting.length === 0 ? <NothingAwaiting /> : awaiting.map((finding) => (
              <AwaitingRow
                key={finding.id} finding={finding} whose={whoseOf(resourceIn(inventory, finding.resourceId, finding.region))} account={account?.lastFour ?? null}
                canApprove={canApprove} phone={phone} onOpen={() => { setMessage(null); setOpen({ kind: 'review', findingId: finding.id }) }}
              />
            ))
          ) : inTab(currentTab).map((approval) => (
            <ApprovalRow
              key={approval.id} approval={approval} name={nameOf(approval)} now={now} phone={phone} busy={busy}
              onApply={canApply && approval.approvedByYou ? () => applyNow(approval.id) : null}
              onRevoke={canApprove ? () => revoke(approval.id) : null}
              onReviewAgain={reviewAgain(approval)}
              onOpen={() => setOpen({ kind: 'applying', approvalId: approval.id })}
            />
          ))}
        </section>
      )}

      {connected && manualCount > 0 && (
        <section aria-labelledby="manual-fixes" style={{ ...CARD, overflow: 'hidden' }}>
          <div style={{ display: phone ? 'block' : 'flex', flexWrap: 'wrap', alignItems: 'baseline', justifyContent: 'space-between', gap: 8, padding: phone ? '14px 16px' : '16px 20px' }}>
            <h2 id="manual-fixes" style={{ margin: phone ? '0 0 4px' : 0, fontSize: phone ? 16 : 15, fontWeight: 600 }}>Fixes you apply yourself ({manualCount}{manualCut ? '+' : ''})</h2>
            <p style={{ margin: 0, fontSize: phone ? 13 : 12, color: '#64748B' }}>{phone ? "DevControl doesn't change these" : "DevControl doesn't change these. See each finding in Cost Optimization."}</p>
          </div>
          {otherRegion.map((finding) => <OtherRegionRow key={finding.id} finding={finding} whose={whoseOf(resourceIn(inventory, finding.resourceId, finding.region))} account={account?.lastFour ?? null} phone={phone} />)}
          {manual.slice(0, MANUAL_SHOWN).map((finding) => (
            <ManualRow key={finding.id} finding={finding} whose={whoseOf(resourceIn(inventory, finding.resourceId, finding.awsRegion ?? ''))} account={account?.lastFour ?? null} phone={phone} />
          ))}
          {(manual.length > MANUAL_SHOWN || manualCut) && (
            <div style={{ padding: '12px 20px', borderTop: '1px solid #F1F5F9' }}><a href={COST_OPTIMIZATION_HREF} style={{ fontSize: 13, color: '#6D28D9', textDecoration: 'none' }}>Go to Cost Optimization →</a></div>
          )}
        </section>
      )}

      {!phone && <RecentActivity approvals={approvals} nameOf={nameOf} now={now} />}
      <WhatDevControlCanDo phone={phone} />
      <SafetyRules phone={phone} />

      {reviewing && (
        <ReviewPanel
          key={reviewing.id} finding={reviewing} resource={resourceIn(inventory, reviewing.resourceId, reviewing.region)} account={account?.lastFour ?? null} canApprove={canApprove} phone={phone}
          blocked={roleState && roleState.kind !== 'ready' ? ROLE_TITLES[roleState.kind] : null}
          notPausedAt={notPausedAt} onApprove={(choice, confirm) => approve(reviewing.id, choice, confirm)} onGone={reviewGone} onClose={() => setOpen(null)}
        />
      )}
      {applying && <ApplyingPanel key={applying.id} approval={applying} name={nameOf(applying)} phone={phone} onEnded={refreshApprovals} onClose={() => setOpen(null)} />}
    </Frame>
  )
}

// ─── Parts ──────────────────────────────────────────────────────────────────

const Frame = ({ phone, children }: { phone: boolean; children: ReactNode }) => (
  <div style={{ background: 'var(--app-page-bg)', minHeight: '100vh', fontFamily: 'Inter, system-ui, sans-serif', lineHeight: 'normal', letterSpacing: 'normal', color: '#0F172A' }}>
    <div style={{ maxWidth: 1320, margin: '0 auto', padding: phone ? '24px 16px 32px' : '36px 56px 56px', boxSizing: 'border-box', display: 'flex', flexDirection: 'column', gap: phone ? 14 : 24 }}>{children}</div>
  </div>
)

function Header({ phone, lastScan, actions }: { phone: boolean; lastScan?: string | null; actions?: ReactNode }) {
  const arrow = <span style={{ color: '#CBD5E1' }}> → </span>
  return (
    <section style={{ display: 'flex', flexWrap: 'wrap', gap: 16, justifyContent: 'space-between', alignItems: 'flex-start' }}>
      <div style={{ minWidth: 0, flex: phone ? '1 1 100%' : '1 1 560px' }}>
        <h1 style={{ margin: '0 0 4px', fontSize: phone ? 22 : 24, fontWeight: 600, letterSpacing: '-0.01em' }}>{TITLE}</h1>
        <p style={{ margin: 0, fontSize: 14, color: '#475569', lineHeight: 1.5 }}>{SUBTITLE}</p>
        {!phone && <p style={{ margin: '8px 0 0', fontSize: 12, color: '#64748B', letterSpacing: '0.01em' }}>Recommend{arrow}Review{arrow}Approve{arrow}Apply{arrow}Verify <span style={{ color: '#CBD5E1' }}>·</span> Undo: start it again in the AWS console</p>}
        {!phone && lastScan && <p style={{ margin: '6px 0 0', fontSize: 12, color: '#64748B' }}>{lastScan}</p>}
      </div>
      {!phone && actions && <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>{actions}</div>}
    </section>
  )
}

const HeaderButton = ({ icon, children, ...rest }: { icon: ReactNode; children: ReactNode; disabled?: boolean; onClick: () => void }) => (
  <Button {...rest} style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}><Icon size={15} color="#64748B">{icon}</Icon>{children}</Button>
)

function PrimaryLink({ href, label }: { href: string; label: string }) {
  return <a href={href} style={{ display: 'inline-block', marginTop: 16, background: '#6D28D9', color: '#FFFFFF', borderRadius: 8, padding: '10px 14px', fontSize: 13, fontWeight: 600, textDecoration: 'none' }}>{label}</a>
}

function RoleBanner({ state, phone, now, busy, onCheck, onPause }: { state: RoleState; phone: boolean; now: Date; busy: boolean; onCheck: (() => void) | null; onPause: (() => void) | null }) {
  if (state.kind === 'not_set_up') {
    return (
      <Banner look="plain" icon={LOCK} title={ROLE_TITLES.not_set_up}>
        DevControl finds and explains fixes without changing your AWS account, and every other fix is yours to apply. To let DevControl stop idle EC2 instances after you approve it, add the optional remediation role. It can snapshot an instance&apos;s root disk, tag that snapshot as it&apos;s made, and stop the instance; it can&apos;t start, delete or change anything else. It&apos;s separate from your read-only connection, and you can delete it any time.
      </Banner>
    )
  }
  if (state.kind === 'attention') {
    return <Banner look="amber" icon={WARNING} title={ROLE_TITLES.attention} action={onCheck && <Button height={44} disabled={busy} onClick={onCheck}>Check again</Button>}>{state.problem}</Banner>
  }
  if (phone) {
    return (
      <section aria-label="Remediation role" style={{ ...CARD, padding: '14px 16px', display: 'flex', gap: 12, alignItems: 'flex-start' }}>
        <div style={{ width: 32, height: 32, borderRadius: 8, background: '#ECFDF5', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}><Icon size={16} color="#047857">{SHIELD}</Icon></div>
        <div>
          <p style={{ margin: '0 0 3px', fontSize: 15, fontWeight: 600 }}>Remediation role ready</p>
          <p style={{ margin: onPause ? '0 0 8px' : 0, fontSize: 13, color: '#475569', lineHeight: 1.55 }}>Separate from your read-only connection. It can snapshot an instance&apos;s root disk, tag that snapshot and stop the instance; it can&apos;t start, delete or change anything else.</p>
          {onPause && <button type="button" disabled={busy} onClick={onPause} style={{ border: 'none', background: 'transparent', padding: 0, fontSize: 14, color: '#6D28D9', fontFamily: 'inherit', cursor: 'pointer' }}>Pause remediation</button>}
        </div>
      </section>
    )
  }
  return (
    <section aria-label="Remediation role" style={{ background: '#F0FDF4', border: '1px solid #BBF7D0', borderRadius: 10, padding: '14px 18px', display: 'flex', gap: 12, alignItems: 'flex-start' }}>
      <Icon size={18} color="#15803D" style={{ flexShrink: 0, marginTop: 1 }}>{SHIELD}</Icon>
      <div style={{ flex: '1 1 auto', minWidth: 0 }}>
        <p style={{ margin: '0 0 4px', fontSize: 14, color: '#14532D' }}><strong style={{ fontWeight: 600 }}>Remediation role ready</strong>{state.lastCheckedAt && <span style={{ color: '#166534' }}> · checked {checkedAt(state.lastCheckedAt, now)}</span>}</p>
        <p style={{ margin: '0 0 4px', fontSize: 13, color: '#166534', lineHeight: 1.5 }}>Can snapshot an instance&apos;s root disk, tag that snapshot as it&apos;s made, and stop the instance. It can&apos;t start, delete or change anything else. Separate from your read-only connection.</p>
        <p style={{ margin: 0, fontSize: 12, color: '#166534', lineHeight: 1.5 }}>Approvals expire after 24 h · snapshot must finish within 6 h · 30-minute stop confirmation window · one attempt per approval · devcontrol:protect never changed</p>
      </div>
    </section>
  )
}

function Tile({ phone, label, value, note, color }: { phone: boolean; label: string; value: string; note: string; color?: string }) {
  return (
    <div style={{ ...CARD, padding: phone ? 14 : 20 }}>
      <p style={{ ...EYEBROW, margin: phone ? '0 0 6px' : '0 0 8px', ...(phone ? { fontSize: 12, letterSpacing: '0.06em' } : {}) }}>{label}</p>
      <p style={{ margin: phone ? '0 0 4px' : '0 0 6px', fontSize: phone ? 26 : 30, fontWeight: 700, lineHeight: 1, color }}>{value}</p>
      <p style={{ margin: 0, fontSize: 12, color: '#64748B' }}>{note}</p>
    </div>
  )
}

function Tabs({ phone, tabs, current, countOf, more, onMore, onSelect }: {
  phone: boolean; tabs: typeof TABS; current: Tab; countOf: (tab: Tab) => string; more: boolean; onMore: () => void; onSelect: (tab: Tab) => void
}) {
  const showAll = !phone || more || tabs.findIndex(({ key }) => key === current) >= PHONE_TABS
  return (
    <div role="group" aria-label="Fixes by state" style={phone ? { display: 'flex', gap: 6, overflowX: 'auto' } : { display: 'flex', background: '#F1F5F9', borderRadius: 8, padding: 3, gap: 2, flexWrap: 'wrap' }}>
      {(showAll ? tabs : tabs.slice(0, PHONE_TABS)).map(({ key, label, phoneLabel }) => {
        const on = key === current
        return (
          <button
            key={key} type="button" aria-pressed={on} onClick={() => onSelect(key)}
            style={phone
              ? { minHeight: 36, border: on ? 'none' : '1px solid #E2E8F0', background: on ? '#0F172A' : '#FFFFFF', color: on ? '#FFFFFF' : '#475569', borderRadius: 999, padding: '0 14px', fontSize: 13, fontWeight: on ? 600 : 400, fontFamily: 'inherit', whiteSpace: 'nowrap', cursor: 'pointer' }
              : { border: 'none', background: on ? '#FFFFFF' : 'transparent', borderRadius: 6, padding: '7px 12px', fontSize: 12, fontWeight: on ? 600 : 400, color: on ? '#0F172A' : '#475569', fontFamily: 'inherit', boxShadow: on ? '0 1px 2px rgba(15,23,42,0.08)' : 'none', cursor: 'pointer' }}
          >
            {phone ? phoneLabel : label} ({countOf(key)})
          </button>
        )
      })}
      {!showAll && <button type="button" onClick={onMore} style={{ minHeight: 36, border: '1px solid #E2E8F0', background: '#FFFFFF', color: '#475569', borderRadius: 999, padding: '0 14px', fontSize: 13, fontFamily: 'inherit', whiteSpace: 'nowrap', cursor: 'pointer' }}>More</button>}
    </div>
  )
}

const NothingAwaiting = () => (
  <div style={{ padding: '22px 24px', borderTop: '1px solid #F1F5F9' }}>
    <p style={{ margin: '0 0 4px', fontSize: 14, fontWeight: 600 }}>No fixes awaiting approval</p>
    <p style={{ margin: '0 0 12px', fontSize: 13, color: '#475569', lineHeight: 1.55 }}>When the cost scan finds an idle EC2 instance DevControl can stop, it appears here, ready for approval.</p>
    <a href={COST_OPTIMIZATION_HREF} style={{ display: 'inline-block', background: '#6D28D9', color: '#FFFFFF', borderRadius: 8, padding: '10px 14px', fontSize: 13, fontWeight: 600, textDecoration: 'none' }}>Go to Cost Optimization →</a>
  </div>
)
