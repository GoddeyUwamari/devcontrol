'use client';

import { useState, useEffect, useMemo, useRef } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { forecastService } from '@/lib/services/forecast.service';
import { CostForecast, Scenario, ScenarioType } from '@/types/forecast.types';
import { Card, CardHeader, CardTitle, CardDescription, CardContent } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { CHECK_AGAIN_BUTTON_CLASS, CheckAgainIcon } from '@/components/ui/check-again';
import { Input } from '@/components/ui/input';
import {
  Area, XAxis, YAxis, CartesianGrid, Tooltip,
  ResponsiveContainer, ReferenceLine, ReferenceArea, ComposedChart,
} from 'recharts';
import {
  TrendingUp, TrendingDown, DollarSign, AlertTriangle, Lightbulb,
  Zap, Loader2, Brain, RefreshCw, ChevronRight, Info, Lock,
} from 'lucide-react';
import { usePlan } from '@/lib/hooks/use-plan';
import { PlanLoadingState, WorkspaceLoadError } from '@/components/plan/plan-status';
import { tierRequiredOf, type TierRequired } from '@/lib/plan/tier-required';
import { usePlanNotice } from '@/lib/plan/use-plan-notice';
import { toast } from 'sonner';
import { cn } from '@/lib/utils';
import { PAGE_SUBTITLE_CLASS, PAGE_TITLE_CLASS } from '@/components/ui/typography';
import { CHART_TICK, CHART_TOOLTIP } from '@/lib/chart-theme';
import awsAccountsService from '@/lib/services/aws-accounts.service';
import { NotConnectedCard } from '@/components/aws/not-connected';
import { COST_CURRENCY_NOT_SHOWN_TEXT } from '@/lib/cost-trend-basis';
import { forecastDay, formatProjectedUsd, formatRecordedUsd, formatSignedUsd } from '@/lib/forecast-money';
import { buildForecastChart, forecastMethodLabel, formatYAxisTick, yAxisWidth } from './forecast-chart';

/** The page subtitle (approved mock v2): the forecast is projected from net spend; the AI only writes the summary. */
const FORECAST_SUBTITLE = 'Projections from your recent net AWS spend, with what-if scenarios';

/** The basis line (founder-approved copy, F1 round 5; differs from mock v2). Forecast reads net spend, not the shared floored trend (TREND_TOTALS_NOTE is unchanged). */
const FORECAST_BASIS = 'Projected from AWS Cost Explorer daily net spend, after credits and refunds. Days below $0 contribute $0 to the projection, and the projection is never shown below $0.';

/** Below this chart width the phone layout of the chart is used (labels, ticks and the Today marker). */
const COMPACT_CHART_WIDTH = 560;

/** GET /api/forecast's 422 for fewer than 7 finished days (review R3-L4). */
interface ShortHistory { finishedDays: number; requiredDays: number }
function shortHistoryOf(error: unknown): ShortHistory | null {
  const e = error as { status?: number; body?: { code?: string; finishedDays?: number; requiredDays?: number } } | null;
  if (e?.status !== 422 || e.body?.code !== 'INSUFFICIENT_FORECAST_HISTORY') return null;
  return { finishedDays: Number(e.body.finishedDays ?? 0), requiredDays: Number(e.body.requiredDays ?? 7) };
}

/** GET /api/forecast's 409 for no connected AWS account (PR4a): the connection changed after the check. */
function isNotConnectedRefusal(error: unknown): boolean {
  const e = error as { status?: number; body?: { code?: string } } | null;
  return e?.status === 409 && e.body?.code === 'NOT_CONNECTED';
}

/** The forecast's and the scenarios' 422 when the cost history is not all in USD (FD-7): nothing is projected. */
function isCurrencyRefusal(error: unknown): boolean {
  const e = error as { status?: number; body?: { code?: string } } | null;
  return e?.status === 422 && e.body?.code === 'currency_not_usd';
}

const stripMarkdown = (text: string) =>
  text.replace(/\*\*(.*?)\*\*/g, '$1').replace(/\*(.*?)\*/g, '$1').trim();

/**
 * The summary's source line (review N-1): "checked" only when the backend says
 * it checked the text (aiTextChecked, sent only by the F1 backend). An older
 * backend's text was never checked, so the page claims no check for it.
 */
function summarySourceText(forecast: CostForecast): string {
  if (forecast.aiTextChecked !== true) return "Not checked against this forecast's figures.";
  return forecast.aiSummarySource === 'model'
    ? 'Written by AI. Every dollar figure is checked against this forecast.'
    : "Written from this forecast's figures.";
}

/** A scenario's percentage, or "—" when it has none (a $0.00 baseline). */
const formatPercent = (value: number) => (Number.isFinite(value) ? `${value > 0 ? '+' : ''}${value.toFixed(1)}%` : '—');

/** The "Next 30 days" label inside the shaded window (recharts passes the area's viewBox). */
function WindowLabel({ viewBox, text }: { viewBox?: { x?: number; y?: number; width?: number }; text: string }) {
  if (!viewBox) return null;
  return (
    <text x={(viewBox.x ?? 0) + (viewBox.width ?? 0) / 2} y={(viewBox.y ?? 0) + 16} textAnchor="middle" {...CHART_TICK} fill="#6D28D9" className="font-semibold">
      {text}
    </text>
  );
}

