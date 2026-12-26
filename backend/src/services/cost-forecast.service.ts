import { Pool } from 'pg';
import { randomUUID } from 'crypto';
import { CostForecast, TimeSeriesPoint, ForecastPeriod, ForecastWindow } from '../types/forecast.types';
import { ForecastMLService } from './forecast-ml.service';
import awsCostService from './aws-cost.service';
import { addDays, forecastHistoryPoints, forecastHistoryStats, forecastProjectionSeries, utcDay, utcMidnight } from './forecast-history';
import { anyPointNotUsd, CostCurrencyNotUsdError } from './cost-currency';
import { legacyForecastFields } from './forecast-legacy-compat';

/** The forecast needs at least this many days AWS Cost Explorer has finished reporting. */
export const MIN_FINISHED_FORECAST_DAYS = 7;

/** The projection always covers at least this many days from today, so both period totals are complete. */
const MIN_FORECAST_HORIZON_DAYS = 90;

/**
 * Fewer finished days than MIN_FINISHED_FORECAST_DAYS (a newly connected
 * account): not a failure, so the API answers with this state instead of a
 * server error (review R3-L4). Filled gap days are estimates and do not count,
 * and neither do days before the first charge (F1).
 */
export class InsufficientForecastHistoryError extends Error {
  readonly code = 'INSUFFICIENT_FORECAST_HISTORY';
  constructor(readonly finishedDays: number, readonly requiredDays: number = MIN_FINISHED_FORECAST_DAYS) {
    super(`Need at least ${requiredDays} finished days of cost history for forecasting (have ${finishedDays})`);
    this.name = 'InsufficientForecastHistoryError';
  }
}

/** Whole UTC days from `from` to `to` (both YYYY-MM-DD); negative when `to` is earlier. */
const daysBetween = (from: string, to: string) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);

/** `days` UTC days from `today` (YYYY-MM-DD), both ends inclusive. */
const windowFrom = (today: string, days: number): ForecastWindow => ({ start: utcMidnight(today), end: utcMidnight(addDays(today, days - 1)), days });

export class CostForecastService {
  private mlService: ForecastMLService;

  constructor(private pool: Pool) {
    this.mlService = new ForecastMLService();
  }

  /**
   * The Forecast (F1 contract, forecast-history.ts): history is each finished
   * day's net amount from the first charge; the projection is computed from
   * the non-negative projection series (forecastProjectionSeries) and floored at $0;
   * the 30- and 90-day totals are each summed over their own window from
   * today (UTC), from the same daily projection the chart draws.
   */
  async generateForecast(
    organizationId: string,
    period: ForecastPeriod = '90d',
    now: Date = new Date()
  ): Promise<CostForecast> {
    console.log(`[Cost Forecast] Generating forecast for org ${organizationId}...`);

    // Finished days (net), plus estimated gap fills between them.
    const historicalData = await this.getHistoricalCosts(organizationId, 90, now);
    const stats = forecastHistoryStats(historicalData);
    const finishedDays = stats?.finishedDays ?? 0;
    if (!stats || finishedDays < MIN_FINISHED_FORECAST_DAYS) {
      throw new InsufficientForecastHistoryError(finishedDays);
    }

    // History ends on the last FINISHED day (before today). The days between
    // it and today are predicted too (they continue the line), but every
    // period total starts at today (UTC): "next 30 days" is today .. today+29
    // (review R3-L3).
    const today = utcDay(now);
    const lead = daysBetween(utcDay(stats.endDate), today) - 1;
    const horizon = Math.max(this.getForecastDays(period), MIN_FORECAST_HORIZON_DAYS);

    // The trend models read the non-negative projection series (a day below $0
    // contributes $0); the history, its stats and the chart keep each day's net.
    const { predictions } = this.mlService.generateForecast(forecastProjectionSeries(historicalData), horizon + lead, 'ensemble');
    const ahead = predictions.slice(lead);

    const next30Days = windowFrom(today, 30);
    const next90Days = windowFrom(today, 90);
    const predicted30Day = this.sumPredictions(ahead.slice(0, 30));
    const predicted60Day = this.sumPredictions(ahead.slice(0, 60));
    const predicted90Day = this.sumPredictions(ahead.slice(0, 90));

    const forecast: CostForecast = {
      id: randomUUID(),
      organizationId,
      generatedAt: new Date(),
      basis: 'net',

      historicalData,
      historicalStartDate: stats.startDate,
      historicalEndDate: stats.endDate,
      historicalAverage: stats.average,
      historicalTotal: stats.total,
      historyUsed: { finishedDays, startDate: stats.startDate, endDate: stats.endDate },
      dailyRange: { low: stats.low.amount, lowDate: stats.low.date, high: stats.high.amount, highDate: stats.high.date },

      predictions,
      predictionStartDate: predictions[0].date,
      forecastStartDate: utcMidnight(today),
      predictionEndDate: predictions[predictions.length - 1].date,
      next30Days,
      next90Days,
      forecastPeriod: period,
      forecastMethod: 'ensemble',

      predicted30Day,
      predicted60Day,
      predicted90Day,
      predictedQuarter: predicted90Day,

      aiSummary: '', // Filled by ForecastAIService
      aiSummarySource: 'template',
      aiTextChecked: false, // Set by ForecastAIService once the text is checked
      aiRisks: [],
      aiRecommendations: [],

      modelVersion: '1.1.0',

      // DEPRECATED, pre-F1 page only, one compatibility release (forecast-legacy-compat.ts).
      ...legacyForecastFields(historicalData, predictions),
    };

    console.log(`[Cost Forecast] Forecast generated: ${predicted30Day.toFixed(2)} (30d)`);
    return forecast;
  }

  /**
   * The Forecast's history from AWS Cost Explorer (AWSCostService.fetchCostTrend,
   * the same live source as the dashboard's cost trend): finished days' net
   * amounts from the first charge (forecastHistoryPoints). A failed Cost
   * Explorer read propagates (the forecast fails as an error), so it is never
   * mistaken for "not enough finished days yet". A series that is not all in
   * USD is refused (CostCurrencyNotUsdError, FD-7): nothing is projected from it.
   */
  private async getHistoricalCosts(
    organizationId: string,
    days: number,
    now: Date = new Date()
  ): Promise<TimeSeriesPoint[]> {
    const range = days <= 7 ? '7d' : days <= 30 ? '30d' : '90d';
    const trend = await awsCostService.fetchCostTrend(organizationId, range);
    if (anyPointNotUsd(trend)) throw new CostCurrencyNotUsdError();
    return forecastHistoryPoints(trend, now, days);
  }

  /**
   * Sum predictions for a period
   */
  private sumPredictions(predictions: TimeSeriesPoint[]): number {
    return predictions.reduce((sum, p) => sum + p.value, 0);
  }

  /**
   * Get forecast days from period
   */
  private getForecastDays(period: ForecastPeriod): number {
    switch (period) {
      case '30d': return 30;
      case '60d': return 60;
      case '90d': return 90;
      case 'quarter': return 90;
      case 'year': return 365;
      default: return 90;
    }
  }
}
