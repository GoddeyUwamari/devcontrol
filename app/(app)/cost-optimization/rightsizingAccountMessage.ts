import { format, isSameDay } from 'date-fns'
import { SEE_PLANS } from '@/lib/plan/tier-required'
import type { OptimizationRuleCatalog } from '@/lib/services/cost-recommendations.service'
import type { Ec2RightsizingAccountState } from '@/lib/types'
import {
  COVERAGE_NOT_CHECKED, COVERAGE_NOT_RUNNING, COVERAGE_PLAN, COVERAGE_RETRY, COVERAGE_WAITING, HOLD_REASON_TEXT, NON_OWNER_SOONER,
  NOTICE_ENROLLMENT_FAILED, NOTICE_NOT_CHECKED, NOTICE_PLAN, NOTICE_PLAN_DOWNGRADED, NOTICE_POLICIES, NOTICE_POLICIES_ACTION,
  NOTICE_STILL_ANALYSING, NOTICE_TURNING_ON, NOTICE_UPDATE, NOTICE_UPDATE_ACTION, OWNER_SOONER, OWNER_SOONER_ACTION,
  noticeCouldntCheck, noticeDenied, noticeHold, noticeNotEnrolled, noticeNotEnrolledNoHold, noticeRegion, noticeShownFrom,
} from './rightsizingCopy'

/**
 * The account's EC2 rightsizing state now, as the one notice and the Coverage card's note. Which message applies is
 * the server's decision (messageKey, in the approved order), never rebuilt here; this only puts it into words.
 * Text about a RUN reads that run's own record instead (lib/ec2-rightsizing-run.ts).
 */
export interface RightsizingNoticeContent {
  tone: 'info' | 'warn'
  sentences: string[]
  action: { label: string; href: string } | null
}

const CONNECT = '/connect-aws'

/** The viewer's local time, with the date when it isn't today: "2:14 PM", "Dec 17, 2:14 PM". */
export function noticeTime(iso: string, now: Date): string {
  const at = new Date(iso)
  return format(at, isSameDay(at, now) ? 'h:mm a' : 'MMM d, h:mm a')
}

/**
 * The notice, or null for none. During a billing hold the notice is the app's own billing sentence instead
 * (RightsizingNotice), so this is never asked then. `region`: the account's home region.
 */
