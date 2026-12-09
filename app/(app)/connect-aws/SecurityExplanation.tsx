import type { PolicyCheck } from '@/lib/services/aws-accounts.service'
import {
  SECURITY_ID,
  SEC_ACCESS_TITLE,
  SEC_CANT_TITLE,
  SEC_CAN_READ,
  SEC_CAN_READ_CO,
  SEC_CAN_READ_TITLE,
  SEC_CREDENTIALS,
  SEC_CREDENTIALS_LEAD,
  SEC_DATA_AFTER,
  SEC_DATA_BEFORE,
  SEC_DATA_LINK,
  SEC_DENIED_TITLE_MANY,
  SEC_DENIED_TITLE_ONE,
  SEC_DENY_CO,
  SEC_DENY_DE,
  SEC_DENY_READ_EXTRAS,
  SEC_ELSEWHERE,
  SEC_ELSEWHERE_TITLE,
  SEC_EXTERNAL_ID,
  SEC_EXTERNAL_ID_LEAD,
  SEC_NOT_GRANTED,
  SEC_NOT_GRANTED_TITLE,
  SEC_READ_ONLY_ACCESS,
  SEC_REMOVE,
  SEC_REMOVE_LEAD,
  SEC_REMOVE_STACK,
  SEC_ROLE_DELETED,
} from './connectAwsCopy'
import { ContactLink, DisconnectSentence } from './connectAwsParts'
import { offersTemplateV2 } from './offeredTemplate'

const CARD = 'bg-white rounded-2xl border border-slate-200 p-6'
const CARD_TITLE = 'text-label text-ink-muted uppercase tracking-[0.04em] mb-3.5'
const GROUP = 'text-ui font-semibold text-ink mb-1.5 mt-3 first:mt-0'

/**
 * What the security panel may claim (PR-1b part 2, D-5 and D-6). The setup view describes what is
 * offered: template v2's denies and its Compute Optimizer read only while v2 is the offered version.
 * The connected view describes the role: each policy's denies only when the server says its verdict
 * is "matches" (founder ruling Dec 9, amending board 0 row 18: DevControlReadExtras too). No compare
 * yet, an unreadable compare or no matching policy: no deny line, and the caller omits that group.
 *
 * Can read's Compute Optimizer line (founder ruling Dec 9, review N-3): the setup view follows the
 * offered version; a connected role shows it only when DevControlComputeOptimizerRead is "matches".
 *
 * "Not granted by the DevControl role" (founder rulings Dec 9, review L-4 and fix round 1b): the setup
 * view always; a connected role only when its compare was read, nothing else on the role can grant
 * more (no ReadOnlyAccess, no other AWS-managed policy, no other policy counted) and every applicable
 * DevControl inline policy matches: DevControlReadExtras for a v1 role; DevControlReadExtras,
 * DevControlComputeOptimizerRead and DevControlDenyExtras for a v2 role (one that has either v2
 * policy, or whose v2 verdict isn't known beside one). Checks not loaded yet, not compared or
 * unreadable: the group is omitted.
 */
export function securityClaims(setup: boolean, policy: PolicyCheck | null): { canReadCo: boolean; denies: string[]; notGranted: boolean } {
  const v2 = offersTemplateV2()
  if (setup) return { canReadCo: v2, denies: v2 ? [SEC_DENY_READ_EXTRAS, SEC_DENY_CO, SEC_DENY_DE] : [SEC_DENY_READ_EXTRAS], notGranted: true }
  const readable = policy && !policy.unreadable ? policy : null
  const reMatches = readable?.readExtras === 'matches'
  const coMatches = readable?.computeOptimizerRead === 'matches'
  const deMatches = readable?.denyExtras === 'matches'
  // A v1 role has neither v2 policy (both "missing", or neither verdict served: a compare saved before #416).
  const v1Role = (readable?.computeOptimizerRead ?? 'missing') === 'missing' && (readable?.denyExtras ?? 'missing') === 'missing'
  const devControlPoliciesMatch = reMatches && (v1Role || (coMatches && deMatches))
  return {
    canReadCo: coMatches,
    denies: [...(reMatches ? [SEC_DENY_READ_EXTRAS] : []), ...(coMatches ? [SEC_DENY_CO] : []), ...(deMatches ? [SEC_DENY_DE] : [])],
    notGranted: readable !== null && devControlPoliciesMatch && !readable.readOnlyAccess && readable.otherAwsManaged.length === 0 && readable.otherCount === 0,
  }
}

