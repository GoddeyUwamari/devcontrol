/**
 * NEXT_PUBLIC_SECURITY_V2 (Security V2, F2a):
 * - on only for exactly 'true';
 * - off (or in demo mode), the V2 module is never loaded: a module-load counter stays at 0, and the same
 *   counter reaches 1 with the flag on, so the probe is live. The counter is per test: vi.resetModules()
 *   alone keeps vitest's mock registry (a factory runs once per file), so each test also re-registers the
 *   V2 mock with vi.doMock, and every off value and demo mode is proven on its own;
 * - the legacy page is the page at af3262e: SecurityContent's body is byte for byte the old SecurityPage
 *   body, and the whole file differs from af3262e only by the two imports and the wrapper.
 * The legacy render and its requests are pinned for every off value by security-flag-off.test.tsx.
 */
const m = vi.hoisted(() => {
  process.env.TZ = 'UTC'
  vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2026-10-23T15:00:00Z') })
  return { v2Loads: 0, demo: false, log: [] as string[] }
})

import { createHash } from 'crypto'
import { readFileSync } from 'fs'
import { join } from 'path'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, waitFor, act } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { isSecurityV2Enabled } from '../securityV2Flag'

vi.mock('@/lib/services/demo-mode.service', () => ({ demoModeService: { isEnabled: () => m.demo } }))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))
vi.mock('@/lib/api', () => {
  const reject = (method: string) => (path: string) => {
    m.log.push(`${method} ${path}`)
    return Promise.reject(Object.assign(new Error('Request failed with status code 500'), { response: { status: 500, data: {} } }))
  }
  const api = { get: reject('GET'), post: reject('POST'), put: reject('PUT'), delete: reject('DELETE') }
  return { default: api, api, handleApiResponse: (r: { data: { data: unknown } }) => r.data.data }
})

const OFF_VALUES = ['unset', '', 'false', 'TRUE', 'True', '1', 'yes', 'on', ' true', 'true ']
const stubFlag = (value: string) => vi.stubEnv('NEXT_PUBLIC_SECURITY_V2', value === 'unset' ? (undefined as unknown as string) : value)

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2026-10-23T15:00:00Z') })
  vi.resetModules()
  m.v2Loads = 0
  // Re-registered for every test, so its factory (the counter) runs again on this test's first load.
  vi.doMock('../overview/SecurityOverviewV2', () => {
    m.v2Loads += 1
    return { default: () => <div data-testid="security-v2-stub" /> }
  })
  m.demo = false
  m.log.length = 0
  global.fetch = vi.fn().mockResolvedValue({ ok: false, status: 500, json: async () => ({}) }) as unknown as typeof fetch
})
afterEach(() => { vi.unstubAllEnvs() })

/** A fresh copy of the page module (vi.resetModules), so a V2 load in one test can't hide one in another. */
async function renderPage() {
  const { default: SecurityPage } = await import('../page')
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const utils = render(<QueryClientProvider client={client}><SecurityPage /></QueryClientProvider>)
  // Let next/dynamic and the legacy page's requests run.
  for (let i = 0; i < 5; i++) await act(() => new Promise((r) => setTimeout(r, 0)))
  await waitFor(() => expect(client.isFetching()).toBe(0))
  return utils
}

describe('isSecurityV2Enabled', () => {
  it.each(OFF_VALUES)('is off for %j', (value) => {
    stubFlag(value)
    expect(isSecurityV2Enabled()).toBe(false)
  })
  it("is on only for 'true'", () => {
    stubFlag('true')
    expect(isSecurityV2Enabled()).toBe(true)
  })
})

