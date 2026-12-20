/**
 * Shows today's check on the first visit of the day (O-6).
 *
 * The page asks for the saved list and the spend trend together. The trend
 * read is what starts a new check, in the backend's background, so the list
 * that came with it is the previous check's. After the trend answers, this
 * re-reads the SAVED LIST ONLY (GET /api/cost-anomalies: stored rows, no Cost
 * Explorer request, starts no check), up to 3 times, 4 seconds apart, and
 * stops as soon as the shown check is from today (UTC). It never requests the
 * trend: the list is written straight into its own cache entry, nothing is
 * invalidated.
 *
 * The previous result and its real "Checked …" time stay on the page
 * meanwhile. A failed re-read uses up one of the 3 and changes nothing: the
 * page keeps what it shows instead of turning into an error. An answer that
 * arrives after a newer list (a status change re-reads it too) is dropped.
 */
import { useEffect, useState } from 'react'
import { useQueryClient, type QueryKey } from '@tanstack/react-query'
import costAnomaliesService from '@/lib/services/cost-anomalies.service'

export const REREAD_LIMIT = 3
export const REREAD_DELAY_MS = 4_000

/**
 * `due`: the trend has answered today and the shown check isn't from today.
 * `visitKey`: organization, account and UTC day; each is tried once per page
 * visit. Returns whether a re-read is still to come.
 */
export function useRereadList({ queryKey, due, visitKey }: { queryKey: QueryKey; due: boolean; visitKey: string }): boolean {
  const queryClient = useQueryClient()
  const [doneKey, setDoneKey] = useState<string | null>(null)
  const active = due && doneKey !== visitKey
  const keyHash = JSON.stringify(queryKey)

  useEffect(() => {
    if (!active) return
    const key = JSON.parse(keyHash) as QueryKey
    let stopped = false
    let reads = 0
    let timer: ReturnType<typeof setTimeout>
    const readNext = async () => {
      reads += 1
      const before = queryClient.getQueryState(key)?.dataUpdatedAt
      try {
        const fresh = await costAnomaliesService.list()
        // Unmounted, already today's, or a newer list arrived while this one was on its way.
        if (stopped) return
        if (queryClient.getQueryState(key)?.dataUpdatedAt === before) queryClient.setQueryData(key, fresh)
      } catch {
        if (stopped) return
      }
      if (reads < REREAD_LIMIT) timer = setTimeout(readNext, REREAD_DELAY_MS)
      else setDoneKey(visitKey)
    }
    timer = setTimeout(readNext, REREAD_DELAY_MS)
    return () => { stopped = true; clearTimeout(timer) }
  }, [active, keyHash, queryClient, visitKey])

  return active
}
