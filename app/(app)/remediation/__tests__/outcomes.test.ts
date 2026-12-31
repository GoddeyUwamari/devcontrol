/**
 * The one table, against the backend's own source: every outcome code a run can
 * end with has a row, and only one of them credits DevControl with the stop.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { finishedSnapshot, fixedBody, inPlanName, keptSnapshot, OUTCOMES, outcomeOf, place } from '../_lib/outcomes'
import { ago, approval, ended, HOUR } from './fixtures'
import type { ListedApproval } from '@/lib/services/remediation-approvals.service'

const read = (path: string) => readFileSync(join(process.cwd(), 'backend/src/services', path), 'utf8')
const outcomesSource = read('remediation-execution/outcomes.ts')
const sentences = /export const SENTENCES = \{([\s\S]*?)\n\} as const/.exec(read('remediation-approvals/prechecks.ts'))![1]
const refusalCodes = [...sentences.matchAll(/^ {2}([a-z_]+):/gm)].map((m) => m[1])
const caseCodes = [...outcomesSource.matchAll(/case '([a-z_]+)':/g)].map((m) => m[1])
const rejected = [.../const REJECTED[^{]*\{([\s\S]*?)\n\};/.exec(outcomesSource)![1].matchAll(/^ {2}([a-z_]+):/gm)].map((m) => m[1])
const SNAP = 'snap-0a1b2c3d'

describe('the outcome table', () => {
  it('has a row for every code in the backend source', () => {
    expect(refusalCodes.length).toBeGreaterThan(30)
    expect(caseCodes.length).toBeGreaterThan(10)
    expect([...refusalCodes, ...caseCodes].filter((code) => !Object.hasOwn(OUTCOMES, code))).toEqual([])
  })
  it('shows every AWS refusal as Not stopped, with the backend sentence', () => {
    expect(rejected.length).toBeGreaterThan(5)
    for (const step of ['snapshot', 'stop']) for (const reason of rejected) expect(outcomeOf(`${step}_refused_${reason}`)).toMatchObject({ tab: 'not_stopped', title: 'Not stopped', body: 'backend' })
  })
  it('says "Stopped by DevControl" for one code only', () => {
    expect(Object.keys(OUTCOMES).filter((code) => OUTCOMES[code].title.includes('Stopped by DevControl'))).toEqual(['stopped_by_devcontrol'])
    for (const code of Object.keys(OUTCOMES).filter((c) => c.startsWith('reply_lost'))) expect(OUTCOMES[code].title).not.toContain('DevControl')
  })
  it('always sends a person to AWS when the stop could not be confirmed', () => {
    for (const outcome of [...Object.values(OUTCOMES), outcomeOf('new_code')].filter((o) => o.tab === 'couldnt_confirm')) {
      expect(outcome.title).toMatch(/^Couldn't confirm/)
      expect(outcome.action).toBe('aws_console')
    }
  })
  it('never guesses at a code it does not know', () => {
    for (const code of ['new_code', null, 'constructor', 'toString']) expect(outcomeOf(code)).toMatchObject({ tab: 'couldnt_confirm', body: 'backend' })
  })
})

describe('the plan name (P3-1)', () => {
  it('no backend sentence reaches a person with the internal plan name', () => {
    const texts = [...sentences.matchAll(/^ {2}[a-z_]+: (['"])(.*)\1,$/gm)].map((m) => m[2])
    expect(texts.length).toBe(refusalCodes.length)
    for (const text of texts) expect(inPlanName(text)).not.toContain('Enterprise')
  })
  it('changes no other sentence', () => {
    expect(inPlanName('Applying is turned off. No change was made in AWS.')).toBe('Applying is turned off. No change was made in AWS.')
  })
})

describe('the snapshot line', () => {
  it('is shown only when there is a snapshot', () => {
    expect(fixedBody(OUTCOMES.already_stopped, SNAP)).toContain(`Snapshot ${SNAP} kept, billed until you delete it.`)
    expect(fixedBody(OUTCOMES.already_stopped, null)).not.toContain('Snapshot')
    expect(fixedBody(OUTCOMES.stopped_by_devcontrol, SNAP)).toBe(`AWS reports the instance as stopped. This checks its state, not your bill. Snapshot ${SNAP} kept. Undo: start it again in the AWS console.`)
  })
  it('is never called kept after a snapshot error', () => {
    expect(keptSnapshot({ code: 'snapshot_error', snapshotId: SNAP })).toBeNull()
  })
  it.each(['stopped_by_devcontrol', 'already_stopped', 'not_confirmed', 'reply_lost_stopped', 'became_active', 'stop_refused_throttled'])('L-1: %s comes after a finished snapshot', (code) => {
    expect(finishedSnapshot({ status: 'any', code, snapshotId: SNAP })).toBe(SNAP)
    expect(finishedSnapshot({ status: 'any', code, snapshotId: null })).toBeNull()
  })
  it.each(['snapshot_timeout', 'snapshot_error', 'snapshot_gone', 'snapshot_not_confirmed', 'paused', 'disconnected_before_stop', 'a_code_nobody_listed'])('L-1: %s does not prove the snapshot finished', (code) => {
    expect(finishedSnapshot({ status: 'any', code, snapshotId: SNAP })).toBeNull()
  })
})

describe('where an approval belongs', () => {
  const placeOf = (a: unknown) => place(a as ListedApproval)
  it.each([
    [approval(), { tab: 'approved' }],
    [approval({ status: 'executing' }), { tab: 'applying' }],
    [approval({ status: 'expired', closedReason: 'expired', closedAt: ago(HOUR) }), { tab: 'ended', ended: 'expired' }],
    [approval({ status: 'revoked', closedReason: 'revoked' }), { tab: 'ended', ended: 'revoked' }],
    [approval({ status: 'voided', closedReason: 'role_removed' }), { tab: 'ended', ended: 'role_removed' }],
    [approval({ status: 'voided', closedReason: 'paused' }), { tab: 'ended', ended: 'paused' }],
    [ended('paused', { state: 'cancelled' }), { tab: 'not_stopped' }],
    [ended('not_confirmed'), { tab: 'couldnt_confirm' }],
  ])('%#', (row, expected) => expect(placeOf(row)).toMatchObject(expected))
})
