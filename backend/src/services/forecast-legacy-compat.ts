/**
 * DEPRECATED (F1 fix round, deploy-order compatibility). The pre-F1 Forecast
 * page (1a3d0d50) reads `confidence`, `volatility` and `confidenceInterval`
 * from GET /api/forecast; without them it shows "undefined%" for Confidence,
 * "High" for Volatility, and throws on `confidenceInterval.upper` while
 * drawing its chart. For ONE compatibility release the backend keeps sending
 * them, computed exactly as before F1 (forecast-ml.service.ts at 1a3d0d50),
 * from the same history and projection. The F1 page, the AI prompt and the
 * AI checks never read them.
 *
 * FOLLOW-UP: delete this file and the three fields on CostForecast in the
 * release after F1's frontend is live everywhere.
 */
import type { TimeSeriesPoint } from '../types/forecast.types';

/** @deprecated The pre-F1 constant for the ensemble method (it was never measured). */
export const LEGACY_ENSEMBLE_CONFIDENCE = 85;

const finiteOr = (v: number, fallback: number) => (Number.isFinite(v) ? v : fallback);

/** @deprecated The three pre-F1 fields, always finite numbers (never NaN, which JSON would send as null). */
export function legacyForecastFields(history: ReadonlyArray<TimeSeriesPoint>, predictions: ReadonlyArray<TimeSeriesPoint>): {
  confidence: number;
  volatility: number;
  confidenceInterval: { lower: number; upper: number };
} {
  const values = history.map((p) => p.value);
  const mean = values.length > 0 ? values.reduce((a, b) => a + b, 0) / values.length : 0;
  const stdDev = values.length > 0 ? Math.sqrt(values.reduce((s, v) => s + (v - mean) ** 2, 0) / values.length) : 0;

  // Pre-F1 calculateVolatility(): coefficient of variation, capped at 100 (0 under 7 points).
  const volatility = values.length < 7 ? 0 : Math.max(0, Math.min(100, finiteOr((stdDev / mean) * 100, 0)));

  // Pre-F1 calculateConfidenceInterval(): mean projection ± 1.96σ of the history, lower floored at $0.
  const avgPrediction = predictions.length > 0 ? predictions.reduce((s, p) => s + p.value, 0) / predictions.length : 0;
  const margin = 1.96 * stdDev;
  return {
    confidence: LEGACY_ENSEMBLE_CONFIDENCE,
    volatility,
    confidenceInterval: { lower: Math.max(0, finiteOr(avgPrediction - margin, 0)), upper: finiteOr(avgPrediction + margin, 0) },
  };
}
