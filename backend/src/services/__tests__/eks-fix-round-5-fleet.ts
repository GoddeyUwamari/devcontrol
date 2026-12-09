/**
 * EKS health truth, backend fix round 5: the UI mock's example fleet (review-logs
 * eks-health-truth/ui-mock/mock-source/render.tsx), as DescribeCluster answers by cluster name.
 * Placeholders only: names from the mock, the documented placeholder account, no AWS text.
 *
 * Home region us-east-1 (8 clusters):
 *   payments      ACTIVE, issue IamRoleNotFound                    → failing, Health issues 1
 *   batch-v2      CREATING, issue Ec2SubnetNotFound                → failing (judged on its health data), 1
 *   reporting     ACTIVE, two issues AWS labels Other              → needs attention, Health issues 2
 *   analytics     ACTIVE, no health data                           → couldn't check (health_missing)
 *   staging-new   CREATING, no health data                         → creating with no health data
 *   legacy-old    DELETING                                         → being deleted
 *   temp-test     ResourceNotFoundException                        → deleted (not found)
 *   prod-api      ACTIVE, no issues                                → passing, Health issues 0
 * Other regions (2):
 *   prod          us-west-2, ACTIVE, no issues                     → passing, Health issues 0
 *   dr-cluster    eu-west-1, AccessDeniedException                 → couldn't check (access denied)
 * Plus 2 EC2 instances in the home region (passing), in the route tests.
 */
export const HOME = 'us-east-1'
export const WEST = 'us-west-2'
export const EU = 'eu-west-1'
export const ACCOUNT = '123456789012'

export const awsError = (name: string, status: number) => Object.assign(new Error(name), { name, $metadata: { httpStatusCode: status } })
const cluster = (status: string, health?: unknown) => async () => ({ cluster: { status, version: '1.30', ...(health === undefined ? {} : { health }) } })

export const ANSWERS = {
  failing: cluster('ACTIVE', { issues: [{ code: 'IamRoleNotFound' }] }),
  creatingIssue: cluster('CREATING', { issues: [{ code: 'Ec2SubnetNotFound' }] }),
  other: cluster('ACTIVE', { issues: [{ code: 'Other' }, { code: 'Other' }] }),
  noHealth: cluster('ACTIVE'),
  creatingNoHealth: cluster('CREATING'),
  creatingPassing: cluster('CREATING', { issues: [] }),
  deleting: cluster('DELETING'),
  deletingWithIssue: cluster('DELETING', { issues: [{ code: 'VpcNotFound' }] }),
  notFound: async () => {
    throw awsError('ResourceNotFoundException', 404)
  },
  passing: cluster('ACTIVE', { issues: [] }),
  accessDenied: async () => {
    throw awsError('AccessDeniedException', 403)
  },
  throttled: async () => {
    throw awsError('ThrottlingException', 400)
  },
} as const

export type AnswerKey = keyof typeof ANSWERS

export interface FleetCluster {
  name: string
  region: string
  answer: AnswerKey
}

export const MOCK_FLEET: FleetCluster[] = [
  { name: 'payments', region: HOME, answer: 'failing' },
  { name: 'batch-v2', region: HOME, answer: 'creatingIssue' },
  { name: 'reporting', region: HOME, answer: 'other' },
  { name: 'analytics', region: HOME, answer: 'noHealth' },
  { name: 'staging-new', region: HOME, answer: 'creatingNoHealth' },
  { name: 'legacy-old', region: HOME, answer: 'deleting' },
  { name: 'temp-test', region: HOME, answer: 'notFound' },
  { name: 'prod-api', region: HOME, answer: 'passing' },
  { name: 'prod', region: WEST, answer: 'passing' },
  { name: 'dr-cluster', region: EU, answer: 'accessDenied' },
]

/**
 * A fleet of 42 EKS clusters (more than the 25-row page) whose interesting clusters sort LAST in
 * both lists (neutral and other-region rows after the judged ones on Operational Health; names
 * after the "aa-" passing clusters on the Dashboard), so a count taken from the first page differs
 * from the full count:
 *   20 home passing ("aa-pass-NN"), 6 home creating with no health data, 3 home creating judged
 *   on health data, 4 home being deleted, 3 home deleted, 4 other-region passing, 2 other-region
 *   deleted (not found).
 */
export function bigFleet(): FleetCluster[] {
  const many = (count: number, prefix: string, region: string, answer: AnswerKey) =>
    Array.from({ length: count }, (_, i) => ({ name: `${prefix}-${String(i + 1).padStart(2, '0')}`, region, answer }))
  return [
    ...many(20, 'aa-pass', HOME, 'passing'),
    ...many(6, 'zz-creating', HOME, 'creatingNoHealth'),
    ...many(3, 'zz-creating-judged', HOME, 'creatingPassing'),
    ...many(4, 'zz-deleting', HOME, 'deleting'),
    ...many(3, 'zz-deleted', HOME, 'notFound'),
    ...many(4, 'zz-west', WEST, 'passing'),
    ...many(2, 'zz-west-gone', WEST, 'notFound'),
  ]
}

/** The answer for a cluster name in a fleet; an unknown name is a test bug. */
export function answerFor(fleet: FleetCluster[], name: string): () => Promise<unknown> {
  const c = fleet.find((f) => f.name === name)
  if (!c) throw new Error(`no answer for ${name}`)
  return ANSWERS[c.answer]
}
