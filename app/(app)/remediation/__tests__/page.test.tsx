/**
 * /remediation, every state of the locked mock (remediation-v3.5-locked) from the
 * backend's answers, through the real services (axios stubbed). Board names are the mock's.
 */
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { api } from '@/lib/api'
import { describePlanStates, renderWithKnownPlan, type Tier } from '@/lib/contexts/__tests__/org-load-harness'
import { axiosError, tierRequiredBody } from '@/lib/plan/__tests__/tier-required-fixture'
import { tokenManager } from '@/lib/services/auth.service'
import RemediationPage from '../page'
import {
  ago, answer, applyingApproval, approval, BACKEND_SENTENCE, detailRun, ended, HOUR, idleFinding, MINUTE, preview, refuse, run, runHistory, world, type Reply, type World,
} from './fixtures'

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn(), back: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => '/remediation',
  useSearchParams: () => new URLSearchParams(),
}))

const BASE = '/api/remediation-approvals'
/** backend services/remediation-approvals/prechecks.ts, refusalSentence('paused'). */
const PAUSED_SENTENCE = 'Applying is paused for this workspace. After it is resumed, a new approval is needed. No change was made in AWS.'
/** The same file, refusalSentence('plan_not_eligible'), and what a person reads: the plan card's line (P3-1). */
const PLAN_REFUSED = 'Applying needs the Enterprise plan. No change was made in AWS.'
const PLAN_SHOWN = 'Auto-Remediation is part of the Revenue Protection plan. No change was made in AWS.'
/** Main's own sentence on the plan card, kept until switch-on (U-4, M-1). */
const COMING_LATER = 'Applying fixes from DevControl is coming later and will need your explicit approval and a separate permission.'
const PAUSED = { paused: true, pausedBy: 'Goddey', pausedAt: ago(MINUTE) }
const NOT_PAUSED = { paused: false, pausedBy: null, pausedAt: null }
const calls: Array<{ method: string; url: string; body: unknown }> = []
const made = (method: string, path: string) => calls.filter((c) => c.method === method && c.url.split('?')[0] === path)

function serve(w: World) {
  calls.length = 0
  const respond = async (method: string, url: string, body?: unknown) => {
    calls.push({ method, url, body })
    const reply = answer(w, method, url)
    if (!reply) throw new Error(`unexpected ${method} ${url}`)
    if (reply.status === 0) throw new Error('Network Error')
    if (reply.status >= 400) throw axiosError(reply.status, reply.body)
    return { data: reply.body } as never
  }
  vi.spyOn(api, 'get').mockImplementation((url: string) => respond('GET', url))
  vi.spyOn(api, 'post').mockImplementation((url: string, body?: unknown) => respond('POST', url, body))
}

async function show(over: Partial<World> = {}, role = 'owner', tier: Tier = 'enterprise') {
  const w = world(over)
  serve(w)
  vi.spyOn(tokenManager, 'getCurrentRole').mockReturnValue(role)
  await renderWithKnownPlan(<RemediationPage />, tier)
  await screen.findByRole('heading', { name: 'Auto-Remediation' })
  return w
}
const click = (element: HTMLElement) => act(async () => { fireEvent.click(element) })
const button = (name: string | RegExp) => screen.getByRole('button', { name })
const noButton = (name: string | RegExp) => expect(screen.queryByRole('button', { name })).toBeNull()
const openTab = (label: string) => click(button(new RegExp(`^${label} \\(`)))
const row = () => screen.getByTestId('fix-row')
const openReview = async () => { await click(button('Review')); return screen.findByRole('dialog', { name: 'Fix details' }) }
const tick = () => click(screen.getByRole('checkbox'))

beforeEach(() => {
  localStorage.clear()
  for (const method of ['log', 'warn', 'error'] as const) vi.spyOn(console, method).mockImplementation(() => {})
})
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

