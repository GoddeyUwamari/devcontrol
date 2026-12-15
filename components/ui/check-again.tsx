import { RefreshCw } from 'lucide-react'
import { cn } from '@/lib/utils'

/**
 * The look of every "Check again" button (founder option A, Dec 2026): a purple outline secondary button with a
 * refresh icon. Colour, border, weight, hover, focus and disabled only: each placement (Connect AWS, Forecast,
 * Status) keeps its own height, padding, radius and font size. Border purple-700 is #7C3AED (app/globals.css);
 * the text is the accent ink token; hover is a very light purple fill. Disabled stays visibly disabled.
 */
export const CHECK_AGAIN_BUTTON_CLASS =
  'inline-flex items-center gap-1.5 border border-purple-700 bg-white text-ink-accent font-medium cursor-pointer transition-colors enabled:hover:bg-[#F5F3FF] focus-visible:outline-none focus-visible:border-purple-700 focus-visible:ring-2 focus-visible:ring-purple-700 focus-visible:ring-offset-2 disabled:cursor-default disabled:border-slate-200 disabled:text-ink-muted'

/** The refresh icon before the label (15px, decorative). `spinning` is the Status page's existing loading spin. */
export function CheckAgainIcon({ spinning = false }: { spinning?: boolean }) {
  return <RefreshCw aria-hidden="true" className={cn('size-[15px] shrink-0', spinning && 'animate-spin')} />
}
