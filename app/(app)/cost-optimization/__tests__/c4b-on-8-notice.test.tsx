/** C4b-on ON-8: the account's one EC2 rightsizing message and the Coverage note, in every state the server can send. */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import type { Ec2RightsizingAccountState } from '@/lib/types'

const env = vi.hoisted(() => { process.env.TZ = 'America/New_York'; return { tier: 'pro', isKnown: true, role: 'owner' as string | null } })
vi.mock('@/lib/hooks/use-plan', () => ({ usePlan: () => ({ tier: env.tier, isKnown: env.isKnown }) }))
vi.mock('@/lib/hooks/use-current-role', () => ({ useCurrentRole: () => env.role }))
vi.mock('next/link', () => ({ default: ({ href, children, ...rest }: any) => <a href={href} {...rest}>{children}</a> }))

import { RightsizingNotice } from '../RightsizingNotice'
import { getOptimizationRuleSummary, getOptimizationRules } from '../../../../backend/src/config/optimization-rules'
import type { OptimizationRuleCatalog } from '@/lib/services/cost-recommendations.service'
import { catalogDuringHold, rightsizingCoverageNote, rightsizingNotice } from '../rightsizingAccountMessage'
import locked from './c4b-on-8-strings'

const L = locked.mock
const NOW = new Date('2026-12-16T19:30:00.000Z') // 2:30 PM in New York
const BASE: Ec2RightsizingAccountState = {
  entitled: true, planHold: null, regionAvailable: true, updatePrompt: false, readiness: 'available', messageKey: 'available', hold: null, failure: null,
  checkedAt: '2026-12-16T19:14:00.000Z', policyCheckedAt: null, owner: true, findingsEvaluatedAt: null, hiddenFindings: false,
}
const state = (over: Partial<Ec2RightsizingAccountState>): Ec2RightsizingAccountState => ({ ...BASE, ...over })
const TODAY = '2026-12-16T19:44:00.000Z', TOMORROW = '2026-12-17T19:14:00.000Z'
const notEnrolled = state({ readiness: 'not_enrolled', messageKey: 'turn_on_compute_optimizer', hold: { reason: 'not_enrolled', until: TOMORROW } })
const denied = state({ readiness: 'couldnt_check', messageKey: 'access_denied_hold', failure: 'access_denied', hold: { reason: 'access_denied', until: TOMORROW } })
const transient = (failure: Ec2RightsizingAccountState['failure']) => state({ readiness: 'couldnt_check', messageKey: 'transient_hold', failure, hold: { reason: 'transient', until: TODAY } })
const until = (text: string, at: string) => text.replace('{until}', at)
const hold = (reason: keyof typeof L['n-hold']) => until(L['n-hold'][reason].replace('{time}', '2:14 PM'), '2:44 PM')
const CHECK_AGAIN = { label: L['n-owner-sooner'][1], href: '/connect-aws' }
const DEC_17 = 'Dec 17, 2:14 PM'

