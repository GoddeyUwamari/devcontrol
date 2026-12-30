'use client'

import { useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import {
  AreaChart, Area, XAxis, YAxis, Tooltip,
  ResponsiveContainer, CartesianGrid,
} from 'recharts'
import {
  Shield, AlertTriangle, CheckSquare, ClipboardList,
  ArrowRight, ChevronRight, Loader2, RefreshCw,
  TrendingUp, TrendingDown, ShieldCheck, EyeOff, ShieldAlert,
} from 'lucide-react'
import { useCurrentRiskScore, useRiskScoreTrend } from '@/lib/hooks/useRiskScore'
import { useComplianceFrameworks, useComplianceScans } from '@/lib/hooks/useComplianceFrameworks'
import { useAccountSecurityFindings } from '@/lib/hooks/useAccountSecurityFindings'
import { anomalyService } from '@/lib/services/anomaly.service'
import awsServicesService from '@/lib/services/aws-services.service'
import { incompleteScanText, scanFailureText } from '@/lib/scan-failure'
import { demoModeService } from '@/lib/services/demo-mode.service'
import { accountSecurityFindingsService, DerivedFindingStatus, FrameworkMapping } from '@/lib/services/account-security-findings.service'
import type { AnomalyDetection } from '@/types/anomaly.types'
import {
  Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle,
} from '@/components/ui/dialog'
import { APP_CARD } from '@/components/ui/app-card'
import { Button } from '@/components/ui/button'
import { Textarea } from '@/components/ui/textarea'
import { logError } from '@/lib/safe-log'
import { cn } from '@/lib/utils'
import dynamic from 'next/dynamic'
import { isSecurityV2Enabled } from './securityV2Flag'
import { REDESIGN_COPY } from '../services/redesignModel'
import { fromEarlierScanSuffix } from '../services/allResources'

type FrameworkDisplay = { id: string; name: string; complianceScore: number; status: 'passing' | 'in_progress' | 'failing' }

/**
 * Real-mode framework evaluation state — derived only from `compliance_scans`
 * rows for that framework, never from `framework.enabled` (see the
 * security-overview-truthfulness audit: `enabled` is a user-set toggle with
 * no backend relationship to any scan outcome). 'completed' is the only
 * variant carrying scan-derived numbers; the others are purely factual
 * (no scan ever run / a scan is running or pending / the latest scan errored)
 * and must never render a score or a passing/failing judgment.
 */
type FrameworkEvaluation =
  | { id: string; name: string; evaluationState: 'no_evaluation' }
  | { id: string; name: string; evaluationState: 'in_progress' }
  | { id: string; name: string; evaluationState: 'failed' }
  | { id: string; name: string; evaluationState: 'completed'; complianceScore: number; criticalIssues: number; highIssues: number; evaluatedAt: string }
type FindingDisplay = {
  id: string
  severity: 'critical' | 'high' | 'medium' | 'low'
  title: string
  recommendation: string
  resourceIdentifier: string
  category: 'networking' | 'iam'
  derivedStatus: DerivedFindingStatus
  frameworkMapping: FrameworkMapping | null
  /** false for demo/fallback rows — disposition actions only make sense against real findings. */
  actionable: boolean
  /** Multi-region default-on PR-1 (RC-M1, OD-5): of a region not scanned now, from an earlier scan; listed, labelled. */
  fromEarlierScan?: true
}

const FALLBACK_FINDINGS: FindingDisplay[] = [
  { id: '1', severity: 'critical', title: 'Security group "web-sg" (sg-0a1b2c3d) allows SSH (port 22) from anywhere (0.0.0.0/0)', recommendation: 'Restrict SSH access to specific IP addresses or use AWS Systems Manager Session Manager instead.', resourceIdentifier: 'sg-0a1b2c3d', category: 'networking', derivedStatus: 'active', frameworkMapping: { framework: 'CIS AWS Foundations Benchmark', version: '5.0.0', control: '5.3', title: 'Ensure no security groups allow ingress from 0.0.0.0/0 or ::/0 to remote server administration ports', securityHubControlId: 'EC2.53' }, actionable: false },
  { id: '2', severity: 'high', title: 'IAM user "ci-deploy" does not have MFA enabled', recommendation: 'Enable multi-factor authentication (MFA) for all IAM users, especially those with console access.', resourceIdentifier: 'ci-deploy', category: 'iam', derivedStatus: 'active', frameworkMapping: null, actionable: false },
  { id: '3', severity: 'medium', title: 'IAM user "data-pipeline" has an access key that is 124 days old', recommendation: 'Rotate access keys every 90 days.', resourceIdentifier: 'data-pipeline', category: 'iam', derivedStatus: 'active', frameworkMapping: null, actionable: false },
]

const FALLBACK_FRAMEWORKS: FrameworkDisplay[] = [
  { id: '1', name: 'CIS AWS Benchmark', complianceScore: 87, status: 'passing' },
  { id: '3', name: 'NIST CSF',           complianceScore: 91, status: 'passing' },
  { id: '4', name: 'PCI-DSS',            complianceScore: 68, status: 'failing' },
]

const FALLBACK_ANOMALIES: AnomalyDetection[] = [
  { id: '1', organizationId: 'demo', type: 'cpu_spike', severity: 'critical', resourceName: 'production-worker', resourceType: 'EC2', metric: 'cpu', currentValue: 92, expectedValue: 45, deviation: 104, historicalAverage: 45, historicalStdDev: 5, detectedAt: new Date(), timeWindow: '1h', title: 'Unusual IAM activity detected', description: '', aiExplanation: '', impact: '', recommendation: '', confidence: 95, status: 'active' },
  { id: '2', organizationId: 'demo', type: 'cost_spike', severity: 'warning', resourceName: 'old-backup-bucket', resourceType: 'S3', metric: 'cost', currentValue: 45, expectedValue: 20, deviation: 125, historicalAverage: 20, historicalStdDev: 3, detectedAt: new Date(), timeWindow: '24h', title: 'S3 bucket public access enabled', description: '', aiExplanation: '', impact: '', recommendation: '', confidence: 88, status: 'active' },
  { id: '3', organizationId: 'demo', type: 'error_rate_spike', severity: 'info', resourceName: 'auth-service', resourceType: 'Lambda', metric: 'errors', currentValue: 120, expectedValue: 40, deviation: 200, historicalAverage: 40, historicalStdDev: 8, detectedAt: new Date(), timeWindow: '1h', title: 'Failed login attempts spike', description: '', aiExplanation: '', impact: '', recommendation: '', confidence: 72, status: 'active' },
]

// Demo-only shape for the "Top Security Gaps" panel — real mode computes this
// from riskScore.factors (see `riskFactors` below) and must never fall back to
// these numbers; an undefined/errored riskScore in real mode has to render as
// "not yet evaluated," not as a fabricated "Public Access: 78 Warning".
const FALLBACK_RISK_FACTORS: { label: string; score: number; status: 'Pass' | 'Warning' }[] = [
  { label: 'Encryption',         score: 95, status: 'Pass' },
  { label: 'Public Access',       score: 78, status: 'Warning' },
  { label: 'Backup Coverage',     score: 88, status: 'Pass' },
  { label: 'Compliance',          score: 92, status: 'Pass' },
  { label: 'Resource Management', score: 71, status: 'Warning' },
]

// Encryption/Public Access/Backup Coverage/Resource Management are risk-score
// factors computed from real per-resource AWS attributes (aws_resources.is_encrypted/
// is_public/has_backup/is_orphaned) — not evaluated compliance-framework results and
// not individually browsable findings, so unlike Compliance (which now points at the
// real account-findings list) they have no per-issue detail page. `/infrastructure`
// is the real, existing page over that same resource data — the honest destination
// until/unless a dedicated resource-issue view exists. Do not point these at
// /security/public-access, /security/resources, /security/encryption, or
// /security/backup — none of those routes exist (dead links, confirmed 404).
const actionMap: Record<string, { statement: string; link: string }> = {
  'Public Access':       { statement: 'Public access exposed — remediate now',  link: '/infrastructure' },
  'Resource Management': { statement: 'Resource management gaps detected',      link: '/infrastructure' },
  'Encryption':          { statement: 'Encryption coverage incomplete',         link: '/infrastructure' },
  'Backup Coverage':     { statement: 'Backup coverage below threshold',        link: '/infrastructure' },
  'Compliance':          { statement: 'Unresolved security findings',           link: '/security#findings' },
}

const severityColor = (s: AnomalyDetection['severity']) => s === 'critical' ? '#DC2626' : s === 'warning' ? '#D97706' : '#64748B'
const severityBadgeBg = (s: AnomalyDetection['severity']) => s === 'critical' ? '#FEE2E2' : s === 'warning' ? '#FDE68A' : '#F1F5F9'

const findingSeverityColor = (s: FindingDisplay['severity']) => s === 'critical' ? '#DC2626' : s === 'high' ? '#D97706' : s === 'medium' ? '#D97706' : '#64748B'
const findingSeverityBadgeBg = (s: FindingDisplay['severity']) => s === 'critical' ? '#FEE2E2' : s === 'high' ? '#FDE68A' : s === 'medium' ? '#FEF3C7' : '#F1F5F9'

// derived_status labels a USER decision (acknowledged/dismissed/accepted_risk) or the
// system-verified absence (resolved) — never conflate the two. This list only ever
// shows findings with status='active' (see AccountSecurityFindingsRepository.getActive),
// so 'resolved' never actually appears here; it's included for completeness/type-safety.
const derivedStatusMeta: Record<DerivedFindingStatus, { label: string; color: string; bg: string }> = {
  active:         { label: 'Active',            color: '#DC2626', bg: '#FEE2E2' },
  acknowledged:   { label: 'Acknowledged',       color: '#2563EB', bg: '#DBEAFE' },
  dismissed:      { label: 'Dismissed',          color: '#64748B', bg: '#F1F5F9' },
  accepted_risk:  { label: 'Risk Accepted',      color: '#D97706', bg: '#FEF3C7' },
  resolved:       { label: 'Verified Resolved',  color: '#059669', bg: '#F0FDF4' },
}

const SecurityOverviewV2 = dynamic(() => import('./overview/SecurityOverviewV2'))

/**
 * NEXT_PUBLIC_SECURITY_V2 on (securityV2Flag.ts): the redesigned overview, whose module is loaded only
 * then. Off, or in demo mode (plan Q13), today's page below, unchanged. Hook-free, so the two pages'
 * hooks never mix.
 */
export default function SecurityPage() {
  if (!isSecurityV2Enabled() || demoModeService.isEnabled()) return <SecurityContent />
  return <SecurityOverviewV2 />
}

function SecurityContent() {
  const [acknowledging, setAcknowledging] = useState<string | null>(null)
  const [isScanning, setIsScanning] = useState(false)
  const [dispositioningId, setDispositioningId] = useState<string | null>(null)
  const [noteDialog, setNoteDialog] = useState<{ id: string; action: 'dismiss' | 'accept-risk' } | null>(null)
  const [noteText, setNoteText] = useState('')
  const demoMode = demoModeService.isEnabled()
  const queryClient = useQueryClient()

  const { data: riskScore, isLoading: riskLoading } = useCurrentRiskScore(!demoMode)
  const { data: riskTrend, isLoading: trendLoading } = useRiskScoreTrend('30d', !demoMode)
  const { frameworks, loading: frameworksLoading } = useComplianceFrameworks()
  const { scans, loading: scansLoading } = useComplianceScans()

  const { data: anomalyData, isLoading: anomalyLoading, isError: anomalyError, refetch: refetchAnomalies } = useQuery({
    queryKey: ['anomalies', 'active'],
    queryFn: () => anomalyService.getAnomalies('active'),
    staleTime: 2 * 60 * 1000,
  })

  const { data: anomalyStats } = useQuery({
    queryKey: ['anomaly-stats'],
    queryFn: () => anomalyService.getStats(),
    staleTime: 2 * 60 * 1000,
  })

  // No limit: the account_security_findings API has no server-side cap (see
  // AccountSecurityFindingsRepository.getActive), and the panel below shows an
  // explicit "N unresolved findings" count derived from this list — silently
  // capping the fetch to a handful and rendering it with no count is exactly
  // the truncation-without-disclosure this hook previously caused.
  const { data: accountFindings, isLoading: findingsLoading, isError: findingsError } = useAccountSecurityFindings(undefined, !demoMode)
  // A failed fetch is not an empty result: never show it as "no findings".
  const findingsUnavailable = !demoMode && findingsError && !accountFindings

  // Real accounts: compliance + orphaned-resource scanning haven't run yet (backend stub),
  // so an undefined/errored fetch must not fall back to a fabricated "87 Good" — treat it
  // as preliminary/unknown instead. Demo data is always final.
  const isPreliminary = !demoMode && (!riskScore || riskScore.isPreliminary)
  const score = riskScore?.score ?? (demoMode ? 87 : 0)
  // Same rule as the Dashboard's Security Posture KPI: no number until the score
  // is final. A missing score is not 0, and a preliminary score for an account
  // with nothing scanned yet is calculateRiskScore's default 100, not a result.
  const scoreAvailable = demoMode || (!!riskScore && !riskScore.isPreliminary)
  const scoreUnavailableReason = !riskScore ? 'Score could not be retrieved' : 'Full security scan pending'
  const scoreLabel = isPreliminary ? 'Preliminary' : score >= 90 ? 'Excellent' : score >= 80 ? 'Good' : score >= 70 ? 'Fair' : 'At Risk'
  const scoreColor = isPreliminary ? '#D97706' : score >= 80 ? '#059669' : score >= 70 ? '#D97706' : '#DC2626'
  const activeAnomalies = anomalyStats?.active || anomalyData?.anomalies?.length || 0
  const criticalAnomalies = anomalyData?.anomalies?.filter((a: AnomalyDetection) => a.severity === 'critical' && a.status === 'active').length ?? 0
  // PR 3d-2 (D10, R7): the anomalies' own regions, never a literal. Named only when every counted anomaly has
  // one; otherwise the segment is left out.
  const criticalList: AnomalyDetection[] = anomalyData?.anomalies?.filter((a: AnomalyDetection) => a.severity === 'critical' && a.status === 'active') ?? []
  const criticalRegions = criticalList.length > 0 && criticalList.every((a) => !!a.region) ? [...new Set(criticalList.map((a) => a.region as string))] : []

  // Real accounts with no frameworks added yet haven't been evaluated against anything —
  // matches /compliance/frameworks' own "Risk Visibility: Not Established" state. Falling
  // back to FALLBACK_FRAMEWORKS's demo-shaped percentages here would fabricate a compliance
  // posture (87% passing, "1 framework failing") for a framework that was never scanned.
  // Demo mode is the only case where that fallback is legitimate — same principle already
  // applied to `findings` and `score` above.
  const hasFrameworkData = demoMode || frameworks.length > 0
  // Demo mode keeps its own static, pre-scored fixture unchanged (see
  // FALLBACK_FRAMEWORKS above) — this array is never populated in real mode
  // any more, so passingFrameworks/failingFrameworks below are demo-only.
  const displayFrameworks: FrameworkDisplay[] = demoMode ? FALLBACK_FRAMEWORKS : []
  const passingFrameworks = displayFrameworks.filter((f) => f.status === 'passing').length
  const failingFrameworks = displayFrameworks.filter((f) => f.status === 'failing').length
  const totalFrameworks = displayFrameworks.length

  // Real-mode evaluation, sourced from compliance_scans — never from
  // framework.enabled. Precedence: for each framework, the single
  // most-recently-CREATED scan (compliance_scans.created_at, always present
  // regardless of status — unlike completed_at, which is null until a scan
  // finishes) decides what's shown. This means a newly-started re-scan
  // correctly takes over from an older completed result (shown as
  // "Evaluation in progress" rather than a stale score sitting next to a
  // scan that's already superseding it), while an old completed scan is
  // still shown correctly when it *is* the framework's most recent scan.
  // A 'completed' scan with a null compliance_score (shouldn't happen in
  // practice — CustomComplianceService.executeScan always sets a numeric
  // score on completion — but the type allows it) is treated the same as
  // no evaluation at all, mirroring the identical defensive check already
  // used by /compliance/frameworks/page.tsx's evaluationState derivation.
  const realFrameworkEvaluations: FrameworkEvaluation[] = frameworks.slice(0, 4).map((f) => {
    const frameworkScans = scans.filter((s) => s.framework_id === f.id)
    const latestScan = [...frameworkScans].sort(
      (a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime()
    )[0]

    if (!latestScan) return { id: f.id, name: f.name, evaluationState: 'no_evaluation' as const }
    if (latestScan.status === 'pending' || latestScan.status === 'running') {
      return { id: f.id, name: f.name, evaluationState: 'in_progress' as const }
    }
    if (latestScan.status === 'failed') return { id: f.id, name: f.name, evaluationState: 'failed' as const }
    if (latestScan.status === 'completed' && latestScan.compliance_score != null) {
      return {
        id: f.id,
        name: f.name,
        evaluationState: 'completed' as const,
        complianceScore: latestScan.compliance_score,
        criticalIssues: latestScan.critical_issues,
        highIssues: latestScan.high_issues,
        evaluatedAt: latestScan.completed_at ?? latestScan.created_at,
      }
    }
    return { id: f.id, name: f.name, evaluationState: 'no_evaluation' as const }
  })
  const evaluatedFrameworksCount = realFrameworkEvaluations.filter((f) => f.evaluationState === 'completed').length

  // Real accounts: while riskTrend hasn't loaded yet (or errored), there is no
  // real trend to report — `riskTrend` itself (not a defaulted direction/pct)
  // gates whether the trend badge renders at all, so a transient loading window
  // or a fetch failure can never flash a fabricated "+5 pts this month".
  const hasTrendData = demoMode || riskTrend != null
  const trendDirection = riskTrend?.trend ?? 'stable'
  const trendPct = riskTrend?.trendPercentage ?? 5
  const TrendIcon = trendDirection === 'declining' ? TrendingDown : TrendingUp
  const trendColor = trendDirection === 'declining' ? '#DC2626' : '#059669'
  const trendLabel = trendDirection === 'declining' ? `-${Math.abs(trendPct)} pts this month` : `+${Math.abs(trendPct)} pts this month`

  // Demo mode is the only case where a synthetic 30-day sine-wave curve is
  // legitimate. A real account with no trend history yet must render as
  // genuinely empty (chartData.length === 0 already renders the "Security
  // posture stable" placeholder below) rather than a fabricated up-trend.
  const chartData = riskTrend?.history?.map((point) => ({
    date: new Date(point.date).toLocaleDateString('en-US', { month: 'short', day: 'numeric' }),
    score: point.score,
  })) ?? (demoMode
    ? Array.from({ length: 30 }, (_, i) => ({
        date: new Date(Date.now() - (29 - i) * 86400000).toLocaleDateString('en-US', { month: 'short', day: 'numeric' }),
        score: 82 + Math.round(Math.sin(i / 5) * 4 + (i / 30) * 5),
      }))
    : [])

  // Same principle as `score`/`findings`/`displayFrameworks` above: a real account
  // with no risk score yet (loading, or an errored fetch) must never render
  // FALLBACK_RISK_FACTORS' demo-shaped "Public Access: 78 Warning" as though it
  // were this account's actual posture. The Top Security Gaps panel below treats
  // demoMode || riskScore?.factors as the "have real data" signal, same as here.
  const riskFactors: { label: string; score: number; status: 'Pass' | 'Warning' }[] = demoMode
    ? FALLBACK_RISK_FACTORS
    : (riskScore?.factors
        ? [
            { label: 'Encryption',         score: riskScore.factors.encryption,         status: riskScore.factors.encryption >= 80 ? 'Pass' : 'Warning' },
            { label: 'Public Access',       score: riskScore.factors.publicAccess,       status: riskScore.factors.publicAccess >= 80 ? 'Pass' : 'Warning' },
            { label: 'Backup Coverage',     score: riskScore.factors.backup,             status: riskScore.factors.backup >= 80 ? 'Pass' : 'Warning' },
            { label: 'Compliance',          score: riskScore.factors.compliance,         status: riskScore.factors.compliance >= 80 ? 'Pass' : 'Warning' },
            { label: 'Resource Management', score: riskScore.factors.resourceManagement, status: riskScore.factors.resourceManagement >= 80 ? 'Pass' : 'Warning' },
          ]
        : [])

  // Same principle: a real account with no anomaly data yet (loading, or an
  // errored fetch) must render the honest "No active anomalies" empty state
  // below, never FALLBACK_ANOMALIES' demo incidents ("Unusual IAM activity
  // detected", "S3 bucket public access enabled") as though they were real.
  const topAnomalies = demoMode ? FALLBACK_ANOMALIES : (anomalyData?.anomalies?.slice(0, 3) ?? [])

  const findings: FindingDisplay[] = demoMode
    ? FALLBACK_FINDINGS
    : (accountFindings?.map((f) => ({
        id: f.id,
        severity: f.severity,
        title: f.title,
        recommendation: f.recommendation,
        resourceIdentifier: f.resource_identifier,
        category: f.category,
        derivedStatus: f.derived_status,
        frameworkMapping: f.framework_mapping,
        actionable: true,
        ...(f.from_earlier_scan ? { fromEarlierScan: true as const } : {}),
      })) ?? [])

  const runDisposition = async (id: string, action: 'acknowledge' | 'dismiss' | 'accept-risk', note?: string) => {
    setDispositioningId(id)
    try {
      if (action === 'acknowledge') await accountSecurityFindingsService.acknowledge(id)
      else if (action === 'dismiss') await accountSecurityFindingsService.dismiss(id, note!)
      else await accountSecurityFindingsService.acceptRisk(id, note!)

      await queryClient.invalidateQueries({ queryKey: ['account-security-findings'] })
      toast.success(
        action === 'acknowledge' ? 'Finding acknowledged' : action === 'dismiss' ? 'Finding dismissed' : 'Risk accepted',
        { description: 'This records your decision — it does not change anything in AWS. Only a future scan can mark it Verified Resolved.' }
      )
    } catch (e: any) {
      toast.error('Action failed', { description: e.message || 'Please try again.' })
    } finally {
      setDispositioningId(null)
    }
  }

  const handleAcknowledgeFinding = (id: string) => runDisposition(id, 'acknowledge')
  const openNoteDialog = (id: string, action: 'dismiss' | 'accept-risk') => {
    setNoteText('')
    setNoteDialog({ id, action })
  }
  const submitNoteDialog = async () => {
    if (!noteDialog || noteText.trim().length === 0) return
    const { id, action } = noteDialog
    setNoteDialog(null)
    await runDisposition(id, action, noteText.trim())
  }

  const navCards = [
    { icon: AlertTriangle, label: 'All Anomalies', desc: criticalAnomalies > 0 ? `${criticalAnomalies} critical — investigate now` : 'Investigate and resolve threats', href: '/anomalies', color: criticalAnomalies > 0 ? '#DC2626' : '#D97706', bg: criticalAnomalies > 0 ? '#FEF2F2' : '#FFFBEB' },
    {
      icon: CheckSquare, label: 'Compliance', href: '/compliance/frameworks', bg: '#F5F3FF',
      desc: !hasFrameworkData
        ? 'Not yet evaluated'
        : demoMode
          ? (failingFrameworks > 0 ? `${failingFrameworks} framework${failingFrameworks > 1 ? 's' : ''} failing — remediate now` : 'No failing frameworks')
          : (evaluatedFrameworksCount > 0 ? `${evaluatedFrameworksCount} framework${evaluatedFrameworksCount > 1 ? 's' : ''} evaluated` : 'Not yet evaluated'),
      color: !hasFrameworkData
        ? '#64748B'
        : demoMode
          ? (failingFrameworks > 0 ? '#DC2626' : '#059669')
          : '#7C3AED',
    },
    { icon: ClipboardList, label: 'Audit Logs',    desc: 'Full activity trail', href: '/audit-logs', color: '#7C3AED', bg: '#F5F3FF' },
  ]

  const handleAcknowledge = async (id: string) => {
    setAcknowledging(id)
    try { await anomalyService.acknowledge(id); refetchAnomalies() }
    catch (e) { logError('Failed to acknowledge', e) }
    finally { setAcknowledging(null) }
  }

  // "Run Scan" used to only hit the fast anomaly-only endpoint (Postgres reads over
  // already-synced data, ~10ms) while account_security_findings — the data this page
  // actually shows — is only ever written by the discovery pipeline (POST /api/services/discover,
  // the same one Infrastructure's "Sync AWS" calls). Route this button through that real
  // pipeline so findings on this page can't go silently stale after a "scan."
  const handleRunScan = async () => {
    if (demoMode) {
      setIsScanning(true)
      await new Promise((r) => setTimeout(r, 1500))
      setIsScanning(false)
      toast.success('Scan complete')
      return
    }
    try {
      setIsScanning(true)
      const result = await awsServicesService.discoverServices()
      await anomalyService.triggerScan().catch(() => {})
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['account-security-findings'] }),
        queryClient.invalidateQueries({ queryKey: ['account-security-findings-stats'] }),
        queryClient.invalidateQueries({ queryKey: ['anomalies', 'active'] }),
        queryClient.invalidateQueries({ queryKey: ['anomaly-stats'] }),
        queryClient.invalidateQueries({ queryKey: ['risk-score-current'] }),
        queryClient.invalidateQueries({ queryKey: ['risk-score-trend'] }),
      ])
      const incomplete = incompleteScanText(result)
      if (incomplete) toast.warning(incomplete)
      else toast.success(`Scan complete — ${result.discovered} resources discovered`)
    } catch (error) {
      toast.error(scanFailureText(error))
    } finally {
      setIsScanning(false)
    }
  }

  return (
    <div className="min-h-screen bg-[var(--app-page-bg)] px-4 py-6 sm:px-6 sm:py-8 lg:px-14 lg:py-10 max-w-[1320px] mx-auto">

      {/* ── PAGE HEADER ── */}
      <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between mb-8">
        <div>
          <div className="flex flex-wrap items-center gap-2 mb-1.5">
            <h1 className="text-2xl font-bold text-slate-900 tracking-tight">Cloud Security Command Center</h1>
            {demoMode && <span className="text-xs font-semibold bg-amber-50 text-amber-600 border border-amber-200 px-3 py-0.5 rounded-full uppercase tracking-widest">Demo Mode</span>}
            {isPreliminary && <span className="text-xs font-semibold bg-amber-50 text-amber-600 border border-amber-200 px-3 py-0.5 rounded-full uppercase tracking-widest">Preliminary — full scan pending</span>}
          </div>
          <p className="text-xs text-slate-500 font-medium leading-relaxed">Security posture, risk detection, compliance, and audit visibility.</p>
        </div>
        <div className="flex items-center gap-2 flex-wrap">
          <button onClick={handleRunScan} disabled={isScanning}
            className="flex items-center gap-2 bg-violet-600 hover:bg-violet-700 text-white px-4 py-2.5 rounded-lg text-sm font-semibold border-none cursor-pointer transition-colors whitespace-nowrap disabled:opacity-60 disabled:cursor-not-allowed">
            {isScanning ? <Loader2 size={14} className="animate-spin" /> : <RefreshCw size={14} />}
            {isScanning ? 'Scanning…' : 'Run Scan'}
          </button>
          <a href="/anomalies" className="flex items-center gap-2 bg-violet-600 hover:bg-violet-700 text-white px-4 py-2.5 rounded-lg text-sm font-semibold no-underline transition-colors whitespace-nowrap">
            <Shield size={14} /> View All Threats
          </a>
        </div>
      </div>

      {/* ── CRITICAL BANNER ── */}
      {criticalAnomalies > 0 && (
        <div className="bg-red-50 border border-red-100 rounded-xl px-4 sm:px-5 py-3.5 mb-5 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <div className="flex items-start gap-2.5">
            <AlertTriangle size={15} className="text-red-600 shrink-0 mt-0.5" />
            <div>
              <span className="text-sm font-semibold text-red-600">{criticalAnomalies} critical risk{criticalAnomalies !== 1 ? 's' : ''} impacting user-facing services{criticalRegions.length > 0 ? ` (${criticalRegions.join(', ')})` : ''}</span>
              <p className="text-xs text-red-800 font-medium mt-0.5">Critical service degradation — immediate action required</p>
            </div>
          </div>
          <div className="flex gap-2 shrink-0">
            <a href="/anomalies" className="text-xs font-semibold text-white bg-red-600 hover:bg-red-700 rounded-lg px-3.5 py-2 no-underline transition-colors">Fix issues →</a>
            <a href="/anomalies" className="bg-white text-slate-500 border border-slate-200 rounded-lg px-3.5 py-2 text-xs font-medium no-underline hover:bg-slate-50 transition-colors">Investigate</a>
          </div>
        </div>
      )}

      {/* ── TOP RISK CARD ── */}
      {(() => {
        const topRisk = topAnomalies.find(a => a.severity === 'critical' && a.status === 'active') ?? topAnomalies[0]
        if (!criticalAnomalies || !topRisk) return null
        const rt = topRisk.resourceType ?? 'Service'
        const d = Math.round(Math.abs(topRisk.deviation ?? 0))
        return (
          <div className="bg-white border border-red-100 rounded-xl p-5 sm:p-7 mb-7">
            <div className="flex flex-wrap items-center gap-2 mb-3">
              <span className="w-2 h-2 rounded-full bg-red-600 shrink-0" />
              <span className="text-xs font-bold text-red-600 bg-red-100 px-2 py-0.5 rounded-full">ACT NOW</span>
              <span className="text-xs text-slate-500">Highest priority risk</span>
              <span className="ml-auto text-xs font-semibold text-amber-600 bg-amber-50 border border-amber-200 px-2 py-0.5 rounded flex items-center gap-1">⚠ Unassigned</span>
            </div>
            <div className="flex flex-col sm:flex-row items-start gap-5">
              <div className="flex-1">
                <p className="text-sm font-semibold text-slate-900 mb-1.5">
                  {rt.toLowerCase().includes('ec2') ? `${rt} latency risk — CPU saturation (${Math.round(topRisk.currentValue ?? 88)}%)` : rt.toLowerCase().includes('lambda') ? `${rt} throttling risk — concurrency saturation (+${d}%)` : `${rt} anomaly — +${d}% deviation`}
                </p>
                <div className="flex flex-wrap gap-2 text-xs text-slate-500 mb-3">
                  <span>{topRisk.resourceType ?? '—'}</span><span>·</span><span>{topRisk.resourceName ?? '—'}</span>{topRisk.region && <><span>·</span><span>{topRisk.region}</span></>}
                </div>
                <div className="bg-amber-50 border border-amber-200 rounded-lg px-3 py-2 mb-3 flex items-center gap-2 text-xs text-amber-800">
                  <AlertTriangle size={11} className="text-amber-500 shrink-0" />
                  <span><strong>Impact:</strong> {rt.toLowerCase().includes('ec2') ? `+${d > 50 ? Math.round(d * 0.3) : 35}% latency → user-facing degradation` : `+${d}% above normal — service impact likely`}</span>
                </div>
                <div className="bg-slate-50 border border-slate-200 rounded-lg px-3 py-2.5 mb-3">
                  <p className="text-xs font-bold text-slate-500 uppercase tracking-widest mb-1.5">Root Cause</p>
                  {[rt.toLowerCase().includes('ec2') ? 'Traffic spike or under-provisioned EC2' : 'Invocation surge exceeding concurrency limits', rt.toLowerCase().includes('ec2') ? 'CPU sustained >80% → throttling risk' : `+${d}% above normal → cost + latency impact`].map((bullet, i) => (
                    <div key={i} className="flex items-start gap-2 mb-1 last:mb-0">
                      <span className="w-1.5 h-1.5 rounded-full bg-violet-600 shrink-0 mt-1.5" />
                      <span className="text-xs text-slate-600 leading-relaxed">{bullet}</span>
                    </div>
                  ))}
                </div>
                <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500">
                  <span className="font-semibold text-green-600">High confidence</span>
                  <span className="text-slate-300">|</span>
                  <span>Deviation: <span className="font-semibold text-red-600">+{d}%</span></span>
                  <span className="text-slate-300">|</span>
                  <span>Medium effort · No downtime</span>
                </div>
              </div>
              <div className="flex sm:flex-col gap-2 shrink-0 w-full sm:w-32">
                <a href="/anomalies" className="flex-1 sm:flex-none bg-green-600 hover:bg-green-700 text-white rounded-lg px-3.5 py-2.5 text-xs font-semibold no-underline text-center transition-colors">Apply fix →</a>
                <a href="/anomalies" className="flex-1 sm:flex-none bg-white text-slate-500 border border-slate-200 rounded-lg px-3.5 py-2.5 text-xs font-medium no-underline text-center hover:bg-slate-50 transition-colors">Investigate</a>
              </div>
            </div>
          </div>
        )
      })()}

      {/* ── 3 KPI CARDS ── */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 mb-7">
        <div className={`${APP_CARD} bg-white p-5 border-t-[3px] border-t-violet-600`}>
          <p className="text-xs font-semibold text-slate-500 uppercase tracking-widest mb-3">Security Score</p>
          {riskLoading ? <Loader2 size={18} className="text-slate-300" /> : (
            <>
              <div className="flex items-end gap-1 mb-2">
                <span data-testid="security-score-value" className="text-3xl font-bold text-slate-900 tracking-tight leading-none">{scoreAvailable ? score : '—'}</span>
                {scoreAvailable && <span className="text-lg text-slate-400 mb-0.5">/100</span>}
              </div>
              <span className="text-xs font-semibold" style={{ color: scoreColor }}>{scoreAvailable ? scoreLabel : riskScore ? 'Preliminary' : 'Unavailable'}</span>
              <span className={`block text-xs mt-0.5 ${(criticalAnomalies > 0 || activeAnomalies > 0) ? 'text-red-600 font-semibold' : 'text-slate-400'}`}>
                {(criticalAnomalies > 0 || activeAnomalies > 0) ? 'Unstable — active critical risks' : scoreAvailable ? "Based on DevControl's evaluated checks" : scoreUnavailableReason}
              </span>
            </>
          )}
        </div>
        <div className={cn(APP_CARD, 'bg-white p-5', criticalAnomalies > 0 && 'border-red-100')}>
          <p className="text-xs font-semibold text-slate-500 uppercase tracking-widest mb-3">Active Anomalies</p>
          {anomalyLoading ? <Loader2 size={18} className="text-slate-300" /> : !demoMode && anomalyError && !anomalyData ? (
            <>
              <div className="text-3xl font-bold text-slate-900 tracking-tight leading-none mb-2">—</div>
              <span className="text-xs text-slate-400">Could not be retrieved</span>
            </>
          ) : (
            <>
              <div className="flex items-end gap-2 mb-2">
                <span className="text-3xl font-bold text-slate-900 tracking-tight leading-none">{activeAnomalies}</span>
                <span className={`w-2 h-2 rounded-full mb-1.5 shrink-0 ${activeAnomalies > 5 ? 'bg-red-500' : activeAnomalies > 0 ? 'bg-amber-500' : 'bg-green-500'}`} />
              </div>
              <div className="flex items-center gap-1.5">
                {criticalAnomalies > 0
                  ? <><AlertTriangle size={12} className="text-red-600" /><span className="text-xs text-red-600 font-semibold">{criticalAnomalies} critical need attention</span></>
                  : <span className="text-xs text-slate-400">No critical anomalies</span>}
              </div>
            </>
          )}
        </div>
        <div className={`${APP_CARD} bg-white p-5`}>
          <p className="text-xs font-semibold text-slate-500 uppercase tracking-widest mb-3">Compliance Status</p>
          {(demoMode ? frameworksLoading : frameworksLoading || scansLoading) ? <Loader2 size={18} className="text-slate-300" /> : !hasFrameworkData ? (
            <>
              <div className="flex items-end gap-1 mb-2">
                <span className="text-3xl font-bold text-slate-900 tracking-tight leading-none">—</span>
              </div>
              <span className="text-xs text-slate-400">Not yet evaluated</span>
            </>
          ) : demoMode ? (
            <>
              <div className="flex items-end gap-1 mb-2">
                <span className="text-3xl font-bold text-slate-900 tracking-tight leading-none">{passingFrameworks}</span>
                <span className="text-lg text-slate-400 mb-0.5">/{totalFrameworks}</span>
              </div>
              <div className="flex items-center gap-1.5">
                {failingFrameworks > 0
                  ? <><AlertTriangle size={12} className="text-red-600" /><span className="text-xs text-red-600 font-semibold">{failingFrameworks} framework{failingFrameworks > 1 ? 's' : ''} failing</span></>
                  : <><CheckSquare size={12} className="text-green-600" /><span className="text-xs text-slate-400">All frameworks passing</span></>}
              </div>
            </>
          ) : (
            <>
              <div className="flex items-end gap-1 mb-2">
                <span className="text-3xl font-bold text-slate-900 tracking-tight leading-none">{evaluatedFrameworksCount}</span>
                <span className="text-lg text-slate-400 mb-0.5">/{realFrameworkEvaluations.length}</span>
              </div>
              <span className="text-xs text-slate-400">{evaluatedFrameworksCount > 0 ? `${evaluatedFrameworksCount} evaluated` : 'Not yet evaluated'}</span>
            </>
          )}
        </div>
      </div>

      {/* ── RISK TREND + SECURITY GAPS ── */}
      <div className="grid grid-cols-1 sm:grid-cols-[3fr_2fr] gap-5 mb-7">
        <div className={`${APP_CARD} bg-white p-5 sm:p-8`}>
          <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 mb-6">
            <div>
              <h2 className="text-xs font-semibold text-slate-500 uppercase tracking-widest mb-1">Security Score Trend</h2>
              <p className="text-xs text-slate-500 leading-relaxed">30-day posture history</p>
            </div>
            {hasTrendData && (
              <div className="flex items-center gap-1.5">
                <TrendIcon size={13} style={{ color: trendColor }} />
                <span className="text-xs font-semibold" style={{ color: trendColor }}>{trendLabel}</span>
              </div>
            )}
          </div>
          {trendLoading ? (
            <div className="h-44 flex items-center justify-center"><Loader2 size={18} className="text-slate-300" /></div>
          ) : chartData.length === 0 ? (
            <div className="h-44 flex flex-col items-center justify-center gap-2 bg-slate-50 rounded-xl">
              <p className="text-sm font-medium text-slate-500">No score history yet</p>
            </div>
          ) : chartData.every(d => d.score === chartData[0].score) ? (
            <div className="h-44 flex flex-col items-center justify-center gap-2 bg-slate-50 rounded-xl">
              <p className="text-sm font-medium text-slate-500">Security posture stable</p>
              <p className="text-xs text-slate-500">No significant changes · Score: {chartData[chartData.length - 1].score}/100</p>
            </div>
          ) : (
            <ResponsiveContainer width="100%" height={180}>
              <AreaChart data={chartData} margin={{ top: 4, right: 4, bottom: 0, left: 0 }}>
                <defs>
                  <linearGradient id="scoreGradient" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="5%" stopColor="#059669" stopOpacity={0.1} />
                    <stop offset="95%" stopColor="#059669" stopOpacity={0} />
                  </linearGradient>
                </defs>
                <CartesianGrid vertical={false} stroke="#F1F5F9" />
                <XAxis dataKey="date" tick={{ fontSize: 10, fill: '#94A3B8' }} axisLine={false} tickLine={false} interval="preserveStartEnd" />
                <YAxis domain={[60, 100]} tick={{ fontSize: 10, fill: '#94A3B8' }} axisLine={false} tickLine={false} width={28} />
                <Tooltip contentStyle={{ background: '#fff', border: '1px solid #F1F5F9', borderRadius: '8px', fontSize: '0.75rem' }} formatter={(v: any) => [`${v}/100`, 'Security Score']} />
                <Area type="monotone" dataKey="score" stroke="#059669" strokeWidth={2} fill="url(#scoreGradient)" dot={false} />
              </AreaChart>
            </ResponsiveContainer>
          )}
        </div>

        <div className={`${APP_CARD} bg-white p-5 sm:p-8`}>
          <h2 className="text-xs font-semibold text-slate-500 uppercase tracking-widest mb-5">Top Security Gaps</h2>
          <div className="flex flex-col gap-4">
            {riskLoading && !demoMode ? (
              <div className="py-5 flex items-center justify-center"><Loader2 size={18} className="text-slate-300 animate-spin" /></div>
            ) : !demoMode && !riskScore?.factors ? (
              <div className="py-5 text-center"><p className="text-xs text-slate-400 font-medium">Not yet evaluated</p></div>
            ) : (
              <>
                {riskFactors.filter(rf => rf.status === 'Warning').sort((a, b) => a.score - b.score).map(({ label, score: s }) => (
                  <div key={label}>
                    <div className="flex items-center justify-between mb-1.5">
                      <span className="text-xs text-amber-500 font-semibold">{actionMap[label]?.statement ?? label}</span>
                      <a href={actionMap[label]?.link ?? '/security'} className="text-xs font-semibold text-violet-600 no-underline">Review →</a>
                    </div>
                    <div className="h-1 bg-slate-100 rounded-full">
                      <div className="h-full rounded-full bg-amber-500 transition-all duration-500" style={{ width: `${s}%` }} />
                    </div>
                  </div>
                ))}
                {/* Warning rows above are real findings even on a preliminary score;
                    "all passing" is only claimed for a final score (same scoreAvailable
                    rule as the Security Score card) -- a preliminary score's factors
                    default to 100 when nothing has been scanned. */}
                {riskFactors.filter(rf => rf.status === 'Warning').length === 0 && (scoreAvailable ? (
                  <div className="py-5 text-center"><p className="text-xs text-green-600 font-medium">All security checks passing</p></div>
                ) : (
                  <div className="py-5 text-center">
                    <p className="text-xs text-slate-400 font-medium">Not yet evaluated</p>
                    <p className="text-xs text-slate-400 mt-0.5">Full security scan pending</p>
                  </div>
                ))}
              </>
            )}
          </div>
        </div>
      </div>

      {/* ── ANOMALIES + COMPLIANCE + ACCOUNT FINDINGS ── */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-5 mb-7">
        {/* Active Anomalies */}
        <div className={`${APP_CARD} bg-white p-5`}>
          <div className="flex items-center justify-between mb-5">
            <h2 className="text-xs font-semibold text-slate-500 uppercase tracking-widest">Active Anomalies</h2>
            <a href="/anomalies" className="text-xs font-semibold text-violet-600 no-underline flex items-center gap-1">View all <ChevronRight size={12} /></a>
          </div>
          <div className="flex flex-col gap-3">
            {topAnomalies.map((anomaly) => {
              const rt = anomaly.resourceType ?? ''
              const d = Math.round(Math.abs(anomaly.deviation ?? 0))
              const t = anomaly.title ?? ''
              const riskTitle = (() => {
                if (t.toLowerCase().includes('cpu') || rt.toLowerCase().includes('ec2')) return `${rt || 'EC2'} latency risk — CPU saturation`
                if (t.toLowerCase().includes('lambda') || t.toLowerCase().includes('invocation')) return `${rt || 'Lambda'} throttling risk — concurrency spike`
                if (t.toLowerCase().includes('cost') || rt.toLowerCase().includes('s3')) return `Cost spike — ${rt || 'resource'} overspend`
                if (t.toLowerCase().includes('iam') || t.toLowerCase().includes('login') || t.toLowerCase().includes('auth')) return `Identity risk — ${t}`
                return t
              })()
              const miniImpact = anomaly.severity === 'critical' ? 'User-facing degradation risk' : d > 50 ? `+${d}% above normal — monitor now` : `${rt || 'Service'} performance degraded`
              return (
                <div key={anomaly.id} className="bg-slate-50 border border-slate-100 rounded-xl p-3.5">
                  <div className="flex items-start justify-between gap-3 mb-2">
                    <div className="flex items-start gap-2.5">
                      <div className="w-1.5 h-1.5 rounded-full mt-1.5 shrink-0" style={{ background: severityColor(anomaly.severity) }} />
                      <div>
                        <p className="text-sm font-semibold text-slate-900 mb-0.5 leading-snug">{riskTitle}</p>
                        <span className="text-xs text-slate-500">{anomaly.resourceType ?? '—'}{anomaly.resourceName ? ` · ${anomaly.resourceName}` : ''}{anomaly.region ? ` · ${anomaly.region}` : ''}</span>
                      </div>
                    </div>
                    <span className="text-xs font-bold px-2 py-0.5 rounded-full shrink-0 capitalize" style={{ background: severityBadgeBg(anomaly.severity), color: severityColor(anomaly.severity) }}>{anomaly.severity}</span>
                  </div>
                  <p className="text-xs text-amber-500 font-medium mb-2.5 pl-4">{miniImpact}</p>
                  <div className="flex gap-2">
                    <a href="/anomalies" className="bg-green-600 hover:bg-green-700 text-white rounded-lg px-3 py-1.5 text-xs font-semibold no-underline transition-colors">Apply fix →</a>
                    <a href="/anomalies" className="bg-white text-slate-500 border border-slate-200 rounded-lg px-3 py-1.5 text-xs font-medium no-underline hover:bg-slate-50 transition-colors">Investigate</a>
                  </div>
                </div>
              )
            })}
            {topAnomalies.length === 0 && (!demoMode && anomalyError && !anomalyData ? (
              <div className="text-center py-8">
                <p className="text-sm text-slate-500">Anomalies could not be retrieved</p>
              </div>
            ) : (
              <div className="text-center py-8">
                <p className="text-sm text-slate-500">No active anomalies</p>
              </div>
            ))}
          </div>
        </div>

        {/* Compliance Frameworks */}
        <div className={`${APP_CARD} bg-white p-5`}>
          <div className="flex items-center justify-between mb-5">
            <h2 className="text-xs font-semibold text-slate-500 uppercase tracking-widest">Compliance Frameworks</h2>
            <a href="/compliance/frameworks" className="text-xs font-semibold text-violet-600 no-underline flex items-center gap-1">Manage <ChevronRight size={12} /></a>
          </div>
          <div className="flex flex-col gap-3">
            {!hasFrameworkData ? (
              <div className="text-center py-8">
                <p className="text-sm font-medium text-slate-500 mb-1">Risk Visibility: Not Established</p>
                <p className="text-xs text-slate-400">Run a baseline scan to see your compliance posture.</p>
              </div>
            ) : demoMode ? displayFrameworks.map((f) => {
              const pct = f.complianceScore
              const passing = f.status === 'passing', failing = f.status === 'failing'
              const statusColor = passing ? '#059669' : failing ? '#DC2626' : '#D97706'
              const statusBg = passing ? '#F0FDF4' : failing ? '#FEF2F2' : '#FFFBEB'
              const statusLabel = passing ? 'Passing' : failing ? 'Failing' : 'In Progress'
              return (
                <div key={f.id} className={`rounded-xl p-3.5 border ${failing ? 'bg-red-50 border-red-100' : 'bg-slate-50 border-slate-100'}`}>
                  <div className="flex items-center justify-between mb-2">
                    <span className="text-sm font-semibold text-slate-900">{f.name}</span>
                    <div className="flex items-center gap-2">
                      <span className="text-xs font-bold" style={{ color: statusColor }}>{pct}%</span>
                      <span className="text-xs font-semibold px-2 py-0.5 rounded-full" style={{ background: statusBg, color: statusColor }}>{statusLabel}</span>
                    </div>
                  </div>
                  {failing && <p className="text-xs text-red-600 font-medium mb-2">Blocking compliance readiness</p>}
                  <div className="h-1 bg-slate-200 rounded-full">
                    <div className="h-full rounded-full transition-all duration-500" style={{ width: `${pct}%`, background: statusColor }} />
                  </div>
                </div>
              )
            }) : realFrameworkEvaluations.map((f) => (
              <div key={f.id} className="rounded-xl p-3.5 border bg-slate-50 border-slate-100">
                {f.evaluationState === 'completed' ? (
                  <>
                    <div className="flex items-center justify-between mb-1">
                      <span className="text-sm font-semibold text-slate-900">{f.name}</span>
                      <span className="text-xs font-bold text-slate-700">{f.complianceScore}%</span>
                    </div>
                    <p className="text-xs text-slate-500">
                      {f.criticalIssues} critical · {f.highIssues} high · last evaluated {new Date(f.evaluatedAt).toLocaleDateString()}
                    </p>
                  </>
                ) : (
                  <div className="flex items-center justify-between">
                    <span className="text-sm font-semibold text-slate-900">{f.name}</span>
                    <span className={`text-xs font-semibold ${f.evaluationState === 'in_progress' ? 'text-amber-600' : f.evaluationState === 'failed' ? 'text-slate-500' : 'text-slate-400'}`}>
                      {f.evaluationState === 'in_progress' ? 'Evaluation in progress' : f.evaluationState === 'failed' ? 'Evaluation failed' : 'Not yet evaluated'}
                    </span>
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>

        {/* Account Security Findings */}
        <div id="findings" className={`${APP_CARD} bg-white p-5`}>
          <div className="flex items-center justify-between mb-1">
            <h2 className="text-xs font-semibold text-slate-500 uppercase tracking-widest">Account Security Findings</h2>
          </div>
          {/* Explicit count so the list above/below it can never silently imply
              "this is everything" when it isn't — this panel fetches the full,
              unlimited findings list (see useAccountSecurityFindings(undefined, ...)
              above), so this count is always the true total, not a page/slice size. */}
          {!findingsLoading && !findingsUnavailable && (
            <p className="text-xs text-slate-400 mb-4">
              {findings.length === 0 ? 'No unresolved findings' : `${findings.length} unresolved finding${findings.length === 1 ? '' : 's'}${fromEarlierScanSuffix(findings.filter((f) => f.fromEarlierScan).length)}`}
            </p>
          )}
          <div className="flex flex-col gap-3 max-h-[600px] overflow-y-auto">
            {findingsLoading && !demoMode ? (
              <div className="py-8 flex items-center justify-center"><Loader2 size={18} className="text-slate-300 animate-spin" /></div>
            ) : findingsUnavailable ? (
              <div className="text-center py-8">
                <p className="text-sm text-slate-500">Findings could not be retrieved</p>
              </div>
            ) : (
              <>
                {findings.map((finding) => {
                  const statusMeta = derivedStatusMeta[finding.derivedStatus]
                  const isBusy = dispositioningId === finding.id
                  return (
                    <div key={finding.id} className="bg-slate-50 border border-slate-100 rounded-xl p-3.5">
                      <div className="flex items-start justify-between gap-3 mb-2">
                        <div className="flex items-start gap-2.5 min-w-0 flex-1">
                          <div className="w-1.5 h-1.5 rounded-full mt-1.5 shrink-0" style={{ background: findingSeverityColor(finding.severity) }} />
                          <div className="min-w-0 flex-1">
                            <p className="text-sm font-semibold text-slate-900 mb-0.5 leading-snug">{finding.title}</p>
                            {finding.fromEarlierScan && <p data-testid="from-earlier-scan" className="text-xs text-slate-500 m-0 mb-0.5">{REDESIGN_COPY.fromEarlier}</p>}
                            <div className="flex flex-wrap items-center gap-1">
                              <span className="text-xs text-slate-500 shrink-0">{finding.category === 'iam' ? 'IAM' : 'Security Group'} ·</span>
                              <span className="truncate block text-xs text-slate-500 max-w-full">{finding.resourceIdentifier}</span>
                            </div>
                          </div>
                        </div>
                        <div className="flex flex-col items-end gap-1 shrink-0">
                          <span className="text-xs font-bold px-2 py-0.5 rounded-full capitalize" style={{ background: findingSeverityBadgeBg(finding.severity), color: findingSeverityColor(finding.severity) }}>{finding.severity}</span>
                          <span className="text-xs font-semibold px-2 py-0.5 rounded-full whitespace-nowrap" style={{ background: statusMeta.bg, color: statusMeta.color }}>{statusMeta.label}</span>
                        </div>
                      </div>
                      <p className="text-xs text-slate-500 pl-4 mb-2">{finding.recommendation}</p>
                      {finding.frameworkMapping && (
                        <p className="text-xs text-slate-400 pl-4 mb-2">
                          Control Assessment: {finding.frameworkMapping.framework} {finding.frameworkMapping.control} — Failing Control
                        </p>
                      )}
                      {finding.actionable && finding.derivedStatus !== 'resolved' && (
                        <div className="flex flex-wrap gap-2 pl-4">
                          <button
                            onClick={() => handleAcknowledgeFinding(finding.id)}
                            disabled={isBusy}
                            className="flex items-center gap-1 bg-white text-blue-600 border border-blue-200 rounded-lg px-2.5 py-1 text-xs font-semibold hover:bg-blue-50 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                          >
                            <ShieldCheck size={11} /> Acknowledge
                          </button>
                          <button
                            onClick={() => openNoteDialog(finding.id, 'dismiss')}
                            disabled={isBusy}
                            className="flex items-center gap-1 bg-white text-slate-500 border border-slate-200 rounded-lg px-2.5 py-1 text-xs font-medium hover:bg-slate-100 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                          >
                            <EyeOff size={11} /> Dismiss
                          </button>
                          <button
                            onClick={() => openNoteDialog(finding.id, 'accept-risk')}
                            disabled={isBusy}
                            className="flex items-center gap-1 bg-white text-amber-600 border border-amber-200 rounded-lg px-2.5 py-1 text-xs font-semibold hover:bg-amber-50 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                          >
                            <ShieldAlert size={11} /> Accept Risk
                          </button>
                        </div>
                      )}
                    </div>
                  )
                })}
                {findings.length === 0 && (
                  <div className="text-center py-8">
                    <p className="text-sm text-slate-500">No active security group or IAM findings</p>
                  </div>
                )}
              </>
            )}
          </div>
        </div>
      </div>

      {/* ── QUICK NAVIGATION ── */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
        {navCards.map(({ icon: Icon, label, desc, href, color, bg }) => (
          <a key={href} href={href} className="no-underline group">
            <div className={`${APP_CARD} bg-white p-5 sm:p-6 flex items-center gap-4 cursor-pointer hover:border-slate-300 transition-all`}>
              <div className="w-10 h-10 rounded-xl flex items-center justify-center shrink-0" style={{ background: bg }}>
                <Icon size={17} style={{ color }} />
              </div>
              <div className="flex-1 min-w-0">
                <p className="text-sm font-semibold text-slate-900 mb-0.5">{label}</p>
                <p className="text-xs leading-relaxed font-medium truncate" style={{ color }}>{desc}</p>
              </div>
              <ArrowRight size={14} className="text-slate-300 shrink-0" />
            </div>
          </a>
        ))}
      </div>

      <Dialog open={noteDialog !== null} onOpenChange={(open) => { if (!open) setNoteDialog(null) }}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>{noteDialog?.action === 'dismiss' ? 'Dismiss finding' : 'Accept risk'}</DialogTitle>
            <p className="text-sm text-muted-foreground pt-1">
              {noteDialog?.action === 'dismiss'
                ? 'This records that you dismissed this finding — it does not change anything in AWS. A justification is required.'
                : 'This records that you accepted the risk this finding represents — it does not change anything in AWS. A justification is required.'}
            </p>
          </DialogHeader>
          <Textarea
            value={noteText}
            onChange={(e) => setNoteText(e.target.value)}
            placeholder="Why? (required)"
            rows={3}
            autoFocus
          />
          <DialogFooter>
            <Button variant="outline" onClick={() => setNoteDialog(null)}>Cancel</Button>
            <Button onClick={submitNoteDialog} disabled={noteText.trim().length === 0}>
              {noteDialog?.action === 'dismiss' ? 'Dismiss' : 'Accept Risk'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}