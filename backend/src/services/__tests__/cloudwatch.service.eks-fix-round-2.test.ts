/**
 * EKS health truth, backend fix round 2 (founder rulings Dec 7), R7 kept as built: "Health
 * issues" is AWS's raw issue count, and it is OMITTED whenever AWS supplied no health data:
 * never a made-up 0. Through the real evaluator (evaluateEksService) and Operational Health's
 * row (observabilityRowFor). No database, no AWS: the client is mocked. Placeholders only.
 *
 * R4 is tested in resourceExplorer.eks-cluster-match.test.ts; R6 in
 * cloudwatch.service.eks-fix-round-1.test.ts (backend totals) and
 * components/dashboard/__tests__/resource-checks-eks.test.tsx (Dashboard list).
 */
import { EKSClient } from '@aws-sdk/client-eks'
import { CloudWatchService, type CloudWatchServiceHealth } from '../cloudwatch.service'
import { observabilityRowFor, type RowContext } from '../observability-states'

const HOME = 'us-east-1'
const ACCOUNT = '123456789012'

const awsError = (name: string, status: number) => Object.assign(new Error(name), { name, $metadata: { httpStatusCode: status } })
const cluster = (status: string, health?: unknown) => async () => ({ cluster: { status, version: '1.30', ...(health === undefined ? {} : { health }) } })

// Every DescribeCluster answer in which AWS supplied no health data (no `health.issues` list).
const NO_HEALTH_DATA: Record<string, () => Promise<unknown>> = {
  'ACTIVE, no health object': cluster('ACTIVE'),
  'ACTIVE, health {}': cluster('ACTIVE', {}),
  'ACTIVE, health.issues null': cluster('ACTIVE', { issues: null }),
  'ACTIVE, health.issues not a list': cluster('ACTIVE', { issues: 'none' }),
  'CREATING, no health object': cluster('CREATING'),
  'UPDATING, no health object': cluster('UPDATING'),
  'DELETING, no health object': cluster('DELETING'),
  // FAILED is a verdict on its own (needs attention); AWS still gave no issue count to show.
  'FAILED, no health object': cluster('FAILED'),
  'empty answer': async () => ({}),
  'refused': async () => { throw awsError('AccessDeniedException', 403) },
  'throttled': async () => { throw awsError('ThrottlingException', 400) },
  'failed': async () => { throw awsError('InternalServerError', 500) },
  'not found': async () => { throw awsError('ResourceNotFoundException', 404) },
}

let n = 0
async function evaluated(answer: () => Promise<unknown>) {
  n++
  const resource = {
    id: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
    resource_id: `placeholder-cluster-${n}`,
    resource_name: `placeholder-cluster-${n}`,
    resource_type: 'eks',
    resource_arn: `arn:aws:eks:${HOME}:${ACCOUNT}:cluster/placeholder-cluster-${n}`,
    region: HOME,
    status: 'unknown',
    metadata: null,
  }
  const client = new EKSClient({ region: HOME })
  ;(client as any).send = jest.fn(answer)
  const evidence = new Map<string, any>()
  const row: CloudWatchServiceHealth = await (new CloudWatchService() as any).evaluateEksService(client, resource, HOME, evidence)
  const ctx: RowContext = { accountId: ACCOUNT, region: HOME, rangeLabel: '1h', sweepAt: new Date('2026-12-07T12:00:00Z'), blockFailed: false, stored: undefined }
  return { row, oh: observabilityRowFor(resource as any, row, evidence.get(resource.id), ctx) }
}

const healthIssuesIn = (metrics: unknown) =>
  (Array.isArray(metrics) ? metrics : []).filter((m: any) => m?.label === 'Health issues' || m?.name === 'Health issues')

beforeEach(() => {
  jest.spyOn(console, 'error').mockImplementation(() => {})
  jest.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => jest.restoreAllMocks())

describe('R7: "Health issues" is omitted when AWS supplied no health data, never 0', () => {
  it.each(Object.keys(NO_HEALTH_DATA))('%s → no "Health issues" metric and no issue count, in the API row and in Operational Health', async (key) => {
    const { row, oh } = await evaluated(NO_HEALTH_DATA[key])
    expect(row.metrics).toBeUndefined()
    expect(row.signals?.issueCount).toBeUndefined()
    expect(healthIssuesIn(row.metrics)).toEqual([])
    expect(healthIssuesIn((oh as any).metrics)).toEqual([])
  })

  it('with AWS\'s issues list, the count is AWS\'s own: [] → 0 (a real answer), 2 issues → 2', async () => {
    const none = await evaluated(cluster('ACTIVE', { issues: [] }))
    expect(none.row.metrics).toEqual([{ label: 'Health issues', value: 0 }])
    expect(none.row.signals).toEqual({ issueCount: 0 })
    // Operational Health carries it when AWS supplied it (so the absences above are real).
    expect(healthIssuesIn(none.oh.metrics).map((m: any) => m.value)).toEqual([0])
    const two = await evaluated(cluster('ACTIVE', { issues: [{ code: 'VpcNotFound' }, { code: 'VpcNotFound' }] }))
    expect(two.row.metrics).toEqual([{ label: 'Health issues', value: 2 }])
    expect(two.row.signals).toEqual({ issueCount: 2 })
  })
})