const MESSAGES: [string, Ec2RightsizingAccountState, { tone: string; sentences: string[]; action: object | null } | null, string | null][] = [
  ['plan', state({ entitled: false, readiness: null, messageKey: 'plan' }), { tone: 'info', sentences: [L['n-plan'][0]], action: { label: L['n-plan'][1], href: '/settings/billing/upgrade' } }, L['cov-plan']],
  ['plan, earlier findings hidden', state({ entitled: false, readiness: null, messageKey: 'plan', hiddenFindings: true }), { tone: 'info', sentences: [L['n-plan'][0], L['n-plan-down']], action: { label: L['n-plan'][1], href: '/settings/billing/upgrade' } }, L['cov-plan']],
  ['region', state({ readiness: 'not_available_in_region', messageKey: 'not_available_in_region' }), { tone: 'info', sentences: [L['n-region'].replace('{region}', 'ca-west-1')], action: null }, L['cov-notrunning']],
  ['update, offered', state({ readiness: 'update_required', messageKey: 'update_connection', updatePrompt: true }), { tone: 'info', sentences: [L['n-update'][0]], action: { label: L['n-update'][1], href: '/connect-aws' } }, L['cov-notrunning']],
  ['update, not offered', state({ readiness: 'update_required', messageKey: 'update_connection' }), null, L['cov-notrunning']],
  ['policies', state({ readiness: 'not_capable', messageKey: 'policies_incomplete' }), { tone: 'warn', sentences: [L['n-notcapable'][0]], action: { label: L['n-notcapable'][1], href: '/connect-aws' } }, L['cov-notrunning']],
  ['access denied', denied, { tone: 'warn', sentences: [until(L['n-denied'], DEC_17), L['n-owner-sooner'][0]], action: CHECK_AGAIN }, L['cov-running-retry']],
  ['timeout', transient('timeout'), { tone: 'warn', sentences: [hold('timeout'), L['n-owner-sooner'][0]], action: CHECK_AGAIN }, L['cov-running-retry']],
  ['error', transient('error'), { tone: 'warn', sentences: [hold('error'), L['n-owner-sooner'][0]], action: CHECK_AGAIN }, L['cov-running-retry']],
  ['rate limited: Check again wouldn\'t help', transient('rate_limited'), { tone: 'warn', sentences: [hold('rate_limited')], action: null }, L['cov-running-retry']],
  ['too many resources: nor here', transient('too_many_resources'), { tone: 'warn', sentences: [hold('too_many_resources')], action: null }, L['cov-running-retry']],
  ['couldn\'t check', state({ readiness: 'couldnt_check', messageKey: 'couldnt_check', checkedAt: '2026-12-15T19:14:00.000Z' }), { tone: 'warn', sentences: [L['n-couldnt'].replace('{time}', 'Dec 15, 2:14 PM')], action: null }, L['cov-running-retry']],
  ['role unreadable: the policy check\'s time', state({ readiness: 'unknown_role', messageKey: 'couldnt_check', checkedAt: null, policyCheckedAt: '2026-12-16T19:14:00.000Z' }), { tone: 'warn', sentences: [L['n-couldnt'].replace('{time}', '2:14 PM')], action: null }, L['cov-running-retry']],
  ['role unreadable, no time recorded (ruling 8)', state({ readiness: 'unknown_role', messageKey: 'couldnt_check', checkedAt: null }), { tone: 'warn', sentences: [L['n-notchecked']], action: null }, L['cov-running-retry']],
  ['not enrolled, hold running', notEnrolled, { tone: 'info', sentences: [until(L['n-notenrolled'], DEC_17), L['n-owner-sooner'][0]], action: CHECK_AGAIN }, L['cov-notrunning']],
  ['not enrolled, hold over (A5)', { ...notEnrolled, hold: null }, { tone: 'info', sentences: [locked.addendum.A5[0].replace('{time}', '2:14 PM'), L['n-owner-sooner'][0]], action: CHECK_AGAIN }, L['cov-notrunning']],
  ['enrollment pending', state({ readiness: 'enrollment_pending', messageKey: 'turning_on' }), { tone: 'info', sentences: [L['n-pending']], action: null }, L['cov-running-wait']],
  ['enrollment failed', state({ readiness: 'enrollment_failed', messageKey: 'enrollment_failed' }), { tone: 'warn', sentences: [L['n-failed']], action: null }, L['cov-notrunning']],
  ['still analysing', state({ readiness: 'active_not_ready', messageKey: 'still_analysing' }), { tone: 'info', sentences: [L['n-notready']], action: null }, L['cov-running-wait']],
  ['never checked', state({ readiness: null, messageKey: 'not_checked', checkedAt: null }), { tone: 'info', sentences: [L['n-notchecked'], L['n-owner-sooner'][0]], action: CHECK_AGAIN }, L['cov-notchecked']],
  ['available', BASE, null, null],
]

const at = (value: Ec2RightsizingAccountState, now = NOW) => rightsizingNotice(value, { region: 'ca-west-1', now })

describe('every state: text, action, tone, Coverage note', () => {
  it.each(MESSAGES)('%s', (_name, value, expected, coverage) => {
    expect(at(value)).toEqual(expected)
    expect(rightsizingCoverageNote(value)).toBe(coverage)
  })
  it('every message key is covered', () => {
    expect(new Set(MESSAGES.map(([, value]) => value.messageKey)).size).toBe(13)
  })
})

describe('"sooner" for everyone but an owner: a sentence, never a link', () => {
  it.each(MESSAGES.filter(([, , expected]) => expected?.action === CHECK_AGAIN))('%s', (_name, value, expected) => {
    expect(at({ ...value, owner: false })).toEqual({ ...expected, sentences: [...expected!.sentences.slice(0, -1), L['n-nonowner-sooner']], action: null })
  })
  it('nothing for a rate limit or too many resources', () => {
    for (const failure of ['rate_limited', 'too_many_resources'] as const) for (const owner of [true, false]) expect(at({ ...transient(failure), owner })).toMatchObject({ sentences: [hold(failure)], action: null })
  })
})

