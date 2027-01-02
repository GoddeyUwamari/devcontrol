import { cn } from '@/lib/utils'

/**
 * The locked design's few shared shapes. Sizes: controls 36 px on the page, 40
 * in dialogs, 44 or more on a phone. Purple is the main action or what is
 * selected, red is critical, amber is a loop, grey is everything else.
 */
const BUTTON = 'inline-flex shrink-0 cursor-pointer items-center justify-center gap-1.5 border border-solid whitespace-nowrap text-ui font-medium no-underline disabled:cursor-not-allowed disabled:bg-slate-100 disabled:text-ink-muted'
const TONE = {
  plain: 'border-[#E2E8F0] bg-white text-ink hover:bg-[#F8FAFC]',
  primary: 'border-[#4F46E5] bg-[#4F46E5] text-white hover:bg-[#4338CA] hover:text-white disabled:border-slate-200',
  danger: 'border-[#B91C1C] bg-[#B91C1C] text-white hover:bg-[#991B1B] disabled:border-slate-200',
}
const SIZE = {
  page: 'h-9 rounded-lg px-3.5',
  dialog: 'h-10 rounded-lg px-4 max-md:h-11',
  phone: 'h-12 rounded-[10px] px-4 text-body font-medium',
}

export const buttonClass = (tone: keyof typeof TONE = 'plain', size: keyof typeof SIZE = 'page', className?: string) =>
  cn(BUTTON, TONE[tone], SIZE[size], className)

export const ICON_BUTTON = 'inline-flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-lg border-0 bg-transparent p-0 text-ink-muted hover:bg-slate-100 disabled:cursor-not-allowed max-md:size-11 max-md:rounded-[10px]'

/** A text link's look, for links and for buttons that act on this page. */
export const LINK = 'cursor-pointer border-0 bg-transparent p-0 text-left font-medium text-indigo-700 underline hover:text-indigo-800'

export const SECTION_HEADING = 'm-0 text-label uppercase tracking-[0.04em] text-ink-muted'

const CHIP_TONE = {
  neutral: 'bg-[#F1F5F9] text-slate-700',
  critical: 'bg-[#FEE2E2] text-red-700',
  loop: 'bg-[#FEF3C7] text-amber-800',
}

export function Chip({ tone = 'neutral', className, ...props }: React.ComponentProps<'span'> & { tone?: keyof typeof CHIP_TONE }) {
  return <span className={cn('inline-flex items-center gap-1 rounded-full px-2 py-px text-meta whitespace-nowrap', CHIP_TONE[tone], className)} {...props} />
}

/** Always the word, never only the color. */
export const CriticalChip = ({ className }: { className?: string }) => <Chip tone="critical" className={className}>Critical</Chip>

/** A message with one action, in the middle of the page's card. */
export function CenteredMessage({ title, children, action, role, icon }: {
  title: string
  children?: React.ReactNode
  action?: React.ReactNode
  role?: 'alert' | 'status'
  icon?: React.ReactNode
}) {
  return (
    <section role={role} className="flex min-h-[360px] flex-col items-center justify-center gap-2.5 rounded-xl border border-solid border-[#E2E8F0] bg-white p-6 text-center">
      {icon}
      <h2 className="m-0 text-body font-semibold text-ink">{title}</h2>
      {children && <p className="m-0 max-w-[400px] text-ui leading-[1.5] text-ink-muted [overflow-wrap:anywhere]">{children}</p>}
      {action && <div className="mt-1.5 flex flex-wrap justify-center gap-2">{action}</div>}
    </section>
  )
}
