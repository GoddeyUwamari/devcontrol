import { CostForecast } from '../types/forecast.types';
import { hideAwsAccountIds } from '../utils/awsAccountId';
import { runModel } from './ai/model-client';
import {
  checkEvidenceLines,
  checkSummary,
  factsForPrompt,
  forecastFacts,
  templateRecommendations,
  templateRisks,
  templateSummary,
  type ForecastFacts,
} from './forecast-ai-validation';

interface ParsedAnswer {
  summary: string;
  risks: string[];
  recommendations: string[];
}

export class ForecastAIService {
  /**
   * Explain the forecast in words (F1 §5). The model writes the summary, and
   * risks and recommendations that each cite an evidence item; it never
   * supplies a figure. Each part is checked against the forecast
   * (forecast-ai-validation.ts) and replaced by the deterministic template when
   * it fails, as is all of it when the model call fails, is truncated, refused
   * or empty (model-response.ts; the call is logged once by the model client).
   */
  async analyzeForecast(forecast: CostForecast): Promise<CostForecast> {
    const facts = forecastFacts(forecast);
    const result = await runModel<ParsedAnswer>(
      'forecast',
      'forecast_ai',
      { organizationId: forecast.organizationId, messages: [{ role: 'user', content: this.buildAnalysisPrompt(hideAwsAccountIds(facts)) }] },
      (outcome) => (outcome.kind === 'text' ? { ok: true, value: this.parseAIResponse(outcome.text) } : { ok: false, reason: 'unexpected_tool' })
    );

    if (!result.ok) {
      return {
        ...forecast,
        aiSummary: templateSummary(facts),
        aiSummarySource: 'template',
        aiTextChecked: true,
        aiRisks: templateRisks(facts),
        aiRecommendations: templateRecommendations(facts),
      };
    }

    const parsed = result.value;
    const summaryRejected = checkSummary(parsed.summary, facts);
    const risks = checkEvidenceLines(parsed.risks, facts, 'risks');
    const recommendations = checkEvidenceLines(parsed.recommendations, facts, 'recommendations');

    if (summaryRejected.length > 0 || 'rejected' in risks || 'rejected' in recommendations) {
      // Codes only: never the model's text.
      console.warn('[Forecast AI] model text replaced by the template', {
        summary: summaryRejected,
        risks: 'rejected' in risks ? risks.rejected : [],
        recommendations: 'rejected' in recommendations ? recommendations.rejected : [],
      });
    }

    const modelSummary = summaryRejected.length === 0;
    return {
      ...forecast,
      aiSummary: modelSummary ? stripMarkdown(parsed.summary) : templateSummary(facts),
      aiSummarySource: modelSummary ? 'model' : 'template',
      aiTextChecked: true,
      aiRisks: 'lines' in risks ? risks.lines : templateRisks(facts),
      aiRecommendations: 'lines' in recommendations ? recommendations.lines : templateRecommendations(facts),
    };
  }

  /**
   * The prompt: the forecast's facts and evidence items, written as the
   * checks expect, and the rules the checks enforce.
   */
  private buildAnalysisPrompt(facts: ForecastFacts): string {
    return `You explain an AWS cost forecast to its owner in plain words. The figures below are final: you never compute, round differently, or add a figure.

${factsForPrompt(facts)}

RULES:
- Use only the facts above. Write every dollar amount exactly as given (two decimals), every date as given (for example "Nov 5"), and no other numbers except the day counts given.
- No percentages, no trend or growth claims, no confidence or accuracy claims, no AWS service or resource names, no savings, no budgets or alerts.
- The amounts are net of credits and refunds. The projection is an estimate and never below $0.
- Risks and recommendations must each start with the evidence id they are about, for example "- [E1] ...", use only that item's dates and amounts (and the average), and at most one line per id. Recommendations may only be about spike days (suggest reviewing that day in Costs). If there is no evidence, write no risks and no recommendations.

Answer in this exact format:

SUMMARY:
[2-3 sentences: the average daily net spend, the finished days used, and the projected next 30 days.]

RISKS:
[Zero or more lines, each "- [E<n>] one sentence".]

RECOMMENDATIONS:
[Zero or more lines, each "- [E<n>] one sentence".]`;
  }

  /**
   * Parse the model's answer into its three parts. A missing summary is
   * empty (the check rejects it); list lines keep their evidence tag.
   */
  private parseAIResponse(response: string): ParsedAnswer {
    const summaryMatch = response.match(/SUMMARY:\s*([\s\S]*?)(?=RISKS:|$)/);
    const risksMatch = response.match(/RISKS:\s*([\s\S]*?)(?=RECOMMENDATIONS:|$)/);
    const recsMatch = response.match(/RECOMMENDATIONS:\s*([\s\S]*?)$/);

    const lines = (text: string | undefined) => (text ?? '')
      .trim()
      .split('\n')
      .map((line) => line.replace(/^\s*(?:[-•*]|\d+[.)])\s*/, '').trim())
      .filter((line) => line.length > 0 && !/^\(?none\)?\.?$/i.test(line));

    return {
      summary: summaryMatch?.[1]?.trim() ?? '',
      risks: lines(risksMatch?.[1]),
      recommendations: lines(recsMatch?.[1]),
    };
  }
}

const stripMarkdown = (text: string) => text.replace(/\*\*(.*?)\*\*/g, '$1').replace(/\*(.*?)\*/g, '$1').trim();
