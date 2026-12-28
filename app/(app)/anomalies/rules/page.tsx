'use client'

/**
 * /anomalies/rules (Anomalies PR-2, mock-v3 Rules): custom rules are "Coming
 * soon". Nothing evaluates a rule today (backend CustomAnomalyRulesService
 * evaluateRules returns []), so the page offers no rule creation, no toggle and
 * no "Active Rules" count, on every plan.
 *
 * Kept (not in the mock, pending a founder call): an organization on a plan
 * that can read its saved rules (Enterprise, GET /api/anomaly-rules) and has
 * some sees them as "Saved · not run" with Delete only, so a capability it had
 * (removing a saved rule) is not taken away. With no saved rules the page is
 * the mock exactly.
 */
import { useState } from 'react'
import Link from 'next/link'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { usePlan } from '@/lib/hooks/use-plan'
import customAnomalyRulesService, { type CustomAnomalyRule } from '@/lib/services/custom-anomaly-rules.service'

const METRIC_LABELS: Record<string, string> = {
  total_cost: 'Total AWS Cost', ec2_cost: 'EC2 Cost', rds_cost: 'RDS Cost', lambda_cost: 'Lambda Cost',
  ec2_cpu: 'EC2 CPU Usage', rds_cpu: 'RDS CPU Usage', error_rate: 'Error Rate', response_time: 'Response Time (ms)',
  cost: 'Cost', cpu: 'CPU Utilization', memory: 'Memory Utilization', invocations: 'Invocations',
}
const CONDITION_LABELS: Record<CustomAnomalyRule['condition'], string> = {
  greater_than: 'greater than', less_than: 'less than', percent_change_up: '% increase over', percent_change_down: '% decrease over',
}

function conditionLabel(rule: CustomAnomalyRule): string {
  const unit = rule.condition.startsWith('percent') ? '%' : ''
  return `${METRIC_LABELS[rule.metric] ?? rule.metric} ${CONDITION_LABELS[rule.condition] ?? rule.condition} ${rule.threshold}${unit} over ${rule.timeWindow}`
}

export default function AnomalyRulesPage() {
  const plan = usePlan()
  const isEnterprise = plan.isKnown && plan.isEnterprise
  const queryClient = useQueryClient()
  const [deleting, setDeleting] = useState<string | null>(null)
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null)

  const saved = useQuery({
    queryKey: ['anomaly-rules', 'saved'],
    queryFn: () => customAnomalyRulesService.getRules(),
    enabled: isEnterprise,
    retry: false,
    refetchOnWindowFocus: false,
  })
  const rules = saved.data ?? []

  const remove = async (rule: CustomAnomalyRule) => {
    setDeleting(rule.id)
    setMessage(null)
    try {
      await customAnomalyRulesService.deleteRule(rule.id)
      setMessage({ ok: true, text: `Deleted “${rule.name}”.` })
      await queryClient.invalidateQueries({ queryKey: ['anomaly-rules', 'saved'] })
    } catch (error) {
      const status = (error as { response?: { status?: number } })?.response?.status
      setMessage({ ok: false, text: status === 403 ? `“${rule.name}” wasn't deleted: only admins can delete rules.` : `“${rule.name}” wasn't deleted. Try again.` })
    } finally {
      setDeleting(null)
    }
  }

  return (
    <div className="mx-auto box-border min-h-screen max-w-[1320px] bg-[var(--app-page-bg)] px-4 pb-8 pt-6 text-ink md:px-14 md:pb-12 md:pt-10" data-testid="anomaly-rules-page">
      <section className="mb-6 flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0 flex-[1_1_520px]">
          <div className="mb-1.5 flex flex-wrap items-center gap-2.5">
            <h1 className="m-0 text-title font-semibold tracking-[-0.01em]">Custom Anomaly Rules</h1>
            <span className="rounded-full bg-[#F1F5F9] px-2 py-0.5 text-label font-semibold text-ink-muted">Coming soon</span>
          </div>
          <p className="m-0 text-ui text-ink-muted">Your own spend thresholds, checked against measured AWS data. Not available yet.</p>
        </div>
        <Link href="/anomalies" className="box-border inline-flex min-h-11 items-center rounded-lg border border-[#E2E8F0] bg-white px-4 py-2.5 text-ui font-medium text-ink-muted no-underline hover:text-ink-accent">
          ← View Anomalies
        </Link>
      </section>

      <section className="flex items-start gap-4 rounded-xl border border-[#E2E8F0] bg-white px-6 py-5" data-testid="rules-coming-soon">
        <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[10px] bg-[#F5F3FF]">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#6D28D9" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M4 21v-7" /><path d="M4 10V3" /><path d="M12 21v-9" /><path d="M12 8V3" /><path d="M20 21v-5" /><path d="M20 12V3" /><path d="M1 14h6" /><path d="M9 8h6" /><path d="M17 16h6" />
          </svg>
        </div>
        <div className="min-w-0">
          <p className="m-0 mb-1 text-ui font-semibold">Custom rules aren&apos;t available yet</p>
          <p className="m-0 text-meta leading-[1.55] text-ink-muted">Rules can&apos;t be created until they run against your AWS data. When they do, you&apos;ll set your own spend thresholds here.</p>
        </div>
      </section>

      {rules.length > 0 && (
        <section className="mt-5 overflow-hidden rounded-xl border border-[#E2E8F0] bg-white" data-testid="saved-rules">
          <div className="border-b border-[#F1F5F9] px-5 py-4">
            <h2 className="m-0 mb-0.5 text-card-title font-semibold">Saved rules · not run</h2>
            <p className="m-0 text-label text-ink-muted font-normal">Rules saved earlier. Nothing checks them; you can delete them.</p>
          </div>
          <ul className="m-0 list-none p-0">
            {rules.map((rule) => (
              <li key={rule.id} className="flex flex-wrap items-center justify-between gap-3 border-t border-[#F1F5F9] px-5 py-3.5 first:border-t-0">
                <div className="min-w-0">
                  <p className="m-0 text-meta font-semibold">{rule.name}</p>
                  <p className="m-0 text-label text-ink-muted font-normal">{conditionLabel(rule)} · not run</p>
                </div>
                <button type="button" onClick={() => remove(rule)} disabled={deleting !== null}
                  className="min-h-11 cursor-pointer rounded-lg border border-[#FECACA] bg-white px-3 text-meta font-medium text-ink-danger hover:bg-[#FEF2F2] disabled:cursor-not-allowed disabled:border-slate-200 disabled:bg-slate-100 disabled:text-ink-muted">
                  {deleting === rule.id ? 'Deleting…' : 'Delete'}
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}
      {message && (
        <p role={message.ok ? 'status' : 'alert'} className={`m-0 mt-3 text-meta ${message.ok ? 'text-emerald-700' : 'text-ink-danger'}`}>{message.text}</p>
      )}
    </div>
  )
}