describe('Main', () => {
  it('lists the fix awaiting approval, the fixes to apply yourself, and says no price', async () => {
    await show()
    expect(row()).toHaveTextContent('worker-batch · t3.large · us-east-1 · CPU under 2% for 30 days · evidence from')
    expect(row()).toHaveTextContent('AWS account …9012 · staging · owner: Data team')
    expect(row()).toHaveTextContent('No price')
    expect(row()).not.toHaveTextContent(/(Low|Medium|High) risk/)
    expect(screen.getByRole('heading', { name: 'Fixes you apply yourself (2)' })).toBeTruthy()
    const [volume, ip] = screen.getAllByTestId('manual-row')
    expect(volume).toHaveTextContent('Delete unattached EBS volume')
    expect(volume).toHaveTextContent('data-old-2 · 200 GiB gp2 · us-east-1')
    expect(volume).toHaveTextContent('production · owner: Platform team')
    expect(volume).toHaveTextContent('$20.00/mo')
    expect(ip).toHaveTextContent('Not attached to anything · us-east-1')
    expect(ip).not.toHaveTextContent('no owner')
    expect(screen.getByText(/fixes use evidence from that scan/)).toBeTruthy()
    expect(document.body).not.toHaveTextContent('123456789012')
  })
  it('reads nothing live from AWS until a fix is opened', async () => {
    await show()
    expect(calls.some((c) => c.url.includes('/preview'))).toBe(false)
    await openReview()
    expect(made('GET', `${BASE}/findings/finding-1/preview`)).toHaveLength(1)
  })
  it('B: nothing awaiting approval', async () => {
    await show({ findings: [] })
    expect(screen.getByText('No fixes awaiting approval')).toBeTruthy()
  })
  it('recent activity comes from the approvals and their history', async () => {
    const stopped = ended('stopped_by_devcontrol')
    await show({ approvals: [stopped], details: { 'approval-1': { run: detailRun({ code: 'stopped_by_devcontrol', confirmedStoppedAt: ago(6 * HOUR - 11 * MINUTE) }), history: runHistory('accepted') } } })
    const activity = screen.getByRole('region', { name: 'Recent activity' })
    await waitFor(() => expect(activity).toHaveTextContent('AWS reported it stopped 4 minutes after the stop was sent'))
    expect(activity).toHaveTextContent('Approved and applied')
    expect(activity).toHaveTextContent('by Goddey · snapshot snap-0a1b2c3d taken first')
  })
  it('L-1: recent activity says a snapshot was taken first only once the run proves it finished', async () => {
    const running = (id: string, status: string) => applyingApproval({ id, run: run({ state: 'running', status, code: null, finishedAt: null, snapshotId: `snap-${id}` }) })
    await show({ approvals: [running('making', 'in_progress'), running('stopping', 'stop_accepted'), ended('snapshot_timeout', { snapshotId: 'snap-late' }, { id: 'late' })] })
    const activity = screen.getByRole('region', { name: 'Recent activity' })
    expect(within(activity).getAllByText('Approved and applied')).toHaveLength(3)
    expect(activity).toHaveTextContent('snapshot snap-stopping taken first')
    expect(activity).not.toHaveTextContent('snap-making')
    expect(activity).not.toHaveTextContent('snap-late')
  })
  it('says a count is a minimum when the list was cut', async () => {
    await show({ approvals: [ended('stopped_by_devcontrol')], truncated: true })
    expect(button('Stopped (1+)')).toBeTruthy()
  })
})

