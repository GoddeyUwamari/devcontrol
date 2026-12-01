import { CostForecast, Scenario, ScenarioType, TimeSeriesPoint } from '@/types/forecast.types';
import { demoModeService } from './demo-mode.service';
import { responseError } from '@/lib/plan/tier-required';
import { forecastDay, formatProjectedUsd, formatRecordedUsd } from '@/lib/forecast-money';

class ForecastService {
  private baseUrl = process.env.NEXT_PUBLIC_API_URL
    ? `${process.env.NEXT_PUBLIC_API_URL}/api/forecast`
    : 'http://localhost:8080/api/forecast';

  /**
   * Get cost forecast
   */
  async getForecast(period: string = '90d'): Promise<CostForecast> {
    // Return demo data if demo mode enabled
    if (demoModeService.isEnabled()) {
      return this.getDemoForecast();
    }

    const response = await fetch(`${this.baseUrl}?period=${period}`, {
      headers: {
        'Authorization': `Bearer ${localStorage.getItem('accessToken')}`,
      },
    });

    if (!response.ok) {
      throw await responseError(response, 'Failed to fetch forecast');
    }

    const data = await response.json();
    return this.transformForecast(data.forecast);
  }

  /**
   * Transform API response to proper types
   */
  private transformForecast(forecast: any): CostForecast {
    // Deploy order (F1 fix round): any backend's answer is read without crashing the page. A missing or
    // malformed answer is an error (the page shows its error card); an older backend's answer is shown with
    // "—" for the F1 fields it lacks and no claim that its text was checked.
    if (!forecast || typeof forecast !== 'object' || !Array.isArray(forecast.historicalData) || !Array.isArray(forecast.predictions)
      || !Number.isFinite(new Date(forecast.historicalEndDate).getTime())) {
      throw new Error('Unexpected forecast response')
    }
    return {
      ...forecast,
      aiSummary: typeof forecast.aiSummary === 'string' ? forecast.aiSummary : '',
      aiRisks: Array.isArray(forecast.aiRisks) ? forecast.aiRisks : [],
      aiRecommendations: Array.isArray(forecast.aiRecommendations) ? forecast.aiRecommendations : [],
      generatedAt: new Date(forecast.generatedAt),
      historicalStartDate: new Date(forecast.historicalStartDate),
      historicalEndDate: new Date(forecast.historicalEndDate),
      predictionStartDate: new Date(forecast.predictionStartDate),
      predictionEndDate: new Date(forecast.predictionEndDate),
      ...(forecast.forecastStartDate ? { forecastStartDate: new Date(forecast.forecastStartDate) } : {}),
      ...(forecast.historyUsed ? { historyUsed: { ...forecast.historyUsed, startDate: new Date(forecast.historyUsed.startDate), endDate: new Date(forecast.historyUsed.endDate) } } : {}),
      ...(forecast.dailyRange ? { dailyRange: { ...forecast.dailyRange, lowDate: new Date(forecast.dailyRange.lowDate), highDate: new Date(forecast.dailyRange.highDate) } } : {}),
      ...(forecast.next30Days ? { next30Days: { ...forecast.next30Days, start: new Date(forecast.next30Days.start), end: new Date(forecast.next30Days.end) } } : {}),
      ...(forecast.next90Days ? { next90Days: { ...forecast.next90Days, start: new Date(forecast.next90Days.start), end: new Date(forecast.next90Days.end) } } : {}),
      historicalData: forecast.historicalData.map((p: any) => ({
        ...p,
        date: new Date(p.date),
      })),
      predictions: forecast.predictions.map((p: any) => ({
        ...p,
        date: new Date(p.date),
      })),
    };
  }