describe('time', () => {
  const later = new Date('2026-12-18T19:30:00.000Z')
  it('a hold that ended while the page was open is never shown as one to come', () => {
    expect(at(notEnrolled, later)?.sentences[0]).toBe(locked.addendum.A5[0].replace('{time}', 'Dec 16, 2:14 PM'))
    for (const value of [denied, transient('timeout')]) expect(at(value, later)).toEqual({ tone: 'warn', sentences: [L['n-couldnt'].replace('{time}', 'Dec 16, 2:14 PM')], action: null })
  })
  it('earlier findings: their date, on every message that the last check didn\'t finish and no other', () => {
    for (const [, value, expected] of MESSAGES) {
      const sentences = at({ ...value, findingsEvaluatedAt: '2026-12-15T19:14:00.000Z' })?.sentences ?? []
      expect([value.messageKey, sentences.includes(L['n-shownfrom'].replace('{date}', 'Dec 15, 2026'))]).toEqual([value.messageKey, expected !== null && ['access_denied_hold', 'transient_hold', 'couldnt_check'].includes(value.messageKey)])
    }
  })
})

describe('a billing hold', () => {
  beforeEach(() => { Object.assign(env, { tier: 'pro', isKnown: true, role: 'owner' }) })
  const held = (planHold: 'payment' | 'subscription_inactive') => state({ entitled: false, readiness: null, messageKey: 'plan', planHold, hiddenFindings: true })
  const show = (planHold: 'payment' | 'subscription_inactive') => render(<RightsizingNotice state={held(planHold)} region="us-east-1" />).container
  const SENTENCE = {
    payment: 'This feature is paused because of a payment issue. Your Optimization Engine plan is unchanged — update your payment details to restore access.',
    subscription_inactive: "This feature is paused because your Optimization Engine subscription isn't active. Go to billing to complete or resume it.",
  }
  it.each(['payment', 'subscription_inactive'] as const)('%s: the app\'s own sentence; no plan offer', (planHold) => {
    const page = show(planHold)
    expect(screen.getByTestId('rightsizing-notice-text').textContent).toBe(SENTENCE[planHold])
    expect(screen.getAllByRole('link').map((link) => link.getAttribute('href'))).toEqual(['/settings/billing'])
    expect(page.textContent).not.toMatch(/See plans|move to Pro|Pro plan/)
    expect(rightsizingCoverageNote(held(planHold))).toBeNull()
  })
  it.each(['payment', 'subscription_inactive'] as const)('%s, Enterprise: the same sentence with its own plan name; never the plan message', (planHold) => {
    env.tier = 'enterprise'
    const page = show(planHold)
    expect(screen.getByTestId('rightsizing-notice-text').textContent).toBe(SENTENCE[planHold].replace('Optimization Engine', 'Revenue Protection'))
    expect(screen.getAllByRole('link').map((link) => link.getAttribute('href'))).toEqual(['/settings/billing'])
    expect(page.textContent).not.toMatch(/See plans|move to Pro|Pro plan/)
  })
  it('an admin can manage billing: the link, and not told to ask an admin', () => {
    env.role = 'admin'
    show('payment')
    expect(screen.getByTestId('rightsizing-notice-text').textContent).toBe(SENTENCE.payment)
    expect(screen.getByRole('link')).toHaveAttribute('href', '/settings/billing')
  })
  it('a member is told who to ask, with no link', () => {
    env.role = 'member'
    show('payment')
    expect(screen.getByTestId('rightsizing-notice-text').textContent).toBe(`${SENTENCE.payment} Ask an organization owner or admin to update billing.`)
    expect(screen.queryByRole('link')).toBeNull()
  })
  it('a Cost Control plan on hold never had EC2 rightsizing: the plan\'s sentence, never "paused", no action', () => {
    env.tier = 'starter'
    const page = show('payment')
    expect(screen.getByTestId('rightsizing-notice-text').textContent).toBe(L['n-plan'][0])
    expect(page.textContent).not.toMatch(/paused|See plans|move to Pro/)
    expect(screen.queryByRole('link')).toBeNull()
  })
  it('the catalog leaves EC2 rightsizing out, with the server\'s own counts for the checks left (on8-3)', () => {
    const catalogOf = (rules: ReturnType<typeof getOptimizationRules>) => ({ rules, summary: getOptimizationRuleSummary(rules) }) as unknown as OptimizationRuleCatalog
    const on = getOptimizationRules().map((rule) => (rule.id === 'ec2_rightsizing' ? { ...rule, status: 'implemented' as const } : rule))
    const catalog = catalogOf(on)
    for (const planHold of ['payment', 'subscription_inactive'] as const) expect(catalogDuringHold(catalog, held(planHold))).toEqual(catalogOf(on.filter((rule) => rule.id !== 'ec2_rightsizing')))
    for (const value of [BASE, null, undefined]) expect(catalogDuringHold(catalog, value)).toBe(catalog)
    // Only planned, as with the gate off: unchanged.
    const planned = catalogOf(getOptimizationRules())
    expect(catalogDuringHold(planned, held('payment'))).toBe(planned)
  })
  it('nothing until the plan is known: the sentence names it', () => {
    env.isKnown = false
    expect(show('payment').innerHTML).toBe('')
  })
})