describe('setup and access', () => {
  it('A1: role not set up, and nothing to approve with', async () => {
    await show({ access: { status: 'not_set_up', statusCode: null, lastCheckedAt: null } })
    expect(screen.getByText("Remediation role isn't set up")).toBeTruthy()
    noButton('Check again')
    const panel = await openReview()
    await within(panel).findByText('Where and whose')
    noButton('Approve and stop instance')
    noButton('Approve only')
  })
  it('A1b: role needs attention, with its problem and Check again', async () => {
    await show({ access: { status: 'policy_mismatch', statusCode: 'policy_differs', lastCheckedAt: ago(HOUR) }, approvals: [approval()] })
    expect(screen.getByText(/no longer matches DevControl's template, so DevControl won't apply anything with it/)).toBeTruthy()
    await openTab('Approved')
    noButton('Apply now')
    expect(button('Revoke')).toBeTruthy()
    await click(button('Check again'))
    expect(made('POST', `${BASE}/access/check`)).toHaveLength(1)
  })
  it.each([
    ['the server says it is off for the workspace', { applyingEnabled: false }],
    ['the approvals are off on the server', { replies: { [`GET ${BASE}`]: refuse(503, 'REMEDIATION_APPROVALS_NOT_ENABLED', 'not enabled') } }],
  ])('A2: no apply control anywhere and no reason, when %s', async (_name, over) => {
    await show(over)
    expect(screen.getByText("Applying fixes from DevControl isn't enabled for your workspace")).toBeTruthy()
    for (const name of ['Review', 'Apply now', 'Approve only', 'Approve and stop instance', 'Pause remediation', 'Check again']) noButton(name)
    // The idle instance is the user's own to apply.
    expect(screen.getByRole('heading', { name: 'Fixes you apply yourself (3)' })).toBeTruthy()
    expect(document.body).not.toHaveTextContent(/allowlist|turned on for this workspace|REMEDIATION_/)
  })
  it.each(['member', 'viewer'])('A3, S-1b, M-5: a %s can look but has no control', async (role) => {
    await show({}, role)
    expect(screen.getByText('You can view fixes but not approve them')).toBeTruthy()
    expect(row()).toHaveTextContent('Risk is checked when an owner or admin reviews it.')
    for (const name of ['Review', 'Pause remediation', 'Check again']) noButton(name)
    await click(within(row()).getByRole('button'))
    const panel = screen.getByRole('dialog')
    expect(panel).toHaveTextContent('Owners and admins can approve this fix.')
    expect(within(panel).getAllByRole('button')).toHaveLength(1)
    expect(calls.some((c) => c.url.includes('/preview'))).toBe(false)
  })
  it('A4: another Region is said on that fix only', async () => {
    await show({ findings: [idleFinding(), idleFinding({ id: 'finding-hk', resource_id: 'i-0hk', resource_name: 'worker-hk', aws_region: 'ap-east-1' })] })
    const fixes = screen.getAllByTestId('fix-row')
    expect(fixes).toHaveLength(2)
    expect(fixes[0]).not.toHaveTextContent("Can't be applied")
    expect(fixes[1]).toHaveTextContent("DevControl can't apply fixes in ap-east-1 yet. You can apply it yourself.")
  })
  it.each([['owner', true], ['admin', false]])('P: paused, and an %s resuming is %s', async (role, resumes) => {
    await show({ pause: { paused: true, pausedBy: 'Goddey', pausedAt: ago(HOUR) }, approvals: [approval()] }, role)
    expect(screen.getByText('Remediation is paused')).toBeTruthy()
    expect(screen.getByText(/^Paused by Goddey on /)).toBeTruthy()
    noButton('Pause remediation')
    await openTab('Approved')
    noButton('Apply now')
    expect(screen.queryByRole('button', { name: 'Resume remediation' }) !== null).toBe(resumes)
    if (resumes) { await click(button('Resume remediation')); expect(made('POST', `${BASE}/resume`)).toHaveLength(1) }
  })
  it('an admin can pause', async () => {
    await show({}, 'admin')
    await click(button('Pause remediation'))
    expect(made('POST', `${BASE}/pause`)).toHaveLength(1)
  })
  it('M-6: no account, or more than one', async () => {
    await show({ connection: 'ambiguous' })
    expect(screen.getByText('Auto-Remediation works with one AWS account for now. Fixes are still listed in Cost Optimization.')).toBeTruthy()
    noButton('Review')
  })
  it('M-6: a second account connected since is that board, not "not set up"', async () => {
    const w = await show({ replies: { [`GET ${BASE}/access`]: refuse(409, 'MORE_THAN_ONE_ACCOUNT', 'More than one.') } })
    expect(await screen.findByText("Couldn't load fixes")).toBeTruthy()
    expect(screen.queryByText("Remediation role isn't set up")).toBeNull()
    w.connection = 'ambiguous'
    await click(button('Try again'))
    expect(await screen.findByText('More than one AWS account')).toBeTruthy()
  })
  it('M-6: not connected', async () => {
    await show({ connection: 'not_connected' })
    expect(screen.getByRole('link', { name: /connect/i })).toBeTruthy()
    expect(calls.some((c) => c.url.startsWith('/api/cost-recommendations'))).toBe(false)
  })
  it('M-6: a failed load is an error with Try again, never empty', async () => {
    let fail = true
    await show({ replies: { [`GET ${BASE}`]: () => (fail ? { status: 500, body: {} } : { status: 200, body: { success: true, data: { applyingEnabled: true, approvals: [], truncated: false } } }) } })
    expect(await screen.findByText("Couldn't load fixes")).toBeTruthy()
    expect(screen.queryByText('No fixes awaiting approval')).toBeNull()
    fail = false
    await click(button('Try again'))
    expect(await screen.findByTestId('fix-row')).toBeTruthy()
  })
  it('a server refusal for the plan is the plan card, not an error', async () => {
    await show({ replies: { [`GET ${BASE}`]: { status: 402, body: tierRequiredBody('enterprise') } } })
    expect(screen.getByText('This feature is on the Revenue Protection plan.')).toBeTruthy()
    expect(screen.queryByText("Couldn't load fixes")).toBeNull()
    expect(screen.getByText(COMING_LATER)).toBeTruthy()
  })
  it('M-1: below the plan, the card says applying is coming later', async () => {
    await show({}, 'owner', 'free')
    expect(screen.getByRole('heading', { name: 'Available on Revenue Protection' })).toBeTruthy()
    expect(screen.getByText(COMING_LATER)).toBeTruthy()
  })
})

