/**
 * NEXT_PUBLIC_OBSERVABILITY_V2 (Operational Health, O1):
 * - on only for exactly 'true';
 * - off, or in demo mode (useDemoMode or the sales demo, until O4), the new module is never loaded: a
 *   module-load counter stays at 0, and the same counter reaches 1 with the flag on, so the probe is live.
 *   Each test re-registers the mock with vi.doMock after vi.resetModules(), so the counter is per test;
 * - the legacy page is the page at a93daef: the file differs from it only by two imports, the rename of
 *   MonitoringPage to MonitoringContent, the wrapper, the failed-request fix and the ECS counts (Dec 4).
 * The legacy render and its requests are pinned for every off value by monitoring-flag-off.test.tsx.
 */
const m = vi.hoisted(() => ({ v2Loads: 0, demo: false, salesDemo: false, log: [] as string[] }))

import { createHash } from 'crypto'
import { readFileSync } from 'fs'
import { join } from 'path'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, act } from '@testing-library/react'
import { isObservabilityV2Enabled } from '../observabilityV2Flag'

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn() }) }))
vi.mock('@/components/demo/demo-mode-toggle', () => ({ useDemoMode: () => m.demo }))
vi.mock('@/lib/demo/sales-demo-data', () => ({
  useSalesDemo: (selector?: (state: { enabled: boolean }) => unknown) => (selector ? selector({ enabled: m.salesDemo }) : { enabled: m.salesDemo }),
}))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))

const OFF_VALUES = ['unset', '', 'false', 'TRUE', 'True', '1', 'yes', 'on', ' true', 'true ']
const stubFlag = (value: string) => vi.stubEnv('NEXT_PUBLIC_OBSERVABILITY_V2', value === 'unset' ? (undefined as unknown as string) : value)
const LEGACY_TITLE = 'Infrastructure Intelligence'

beforeEach(() => {
  vi.resetModules()
  m.v2Loads = 0
  vi.doMock('../operational-health/OperationalHealthV2', () => {
    m.v2Loads += 1
    return { default: () => <div data-testid="observability-v2-stub" /> }
  })
  m.demo = false
  m.salesDemo = false
  m.log.length = 0
  global.fetch = vi.fn().mockImplementation((url: string) => {
    m.log.push(new URL(url, 'http://localhost').pathname)
    return Promise.resolve({ ok: false, status: 500, statusText: '500', json: async () => ({}) })
  }) as unknown as typeof fetch
})
afterEach(() => { vi.unstubAllEnvs() })

async function renderPage() {
  const { default: MonitoringPage } = await import('../page')
  const utils = render(<MonitoringPage />)
  for (let i = 0; i < 10; i++) await act(() => new Promise((r) => setTimeout(r, 0)))
  return utils
}

describe('isObservabilityV2Enabled', () => {
  it.each(OFF_VALUES)('is off for %j', (value) => {
    stubFlag(value)
    expect(isObservabilityV2Enabled()).toBe(false)
  })
  it("is on only for 'true'", () => {
    stubFlag('true')
    expect(isObservabilityV2Enabled()).toBe(true)
  })
})

describe('the new module is loaded only with the flag on, outside demo mode', () => {
  it.each(OFF_VALUES)('flag %j: the legacy page, new module loads = 0', async (value) => {
    stubFlag(value)
    const { unmount } = await renderPage()
    expect(await screen.findByRole('heading', { level: 1, name: LEGACY_TITLE })).toBeInTheDocument()
    expect(screen.queryByTestId('observability-v2-stub')).toBeNull()
    expect(m.v2Loads).toBe(0)
    unmount()
  })
  it("flag 'true': the new module loads once and renders (the probe is live)", async () => {
    stubFlag('true')
    const { unmount } = await renderPage()
    expect(await screen.findByTestId('observability-v2-stub')).toBeInTheDocument()
    expect(m.v2Loads).toBe(1)
    expect(screen.queryByRole('heading', { name: LEGACY_TITLE })).toBeNull()
    // The legacy page's requests are never made.
    expect(m.log).toEqual([])
    unmount()
  })
  it("flag 'true' in demo mode: the legacy page, new module loads = 0", async () => {
    stubFlag('true')
    m.demo = true
    const { unmount } = await renderPage()
    expect(await screen.findByRole('heading', { level: 1, name: LEGACY_TITLE })).toBeInTheDocument()
    expect(m.v2Loads).toBe(0)
    unmount()
  })
  it("flag 'true' in the sales demo: the legacy page, new module loads = 0", async () => {
    stubFlag('true')
    m.salesDemo = true
    const { unmount } = await renderPage()
    expect(await screen.findByRole('heading', { level: 1, name: LEGACY_TITLE })).toBeInTheDocument()
    expect(m.v2Loads).toBe(0)
    unmount()
  })
  it("flag 'true' again, after the demo tests: loads = 1 here too (the counter is per test)", async () => {
    stubFlag('true')
    const { unmount } = await renderPage()
    expect(await screen.findByTestId('observability-v2-stub')).toBeInTheDocument()
    expect(m.v2Loads).toBe(1)
    unmount()
  })
})

