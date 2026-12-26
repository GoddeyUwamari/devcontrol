'use client'

import { useState, useEffect, useCallback } from 'react'
import { useQuery } from '@tanstack/react-query'
import { usePlan } from '@/lib/hooks/use-plan'
import { PlanLoadingState, WorkspaceLoadError } from '@/components/plan/plan-status'
import { tierRequiredOf, type TierRequired } from '@/lib/plan/tier-required'
import { usePlanNotice } from '@/lib/plan/use-plan-notice'
import {
  costRecommendationsService,
  EffectiveOptimizationRuleConfig,
} from '@/lib/services/cost-recommendations.service'
import { Lock, SlidersHorizontal, RotateCcw, AlertTriangle } from 'lucide-react'
import { toast } from 'sonner'
import Link from 'next/link'
import { cn } from '@/lib/utils'
import { LOW_ACTIVITY_FIXED_THRESHOLDS } from '@/lib/finding-display'
import { PAGE_SUBTITLE_CLASS, PAGE_TITLE_CLASS } from '@/components/ui/typography'
import awsAccountsService from '@/lib/services/aws-accounts.service'
import { NotConnectedCard } from '@/components/aws/not-connected'

// Enterprise Workstream 3B: product/UI copy for the rules the backend
// registry (backend/src/config/optimization-rules.ts) allows an organization
// to tune. Bounds/default/unit/type always come from the configuration API
// below, never duplicated here -- this map is display text only, since the
// API has no room for a human explanation of what a threshold means.
const RULE_COPY: Record<string, { ruleName: string; parameterLabel: string; description: string }> = {
  lambda_low_usage: {
    ruleName: 'Low-usage Lambda functions',
    parameterLabel: 'Maximum invocations',
    description:
      'A Lambda function is considered low usage when it has at most this many invocations over the 30-day evaluation window.',
  },
}

// The low-activity EC2 rule's thresholds are fixed (false-positives PR 2b):
// it was the adjustable ec2_idle control, and is shown read-only in its place.
// Stored ec2_idle overrides are kept by the backend and no longer read.
const FIXED_RULE_IDS: ReadonlySet<string> = new Set(['ec2_idle'])

function keyFor(c: { ruleId: string; parameterId: string }): string {
  return `${c.ruleId}:${c.parameterId}`
}

// Client-side check only, for immediate feedback -- the PUT endpoint
// (OptimizationRuleConfigService) is the authoritative validator and is
// never bypassed or duplicated beyond this UX convenience.
function validate(config: EffectiveOptimizationRuleConfig, raw: string): string | null {
  if (raw.trim() === '') return 'A value is required'
  const n = Number(raw)
  if (!Number.isFinite(n)) return 'Enter a valid number'
  if (config.type === 'integer' && !Number.isInteger(n)) return 'Must be a whole number'
  if (n < config.min || n > config.max) return `Must be between ${config.min} and ${config.max}`
  return null
}

