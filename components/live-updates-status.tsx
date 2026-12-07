'use client'

import { useLayoutEffect } from 'react'
import { create } from 'zustand'
import { cn } from '@/lib/utils'

/**
 * The live-update channel's state (the socket to the backend, useWebSocket),
 * worded the same everywhere it shows: the floating ConnectionIndicator pill
 * and, on the Dashboard at phone width, the end of the header's scan line
 * (phone dashboard header, Option B, founder Dec 7).
 */
export const LIVE_UPDATES_LABEL = 'Live updates'
export const LIVE_UPDATES_PAUSED_LABEL = 'Live updates paused'

export const liveUpdatesLabel = (isConnected: boolean) => (isConnected ? LIVE_UPDATES_LABEL : LIVE_UPDATES_PAUSED_LABEL)

/** The pill's dot colour for each state (green open, red paused). */
export const liveUpdatesDot = (isConnected: boolean) => (isConnected ? 'bg-green-500' : 'bg-red-500')

/**
 * How many inline live statuses the page has mounted. While there is one, the
 * floating pill hides at phone width (max-sm), where the inline one shows, so
 * a phone has exactly one live status on screen and in the accessibility tree.
 * Desktop is untouched: the inline one is sm:hidden and the pill stays.
 * A count, not a flag, so a remount can never leave the pill hidden.
 */
export const useInlineLiveStatusStore = create<{ count: number; mount: () => () => void }>((set) => ({
  count: 0,
  mount: () => {
    set((s) => ({ count: s.count + 1 }))
    return () => set((s) => ({ count: s.count - 1 }))
  },
}))

/** True while an inline live status is mounted (the pill then hides at phone width). */
export const useHasInlineLiveStatus = () => useInlineLiveStatusStore((s) => s.count > 0)

/**
 * The live status as part of a text line, phone width only: "● Live updates"
 * (green dot) or "Live updates paused" (red dot), at the line's own size and
 * ink so it stays secondary. sm:hidden takes it out of the page (and the
 * accessibility tree) on desktop, where the floating pill shows instead.
 */
export function InlineLiveStatus({ isConnected }: { isConnected: boolean }) {
  const label = liveUpdatesLabel(isConnected)
  const mount = useInlineLiveStatusStore((s) => s.mount)
  // Before paint, so the pill never flashes on a phone.
  useLayoutEffect(() => mount(), [mount])
  return (
    <span
      role="status"
      aria-label={label}
      className="inline-flex items-center gap-1.5 whitespace-nowrap sm:hidden"
      data-testid="inline-live-status"
      data-state={isConnected ? 'live' : 'paused'}
    >
      <span aria-hidden="true" className={cn('h-2 w-2 shrink-0 rounded-full', liveUpdatesDot(isConnected))} />
      {label}
    </span>
  )
}