export function rightsizingNotice(state: Ec2RightsizingAccountState, { region, now }: { region: string | null; now: Date }): RightsizingNoticeContent | null {
  const notice = (tone: RightsizingNoticeContent['tone'], sentences: string[], action: RightsizingNoticeContent['action'] = null) => ({ tone, sentences, action })
  /** With "check again sooner": a link for an owner, who can; a sentence for everyone else. */
  const withSooner = (tone: RightsizingNoticeContent['tone'], sentences: string[]) => (state.owner
    ? notice(tone, [...sentences, OWNER_SOONER], { label: OWNER_SOONER_ACTION, href: CONNECT })
    : notice(tone, [...sentences, NON_OWNER_SOONER]))
  const shownFrom = state.findingsEvaluatedAt ? [noticeShownFrom(format(new Date(state.findingsEvaluatedAt), 'MMM d, yyyy'))] : []
  // A hold that ended since the page loaded is over: its time is never shown as one to come.
  const until = state.hold && Date.parse(state.hold.until) > now.getTime() ? noticeTime(state.hold.until, now) : null
  const checkedAt = state.checkedAt ?? state.policyCheckedAt
  // With no recorded time, the locked sentence that names none (founder ruling 8).
  const couldntCheck = () => notice('warn', [checkedAt ? noticeCouldntCheck(noticeTime(checkedAt, now)) : NOTICE_NOT_CHECKED, ...shownFrom])

  switch (state.messageKey) {
    case 'plan':
      return notice('info', state.hiddenFindings ? [NOTICE_PLAN, NOTICE_PLAN_DOWNGRADED] : [NOTICE_PLAN], SEE_PLANS)
    case 'not_available_in_region':
      return region ? notice('info', [noticeRegion(region)]) : null
    case 'update_connection':
      // Only where the customer can act on it: otherwise the Coverage note alone.
      return state.updatePrompt ? notice('info', [NOTICE_UPDATE], { label: NOTICE_UPDATE_ACTION, href: CONNECT }) : null
    case 'policies_incomplete':
      return notice('warn', [NOTICE_POLICIES], { label: NOTICE_POLICIES_ACTION, href: CONNECT })
    case 'access_denied_hold':
      return until ? withSooner('warn', [noticeDenied(until), ...shownFrom]) : couldntCheck()
    case 'transient_hold': {
      const { failure } = state
      if (!until || !checkedAt || failure === null || failure === 'access_denied') return couldntCheck()
      const sentences = [noticeHold(noticeTime(checkedAt, now), HOLD_REASON_TEXT[failure], until), ...shownFrom]
      // Check again doesn't bypass AWS's rate limit, and would hit the same resource cap.
      return failure === 'timeout' || failure === 'error' ? withSooner('warn', sentences) : notice('warn', sentences)
    }
    case 'couldnt_check':
      return couldntCheck()
    case 'turn_on_compute_optimizer':
      if (until) return withSooner('info', [noticeNotEnrolled(until)])
      return withSooner('info', [checkedAt ? noticeNotEnrolledNoHold(noticeTime(checkedAt, now)) : NOTICE_NOT_CHECKED])
    case 'turning_on':
      return notice('info', [NOTICE_TURNING_ON])
    case 'enrollment_failed':
      return notice('warn', [NOTICE_ENROLLMENT_FAILED])
    case 'still_analysing':
      return notice('info', [NOTICE_STILL_ANALYSING])
    case 'not_checked':
      return withSooner('info', [NOTICE_NOT_CHECKED])
    case 'available':
      return null
  }
}

const COVERAGE_NOTE: Readonly<Record<Ec2RightsizingAccountState['messageKey'], string | null>> = {
  plan: COVERAGE_PLAN,
  not_available_in_region: COVERAGE_NOT_RUNNING,
  update_connection: COVERAGE_NOT_RUNNING,
  policies_incomplete: COVERAGE_NOT_RUNNING,
  turn_on_compute_optimizer: COVERAGE_NOT_RUNNING,
  enrollment_failed: COVERAGE_NOT_RUNNING,
  turning_on: COVERAGE_WAITING,
  still_analysing: COVERAGE_WAITING,
  not_checked: COVERAGE_NOT_CHECKED,
  access_denied_hold: COVERAGE_RETRY,
  transient_hold: COVERAGE_RETRY,
  couldnt_check: COVERAGE_RETRY,
  available: null,
}

/** The Coverage card's note, or null. None during a billing hold: nothing there may point a paying customer at a plan (amendment 6). */
export const rightsizingCoverageNote = (state: Ec2RightsizingAccountState): string | null => (state.planHold ? null : COVERAGE_NOTE[state.messageKey])

/**
 * The rule catalog during a billing hold: EC2 rightsizing neither listed nor counted (founder ruling on8-3). The server
 * leaves it out too, but the page keeps a catalog longer than the statistics that carry the hold, so one fetched
 * before the hold began can still hold the check.
 */
export function catalogDuringHold(catalog: OptimizationRuleCatalog, state: Ec2RightsizingAccountState | null | undefined): OptimizationRuleCatalog {
  const held = state?.planHold ? catalog.rules.find((rule) => rule.id === 'ec2_rightsizing' && rule.status === 'implemented') : undefined
  if (!held) return catalog
  const { summary } = catalog
  return {
    rules: catalog.rules.filter((rule) => rule !== held),
    summary: {
      ...summary,
      totalRules: summary.totalRules - 1,
      implementedCount: summary.implementedCount - 1,
      services: summary.services.map((s) => (s.service === held.service ? { ...s, implementedCount: s.implementedCount - 1, totalCount: s.totalCount - 1 } : s)),
    },
  }
}
