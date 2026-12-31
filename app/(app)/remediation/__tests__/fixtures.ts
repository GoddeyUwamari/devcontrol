/**
 * The remediation page's backend, as its routes answer (backend/src/routes/remediation-approvals.routes.ts,
 * cost-recommendations, aws-resources, aws accounts). Not a test file itself. Synthetic values only.
 * Times are relative to now: awaiting approval depends on how old the evidence is.
 */
const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
export const ago = (ms: number) => new Date(Date.now() - ms).toISOString()
export const ahead = (ms: number) => ago(-ms)
export { MINUTE, HOUR, DAY }

export const WORKER = 'i-0a1b2c3d4e5f67f3a'
const SNAPSHOT = 'snap-0a1b2c3d'
export const BACKEND_SENTENCE = 'A sentence only the backend could have written.'

type Row = Record<string, unknown>

/** A low-activity finding, as GET /api/cost-recommendations sends it. */
export const idleFinding = (over: Row = {}) => ({
  id: 'finding-1', resource_id: WORKER, resource_name: 'worker-batch', resource_type: 'EC2', issue: 'Idle Instance', description: '', potential_savings: '0.00',
  severity: 'MEDIUM', status: 'ACTIVE', aws_region: 'us-east-1', created_at: ago(DAY), updated_at: ago(HOUR), resolved_at: null,
  metadata: {
    rule_version: 2, rule: { id: 'ec2_low_activity', version: 2 }, instance_type: 't3.large',
    low_activity: {
      evaluated_at: ago(HOUR), launch_time: '2026-08-03T14:00:00.000Z', window_start: ago(30 * DAY + HOUR), window_end: ago(HOUR), worst: { cpu_peak_percent: 1.4 },
    },
  },
  ...over,
})
export const manualFindings = () => [
  { ...idleFinding(), id: 'finding-ebs', resource_id: 'vol-0aa', resource_name: 'data-old-2', resource_type: 'EBS', issue: 'Unattached EBS Volume', potential_savings: '20.00', metadata: { size_gb: 200, volume_type: 'gp2', savings_basis: 'estimated: EBS list price' } },
  { ...idleFinding(), id: 'finding-eip', resource_id: 'eipalloc-0bb', resource_name: null, resource_type: 'EIP', issue: 'Unused Elastic IP', potential_savings: '3.60', metadata: { savings_basis: 'estimated: AWS public IPv4 list price' } },
]

const resource = (resource_id: string, resource_name: string, tags: Record<string, string>) => ({ id: resource_id, resource_id, resource_name, region: 'us-east-1', tags })
const INVENTORY: Record<string, Row[]> = {
  ec2: [resource(WORKER, 'worker-batch', { Name: 'Nightly batch', service: 'worker', Environment: 'staging', Owner: 'Data team' })],
  ebs: [resource('vol-0aa', 'data-old-2', { environment: 'production', team: 'Platform team' })],
}

/** One approval as the list has it; `run` as runSummary. */
export const approval = (over: Row = {}) => ({
  id: 'approval-1', status: 'approved', resourceId: WORKER, region: 'us-east-1', account: { nickname: null, lastFour: '4417' }, findingId: 'finding-1',
  evidence: { instance: { type: 't3.large' }, tags: { owner: 'Data team', team: null, environment: 'staging' }, finding: { evaluated_at: ago(7 * HOUR) } },
  risk: { level: 'low', reasons: [] }, approvedBy: { name: 'Goddey' }, approvedByYou: true, approvedAt: ago(6 * HOUR), expiresAt: ahead(18 * HOUR),
  closedAt: null, closedReason: null, run: null, ...over,
})
export const run = (over: Row = {}) => ({
  state: 'completed', status: 'stopped_by_devcontrol', message: BACKEND_SENTENCE, code: 'stopped_by_devcontrol', snapshotId: SNAPSHOT, startedAt: ago(6 * HOUR), finishedAt: ago(5 * HOUR), cancelledByPause: false, ...over,
})
/** An approval whose run ended with `code`. */
export const ended = (code: string | null, runOver: Row = {}, over: Row = {}) => approval({ status: 'executed', closedAt: ago(5 * HOUR), run: run({ code, ...runOver }), ...over })
export const applyingApproval = (over: Row = {}) => approval({ status: 'executing', run: run({ state: 'running', status: 'in_progress', code: null, finishedAt: null }), ...over })

