'use client'

import { createContext, useContext, useEffect, useMemo, useRef } from 'react'
import { EdgeLabelRenderer, Handle, Position, ReactFlow, ReactFlowProvider, useReactFlow, type Edge, type EdgeProps, type Node, type NodeProps } from '@xyflow/react'
import '@xyflow/react/dist/style.css'
import { keepInView, type Size, type View } from './graph-view'
import { layoutGraph, NODE, type LaidOutLine } from './graph-layout'
import { CLEAR_OF_LIVE_LABEL, CriticalOnLine, GraphLegend, GraphLine, ServiceBox, type LineTone, type NodeTone } from './GraphParts'
import { Icon } from './icons'
import { cn } from '@/lib/utils'
import { linksByService, plural, teamText, type Loop } from './model'
import { ICON_BUTTON } from './ui'
import type { RegisteredService, ServiceDependency } from '@/lib/types'

/** Low enough that Fit to screen shows every service of a very large workspace. */
const MIN_ZOOM = 0.02
const FIT = { padding: 0.04, maxZoom: 1, minZoom: MIN_ZOOM }

export interface DependencyGraphProps {
  /** The dependencies drawn. */
  dependencies: ServiceDependency[]
  /** Every dependency, for what each service's name says to a screen reader. */
  allDependencies: ServiceDependency[]
  services: RegisteredService[]
  /** Services without dependencies, drawn below the rest. */
  unlinked: RegisteredService[]
  selectedService: string | null
  selectedDependency: string | null
  loop: Loop | null
  /** Changes each time Show in graph asks for the loop to be centered; 0 before that. */
  centerLoop: number
  /** What the picture is of, for the exports. */
  caption: string
  graphRef: React.RefObject<HTMLDivElement | null>
  onSelectService: (id: string) => void
  onSelectDependency: (id: string) => void
}

interface Drawing {
  selectedService: string | null
  selected: ServiceDependency | undefined
  loopServices: Set<string>
  loopLines: Set<string>
  onSelectService: (id: string) => void
  onSelectDependency: (id: string) => void
}
const DrawingContext = createContext<Drawing | null>(null)

type ServiceNode = Node<{ name: string; team: string; label: string }, 'service'>
type DependencyLine = Edge<{ dep: ServiceDependency; line: LaidOutLine }, 'dependency'>

function ServiceNodeView({ id, data }: NodeProps<ServiceNode>) {
  const { selectedService, selected, loopServices, onSelectService } = useContext(DrawingContext)!
  const inLoop = loopServices.has(id)
  const isEnd = selected !== undefined && (selected.sourceServiceId === id || selected.targetServiceId === id)
  const tone: NodeTone = selectedService === id ? 'selected' : isEnd ? (selected.isCritical ? 'critical' : 'selected') : inLoop ? 'loop' : 'plain'
  return (
    <>
      {/* React Flow draws no line to a service without these two. Invisible: the lines follow the layout's own paths. */}
      <Handle type="target" position={Position.Left} isConnectable={false} className="invisible" />
      <ServiceBox
        name={data.name}
        sub={inLoop ? 'In the loop' : data.team}
        label={inLoop ? `${data.label}, in the loop` : data.label}
        tone={tone}
        pressed={selectedService === id}
        onClick={() => onSelectService(id)}
        className="nodrag nopan pointer-events-auto h-12 w-[148px]"
      />
      <Handle type="source" position={Position.Right} isConnectable={false} className="invisible" />
    </>
  )
}

