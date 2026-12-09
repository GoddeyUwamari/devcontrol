/**
 * eks-cluster-health.ts (EKS health truth, founder rulings Dec 7): the per-cluster state
 * from one DescribeCluster answer or error. Pure; no AWS call. Placeholders only.
 */
import { ClusterIssueCode } from '@aws-sdk/client-eks'
import {
  EKS_ISSUE_SEVERITY,
  EKS_NEUTRAL_LIFECYCLES,
  EKS_NOT_FOUND,
  eksCountOf,
  eksDetailForError,
  eksIssuesOf,
  evaluateEksClusterState,
  isEksClusterNotFoundError,
  legacyEksReasonOf,
  legacyEksStatusOf,
  type EksClusterHealthDetail,
} from '../eks-cluster-health'

const SENTINEL = 'AWS-TEXT-SENTINEL subnet-0123456789abcdef0'
const answer = (cluster: Record<string, unknown> | undefined) => ({ cluster } as any)
const active = (health: unknown) => answer({ name: 'placeholder', status: 'ACTIVE', version: '1.30', health })

describe('FD-9: one severity per AWS issue code, pinned to the installed SDK', () => {
  it('the table lists exactly the SDK\'s ClusterIssueCode values (an AWS addition is noticed here)', () => {
    expect(Object.keys(EKS_ISSUE_SEVERITY).sort()).toEqual(Object.values(ClusterIssueCode).sort())
  })

  it('every named code is failing; Other (no documented meaning) claims no severity', () => {
    for (const [code, severity] of Object.entries(EKS_ISSUE_SEVERITY)) {
      expect([code, severity]).toEqual([code, code === 'Other' ? null : 'failing'])
    }
  })

  it('an unknown code is the generic `unrecognized` code with no severity, and needs attention (never failing)', () => {
    const detail = evaluateEksClusterState(active({ issues: [{ code: 'SomethingAwsAddsLater', message: SENTINEL }] }))
    expect(detail.issues).toEqual([{ code: 'unrecognized', severity: null }])
    expect(detail.health).toBe('needs_attention')
    expect(detail.severity).toBe('needs_attention')
    expect(legacyEksStatusOf(detail)).toEqual({ status: 'degraded', monitored: true })
    expect(JSON.stringify(detail)).not.toContain('SomethingAwsAddsLater')
  })

  it('a known failing code beside an unknown one makes the cluster failing', () => {
    const detail = evaluateEksClusterState(active({ issues: [{ code: 'Weird' }, { code: 'KmsKeyDisabled' }] }))
    expect(detail.severity).toBe('failing')
    expect(eksCountOf(detail)).toBe('failing')
  })

  it('codes are de-duplicated in AWS order; a missing or non-string code is unrecognized', () => {
    expect(eksIssuesOf([{ code: 'VpcNotFound' }, { code: 'VpcNotFound' }, {}, { code: 7 }, null])).toEqual([
      { code: 'VpcNotFound', severity: 'failing' },
      { code: 'unrecognized', severity: null },
    ])
  })
})

describe('no AWS text, ever (E-1, E-3)', () => {
  it('issue messages and resource ids never reach the detail or the legacy reason', () => {
    const detail = evaluateEksClusterState(active({ issues: [{ code: 'Ec2SubnetNotFound', message: SENTINEL, resourceIds: [SENTINEL] }] }))
    expect(detail.issues).toEqual([{ code: 'Ec2SubnetNotFound', severity: 'failing' }])
    expect(JSON.stringify(detail)).not.toContain('SENTINEL')
    expect(legacyEksReasonOf(detail)).toBe('EKS reported cluster health issues')
  })

  it('an unrecognised status value is never echoed', () => {
    const detail = evaluateEksClusterState(answer({ status: `NEW_${SENTINEL}`, health: { issues: [] } }))
    expect(detail).toMatchObject({ health: 'couldnt_check', couldntCheckReason: 'status_unrecognized', lifecycle: null })
    expect(JSON.stringify(detail) + legacyEksReasonOf(detail)).not.toContain('SENTINEL')
  })

  it('a version that is not major.minor is dropped', () => {
    expect(evaluateEksClusterState(answer({ status: 'ACTIVE', version: SENTINEL, health: { issues: [] } })).version).toBeNull()
    expect(evaluateEksClusterState(active({ issues: [] })).version).toBe('1.30')
  })
})

describe('E-2: health is never assumed', () => {
  it.each([
    ['no health object', undefined],
    ['a health object with no issues list', {}],
    ['issues that are not a list', { issues: 'none' }],
  ])('ACTIVE with %s is couldn\'t check (health_missing), never passing', (_label, health) => {
    const detail = evaluateEksClusterState(active(health))
    expect(detail).toMatchObject({ lifecycle: 'active', health: 'couldnt_check', couldntCheckReason: 'health_missing' })
    expect(eksCountOf(detail)).toBe('couldnt_check')
    expect(legacyEksStatusOf(detail)).toEqual({ status: 'unknown', monitored: false })
  })

  it('an empty answer (no cluster) is couldn\'t check (empty_answer)', () => {
    expect(evaluateEksClusterState(answer(undefined))).toMatchObject({ health: 'couldnt_check', couldntCheckReason: 'empty_answer' })
    expect(evaluateEksClusterState(undefined)).toMatchObject({ couldntCheckReason: 'empty_answer' })
  })

  it('a missing status is couldn\'t check (status_missing)', () => {
    expect(evaluateEksClusterState(answer({ health: { issues: [] } }))).toMatchObject({ couldntCheckReason: 'status_missing' })
  })

  it('PENDING is couldn\'t check (status_unsupported), lifecycle kept', () => {
    expect(evaluateEksClusterState(answer({ status: 'PENDING', health: { issues: [] } }))).toMatchObject({
      lifecycle: 'pending', health: 'couldnt_check', couldntCheckReason: 'status_unsupported',
    })
  })
})

