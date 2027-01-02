import { cn } from '@/lib/utils'
import { sourceName, targetName, typeLabel } from './model'
import type { LaidOutLine } from './graph-layout'
import type { ServiceDependency } from '@/lib/types'

/** Purple: of the selected service. Red: critical. Amber: in the loop. Grey: everything else. */
export type LineTone = 'plain' | 'selected' | 'critical' | 'loop'
const LINE: Record<LineTone, string> = { plain: '#94A3B8', selected: '#4F46E5', critical: '#B91C1C', loop: '#B45309' }

const ARROW = {
  right: ({ x, y }: { x: number; y: number }) => `M${x - 10} ${y - 5.5}L${x + 1} ${y}L${x - 10} ${y + 5.5}z`,
  down: ({ x, y }: { x: number; y: number }) => `M${x - 5.5} ${y - 10}L${x} ${y + 1}L${x + 5.5} ${y - 10}z`,
  up: ({ x, y }: { x: number; y: number }) => `M${x - 5.5} ${y + 10}L${x} ${y - 1}L${x + 5.5} ${y + 10}z`,
}

/** "web-app depends on api-gateway, Runtime, critical". */
export const lineLabel = (dep: ServiceDependency) =>
  `${sourceName(dep)} depends on ${targetName(dep)}, ${typeLabel(dep.dependencyType)}${dep.isCritical ? ', critical' : ''}`

/** One dependency's line and arrow, with a wide invisible line around it to click. */
export function GraphLine({ line, dep, tone, wide, onSelect }: {
  line: LaidOutLine
  dep: ServiceDependency
  tone: LineTone
  wide: boolean
  onSelect: () => void
}) {
  return (
    <g role="img" aria-label={lineLabel(dep)} data-line={dep.id} data-tone={tone} onClick={onSelect} className="pointer-events-auto cursor-pointer">
      <path d={line.path} fill="none" stroke={LINE[tone]} strokeWidth={wide ? 3 : 2} />
      <path d={ARROW[line.heading](line.end)} fill={LINE[tone]} />
      <path d={line.path} fill="none" stroke="transparent" strokeWidth={20} />
    </g>
  )
}

/** The word on a critical line: critical is never shown by color alone. */
export function CriticalOnLine({ line }: { line: LaidOutLine }) {
  return (
    <span
      aria-hidden="true"
      style={{ transform: `translate(${line.label.x}px, ${line.label.y}px) translate(-50%, -50%)` }}
      className="pointer-events-none absolute left-0 top-0 rounded-full border border-solid border-[#FCA5A5] bg-[#FEF2F2] px-[7px] text-label text-red-700"
    >
      Critical
    </span>
  )
}

export type NodeTone = 'plain' | 'selected' | 'critical' | 'loop'
const NODE_TONE: Record<NodeTone, string> = {
  plain: 'border-[#CBD5E1] bg-white',
  selected: 'border-2 border-[#4F46E5] bg-[#EEF2FF]',
  critical: 'border-2 border-[#B91C1C] bg-white',
  loop: 'border-2 border-[#B45309] bg-[#FFFBEB]',
}
const SUB_TONE: Record<NodeTone, string> = { plain: 'text-ink-muted', selected: 'text-indigo-700', critical: 'text-ink-muted', loop: 'text-amber-800' }

/** A service in a graph: a real button, so Tab, Enter and a screen reader reach it. */
export function ServiceBox({ name, sub, label, tone, pressed, critical = false, phone = false, className, ...props }: Omit<React.ComponentProps<'button'>, 'name'> & {
  name: string
  sub: string
  /** What a screen reader says: the name and its links. */
  label: string
  tone: NodeTone
  pressed: boolean
  /** The line under the name says "Critical link". */
  critical?: boolean
  phone?: boolean
}) {
  return (
    <button
      type="button"
      title={name}
      aria-label={label}
      aria-pressed={pressed}
      data-service-box
      data-tone={tone}
      className={cn('box-border flex min-h-0 min-w-0 cursor-pointer flex-col justify-center rounded-[10px] border border-solid text-ink', phone ? 'px-1 text-center' : 'px-2.5 text-left', NODE_TONE[tone], className)}
      {...props}
    >
      <span className={cn('block w-full truncate font-semibold', phone ? 'text-meta' : 'text-ui')}>{name}</span>
      <span className={cn('block w-full truncate text-label', critical ? 'font-semibold text-red-700' : cn('font-normal', SUB_TONE[tone]))}>{sub}</span>
    </button>
  )
}

/**
 * The app's "Live updates paused" label floats over the window's bottom-left
 * corner, 16 to 162 px from the left, whatever the scroll position. A legend
 * that starts further right is never under it.
 */
export const CLEAR_OF_LIVE_LABEL = 'pl-36'

export function GraphLegend() {
  return (
    <div data-graph-legend className="flex flex-wrap items-center justify-end gap-x-4 gap-y-1 text-meta text-ink-muted">
      <span className="inline-flex items-center gap-1.5"><span aria-hidden="true" className="h-0.5 w-[22px] bg-[#94A3B8]" />Each arrow points to the service depended on</span>
      <span className="inline-flex items-center gap-1.5"><span aria-hidden="true" className="h-[3px] w-[22px] bg-[#B91C1C]" />Critical</span>
    </div>
  )
}
