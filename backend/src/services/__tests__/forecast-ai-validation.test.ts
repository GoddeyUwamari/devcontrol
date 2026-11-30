/**
 * F1 §5: the Forecast's AI text is checked against the one forecast. Every
 * dollar amount, date and day count must be a fact; claims with no evidence
 * (credits, spikes, trends, confidence, AWS services or resources, savings,
 * alerts, actions taken) are rejected; a rejected part is replaced by the
 * deterministic template, which passes the same checks. Risks and
 * Recommendations can only be about evidence items from the finished history
 * (credit days, spike days): the Forecast has no cost-findings source.
 * The model client is a stub; no network call.
 */
jest.mock('../ai/model-client', () => ({ runModel: jest.fn() }));

import { runModel } from '../ai/model-client';
import { ForecastAIService } from '../forecast-ai.service';
import {
  checkEvidenceLines,
  checkSummary,
  forecastFacts,
  projectedUsd,
  recordedUsd,
  templateRecommendations,
  templateRisks,
  templateSummary,
} from '../forecast-ai-validation';
import type { CostForecast } from '../../types/forecast.types';

const utc = (d: string) => new Date(`${d}T00:00:00.000Z`);

/**
 * The approved mock's shape: 86 finished days Sep 4 .. Nov 28 averaging about
 * $0.61, one credit day (Nov 13, −$0.08), one spike day (Nov 5, $1.38);
 * today Nov 30; next 30 days $19.47, next 90 days $58.20.
 */
function mockForecast(overrides: { credit?: boolean; spike?: boolean } = {}): CostForecast {
  const { credit = true, spike = true } = overrides;
  const historicalData = [];
  for (let i = 0; i < 86; i++) {
    const d = new Date(Date.UTC(2026, 8, 4 + i));
    const key = d.toISOString().slice(0, 10);
    const value = credit && key === '2026-11-13' ? -0.08 : spike && key === '2026-11-05' ? 1.38 : 0.61;
    historicalData.push({ date: d, value, actual: true });
  }
  return {
    historicalData,
    forecastStartDate: utc('2026-11-30'),
    predicted30Day: 19.4712,
    predicted90Day: 58.2049,
  } as unknown as CostForecast;
}

const facts = forecastFacts(mockForecast());
const runModelMock = runModel as jest.Mock;
/** The model "answers" with `text` (the interpret callback runs as the real client would). */
const answer = (text: string) => runModelMock.mockImplementation(async (_r, _f, _i, interpret) => interpret({ kind: 'text', text }));