describe('FD-2: CREATING / UPDATING are neutral lifecycles; the health result is the verdict', () => {
  it.each(['CREATING', 'UPDATING'])('%s with no issues passes (never degraded)', (status) => {
    const detail = evaluateEksClusterState(answer({ status, health: { issues: [] } }))
    expect(detail).toMatchObject({ lifecycle: status.toLowerCase(), health: 'passing' })
    expect(legacyEksStatusOf(detail)).toEqual({ status: 'healthy', monitored: true })
    expect(legacyEksReasonOf(detail)).toBe(`EKS cluster is ${status.toLowerCase()} (in-progress AWS operation, not a failure)`)
  })

  it('UPDATING with an AWS issue still reports the issue', () => {
    const detail = evaluateEksClusterState(answer({ status: 'UPDATING', health: { issues: [{ code: 'IamRoleNotFound' }] } }))
    expect(eksCountOf(detail)).toBe('failing')
  })

  it('UPDATING with no health object is couldn\'t check, like ACTIVE', () => {
    expect(eksCountOf(evaluateEksClusterState(answer({ status: 'UPDATING' })))).toBe('couldnt_check')
  })
})

describe('FD-3: deleted / NotFound are neutral and left out; ambiguous failures stay couldn\'t check', () => {
  it('ResourceNotFoundException (by name) is not_found, excluded, never couldn\'t check', () => {
    const err = Object.assign(new Error(SENTINEL), { name: 'ResourceNotFoundException', $metadata: { httpStatusCode: 404 } })
    const detail = eksDetailForError(err, 'query_failed')
    expect(detail).toEqual({ ...EKS_NOT_FOUND })
    expect(eksCountOf(detail)).toBe('excluded')
    expect(legacyEksStatusOf(detail)).toEqual({ status: 'unknown', monitored: false })
    expect(JSON.stringify(detail)).not.toContain('SENTINEL')
  })

  it('a bare 404 without that name is ambiguous: couldn\'t check', () => {
    const err = Object.assign(new Error('x'), { name: 'Error', $metadata: { httpStatusCode: 404 } })
    expect(isEksClusterNotFoundError(err)).toBe(false)
    expect(eksDetailForError(err, 'query_failed')).toMatchObject({ health: 'couldnt_check', couldntCheckReason: 'describe_failed' })
  })

  it('DELETING is excluded whatever its health says', () => {
    for (const health of [{ issues: [] }, { issues: [{ code: 'VpcNotFound' }] }, undefined]) {
      expect(eksCountOf(evaluateEksClusterState(answer({ status: 'DELETING', health })))).toBe('excluded')
    }
  })

  it('refused / throttled / failed keep their own reason (role-aware wording on the page)', () => {
    expect(eksDetailForError(new Error('x'), 'access_denied').couldntCheckReason).toBe('describe_refused')
    expect(eksDetailForError(new Error('x'), 'throttled').couldntCheckReason).toBe('describe_throttled')
    expect(eksDetailForError(new Error('x'), 'query_failed').couldntCheckReason).toBe('describe_failed')
  })
})

describe('the one neutral list', () => {
  it('is exactly creating, updating (counted by health) and deleting, not_found (excluded)', () => {
    expect(EKS_NEUTRAL_LIFECYCLES).toEqual({
      creating: { excluded: false, neutralWithoutHealth: true },
      updating: { excluded: false, neutralWithoutHealth: false },
      deleting: { excluded: true, neutralWithoutHealth: false },
      not_found: { excluded: true, neutralWithoutHealth: false },
    })
  })

  it('FAILED is a verdict on its own (failing), even with no issues or no health', () => {
    for (const health of [{ issues: [] }, undefined]) {
      const detail = evaluateEksClusterState(answer({ status: 'FAILED', health }))
      expect(eksCountOf(detail)).toBe('failing')
      expect(legacyEksStatusOf(detail)).toEqual({ status: 'critical', monitored: true })
    }
  })

  it('legacy status follows the count for every count', () => {
    const cases: Array<[EksClusterHealthDetail, string]> = [
      [evaluateEksClusterState(active({ issues: [] })), 'healthy'],
      [evaluateEksClusterState(active({ issues: [{ code: 'Other' }] })), 'degraded'],
      [evaluateEksClusterState(active({ issues: [{ code: 'VpcNotFound' }] })), 'critical'],
      [evaluateEksClusterState(active(undefined)), 'unknown'],
      [{ ...EKS_NOT_FOUND }, 'unknown'],
    ]
    expect(cases.map(([d]) => legacyEksStatusOf(d).status)).toEqual(cases.map(([, s]) => s))
  })
})