/**
 * Board 7: what DevControl can read, what the role can't do (explicitly denied; not granted; may be
 * allowed elsewhere), and how access works and is removed. Stack wording (S-3, PR D2) only while the
 * setup view shows the CloudFormation card: the connected view doesn't know how the role was made.
 */
export function SecurityExplanation({ cloudFormation = false, setup = false, policy = null }: { cloudFormation?: boolean; setup?: boolean; policy?: PolicyCheck | null }) {
  const { canReadCo, denies, notGranted } = securityClaims(setup, policy)
  const canRead = canReadCo ? [...SEC_CAN_READ, SEC_CAN_READ_CO] : SEC_CAN_READ
  return (
    <section id={SECURITY_ID} data-testid="security-explanation" className="grid grid-cols-1 lg:grid-cols-3 gap-4">
      <div className={CARD}>
        <h3 className={CARD_TITLE}>{SEC_CAN_READ_TITLE}</h3>
        <ul className="space-y-2.5" data-testid="security-can-read">
          {canRead.map((item) => (
            <li key={item} className="flex items-start gap-2.5 text-ui text-ink-body">
              <span aria-hidden="true" className="text-ink-success font-semibold shrink-0">✓</span>{item}
            </li>
          ))}
        </ul>
      </div>

      <div className={CARD} data-testid="security-cant">
        <h3 className={CARD_TITLE}>{SEC_CANT_TITLE}</h3>
        {denies.length > 0 && (
          <>
            <p className={GROUP}>{denies.length > 1 ? SEC_DENIED_TITLE_MANY : SEC_DENIED_TITLE_ONE}</p>
            <ul className="space-y-2 mb-1" data-testid="security-denied">
              {denies.map((item) => (
                <li key={item} className="flex items-start gap-2.5 text-ui text-ink-body">
                  <span aria-hidden="true" className="text-ink-danger font-semibold shrink-0">✕</span>{item}
                </li>
              ))}
            </ul>
          </>
        )}
        {notGranted && (
          <>
            <p className={GROUP}>{SEC_NOT_GRANTED_TITLE}</p>
            <ul className="space-y-2 mb-1" data-testid="security-not-granted">
              {SEC_NOT_GRANTED.map((item) => (
                <li key={item} className="flex items-start gap-2.5 text-ui text-ink-body">
                  <span aria-hidden="true" className="text-ink-muted font-semibold shrink-0">–</span>{item}
                </li>
              ))}
            </ul>
          </>
        )}
        <p className={GROUP}>{SEC_ELSEWHERE_TITLE}</p>
        <p className="text-meta text-ink-body m-0 mb-2">{SEC_ELSEWHERE}</p>
        <p className="text-meta text-ink-muted m-0">{SEC_READ_ONLY_ACCESS}</p>
      </div>

      <div className={CARD}>
        <h3 className={CARD_TITLE}>{SEC_ACCESS_TITLE}</h3>
        <div className="space-y-3 text-ui text-ink-body">
          <p><strong className="text-ink">{SEC_EXTERNAL_ID_LEAD}</strong> {SEC_EXTERNAL_ID}</p>
          <p><strong className="text-ink">{SEC_CREDENTIALS_LEAD}</strong> {SEC_CREDENTIALS}</p>
          <p><strong className="text-ink">{SEC_REMOVE_LEAD}</strong> {SEC_REMOVE}</p>
          {cloudFormation && <p data-testid="security-remove-stack">{SEC_REMOVE_STACK}</p>}
          <p className="text-meta text-ink-muted">{SEC_ROLE_DELETED}</p>
          <p className="text-meta text-ink-muted">{SEC_DATA_BEFORE}<ContactLink>{SEC_DATA_LINK}</ContactLink>{SEC_DATA_AFTER}</p>
          <p className="text-meta text-ink-muted"><DisconnectSentence /></p>
        </div>
      </div>
    </section>
  )
}