/** The phone chart's x-axis tick: today reads "Today" in red; the first and last days sit at the edges. */
function CompactTick({ x, y, payload, todayLabel, first, last }: { x?: number; y?: number; payload?: { value: string }; todayLabel: string; first?: string; last?: string }) {
  const value = payload?.value ?? '';
  const isToday = value === todayLabel;
  return (
    <text x={x} y={(y ?? 0) + 12} textAnchor={value === first ? 'start' : value === last ? 'end' : 'middle'} {...CHART_TICK} fill={isToday ? '#B91C1C' : CHART_TICK.fill} className={isToday ? 'font-semibold' : undefined}>
      {isToday ? 'Today' : value}
    </text>
  );
}

export default function ForecastPage() {
  const [forecast, setForecast] = useState<CostForecast | null>(null);
  const [scenarios, setScenarios] = useState<Scenario[]>([]);
  const [selectedScenario, setSelectedScenario] = useState<Scenario | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [activeTab, setActiveTab] = useState<'forecast' | 'scenarios'>('forecast');
  const plan = usePlan();
  // Only a known Pro-or-above plan loads the forecast; unknown is never treated as free.
  const isPro = plan.isKnown && plan.isPro;
  // Set when the server refused for the plan: its gate, never an error card or toast.
  const [tierRequired, setTierRequired] = useState<TierRequired | null>(null);
  const planNotice = usePlanNotice(tierRequired);
  const [shortHistory, setShortHistory] = useState<ShortHistory | null>(null);
  const [currencyRefused, setCurrencyRefused] = useState(false);

  // PR4a empty states: the server's connection state, the same query (and cache entry) as Costs and
  // Cost Optimization. Not connected only when the server says so; a failed or ambiguous check is
  // today's page, unchanged. The forecast is never requested before this answers, or when not connected.
  const queryClient = useQueryClient();
  const { data: awsAccounts, isError: accountsError } = useQuery({
    queryKey: ['aws-accounts'],
    queryFn: awsAccountsService.getAccountsAndConnection,
    staleTime: 30_000,
    refetchOnWindowFocus: false,
  });
  // Set when GET /api/forecast answered 409 NOT_CONNECTED (the account went after the check):
  // the not-connected state, never an error card or toast.
  const [refusedNotConnected, setRefusedNotConnected] = useState(false);
  const notConnected = awsAccounts?.connection === 'not_connected' || refusedNotConnected;
  const connectionLoading = awsAccounts === undefined && !accountsError;
  const canLoadForecast = isPro && !connectionLoading && !notConnected;

  const [customParams, setCustomParams] = useState({
    trafficMultiplier: 2,
    newServiceCost: 1000,
    optimizationSavings: 500,
    customAdjustment: 10,
  });

  // Set in the effect body, not only at creation: StrictMode's mount →
  // cleanup → mount must leave it true.
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  useEffect(() => { if (canLoadForecast) loadForecast(); }, [canLoadForecast]);

  // The chart's width, from its container once it is on the page (it mounts after the forecast loads).
  const [chartNode, setChartNode] = useState<HTMLDivElement | null>(null);
  const [chartWidth, setChartWidth] = useState(0);
  useEffect(() => {
    // No ResizeObserver (a test DOM): the chart keeps its default width and height.
    if (!chartNode || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect.width;
      if (width) setChartWidth(width);
    });
    observer.observe(chartNode);
    return () => observer.disconnect();
  }, [chartNode]);

  const loadForecast = async () => {
    setIsLoading(true);
    setShortHistory(null);
    setCurrencyRefused(false);
    try {
      const data = await forecastService.getForecast('90d');
      if (mountedRef.current) setForecast(data);
    } catch (error: unknown) {
      if (!mountedRef.current) return;
      if (isNotConnectedRefusal(error)) {
        // The shared connection entry is out of date: refresh it for every page that reads it.
        setRefusedNotConnected(true);
        void queryClient.invalidateQueries({ queryKey: ['aws-accounts'] });
        return;
      }
      if (isCurrencyRefusal(error)) {
        setForecast(null);
        setCurrencyRefused(true);
        return;
      }
      const required = tierRequiredOf(error);
      const short = shortHistoryOf(error);
      if (required) setTierRequired(required);
      else if (short) setShortHistory(short);
      else toast.error('Failed to load forecast data');
    } finally {
      if (mountedRef.current) setIsLoading(false);
    }
  };

  const generateScenario = async (type: ScenarioType, params: Record<string, unknown>) => {
    if (!isPro) return;
    try {
      toast.info('Generating scenario...', { icon: <Loader2 className="h-4 w-4 animate-spin" /> });
      const scenario = await forecastService.generateScenario(type, params);
      setScenarios((prev) => [...prev.filter((s) => s.type !== type), scenario]);
      setSelectedScenario(scenario);
      toast.success(`${scenario.name} scenario generated`);
    } catch (error: unknown) {
      const required = tierRequiredOf(error);
      if (required) setTierRequired(required);
      else if (isCurrencyRefusal(error)) toast.error(COST_CURRENCY_NOT_SHOWN_TEXT);
      else toast.error('Failed to generate scenario');
    }
  };

  // True $ per day, from the forecast's own values (forecast-chart.ts).
  const chart = useMemo(() => (forecast ? buildForecastChart(forecast) : null), [forecast]);

  if (plan.status === 'loading') return <PlanLoadingState />;
  if (plan.status === 'error') return <WorkspaceLoadError onRetry={plan.retry} />;
  // Until the connection check answers: grey blocks only (no plan lock, no claims).
  if (connectionLoading) return <PlanLoadingState />;

  // No AWS account connected: the page's title and the shared card. No plan lock (free or paid),
  // no forecast request, no loading screen and no error.
  if (notConnected) {
    return (
      <div className="min-h-screen px-4 pt-page-top pb-6 sm:px-6 sm:pb-8 lg:px-14 lg:pb-10 max-w-[1320px] mx-auto" data-testid="forecast-not-connected">
        <div className="mb-8">
          <h1 className={cn(PAGE_TITLE_CLASS, 'mb-1')}>Cost Forecasting</h1>
          <p className={PAGE_SUBTITLE_CLASS}>{FORECAST_SUBTITLE}</p>
        </div>
        <NotConnectedCard />
      </div>
    );
  }

  if (!isPro || tierRequired) {
    return (
      <div className="max-w-[1320px] mx-auto px-4 pt-page-top pb-6 sm:px-6 sm:pb-8 lg:px-14 lg:pb-10 min-h-screen">
        <div className="mb-8">
          <h1 className={PAGE_TITLE_CLASS}>Forecast</h1>
          <p className={cn(PAGE_SUBTITLE_CLASS, 'mt-1.5')}>Predictive budget forecasting powered by AI.</p>
        </div>
        <div className="bg-white border border-gray-200 rounded-xl py-16 px-10 text-center">
          <div className="w-12 h-12 rounded-full bg-violet-50 flex items-center justify-center mx-auto mb-4">
            <Lock className="w-5 h-5 text-violet-600" />
          </div>
          {tierRequired ? (
            <>
              <h2 className="text-ui font-semibold text-gray-900 mb-6">{planNotice?.text}</h2>
              {planNotice?.link && (
                <a href={planNotice.link.href} className="inline-block bg-violet-700 text-white px-6 py-2.5 rounded-lg text-ui font-semibold no-underline">
                  {planNotice.link.label}
                </a>
              )}
              {planNotice?.note && <p className="text-ui text-ink-muted leading-relaxed">{planNotice.note}</p>}
            </>
          ) : (
            <>
              <h2 className="text-ui font-semibold text-gray-900 mb-2">On the Optimization Engine plan</h2>
              <p className="text-ink-muted text-ui max-w-md mx-auto mb-6">
                AI-powered forecasting is on the Optimization Engine plan.
              </p>
              <a href="/settings/billing/upgrade" className="inline-block bg-violet-700 text-white px-6 py-2.5 rounded-lg text-ui font-semibold no-underline">
                See plans
              </a>
            </>
          )}
        </div>
      </div>
    )
  }

  if (isLoading) {
    return (
      <div className="flex items-center justify-center h-[calc(100vh-200px)]">
        <div className="text-center">
          <div className="relative">
            <div className="animate-spin rounded-full h-16 w-16 border-4 border-purple-200 border-t-purple-600 mx-auto mb-4" />
            <Brain className="absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 w-6 h-6 text-purple-600" />
          </div>
          <p className="text-gray-600 mt-4">Generating AI-powered forecast...</p>
          <p className="text-ui text-ink-muted mt-1">Analyzing 90 days of cost data</p>
        </div>
      </div>
    );
  }

  if (currencyRefused) {
    return (
      <div className="flex items-center justify-center h-[calc(100vh-200px)] px-4">
        <Card className="p-8 text-center max-w-md" data-testid="forecast-currency-not-usd">
          <Brain className="w-12 h-12 text-ink-muted mx-auto mb-4" />
          <h3 className="text-ui font-semibold mb-2">No forecast</h3>
          <p className="text-ui text-ink-muted">{COST_CURRENCY_NOT_SHOWN_TEXT}</p>
        </Card>
      </div>
    );
  }

  if (!forecast && shortHistory) {
    return (
      <div className="flex items-center justify-center h-[calc(100vh-200px)] px-4">
        <Card className="p-8 text-center max-w-md" data-testid="forecast-short-history">
          <Brain className="w-12 h-12 text-ink-muted mx-auto mb-4" />
          <h3 className="text-ui font-semibold mb-2">Not enough finished days yet</h3>
          <p className="text-ui text-ink-muted mb-4">
            The forecast needs at least {shortHistory.requiredDays} days that AWS Cost Explorer has finished reporting, counted from your first charge.
            {' '}{shortHistory.finishedDays === 1 ? 'There is 1 so far' : `There are ${shortHistory.finishedDays} so far`}. Check back in a few days.
          </p>
          <Button variant="outline" className={CHECK_AGAIN_BUTTON_CLASS} onClick={loadForecast}><CheckAgainIcon />Check again</Button>
        </Card>
      </div>
    );
  }

  if (!forecast || !chart) {
    return (
      <div className="flex items-center justify-center h-[calc(100vh-200px)]">
        <Card className="p-8 text-center">
          <AlertTriangle className="w-12 h-12 text-ink-warning mx-auto mb-4" />
          <h3 className="text-ui font-semibold mb-2">Unable to Load Forecast</h3>
          <p className="text-gray-600 mb-4">There was an error loading the forecast data.</p>
          <Button onClick={loadForecast}><RefreshCw className="w-4 h-4 mr-2" />Try Again</Button>
        </Card>
      </div>
    );
  }

  const isDemoMode = forecast.organizationId === 'demo';
  const compact = chartWidth > 0 && chartWidth < COMPACT_CHART_WIDTH;
  // The approved mock's chart proportions (800 x 292 desktop, 800 x 330 phone); 320 px before the width is known.
  const chartHeight = chartWidth > 0 ? Math.round(chartWidth * (compact ? 330 : 292) / 800) : 320;
  const hasEstimatedDays = chart.rows.some(d => d.estimated !== null);
  const todayLabel = chart.todayLabel;
  const lastFinishedLabel = chart.lastFinishedLabel;
  // Days between the last finished day and today are predicted, not history: say so.
  const historyEndsBeforeToday = !isDemoMode && !!forecast.forecastStartDate
    && new Date(forecast.historicalEndDate).getTime() < new Date(forecast.forecastStartDate).getTime() - 86_400_000;
  const lowestCredit = chart.creditDays[0];
  const history = forecast.historyUsed;
  const range = forecast.dailyRange;
  const historyPeriod = history ? `${forecastDay(history.startDate)} – ${forecastDay(history.endDate)}` : null;
  const next30Label = forecast.next30Days || forecast.forecastStartDate ? `Next 30 days · ${chart.windowText}` : 'Next 30 days';
  const generatedAt = new Date(forecast.generatedAt);
  // Y-axis ticks: compact text at large amounts (formatYAxisTick), the axis as wide as its longest tick.
  const yTicks = compact ? chart.yTicksCompact : chart.yTicks;
  const yTickText = (v: number) => (compact && v === 0 ? '$0' : formatYAxisTick(v, yTicks));

  return (
    <div className="min-h-screen px-4 pt-page-top pb-6 sm:px-6 sm:pb-8 lg:px-14 lg:pb-10 max-w-[1320px] mx-auto">

      {/* ── PAGE HEADER ── */}
      <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between mb-8">
        <div>
          <h1 className={cn(PAGE_TITLE_CLASS, 'mb-1')}>Cost Forecasting</h1>
          <p className={PAGE_SUBTITLE_CLASS}>{FORECAST_SUBTITLE}</p>
          {!isDemoMode && (
            <p className="text-meta text-ink-muted leading-relaxed mt-1.5" data-testid="forecast-basis">{FORECAST_BASIS}</p>
          )}
        </div>
        <div className="flex items-center gap-2">
          {Number.isFinite(generatedAt.getTime()) && (
            <span className="text-meta text-ink-muted">Updated {generatedAt.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })}</span>
          )}
          <button onClick={() => setActiveTab('scenarios')} className="bg-white border border-slate-200 text-ink-muted px-3.5 py-2 min-h-11 sm:min-h-0 rounded-lg text-label font-medium cursor-pointer hover:border-slate-300 transition-colors whitespace-nowrap">
            ⚡ What-if scenarios
          </button>
          <button onClick={loadForecast} aria-label="Refresh" className="w-11 h-11 sm:w-9 sm:h-9 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 cursor-pointer transition-colors flex items-center justify-center shrink-0"><RefreshCw className="w-4 h-4 text-ink-muted" /></button>
        </div>
      </div>

      {/* ── KPI CARDS (approved mock: the 30-day figure first and largest, then 90 days, then the evidence) ── */}
      <div className="grid grid-cols-2 lg:grid-cols-[1.3fr_1fr_1fr_1fr] gap-3 sm:gap-4 mb-6 items-stretch">
        <div className="col-span-2 lg:col-span-1 bg-violet-50 border border-violet-200 border-l-[3px] border-l-violet-600 rounded-r-xl px-4 py-[18px] sm:px-[22px] sm:pt-[22px] sm:pb-5" data-testid="forecast-next-30">
          <p className="text-label font-semibold uppercase tracking-[0.08em] text-violet-800 mb-2">{next30Label}</p>
          <p className="text-kpi text-slate-900 tabular-nums leading-none mb-2">{formatProjectedUsd(forecast.predicted30Day)}</p>
          <p className="text-meta text-violet-900">Estimate from recent net spend · never below $0 · not a bill</p>
        </div>
        <div className="col-span-2 lg:col-span-1 bg-white border border-slate-200 rounded-xl px-3.5 py-4 sm:px-5 sm:pt-[22px] sm:pb-5" data-testid="forecast-next-90">
          <p className="text-label font-semibold uppercase tracking-[0.08em] text-ink-muted mb-2">Next 90 days</p>
          <p className="text-section sm:text-kpi text-slate-900 tabular-nums leading-none mb-2">{formatProjectedUsd(forecast.predicted90Day)}</p>
          <p className="text-meta text-ink-muted">Same estimate, 90 days · ~{formatProjectedUsd(forecast.predicted90Day / 3)} a month</p>
        </div>
        <div className="bg-white border border-slate-200 rounded-xl px-3.5 py-4 sm:px-5 sm:pt-[22px] sm:pb-5" data-testid="forecast-history-used">
          <p className="text-label font-semibold uppercase tracking-[0.08em] text-ink-muted mb-2"><span className="hidden sm:inline">Evidence · </span>History used</p>
          <p className="text-section text-slate-900 tabular-nums leading-tight mb-2">
            {history ? <>{history.finishedDays} <span className="hidden sm:inline">finished </span>days</> : '—'}
          </p>
          {historyPeriod && (
            <p className="text-meta text-ink-muted">
              <span className="hidden sm:inline">{historyPeriod} · later days still updating</span>
              <span className="sm:hidden">Finished, {historyPeriod}</span>
            </p>
          )}
        </div>
        <div className="bg-white border border-slate-200 rounded-xl px-3.5 py-4 sm:px-5 sm:pt-[22px] sm:pb-5" data-testid="forecast-daily-range">
          <p className="text-label font-semibold uppercase tracking-[0.08em] text-ink-muted mb-2"><span className="hidden sm:inline">Evidence · </span>Daily range</p>
          <p className="text-section text-slate-900 tabular-nums leading-tight mb-2">
            {range ? `${formatRecordedUsd(range.low)} to ${formatRecordedUsd(range.high)}` : '—'}
          </p>
          <p className="text-meta text-ink-muted">Lowest and highest finished day (net, past)<span className="hidden sm:inline">. Not a forecast range.</span></p>
        </div>
      </div>

      {/* ── FORECAST SUMMARY ── */}
      <div className="bg-white border border-slate-100 border-l-[3px] border-l-violet-600 rounded-xl px-4 py-[18px] sm:px-7 sm:py-6 mb-7" data-testid="forecast-summary">
        <div className="flex items-start gap-4">
          <div className="hidden sm:flex w-9 h-9 bg-violet-600 rounded-lg items-center justify-center shrink-0">
            <Lightbulb className="w-[18px] h-[18px] text-white" />
          </div>
          <div className="min-w-0">
            <h3 className="font-semibold text-slate-900 mb-1 flex flex-wrap items-center gap-2 text-ui">
              Forecast summary
              <span className="text-label font-semibold bg-violet-100 text-violet-700 px-2.5 py-0.5 rounded-full">{forecastMethodLabel(forecast.forecastMethod)}</span>
            </h3>
            <p className="text-meta text-ink-muted mb-2" data-testid="forecast-summary-source">
              {summarySourceText(forecast)}
            </p>
            <p className="text-ui text-slate-700 leading-relaxed m-0">
              {forecast.aiSummary || 'No summary for this forecast.'}
            </p>
          </div>
        </div>
      </div>

      {/* ── TABS ── */}
      <div className="flex gap-2 mb-6">
        <Button variant={activeTab === 'forecast' ? 'default' : 'outline'} onClick={() => setActiveTab('forecast')} className="gap-2">
          <TrendingUp className="w-4 h-4" /> Forecast Chart
        </Button>
        <Button variant={activeTab === 'scenarios' ? 'default' : 'outline'} onClick={() => setActiveTab('scenarios')} className="gap-2">
          <Zap className="w-4 h-4" /> What-If Scenarios
        </Button>
      </div>

      {activeTab === 'forecast' && (
        <>
          {/* Chart + Driver panel */}
          <div className="flex flex-col lg:flex-row gap-5 mb-6 items-start">
            <div className="flex-1 min-w-0 w-full">
              <Card>
                <CardHeader>
                  <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
                    <div>
                      <CardTitle className="text-ui">Daily spend and projection</CardTitle>
                      <CardDescription className="text-meta" data-testid="forecast-chart-unit">
                        $ per day · last {chart.historyDays} finished days<span className="hidden sm:inline"> of history</span> (net of credits and refunds), then the next 30 days projected (never below $0)
                      </CardDescription>
                    </div>
                    <div className="flex items-center gap-4 text-meta">
                      <div className="flex items-center gap-1.5"><div className="w-3 h-3 rounded-full bg-blue-500" /><span className="text-ink-muted">Historical (net)</span></div>
                      <div className="flex items-center gap-1.5"><div className="w-3 h-3 rounded-full bg-violet-500" /><span className="text-ink-muted">Projected</span></div>
                      {hasEstimatedDays && (
                        <div className="flex items-center gap-1.5" data-testid="forecast-estimated-legend"><div className="w-3 h-3 rounded-full border-2 border-slate-400 bg-transparent" /><span className="text-ink-muted">Estimated (filled gap)</span></div>
                      )}
                    </div>
                  </div>
                </CardHeader>
                <CardContent>
                  {chart.rows.length === 0 ? (
                    <div className="h-80 flex flex-col items-center justify-center text-center gap-3">
                      <div className="w-12 h-12 rounded-xl bg-slate-100 flex items-center justify-center">
                        <Brain className="w-6 h-6 text-slate-400" />
                      </div>
                      <div>
                        <p className="text-ui font-semibold text-slate-600 mb-1">No forecast data yet</p>
                        <p className="text-meta text-ink-muted">No finished days of cost history to draw yet</p>
                      </div>
                    </div>
                  ) : (
                  <div ref={setChartNode} style={{ width: "100%", height: chartHeight }} role="img" aria-label="Daily net spend for the last finished days, and the next 30 days projected, in dollars per day">
                  <ResponsiveContainer width={chartWidth || "100%"} height={chartHeight}>
                    <ComposedChart data={chart.rows} margin={{ top: compact ? 8 : 16, right: compact ? 8 : 32, bottom: 0, left: 0 }}>
                      <CartesianGrid strokeDasharray="3 3" stroke="#E5E7EB" vertical={false} />
                      <ReferenceArea x1={todayLabel} x2={chart.windowEndLabel} fill="#8B5CF6" fillOpacity={0.04} label={<WindowLabel text={compact ? 'Next 30 days' : `Next 30 days · ${chart.windowText}`} />} />
                      <XAxis
                        dataKey="label"
                        ticks={compact ? chart.xTicksCompact : chart.xTicks}
                        interval={0}
                        tick={compact ? <CompactTick todayLabel={todayLabel} first={chart.xTicksCompact[0]} last={chart.xTicksCompact[chart.xTicksCompact.length - 1]} /> : CHART_TICK}
                        tickLine={{ stroke: '#E5E7EB' }}
                      />
                      <YAxis
                        tick={CHART_TICK}
                        tickLine={{ stroke: '#E5E7EB' }}
                        ticks={yTicks}
                        domain={chart.yDomain}
                        tickFormatter={yTickText}
                        interval={0}
                        width={yAxisWidth(yTicks.map(yTickText))}
                      />
                      <ReferenceLine y={0} stroke="#94A3B8" />
                      <Tooltip
                        contentStyle={CHART_TOOLTIP.contentStyle}
                        formatter={(value: unknown, name: unknown) => {
                          const label = name === 'historical' ? 'Historical (net)' : name === 'estimated' ? 'Estimated (filled gap)' : name === 'predicted' ? 'Projected' : String(name ?? '');
                          if (typeof value !== 'number') return ['—', label];
                          return [`${name === 'predicted' ? formatProjectedUsd(value) : formatRecordedUsd(value)} a day`, label];
                        }}
                        labelStyle={CHART_TOOLTIP.labelStyle}
                      />
                      <Area
                        type="monotone"
                        dataKey="historical"
                        baseValue={0}
                        stroke="#3B82F6"
                        fill="#3B82F6"
                        fillOpacity={0.12}
                        strokeWidth={2}
                        isAnimationActive={false}
                        dot={(props: { cx?: number; cy?: number; index?: number; payload?: { label: string; historical: number | null } }) => {
                          const row = props.payload;
                          if (!row || row.historical === null || row.historical > -0.005 || props.cx === undefined || props.cy === undefined) return <g key={`d-${props.index}`} />;
                          return (
                            <g key={`d-${props.index}`}>
                              <circle cx={props.cx} cy={props.cy} r={compact ? 3 : 3.5} fill="#3B82F6" />
                              {!compact && lowestCredit?.label === row.label && (
                                <text x={props.cx + 7} y={props.cy + 14} {...CHART_TICK}>credit day {formatRecordedUsd(row.historical)}</text>
                              )}
                            </g>
                          );
                        }}
                        activeDot={{ r: 4, fill: '#3B82F6' }}
                      />
                      {hasEstimatedDays && (
                        <Area type="monotone" dataKey="estimated" stroke="none" fill="none" isAnimationActive={false} dot={{ r: 3.5, fill: '#FFFFFF', stroke: '#64748B', strokeWidth: 1.5 }} activeDot={{ r: 4, fill: '#FFFFFF', stroke: '#64748B' }} />
                      )}
                      <Area type="monotone" dataKey="predicted" baseValue={0} stroke="#8B5CF6" fill="#8B5CF6" fillOpacity={0.10} strokeWidth={2} strokeDasharray="5 5" dot={false} isAnimationActive={false} activeDot={{ r: 4, fill: '#8B5CF6' }} />
                      <ReferenceLine x={todayLabel} stroke="#EF4444" strokeDasharray="3 3" strokeWidth={2} label={compact ? undefined : { value: 'Today', position: 'top', ...CHART_TICK, fill: '#B91C1C', fontWeight: 600 }} />
                    </ComposedChart>
                  </ResponsiveContainer>
                  </div>
                  )}
                  {(historyEndsBeforeToday || (compact && lowestCredit)) && (
                    <p className="text-meta text-ink-muted mt-2 mb-0">
                      {compact && lowestCredit && (
                        <span data-testid="forecast-credit-note">
                          {chart.creditDays.length === 1
                            ? `The dot below $0 is a credit day (${formatRecordedUsd(lowestCredit.value)}). `
                            : `The dots below $0 are credit days (lowest ${formatRecordedUsd(lowestCredit.value)}). `}
                        </span>
                      )}
                      {historyEndsBeforeToday && (
                        <span data-testid="forecast-history-end">
                          Actual spend through {lastFinishedLabel}, the last day AWS Cost Explorer has finished. Later days are predicted. Next 30 days counts from today ({todayLabel}).
                        </span>
                      )}
                    </p>
                  )}
                </CardContent>
              </Card>
            </div>

            {/* Driver panel */}
            {isDemoMode && (
              <div className="w-full lg:w-64 shrink-0 bg-white border border-slate-100 rounded-xl p-5">
                <p className="text-label font-medium text-slate-900 mb-3">What&apos;s driving this forecast</p>
                {[
                  { name: 'Compute (EC2)', pct: 62, amount: '$121/mo', color: '#534AB7' },
                  { name: 'Storage (S3)',  pct: 18, amount: '$35/mo',  color: '#1D9E75' },
                  { name: 'Database (RDS)', pct: 12, amount: '$23/mo', color: '#7F77DD' },
                  { name: 'Network',       pct: 8,  amount: '$16/mo',  color: '#BA7517' },
                ].map((d) => (
                  <div key={d.name} className="mb-3.5">
                    <div className="flex justify-between items-baseline mb-1">
                      <span className="text-meta text-slate-700">{d.name}</span>
                      <div className="text-right">
                        <span className="text-label font-medium text-slate-900 tabular-nums">{d.pct}%</span>
                        <span className="text-meta text-ink-muted ml-1 tabular-nums">{d.amount}</span>
                      </div>
                    </div>
                    <div className="h-1 bg-slate-100 rounded-full">
                      <div className="h-full rounded-full" style={{ width: `${d.pct}%`, background: d.color }} />
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Risks & Recommendations: only from evidence in the finished history (credit days, spike days); the
              Forecast has no cost-findings source, so with none it says so instead of filling the card. */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-5 mb-6">
            <Card>
              <CardHeader>
                <CardTitle className="flex items-center gap-2 text-ui"><AlertTriangle className="w-5 h-5 text-ink-warning" />Potential Risks</CardTitle>
              </CardHeader>
              <CardContent>
                {forecast.aiRisks.length === 0 ? (
                  <p className="text-meta text-ink-muted leading-relaxed m-0" data-testid="forecast-risks-empty">
                    No finished day ended below $0 or was more than twice the daily average. Resources and cost findings are not part of this forecast.
                  </p>
                ) : (
                  <ul className="list-none p-0 m-0" data-testid="forecast-risks">
                    {forecast.aiRisks.map((risk, i, arr) => (
                      <li key={i} className={`flex items-start gap-2 py-2 ${i < arr.length - 1 ? 'border-b border-slate-50' : ''}`}>
                        <span className="w-2 h-2 rounded-full shrink-0 mt-1 bg-[#EF9F27]" />
                        <span className="text-meta text-ink-muted leading-relaxed">{stripMarkdown(risk)}</span>
                      </li>
                    ))}
                  </ul>
                )}
              </CardContent>
            </Card>
            <Card>
              <CardHeader>
                <CardTitle className="flex items-center gap-2 text-ui"><Lightbulb className="w-5 h-5 text-blue-600" />Recommendations</CardTitle>
              </CardHeader>
              <CardContent>
                {forecast.aiRecommendations.length === 0 ? (
                  <p className="text-meta text-ink-muted leading-relaxed m-0" data-testid="forecast-recommendations-empty">
                    Nothing to review from the finished history. Cost findings are not part of this forecast.
                  </p>
                ) : (
                  <ul className="flex flex-col gap-3 list-none p-0 m-0" data-testid="forecast-recommendations">
                    {forecast.aiRecommendations.map((rec, index) => (
                      <li key={index} className="flex items-start gap-3 p-3 bg-blue-50 border border-blue-100 rounded-lg">
                        <ChevronRight className="w-4 h-4 text-blue-600 shrink-0 mt-0.5" />
                        <span className="text-ui text-slate-700 leading-relaxed">{stripMarkdown(rec)}</span>
                      </li>
                    ))}
                  </ul>
                )}
              </CardContent>
            </Card>
          </div>

          {/* Alerts: not built (no create, threshold or delivery path, forecast/stage-a.md §10). A status, not a control. */}
          <section className="bg-[#FAFAFB] border border-gray-200 rounded-xl p-4 sm:px-5 flex gap-3 sm:gap-4 items-start sm:items-center justify-between" data-testid="forecast-alerts-coming-soon" aria-label="Forecast-based budget alerts: coming soon">
            <div className="flex gap-3 items-start sm:items-center min-w-0">
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#534AB7" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="shrink-0 mt-0.5 sm:mt-0">
                <path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9" />
                <path d="M13.73 21a2 2 0 0 1-3.46 0" />
              </svg>
              <div>
                <p className="text-ui sm:text-meta font-medium text-slate-700 m-0">
                  Forecast-based budget alerts
                  <span className="sm:hidden ml-1.5 whitespace-nowrap text-label font-semibold uppercase tracking-[0.08em] text-ink-muted">Coming soon</span>
                </p>
                <p className="text-meta text-ink-muted mt-0.5 m-0">Get notified before spend passes your forecast. Not available yet.</p>
              </div>
            </div>
            <span className="hidden sm:inline text-label font-semibold uppercase tracking-[0.08em] text-ink-muted shrink-0">Coming soon</span>
          </section>
        </>
      )}

      {activeTab === 'scenarios' && (
        <>
          <Card className="mb-6">
            <CardHeader>
              <CardTitle className="text-ui">What-If Scenarios</CardTitle>
              <CardDescription className="text-meta font-medium">Explore how different scenarios would impact your AWS costs</CardDescription>
            </CardHeader>
            <CardContent>
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
                {[
                  {
                    type: 'traffic_2x' as ScenarioType,
                    params: () => ({ trafficMultiplier: customParams.trafficMultiplier }),
                    icon: <TrendingUp className="w-5 h-5 text-blue-600 group-hover:scale-110 transition-transform" />,
                    title: 'Traffic Increase', desc: 'What if traffic increases?',
                    borderHover: 'hover:border-blue-400 hover:bg-blue-50',
                    input: <div className="flex items-center gap-2"><Input type="number" value={customParams.trafficMultiplier} onChange={e => setCustomParams({ ...customParams, trafficMultiplier: Number(e.target.value) })} onClick={e => e.stopPropagation()} className="w-16 h-8 text-ui" min={1} max={10} /><span className="text-ui text-ink-muted">x multiplier</span></div>,
                  },
                  {
                    type: 'traffic_half' as ScenarioType, params: () => ({}),
                    icon: <TrendingDown className="w-5 h-5 text-ink-warning group-hover:scale-110 transition-transform" />,
                    title: 'Traffic Decrease', desc: 'What if traffic drops 50%?',
                    borderHover: 'hover:border-amber-400 hover:bg-amber-50',
                    input: <span className="text-meta text-ink-muted">Simulates reduced usage</span>,
                  },
                  {
                    type: 'new_service' as ScenarioType, params: () => ({ newServiceCost: customParams.newServiceCost }),
                    icon: <Zap className="w-5 h-5 text-purple-600 group-hover:scale-110 transition-transform" />,
                    title: 'New Service', desc: 'Add a new service',
                    borderHover: 'hover:border-purple-400 hover:bg-purple-50',
                    input: <div className="flex items-center gap-2"><span className="text-ui text-ink-muted">$</span><Input type="number" value={customParams.newServiceCost} onChange={e => setCustomParams({ ...customParams, newServiceCost: Number(e.target.value) })} onClick={e => e.stopPropagation()} className="w-20 h-8 text-ui" min={100} step={100} /><span className="text-ui text-ink-muted">/mo</span></div>,
                  },
                  {
                    type: 'optimization' as ScenarioType, params: () => ({ optimizationSavings: customParams.optimizationSavings }),
                    icon: <DollarSign className="w-5 h-5 text-ink-success group-hover:scale-110 transition-transform" />,
                    title: 'Optimization', desc: 'Apply cost savings',
                    borderHover: 'hover:border-green-400 hover:bg-green-50',
                    input: <div className="flex items-center gap-2"><span className="text-ui text-ink-muted">-$</span><Input type="number" value={customParams.optimizationSavings} onChange={e => setCustomParams({ ...customParams, optimizationSavings: Number(e.target.value) })} onClick={e => e.stopPropagation()} className="w-20 h-8 text-ui" min={100} step={100} /><span className="text-ui text-ink-muted">/mo</span></div>,
                  },
                ].map(({ type, params, icon, title, desc, borderHover, input }) => (
                  <div key={type} onClick={() => generateScenario(type, params())} className={`p-4 border-2 border-dashed border-gray-200 rounded-lg transition-all cursor-pointer group ${borderHover}`}>
                    <div className="flex items-center gap-2 mb-2">{icon}<span className="font-semibold text-gray-900 text-ui">{title}</span></div>
                    <p className="text-ui text-gray-600 mb-3">{desc}</p>
                    {input}
                  </div>
                ))}
              </div>
            </CardContent>
          </Card>

          {selectedScenario && (
            <Card className="mb-6 border-2 border-violet-200 bg-slate-50">
              <CardHeader>
                <div className="flex items-center justify-between">
                  <div>
                    <CardTitle className="flex items-center gap-2 text-ui"><Brain className="w-5 h-5 text-purple-600" />{selectedScenario.name}</CardTitle>
                    <CardDescription className="text-meta font-medium">{selectedScenario.description}</CardDescription>
                  </div>
                  <Button variant="ghost" size="sm" onClick={() => setSelectedScenario(null)}>Clear</Button>
                </div>
              </CardHeader>
              <CardContent>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-5 mb-5">
                  {[
                    { label: 'Baseline (30-day)', value: formatProjectedUsd(selectedScenario.baselineCost), cls: 'bg-white border border-slate-200' },
                    { label: 'Scenario (30-day)', value: formatProjectedUsd(selectedScenario.scenarioCost), cls: 'bg-white border border-slate-200' },
                    {
                      label: 'Impact',
                      value: formatSignedUsd(selectedScenario.costDelta),
                      sub: formatPercent(selectedScenario.costDeltaPercent),
                      cls: selectedScenario.costDelta > 0 ? 'bg-red-50 border border-red-200' : 'bg-green-50 border border-green-200',
                      valueColor: selectedScenario.costDelta > 0 ? 'text-ink-danger' : 'text-ink-success',
                    },
                  ].map(({ label, value, sub, cls, valueColor }) => (
                    <div key={label} className={`text-center p-4 rounded-lg ${cls}`}>
                      <p className="text-meta text-ink-muted mb-1">{label}</p>
                      <p className={`text-section tabular-nums m-0 ${valueColor || 'text-slate-900'}`}>{value}</p>
                      {sub && <p className={`text-meta tabular-nums m-0 ${valueColor || 'text-ink-muted'}`}>{sub}</p>}
                    </div>
                  ))}
                </div>
                <div className="p-4 bg-white rounded-lg border border-slate-200 mb-4">
                  <div className="flex items-start gap-3">
                    <Info className="w-5 h-5 text-blue-600 shrink-0 mt-0.5" />
                    <div>
                      <p className="font-semibold text-slate-900 mb-1 text-ui">AI Analysis</p>
                      <p className="text-ui text-ink-muted leading-relaxed m-0">{selectedScenario.aiAnalysis}</p>
                    </div>
                  </div>
                </div>
                <div className="p-4 bg-white rounded-lg border border-slate-200">
                  <p className="font-semibold text-slate-900 mb-3 text-ui">Recommendations</p>
                  <ul className="flex flex-col gap-2 list-none p-0 m-0">
                    {selectedScenario.aiRecommendations.map((rec, index) => (
                      <li key={index} className="flex items-start gap-2">
                        <ChevronRight className="w-4 h-4 text-violet-600 shrink-0 mt-0.5" />
                        <span className="text-ui text-ink-muted leading-relaxed">{stripMarkdown(rec)}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              </CardContent>
            </Card>
          )}

          {scenarios.length > 0 && (
            <Card>
              <CardHeader>
                <CardTitle className="text-ui">Generated Scenarios</CardTitle>
                <CardDescription className="text-meta font-medium">Compare different scenarios side by side</CardDescription>
              </CardHeader>
              <CardContent>
                <div className="overflow-x-auto">
                  <table className="w-full">
                    <thead>
                      <tr className="border-b">
                        {['Scenario', 'Baseline', 'Scenario Cost', 'Impact', 'Change'].map((h, i) => (
                          <th key={h} className={`py-3 px-4 text-label font-semibold text-ink-muted uppercase tracking-wider ${i === 0 ? 'text-left' : 'text-right'}`}>{h}</th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {scenarios.map((scenario) => (
                        <tr key={scenario.id} className={`border-b border-slate-50 cursor-pointer transition-colors ${selectedScenario?.id === scenario.id ? 'bg-violet-50' : 'hover:bg-slate-50'}`} onClick={() => setSelectedScenario(scenario)}>
                          <td className="py-3 px-4 text-ui font-semibold text-slate-900">{scenario.name}</td>
                          <td className="py-3 px-4 text-ui text-ink-muted text-right tabular-nums">{formatProjectedUsd(scenario.baselineCost)}</td>
                          <td className="py-3 px-4 text-ui font-semibold text-slate-900 text-right tabular-nums">{formatProjectedUsd(scenario.scenarioCost)}</td>
                          <td className={`py-3 px-4 text-ui font-semibold text-right tabular-nums ${scenario.costDelta > 0 ? 'text-ink-danger' : 'text-ink-success'}`}>{formatSignedUsd(scenario.costDelta)}</td>
                          <td className={`py-3 px-4 text-ui text-right tabular-nums ${scenario.costDelta > 0 ? 'text-ink-danger' : 'text-ink-success'}`}>{formatPercent(scenario.costDeltaPercent)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </CardContent>
            </Card>
          )}
        </>
      )}
    </div>
  );
}
