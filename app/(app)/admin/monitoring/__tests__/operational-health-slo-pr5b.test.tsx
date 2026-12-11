/**
 * Multi-region PR-5b review fix pass, L-4 (founder, Dec 11): Operational Health's SLO row never counts a NOT-CHECKED
 * SLO as "couldn't be evaluated".
 *   - skipped by scope while OFF (not_checked_outside_region): only PR-5a's locked board 0 row 12 segment
 *     "{n} outside {home}, not checked right now";
 *   - no recorded region (not_checked_region_not_recorded, review L-8): no locked segment exists, so it counts only in
 *     "{n} set" (no copy invented);
 *   - L-4 follow-up (founder, Dec 11): when NO SLO was actually checked (all skipped while OFF, all with no recorded
 *     region, or any mix) the row is the existing neutral "Not checked", never "Monitored"; "Monitored" needs at least
 *     one evaluated SLO; with none checked the row has no "{b} at risk" part (RC-M1, locked RC-2 board);
 *   - "couldn't be evaluated" keeps every status it counted before (insufficient_data, resource_not_found,
 *     aws_not_connected) plus PR-5b's check_failed and resource_ambiguous: nothing else changed.
 * Synthetic data only.
 */
import { describe, it, expect, vi, afterEach } from 'vitest'
import { renderHook, waitFor } from '@testing-library/react'
import sloService from '@/lib/services/slo.service'
import {
  SLO_NOT_CHECKED_STATUSES, outsideHomeSloChecks, outsideHomeSloSkips, sloRow, sloStateFor,
} from '../operational-health/operationalHealthModel'
import { useSloSummary } from '../operational-health/useSloSummary'
import type { PlanInfo } from '../operational-health/observabilityTypes'

const HOME = 'us-east-1'
const EU = 'eu-west-1'
const SEE = { label: 'See plans', href: '/settings/billing' }
const known: PlanInfo = { status: 'known', tier: 'enterprise' }

/** An evaluation as /api/slos/evaluate answers it (regions only where the backend attaches them). */
const ev = (status: string, resourceRegion?: string | null) => ({ status, ...(resourceRegion !== undefined ? { resourceRegion, homeRegion: HOME } : {}) })

function rowFor(evaluations: Array<{ status: string; resourceRegion?: string | null; homeRegion?: string }>) {
  const outsideChecked = outsideHomeSloChecks(evaluations)
  const outsideNotChecked = outsideHomeSloSkips(evaluations)
  const slo = sloStateFor(known, {
    state: 'ok',
    statuses: evaluations.map((e) => e.status),
    ...(outsideChecked ? { outsideChecked } : {}),
    ...(outsideNotChecked ? { outsideNotChecked } : {}),
  })
  return { slo, row: sloRow(slo, SEE) }
}