describe('results (MV-1): one tab, one title, the right words', () => {
  const SNAP = 'Snapshot snap-0a1b2c3d kept.'
  it.each([
    ['R1', 'stopped_by_devcontrol', 'Stopped', /Stopped by DevControl · /, `${SNAP} Undo: start it again in the AWS console.`, 'Open in AWS console'],
    ['R2', 'already_stopped', 'Stopped', 'Already stopped', 'Snapshot snap-0a1b2c3d kept, billed until you delete it.', null],
    ['R3', 'reply_lost_stopped', 'Stopped', 'Instance is stopped', `can't say whether its request did it. AWS now reports the instance as stopped. ${SNAP}`, null],
    ['R4', 'not_confirmed', "Couldn't confirm", "Couldn't confirm: check this instance in AWS", `It may be stopped, stopping or still running. ${SNAP}`, 'Open in AWS console'],
    ['R5', 'became_active', 'Not stopped', 'Not stopped: busier since DevControl checked it', SNAP, 'Review again'],
    ['R5', 'protected', 'Not stopped', 'Not stopped', BACKEND_SENTENCE, 'Review again'],
    ['R5', 'stop_refused_access_denied', 'Not stopped', 'Not stopped', BACKEND_SENTENCE, 'Review again'],
    ['R6', 'paused', 'Not stopped', 'Cancelled: remediation was paused', BACKEND_SENTENCE, null],
    ['R6', 'disconnected_before_stop', 'Not stopped', 'Cancelled: the AWS connection or the workspace was closed', BACKEND_SENTENCE, null],
    ['S-1d', 'instance_gone', "Couldn't confirm", "Couldn't confirm: this instance was terminated or is gone", SNAP, 'Open in AWS console'],
    ['S-1e', 'disconnected_after_stop', "Couldn't confirm", /was closed after the stop was sent/, `Check it in AWS. ${SNAP}`, 'Open in AWS console'],
    ['unlisted', 'a_new_code', "Couldn't confirm", "Couldn't confirm: check this instance in AWS", BACKEND_SENTENCE, 'Open in AWS console'],
  ])('%s %s', async (_board, code, tab, title, body, action) => {
    await show({ approvals: [ended(code)] })
    await openTab(tab)
    expect(within(row()).getByText(title)).toBeTruthy()
    await waitFor(() => expect(row()).toHaveTextContent(body))
    const actions = [...within(row()).queryAllByRole('link'), ...within(row()).queryAllByRole('button')].map((el) => el.textContent)
    expect(actions).toEqual(action ? [action] : [])
    if (code !== 'stopped_by_devcontrol') expect(row()).not.toHaveTextContent('Stopped by DevControl')
  })
  it("a run's sentence is the list's own: no request for each row", async () => {
    await show({ approvals: [ended('protected'), applyingApproval({ id: 'approval-2' })] })
    await openTab('Not stopped')
    expect(row()).toHaveTextContent(BACKEND_SENTENCE)
    await openTab('Applying')
    expect(row()).toHaveTextContent(BACKEND_SENTENCE)
    expect(calls.some((c) => c.url.startsWith(`${BASE}/approval-`))).toBe(false)
  })
  it('P3-1: a run refused for the plan has the customer-facing plan name', async () => {
    await show({ approvals: [ended('plan_not_eligible', { state: 'failed', message: PLAN_REFUSED })] })
    await openTab('Not stopped')
    expect(within(row()).getByText('Not stopped')).toBeTruthy()
    expect(within(row()).getByText(PLAN_SHOWN)).toBeTruthy()
    expect(document.body).not.toHaveTextContent('Enterprise')
  })
  it('the console link opens that instance in its Region', async () => {
    await show({ approvals: [ended('not_confirmed')] })
    await openTab("Couldn't confirm")
    expect(screen.getByRole('link', { name: 'Open in AWS console' }).getAttribute('href')).toMatch(/^https:\/\/us-east-1\.console\.aws\.amazon\.com\/ec2\/.*i-1234567890abcdef0$/)
  })
  it('Review again is not offered without a current finding, or to a member', async () => {
    await show({ approvals: [ended('protected')], findings: [] })
    await openTab('Not stopped')
    noButton('Review again')
  })
})