describe('the V2 module is loaded only with the flag on, outside demo mode', () => {
  it.each(OFF_VALUES)('flag %j: the legacy page, V2 module loads = 0', async (value) => {
    stubFlag(value)
    await renderPage()
    expect(await screen.findByRole('heading', { level: 1, name: 'Cloud Security Command Center' })).toBeInTheDocument()
    expect(screen.queryByTestId('security-v2-stub')).toBeNull()
    expect(m.v2Loads).toBe(0)
  })
  it("flag 'true': the V2 module loads once and renders (the probe is live)", async () => {
    stubFlag('true')
    await renderPage()
    expect(await screen.findByTestId('security-v2-stub')).toBeInTheDocument()
    expect(m.v2Loads).toBe(1)
    expect(screen.queryByRole('heading', { name: 'Cloud Security Command Center' })).toBeNull()
  })
  it("flag 'true' in demo mode: the legacy page, V2 module loads = 0 (plan Q13)", async () => {
    stubFlag('true')
    m.demo = true
    await renderPage()
    expect(await screen.findByRole('heading', { level: 1, name: 'Cloud Security Command Center' })).toBeInTheDocument()
    expect(screen.queryByTestId('security-v2-stub')).toBeNull()
    expect(m.v2Loads).toBe(0)
  })
  it("flag 'true' again, after the demo test: loads = 1 here too (the counter is per test, not per file)", async () => {
    stubFlag('true')
    await renderPage()
    expect(await screen.findByTestId('security-v2-stub')).toBeInTheDocument()
    expect(m.v2Loads).toBe(1)
  })
  it('flag off: the legacy page makes its own requests and nothing of the redesign', async () => {
    stubFlag('false')
    await renderPage()
    expect(m.log.some((l) => l.includes('/api/services/coverage') || l.includes('/api/aws-resources/compliance'))).toBe(false)
  })
})

