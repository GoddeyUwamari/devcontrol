import { useQuery } from '@tanstack/react-query'
import { remediationApprovalsService, type Approval, type ApprovalDetail } from '@/lib/services/remediation-approvals.service'

export const APPROVALS_KEY = ['remediation-approvals'] as const
export const POLL_MS = 10_000

type Listed = Pick<Approval, 'id' | 'status'>

/** Keyed by the listed status too, so a sentence read while applying is never shown once it has ended. */
export const detailQuery = ({ id, status }: Listed) => ({
  queryKey: [...APPROVALS_KEY, 'detail', id, status],
  queryFn: () => remediationApprovalsService.detail(id),
  staleTime: 60_000,
  // Read again every 10 s while DevControl is applying it.
  refetchInterval: (query: { state: { data?: ApprovalDetail } }) => (query.state.data?.approval.status === 'executing' ? POLL_MS : false as const),
})

/** One approval with its run's own sentence and its history. Every role may read it; it isn't rate limited. */
export const useApprovalDetail = (approval: Listed, enabled: boolean) => useQuery({ ...detailQuery(approval), enabled })