describe('approved and ended approvals', () => {
  it('S-1a: the approver can apply or revoke', async () => {
    await show({ approvals: [approval()] })
    await openTab('Approved')
    expect(row()).toHaveTextContent('Approved by you · expires in 18 hours')
    expect(row()).toHaveTextContent('Low risk when approved. Checks run again before the stop.')
    await click(button('Revoke'))
    expect(made('POST', `${BASE}/approval-1/revoke`)).toHaveLength(1)
  })
  const USED = 'This approval was already used, or it was revoked or cancelled. Approve again to apply. No change was made in AWS.'
  const revokeWith = async (reply: Reply, after: Array<ReturnType<typeof approval>>) => {
    const w = await show({ approvals: [approval()], replies: { [`POST ${BASE}/approval-1/revoke`]: reply } })
    await openTab('Approved')
    w.approvals = after
    await click(button('Revoke'))
  }
  it.each([
    ['stopped its instance', ended('stopped_by_devcontrol'), 'Stopped by DevControl'],
    ['is being applied', applyingApproval(), 'Applying'],
    ['was cancelled by a pause', approval({ status: 'voided', closedReason: 'paused', closedAt: ago(0) }), 'Cancelled: remediation was paused'],
  ])('P3-2: revoking an approval that %s only shows its own row', async (_what, after, title) => {
    await revokeWith(refuse(409, 'APPROVAL_NOT_USABLE', USED), [after])
    expect(row()).toHaveTextContent(title)
    expect(screen.queryByRole('alert')).toBeNull()
    expect(document.body).not.toHaveTextContent(/already used|No change was made in AWS/)
  })
  it('P3-2: any other refusal of Revoke still says why', async () => {
    await revokeWith(refuse(409, 'APPROVAL_EXPIRED', BACKEND_SENTENCE), [approval({ status: 'expired', closedReason: 'expired', closedAt: ago(0) })])
    expect(screen.getByRole('alert')).toHaveTextContent(BACKEND_SENTENCE)
  })
  it('S-1a: another admin can only revoke; a member can do nothing', async () => {
    await show({ approvals: [approval({ approvedByYou: false })] }, 'admin')
    await openTab('Approved')
    expect(row()).toHaveTextContent('Approved by Goddey')
    noButton('Apply now')
    expect(button('Revoke')).toBeTruthy()
  })
  it('S-1a: a member has neither', async () => {
    await show({ approvals: [approval({ approvedByYou: false })] }, 'member')
    await openTab('Approved')
    expect(within(row()).queryAllByRole('button')).toHaveLength(0)
  })
  it.each([
    ['E1', { status: 'expired', closedReason: 'expired' }, 'Approval expired', /^Approved .* and not applied within 24 hours\. Nothing was changed\.$/, true],
    ['E2', { status: 'revoked', closedReason: 'revoked' }, 'Approval revoked by Sam', /^Revoked .* before it was applied\. Nothing was changed\.$/, true],
    ['E3', { status: 'voided', closedReason: 'role_removed' }, 'Cancelled because things changed', /^The remediation role was removed after approval/, true],
    ['S-1c', { status: 'voided', closedReason: 'paused' }, 'Cancelled: remediation was paused', /Approve again after resuming\.$/, false],
  ])('%s', async (_board, over, title, body, again) => {
    await show({
      approvals: [approval({ ...over, closedAt: ago(HOUR) })],
      details: { 'approval-1': { run: null, history: [{ event: 'approval.revoked', actorName: 'Sam', reason: null, createdAt: ago(HOUR) }] } },
    })
    await openTab('Ended')
    expect(await within(row()).findByText(title)).toBeTruthy()
    expect(within(row()).getByText(body)).toBeTruthy()
    expect(within(row()).queryByRole('button', { name: 'Review again' }) !== null).toBe(again)
  })
})