describe('MonitoringContent is the page at a93daef', () => {
  // The latest approved change (PR-P2b F6, F7): a failed connection check is never "not connected", and "Check AWS
  // Connection" is offered only for a broken connection (monitoring-connection-truth.test.tsx). Undone first, so
  // everything below reads the page as it was before it.
  const PRP2B: Array<[now: string, then: string]> = [
    [
      '  // PR-P2b (F6, F7): the connection check itself failed (never "not connected"), and whether the\n  // server said the connection is really broken (the only case with a "Check AWS Connection" button).\n  const [connectionCheckFailed, setConnectionCheckFailed] = useState(false)\n  const [connectionBroken, setConnectionBroken] = useState(false)\n',
      '',
    ],
    [
      '  // Null: the check failed, so nothing is known about the connection (PR-P2b F6).\n  const checkAwsConnection = useCallback(async (): Promise<boolean | null> => {\n',
      '  const checkAwsConnection = useCallback(async (): Promise<boolean> => {\n',
    ],
    [
      '      const connected = data.success && typeof data.data?.connected === \'boolean\' ? (data.data.connected as boolean) : null\n',
      '      const connected = data.success ? data.data.connected : false\n',
    ],
    [
      '      setConnectionCheckFailed(connected === null)\n',
      '',
    ],
    [
      '      setAwsConnected(null)\n      setConnectionCheckFailed(true)\n      return null\n',
      '      setAwsConnected(false)\n      return false\n',
    ],
    [
      '    setConnectionBroken(result.kind === \'connection_failed\')\n',
      '',
    ],
    [
      '  const fetchMetrics = useCallback(async (cwData?: any, connectedOverride?: boolean | null) => {\n',
      '  const fetchMetrics = useCallback(async (cwData?: any, connectedOverride?: boolean) => {\n',
    ],
    [
      '    const isConnected = connectedOverride === undefined ? awsConnected : connectedOverride\n',
      '    const isConnected = connectedOverride ?? awsConnected\n',
    ],
    [
      '    // The check failed: the same error card, never the "connect AWS" page (PR-P2b F6).\n    if (connectedOverride === null) {\n      setLoading(false); setMetricsAvailable(false); setCloudWatchMetrics(null)\n      setCoverage(null); setServices([]); setHealthSummary(null); setPagination(null)\n      setError({ type: \'connection\', message: "Couldn\'t check your AWS connection. Refresh to try again." })\n      return\n    }\n    // The connection is known again: an earlier failed check\'s card goes.\n    setError(null)\n',
      '',
    ],
    [
      '      fetchMetrics(undefined, connected)\n',
      '      fetchMetrics(undefined, false)\n',
    ],
    [
      '      {!isDemoActive && awsConnected !== true && !connectionCheckFailed && error && (\n',
      '      {!isDemoActive && awsConnected !== true && error && (\n',
    ],
    [
      '      {!isDemoActive && (awsConnected === true || connectionCheckFailed) && error && !cloudWatchMetrics && (\n',
      '      {!isDemoActive && awsConnected === true && error && !cloudWatchMetrics && (\n',
    ],
    [
      '          {error.action && <p className="text-sm text-slate-500 leading-relaxed max-w-md mx-auto mb-6">{error.action}</p>}\n',
      '          <p className="text-sm text-slate-500 leading-relaxed max-w-md mx-auto mb-6">{error.action}</p>\n',
    ],
    [
      '            {connectionBroken && !connectionCheckFailed && (\n              <a href="/settings/monitoring" className="bg-white text-slate-600 border border-slate-200 px-5 py-2.5 rounded-lg text-sm font-semibold no-underline hover:bg-slate-50 transition-colors">Check AWS Connection</a>\n            )}\n',
      '            <a href="/settings/monitoring" className="bg-white text-slate-600 border border-slate-200 px-5 py-2.5 rounded-lg text-sm font-semibold no-underline hover:bg-slate-50 transition-colors">Check AWS Connection</a>\n',
    ],
  ]
  const current = readFileSync(join(process.cwd(), 'app/(app)/admin/monitoring/page.tsx'), 'utf8')
  const source = PRP2B.reduce((text, [now, then]) => text.replace(now, () => then), current)
  const sha256 = (text: string) => createHash('sha256').update(text).digest('hex')
  // Computed from `git show a93daef:'app/(app)/admin/monitoring/page.tsx'` (the page before Operational Health).
  const A93DAEF_FILE_SHA256 = '25a96fca8ac8fae90b33aae6920d3c0b9a77d02c9be6b0a2a076597b126fe5f2'
  const ADDED_IMPORTS = "import dynamic from 'next/dynamic'\nimport { isObservabilityV2Enabled } from './observabilityV2Flag'\n"
  const WRAPPER = /\n\nconst OperationalHealthV2 = dynamic\(\(\) => import\('\.\/operational-health\/OperationalHealthV2'\)\)\n\n\/\*\*[\s\S]*?\*\/\nexport default function MonitoringPage\(\) \{\n  const demoMode = useDemoMode\(\)\n  const salesDemoMode = useSalesDemo\(\(state\) => state\.enabled\)\n  if \(!isObservabilityV2Enabled\(\) \|\| demoMode \|\| salesDemoMode\) return <MonitoringContent \/>\n  return <OperationalHealthV2 \/>\n\}\n$/

  // The one approved change since a93daef: a failed metrics request shows the error card
  // (monitoring-legacy-failure.test.tsx). Each pair is [the file now, the file at a93daef].
  const FAILED_REQUEST_FIX: Array<[string, string]> = [
    [
      "    // The held answer must go too: it gates the connected pill, \"Last checked\" and the\n    // error card below, so keeping it after a failure shows a blank or stale page.\n    setCloudWatchMetrics(null)\n    return null\n",
      '    return null\n',
    ],
    [
      "  // `cwData` is this refresh's own result. A null means it failed, so there is no fallback\n  // to `cloudWatchMetrics`: that would be an earlier answer, possibly for another range.\n  const fetchMetrics = useCallback(async (cwData?: any, connectedOverride?: boolean) => {\n    if (cwData && !demoMode) {\n      const data = cwData\n",
      '  const fetchMetrics = useCallback(async (cwData?: any, connectedOverride?: boolean) => {\n    const cw = cwData ?? cloudWatchMetrics\n    if (cw && !demoMode) {\n      const data = cw\n',
    ],
    [
      '      setCoverage(null); setServices([]); setHealthSummary(null); setPagination(null)\n',
      '',
    ],
  ]

  // The second approved change (ECS UI follow-up, copy approved Dec 4, ui-followup-copy.md §3 and the all-neutral
  // line, build §8.2/§8.6): the three count strings also name ECS services scaled to zero or deleted
  // (lib/resource-checks.ts notCountedParts), and a fleet of only those reads allNeutralLine instead of
  // "No check results yet" / "…no check has produced a result yet.". Line-neutral.
  const ECS_COUNTS: Array<[string, string]> = [
    [
      "import { allNeutralLine, checkCountsFrom, mapServiceRow, notCountedParts, requestCloudWatchMetrics, RESOURCE_CHECKS_DEFAULT_RANGE, type HealthSummary, type PaginationMeta, type ServiceHealth, type SystemStatus } from '@/lib/resource-checks'\n",
      "import { checkCountsFrom, mapServiceRow, requestCloudWatchMetrics, RESOURCE_CHECKS_DEFAULT_RANGE, type HealthSummary, type PaginationMeta, type ServiceHealth, type SystemStatus } from '@/lib/resource-checks'\n",
    ],
    [
      "  return counts.noIssues > 0 ? 'No issues detected' : (allNeutralLine(counts) ?? 'No check results yet')\n",
      "  return counts.noIssues > 0 ? 'No issues detected' : 'No check results yet'\n",
    ],
    [
      "                {notCountedParts(checkCounts).map((part) => <span key={part}> · {part}</span>)}\n",
      "                {checkCounts.undetermined > 0 && <> · {checkCounts.undetermined} undetermined</>}\n",
    ],
    [
      "                        ? `No issues detected in the latest resource checks: ${checkCounts.noIssues} of ${checkCounts.reporting} resource${checkCounts.reporting !== 1 ? 's' : ''} reporting telemetry${notCountedParts(checkCounts).length > 0 ? ` (${notCountedParts(checkCounts).join(', ')})` : ''}.${alerts.length > 0 ? ` ${alerts.length} active alert${alerts.length !== 1 ? 's' : ''}.` : ''}`\n",
      "                        ? `No issues detected in the latest resource checks: ${checkCounts.noIssues} of ${checkCounts.reporting} resource${checkCounts.reporting !== 1 ? 's' : ''} reporting telemetry${checkCounts.undetermined > 0 ? ` (${checkCounts.undetermined} undetermined)` : ''}.${alerts.length > 0 ? ` ${alerts.length} active alert${alerts.length !== 1 ? 's' : ''}.` : ''}`\n",
    ],
    [
      "                          ? (allNeutralLine(checkCounts) ?? `${checkCounts.reporting} resource${checkCounts.reporting !== 1 ? 's are' : ' is'} reporting telemetry, but no check has produced a result yet.`)\n",
      "                          ? `${checkCounts.reporting} resource${checkCounts.reporting !== 1 ? 's are' : ' is'} reporting telemetry, but no check has produced a result yet.`\n",
    ],
    [
      "              { label: 'Resource Checks', value: checkCounts && checkCounts.reporting > 0 ? `${checkCounts.noIssues} of ${checkCounts.reporting}` : '—', sub: checkCounts && checkCounts.reporting > 0 ? ['with no issues detected', ...notCountedParts(checkCounts)].join(' · ') : 'No resources reporting telemetry', color: checkCounts && checkCounts.reporting > 0 ? 'text-slate-900' : 'text-slate-300' },\n",
      "              { label: 'Resource Checks', value: checkCounts && checkCounts.reporting > 0 ? `${checkCounts.noIssues} of ${checkCounts.reporting}` : '—', sub: checkCounts && checkCounts.reporting > 0 ? `with no issues detected${checkCounts.undetermined > 0 ? ` · ${checkCounts.undetermined} undetermined` : ''}` : 'No resources reporting telemetry', color: checkCounts && checkCounts.reporting > 0 ? 'text-slate-900' : 'text-slate-300' },\n",
    ],
  ]

  // The third approved change (multi-region PR-5b, locked mock board 0, lock record N-2): the table words a not-checked
  // row with Operational Health's rule, so the page keeps the response's own home region and multiRegionEffective
  // (from the same sweep as `services`) and passes them to ServiceHealthTable. Nothing else on the page changes.
  const PR5B_SCOPE: Array<[string, string]> = [
    [
      "  const [services, setServices] = useState<ServiceHealth[]>([])\n  // Multi-region PR-5b (lock record N-2): the response's own home region and multiRegionEffective, from the same\n  // sweep as `services`, so a not-checked row is worded with Operational Health's rule.\n  const [servicesScope, setServicesScope] = useState<{ homeRegion: string | null; multiRegionEffective: boolean | undefined }>({ homeRegion: null, multiRegionEffective: undefined })\n",
      '  const [services, setServices] = useState<ServiceHealth[]>([])\n',
    ],
    [
      "      setServicesScope({\n        homeRegion: typeof data.region === 'string' && data.region !== '' ? data.region : null,\n        multiRegionEffective: typeof data.multiRegionEffective === 'boolean' ? data.multiRegionEffective : undefined,\n      })\n",
      '',
    ],
    [
      '            <ServiceHealthTable services={services} loading={loading} rangeLabel={timeRange} homeRegion={servicesScope.homeRegion} multiRegionEffective={servicesScope.multiRegionEffective} />\n',
      '            <ServiceHealthTable services={services} loading={loading} rangeLabel={timeRange} />\n',
    ],
  ]

  it('PR-P2b: each connection edit occurs exactly once', () => {
    for (const [now] of PRP2B) expect(current.split(now)).toHaveLength(2)
  })
  it('the file is a93daef plus exactly the two imports, the rename, the wrapper, the failed-request fix, the ECS counts, the PR-5b scope, the white page and PR-P2b', () => {
    // Services polish (founder-approved app-wide white page): the two wrappers' background is the shared page token.
    const WHITE_WRAPPER = 'min-h-screen bg-[var(--app-page-bg)] px-4'
    expect(source.split(WHITE_WRAPPER)).toHaveLength(3)
    expect(source.split(ADDED_IMPORTS)).toHaveLength(2)
    expect(source.split('function MonitoringContent() {\n')).toHaveLength(2)
    expect(WRAPPER.test(source)).toBe(true)
    for (const [now] of [...FAILED_REQUEST_FIX, ...ECS_COUNTS, ...PR5B_SCOPE]) expect(source.split(now)).toHaveLength(2)
    const restored = [...FAILED_REQUEST_FIX, ...ECS_COUNTS, ...PR5B_SCOPE].reduce((text, [now, then]) => text.replace(now, then), source)
      .replaceAll(WHITE_WRAPPER, 'min-h-screen bg-slate-50 px-4')
      .replace(ADDED_IMPORTS, '')
      .replace('function MonitoringContent() {\n', 'export default function MonitoringPage() {\n')
      .replace(WRAPPER, '')
    expect(sha256(restored)).toBe(A93DAEF_FILE_SHA256)
  })
})