describe('L-4: the SLO row with OFF-skipped, failed, ambiguous and no-region SLOs mixed', () => {
  it('OFF, everything mixed: only failed and ambiguous are "couldn\'t be evaluated"; skipped ones get the locked segment; no-region ones only "set"', () => {
    const { slo, row } = rowFor([
      ev('healthy', HOME),
      ev('breached', HOME),
      ev('check_failed', HOME),
      ev('resource_ambiguous'),
      ev('not_checked_outside_region', EU),
      ev('not_checked_outside_region', 'ap-south-1'),
      ev('not_checked_region_not_recorded'),
    ])
    expect(slo).toEqual({ state: 'ok', count: 7, breached: 1, unevaluated: 2, notChecked: 3, outsideNotChecked: { count: 2, home: HOME } })
    expect(row).toMatchObject({ state: 'monitored', stateText: 'Monitored', reason: `7 set · 1 at risk · 2 couldn't be evaluated · 2 outside ${HOME}, not checked right now` })
  })

  it('a skipped SLO is never "couldn\'t be evaluated": three skipped and one healthy', () => {
    const { row } = rowFor([ev('healthy', HOME), ev('not_checked_outside_region', EU), ev('not_checked_outside_region', EU), ev('not_checked_outside_region', EU)])
    expect(row.reason).toBe(`4 set · 0 at risk · 3 outside ${HOME}, not checked right now`)
    expect(row.reason).not.toMatch(/couldn't be evaluated/)
    expect(row.state).toBe('monitored')
  })

  it('RC-2: every SLO skipped by scope: the neutral "Not checked", never "Monitored"', () => {
    const { row } = rowFor([ev('not_checked_outside_region', EU), ev('not_checked_outside_region', EU)])
    expect(row).toMatchObject({ state: 'not_checked', stateText: 'Not checked', reason: `2 set · 2 outside ${HOME}, not checked right now` })
  })

  it('RC-M1: the locked PR-5a RC-2 row, exactly ("Service level objectives · Not checked · 2 set · 2 outside us-east-1, not checked right now")', () => {
    const { row } = rowFor([ev('not_checked_outside_region', EU), ev('not_checked_outside_region', EU)])
    expect(row).toEqual({
      key: 'slos', label: 'Service level objectives', service: 'Service level objectives', signals: null,
      state: 'not_checked', stateText: 'Not checked', reason: '2 set · 2 outside us-east-1, not checked right now', link: null, retry: null,
    })
    expect([row.label, row.stateText, row.reason].join(' · ')).toBe('Service level objectives · Not checked · 2 set · 2 outside us-east-1, not checked right now')
    expect(row.reason).not.toMatch(/at risk/)
  })

  it('no-region SLOs: no segment (none is locked), never "couldn\'t be evaluated", never in the outside-home segment', () => {
    const { slo, row } = rowFor([ev('healthy', HOME), ev('not_checked_region_not_recorded'), ev('not_checked_region_not_recorded')])
    expect(slo).toEqual({ state: 'ok', count: 3, breached: 0, unevaluated: 0, notChecked: 2 })
    expect(row).toMatchObject({ state: 'monitored', stateText: 'Monitored', reason: '3 set · 0 at risk' })
  })

  it('L-4 follow-up: only no-region SLOs: the neutral "Not checked", never "Monitored"', () => {
    const { slo, row } = rowFor([ev('not_checked_region_not_recorded'), ev('not_checked_region_not_recorded')])
    expect(slo).toEqual({ state: 'ok', count: 2, breached: 0, unevaluated: 0, notChecked: 2 })
    expect(row).toMatchObject({ state: 'not_checked', stateText: 'Not checked', reason: '2 set' })
  })

  it('L-4 follow-up: OFF-skipped and no-region mixed, none checked: the neutral "Not checked"', () => {
    const { row } = rowFor([ev('not_checked_outside_region', EU), ev('not_checked_region_not_recorded'), ev('not_checked_outside_region', 'ap-south-1')])
    expect(row).toMatchObject({ state: 'not_checked', stateText: 'Not checked', reason: `3 set · 2 outside ${HOME}, not checked right now` })
  })

  it('L-4 follow-up: one evaluated SLO among them: "Monitored" with the right counts', () => {
    const { slo, row } = rowFor([ev('not_checked_outside_region', EU), ev('not_checked_region_not_recorded'), ev('breached', HOME)])
    expect(slo).toEqual({ state: 'ok', count: 3, breached: 1, unevaluated: 0, notChecked: 2, outsideNotChecked: { count: 1, home: HOME } })
    expect(row).toMatchObject({ state: 'monitored', stateText: 'Monitored', reason: `3 set · 1 at risk · 1 outside ${HOME}, not checked right now` })
    // An SLO that was attempted but couldn't be evaluated is still an evaluated one: "Monitored", with "at risk" kept.
    expect(rowFor([ev('not_checked_region_not_recorded'), ev('check_failed', HOME)]).row).toMatchObject({ state: 'monitored', reason: "2 set · 0 at risk · 1 couldn't be evaluated" })
  })

  it('unchanged: the statuses "couldn\'t be evaluated" counted before still count', () => {
    const { slo, row } = rowFor([ev('healthy', HOME), ev('insufficient_data', HOME), ev('resource_not_found'), ev('aws_not_connected'), ev('check_failed', HOME), ev('resource_ambiguous')])
    expect(slo).toMatchObject({ count: 6, breached: 0, unevaluated: 5 })
    expect(row.reason).toBe("6 set · 0 at risk · 5 couldn't be evaluated")
  })

  it('ON: an outside-home read and an OFF skip never mix; the checked segment is unchanged', () => {
    const { row } = rowFor([ev('healthy', EU), ev('check_failed', EU)])
    expect(row.reason).toBe(`2 set · 0 at risk · 1 couldn't be evaluated · 1 outside ${HOME}, checked because you set them up`)
  })

  it('outsideHomeSloSkips counts only scope skips that name the home region', () => {
    expect(SLO_NOT_CHECKED_STATUSES).toEqual(new Set(['not_checked_outside_region', 'not_checked_region_not_recorded']))
    expect(outsideHomeSloSkips([ev('not_checked_region_not_recorded'), ev('healthy', EU), ev('check_failed', EU), ev('resource_ambiguous')])).toBeUndefined()
    // A skip the backend sent without its home region: not countable in the segment.
    const noHome = { status: 'not_checked_outside_region', resourceRegion: EU }
    expect(outsideHomeSloSkips([noHome])).toBeUndefined()
    expect(outsideHomeSloSkips([ev('not_checked_outside_region', EU), ev('not_checked_outside_region', 'ap-south-1')])).toEqual({ count: 2, home: HOME })
  })
})

describe('L-4: useSloSummary carries the skips from the evaluate answer to the row', () => {
  afterEach(() => { vi.restoreAllMocks() })

  it('OFF answer with skipped, failed, ambiguous and no-region SLOs', async () => {
    const answer = [ev('healthy', HOME), ev('check_failed', HOME), ev('resource_ambiguous'), ev('not_checked_outside_region', EU), ev('not_checked_region_not_recorded')]
    vi.spyOn(sloService, 'evaluateAll').mockResolvedValue(answer.map((evaluation, i) => ({ definition: { id: `s${i}` }, evaluation })) as never)
    const { result } = renderHook(() => useSloSummary(known))
    await waitFor(() => expect(result.current.slo.state).toBe('ok'))
    expect(result.current.slo).toEqual({ state: 'ok', count: 5, breached: 0, unevaluated: 2, notChecked: 2, outsideNotChecked: { count: 1, home: HOME } })
    expect(sloRow(result.current.slo, SEE).reason).toBe(`5 set · 0 at risk · 2 couldn't be evaluated · 1 outside ${HOME}, not checked right now`)
  })
})
