/**
 * PR-4 render checks: the Resource Explorer group row on the Services card (D6, R2-N1) and the Dashboard
 * header link's words (R4-N4), through the real components. Fixtures: the locked round-4.2 set.
 */
process.env.TZ = 'UTC'

import { describe, expect, it } from 'vitest'
import { readFileSync } from 'fs'
import { join } from 'path'
import { fireEvent, render, screen, within } from '@testing-library/react'
import { RegionCoverageCard } from '../RegionCoverageCard'
import { describeCoverageCard } from '../redesignModel'
import { DashboardHero, PARTLY_CHECKED_LINK } from '@/components/dashboard/dashboard-hero'
import { partlyCheckedLink } from '../../dashboard/regionPartial'
import * as F from './__fixtures__/pr4-coverage-truth'

const NOW = Date.parse('2026-12-14T13:30:00Z')

describe('the Resource Explorer group row (Services card)', () => {
  it('3a: the label, the shared sentence, Show regions, the list label and the opt-in member', () => {
    const { container } = render(<RegionCoverageCard view={describeCoverageCard(F.mixed, NOW)} now={NOW} />)
    const table = container.querySelector('table')!
    expect(within(table).getByText('5 regions partly checked · Resource Explorer has no default view')).toBeTruthy()
    expect(within(table).getAllByText("Resource Explorer has no default view in these regions, so some resource types (such as ECS, VPC and DynamoDB) weren't listed. Everything else was listed.")).toHaveLength(1)
    const list = within(table).getByRole('list', { name: 'Regions where Resource Explorer has no default view' })
    expect([...list.querySelectorAll('li')].map((li) => li.textContent)).toEqual(['ap-east-1 (opt-in, enabled)', 'ap-northeast-1', 'ap-south-1', 'eu-north-1', 'sa-east-1'])
    const summary = list.closest('details')!.querySelector('summary')!
    expect(summary.textContent).toBe('Show regions')
    fireEvent.click(summary)
    // Opt-in label only for the group's opt-in member (an ordinary group row keeps plain names).
    const notEnabled = within(table).getByRole('list', { name: /Regions not enabled/i })
    expect([...notEnabled.querySelectorAll('li')].every((li) => !li.textContent!.includes('('))).toBe(true)
  })

  it('board 1: twelve regions in one row; the per-region rows are gone only for the grouped twelve', () => {
    const { container } = render(<RegionCoverageCard view={describeCoverageCard(F.founder, NOW)} now={NOW} />)
    const table = container.querySelector('table')!
    expect(within(table).getByText('12 regions partly checked · Resource Explorer has no default view')).toBeTruthy()
    expect(within(table).getByRole('list', { name: 'Regions where Resource Explorer has no default view' }).querySelectorAll('li')).toHaveLength(12)
    for (const r of ['us-east-1', 'ap-southeast-1', 'eu-west-1', 'us-east-2', 'us-west-2']) expect(within(table).getAllByText(r).length).toBeGreaterThan(0)
  })
})

describe('the Dashboard header link (R4-N4)', () => {
  const link = (c: Parameters<typeof partlyCheckedLink>[0]) => {
    const l = partlyCheckedLink(c)
    render(<DashboardHero awsConnection="connected" orgName="Org" partlyCheckedHref={l?.href ?? null} partlyCheckedLabel={l?.label} />)
    return screen.queryByTestId('dashboard-partly-checked')
  }

  it('without a label prop the words are unchanged', () => {
    render(<DashboardHero awsConnection="connected" orgName="Org" partlyCheckedHref="/services#region-coverage" />)
    expect(screen.getByTestId('dashboard-partly-checked').textContent).toBe(PARTLY_CHECKED_LINK)
    expect(PARTLY_CHECKED_LINK).toBe('Some regions partly checked')
  })

  it('multi-region: "Some regions partly checked"', () => {
    expect(link(F.founder)!.textContent).toBe('Some regions partly checked')
  })

  it('flag off under 2a: "Home region partly checked", same target', () => {
    const a = link(F.offPaid)!
    expect(a.textContent).toBe('Home region partly checked')
    expect(a.getAttribute('href')).toBe('/services#region-coverage')
  })

  it('flag off without 2a: no link', () => {
    expect(link(F.offAfterOn)).toBeNull()
  })

  it('the page wires the label (and keeps the demo rule)', () => {
    const page = readFileSync(join(process.cwd(), 'app/(app)/dashboard/page.tsx'), 'utf8')
    expect(page).toContain('const partlyChecked = isDemoActive ? null : partlyCheckedLink(coverage)')
    expect(page).toContain('partlyCheckedHref={partlyChecked?.href ?? null}')
    expect(page).toContain('partlyCheckedLabel={partlyChecked?.label}')
  })
})
