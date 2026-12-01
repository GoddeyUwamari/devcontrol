export type ForecastPeriod = '30d' | '60d' | '90d' | 'quarter' | 'year';
export type ForecastMethod = 'linear_regression' | 'moving_average' | 'exponential_smoothing' | 'ensemble';
export type ScenarioType = 'baseline' | 'traffic_2x' | 'traffic_half' | 'new_service' | 'optimization' | 'custom';

export interface TimeSeriesPoint {
  date: Date;
  value: number;
  actual?: boolean; // true for historical data, false for predictions
}

/** A forecast window: `days` UTC days from `start` (today) through `end`, both inclusive. */
export interface ForecastWindow {
  start: Date;
  end: Date;
  days: number;
}

/**
 * GET /api/forecast's answer (F1 contract). History is each finished day's
 * actual NET amount (credits and refunds netted in, may be negative), from the
 * first charge; the projection is floored at $0. Every figure here comes from
 * this one calculation: the page and the AI text never compute their own.
 */
export interface CostForecast {
  id: string;
  organizationId: string;
  generatedAt: Date;
  /** The amounts' basis: Cost Explorer daily net spend (never the floored `total`). */
  basis: 'net';

  // History: finished days from the first charge (estimated gap fills are `actual: false`).
  historicalData: TimeSeriesPoint[];
  historicalStartDate: Date;
  /** The last finished day actually used (not assumed to be yesterday). */
  historicalEndDate: Date;
  /** Mean net per finished day. */
  historicalAverage: number;
  /** Sum of the finished days' net. */
  historicalTotal: number;
  /** "History used": finished days (estimates excluded) and the period they cover. */
  historyUsed: { finishedDays: number; startDate: Date; endDate: Date };
  /** "Daily range": the lowest and highest finished day's net, past only. Not a forecast range. */
  dailyRange: { low: number; lowDate: Date; high: number; highDate: Date };

  // Projection ($0 floor), daily, from the day after the last finished day.
  predictions: TimeSeriesPoint[];
  predictionStartDate: Date;
  predictionEndDate: Date;
  /**
   * Today (UTC midnight): where the period totals (predicted30Day ..) start.
   * Predictions before it cover the days after the last finished day that
   * AWS Cost Explorer has not finished yet (review R3-L3).
   */
  forecastStartDate: Date;
  /** today .. today+29: the window of predicted30Day and of the chart's "Next 30 days". */
  next30Days: ForecastWindow;
  /** today .. today+89: the window of predicted90Day, summed on its own. */
  next90Days: ForecastWindow;
  forecastPeriod: ForecastPeriod;
  forecastMethod: ForecastMethod;

  // Forecast results: sums of the daily projection over each window from today.
  predicted30Day: number;
  predicted60Day: number;
  predicted90Day: number;
  predictedQuarter: number;

  // AI insights, each checked against this forecast (forecast-ai-validation.ts).
  aiSummary: string;
  /** 'model': the model's text passed every check; 'template': written from this forecast's figures. */
  aiSummarySource: 'model' | 'template';
  /**
   * True only once ForecastAIService has checked the summary, risks and
   * recommendations against this forecast (or replaced them by the template).
   * The page says "Every dollar figure is checked" only when this is true: an
   * older backend never sends it (review N-1).
   */
  aiTextChecked: boolean;
  aiRisks: string[];
  aiRecommendations: string[];

  modelVersion: string;

  // -------------------------------------------------------------------------
  // DEPRECATED compatibility fields (F1 fix round, deploy order). The F1 page
  // does not read them; they exist only so a page from before F1 (1a3d0d50),
  // still open in a browser or served while the frontend deploy catches up,
  // never shows "undefined%" for Confidence or crashes on the missing band.
  // FOLLOW-UP: remove all three (and forecast-legacy-compat.ts) in the release
  // after F1's frontend is live everywhere.
  // -------------------------------------------------------------------------
  /** @deprecated Pre-F1 page only: the old constant for the ensemble method. Not a measured confidence. */
  confidence: number;
  /** @deprecated Pre-F1 page only: the old coefficient-of-variation score (0..100) of the history. */
  volatility: number;
  /** @deprecated Pre-F1 page only (it reads `.upper`/`.lower` unguarded): the old ±1.96σ spread around the mean projection. */
  confidenceInterval: { lower: number; upper: number };
}

export interface Budget {
  id: string;
  organizationId: string;
  name: string;

  // Budget settings
  amount: number;
  period: 'monthly' | 'quarterly' | 'yearly';
  startDate: Date;
  endDate: Date;

  // Current status
  currentSpend: number;
  projectedSpend: number;
  remainingBudget: number;
  percentUsed: number;

  // Alerts
  alertThresholds: number[]; // e.g., [50, 75, 90, 100]
  alertsTriggered: {
    threshold: number;
    triggeredAt: Date;
    notified: boolean;
  }[];

  // Status
  status: 'on_track' | 'at_risk' | 'over_budget';
  daysRemaining: number;
  burnRate: number; // daily spend rate

  createdAt: Date;
  updatedAt: Date;
}

export interface Scenario {
  id: string;
  organizationId: string;
  type: ScenarioType;
  name: string;
  description: string;

  // Scenario parameters
  trafficMultiplier?: number; // 2.0 = 2x traffic
  newServiceCost?: number;
  optimizationSavings?: number;
  customAdjustment?: number;

  // Results
  baselineCost: number;
  scenarioCost: number;
  costDelta: number;
  costDeltaPercent: number;

  // Predictions
  predictions: TimeSeriesPoint[];
  predicted30Day: number;
  predicted90Day: number;

  // AI analysis
  aiAnalysis: string;
  aiRecommendations: string[];

  createdAt: Date;
}

export interface ForecastAccuracy {
  organizationId: string;
  predictions: {
    date: Date;
    predicted: number;
    actual: number;
    error: number;
    errorPercent: number;
  }[];
  meanAbsoluteError: number;
  meanAbsolutePercentageError: number;
  accuracy: number; // 0-100
}
