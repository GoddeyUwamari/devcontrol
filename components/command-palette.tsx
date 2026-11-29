'use client'

import { useState, useEffect, useCallback } from 'react'
import { useRouter } from 'next/navigation'
import { useQuery } from '@tanstack/react-query'
import {
  Command, CommandDialog, CommandEmpty, CommandGroup,
  CommandInput, CommandItem, CommandList, CommandSeparator,
} from '@/components/ui/command'
import { DialogTitle } from '@/components/ui/dialog'
import {
  Layers, Rocket, Server, Users, Activity, Plus,
  LayoutDashboard, Sparkles, X, AlertCircle,
} from 'lucide-react'
import { toast } from 'sonner'
import { servicesService } from '@/lib/services/services.service'
import { deploymentsService } from '@/lib/services/deployments.service'
import { infrastructureService } from '@/lib/services/infrastructure.service'
import { nlQueryService, NLQueryResult } from '@/lib/services/nl-query.service'

export function CommandPalette() {
  const [open, setOpen] = useState(false)
  const [search, setSearch] = useState('')
  const [isProcessing, setIsProcessing] = useState(false)
  const [nlResult, setNlResult] = useState<NLQueryResult | null>(null)
  const router = useRouter()

  const isNL = search.trim().split(/\s+/).length >= 2 ||
    /\b(show|find|get|list|where|which|what)\b/i.test(search)

  const { data: services = [] } = useQuery({
    queryKey: ['services'],
    queryFn: () => servicesService.getAll(),
    enabled: open,
  })

  const { data: deployments = [] } = useQuery({
    queryKey: ['deployments'],
    // The list endpoint's default page is 25; ask for 50, as before.
    queryFn: () => deploymentsService.getAll({ limit: 50 }),
    enabled: open,
  })

  const { data: infrastructure = [] } = useQuery({
    queryKey: ['infrastructure'],
    queryFn: () => infrastructureService.getAll(),
    enabled: open,
  })

  // Open/close with ⌘K — standard bubbling phase, no capture
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.key === 'k' && (e.metaKey || e.ctrlKey)) {
        e.preventDefault()
        setOpen(prev => !prev)
      }
    }
    document.addEventListener('keydown', handler)
    return () => document.removeEventListener('keydown', handler)
  }, [])

  // Reset state when closed
  useEffect(() => {
    if (!open) {
      setSearch('')
      setNlResult(null)
      setIsProcessing(false)
    }
  }, [open])

  const runNLQuery = useCallback(async () => {
    if (!search.trim() || isProcessing) return
    setIsProcessing(true)
    setNlResult(null)
    try {
      const result = await nlQueryService.executeQuery(search)
      setNlResult(result)
    } catch (err: any) {
      toast.error('Could not process query', {
        description: err?.message && err.message !== 'Failed to execute query'
          ? err.message
          : 'Try: "show running EC2 instances" or "what is my AWS spend"',
      })
    } finally {
      setIsProcessing(false)
    }
  }, [search, isProcessing])

  const runCommand = useCallback((fn: () => void) => {
    setOpen(false)
    fn()
  }, [])

  // Handle Enter via onKeyDown on the CommandInput — no global listener needed
  const handleInputKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter' && isNL && !isProcessing) {
      e.preventDefault()
      e.stopPropagation()
      runNLQuery()
    }
  }

  return (
    <CommandDialog
      open={open}
      onOpenChange={setOpen}
    >
      <DialogTitle className="sr-only">Command Palette</DialogTitle>
      <div className="relative">
        <CommandInput
          placeholder="Search or ask anything..."
          value={search}
          onValueChange={(v) => { setSearch(v); setNlResult(null) }}
          onKeyDown={handleInputKeyDown}
        />
        {isNL && (
          <div
            className="absolute right-3 top-3 flex items-center gap-2
              text-meta text-ink-accent dark:text-purple-400"
            style={{ cursor: isNL ? 'pointer' : 'default' }}
            onClick={() => { if (isNL && !isProcessing) runNLQuery() }}
          >
            <Sparkles className="h-4 w-4 animate-pulse" />
            <span>AI Search</span>
          </div>
        )}
      </div>

      <CommandList>
        <CommandEmpty>
          {isNL ? (
            <div className="text-center py-6">
              <Sparkles className="h-8 w-8 mx-auto mb-2 text-purple-600" />
              {isProcessing ? (
                <p className="text-ui font-medium text-ink-accent">
                  Analyzing your infrastructure...
                </p>
              ) : (
                <>
                  <p className="text-ui font-medium text-ink">
                    Press Enter to search with AI
                  </p>
                  <p className="text-meta text-ink-muted mt-1">
                    {'Try: "stopped EC2 instances" · "what is my AWS spend this month"'}
                  </p>
                </>
              )}
            </div>
          ) : (
            'No results found.'
          )}
        </CommandEmpty>

        {/* AI Results */}
        {nlResult && (
          <Command shouldFilter={false}>
            <CommandGroup heading={
              <div className="flex items-center justify-between w-full pr-2">
                <div className="flex items-center gap-2">
                  <Sparkles className="h-3 w-3 text-purple-600" />
                  <span>AI Results</span>
                  <span className="text-meta text-ink-muted font-normal">
                    {nlResult.data.outcome === 'answered' || nlResult.data.outcome === 'no_results'
                      ? `${nlResult.rowCount} result${nlResult.rowCount !== 1 ? 's' : ''}`
                      : nlResult.data.outcome === 'not_supported' ? "Can't answer this" : 'Data not available'}
                    · {nlResult.executionMs}ms
                  </span>
                </div>
                <button onClick={() => setNlResult(null)}
                  className="text-muted-foreground hover:text-foreground">
                  <X className="h-3 w-3" />
                </button>
              </div>
            }>
              <div className="px-2 py-2 text-meta text-ink-muted
                border-b border-border mb-1">
                {/* What was actually queried, written by DevControl (never the model),
                    so an answer to a misread question discloses its real filters. */}
                <div className="font-medium text-ink">{nlResult.intent.explanation}</div>
                {nlResult.data.summary}
              </div>
              {nlResult.data.rows.length === 0 ? (
                nlResult.data.outcome === 'no_results' ? (
                  <div className="px-2 py-3 text-meta text-center
                    text-ink-muted flex items-center justify-center gap-2">
                    <AlertCircle className="h-3 w-3" />
                    Checked -- nothing matched.
                  </div>
                ) : null
              ) : (
                nlResult.data.rows.slice(0, 8).map((row, idx) => {
                  const label = String(
                    row.resource_name ?? row.name ?? row.service_name ??
                    row.alert_name ?? row.title ?? Object.values(row)[0] ?? '—'
                  )
                  const sub1 = String(
                    row.resource_type ?? row.type ?? row.service_type ??
                    row.severity ?? row.share ?? Object.values(row)[1] ?? ''
                  )
                  // A resource row's cost is the backend pricing rule's own text ("$12.41/mo (us-east-1
                  // list-price estimate)", "No price", ...): never a number formatted here (PR 2, D5).
                  const sub2 = String(
                    typeof row.cost === 'string'
                      ? row.cost
                      : row.month_to_date_spend ?? row.region ?? row.status ?? row.environment ??
                        Object.values(row)[2] ?? ''
                  )
                  return (
                    <CommandItem key={idx} onSelect={() => {
                      setOpen(false)
                      const resourceId = row.id || null
                      if (resourceId && nlResult.intent.target === 'infrastructure') {
                        router.push(`/infrastructure?resource=${resourceId}`)
                      } else if (nlResult.intent.target !== 'none') {
                        router.push(`/${nlResult.intent.target}`)
                      }
                    }}>
                      <div className="flex flex-col min-w-0">
                        <span className="font-medium truncate">{label}</span>
                        <span className="text-meta text-ink-muted truncate">
                          {[sub1, sub2].filter(Boolean).join(' · ')}
                        </span>
                      </div>
                    </CommandItem>
                  )
                })
              )}
              {nlResult.rowCount > 8 && (
                <CommandItem onSelect={() => {
                  setOpen(false)
                  router.push(`/${nlResult.intent.target}`)
                }} >
                  <span className="text-meta text-ink-accent font-medium">
                    View all {nlResult.rowCount} results →
                  </span>
                </CommandItem>
              )}
            </CommandGroup>
            <CommandSeparator />
          </Command>
        )}

        {/* Normal search results — only when no NL result showing */}
        {!nlResult && (
          <>
            <CommandGroup heading="Actions">
              <CommandItem onSelect={() =>
                runCommand(() => router.push('/services/new'))}>
                <Plus className="mr-2 h-4 w-4" />
                Create Service
              </CommandItem>
              <CommandItem onSelect={() =>
                runCommand(() => router.push('/deployments?record=1'))}>
                <Rocket className="mr-2 h-4 w-4" />
                Record Deployment
              </CommandItem>
              <CommandItem onSelect={() =>
                runCommand(() => router.push('/infrastructure'))}>
                <Server className="mr-2 h-4 w-4" />
                Add Infrastructure
              </CommandItem>
            </CommandGroup>

            <CommandSeparator />

            <CommandGroup heading="Navigate">
              <CommandItem onSelect={() =>
                runCommand(() => router.push('/dashboard'))}>
                <LayoutDashboard className="mr-2 h-4 w-4" />
                Dashboard
              </CommandItem>
              <CommandItem onSelect={() =>
                runCommand(() => router.push('/services'))}>
                <Layers className="mr-2 h-4 w-4" />
                Services
              </CommandItem>
              <CommandItem onSelect={() =>
                runCommand(() => router.push('/deployments'))}>
                <Rocket className="mr-2 h-4 w-4" />
                Deployments
              </CommandItem>
              <CommandItem onSelect={() =>
                runCommand(() => router.push('/infrastructure'))}>
                <Server className="mr-2 h-4 w-4" />
                Infrastructure
              </CommandItem>
              <CommandItem onSelect={() =>
                runCommand(() => router.push('/teams'))}>
                <Users className="mr-2 h-4 w-4" />
                Teams
              </CommandItem>
              <CommandItem onSelect={() =>
                runCommand(() => router.push('/admin/monitoring'))}>
                <Activity className="mr-2 h-4 w-4" />
                Monitoring
              </CommandItem>
            </CommandGroup>

            {services.length > 0 && (
              <>
                <CommandSeparator />
                <CommandGroup heading="Services">
                  {services.slice(0, 5).map(s => (
                    <CommandItem key={s.id}
                      onSelect={() => runCommand(() => router.push('/services'))}>
                      <Layers className="mr-2 h-4 w-4" />
                      <div className="flex flex-col">
                        <span>{s.name}</span>
                        <span className="text-meta text-ink-muted">
                          {s.template} · {s.status}
                        </span>
                      </div>
                    </CommandItem>
                  ))}
                </CommandGroup>
              </>
            )}

            {deployments.length > 0 && (
              <>
                <CommandSeparator />
                <CommandGroup heading="Recent Deployments">
                  {deployments.slice(0, 3).map(d => (
                    <CommandItem key={d.id}
                      onSelect={() => runCommand(() => router.push('/deployments'))}>
                      <Rocket className="mr-2 h-4 w-4" />
                      <div className="flex flex-col">
                        <span>
                          {d.serviceName || d.serviceId?.substring(0, 8) || 'Unknown'}
                        </span>
                        <span className="text-meta text-ink-muted">
                          {d.environment} · {d.status}
                        </span>
                      </div>
                    </CommandItem>
                  ))}
                </CommandGroup>
              </>
            )}

            {infrastructure.length > 0 && (
              <>
                <CommandSeparator />
                <CommandGroup heading="Infrastructure">
                  {infrastructure.slice(0, 3).map(r => (
                    <CommandItem key={r.id}
                      onSelect={() => runCommand(() => router.push('/infrastructure'))}>
                      <Server className="mr-2 h-4 w-4" />
                      <div className="flex flex-col">
                        <span>
                          {r.serviceName || r.serviceId?.substring(0, 8) || 'Unknown'}
                        </span>
                        <span className="text-meta text-ink-muted">
                          {r.resourceType} · {r.awsRegion}
                        </span>
                      </div>
                    </CommandItem>
                  ))}
                </CommandGroup>
              </>
            )}
          </>
        )}
      </CommandList>
    </CommandDialog>
  )
}
