'use client'

import { useEffect, useMemo, useRef } from 'react'
import { cn } from '@/lib/utils'
import { layoutFocus } from './graph-layout'
import { CLEAR_OF_LIVE_LABEL, CriticalOnLine, GraphLine, ServiceBox } from './GraphParts'
import { linksByService, plural, teamText, type Loop } from './model'
import type { RegisteredService, ServiceDependency } from '@/lib/types'

/**
 * One service and its direct neighbors: how the graph starts above 50 services,
 * and always on a phone (top to bottom). Every neighbor is drawn; when they
 * don't fit, the area scrolls and the page doesn't.
 */
export function FocusGraph({ service, dependencies, allDependencies, loop, phone = false, narrowedTo, caption, graphRef, onSelectService, onOpenService, onSelectDependency }: {
  service: RegisteredService
  /** The dependencies drawn, out of `allDependencies`. */
  dependencies: ServiceDependency[]
  allDependencies: ServiceDependency[]
  loop: Loop | null
  phone?: boolean
  /** The search and filters that are on, in words; empty with none. */
  narrowedTo: string
  caption: string
  graphRef: React.RefObject<HTMLDivElement | null>
  /** A neighbor: the graph moves to it. */
  onSelectService: (id: string) => void
  /** The service in the middle: its details open. */
  onOpenService: (id: string) => void
  onSelectDependency: (id: string) => void
}) {
  const scrollRef = useRef<HTMLDivElement>(null)
  const layout = useMemo(() => layoutFocus(service.id, dependencies, phone), [service.id, dependencies, phone])
  const links = useMemo(() => linksByService(allDependencies), [allDependencies])
  const byId = useMemo(() => new Map(dependencies.map((d) => [d.id, d])), [dependencies])
  const loopServices = new Set(loop?.services.map((s) => s.id))
  const loopLines = new Set(loop?.dependencies.map((d) => d.id))
  // The heading counts what is drawn; each box's name, everything recorded.
  const own = useMemo(() => linksByService(dependencies), [dependencies])(service.id)
  const { center, neighbor } = layout

  const describe = (id: string, name: string) => {
    const { dependsOnServices, usedByServices } = links(id)
    return `${name}, depends on ${plural(dependsOnServices, 'service', 'services')}, used by ${usedByServices}${loopServices.has(id) ? ', in the loop' : ''}`
  }

  // Many neighbors on a phone: start on the service in the middle.
  useEffect(() => {
    const area = scrollRef.current
    if (area) area.scrollLeft = (area.scrollWidth - area.clientWidth) / 2
  }, [service.id, layout.width])

  return (
    <section
      aria-label={phone ? 'Dependency graph' : 'Focused graph'}
      className={cn('min-w-0 rounded-xl border border-solid border-[#E2E8F0] bg-[#F8FAFC]', phone ? 'pb-2.5 pt-3' : 'flex-[1_1_600px]')}
    >
      <div className={cn('flex flex-wrap items-center justify-between gap-2 [overflow-wrap:anywhere]', phone ? 'px-3.5 text-meta' : 'px-4 pt-3 text-ui')}>
        <span className="min-w-0 text-ink"><b className="font-semibold">{service.name}</b> <span className="text-ink-muted">and its direct neighbors{narrowedTo && ` · ${narrowedTo}`}</span></span>
        {!phone && <span className="text-ink-muted">Used by {own.usedByServices} · Depends on {own.dependsOnServices}</span>}
      </div>
      {phone && <p className="m-0 px-3.5 pb-1 pt-1 text-meta leading-[1.5] text-ink-muted">Each arrow points to the service depended on. Tap a neighbor to show its dependencies.</p>}
      <div ref={scrollRef} className="overflow-auto">
        <div
          ref={graphRef}
          data-graph-size={`${layout.width} ${layout.height}`}
          data-graph-caption={caption}
          className="mx-auto"
          style={{ width: layout.width, height: layout.height }}
        >
          <div data-graph-drawing className="relative h-full w-full">
            <svg width={layout.width} height={layout.height} viewBox={`0 0 ${layout.width} ${layout.height}`} className="absolute left-0 top-0">
              {layout.lines.map((line) => {
                const dep = byId.get(line.id)!
                const inLoop = loopLines.has(dep.id)
                return (
                  <GraphLine key={line.id} line={line} dep={dep} tone={inLoop ? 'loop' : dep.isCritical ? 'critical' : 'selected'} wide={inLoop || dep.isCritical} onSelect={() => onSelectDependency(dep.id)} />
                )
              })}
            </svg>
            {/* A box that says "In the loop" can't also say "Critical link": its line does. */}
            {layout.lines.filter((line) => byId.get(line.id)!.isCritical && layout.neighbors.some((n) => loopServices.has(n.id) && [byId.get(line.id)!.sourceServiceId, byId.get(line.id)!.targetServiceId].includes(n.id)))
              .map((line) => <CriticalOnLine key={line.id} line={line} />)}
            {[...layout.neighbors.filter((n) => n.side === 'used-by').map((n) => ({ ...n, middle: false })),
              { id: service.id, name: service.name, x: center.x, y: center.y, side: null, critical: false, middle: true },
              ...layout.neighbors.filter((n) => n.side === 'depends-on').map((n) => ({ ...n, middle: false }))].map((n) => {
              const inLoop = loopServices.has(n.id)
              const critical = n.critical && !inLoop
              return (
                <ServiceBox
                  key={`${n.side}-${n.id}`}
                  name={n.name}
                  sub={inLoop ? 'In the loop' : n.middle ? teamText(service.teamName) : critical ? 'Critical link' : n.side === 'used-by' ? 'Used by' : 'Depends on'}
                  label={describe(n.id, n.name)}
                  tone={n.middle ? 'selected' : inLoop ? 'loop' : 'plain'}
                  pressed={n.middle}
                  critical={critical}
                  phone={phone}
                  onClick={() => (n.middle ? onOpenService(n.id) : onSelectService(n.id))}
                  className="absolute"
                  style={{ left: n.x, top: n.y, ...(n.middle ? { width: center.width, height: center.height } : neighbor) }}
                />
              )
            })}
          </div>
        </div>
      </div>
      {!phone && <p className={cn('m-0 pb-3.5 pr-4 text-right text-meta text-ink-muted', CLEAR_OF_LIVE_LABEL)}>Select a neighbor to show its dependencies.</p>}
    </section>
  )
}