beforeEach(() => {
  runModelMock.mockReset();
  jest.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

describe('facts', () => {
  it('come from the finished history and the period totals', () => {
    expect(facts).toMatchObject({ finishedDays: 86, startDate: '2026-09-04', endDate: '2026-11-28', today: '2026-11-30', next30End: '2026-12-29', next90End: '2027-02-27' });
    expect(facts.evidence).toEqual([
      expect.objectContaining({ id: 'E1', kind: 'credit', count: 1, date: '2026-11-13', amount: -0.08 }),
      expect.objectContaining({ id: 'E2', kind: 'spike', count: 1, date: '2026-11-05', amount: 1.38 }),
    ]);
  });

  it('a history with no credit and no spike day has no evidence', () => {
    expect(forecastFacts(mockForecast({ credit: false, spike: false })).evidence).toEqual([]);
  });

  it('estimated (filled) days are never evidence', () => {
    const f = mockForecast({ credit: false, spike: false });
    f.historicalData[10] = { ...f.historicalData[10], value: -5, actual: false };
    expect(forecastFacts(f).evidence).toEqual([]);
  });
});

describe('money text', () => {
  it('recorded: cents, true minus, the zero case and "<$0.01" for real sub-cent spend; projected: "$0.00" under half a cent', () => {
    expect([recordedUsd(0.613), recordedUsd(-0.08), recordedUsd(-0.004), recordedUsd(0.004), recordedUsd(1234.5)]).toEqual(['$0.61', '−$0.08', '$0.00', '<$0.01', '$1,234.50']);
    expect([projectedUsd(0.004), projectedUsd(0), projectedUsd(19.4712)]).toEqual(['$0.00', '$0.00', '$19.47']);
  });
});

describe('summary check', () => {
  it("accepts the approved mock's summary (every amount, count and claim is a fact)", () => {
    expect(checkSummary('Your net spend averaged about $0.61 a day over the last 86 finished days, after credits and refunds. At that pace, the next 30 days come to about $19.47. One day ended below $0 because of a credit.', facts)).toEqual([]);
  });

  it.each([
    ['an amount that is not a fact', 'The next 30 days come to about $20.00.', 'amount'],
    ['a whole-dollar rounding of a fact', 'The next 30 days come to about $19.', 'amount'],
    ['three decimals', 'The next 30 days come to $19.471.', 'amount'],
    ['$NaN', 'The next 30 days come to $NaN.', 'amount'],
    ['a percentage', 'Spend is 5% higher.', 'claim:percentage'],
    ['a confidence claim', 'We are 85 confident in this forecast.', 'claim:confidence'],
    ['an accuracy claim', 'This forecast is highly accurate.', 'claim:confidence'],
    ['a trend claim', 'Your costs are increasing.', 'claim:trend'],
    ['an AWS service', 'Most of it is EC2.', 'claim:aws_service'],
    ['a resource id', 'Instance i-0abc12345def is idle.', 'claim:aws_resource'],
    ['alerts', 'Set an alert at $19.47.', 'claim:alerts'],
    ['an unknown date', 'Spend peaked on Oct 3.', 'date'],
    ['an unknown count', 'Over the last 40 days spend was steady.', 'number'],
    ['a wrong count in words', 'Two days ended below $0 because of credits.', 'count'],
  ])('rejects %s', (_name, text, code) => {
    expect(checkSummary(text, facts)).toContain(code);
  });

  it('a credit claim with no credit day is rejected; "never shown below $0" is not a credit claim', () => {
    const noCredit = forecastFacts(mockForecast({ credit: false }));
    expect(checkSummary('One day ended below $0 because of a credit.', noCredit)).toContain('claim:credit');
    expect(checkSummary('The projection is never shown below $0.', noCredit)).toEqual([]);
  });

  it('a spike claim with no spike day is rejected', () => {
    expect(checkSummary('A spike on Nov 5 raised spend.', forecastFacts(mockForecast({ spike: false })))).toContain('claim:spike');
  });
});

describe('risk and recommendation checks', () => {
  it('accepts lines that cite their evidence and state only its facts; the tag is not shown', () => {
    expect(checkEvidenceLines(['[E1] One day (Nov 13) ended below $0 because of a credit (−$0.08).', '[E2] A single spike day (Nov 5, $1.38) was more than twice the average ($0.61).'], facts, 'risks'))
      .toEqual({ lines: ['One day (Nov 13) ended below $0 because of a credit (−$0.08).', 'A single spike day (Nov 5, $1.38) was more than twice the average ($0.61).'] });
    expect(checkEvidenceLines(['[E2] Review the Nov 5 spike in Costs to see which service caused it.'], facts, 'recommendations'))
      .toEqual({ lines: ['Review the Nov 5 spike in Costs to see which service caused it.'] });
  });

  it.each([
    ['an untagged line', ['Costs may rise once credits end.'], 'evidence_tag'],
    ['an unknown evidence id', ['[E9] One day ended below $0.'], 'evidence_tag'],
    ['the same item twice', ['[E1] One day ended below $0.', '[E1] One day (Nov 13) ended below $0.'], 'evidence_repeated'],
    ["another item's date", ['[E1] One day (Nov 5) ended below $0.'], 'date'],
    ['an invented amount', ['[E2] A spike day (Nov 5) cost $4.20.'], 'amount'],
    ['an invented account condition', ['[E2] The Nov 5 spike came from an idle NAT gateway.'], 'claim:aws_service'],
  ])('risks: rejects %s', (_name, lines, code) => {
    expect(checkEvidenceLines(lines, facts, 'risks')).toEqual({ rejected: expect.arrayContaining([code]) });
  });

  it.each([
    ['invented savings', ['[E2] Review the Nov 5 spike to save $1.38.'], 'claim:savings'],
    ['a resource action', ['[E2] Delete the resources behind the Nov 5 spike.'], 'claim:resource_action'],
    ['a credit item (recommendations are about spike days only)', ['[E1] Review the Nov 13 credit.'], 'evidence_tag'],
    ['a reserved-instance recommendation', ['[E2] Buy Reserved Instances after the Nov 5 spike.'], 'claim:pricing_commitment'],
  ])('recommendations: rejects %s', (_name, lines, code) => {
    expect(checkEvidenceLines(lines, facts, 'recommendations')).toEqual({ rejected: expect.arrayContaining([code]) });
  });

  it('with no evidence, any line is rejected (nothing to base a risk on)', () => {
    const none = forecastFacts(mockForecast({ credit: false, spike: false }));
    expect(checkEvidenceLines(['[E1] Spend may rise.'], none, 'risks')).toEqual({ rejected: ['no_evidence', 'evidence_tag'] });
    expect(checkEvidenceLines([], none, 'risks')).toEqual({ lines: [] });
  });
});

describe('templates', () => {
  const shapes = {
    'credit + spike': mockForecast(),
    'credit only': mockForecast({ spike: false }),
    'spike only': mockForecast({ credit: false }),
    none: mockForecast({ credit: false, spike: false }),
    'several credit and spike days': (() => {
      const f = mockForecast();
      f.historicalData[20] = { ...f.historicalData[20], value: -0.25 };
      f.historicalData[30] = { ...f.historicalData[30], value: 2.5 };
      return f;
    })(),
    'a sub-half-cent projection': { ...mockForecast(), predicted30Day: 0.003, predicted90Day: 0.004 } as CostForecast,
  };

  it.each(Object.entries(shapes))('%s: the template text passes its own checks', (_name, f) => {
    const x = forecastFacts(f);
    expect(checkSummary(templateSummary(x), x)).toEqual([]);
    const tag = (lines: string[], kind: string[]) => lines.map((l, i) => `[${x.evidence.filter((e) => kind.includes(e.kind))[i].id}] ${l}`);
    expect(checkEvidenceLines(tag(templateRisks(x), ['credit', 'spike']), x, 'risks')).toEqual({ lines: templateRisks(x) });
    expect(checkEvidenceLines(tag(templateRecommendations(x), ['spike']), x, 'recommendations')).toEqual({ lines: templateRecommendations(x) });
  });

  it('the summary says what was used and projected, from the facts', () => {
    expect(templateSummary(facts)).toBe('Your net spend averaged $0.61 a day over the last 86 finished days (Sep 4 – Nov 28), after credits and refunds. '
      + 'The next 30 days (Nov 30 – Dec 29) are projected at an estimated $19.47, and the next 90 days at $58.20; the projection is never shown below $0. '
      + 'One day (Nov 13) ended below $0 because of credits or refunds.');
  });

  it('a sub-half-cent projection is "$0.00" in the summary, never "<$0.01" or "—"', () => {
    const x = forecastFacts(shapes['a sub-half-cent projection']);
    expect(templateSummary(x)).toContain('projected at an estimated $0.00, and the next 90 days at $0.00');
  });

  it('risks and recommendations: one per evidence item, none without evidence', () => {
    expect(templateRisks(facts)).toEqual([
      'One day (Nov 13) ended below $0 because of credits or refunds (−$0.08). The projection is built on this net history, so spend may be higher if credits stop.',
      'A single spike day (Nov 5, $1.38) was more than twice the daily average ($0.61).',
    ]);
    expect(templateRecommendations(facts)).toEqual(['Review the Nov 5 spike in Costs to see which service caused it.']);
    const none = forecastFacts(shapes.none);
    expect([templateRisks(none), templateRecommendations(none)]).toEqual([[], []]);
  });
});

describe('ForecastAIService', () => {
  const service = new ForecastAIService();

  it('a model answer that passes every check is used, marked as the model\'s', async () => {
    answer('SUMMARY: Your net spend averaged about $0.61 a day over the last 86 finished days. The next 30 days come to about $19.47.\nRISKS:\n- [E1] One day (Nov 13) ended below $0 because of a credit.\nRECOMMENDATIONS:\n- [E2] Review the Nov 5 spike in Costs.');
    const f = await service.analyzeForecast(mockForecast());
    expect(f.aiSummarySource).toBe('model');
    expect(f.aiSummary).toBe('Your net spend averaged about $0.61 a day over the last 86 finished days. The next 30 days come to about $19.47.');
    expect(f.aiRisks).toEqual(['One day (Nov 13) ended below $0 because of a credit.']);
    expect(f.aiRecommendations).toEqual(['Review the Nov 5 spike in Costs.']);
  });

  it('a summary with an amount that is not in the forecast is replaced by the template', async () => {
    answer('SUMMARY: The next 30 days come to about $25.00.\nRISKS:\nRECOMMENDATIONS:\n');
    const f = await service.analyzeForecast(mockForecast());
    expect(f.aiSummarySource).toBe('template');
    expect(f.aiSummary).toBe(templateSummary(facts));
    expect(f.aiSummary).not.toContain('$25.00');
  });

  it('a summary with an unsupported claim is replaced; risks with invented conditions are replaced by the evidence template', async () => {
    answer('SUMMARY: Costs are growing with 85% confidence.\nRISKS:\n- [E1] Lambda costs are accelerating.\n- Your RDS instance is near capacity.\nRECOMMENDATIONS:\n- [E2] Rightsize EC2 to save $40.00 a month.');
    const f = await service.analyzeForecast(mockForecast());
    expect(f.aiSummarySource).toBe('template');
    expect(f.aiRisks).toEqual(templateRisks(facts));
    expect(f.aiRecommendations).toEqual(templateRecommendations(facts));
    expect(JSON.stringify(f)).not.toMatch(/Lambda|RDS|EC2|\$40\.00|85%/);
  });

  it('no evidence: invented risks and recommendations become the empty state, never filler', async () => {
    answer('SUMMARY: Your net spend averaged about $0.61 a day.\nRISKS:\n- High volatility may cause overruns.\nRECOMMENDATIONS:\n- Set budget alerts at 75% and 90%.\n- Review Reserved Instances.');
    const f = await service.analyzeForecast(mockForecast({ credit: false, spike: false }));
    expect(f.aiRisks).toEqual([]);
    expect(f.aiRecommendations).toEqual([]);
  });

  it('a failed model call: the whole template, from the forecast', async () => {
    runModelMock.mockResolvedValue({ ok: false, reason: 'error_server' });
    const f = await service.analyzeForecast(mockForecast());
    expect(f).toMatchObject({ aiSummary: templateSummary(facts), aiSummarySource: 'template', aiRisks: templateRisks(facts), aiRecommendations: templateRecommendations(facts) });
  });

  it('a missing summary section is the template, not "Forecast analysis pending"', async () => {
    answer('RISKS:\nRECOMMENDATIONS:\n');
    const f = await service.analyzeForecast(mockForecast());
    expect(f.aiSummarySource).toBe('template');
    expect(f.aiSummary).not.toMatch(/pending/i);
  });

  it('the prompt carries the facts as the checks read them, and no confidence, volatility, growth or year figure', async () => {
    answer('SUMMARY: x');
    await service.analyzeForecast(mockForecast());
    const prompt: string = runModelMock.mock.calls[0][2].messages[0].content;
    expect(prompt).toContain('Average daily net spend (after credits and refunds): $0.61 a day');
    expect(prompt).toContain('Projected next 30 days (Nov 30 – Dec 29): $19.47');
    expect(prompt).toContain('Projected next 90 days (Nov 30 – Feb 27): $58.20');
    expect(prompt).toContain('[E1] credit days (net below $0 because of credits or refunds): 1; Nov 13 −$0.08');
    expect(prompt).not.toMatch(/Confidence|Volatility|Growth Rate|Next Year/);
  });

  it('a rejected answer is logged with codes only, never the model text', async () => {
    answer('SUMMARY: SECRET-MARK $99.99\nRISKS:\nRECOMMENDATIONS:\n');
    await service.analyzeForecast(mockForecast());
    const logged = JSON.stringify((console.warn as jest.Mock).mock.calls);
    expect(logged).toContain('amount');
    expect(logged).not.toContain('SECRET-MARK');
  });
});
