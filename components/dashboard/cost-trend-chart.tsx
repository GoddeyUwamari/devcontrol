'use client';

import { useId, useState, useSyncExternalStore } from 'react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { CHART_TICK } from '@/lib/chart-theme';
import { formatUsdCents } from '@/lib/utils';
import { Skeleton } from '@/components/ui/skeleton';
import { Button } from '@/components/ui/button';
import { Download, Info } from 'lucide-react';
import { Tooltip as HoverTip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip';
import { DASHBOARD_ICON_STROKE } from './icon-stroke';
import {
  BarChart,
  Bar,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  Legend,
  ResponsiveContainer,
  ReferenceLine,
  ReferenceArea,
} from 'recharts';
import { anyPointNotUsd, COST_CURRENCY_NOT_SHOWN_TEXT, isNotReportedYet, isStillUpdating, NO_CHARGES_NOTE, NOT_REPORTED_LEGEND, NOT_REPORTED_TOOLTIP, STILL_UPDATING_LEGEND, stillUpdatingTooltip, todaySoFarTooltip, todayUpdatingTooltip, type CostReportState } from '@/lib/cost-trend-basis';
import { isUtcToday, sevenDayPoints, TODAY_LABEL, trendDateLabel, xAxisInterval } from './cost-trend-window';
import { KEEP_CLEAR_OF_FLOATING } from '@/lib/floating-keep-clear';

/** Fill opacity of a period AWS Cost Explorer is still updating: the same colors, lighter. */
export const UPDATING_BAR_OPACITY = 0.45;

/**
 * The hatch of a period AWS Cost Explorer has not reported yet, from the
 * --app-chart-placeholder-* tokens (globals.css, light and dark). The same hatch
 * draws the placeholder column and its legend swatch.
 */
/** The narrowest band (px) one-line "Nov 10" fits with a gap; below it the 7-day dates take two lines. */
const DATE_LABEL_MIN_BAND = 46;

/** byServiceDisplay's own name for everything outside the top 7 (backend attachServiceDisplayBreakdown). */
const OTHER_SERVICE_KEY = 'Other';

const PLACEHOLDER_SWATCH_BACKGROUND =
  'repeating-linear-gradient(135deg, var(--app-chart-placeholder-hatch) 0 1.5px, var(--app-chart-placeholder-fill) 1.5px 4px)';

interface CostServiceAmount {
  service: string;
  amount: number;
  color: string;
}

interface CostDataPoint {
  date: string;
  compute: number;
  storage: number;
  database: number;
  network: number;
  other: number;
  total: number;
  forecast?: boolean;
  // Top-N-by-spend services + "Other", with normalized names and stable colors
  // (see backend aws-cost.service.ts attachServiceDisplayBreakdown). Optional so
  // cached/rolling-deploy responses written before this field existed still render
  // via the category fallback below instead of breaking.
  byServiceDisplay?: CostServiceAmount[];
  /**
   * The period's real net from the backend (unclamped Σ byService, PR B1; may be negative).
   * The tooltip Total, the "so far" amounts and the spike average read only this, never
   * `total` or the $0-floored segments. null/absent (an older backend): the net is unknown.
   */
  netTotal?: number | null;
  /** Cost Explorer line items in the period. */
  lineItems?: number;
  /** The backend's report state: not_reported is a gap (never $0), updating is drawn lighter. */
  reportState?: CostReportState;
  /** Present only when the period's amounts are not all in USD (FD-7): the chart then shows the message, no amount. */
  currencyNotUsd?: true;
  /** Kept for a backend that predates reportState (with lineItems 0: not reported yet). */
  provisional?: boolean;
}

interface CostTrendChartProps {
  data: CostDataPoint[];
  isLoading?: boolean;
  /** When set, shown instead of the chart (e.g. a failed or empty trend), keeping the range controls. */
  unavailableMessage?: string | null;
  dateRange?: '7d' | '30d' | '90d' | '6mo' | '1yr';
  onDateRangeChange?: (range: '7d' | '30d' | '90d' | '6mo' | '1yr') => void;
  onExport?: () => void;
  /** The clock for the 7-day view (the 7 UTC days ending today) and for which bar is today. Defaults to now. */
  now?: Date;
  /**
   * The display names the backend folded into "Other" for this range (GET /costs/trend
   * `otherServices`, PR B2): listed when the legend's "Other" is hovered or focused.
   */
  otherServices?: readonly string[];
}

/** The chart's header (PR A). */
export const COST_TREND_TITLE = 'AWS cost trend';
export const COST_TREND_SUBTITLE_DAILY = 'Daily cost by service (top 7 + Other)';
export const COST_TREND_SUBTITLE_MONTHLY = 'Monthly cost by service (top 7 + Other)';
export const COST_TREND_SUBTITLE_CATEGORY_DAILY = 'Daily cost by service category';
export const COST_TREND_SUBTITLE_CATEGORY_MONTHLY = 'Monthly cost by service category';
export const COST_TREND_CLAMP_NOTE_DAILY = 'After credits and refunds. Negative per-service daily amounts are shown as $0.';
export const COST_TREND_CLAMP_NOTE_MONTHLY = 'After credits and refunds. Negative per-service monthly amounts are shown as $0.';
/** The phone view (one daily total per bar, max(0, net)). */
export const PHONE_TOTAL_NOTE_DAILY = 'Daily total · days below $0 show as $0';
export const PHONE_TOTAL_NOTE_MONTHLY = 'Monthly total · months below $0 show as $0';
/** The "Not reported yet" legend entry's tooltip. */
export const NOT_REPORTED_INFO = 'Not reported by AWS Cost Explorer yet. No data, not $0.';
/** Today, not reported yet (launch fix 11): its stub's tooltip. */
export const TODAY_NOT_REPORTED_STUB_TOOLTIP = "Today's costs aren't reported by AWS Cost Explorer yet. No data, not $0.";
/**
 * Today, not reported yet (launch fix 11): a short hatched stub of fixed height (px) at the foot of
 * the plot, never a full-height column (which read as the week's biggest spend). It is drawn over the
 * plot area, so it never enters the y-axis scale.
 */
export const TODAY_STUB_HEIGHT = 10;
export const TODAY_STUB_HEIGHT_PHONE = 8;

/** The stub's box in a plot band: the bar's width (10% category gap each side), `stubHeight` tall, on the band's floor. */
export function todayStubRect(band: { x: number; y: number; width: number; height: number }, stubHeight: number) {
  const inset = band.width * 0.1;
  const h = Math.min(stubHeight, band.height);
  return { x: band.x + inset, y: band.y + band.height - h, width: band.width - 2 * inset, height: h };
}

/** The range toggle, top right on the title's row. */
export const COST_TREND_RANGE_OPTIONS = [
  { value: '7d', label: '7D' },
  { value: '30d', label: '30D' },
  { value: '90d', label: '90D' },
  { value: '6mo', label: '6M' },
  { value: '1yr', label: '1Y' },
] as const;

/** The phone layout (below Tailwind's sm, 640px). Desktop until matchMedia says otherwise (and on the server). */
const PHONE_QUERY = '(max-width: 639.98px)';
function subscribePhone(onChange: () => void) {
  if (typeof window === 'undefined' || !window.matchMedia) return () => {};
  const mql = window.matchMedia(PHONE_QUERY);
  mql.addEventListener('change', onChange);
  return () => mql.removeEventListener('change', onChange);
}
const isPhoneNow = () => typeof window !== 'undefined' && !!window.matchMedia && window.matchMedia(PHONE_QUERY).matches;
function useIsPhone() {
  return useSyncExternalStore(subscribePhone, isPhoneNow, () => false);
}

/**
 * The phone view's bar for a period: max(0, net), from the backend's netTotal. null when the
 * period has no amount to draw: not reported yet (a hatched placeholder, never $0) or no net sent
 * (an older backend; never the $0-floored category total).
 */
export function phoneDailyTotal(point: { netTotal?: unknown; reportState?: CostReportState | (string & {}); provisional?: boolean; lineItems?: number }): number | null {
  if (isNotReportedYet(point)) return null;
  const net = pointNet(point);
  return net === null ? null : Math.max(0, net);
}

/**
 * The tooltip's explanation when the Total (the period's net) differs from the segments shown
 * (N-3): a credit clamped at $0 in a segment, or a series hidden from the legend. null when they
 * agree to the cent, or when the net is unknown. The Total itself is never a sum of segments.
 */
export function netDifferenceNotes(
  row: Record<string, unknown>,
  series: ReadonlyArray<{ key: string }>,
  hidden: ReadonlySet<string>,
  unit: 'day' | 'month',
): string[] {
  const net = pointNet(row as { netTotal?: unknown });
  if (net === null) return [];
  const amount = (key: string) => {
    const v = Number(row[key]);
    return Number.isFinite(v) ? v : 0;
  };
  const all = series.reduce((sum, s) => sum + amount(s.key), 0);
  const visible = series.filter((s) => !hidden.has(s.key)).reduce((sum, s) => sum + amount(s.key), 0);
  if (Math.abs(net - visible) < 0.005) return [];
  const notes: string[] = [];
  if (Math.abs(net - all) >= 0.005) notes.push(`Net after credits for the ${unit}`);
  if (Math.abs(all - visible) >= 0.005) notes.push('Includes services hidden in the legend');
  return notes;
}

/** A point's real net (the backend's netTotal), or null when the backend did not send one. */
function pointNet(point: { netTotal?: unknown } | undefined): number | null {
  const net = point?.netTotal;
  return typeof net === 'number' && Number.isFinite(net) ? net : null;
}

/**
 * The net as money ("-$1.20" for a credit day), or "—" when it is unknown: never the clamped total.
 * A net that rounds to $0.00 at the formatter's cent rounding (|net| < $0.005, -0 included) is the
 * zero case, never "-$0.00". Every other net goes to the formatter unchanged, so it keeps its exact
 * rounding (-0.005 is "-$0.01"); pre-rounding with Math.round(net * 100) would shift some half-cent
 * amounts by a cent through float error.
 */
function formatNet(point: { netTotal?: unknown } | undefined): string {
  const net = pointNet(point);
  if (net === null) return '—';
  return formatUsdCents(Math.abs(net) < 0.005 ? 0 : net);
}

export function CostTrendChart({
  data,
  isLoading,
  unavailableMessage = null,
  dateRange = '90d',
  onDateRangeChange,
  onExport,
  now,
  otherServices = [],
}: CostTrendChartProps) {
  const [hiddenSeries, setHiddenSeries] = useState<Set<string>>(new Set());
  const isPhone = useIsPhone();
  // The chart's measured width (0 until ResponsiveContainer reports it).
  const [chartWidth, setChartWidth] = useState(0);
  // One hatch pattern per chart instance; useId's colons are not safe in url(#…).
  const hatchId = `cost-trend-hatch-${useId().replace(/[^a-zA-Z0-9_-]/g, '')}`;

  if (isLoading) {
    return (
      <Card>
        <CardHeader>
          <div className="flex items-center justify-between">
            <div>
              <Skeleton className="h-6 w-64" />
              <Skeleton className="h-4 w-48 mt-2" />
            </div>
            <Skeleton className="h-9 w-32" />
          </div>
        </CardHeader>
        <CardContent>
          <Skeleton className="h-[300px] w-full" />
        </CardContent>
      </Card>
    );
  }

  const formatCurrency = (value: number) => {
    if (value >= 1000) {
      return `$${(value / 1000).toFixed(1)}K`;
    }
    // Cents below $10, so a sub-dollar axis never reads as all "$0".
    if (value !== 0 && Math.abs(value) < 10) {
      return `$${value.toFixed(2)}`;
    }
    return `$${value.toFixed(0)}`;
  };

  const monthly = dateRange === '6mo' || dateRange === '1yr';
  // Dates on every view ("Nov 10"), months on the monthly ones (round 2).
  const formatDate = (dateStr: string) => (typeof dateStr === 'string' ? trendDateLabel(dateStr, monthly) : String(dateStr));
  const clock = now ?? new Date();
  // Today's daily point (UTC): never drawn or described as a finished day (today-bar T2/T3/TB-D2).
  const isToday = (date: unknown) => !monthly && typeof date === 'string' && isUtcToday(date, clock);
  // The 7-day view labels its last bar "Today" (T1); the 30/90-day axes keep their dates.
  const tickLabel = (dateStr: string) => (dateRange === '7d' && isToday(dateStr) ? TODAY_LABEL : formatDate(dateStr));

  const CustomTooltip = ({ active, payload, label }: any) => {
    if (active && payload && payload.length && isToday(payload[0]?.payload?.date)) {
      // Today, one line: still updating, not reported yet, or (a final $0 from the backend) "so far".
      const point = payload[0].payload;
      const soFar = formatNet(point);
      if (isNotReportedYet(point)) {
        // The stub's own words (launch fix 11).
        return (
          <div className="bg-white border border-gray-200 rounded-lg shadow-lg p-4 max-w-[15rem]" data-testid="cost-trend-today-tooltip">
            <p className="text-ui text-ink m-0">{TODAY_NOT_REPORTED_STUB_TOOLTIP}</p>
          </div>
        );
      }
      const text = isStillUpdating(point) ? todayUpdatingTooltip(soFar) : todaySoFarTooltip(soFar);
      const rest = text.slice(TODAY_LABEL.length);
      return (
        <div className="bg-white border border-gray-200 rounded-lg shadow-lg p-4 max-w-[15rem]" data-testid="cost-trend-today-tooltip">
          <p className="text-ui text-ink m-0"><span className="font-semibold">{TODAY_LABEL}</span>{rest}</p>
        </div>
      );
    }
    if (active && payload && payload.length && isNotReportedYet(payload[0]?.payload ?? {})) {
      // A period Cost Explorer has not reported yet has no amounts to list (never $0).
      return (
        <div className="bg-white border border-gray-200 rounded-lg shadow-lg p-4 max-w-[15rem]">
          <p className="text-ui font-semibold text-ink mb-1">{formatDate(label)}</p>
          <p className="text-meta text-ink-muted m-0">{NOT_REPORTED_TOOLTIP}</p>
        </div>
      );
    }
    if (active && payload && payload.length && isStillUpdating(payload[0]?.payload ?? {})) {
      // The amount so far, once: Cost Explorer may still add charges to this period.
      const soFar = formatNet(payload[0]?.payload);
      return (
        <div className="bg-white border border-gray-200 rounded-lg shadow-lg p-4 max-w-[15rem]">
          <p className="text-ui font-semibold text-ink mb-1">{formatDate(label)}</p>
          <p className="text-meta text-ink-muted m-0">{stillUpdatingTooltip(soFar)}</p>
        </div>
      );
    }
    if (active && payload && payload.length) {
      const isForecast = payload[0]?.payload?.forecast;
      const row = payload[0]?.payload ?? {};
      // N-3: the Total is the period's net; when the bars shown add up to something else, say why.
      const notes = isPhone ? [] : netDifferenceNotes(row, series, hiddenSeries, monthly ? 'month' : 'day');
      return (
        <div className="bg-white border border-gray-200 rounded-lg shadow-lg p-4 max-w-[15rem]" data-testid="cost-trend-tooltip">
          <p className="text-ui font-semibold text-ink mb-2">
            {formatDate(label)}
            {isForecast && <span className="text-meta text-ink-muted ml-2">(Forecast)</span>}
          </p>
          <div className="space-y-1.5">
            {payload
              .filter((entry: any) => !isPhone && !hiddenSeries.has(entry.dataKey))
              .map((entry: any) => (
                <div key={entry.name} className="flex items-center justify-between gap-4 text-ui">
                  <div className="flex items-center gap-2">
                    <div
                      className="w-3 h-3 rounded-[2px]"
                      style={{ backgroundColor: entry.color }}
                    />
                    <span className="capitalize text-gray-600">{entry.name}:</span>
                  </div>
                  <span className="font-semibold text-gray-900">
                    ${entry.value.toFixed(2)}
                  </span>
                </div>
              ))}
          </div>
          <div className="mt-2 pt-2 border-t border-gray-100">
            <div className="flex items-center justify-between text-ui">
              <span className="font-medium text-gray-700">Total:</span>
              <span className="font-semibold text-gray-900" data-testid="cost-trend-tooltip-total">
                {formatNet(payload[0]?.payload)}
              </span>
            </div>
            {notes.map((note) => (
              <p key={note} className="text-meta text-ink-muted m-0 mt-1" data-testid="cost-trend-tooltip-net-note">{note}</p>
            ))}
          </div>
        </div>
      );
    }
    return null;
  };

  const toggleSeries = (dataKey: string) => {
    const newHidden = new Set(hiddenSeries);
    if (newHidden.has(dataKey)) {
      newHidden.delete(dataKey);
    } else {
      newHidden.add(dataKey);
    }
    setHiddenSeries(newHidden);
  };

  const dateRangeOptions = COST_TREND_RANGE_OPTIONS;

  const categorySeries = [
    { key: 'compute', name: 'Compute', color: '#3b82f6' },
    { key: 'storage', name: 'Storage', color: '#10b981' },
    { key: 'database', name: 'Database', color: '#8b5cf6' },
    { key: 'network', name: 'Network', color: '#f59e0b' },
    { key: 'other', name: 'Other', color: '#6b7280' },
  ];

  // Per-service breakdown (byServiceDisplay) takes priority when present; falls back
  // to the fixed 5-category view for cache entries / rolling-deploy responses written
  // before that field existed, or a range with no service breakdown at all. Both are
  // the same stacked bars, so a period Cost Explorer has not reported yet is a gap
  // (zero-height bars), never a line drawn down to $0 (review L-7).
  // The 7-day view: the 7 UTC days ending today, today's bar last (today-bar T1).
  const shown = dateRange === '7d' ? sevenDayPoints(data, now ?? new Date()) : data;

  // Currency truth (FD-7): one shown period that is not all in USD, and nothing is drawn.
  const blockedMessage = unavailableMessage ?? (anyPointNotUsd(shown) ? COST_CURRENCY_NOT_SHOWN_TEXT : null);

  const hasServiceBreakdown = shown.some((d) => d.byServiceDisplay && d.byServiceDisplay.length > 0);

  // Stable service order + color, built from first-seen order across all points —
  // the backend already guarantees a consistent top-N+Other set across the whole
  // range, so this just preserves that order rather than re-deriving it.
  const serviceSeries: { key: string; name: string; color: string }[] = [];
  if (hasServiceBreakdown) {
    const seen = new Set<string>();
    for (const point of shown) {
      for (const item of point.byServiceDisplay || []) {
        if (!seen.has(item.service)) {
          seen.add(item.service);
          serviceSeries.push({ key: item.service, name: item.service, color: item.color });
        }
      }
    }
  }

  // The phone view draws one bar per period, the period's total (phoneDailyTotal), never the segments.
  const PHONE_TOTAL_KEY = '__phoneTotal';
  // The totals bar reuses the first category's fill (a bar fill, not text: typography-strict's Compute entry).
  const series = isPhone
    ? [{ ...categorySeries[0], key: PHONE_TOTAL_KEY, name: 'Total' }]
    : hasServiceBreakdown ? serviceSeries : categorySeries;

  // Recharts needs flat { date, [seriesKey]: amount } rows; byServiceDisplay arrives
  // as a per-point array, so reshape it into that flat form for the stacked bar chart.
  // The category view reads the point's own category fields.
  const chartData = shown.map((point) => {
    const row: Record<string, string | number | boolean | undefined> = {
      date: point.date,
      forecast: point.forecast,
      total: point.total,
      netTotal: point.netTotal ?? undefined,
      lineItems: point.lineItems,
      reportState: point.reportState,
      provisional: point.provisional,
      // Today: drawn lighter whatever its state (TB-D2), like a day still updating.
      __today: isToday(point.date),
    };
    if (isPhone) {
      row[PHONE_TOTAL_KEY] = phoneDailyTotal(point) ?? 0;
    } else if (hasServiceBreakdown) {
      for (const s of serviceSeries) row[s.key] = 0;
      for (const item of point.byServiceDisplay || []) {
        row[item.service] = item.amount;
      }
    } else {
      for (const s of categorySeries) row[s.key] = point[s.key as 'compute' | 'storage' | 'database' | 'network' | 'other'];
    }
    // Topmost visible, non-zero series for this day — the only segment that
    // gets rounded top corners, so the stack reads as one column with a
    // rounded cap rather than every segment having its own pill shape.
    for (let i = series.length - 1; i >= 0; i--) {
      const s = series[i];
      if (!hiddenSeries.has(s.key) && Number(row[s.key]) > 0) {
        row.__topKey = s.key;
        break;
      }
    }
    return row;
  });

  // A period Cost Explorer is still updating: the same color, lighter.
  // Today is never a finished day (TB-D2): lighter too, whatever its state.
  const drawnLighter = (row: Record<string, unknown> | undefined) => isStillUpdating(row ?? {}) || row?.__today === true;
  // The series amounts as drawn (byServiceDisplay or the categories), not the floored `total` (today-bar review L-1).
  const rowHasAmount = (row: Record<string, unknown>) => series.some((s) => Number(row[s.key]) > 0);

  // Custom Bar shape: square on every side except the top-left/top-right corners
  // of the topmost non-zero segment in each stack, and no stroke — so stacked
  // segments touch with no gap/seam between them, matching a single rounded column.
  const StackedBarSegment = (props: any) => {
    const { x, y, width, height, fill, payload, dataKey } = props;
    const fillOpacity = drawnLighter(payload) ? UPDATING_BAR_OPACITY : undefined;
    if (!(height > 0) || !(width > 0)) {
      // Recharts' shape prop requires a ReactElement, not null, even for a
      // zero-amount day — render nothing visible instead of skipping output.
      return <rect x={x} y={y} width={0} height={0} fill="none" />;
    }

    if (payload.__topKey !== dataKey) {
      return <rect x={x} y={y} width={width} height={height} fill={fill} fillOpacity={fillOpacity} />;
    }

    const r = Math.min(3, height, width / 2);
    const path = `M ${x},${y + r}
      Q ${x},${y} ${x + r},${y}
      L ${x + width - r},${y}
      Q ${x + width},${y} ${x + width},${y + r}
      L ${x + width},${y + height}
      L ${x},${y + height}
      Z`;
    return <path d={path} fill={fill} fillOpacity={fillOpacity} />;
  };

  // A "spike" must be both proportionally large (1.5x the average day) AND a
  // meaningful dollar amount above average — otherwise cent-level noise on a
  // near-zero-spend account trips the banner.
  const SPIKE_RATIO = 1.5;
  const MIN_SPIKE_DELTA = 20; // dollars above average required to flag
  // Periods Cost Explorer has not reported yet are not $0 days, and a period it
  // is still updating is a partial amount: both are left out of the average,
  // and so is today, never a finished day.
  const reported = shown.filter((d) => !isNotReportedYet(d) && !isStillUpdating(d) && !isToday(d.date));
  // The series actually painted lighter (a visible segment with an amount on a lighter day), in
  // stack order: the "Latest days still updating" entry shows only when there is one, and its
  // swatch is those segments drawn the same way (an updating day at $0.00 paints nothing).
  const lighterSeries = series.filter(
    (s) => !hiddenSeries.has(s.key) && chartData.some((row) => drawnLighter(row) && Number(row[s.key]) > 0),
  );
  const hasUpdating = lighterSeries.length > 0;
  // The average and each day are the real nets (netTotal), never the $0-floored `total`. A reported
  // day without a net (an older backend) leaves the average unknown: no spike warning rather than one
  // computed from clamped amounts.
  const reportedNets = reported.map((d) => pointNet(d)).filter((n): n is number => n !== null);
  const netsKnown = reportedNets.length === reported.length;
  const avgTotal = netsKnown && reportedNets.length > 0 ? reportedNets.reduce((sum, n) => sum + n, 0) / reportedNets.length : 0;
  const hasSpike = netsKnown && reportedNets.some((n) => n > avgTotal * SPIKE_RATIO && n - avgTotal > MIN_SPIKE_DELTA);
  // Hidden series still count: hiding one must not take the legend (and its toggles) away.
  const hasAmount = chartData.some(rowHasAmount);
  // The y-axis labels: dollars, or none at all when no drawn day has an amount (the fixed
  // [0, 1] scale only draws the hatched columns; founder screenshot review).
  const yTickLabel = hasAmount ? formatCurrency : () => '';
  // Not-reported periods are drawn as a light hatched placeholder (round 2): never a $0 bar. Their
  // legend entry (row 2) explains them; there is no separate footnote line (PR A).
  const notReportedDates = shown.filter((d) => isNotReportedYet(d)).map((d) => d.date);
  // Today, not reported yet: the short stub (launch fix 11); every other not-reported day keeps its full-height placeholder.
  const notReportedToday = notReportedDates.filter((date) => isToday(date));
  const notReportedEarlier = notReportedDates.filter((date) => !isToday(date));
  // Every drawn day a reported $0 (the backend's final, or updating at $0.00): say so, as the
  // chart is otherwise an empty grid. Never with a hatched day or any amount; daily views only;
  // a point without a reportState (an older backend) is not "reported" here.
  const noChargesNote =
    !monthly && shown.length > 0 && !hasAmount && shown.every((d) => d.reportState === 'final' || d.reportState === 'updating')
      ? NO_CHARGES_NOTE
      : null;

  // 7 days on a phone: "Nov 10" (~40 px at 12 px) does not fit a ~35 px band, so
  // each date takes two lines ("Nov" over "10") instead of overlapping or being
  // skipped (round 2). The plot is the chart width less the y-axis (60) and margin (8).
  const twoLineDates = dateRange === '7d' && chartWidth > 0 && (chartWidth - 68) / Math.max(1, shown.length) < DATE_LABEL_MIN_BAND;
  const DateTick = (props: { x?: number; y?: number; payload?: { value: string } }) => {
    const { x = 0, y = 0, payload } = props;
    const label = tickLabel(payload?.value ?? '');
    const [month, day] = label.split(' ');
    return (
      // Size and colour come only from CHART_TICK, like the y-axis and the Forecast label.
      <text {...CHART_TICK} x={x} y={y} textAnchor="middle" className="recharts-text recharts-cartesian-axis-tick-value">
        {twoLineDates && day ? (
          <>
            <tspan x={x} dy="0.71em">{month}</tspan>
            <tspan x={x} dy="1.2em">{day}</tspan>
          </>
        ) : (
          <tspan x={x} dy="0.71em">{label}</tspan>
        )}
      </text>
    );
  };

  // A full-height column, inset to the bar width (recharts' default 10% category gap each side).
  const NotReportedPlaceholder = (props: { x?: number; y?: number; width?: number; height?: number }) => {
    const { x = 0, y = 0, width = 0, height = 0 } = props;
    if (!(width > 0) || !(height > 0)) return <g />;
    const inset = width * 0.1;
    return (
      <rect
        x={x + inset}
        y={y}
        width={width - 2 * inset}
        height={height}
        rx={3}
        fill={`url(#${hatchId})`}
        style={{ stroke: 'var(--app-chart-placeholder-hatch)' }}
        strokeWidth={1}
        data-testid="cost-trend-not-reported-placeholder"
      />
    );
  };

  // Today's stub: the same hatch and outline as the placeholder, a fixed height on the plot's floor.
  const TodayNotReportedStub = (props: { x?: number; y?: number; width?: number; height?: number }) => {
    const { x = 0, y = 0, width = 0, height = 0 } = props;
    if (!(width > 0) || !(height > 0)) return <g />;
    const r = todayStubRect({ x, y, width, height }, isPhone ? TODAY_STUB_HEIGHT_PHONE : TODAY_STUB_HEIGHT);
    return (
      <rect
        x={r.x}
        y={r.y}
        width={r.width}
        height={r.height}
        rx={2}
        fill={`url(#${hatchId})`}
        style={{ stroke: 'var(--app-chart-placeholder-hatch)' }}
        strokeWidth={1}
        data-testid="cost-trend-not-reported-placeholder"
        data-today-stub=""
      >
        <title>{TODAY_NOT_REPORTED_STUB_TOOLTIP}</title>
      </rect>
    );
  };

  return (
    <Card className="transition-shadow hover:shadow-md">
      <CardHeader className="min-w-0">
        {/* The range toggle sits top right, on the title's row, while the title keeps 14rem; otherwise it
            wraps below it, and on a phone the tabs wrap inside their group: never clipped or scrolled away. */}
        <div className="flex flex-wrap items-start justify-between gap-3 min-w-0">
          <div className="min-w-0 flex-1 basis-56">
            <CardTitle className="text-section">{COST_TREND_TITLE}</CardTitle>
            <CardDescription className="mt-1" data-testid="cost-trend-subtitle">
              {/* 6mo and 1yr are MONTHLY Cost Explorer buckets (AWSCostService trendPeriodUtc). */}
              <span className="block">
                {isPhone
                  ? (monthly ? PHONE_TOTAL_NOTE_MONTHLY : PHONE_TOTAL_NOTE_DAILY)
                  : monthly
                    ? (hasServiceBreakdown ? COST_TREND_SUBTITLE_MONTHLY : COST_TREND_SUBTITLE_CATEGORY_MONTHLY)
                    : (hasServiceBreakdown ? COST_TREND_SUBTITLE_DAILY : COST_TREND_SUBTITLE_CATEGORY_DAILY)}
              </span>
              {/* The per-service clamp note describes segments the phone view never draws: desktop only. */}
              {!isPhone && <span className="block">{monthly ? COST_TREND_CLAMP_NOTE_MONTHLY : COST_TREND_CLAMP_NOTE_DAILY}</span>}
            </CardDescription>
          </div>
          <div className="flex flex-wrap items-center gap-2 max-w-full min-w-0 shrink-0">
            {/* Date Range Selector */}
            {onDateRangeChange && (
              <div
                className="flex flex-wrap items-center gap-1 bg-gray-100 rounded-lg p-1 max-w-full min-w-0"
                data-testid="cost-trend-range-tabs"
              >
                {dateRangeOptions.map((option) => (
                  <Button
                    key={option.value}
                    variant="ghost"
                    size="sm"
                    onClick={() => onDateRangeChange(option.value as any)}
                    className={`h-7 px-3 text-label shrink-0 ${
                      dateRange === option.value
                        ? 'bg-white text-gray-900 shadow-sm hover:bg-white'
                        : 'text-ink-muted hover:bg-white/50'
                    }`}
                  >
                    {option.label}
                  </Button>
                ))}
              </div>
            )}
            {/* Export Button */}
            {onExport && (
              <Button variant="outline" size="sm" onClick={onExport} className="shrink-0">
                <Download className="h-4 w-4 mr-2" strokeWidth={DASHBOARD_ICON_STROKE} />
                Export
              </Button>
            )}
          </div>
        </div>
      </CardHeader>
      <CardContent>
        {blockedMessage ? (
          <div className="h-[300px] flex items-center justify-center text-center px-4">
            <p className="text-ui text-ink-muted">{blockedMessage}</p>
          </div>
        ) : (
        <>
        {/* Chart */}
        <ResponsiveContainer width="100%" height={300} onResize={(width) => setChartWidth(width)}>
          {/* accessibilityLayer: the chart takes focus and the arrow keys move the tooltip
              day by day, so a zero-height bar (today at $0 so far) is reachable too (TB-D3). */}
          <BarChart accessibilityLayer data={chartData} margin={{ top: 10, right: dateRange === '7d' ? 8 : 30, left: 0, bottom: 0 }}>
            <defs>
              <pattern id={hatchId} patternUnits="userSpaceOnUse" width={6} height={6} patternTransform="rotate(45)">
                <rect width={6} height={6} style={{ fill: 'var(--app-chart-placeholder-fill)' }} />
                <line x1={0} y1={0} x2={0} y2={6} style={{ stroke: 'var(--app-chart-placeholder-hatch)' }} strokeWidth={2} />
              </pattern>
            </defs>
            {/* No drawn amount: no horizontal gridlines either, as there is no dollar scale (founder review). */}
            <CartesianGrid strokeDasharray="3 3" stroke="#f0f0f0" horizontal={hasAmount} />
            <XAxis
              dataKey="date"
              tickFormatter={tickLabel}
              stroke="#9ca3af"
              tick={DateTick}
              height={twoLineDates ? 44 : 30}
              // 7 days: every date shown, never skipped (round 2); 30/90 days and months may skip.
              interval={xAxisInterval(dateRange)}
            />
            <YAxis
              // Every drawn amount $0 (a stopped account's week of gaps, a $0 week): [0, 0] would
              // collapse the scale and drop the hatched placeholders and the axis ticks with it.
              // allowDataOverflow: recharts reads the domain from the data first, and an all-$0
              // stack gives none; [0, 1] is then the scale as given.
              domain={hasAmount ? [0, 'auto'] : [0, 1]}
              allowDataOverflow={!hasAmount}
              // No dollar scale then (founder review): [0, 1] is only there to draw the hatched
              // columns, and labels would make a full-height gap read as "$1.00/day".
              tickFormatter={yTickLabel}
              stroke="#9ca3af"
              tick={CHART_TICK}
              tickLine={hasAmount}
            />
            {/* The hover cursor: a faint band behind every day alike (recharts' default is a #ccc
                full-height block, which showed through today's lighter bar). */}
            <Tooltip content={<CustomTooltip />} cursor={{ fill: 'var(--app-chart-placeholder-fill)' }} />

            {notReportedEarlier.map((date) => (
              <ReferenceArea key={date} x1={date} x2={date} ifOverflow="hidden" shape={NotReportedPlaceholder} />
            ))}
            {notReportedToday.map((date) => (
              <ReferenceArea key={date} x1={date} x2={date} ifOverflow="hidden" shape={TodayNotReportedStub} />
            ))}

            {/* Forecast separator line */}
            {shown.some(d => d.forecast) && (
              <ReferenceLine
                x={shown.find(d => d.forecast)?.date}
                stroke="#9ca3af"
                strokeDasharray="5 5"
                label={{ value: 'Forecast', position: 'top', ...CHART_TICK }}
              />
            )}

            {series.map((s) => (
              <Bar
                key={s.key}
                dataKey={s.key}
                name={s.name}
                stackId="services"
                fill={s.color}
                shape={StackedBarSegment}
                hide={hiddenSeries.has(s.key)}
              />
            ))}
          </BarChart>
        </ResponsiveContainer>

        {/* The legend (PR A): row 1 names the services, spread across the card's width (wrapping on a
            narrow card); row 2, under a light divider, the report-state entries, each only when a day
            in range is drawn that way. No footnote line: the "Not reported yet" entry explains itself. */}
        {/* The legend and its notes: the floating "Live updates" pill never covers them (round 2). */}
        <div {...{ [KEEP_CLEAR_OF_FLOATING]: '' }}>
        <TooltipProvider delayDuration={150}>
        {/* No drawn day has an amount: no series to name or toggle, so no series legend (founder review).
            The phone view draws one total per day, so it has no series to name either. */}
        {hasAmount && !isPhone && (
        <div className="flex items-center justify-between gap-x-2 gap-y-1 mt-4 flex-wrap" data-testid="cost-trend-series-legend">
          {series.map((s) => {
            const entry = (
              <button
                key={s.key}
                type="button"
                onClick={() => toggleSeries(s.key)}
                aria-pressed={!hiddenSeries.has(s.key)}
                data-testid="cost-trend-legend-item"
                className={`flex items-center gap-1.5 px-1.5 py-1 rounded-md text-label font-medium whitespace-nowrap shrink-0 transition-all ${
                  hiddenSeries.has(s.key)
                    ? 'opacity-40 hover:opacity-60'
                    : 'hover:bg-gray-100'
                }`}
              >
                <div
                  className="w-2.5 h-2.5 rounded-[2px] shrink-0"
                  style={{ backgroundColor: s.color }}
                />
                <span>{s.name}</span>
              </button>
            );
            // "Other" lists the services it folds in (the backend's otherServices for this range).
            if (s.key !== OTHER_SERVICE_KEY || !hasServiceBreakdown || otherServices.length === 0) return entry;
            return (
              <HoverTip key={s.key}>
                <TooltipTrigger asChild>{entry}</TooltipTrigger>
                <TooltipContent className="max-w-[16rem]" data-testid="cost-trend-other-services">
                  <span className="font-semibold">Other:</span> {otherServices.join(', ')}
                </TooltipContent>
              </HoverTip>
            );
          })}
        </div>
        )}
        {(hasUpdating || notReportedDates.length > 0) && (
          <div
            className={`flex items-center justify-start gap-x-3 gap-y-1 flex-wrap ${hasAmount && !isPhone ? 'mt-2 pt-2 border-t border-[color:var(--border)]' : 'mt-4'}`}
            data-testid="cost-trend-status-legend"
          >
          {hasUpdating && (
            <span
              className="flex items-center gap-1.5 px-1.5 py-1 text-label font-medium whitespace-nowrap shrink-0 text-ink-muted"
              data-testid="cost-trend-updating-legend"
            >
              {/* A swatch, not text: the lighter segments themselves, stacked as drawn (first series at
                  the bottom), same fill and fill-opacity as the bars. */}
              <svg className="w-2.5 h-2.5 rounded-[2px] shrink-0" viewBox="0 0 10 10" aria-hidden="true" data-testid="cost-trend-updating-swatch">
                {lighterSeries.map((s, i) => {
                  const band = 10 / lighterSeries.length;
                  return <rect key={s.key} x={0} y={10 - (i + 1) * band} width={10} height={band} fill={s.color} fillOpacity={UPDATING_BAR_OPACITY} />;
                })}
              </svg>
              <span>{STILL_UPDATING_LEGEND}</span>
            </span>
          )}
          {notReportedDates.length > 0 && (
            <span
              className="flex items-center gap-1.5 px-1.5 py-1 text-label font-medium whitespace-nowrap shrink-0 text-ink-muted"
              data-testid="cost-trend-not-reported-legend"
            >
              <span className="w-2.5 h-2.5 rounded-[2px] shrink-0 border border-[var(--app-chart-placeholder-hatch)]" style={{ background: PLACEHOLDER_SWATCH_BACKGROUND }} />
              <span>{NOT_REPORTED_LEGEND}</span>
              <HoverTip>
                <TooltipTrigger asChild>
                  <button type="button" className="inline-flex items-center rounded-full text-ink-muted hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--text-accent)]" aria-label="About not reported yet" data-testid="cost-trend-not-reported-info">
                    <Info size={12} strokeWidth={DASHBOARD_ICON_STROKE} aria-hidden="true" />
                  </button>
                </TooltipTrigger>
                <TooltipContent className="max-w-[16rem]">{NOT_REPORTED_INFO}</TooltipContent>
              </HoverTip>
            </span>
          )}
          </div>
        )}
        </TooltipProvider>

        {noChargesNote && (
          // Nothing above it (no series legend, no report-state row): the legend row's spacing.
          <p className="text-meta text-ink-muted mt-4 mb-0 text-center" data-testid="cost-trend-no-charges">{noChargesNote}</p>
        )}
        </div>
        {hasSpike && (
          <div className="mt-4 p-3 bg-orange-50 border border-orange-200 rounded-lg">
            <p className="text-ui text-orange-800">
              <span className="font-semibold">⚠️ May cause unexpected AWS bill increase</span> — unusual spending pattern identified. Review details above.
            </p>
          </div>
        )}
        </>
        )}
      </CardContent>
    </Card>
  );
}
