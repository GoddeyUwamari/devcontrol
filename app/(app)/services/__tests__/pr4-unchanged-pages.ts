/**
 * PR-4 founder Q2 proof: the pages outside PR-4's scope (Connect AWS, Operational Health, Security) read the
 * shared home check (servicesTruth.homeRegionCheck), which 2a now changes. Their OUTPUT must not change. This
 * module computes that output for the locked round-4.2 fixtures; the baseline JSON next to it was produced by
 * the same function on main ac966209 (before PR-4), and pr4-unchanged-pages.test.ts compares the two.
 */
import { describeCoverage } from '../coverage'
import { homeRegionCheck, notCheckedLine, scanState } from '../servicesTruth'
import { resourceExplorerEvidence } from '../../admin/monitoring/operational-health/discoveryEvidence'
import type { ServicesCoverage } from '@/lib/services/aws-services.service'
import * as F from './__fixtures__/pr4-coverage-truth'

export const PIN_NOW = Date.parse('2026-12-14T13:30:00Z')

/** 2a fires: 4a, 4b, 4c, 4f, 4g, 4i. Not: 4h, 4h-2 (switch-off window), 4d (failure code on home), 4j and the flagged ones. */
export const PIN_FIXTURES: Record<string, ServicesCoverage> = {
  '4a': F.offPaid, '4b': F.offFree, '4c': F.offFreeEmpty, '4f': F.offPaidRunning, '4g': F.offPaidFailedOther, '4i': F.offEu,
  '4h': F.offAfterOn, '4h-2': F.offAfterOnHomeFail,
  '4d': F.homeOnly('us-east-1', 'resource_explorer_throttled', 9, F.PAID_TYPES),
  '4j': F.mrHomeNoView, '1': F.founder, '2a': F.freeFirstRunning, '2b': F.freeFirstDone, '3a': F.mixed, '3b': F.failedNewest, '3c': F.stopped,
}

/** What Connect AWS (ConnectedView.tsx:125), Operational Health (discoveryEvidence.ts) and Security (notCheckedLine) produce. */
export function pinnedOutputs(c: ServicesCoverage): unknown {
  const connect = describeCoverage(c, PIN_NOW, [], { ...scanState(c, PIN_NOW), home: homeRegionCheck(c) })
  const ops = Object.fromEntries(([false, true, null] as const).map((capped) => [String(capped), resourceExplorerEvidence(capped, { state: 'ok', data: c })]))
  const security = notCheckedLine(c, PIN_NOW, 'IAM roles and policies')
  return { connect, ops, security }
}