const event = (name: string, createdAt: string, reason: string | null = null, actorName: string | null = null) => ({ event: name, actorName, reason, createdAt })
const START = 6 * HOUR
/** The history of a run up to the stop being accepted, or up to its reply being lost. */
export const runHistory = (stop: 'accepted' | 'lost' | 'none') => [
  event('approval.created', ago(START), null, 'Goddey'),
  event('execution.started', ago(START), null, 'Goddey'),
  event('precheck.passed', ago(START - MINUTE)),
  ...(stop === 'none' ? [] : [
    event('snapshot.state_changed', ago(START - 6 * MINUTE), 'completed'),
    event('step.claimed', ago(START - 7 * MINUTE), 'stop_instances'),
    event(stop === 'accepted' ? 'step.succeeded' : 'step.outcome_unknown', ago(START - 7 * MINUTE), 'stop_instances'),
  ]),
]
export const detailRun = (over: Row = {}) => ({
  id: 'run-1', status: 'stop_accepted', message: BACKEND_SENTENCE, phase: 'verification', code: null, startedAt: ago(START), finishedAt: null,
  snapshot: { id: SNAPSHOT, state: 'completed', sizeGb: 30 }, confirmedStoppedAt: null, ...over,
})

export const preview = (over: Row = {}) => ({
  findingId: 'finding-1', resourceId: WORKER, region: 'us-east-1', risk: { level: 'low', reasons: [] }, autoAssignedPublicIp: false, elasticIp: false, instanceStore: false,
  rootDisk: { sizeGb: 30, type: 'gp3' }, tags: { environment: 'staging', owner: 'Data team' }, ...over,
})

export interface Reply { status: number; body: unknown }
const ok = (data: unknown): Reply => ({ status: 200, body: { success: true, data } })
export const refuse = (status: number, code: string, error: string): Reply => ({ status, body: { success: false, code, error } })

export interface World {
  connection: 'connected' | 'not_connected' | 'ambiguous'
  applyingEnabled: boolean
  truncated: boolean
  approvals: Array<ReturnType<typeof approval>>
  details: Record<string, { run: Row | null; history: Row[] }>
  findings: Row[]
  access: Row
  pause: Row
  preview: Row
  /** Overrides by "METHOD path"; answers before anything else. */
  replies: Record<string, Reply | (() => Reply)>
}
export const world = (over: Partial<World> = {}): World => ({
  connection: 'connected', applyingEnabled: true, truncated: false, approvals: [], details: {}, findings: [idleFinding(), ...manualFindings()],
  access: { status: 'ready', statusCode: null, lastCheckedAt: ago(MINUTE) }, pause: { paused: false, pausedBy: null, pausedAt: null }, preview: preview(), replies: {}, ...over,
})

const account = (id: number, account_id: string) => ({
  id, org_id: 'org-1', account_id, role_arn: `arn:aws:iam::${account_id}:role/DevControl`, nickname: null, region: 'us-east-1', connected_at: '2026-11-20T09:00:00.000Z', status: 'active',
})
const BASE = '/api/remediation-approvals'

/** The answer to one request, or null when the page isn't expected to make it. */
export function answer(w: World, method: string, url: string): Reply | null {
  const [path, query = ''] = url.split('?')
  const params = new URLSearchParams(query)
  const override = w.replies[`${method} ${path}`]
  if (override) return typeof override === 'function' ? override() : override
  if (method === 'GET') {
    if (path === '/api/aws/accounts') {
      const data = w.connection === 'not_connected' ? [] : [account(1, '111122224417'), ...(w.connection === 'ambiguous' ? [account(2, '111122225528')] : [])]
      return { status: 200, body: { success: true, data, connection: { state: w.connection } } }
    }
    if (path === '/api/cost-recommendations/analysis-runs') return ok([{ id: 'scan-1', status: 'completed', started_at: ago(HOUR + MINUTE), completed_at: ago(HOUR - MINUTE), created_at: ago(HOUR) }])
    if (path === '/api/cost-recommendations') return ok(w.findings.filter((f) => !params.get('resource_type') || f.resource_type === params.get('resource_type')))
    if (path === '/api/aws-resources') return ok({ resources: INVENTORY[params.get('resource_type') ?? ''] ?? [], total: 1 })
    if (path === BASE) return ok({ applyingEnabled: w.applyingEnabled, approvals: w.approvals, truncated: w.truncated })
    if (path === `${BASE}/pause`) return ok(w.pause)
    if (path === `${BASE}/access`) return ok(w.access)
    if (path.startsWith(`${BASE}/findings/`)) return ok({ preview: w.preview })
    const found = w.approvals.find((a) => path === `${BASE}/${a.id}`)
    if (found) {
      const { run: summary, ...rest } = found
      const { run: detail, history } = w.details[found.id] ?? {
        run: summary && detailRun({ code: (summary as Row).code, finishedAt: (summary as Row).finishedAt }), history: runHistory('accepted'),
      }
      return ok({ applyingEnabled: w.applyingEnabled, approval: rest, run: detail, history })
    }
    return null
  }
  if (path === BASE) return ok({ approval: approval() })
  if (path.startsWith(`${BASE}/`)) return ok({})
  return null
}