describe('Detail', () => {
  it('shows what will change, from the live preview', async () => {
    await show()
    const panel = await openReview()
    await within(panel).findByText(/Low risk · staging, has an owner · checked live just now/)
    for (const text of ['Data team (owner tag)', 'Nightly batch · worker (Name and service tags)', 'EBS only, no instance store', '(This instance has neither.)', 'CPU under 2% and almost no network traffic for the last 30 days (CloudWatch).']) expect(panel).toHaveTextContent(text)
    expect(panel.querySelector('details')).not.toHaveAttribute('open')
    expect(within(panel).queryByRole('button', { name: /undo/i })).toBeNull()
    expect(button('Approve and stop instance')).toBeDisabled()
    expect(button('Approve only')).toBeDisabled()
    await tick()
    expect(button('Approve and stop instance')).toBeEnabled()
  })
  it('M-9: says why the risk is higher, and what is missing', async () => {
    await show({ preview: preview({ risk: { level: 'medium', reasons: ['no_owner', 'no_environment_tag', 'auto_assigned_public_ip'] }, autoAssignedPublicIp: true, tags: { environment: null, owner: null } }) })
    const panel = await openReview()
    await within(panel).findByText(/Medium risk · no owner, no environment tag, auto-assigned public IP/)
    expect(panel).toHaveTextContent('OwnerNo owner')
    expect(panel).toHaveTextContent('No environment tag')
    expect(panel).toHaveTextContent('Auto-assigned (not an Elastic IP)')
    expect(panel).not.toHaveTextContent('This instance has neither')
  })
  it('M-4: a refused preview shows the backend sentence and no approve button', async () => {
    await show({ replies: { [`GET ${BASE}/findings/finding-1/preview`]: refuse(409, 'PRECHECK_REFUSED', BACKEND_SENTENCE) } })
    const panel = await openReview()
    expect(await within(panel).findByText("This instance can't be stopped by DevControl right now")).toBeTruthy()
    expect(panel).toHaveTextContent(BACKEND_SENTENCE)
    expect(within(panel).getAllByRole('button')).toHaveLength(1)
  })
  it.each(['the preview', 'approving'])('a pause that refused %s is said until it is over, then the fix can be reviewed', async (refused) => {
    const pausedReply = refuse(409, 'PAUSED', PAUSED_SENTENCE)
    const w = await show({ replies: { [refused === 'approving' ? `POST ${BASE}` : `GET ${BASE}/findings/finding-1/preview`]: pausedReply } })
    const panel = await openReview()
    if (refused === 'approving') {
      await within(panel).findByRole('checkbox')
      await tick()
      w.pause = PAUSED
      await click(button('Approve only'))
    }
    expect(await within(panel).findByText(PAUSED_SENTENCE)).toBeTruthy()
    Object.assign(w, { pause: NOT_PAUSED, replies: {} })
    await click(button('Refresh'))
    expect(await within(panel).findByText('Where and whose')).toBeTruthy()
    expect(within(panel).queryByText(PAUSED_SENTENCE)).toBeNull()
  })
  it('Approve only: approves, applies nothing, and shows it under Approved', async () => {
    const w = await show()
    await openReview()
    await screen.findByRole('checkbox')
    await tick()
    w.approvals = [approval()]
    await click(button('Approve only'))
    expect(made('POST', BASE)[0].body).toEqual({ findingId: 'finding-1' })
    expect(made('POST', `${BASE}/approval-1/apply`)).toHaveLength(0)
    expect(await screen.findByRole('button', { name: 'Apply now' })).toBeTruthy()
    expect(screen.queryByRole('dialog')).toBeNull()
  })
  it('Approve and stop instance: approves, applies, then shows its progress', async () => {
    const w = await show()
    await openReview()
    await screen.findByRole('checkbox')
    await tick()
    w.approvals = [applyingApproval()]
    await click(button('Approve and stop instance'))
    expect(made('POST', `${BASE}/approval-1/apply`)).toHaveLength(1)
    expect(await screen.findByRole('dialog', { name: 'Fix details, applying' })).toBeTruthy()
  })
  it.each(['Approve only', 'Approve and stop instance'])('C1: a production instance needs its last 4 characters for "%s"', async (choice) => {
    await show({ preview: preview({ risk: { level: 'high', reasons: ['production'] }, tags: { environment: 'production', owner: 'Data team' } }) })
    await openReview()
    await screen.findByRole('checkbox')
    await tick()
    await click(button(choice))
    expect(made('POST', BASE)).toHaveLength(0)
    expect(screen.getByText(/type the last 4 characters of its instance ID \(i-…def0\)/)).toBeTruthy()
    fireEvent.change(screen.getByLabelText('Last 4 characters'), { target: { value: 'def1' } })
    expect(button(choice)).toBeDisabled()
    fireEvent.change(screen.getByLabelText('Last 4 characters'), { target: { value: 'def0' } })
    await click(button(choice))
    expect(made('POST', BASE)[0].body).toEqual({ findingId: 'finding-1', confirm: 'def0' })
  })
  it('C1: asked for when the backend asks, though the preview did not', async () => {
    let asked = false
    const confirm = (): Reply => { if (asked) return { status: 200, body: { success: true, data: { approval: approval() } } }; asked = true; return refuse(409, 'CONFIRMATION_REQUIRED', 'Type it.') }
    await show({ replies: { [`POST ${BASE}`]: confirm } })
    await openReview()
    await screen.findByRole('checkbox')
    await tick()
    await click(button('Approve only'))
    expect(await screen.findByLabelText('Last 4 characters')).toBeTruthy()
  })
  it('closes on Escape and gives focus back', async () => {
    await show()
    button('Review').focus()
    await openReview()
    await act(async () => { fireEvent.keyDown(document, { key: 'Escape' }) })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(button('Review')).toHaveFocus()
  })
})

