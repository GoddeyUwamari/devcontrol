'use client'

/**
 * A withdrawn row's status, in the table's Status column and the phone list:
 * "Withdrawn" above a smaller "Nov 24 · was Open" that wraps inside the column.
 * When the row's days had different statuses before, the second line gives their
 * number ("Nov 24 · 3 earlier statuses") and the full list is in the tooltip and
 * in the button's screen-reader text, so nothing is left out.
 */
import { useState } from 'react'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
import { cn } from '@/lib/utils'
import { dayLabel, listLabel } from '../anomalies-model'
import { STATUS_DOT } from './bits'

export function WithdrawnStatus({ withdrawnAt, before, className }: {
  withdrawnAt: string | null
  /** The different statuses the row's days had before (statusesBeforeWithdrawal). */
  before: string[]
  className?: string
}) {
  const date = withdrawnAt ? dayLabel(withdrawnAt.slice(0, 10)) : null
  return (
    <span data-testid="status-label" className={cn('flex items-start gap-1.5 text-ink-muted', className)}>
      <span aria-hidden="true" className={cn('mt-1.5 h-[7px] w-[7px] shrink-0 rounded-full', STATUS_DOT.withdrawn)} />
      <span className="min-w-0">
        <span className="block">Withdrawn</span>{' '}
        <span className="block text-label font-normal text-ink-muted" data-testid="status-before">
          {date && <span className="whitespace-nowrap">{date}{before.length > 0 && ' ·'}</span>}{' '}
          {before.length === 1 && `was ${before[0]}`}
          {before.length > 1 && <EarlierStatuses before={before} />}
        </span>
      </span>
    </span>
  )
}

/** The shared tooltip opens on hover and keyboard focus only; it is controlled here so that a tap opens it too. */
function EarlierStatuses({ before }: { before: string[] }) {
  const [open, setOpen] = useState(false)
  const full = listLabel(before)
  return (
    <TooltipProvider delayDuration={0}>
      <Tooltip open={open} onOpenChange={setOpen}>
        <TooltipTrigger
          type="button"
          data-testid="earlier-statuses"
          // Without preventDefault the shared trigger closes the tooltip on press and on click.
          onPointerDown={(e) => e.preventDefault()}
          onClick={(e) => { e.preventDefault(); setOpen(true) }}
          className="relative z-10 cursor-pointer rounded border-none bg-transparent p-0 text-left text-inherit underline decoration-dotted underline-offset-2 before:absolute before:-inset-1 before:content-[''] focus:outline-none focus-visible:ring-2 focus-visible:ring-violet-600"
        >
          {before.length} earlier statuses<span className="sr-only">: {full}</span>
        </TooltipTrigger>
        <TooltipContent collisionPadding={16} className="max-w-72 font-normal" data-testid="earlier-statuses-tip">
          Statuses before it was withdrawn: {full}
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  )
}