describe('SecurityContent is the page at af3262e', () => {
  // PR 3d-2 (D10, R7, founder-approved): the legacy page prints each anomaly's own region and leaves the
  // segment out without one, in place of the literal "us-east-1". These are the only edits since af3262e
  // besides the wrapper; each must occur exactly once and is undone here before hashing, so every other
  // byte is still af3262e's.
  const D10_EDITS: Array<[after: string, before: string]> = [
    [
      "  const criticalAnomalies = anomalyData?.anomalies?.filter((a: AnomalyDetection) => a.severity === 'critical' && a.status === 'active').length ?? 0\n"
        + '  // PR 3d-2 (D10, R7): the anomalies\' own regions, never a literal. Named only when every counted anomaly has\n'
        + '  // one; otherwise the segment is left out.\n'
        + "  const criticalList: AnomalyDetection[] = anomalyData?.anomalies?.filter((a: AnomalyDetection) => a.severity === 'critical' && a.status === 'active') ?? []\n"
        + '  const criticalRegions = criticalList.length > 0 && criticalList.every((a) => !!a.region) ? [...new Set(criticalList.map((a) => a.region as string))] : []\n',
      "  const criticalAnomalies = anomalyData?.anomalies?.filter((a: AnomalyDetection) => a.severity === 'critical' && a.status === 'active').length ?? 0\n",
    ],
    [
      "impacting user-facing services{criticalRegions.length > 0 ? ` (${criticalRegions.join(', ')})` : ''}</span>",
      'impacting user-facing services (us-east-1)</span>',
    ],
    [
      "<span>{topRisk.resourceName ?? '—'}</span>{topRisk.region && <><span>·</span><span>{topRisk.region}</span></>}",
      "<span>{topRisk.resourceName ?? '—'}</span><span>·</span><span>us-east-1</span>",
    ],
    [
      "{anomaly.resourceName ? ` · ${anomaly.resourceName}` : ''}{anomaly.region ? ` · ${anomaly.region}` : ''}</span>",
      "{anomaly.resourceName ? ` · ${anomaly.resourceName}` : ''} · us-east-1</span>",
    ],
  ]
  // Multi-region default-on PR-1 (RC-M1, founder-approved sweep): a finding from an earlier scan of a region not
  // scanned now carries the C-5 label, and the count names that part (the FD-3 pattern). Undone the same way.
  const RC_M1_EDITS: Array<[after: string, before: string]> = [
    [
      "import { isSecurityV2Enabled } from './securityV2Flag'\nimport { REDESIGN_COPY } from '../services/redesignModel'\nimport { fromEarlierScanSuffix } from '../services/allResources'\n",
      "import { isSecurityV2Enabled } from './securityV2Flag'\n",
    ],
    [
      '  actionable: boolean\n  /** Multi-region default-on PR-1 (RC-M1, OD-5): of a region not scanned now, from an earlier scan; listed, labelled. */\n  fromEarlierScan?: true\n}',
      '  actionable: boolean\n}',
    ],
    [
      '        actionable: true,\n        ...(f.from_earlier_scan ? { fromEarlierScan: true as const } : {}),\n',
      '        actionable: true,\n',
    ],
    [
      "${findings.length === 1 ? '' : 's'}${fromEarlierScanSuffix(findings.filter((f) => f.fromEarlierScan).length)}`}",
      "${findings.length === 1 ? '' : 's'}`}",
    ],
    [
      '{finding.title}</p>\n                            {finding.fromEarlierScan && <p data-testid="from-earlier-scan" className="text-xs text-slate-500 m-0 mb-0.5">{REDESIGN_COPY.fromEarlier}</p>}\n',
      '{finding.title}</p>\n',
    ],
  ]
  // Services polish (founder-approved app-wide white page): the wrapper's background is the shared page token. Undone the same way.
  const WHITE_PAGE_EDITS: Array<[after: string, before: string]> = [
    [
      '<div className="min-h-screen bg-[var(--app-page-bg)] px-4 py-6 sm:px-6 sm:py-8 lg:px-14 lg:py-10 max-w-[1320px] mx-auto">',
      '<div className="min-h-screen bg-slate-50 px-4 py-6 sm:px-6 sm:py-8 lg:px-14 lg:py-10 max-w-[1320px] mx-auto">',
    ],
  ]
  // Services polish follow-up (founder-approved): the cards that sit on the white page take the shared APP_CARD frame. Undone the same way.
  const CARD_FRAME_EDITS: Array<[after: string, before: string]> = [
    [
      'import { APP_CARD } from \'@/components/ui/app-card\'\n',
      '',
    ],
    [
      'import { cn } from \'@/lib/utils\'\n',
      '',
    ],
    [
      '<div className={`${APP_CARD} bg-white p-5 border-t-[3px] border-t-violet-600`}>',
      '<div className="bg-white rounded-xl p-5 border border-slate-100 border-t-[3px] border-t-violet-600">',
    ],
    [
      '<div className={cn(APP_CARD, \'bg-white p-5\', criticalAnomalies > 0 && \'border-red-100\')}>',
      '<div className={`bg-white rounded-xl p-5 border ${criticalAnomalies > 0 ? \'border-red-100\' : \'border-slate-100\'}`}>',
    ],
    [
      '<div className={`${APP_CARD} bg-white p-5`}>\n          <p className="text-xs font-semibold text-slate-500 uppercase tracking-widest mb-3">Compliance Status</p>',
      '<div className="bg-white rounded-xl p-5 border border-slate-100">\n          <p className="text-xs font-semibold text-slate-500 uppercase tracking-widest mb-3">Compliance Status</p>',
    ],
    [
      '<div className={`${APP_CARD} bg-white p-5 sm:p-8`}>\n          <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 mb-6">',
      '<div className="bg-white rounded-xl p-5 sm:p-8 border border-slate-100">\n          <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 mb-6">',
    ],
    [
      '<div className={`${APP_CARD} bg-white p-5 sm:p-8`}>\n          <h2 className="text-xs font-semibold text-slate-500 uppercase tracking-widest mb-5">Top Security Gaps</h2>',
      '<div className="bg-white rounded-xl p-5 sm:p-8 border border-slate-100">\n          <h2 className="text-xs font-semibold text-slate-500 uppercase tracking-widest mb-5">Top Security Gaps</h2>',
    ],
    [
      '<div className={`${APP_CARD} bg-white p-5`}>\n          <div className="flex items-center justify-between mb-5">\n            <h2 className="text-xs font-semibold text-slate-500 uppercase tracking-widest">Active Anomalies</h2>',
      '<div className="bg-white rounded-xl p-5 border border-slate-100">\n          <div className="flex items-center justify-between mb-5">\n            <h2 className="text-xs font-semibold text-slate-500 uppercase tracking-widest">Active Anomalies</h2>',
    ],
    [
      '<div className={`${APP_CARD} bg-white p-5`}>\n          <div className="flex items-center justify-between mb-5">\n            <h2 className="text-xs font-semibold text-slate-500 uppercase tracking-widest">Compliance Frameworks</h2>',
      '<div className="bg-white rounded-xl p-5 border border-slate-100">\n          <div className="flex items-center justify-between mb-5">\n            <h2 className="text-xs font-semibold text-slate-500 uppercase tracking-widest">Compliance Frameworks</h2>',
    ],
    [
      '<div id="findings" className={`${APP_CARD} bg-white p-5`}>',
      '<div id="findings" className="bg-white rounded-xl p-5 border border-slate-100">',
    ],
    [
      '<div className={`${APP_CARD} bg-white p-5 sm:p-6 flex items-center gap-4 cursor-pointer hover:border-slate-300 transition-all`}>',
      '<div className="bg-white rounded-xl p-5 sm:p-6 border border-slate-100 flex items-center gap-4 cursor-pointer hover:border-slate-300 hover:shadow-sm transition-all">',
    ],
  ]
  // PR-P2b (F1, founder-approved): a failed scan shows the server's own text, never "check your AWS connection". Undone the same way.
  const SCAN_FAILURE_EDITS: Array<[after: string, before: string]> = [
    [
      'import { incompleteScanText, scanFailureText } from \'@/lib/scan-failure\'\n',
      '',
    ],
    [
      '    } catch (error) {\n      toast.error(scanFailureText(error))\n',
      '    } catch {\n      toast.error(\'Scan failed — check your AWS connection\')\n',
    ],
    // M1: a scan that finished without every step shows the server's note instead of "Scan complete".
    [
      '      const incomplete = incompleteScanText(result)\n      if (incomplete) toast.warning(incomplete)\n      else toast.success(`Scan complete',
      '      toast.success(`Scan complete',
    ],
  ]
  const current = readFileSync(join(process.cwd(), 'app/(app)/security/page.tsx'), 'utf8')
  const source = [...D10_EDITS, ...RC_M1_EDITS, ...WHITE_PAGE_EDITS, ...CARD_FRAME_EDITS, ...SCAN_FAILURE_EDITS].reduce((text, [after, before]) => (text.split(after).length === 2 ? text.replace(after, () => before) : text), current)

  it('D10: each region edit occurs exactly once, and no "us-east-1" literal is left in the page', () => {
    for (const [after] of D10_EDITS) expect(current.split(after)).toHaveLength(2)
    expect(current).not.toContain('us-east-1')
  })
  it('white page: the wrapper background edit occurs exactly once', () => {
    for (const [after] of WHITE_PAGE_EDITS) expect(current.split(after)).toHaveLength(2)
  })
  it('card frame: each edit occurs exactly once', () => {
    for (const [after] of CARD_FRAME_EDITS) expect(current.split(after)).toHaveLength(2)
  })
  it('PR-P2b: each scan-failure edit occurs exactly once', () => {
    for (const [after] of SCAN_FAILURE_EDITS) expect(current.split(after)).toHaveLength(2)
  })
  it('RC-M1: each earlier-scan edit occurs exactly once', () => {
    for (const [after] of RC_M1_EDITS) expect(current.split(after)).toHaveLength(2)
  })
  const sha256 = (text: string) => createHash('sha256').update(text).digest('hex')
  // Computed from `git show af3262e:'app/(app)/security/page.tsx'` (the page before Security V2).
  const AF3262E_BODY_SHA256 = '2e8dc819bd1e8438f99d5215517f33ecafbdd4c59d64390668e03f8a2ce0498b'
  const AF3262E_FILE_SHA256 = '27dbaf73b9bc362d5f1293cbf28b4139d1bf8b164f601282e492d62bb90ff315'
  const ADDED_IMPORTS = "import dynamic from 'next/dynamic'\nimport { isSecurityV2Enabled } from './securityV2Flag'\n"
  const WRAPPER = /const SecurityOverviewV2 = dynamic\(\(\) => import\('\.\/overview\/SecurityOverviewV2'\)\)\n\n\/\*\*[\s\S]*?\*\/\nexport default function SecurityPage\(\) \{\n  if \(!isSecurityV2Enabled\(\) \|\| demoModeService\.isEnabled\(\)\) return <SecurityContent \/>\n  return <SecurityOverviewV2 \/>\n\}\n\nfunction SecurityContent\(\) \{\n/

  it("SecurityContent's body is byte for byte the old SecurityPage body", () => {
    const parts = source.split('function SecurityContent() {\n')
    expect(parts).toHaveLength(2)
    expect(sha256(parts[1])).toBe(AF3262E_BODY_SHA256)
  })
  it('the file is af3262e plus exactly the two imports and the wrapper', () => {
    expect(source.split(ADDED_IMPORTS)).toHaveLength(2)
    expect(source.match(new RegExp(WRAPPER.source, 'g'))).toHaveLength(1)
    const restored = source.replace(ADDED_IMPORTS, '').replace(WRAPPER, 'export default function SecurityPage() {\n')
    expect(sha256(restored)).toBe(AF3262E_FILE_SHA256)
  })
})