describe('Apply', () => {
  const REFUSAL = refuse(409, 'PRECHECK_REFUSED', BACKEND_SENTENCE)
  const applyWith = async (reply: Reply, after: Array<ReturnType<typeof approval>>) => {
    const w = await show({ approvals: [approval()], replies: { [`POST ${BASE}/approval-1/apply`]: reply } })
    await openTab('Approved')
    w.approvals = after
    await click(button('Apply now'))
  }
  it('N-5: the backend sentence, and that the approval stays while it does', async () => {
    await applyWith(REFUSAL, [approval()])
    expect(screen.getByText("Couldn't apply this fix")).toBeTruthy()
    expect(screen.getByText(`${BACKEND_SENTENCE} The approval stays until it expires.`)).toBeTruthy()
  })
  it('N-5: nothing about the approval staying once it ended', async () => {
    await applyWith(REFUSAL, [approval({ status: 'voided', closedReason: 'paused', closedAt: ago(0) })])
    expect(screen.getByText(BACKEND_SENTENCE)).toBeTruthy()
    expect(screen.queryByText(/stays until it expires/)).toBeNull()
  })
  it('P3-1: refused for the plan, with the customer-facing plan name', async () => {
    await applyWith(refuse(409, 'PLAN_NOT_ELIGIBLE', PLAN_REFUSED), [approval()])
    expect(screen.getByText(`${PLAN_SHOWN} The approval stays until it expires.`)).toBeTruthy()
    expect(document.body).not.toHaveTextContent('Enterprise')
  })
  it('an approval used elsewhere only shows its own row', async () => {
    await applyWith(refuse(409, 'APPROVAL_NOT_USABLE', BACKEND_SENTENCE), [ended('stopped_by_devcontrol')])
    expect(screen.queryByText("Couldn't apply this fix")).toBeNull()
    expect(row()).toHaveTextContent('Stopped by DevControl')
  })
  it('"Applying is paused" is said only until the pause is read as over', async () => {
    const w = await show({ approvals: [approval()], replies: { [`POST ${BASE}/approval-1/apply`]: refuse(409, 'PAUSED', PAUSED_SENTENCE) } })
    await openTab('Approved')
    Object.assign(w, { approvals: [approval({ status: 'voided', closedReason: 'paused', closedAt: ago(0) })], pause: PAUSED })
    await click(button('Apply now'))
    expect(await screen.findByText(PAUSED_SENTENCE)).toBeTruthy()
    w.pause = NOT_PAUSED
    await click(button('Refresh'))
    await waitFor(() => expect(screen.queryByText(PAUSED_SENTENCE)).toBeNull())
    expect(screen.queryByText('Remediation is paused')).toBeNull()
  })
  it('after a resume, an approval the pause cancelled says so in its row, never that applying is paused', async () => {
    await applyWith(refuse(409, 'APPROVAL_NOT_USABLE', 'This approval was already used, or it was revoked or cancelled.'), [approval({ status: 'voided', closedReason: 'paused', closedAt: ago(0) })])
    expect(row()).toHaveTextContent('Cancelled: remediation was paused')
    expect(document.body).not.toHaveTextContent(/Applying is paused|already used/)
  })
  it('a lost reply is not a failure when it did start', async () => {
    await applyWith({ status: 0, body: null }, [applyingApproval()])
    expect(screen.queryByText("Couldn't apply this fix")).toBeNull()
    expect(screen.getByRole('dialog', { name: 'Fix details, applying' })).toBeTruthy()
  })
})

