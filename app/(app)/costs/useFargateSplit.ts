'use client'

import { useState } from 'react'
import { skipToken, useQuery, useQueryClient } from '@tanstack/react-query'
import { getFargateSpend, FargateSpendRequestError, type FargateSpend, type FargateSpendResult } from '@/lib/services/fargate-spend.service'
import { noFargateSpend, showsAsZero } from './fargate-split'

/** The breakdown's cache entry: per organization and UTC day, like the page's other cost reads. */
export function fargateSplitKey(orgId: string | null | undefined, utcDay: string) {
  return ['costs-page', 'fargate-spend', orgId ?? null, utcDay] as const
}

/** The backend reuses a fill for 4 h (MONTHLY_COST_CACHE_TTL); the page keeps an unused entry as long. */
const FOUR_HOURS = 4 * 60 * 60 * 1000

export type FargateSplitState =
  | { kind: 'hidden' }
  /** `loaded`: this session's entry already holds a successful answer, so showing it again makes no request (Q-5). */
  | { kind: 'collapsed'; ecsMonthToDate: number; loaded: boolean }
  | { kind: 'loading' }
  | { kind: 'failed' }
  /** Cost Explorer's amounts are not all in USD (FD-7): the message, no figure and no button. */
  | { kind: 'currency' }
  | { kind: 'loaded'; data: FargateSpend }

/**
 * The Fargate split's state and its two actions (founder rulings 2, 3, 7, 9).
 *
 * - Shown only when ALL hold: the capability bit, a connected account, and an ECS month to date the page
 *   already has that is not $0 and not missing. Otherwise hidden, and nothing is ever requested.
 * - ONLY `show()` requests GET /api/platform/costs/fargate, and only when this day's entry has no answer.
 *   The query observer is never enabled: no fetch on mount, focus, reconnect, interval or invalidation,
 *   and no retry of any status. `show()` after `collapse()` reuses the loaded answer (no request).
 * - The entry holds no query function at rest (`skipToken`): the real one is lent to `show()`'s fetch only, and
 *   taken back when it settles. So once the page is gone (no observer, the entry kept 4 h), an unscoped
 *   `queryClient.refetchQueries()` or `invalidateQueries({ refetchType: 'all' })` anywhere in the app skips it
 *   (React Query treats a `skipToken` entry as disabled): no request, and a 503 stays in the entry (review N-2).
 * - Not in USD (FD-7), by the page's own trend or by the endpoint's answer: the message only, collapsed or open.
 *   When the trend already says so, nothing is ever requested.
 * - 503 (flag off): hidden for the session, never requested again. not_connected and "no Fargate spend"
 *   (lineItems 0 with totals): hidden. 502 (including the backend's held failure), 409 and anything
 *   else: failed, no figure, no retry.
 */
export function useFargateSplit({ orgId, utcDay, available, connected, ecsMonthToDate, ecsCurrencyNotUsd = false }: {
  orgId: string | null | undefined
  utcDay: string
  /** The server's capability bit (CostSummary.fargateSpendBreakdown === true). */
  available: boolean
  connected: boolean
  /** The ECS month to date from the page's own trend read; null when missing. */
  ecsMonthToDate: number | null
  /** That figure is not in USD (ecsMonthCurrencyNotUsd). */
  ecsCurrencyNotUsd?: boolean
}): { state: FargateSplitState; show: () => void; collapse: () => void } {
  const queryClient = useQueryClient()
  const queryKey = fargateSplitKey(orgId, utcDay)
  const common = { queryKey, staleTime: Infinity, gcTime: FOUR_HOURS, retry: false } as const
  /** The entry at rest: no query function, so nothing but show() can fetch it. */
  const passive = { ...common, queryFn: skipToken } as const
  /** show()'s one fetch: the only place the real query function is used. */
  const onClick = { ...common, queryFn: getFargateSpend } as const
  // A passive observer: reads the entry, never fetches it (enabled false, no query function). The one request is show()'s.
  const query = useQuery<FargateSpendResult, FargateSpendRequestError>({
    ...passive,
    enabled: false,
    retryOnMount: false,
    refetchOnMount: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  })
  const entry = JSON.stringify(queryKey)
  const [openFor, setOpenFor] = useState<string | null>(null)
  const expanded = openFor === entry

  const eligible = available && connected && !!orgId && ecsMonthToDate !== null && !showsAsZero(ecsMonthToDate)
  const result = query.data
  const flagOff = query.error instanceof FargateSpendRequestError && query.error.status === 503
  const hidden = !eligible || flagOff || result?.kind === 'not_connected' || (result?.kind === 'data' && noFargateSpend(result.data))

  const currencyNotUsd = ecsCurrencyNotUsd || result?.kind === 'currency_not_usd'
  const state: FargateSplitState = hidden ? { kind: 'hidden' }
    : currencyNotUsd ? { kind: 'currency' }
    : !expanded ? { kind: 'collapsed', ecsMonthToDate: ecsMonthToDate!, loaded: result?.kind === 'data' }
    : query.fetchStatus === 'fetching' || (result === undefined && !query.isError) ? { kind: 'loading' }
    : result?.kind === 'data' ? { kind: 'loaded', data: result.data }
    : { kind: 'failed' }

  const show = () => {
    if (!eligible || ecsCurrencyNotUsd) return
    setOpenFor(entry)
    if (query.data !== undefined || query.fetchStatus === 'fetching') return
    void queryClient.fetchQuery(onClick)
      .catch(() => { /* the error is the entry's state: failed or hidden */ })
      // Take the query function back, also when the page was left while loading (a mounted observer would
      // put skipToken back on its next render; without one, nothing else would).
      .finally(() => queryClient.getQueryCache()
        .find<FargateSpendResult, FargateSpendRequestError>({ queryKey, exact: true })
        ?.setOptions(queryClient.defaultQueryOptions<FargateSpendResult, FargateSpendRequestError>(passive)))
  }
  const collapse = () => setOpenFor(null)
  return { state, show, collapse }
}
