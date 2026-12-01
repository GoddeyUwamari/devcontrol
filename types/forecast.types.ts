// Cost Forecasting Types
export type ForecastPeriod = '30d' | '60d' | '90d' | 'quarter' | 'year';
export type ForecastMethod = 'linear_regression' | 'moving_average' | 'exponential_smoothing' | 'ensemble';
export type ScenarioType = 'baseline' | 'traffic_2x' | 'traffic_half' | 'new_service' | 'optimization' | 'custom';

export interface TimeSeriesPoint {
  date: Date;
  value: number;
  actual?: boolean;
}

/** A forecast window: `days` UTC days from `start` (today) through `end`, both inclusive. */
export interface ForecastWindow {
  start: Date;
  end: Date;
  days: number;
}

/**
 * GET /api/forecast (F1 contract; backend/src/types/forecast.types.ts). History
 * is each finished day's net amount (may be negative), from the first charge;
 * the projection is floored at $0. The F1 fields are optional so a page served
 * against an older backend shows "—" for them instead of failing.
 */
export interface CostForecast {
  id: string;
  organizationId: string;
  generatedAt: Date;
  basis?: 'net';

  // Historical data (finished days; estimated gap fills are `actual: false`)
  historicalData: TimeSeriesPoint[];
  historicalStartDate: Date;
  historicalEndDate: Date;
  historicalAverage: number;
  historicalTotal: number;
  historyUsed?: { finishedDays: number; startDate: Date; endDate: Date };
  dailyRange?: { low: number; lowDate: Date; high: number; highDate: Date };

  // Predictions
  predictions: TimeSeriesPoint[];
  predictionStartDate: Date;
  predictionEndDate: Date;
  /** Today (UTC) as the backend saw it: where the period totals start (review R3-L3). Absent from an older backend. */
  forecastStartDate?: Date;
  next30Days?: ForecastWindow;
  next90Days?: ForecastWindow;
  forecastPeriod: ForecastPeriod;
  forecastMethod: ForecastMethod;

  // Forecast values: sums of the daily projection over each window from today
  predicted30Day: number;
  predicted60Day: number;
  predicted90Day: number;
  predictedQuarter: number;

  // AI insights, checked against this forecast by the backend
  aiSummary: string;
  aiSummarySource?: 'model' | 'template';
  /**
   * Sent (true) only by the F1 backend once it has checked the AI text against
   * this forecast. Absent from an older backend: the page then claims no
   * check (review N-1). The backend's deprecated confidence / volatility /
   * confidenceInterval fields are for the pre-F1 page only and are not read here.
   */
  aiTextChecked?: boolean;
  aiRisks: string[];
  aiRecommendations: string[];

  modelVersion: string;
}

export interface Scenario {
  id: string;
  organizationId: string;
  type: ScenarioType;
  name: string;
  description: string;

  // Scenario parameters
  trafficMultiplier?: number;
  newServiceCost?: number;
  optimizationSavings?: number;
  customAdjustment?: number;

  // Cost comparison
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