describe('Applying', () => {
  const openApplying = async (details: World['details']) => {
    const w = await show({ approvals: [applyingApproval()], details })
    await openTab('Applying')
    await click(button('Review'))
    const panel = screen.getByRole('dialog', { name: 'Fix details, applying' })
    await within(panel).findByText('Progress')
    return { w, panel }
  }
  it('shows the steps its history has, and the current one', async () => {
    const { panel } = await openApplying({ 'approval-1': { run: detailRun(), history: runHistory('accepted') } })
    for (const text of ['Checks passed', 'snap-0a1b2c3d · 30 GiB · kept in your account until you delete it', 'AWS accepted the stop request at', 'Confirming AWS reports it stopped', 'Approved and applied by Goddey', 'Stop sent; AWS accepted it']) expect(panel).toHaveTextContent(text)
    expect(panel).not.toHaveTextContent('Stopped by DevControl')
  })
  it('M-8: an earlier step is the backend sentence', async () => {
    const { panel } = await openApplying({ 'approval-1': { run: detailRun({ phase: 'waiting_for_snapshot', snapshot: { id: 'snap-1', state: 'pending', sizeGb: 30 } }), history: runHistory('none') } })
    expect(within(panel).getByText(BACKEND_SENTENCE)).toBeTruthy()
    expect(panel).not.toHaveTextContent('Snapshot of the root disk finished')
    expect(panel).not.toHaveTextContent('Stop sent')
  })
  it('M-8: a lost stop reply says so', async () => {
    const { panel } = await openApplying({ 'approval-1': { run: detailRun(), history: runHistory('lost') } })
    expect(within(panel).getByText("Stop sent; AWS's reply was lost")).toBeTruthy()
    expect(within(panel).getByText(BACKEND_SENTENCE)).toBeTruthy()
    expect(panel).not.toHaveTextContent('AWS accepted')
  })
  it('shows the result, from the same table, when it ends while open', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const w = await show({ approvals: [applyingApproval()] })
    await openTab('Applying')
    await click(button('Review'))
    const panel = screen.getByRole('dialog')
    await within(panel).findByText('Progress')
    w.approvals = [ended('reply_lost_stopped')]
    await act(async () => { vi.advanceTimersByTime(10_500) })
    expect(await within(panel).findByText('Instance is stopped')).toBeTruthy()
    expect(within(panel).queryByText('Applying')).toBeNull()
    vi.useRealTimers()
  })
})

describe('P3-1 in the panels', () => {
  it('a refused preview has the customer-facing plan name', async () => {
    await show({ replies: { [`GET ${BASE}/findings/finding-1/preview`]: refuse(409, 'PLAN_NOT_ELIGIBLE', PLAN_REFUSED) } })
    expect(await within(await openReview()).findByText(PLAN_SHOWN)).toBeTruthy()
    expect(document.body).not.toHaveTextContent('Enterprise')
  })
  it('a run that ends for the plan while its panel is open has it too', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const w = await show({ approvals: [applyingApproval()] })
    await openTab('Applying')
    await click(button('Review'))
    const panel = screen.getByRole('dialog')
    await within(panel).findByText('Progress')
    w.approvals = [ended('plan_not_eligible', { state: 'failed', message: PLAN_REFUSED })]
    w.details = { 'approval-1': { run: detailRun({ code: 'plan_not_eligible', message: PLAN_REFUSED, finishedAt: ago(0) }), history: runHistory('none') } }
    await act(async () => { vi.advanceTimersByTime(10_500) })
    expect(await within(panel).findByText(PLAN_SHOWN)).toBeTruthy()
    expect(document.body).not.toHaveTextContent('Enterprise')
    vi.useRealTimers()
  })
})

describe('Phone', () => {
  beforeEach(() => { vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: () => {}, removeEventListener: () => {} })) })
  it('has four tabs, the rest behind More, and the phone rows', async () => {
    await show({ approvals: [ended('protected')] })
    expect(row()).toHaveTextContent('worker-batch · t3.large · us-east-1 · idle 30 days')
    expect(row()).toHaveTextContent('Account …9012 · staging · Data team')
    noButton(/^Not stopped/)
    await click(button('More'))
    await openTab('Not stopped')
    expect(row()).toHaveTextContent('Not stopped')
    expect(button('Pause remediation')).toBeTruthy()
    noButton('Refresh')
    expect(screen.queryByRole('heading', { name: 'Recent activity' })).toBeNull()
    expect(screen.getByText('How it works')).toBeTruthy()
  })
})

describePlanStates('/remediation', {
  render: () => <RemediationPage />,
  entitledTier: 'enterprise',
  notEntitledTier: 'pro',
  reset: () => { vi.spyOn(tokenManager, 'getCurrentRole').mockReturnValue('owner'); serve(world()) },
  paidCalls: () => calls.filter((c) => c.url !== '/api/aws/accounts').length,
  content: 'Fixes DevControl can apply',
  gate: 'Available on Revenue Protection',
})