  /**
   * Generate scenario
   */
  async generateScenario(
    type: ScenarioType,
    params: any
  ): Promise<Scenario> {
    // Return demo data if demo mode enabled
    if (demoModeService.isEnabled()) {
      return this.getDemoScenario(type, params);
    }

    const response = await fetch(`${this.baseUrl}/scenario`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${localStorage.getItem('accessToken')}`,
      },
      body: JSON.stringify({ type, params }),
    });

    if (!response.ok) {
      throw await responseError(response, 'Failed to generate scenario');
    }

    const data = await response.json();
    return this.transformScenario(data.scenario);
  }

  /**
   * Transform scenario response
   */
  private transformScenario(scenario: any): Scenario {
    return {
      ...scenario,
      createdAt: new Date(scenario.createdAt),
      predictions: scenario.predictions.map((p: any) => ({
        ...p,
        date: new Date(p.date),
      })),
    };
  }

  /**
   * Get demo forecast: a sample account, built under the same rules as a real
   * one (F1): 90 finished days ending yesterday, a projection from today, the
   * 30- and 90-day totals summed over their own windows, the history used and
   * the daily range measured from the series, and a summary written from those
   * figures. No credit or spike days, so no risks or recommendations.
   */
  private getDemoForecast(): CostForecast {
    const DAY = 86_400_000;
    const now = new Date();
    const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
    const historicalData: TimeSeriesPoint[] = [];
    const predictions: TimeSeriesPoint[] = [];

    // 90 finished days, yesterday the last: a slow rise, weekends lower, some noise.
    for (let i = 90; i > 0; i--) {
      const date = new Date(today - i * DAY);
      const weekend = date.getUTCDay() === 0 || date.getUTCDay() === 6;
      const value = 220 + (90 - i) * 0.5 + (weekend ? -15 : 0) + (Math.random() - 0.5) * 25;
      historicalData.push({ date, value: Math.round(value * 100) / 100, actual: true });
    }

    // 90 projected days from today.
    for (let i = 0; i < 90; i++) {
      const date = new Date(today + i * DAY);
      const weekend = date.getUTCDay() === 0 || date.getUTCDay() === 6;
      predictions.push({ date, value: 265 + i * 0.6 + (weekend ? -12 : 0), actual: false });
    }

    const sum = (points: TimeSeriesPoint[]) => points.reduce((s, p) => s + p.value, 0);
    const predicted30Day = sum(predictions.slice(0, 30));
    const predicted60Day = sum(predictions.slice(0, 60));
    const predicted90Day = sum(predictions);
    const historicalTotal = sum(historicalData);
    const historicalAverage = historicalTotal / historicalData.length;
    const low = historicalData.reduce((a, b) => (b.value < a.value ? b : a));
    const high = historicalData.reduce((a, b) => (b.value > a.value ? b : a));
    const first = historicalData[0].date;
    const last = historicalData[historicalData.length - 1].date;
    const start = new Date(today);
    const day = (d: Date) => forecastDay(d);

    return {
      id: 'demo-forecast-' + Date.now(),
      organizationId: 'demo',
      generatedAt: now,
      basis: 'net',

      historicalData,
      historicalStartDate: first,
      historicalEndDate: last,
      historicalAverage,
      historicalTotal,
      historyUsed: { finishedDays: historicalData.length, startDate: first, endDate: last },
      dailyRange: { low: low.value, lowDate: low.date, high: high.value, highDate: high.date },

      predictions,
      predictionStartDate: predictions[0].date,
      predictionEndDate: predictions[predictions.length - 1].date,
      forecastStartDate: start,
      next30Days: { start, end: new Date(today + 29 * DAY), days: 30 },
      next90Days: { start, end: new Date(today + 89 * DAY), days: 90 },
      forecastPeriod: '90d',
      forecastMethod: 'ensemble',

      predicted30Day,
      predicted60Day,
      predicted90Day,
      predictedQuarter: predicted90Day,

      aiSummary: `Your net spend averaged ${formatRecordedUsd(historicalAverage)} a day over the last ${historicalData.length} finished days (${day(first)} – ${day(last)}), after credits and refunds. `
        + `The next 30 days (${day(start)} – ${day(new Date(today + 29 * DAY))}) are projected at an estimated ${formatProjectedUsd(predicted30Day)}, and the next 90 days at ${formatProjectedUsd(predicted90Day)}; the projection is never shown below $0.`,
      aiSummarySource: 'template',
      aiTextChecked: true,
      aiRisks: [],
      aiRecommendations: [],

      modelVersion: '1.1.0',
    };
  }

  /**
   * Get demo scenario
   */
  private getDemoScenario(type: ScenarioType, params: any): Scenario {
    const baseline = 8235;
    let scenarioCost = baseline;
    let name = '';
    let description = '';
    let aiAnalysis = '';
    let aiRecommendations: string[] = [];

    switch (type) {
      case 'traffic_2x':
        scenarioCost = baseline * (params.trafficMultiplier || 2);
        name = `${params.trafficMultiplier || 2}x Traffic Increase`;
        description = `Simulates impact of ${params.trafficMultiplier || 2}x increase in traffic/usage`;
        aiAnalysis = `Doubling traffic would increase your monthly AWS costs by $${(scenarioCost - baseline).toLocaleString()} (${((scenarioCost / baseline - 1) * 100).toFixed(1)}%). The cost increase is not linear due to tiered pricing and reserved capacity already in place.`;
        aiRecommendations = [
          'Pre-purchase Reserved Instances before scaling to reduce per-unit costs',
          'Review auto-scaling policies to handle increased load efficiently',
          'Consider implementing caching to reduce database and API calls',
          'Evaluate CDN coverage to offload static content delivery',
        ];
        break;

      case 'traffic_half':
        scenarioCost = baseline * 0.5;
        name = '50% Traffic Reduction';
        description = 'Simulates 50% reduction in traffic (downtime or scaling down)';
        aiAnalysis = `Reducing traffic by 50% would decrease costs by $${(baseline - scenarioCost).toLocaleString()} (50%). Note that some fixed costs (Reserved Instances, baseline infrastructure) will remain regardless of traffic.`;
        aiRecommendations = [
          'Review Reserved Instance commitments for potential modifications',
          'Consider converting to On-Demand instances for variable workloads',
          'Evaluate downsizing RDS instances during low-traffic periods',
        ];
        break;

      case 'new_service':
        const newCost = params.newServiceCost || 1000;
        scenarioCost = baseline + newCost;
        name = `New Service (+$${newCost.toLocaleString()}/mo)`;
        description = `Adding new service with $${newCost.toLocaleString()}/month cost`;
        aiAnalysis = `Adding this new service would increase monthly costs by $${newCost.toLocaleString()} (${((newCost / baseline) * 100).toFixed(1)}% increase). This brings total monthly spend to $${scenarioCost.toLocaleString()}.`;
        aiRecommendations = [
          'Set up dedicated cost allocation tags for the new service',
          'Configure budget alerts at $' + Math.round(newCost * 1.1) + '/month for the service',
          'Review architecture for cost optimization before deployment',
          'Consider spot instances or Savings Plans for predictable workloads',
        ];
        break;

      case 'optimization':
        const savings = params.optimizationSavings || 500;
        scenarioCost = baseline - savings;
        name = `Cost Optimization (-$${savings.toLocaleString()}/mo)`;
        description = `Applying cost optimizations saving $${savings.toLocaleString()}/month`;
        aiAnalysis = `Implementing these optimizations would save $${savings.toLocaleString()}/month ($${(savings * 12).toLocaleString()}/year). This represents a ${((savings / baseline) * 100).toFixed(1)}% reduction in your AWS spend.`;
        aiRecommendations = [
          'Implement optimizations in phases to measure actual impact',
          'Monitor performance metrics to ensure no degradation',
          'Document savings for ROI reporting to leadership',
          'Set up automated alerts if costs increase after optimization',
        ];
        break;

      case 'custom':
        const adjustment = params.customAdjustment || 0;
        scenarioCost = baseline * (1 + adjustment / 100);
        name = `Custom Adjustment (${adjustment > 0 ? '+' : ''}${adjustment}%)`;
        description = `Custom cost adjustment of ${adjustment}%`;
        aiAnalysis = `A ${adjustment}% adjustment would ${adjustment > 0 ? 'increase' : 'decrease'} monthly costs by $${Math.abs(scenarioCost - baseline).toLocaleString()}.`;
        aiRecommendations = [
          'Monitor implementation closely',
          'Set appropriate budget alerts',
          'Review cost impact after 30 days',
        ];
        break;

      default:
        name = 'Baseline Forecast';
        description = 'Current trajectory without changes';
        aiAnalysis = 'This represents your current cost trajectory based on historical patterns.';
        aiRecommendations = ['Continue monitoring costs regularly'];
    }

    const costDelta = scenarioCost - baseline;
    const costDeltaPercent = (costDelta / baseline) * 100;

    return {
      id: 'demo-scenario-' + Date.now(),
      organizationId: 'demo',
      type,
      name,
      description,

      trafficMultiplier: params.trafficMultiplier,
      newServiceCost: params.newServiceCost,
      optimizationSavings: params.optimizationSavings,
      customAdjustment: params.customAdjustment,

      baselineCost: baseline,
      scenarioCost: Math.round(scenarioCost),
      costDelta: Math.round(costDelta),
      costDeltaPercent,

      predictions: [],
      predicted30Day: Math.round(scenarioCost),
      predicted90Day: Math.round(scenarioCost * 3),

      aiAnalysis,
      aiRecommendations,

      createdAt: new Date(),
    };
  }
}

export const forecastService = new ForecastService();