export default function OptimizationControlsPage() {
  const plan = usePlan()
  // Only a known Enterprise plan loads the controls; unknown is never treated as free.
  const isEnterprise = plan.isKnown && plan.isEnterprise
  // Set when the server refused for the plan (e.g. a restricted or changed plan): its gate.
  const [tierRequired, setTierRequired] = useState<TierRequired | null>(null)
  const planNotice = usePlanNotice(tierRequired)

  // PR4b empty states: the server's connection state (the same query and cache entry as Costs and
  // Cost Optimization), read only where the plan lock would show. With no AWS account the card takes
  // the lock's place; the lock itself is unchanged and shows again once an account is connected.
  // A failed or ambiguous check is today's lock. The Enterprise page makes no new request.
  const lockedByPlan = plan.isKnown && !plan.isEnterprise
  const { data: awsAccounts, isError: accountsError } = useQuery({
    queryKey: ['aws-accounts'],
    queryFn: awsAccountsService.getAccountsAndConnection,
    staleTime: 30_000,
    refetchOnWindowFocus: false,
    enabled: lockedByPlan,
  })
  const notConnected = lockedByPlan && awsAccounts?.connection === 'not_connected'
  const connectionLoading = lockedByPlan && awsAccounts === undefined && !accountsError

  const [configs, setConfigs] = useState<EffectiveOptimizationRuleConfig[]>([])
  const [isLoading, setIsLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [drafts, setDrafts] = useState<Record<string, string>>({})
  const [fieldErrors, setFieldErrors] = useState<Record<string, string | null>>({})
  const [savingKey, setSavingKey] = useState<string | null>(null)
  const [resettingKey, setResettingKey] = useState<string | null>(null)

  const loadConfig = useCallback(async () => {
    if (!isEnterprise) return
    setIsLoading(true)
    setLoadError(null)
    try {
      // An older backend may still list ec2_idle: never offer it as adjustable.
      const data = (await costRecommendationsService.getOptimizationRuleConfiguration()).filter((c) => !FIXED_RULE_IDS.has(c.ruleId))
      setConfigs(data)
      setDrafts(Object.fromEntries(data.map((c) => [keyFor(c), String(c.value)])))
    } catch (err) {
      const required = tierRequiredOf(err)
      if (required) { setTierRequired(required); return }
      setLoadError('Failed to load optimization controls. Please try again.')
      toast.error('Failed to load optimization controls')
    } finally {
      setIsLoading(false)
    }
  }, [isEnterprise])

  useEffect(() => { loadConfig() }, [loadConfig])

  const handleDraftChange = (config: EffectiveOptimizationRuleConfig, raw: string) => {
    const key = keyFor(config)
    setDrafts((prev) => ({ ...prev, [key]: raw }))
    setFieldErrors((prev) => ({ ...prev, [key]: validate(config, raw) }))
  }

  const handleSave = async (config: EffectiveOptimizationRuleConfig) => {
    const key = keyFor(config)
    const raw = drafts[key] ?? ''
    const error = validate(config, raw)
    if (error) { setFieldErrors((prev) => ({ ...prev, [key]: error })); return }

    setSavingKey(key)
    try {
      const result = await costRecommendationsService.updateOptimizationRuleConfiguration(
        config.ruleId, config.parameterId, Number(raw)
      )
      setConfigs((prev) => prev.map((c) => (keyFor(c) === key ? { ...c, value: result.value, source: result.source } : c)))
      setDrafts((prev) => ({ ...prev, [key]: String(result.value) }))
      setFieldErrors((prev) => ({ ...prev, [key]: null }))
      toast.success('Threshold updated')
    } catch (err: any) {
      const message = err?.response?.data?.error || 'Failed to update threshold'
      setFieldErrors((prev) => ({ ...prev, [key]: message }))
      toast.error(message)
    } finally {
      setSavingKey(null)
    }
  }

  const handleReset = async (config: EffectiveOptimizationRuleConfig) => {
    const key = keyFor(config)
    setResettingKey(key)
    try {
      await costRecommendationsService.resetOptimizationRuleConfiguration(config.ruleId, config.parameterId)
      setConfigs((prev) => prev.map((c) => (keyFor(c) === key ? { ...c, value: c.default, source: 'default' } : c)))
      setDrafts((prev) => ({ ...prev, [key]: String(config.default) }))
      setFieldErrors((prev) => ({ ...prev, [key]: null }))
      toast.success('Reset to default')
    } catch {
      toast.error('Failed to reset threshold')
    } finally {
      setResettingKey(null)
    }
  }

  if (plan.status === 'loading') return <PlanLoadingState />
  if (plan.status === 'error') return <WorkspaceLoadError onRetry={plan.retry} />
  // Until the connection check answers: neither the plan lock nor the card (PR4b).
  if (connectionLoading) return <PlanLoadingState />

  // ── Enterprise gate — UX only. The real security boundary is
  // requireEnterprise on every /optimization-rules/configuration route
  // (backend/src/routes/cost-recommendations.routes.ts); this just avoids
  // showing the tuning UI to an org that could not use it anyway. The
  // read-only optimization-rules catalog itself remains available to every
  // tier -- only tuning is gated. ──
  if (!isEnterprise || tierRequired) {
    return (
      <div className="max-w-[1320px] mx-auto px-4 pt-page-top pb-6 sm:px-6 sm:pb-8 lg:px-14 lg:pb-10 min-h-screen">
        <div className="mb-8">
          <h1 className={PAGE_TITLE_CLASS}>Optimization Controls</h1>
          <p className={cn(PAGE_SUBTITLE_CLASS, 'mt-1.5')}>
            Tune how DevControl identifies selected cost optimization opportunities for your organization.
          </p>
        </div>
        {notConnected ? <NotConnectedCard /> : (
        <div className="bg-white border border-gray-200 rounded-xl py-16 px-10 text-center">
          <div className="w-12 h-12 rounded-full bg-gray-100 flex items-center justify-center mx-auto mb-4">
            <Lock className="w-5 h-5 text-gray-400" />
          </div>
          {tierRequired ? (
            <>
              <h2 className="text-ui font-semibold text-gray-900 mb-6">{planNotice?.text}</h2>
              {planNotice?.link && (
                <Link href={planNotice.link.href} className="inline-block bg-violet-700 text-white px-6 py-2.5 rounded-lg text-ui font-semibold no-underline">
                  {planNotice.link.label}
                </Link>
              )}
              {planNotice?.note && <p className="text-ui text-ink-muted leading-relaxed">{planNotice.note}</p>}
            </>
          ) : (
            <>
              <h2 className="text-ui font-semibold text-gray-900 mb-2">Revenue Protection feature</h2>
              <p className="text-ink-muted text-ui max-w-md mx-auto mb-6">
                Optimization Controls are on the Revenue Protection plan — tune the invocation threshold for
                low-usage Lambda detection.
              </p>
              <Link href="/settings/billing/upgrade" className="inline-block bg-violet-700 text-white px-6 py-2.5 rounded-lg text-ui font-semibold no-underline">
                See plans
              </Link>
            </>
          )}
        </div>
        )}
      </div>
    )
  }

  return (
    <div className="min-h-screen bg-[var(--app-page-bg)] px-4 pt-page-top pb-6 sm:px-6 sm:pb-8 lg:px-14 lg:pb-10 max-w-[1320px] mx-auto">
      <div className="mb-8">
        <h1 className={cn(PAGE_TITLE_CLASS, 'mb-1.5')}>Optimization Controls</h1>
        <p className={cn(PAGE_SUBTITLE_CLASS, 'max-w-xl')}>
          Tune how DevControl identifies selected cost optimization opportunities for your organization.
          Configurable thresholds are listed below. Every other check uses its built-in default.
        </p>
      </div>

      <div className="bg-white rounded-2xl border border-slate-100 overflow-hidden">
        <div className="px-5 sm:px-7 py-4 border-b border-slate-100 flex items-start gap-2.5">
          <SlidersHorizontal size={15} className="text-slate-400 mt-0.5 shrink-0" />
          <p className="text-meta text-ink-muted leading-relaxed">
            Changing a threshold affects which resources are flagged going forward. It does not guarantee savings
            and does not change recommendations already identified.
          </p>
        </div>

        {isLoading ? (
          <div className="p-10 sm:p-16 text-center text-ui text-ink-muted">Loading…</div>
        ) : loadError ? (
          <div className="p-10 sm:p-16 text-center">
            <AlertTriangle size={20} className="text-red-400 mx-auto mb-3" />
            <p className="text-ui text-slate-600 mb-4">{loadError}</p>
            <button
              onClick={loadConfig}
              className="bg-violet-700 hover:bg-violet-800 text-white text-label font-semibold px-5 py-2.5 rounded-lg border-none cursor-pointer transition-colors"
            >
              Try again
            </button>
          </div>
        ) : configs.length === 0 ? (
          <div className="divide-y divide-slate-100">
            <p className="p-5 sm:p-7 text-meta text-ink-muted leading-relaxed" data-testid="low-activity-fixed-thresholds">{LOW_ACTIVITY_FIXED_THRESHOLDS}</p>
            <div className="p-10 sm:p-16 text-center text-ui text-ink-muted">
              No configurable optimization rules are available right now.
            </div>
          </div>
        ) : (
          <div className="divide-y divide-slate-100">
            <p className="p-5 sm:p-7 text-meta text-ink-muted leading-relaxed" data-testid="low-activity-fixed-thresholds">{LOW_ACTIVITY_FIXED_THRESHOLDS}</p>
            {configs.map((config) => {
              const key = keyFor(config)
              const copy = RULE_COPY[config.ruleId] ?? {
                ruleName: config.ruleId,
                parameterLabel: config.parameterId,
                description: '',
              }
              const draft = drafts[key] ?? String(config.value)
              const fieldError = fieldErrors[key]
              const isOverride = config.source === 'organization_override'
              const isDirty = draft !== String(config.value)
              const step = config.type === 'integer' ? 1 : 0.1

              return (
                <div key={key} className="p-5 sm:p-7">
                  <div className="flex flex-wrap items-start justify-between gap-3 mb-2">
                    <div>
                      <p className="text-ui font-semibold text-slate-900">{copy.ruleName}</p>
                      <p className="text-meta text-ink-muted mt-0.5">{copy.parameterLabel}</p>
                    </div>
                    <span
                      className={`text-label font-semibold px-2.5 py-0.5 rounded-full shrink-0 ${
                        isOverride ? 'bg-violet-100 text-violet-700' : 'bg-slate-100 text-ink-muted'
                      }`}
                    >
                      {isOverride ? 'Organization override' : 'Default'}
                    </span>
                  </div>

                  {copy.description && (
                    <p className="text-meta text-ink-muted leading-relaxed mb-4 max-w-2xl">{copy.description}</p>
                  )}

                  <div className="flex flex-wrap items-end gap-4">
                    <div>
                      <label className="block text-label font-semibold text-slate-600 mb-1.5" htmlFor={`input-${key}`}>
                        {copy.parameterLabel} ({config.unit})
                      </label>
                      <input
                        id={`input-${key}`}
                        type="number"
                        step={step}
                        min={config.min}
                        max={config.max}
                        value={draft}
                        onChange={(e) => handleDraftChange(config, e.target.value)}
                        className="w-40 border border-slate-200 rounded-lg px-3 py-2 text-ui"
                      />
                      <p className="text-meta text-ink-muted mt-1">
                        Default {config.default} · Range {config.min}–{config.max}
                      </p>
                    </div>

                    <button
                      onClick={() => handleSave(config)}
                      disabled={savingKey === key || !isDirty || !!fieldError}
                      className="px-4 py-2 rounded-lg text-ui font-semibold text-white bg-violet-700 hover:bg-violet-800 disabled:opacity-50"
                    >
                      {savingKey === key ? 'Saving…' : 'Save'}
                    </button>

                    <button
                      onClick={() => handleReset(config)}
                      disabled={resettingKey === key}
                      className="flex items-center gap-1.5 px-4 py-2 rounded-lg text-ui font-semibold text-ink-muted border border-slate-200 bg-white hover:bg-slate-50 disabled:opacity-50"
                    >
                      <RotateCcw size={13} /> {resettingKey === key ? 'Resetting…' : 'Reset to default'}
                    </button>
                  </div>

                  {fieldError && <p className="text-meta text-ink-danger mt-2">{fieldError}</p>}
                </div>
              )
            })}
          </div>
        )}
      </div>
    </div>
  )
}
