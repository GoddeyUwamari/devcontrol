import { TimeSeriesPoint, ForecastMethod } from '../types/forecast.types';

const DAY_MS = 86_400_000;

/** The day `i` days after `last` (UTC arithmetic, so a local DST change never moves a date). */
const dayAfter = (last: Date, i: number) => new Date(last.getTime() + i * DAY_MS);

export class ForecastMLService {
  /**
   * The forward projection from a daily series (F1). The Forecast passes its
   * non-negative projection series (forecast-history.ts
   * forecastProjectionSeries); this method does not change its input.
   * The projection is floored at $0 in ONE place, on the method's output
   * (forecast rulings Q1), and a non-finite value fails the forecast instead
   * of reaching a total or the page.
   */
  generateForecast(
    historicalData: TimeSeriesPoint[],
    forecastDays: number,
    method: ForecastMethod = 'ensemble'
  ): { predictions: TimeSeriesPoint[] } {
    if (historicalData.length < 7) {
      throw new Error('Need at least 7 days of historical data for forecasting');
    }

    let raw: TimeSeriesPoint[];
    switch (method) {
      case 'linear_regression':
        raw = this.linearRegression(historicalData, forecastDays);
        break;
      case 'moving_average':
        raw = this.movingAverage(historicalData, forecastDays);
        break;
      case 'exponential_smoothing':
        raw = this.exponentialSmoothing(historicalData, forecastDays);
        break;
      case 'ensemble':
      default:
        raw = this.ensemble(historicalData, forecastDays);
        break;
    }

    // The projection floor: forward values only, never the history.
    const predictions = raw.map((p) => ({ ...p, value: Math.max(0, p.value) }));
    if (predictions.some((p) => !Number.isFinite(p.value))) {
      throw new Error('Forecast produced a non-finite value');
    }
    return { predictions };
  }

  /**
   * Linear Regression Forecasting
   */
  private linearRegression(
    historicalData: TimeSeriesPoint[],
    forecastDays: number
  ): TimeSeriesPoint[] {
    const n = historicalData.length;
    const values = historicalData.map(p => p.value);

    // Calculate linear regression coefficients
    let sumX = 0, sumY = 0, sumXY = 0, sumXX = 0;

    for (let i = 0; i < n; i++) {
      sumX += i;
      sumY += values[i];
      sumXY += i * values[i];
      sumXX += i * i;
    }

    const slope = (n * sumXY - sumX * sumY) / (n * sumXX - sumX * sumX);
    const intercept = (sumY - slope * sumX) / n;

    const lastDate = new Date(historicalData[historicalData.length - 1].date);
    const predictions: TimeSeriesPoint[] = [];
    for (let i = 1; i <= forecastDays; i++) {
      predictions.push({ date: dayAfter(lastDate, i), value: intercept + slope * (n + i - 1), actual: false });
    }
    return predictions;
  }

  /**
   * Moving Average Forecasting. The trend term compares the last two FULL
   * windows; with fewer than two full windows of history there is no trend
   * term (it was NaN at exactly 7 points: forecast/stage-a.md D9).
   */
  private movingAverage(
    historicalData: TimeSeriesPoint[],
    forecastDays: number,
    window: number = 7
  ): TimeSeriesPoint[] {
    const values = historicalData.map(p => p.value);
    const lastDate = new Date(historicalData[historicalData.length - 1].date);

    // Calculate moving average of last N days
    const recentValues = values.slice(-window);
    const average = recentValues.reduce((a, b) => a + b, 0) / recentValues.length;

    // Calculate trend from last 2 full windows
    let trend = 0;
    if (values.length >= window * 2) {
      const prevWindow = values.slice(-window * 2, -window);
      const prevAverage = prevWindow.reduce((a, b) => a + b, 0) / prevWindow.length;
      trend = (average - prevAverage) / window;
    }

    const predictions: TimeSeriesPoint[] = [];
    for (let i = 1; i <= forecastDays; i++) {
      predictions.push({ date: dayAfter(lastDate, i), value: average + trend * i, actual: false });
    }
    return predictions;
  }

  /**
   * Exponential Smoothing Forecasting
   */
  private exponentialSmoothing(
    historicalData: TimeSeriesPoint[],
    forecastDays: number,
    alpha: number = 0.3,
    beta: number = 0.1
  ): TimeSeriesPoint[] {
    const values = historicalData.map(p => p.value);
    const n = values.length;

    // Initialize level and trend
    let level = values[0];
    let trend = (values[n - 1] - values[0]) / n;

    // Apply exponential smoothing
    for (let i = 1; i < n; i++) {
      const prevLevel = level;
      level = alpha * values[i] + (1 - alpha) * (level + trend);
      trend = beta * (level - prevLevel) + (1 - beta) * trend;
    }

    const lastDate = new Date(historicalData[historicalData.length - 1].date);
    const predictions: TimeSeriesPoint[] = [];
    for (let i = 1; i <= forecastDays; i++) {
      predictions.push({ date: dayAfter(lastDate, i), value: level + trend * i, actual: false });
    }
    return predictions;
  }

  /**
   * Ensemble Method (combines multiple methods). Its components are not
   * floored one by one: the one floor is on the ensemble's output.
   */
  private ensemble(
    historicalData: TimeSeriesPoint[],
    forecastDays: number
  ): TimeSeriesPoint[] {
    const lr = this.linearRegression(historicalData, forecastDays);
    const ma = this.movingAverage(historicalData, forecastDays);
    const es = this.exponentialSmoothing(historicalData, forecastDays);

    // Weighted average (ES gets higher weight as it's often more accurate)
    const weights = { lr: 0.25, ma: 0.25, es: 0.50 };

    const predictions: TimeSeriesPoint[] = [];
    for (let i = 0; i < forecastDays; i++) {
      predictions.push({
        date: lr[i].date,
        value: lr[i].value * weights.lr + ma[i].value * weights.ma + es[i].value * weights.es,
        actual: false,
      });
    }
    return predictions;
  }
}