function DependencyLineView({ data }: EdgeProps<DependencyLine>) {
  const { selectedService, selected, loopLines, onSelectDependency } = useContext(DrawingContext)!
  const { dep, line } = data!
  const isSelected = selected?.id === dep.id
  const touches = selectedService !== null && (dep.sourceServiceId === selectedService || dep.targetServiceId === selectedService)
  const inLoop = loopLines.has(dep.id)
  const tone: LineTone = inLoop ? 'loop' : dep.isCritical ? 'critical' : isSelected || touches ? 'selected' : 'plain'
  return (
    <>
      <GraphLine line={line} dep={dep} tone={tone} wide={isSelected || inLoop || (touches && dep.isCritical)} onSelect={() => onSelectDependency(dep.id)} />
      {dep.isCritical && <EdgeLabelRenderer><CriticalOnLine line={line} /></EdgeLabelRenderer>}
    </>
  )
}

const NODE_TYPES = { service: ServiceNodeView }
const EDGE_TYPES = { dependency: DependencyLineView }

export function DependencyGraph(props: DependencyGraphProps) {
  return (
    <ReactFlowProvider>
      <WholeGraph {...props} />
    </ReactFlowProvider>
  )
}

function WholeGraph({
  dependencies, allDependencies, services, unlinked, selectedService, selectedDependency, loop, centerLoop, caption, graphRef, onSelectService, onSelectDependency,
}: DependencyGraphProps) {
  const { zoomIn, zoomOut, fitView, getViewport, setViewport, setCenter, getZoom, screenToFlowPosition } = useReactFlow()
  const canvasRef = useRef<HTMLDivElement>(null)

  const { nodes, edges, bounds } = useMemo(() => {
    const layout = layoutGraph(dependencies, unlinked)
    const teams = new Map(services.map((s) => [s.id, teamText(s.teamName)]))
    const links = linksByService(allDependencies)
    // Tab follows the columns.
    const placed = [...layout.nodes].sort((a, b) => a.x - b.x || a.y - b.y)
    return {
      nodes: placed.map(({ id, name, x, y }): ServiceNode => {
        const { dependsOnServices, usedByServices } = links(id)
        return {
          id, type: 'service', position: { x, y }, ...NODE,
          data: { name, team: teams.get(id) ?? teamText(null), label: `${name}, depends on ${plural(dependsOnServices, 'service', 'services')}, used by ${usedByServices}` },
        }
      }),
      edges: dependencies.map((dep): DependencyLine => ({
        id: dep.id, type: 'dependency', source: dep.sourceServiceId, target: dep.targetServiceId, data: { dep, line: layout.lines.get(dep.id)! },
      })),
      bounds: { width: layout.width, height: layout.height },
    }
  }, [dependencies, allDependencies, services, unlinked])

  const drawing = useMemo<Drawing>(() => ({
    selectedService,
    selected: dependencies.find((d) => d.id === selectedDependency),
    loopServices: new Set(loop?.services.map((s) => s.id)),
    loopLines: new Set(loop?.dependencies.map((d) => d.id)),
    onSelectService, onSelectDependency,
  }), [dependencies, selectedService, selectedDependency, loop, onSelectService, onSelectDependency])

  // Fits when what is drawn changes, or Show in graph asks for the loop. Nothing else moves it: not a selection, a dialog, or the same data read again.
  const drawnKey = JSON.stringify([nodes.map((n) => [n.id, n.position.x, n.position.y]), edges.map((e) => [e.id, e.source, e.target])])
  const fitted = useRef<{ drawnKey: string; centerLoop: number }>(null)
  /** The view from before the area last changed size, and the one it was given then. */
  const resized = useRef<{ from: { view: View; size: Size }; to: View }>(null)
  const latest = useRef({ nodes, loop })
  useEffect(() => { latest.current = { nodes, loop } })
  useEffect(() => {
    if (fitted.current?.drawnKey === drawnKey && (centerLoop === 0 || fitted.current.centerLoop === centerLoop)) {
      fitted.current.centerLoop = centerLoop
      return
    }
    const frame = requestAnimationFrame(() => {
      fitted.current = { drawnKey, centerLoop }
      resized.current = null
      const services = latest.current.loop?.services
      void fitView(centerLoop && services ? { ...FIT, padding: 0.2, nodes: services.map(({ id }) => ({ id })) } : FIT)
    })
    return () => cancelAnimationFrame(frame)
  }, [drawnKey, centerLoop, fitView])

  // The panel beside it opens or closes: no visible service is cut off, and closing it gives back the view from before.
  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas || typeof ResizeObserver === 'undefined') return
    let size: Size = { width: canvas.clientWidth, height: canvas.clientHeight }
    const observer = new ResizeObserver(() => {
      const next: Size = { width: canvas.clientWidth, height: canvas.clientHeight }
      if (next.width === size.width && next.height === size.height) return
      const view = getViewport()
      const last = resized.current
      const untouched = last && last.to.x === view.x && last.to.y === view.y && last.to.zoom === view.zoom
      const from = untouched ? last.from : { view, size }
      const to = keepInView(latest.current.nodes.map((n) => ({ ...n.position, ...NODE })), from, next)
      resized.current = { from, to }
      size = next
      if (to.x !== view.x || to.y !== view.y || to.zoom !== view.zoom) void setViewport(to)
    })
    observer.observe(canvas)
    return () => observer.disconnect()
  }, [getViewport, setViewport])

  // A service reached with Tab may be outside the visible part.
  const showFocused = (event: React.FocusEvent) => {
    const box = (event.target as HTMLElement).closest<HTMLElement>('[data-service-box]')
    const canvas = canvasRef.current
    if (!box || !canvas || !box.matches(':focus-visible')) return
    const [a, b] = [box.getBoundingClientRect(), canvas.getBoundingClientRect()]
    if (a.left >= b.left && a.right <= b.right && a.top >= b.top && a.bottom <= b.bottom) return
    const at = screenToFlowPosition({ x: (a.left + a.right) / 2, y: (a.top + a.bottom) / 2 })
    void setCenter(at.x, at.y, { zoom: Math.max(getZoom(), 0.6) })
  }

  return (
    <section aria-label="Dependency graph" className="flex min-w-0 flex-[999_1_560px] flex-col overflow-hidden rounded-xl border border-solid border-[#E2E8F0] bg-[#F8FAFC]">
      <div
        ref={(element) => { canvasRef.current = element; graphRef.current = element }}
        data-graph-size={`${bounds.width} ${bounds.height}`}
        data-graph-caption={caption}
        onFocus={showFocused}
        className="h-[472px] min-h-[472px] w-full flex-1"
      >
        <DrawingContext.Provider value={drawing}>
          <ReactFlow
            nodes={nodes}
            edges={edges}
            nodeTypes={NODE_TYPES}
            edgeTypes={EDGE_TYPES}
            minZoom={MIN_ZOOM}
            maxZoom={2}
            nodesDraggable={false}
            nodesConnectable={false}
            nodesFocusable={false}
            edgesFocusable={false}
            elementsSelectable={false}
            zoomOnScroll={false}
            preventScrolling={false}
            zoomOnDoubleClick={false}
            proOptions={{ hideAttribution: false }}
            attributionPosition="top-right"
          />
        </DrawingContext.Provider>
      </div>
      <div className={cn('flex flex-wrap items-center justify-end gap-x-6 gap-y-2 pb-3.5 pr-4 pt-2', CLEAR_OF_LIVE_LABEL)}>
        <GraphLegend />
        <div className="flex gap-1 rounded-lg border border-solid border-[#E2E8F0] bg-white p-0.5">
          <button type="button" aria-label="Zoom in" onClick={() => { void zoomIn() }} className={ICON_BUTTON}><Icon name="plus" /></button>
          <button type="button" aria-label="Zoom out" onClick={() => { void zoomOut() }} className={ICON_BUTTON}><Icon name="minus" /></button>
          <button type="button" aria-label="Fit to screen" onClick={() => { void fitView(FIT) }} className={ICON_BUTTON}><Icon name="fit" /></button>
        </div>
      </div>
    </section>
  )
}
