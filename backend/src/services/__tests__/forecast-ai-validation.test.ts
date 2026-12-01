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
  factsForPrompt,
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

/** The mock with some days' net replaced ("2026-11-10": 0) and optional period totals. */
function withDays(days: Record<string, number>, base: CostForecast = mockForecast(), totals: Partial<Pick<CostForecast, 'predicted30Day' | 'predicted90Day'>> = {}): CostForecast {
  return {
    ...base,
    ...totals,
    historicalData: base.historicalData.map((p) => {
      const key = new Date(p.date).toISOString().slice(0, 10);
      return key in days ? { ...p, value: days[key] } : p;
    }),
  } as CostForecast;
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

  // Review N-3 (Q05): a credit day is at least one cent below $0; −$0.004 reads "$0.00" and is not a credit day.
  it('a day under half a cent below $0 is not a credit day; −$0.005 is', () => {
    expect(forecastFacts(withDays({ '2026-11-10': -0.004 }, mockForecast({ credit: false, spike: false }))).evidence).toEqual([]);
    expect(forecastFacts(withDays({ '2026-11-10': -0.005 }, mockForecast({ credit: false, spike: false }))).evidence)
      .toEqual([expect.objectContaining({ kind: 'credit', count: 1, date: '2026-11-10', amount: -0.005 })]);
  });

  // Review N-3 (Q06), re-ruled in F1 round 5: the spike rule's average counts days below $0 as $0, so a
  // net-negative average no longer decides it. Only when that average is $0 (no day above $0) is nothing a spike.
  it('spike evidence comes from the average counting days below $0 as $0, not from a net-negative average', () => {
    const days: Record<string, number> = {};
    for (let i = 0; i < 86; i++) days[new Date(Date.UTC(2026, 8, 4 + i)).toISOString().slice(0, 10)] = i % 10 === 0 ? 0.1 : -0.2;
    const x = forecastFacts(withDays(days, mockForecast({ credit: false, spike: false })));
    expect(x.average).toBeLessThan(0);
    expect(x.spikeAverage).toBeCloseTo(0.9 / 86, 12);
    expect(x.evidence.map((e) => [e.kind, e.count])).toEqual([['credit', 77], ['spike', 9]]);
    const allBelow: Record<string, number> = Object.fromEntries(Object.keys(days).map((d) => [d, -0.2]));
    const y = forecastFacts(withDays(allBelow, mockForecast({ credit: false, spike: false })));
    expect(y.spikeAverage).toBe(0);
    expect(y.evidence.map((e) => e.kind)).toEqual(['credit']);
  });

  // Review N-3 (Q12, backend side): the credit item names its LOWEST day first.
  it('with several credit days, the credit item names the lowest day', () => {
    const x = forecastFacts(withDays({ '2026-10-01': -0.05, '2026-11-20': -0.3 }));
    const credit = x.evidence.find((e) => e.kind === 'credit')!;
    expect(credit).toMatchObject({ count: 3, date: '2026-11-20', amount: -0.3 });
    expect(credit.amounts).toEqual([-0.3, -0.08, -0.05]);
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

  // Review N-3 (Q07): a year is checked too.
  it('a date with a year that is not the facts\' is rejected; the right year passes', () => {
    expect(checkSummary('A spike on Nov 5, 2019 raised spend.', facts)).toContain('date');
    expect(checkSummary('A spike on Nov 5, 2026 raised spend.', facts)).toEqual([]);
  });

  // Review N-3 (Q08): "<$0.01" stands only for a recorded fact that reads "<$0.01".
  it('"<$0.01" is rejected with no sub-cent fact, and accepted for a real sub-cent day', () => {
    expect(checkSummary('The lowest finished day was <$0.01.', forecastFacts(mockForecast({ credit: false, spike: false })))).toContain('amount');
    const subCent = forecastFacts(withDays({ '2026-11-10': 0.004 }, mockForecast({ credit: false, spike: false })));
    expect(checkSummary('The lowest finished day was <$0.01, on Nov 10.', subCent)).toEqual([]);
    // A −$0.004 day reads "$0.00", never "<$0.01".
    expect(checkSummary('The lowest finished day was <$0.01.', forecastFacts(withDays({ '2026-11-10': -0.004 }, mockForecast({ credit: false, spike: false }))))).toContain('amount');
  });
});

describe('signed amounts (review S-1)', () => {
  // The reviewer's probes (f1-review.md S-1), on the approved mock's facts.
  it.each([
    ['the average with its sign flipped (−$0.61 for +$0.61)', 'Your net spend averaged −$0.61 a day over the last 86 finished days.'],
    ['a negative projection', 'The next 30 days are projected at −$19.47.'],
    ['"$0.00" for a non-zero projection', 'The next 30 days are projected at $0.00.'],
    ['"$0.00" for a non-zero average', 'Your net spend averaged $0.00 a day over the last 86 finished days.'],
    ['a hyphen minus on a positive fact', 'Your net spend averaged -$0.61 a day.'],
    ['the sign after the "$"', 'Your net spend averaged $-0.61 a day.'],
    ['"−$0.00"', 'The lowest finished day was −$0.00.'],
  ])('rejects %s', (_name, text) => {
    expect(checkSummary(text, facts)).toContain('amount');
  });

  it('"$0.00" for an $18.57 projection is rejected; $18.57 itself passes', () => {
    const x = forecastFacts({ ...mockForecast(), predicted30Day: 18.5712, predicted90Day: 56.0123 } as CostForecast);
    expect(checkSummary('The next 30 days are projected at $0.00.', x)).toContain('amount');
    expect(checkSummary('The next 30 days are projected at $18.57.', x)).toEqual([]);
  });

  it('a positive amount never stands for a negative fact (a credit of "$0.08" for −$0.08)', () => {
    expect(checkSummary('The lowest finished day was $0.08, on Nov 13.', facts)).toContain('amount');
    expect(checkEvidenceLines(['[E1] One day (Nov 13) ended below $0 because of a credit ($0.08).'], facts, 'risks')).toEqual({ rejected: expect.arrayContaining(['amount']) });
  });

  it('valid signed formatting passes: true minus, hyphen minus, and the sign after the "$"', () => {
    for (const amount of ['−$0.08', '-$0.08', '$−0.08', '$-0.08']) {
      expect([amount, checkSummary(`The lowest finished day was ${amount}, on Nov 13.`, facts)]).toEqual([amount, []]);
      expect([amount, checkEvidenceLines([`[E1] One day (Nov 13) ended below $0 because of a credit (${amount}).`], facts, 'risks')]).toEqual([amount, { lines: [`One day (Nov 13) ended below $0 because of a credit (${amount}).`] }]);
    }
  });

  it('"$0.00" is accepted when a fact reads "$0.00": a projection under half a cent, or a real $0 day', () => {
    const tiny = forecastFacts({ ...mockForecast(), predicted30Day: 0.003, predicted90Day: 0.004 } as CostForecast);
    expect(checkSummary('The next 30 days are projected at $0.00.', tiny)).toEqual([]);
    // Even where "$0.00" is a fact, "−$0.00" is never how it reads.
    expect(checkSummary('The next 30 days are projected at −$0.00.', tiny)).toContain('amount');
    const zeroDay = forecastFacts(withDays({ '2026-11-10': 0 }, mockForecast({ credit: false, spike: false })));
    expect(checkSummary('The lowest finished day was $0.00, on Nov 10.', zeroDay)).toEqual([]);
  });

  it('"$0" written as a whole number stays allowed only as "never below $0"', () => {
    expect(checkSummary('The projection is never shown below $0.', facts)).toEqual([]);
    expect(checkSummary('The lowest finished day was −$0.', facts)).toContain('amount');
    for (const text of ['The next 30 days are projected at $0.', 'Your net spend averaged $0 a day.', 'The projection is floored at $0.', 'The lowest finished day was $0, on Nov 13.', 'The next 30 days are below $0k.']) {
      expect([text, checkSummary(text, facts)]).toEqual([text, expect.arrayContaining(['amount'])]);
    }
    // At the end of a sentence too, "below $0" is a credit claim when it is not the floor.
    expect(checkSummary('One day ended below $0.', facts)).toEqual([]);
    expect(checkSummary('One day ended below $0.', forecastFacts(mockForecast({ credit: false })))).toContain('claim:credit');
  });
});

/** A history with one real $0 day and no credit: "$0.00" is a fact (that day), but not the projection or the average. */
const zeroDayFacts = forecastFacts(withDays({ '2026-11-10': 0 }, mockForecast({ credit: false, spike: false })));

/** Every negative spelling the checks read, for one amount ("0.61"). */
const NEGATIVE = (n: string): Array<[string, string]> => [
  ['true minus', `−$${n}`], ['hyphen', `-$${n}`], ['en dash', `–$${n}`], ['"minus"', `minus $${n}`], ['"Minus", two spaces', `Minus  $${n}`], ['"minus about"', `minus about $${n}`],
  ['accounting parentheses', `($${n})`], ['−US$', `−US$${n}`], ['-US$', `-US$${n}`], ['–US$', `–US$${n}`], ['minus US$', `minus US$${n}`], ['(US$)', `(US$${n})`], ['sign after the "$"', `$−${n}`],
];

describe('negative spellings are negative amounts (re-check B-1)', () => {
  /** 86 finished days at −$0.61: the canonical average is −$0.61 a day. */
  const negative = forecastFacts({ ...mockForecast(), historicalData: mockForecast().historicalData.map((p) => ({ ...p, value: -0.61 })), predicted30Day: 0, predicted90Day: 0 } as unknown as CostForecast);
  const averaged = (amount: string) => `Your net spend averaged ${amount} a day over the last 86 finished days.`;

  it('the canonical average here is −$0.61', () => expect(recordedUsd(negative.average)).toBe('−$0.61'));

  it.each(NEGATIVE('0.61'))('%s: matches a −$0.61 average, never a $0.61 one', (_name, amount) => {
    expect(checkSummary(averaged(amount), negative)).toEqual([]);
    expect(checkSummary(averaged(amount), facts)).toContain('amount');
  });

  it('"$0.61" and "US$0.61" are positive: they match $0.61, never −$0.61', () => {
    for (const amount of ['$0.61', 'US$0.61']) {
      expect([amount, checkSummary(averaged(amount), facts)]).toEqual([amount, []]);
      expect([amount, checkSummary(averaged(amount), negative)]).toEqual([amount, expect.arrayContaining(['amount'])]);
    }
  });

  it.each(NEGATIVE('0.08'))('%s: a credit day keeps its sign', (_name, amount) => {
    expect(checkSummary(`The lowest finished day was ${amount}, on Nov 13.`, facts)).toEqual([]);
  });

  it.each(NEGATIVE('19.47'))('%s: a negative projection is never accepted, even where a −$19.47 day is a fact', (_name, amount) => {
    const x = forecastFacts(withDays({ '2026-11-13': -19.47 }));
    for (const f of [facts, x]) expect(checkSummary(`The next 30 days are projected at ${amount}.`, f)).not.toEqual([]);
    expect(checkSummary(`The lowest finished day was ${amount}, on Nov 13.`, x)).toEqual([]);
  });

  it.each(NEGATIVE('0.00'))('%s: there is no negative zero, for a $0.00 day or a $0.00 projection', (_name, amount) => {
    const zeroDay = forecastFacts(withDays({ '2026-11-10': 0 }, mockForecast({ credit: false, spike: false })));
    const tiny = forecastFacts({ ...mockForecast(), predicted30Day: 0.003, predicted90Day: 0.004 } as CostForecast);
    expect(checkSummary(`The lowest finished day was ${amount}, on Nov 10.`, zeroDay)).toContain('amount');
    expect(checkSummary(`The next 30 days are projected at ${amount}.`, tiny)).toContain('amount');
  });

  it('two signs, or a dash between words, are unreadable even for a negative fact', () => {
    for (const amount of ['−$−0.08', 'minus −$0.08', '+ −$0.08', '- −$0.08', '+−$0.08', '- $0.08', '– $0.08', '—$0.08', 'negative $0.08', 'a credit ($0.08)']) {
      expect([amount, checkSummary(`The lowest finished day was ${amount}, on Nov 13.`, facts)]).toEqual([amount, expect.arrayContaining(['amount'])]);
    }
  });

  it('"minus" in ordinary prose is not a money claim', () => {
    expect(checkSummary('Net spend is usage minus credits and refunds. Your net spend averaged $0.61 a day.', facts)).toEqual([]);
    expect(checkSummary('Your net spend (usage minus credits) averaged $0.61 a day.', facts)).toEqual([]);
  });
});

describe('a sign written any other way is never read as the positive amount (re-check B-1)', () => {
  const DASHES: Array<[string, string]> = [
    ['hyphen U+2010', '\u2010'], ['non-breaking hyphen U+2011', '\u2011'], ['figure dash U+2012', '\u2012'], ['en dash U+2013', '\u2013'], ['em dash U+2014', '\u2014'],
    ['horizontal bar U+2015', '\u2015'], ['superscript minus U+207B', '\u207B'], ['small hyphen U+FE63', '\uFE63'], ['full-width hyphen U+FF0D', '\uFF0D'], ['modifier minus U+02D7', '\u02D7'],
  ];
  it.each(DASHES)('%s before, after or with a space before the "$", and after the amount', (_name, d) => {
    for (const amount of [`${d}$0.61`, `${d} $0.61`, `$${d}0.61`, `$0.61${d}`, `${d}about $0.61`]) {
      expect([amount, checkSummary(`Your net spend averaged ${amount} a day over the last 86 finished days.`, facts)]).not.toEqual([amount, []]);
    }
    expect(checkSummary(`The next 30 days are projected at ${d}$19.47.`, facts)).not.toEqual([]);
    expect(checkSummary(`The lowest finished day was ${d}$0.00, on Nov 10.`, zeroDayFacts)).not.toEqual([]);
  });

  it.each([
    'Your net spend averaged minus $0.61 a day.',
    'Your net spend averaged minus about $0.61 a day.',
    'Your net spend averaged negative $0.61 a day.',
    'Your net spend averaged a negative amount, $0.61 a day.',
    'Your net spend averaged ($0.61) a day.',
    'Your net spend averaged ( $0.61 ) a day.',
    'Your net spend averaged [$0.61] a day.',
    'Your net spend averaged -US$0.61 a day.',
    'Your net spend averaged −US$0.61 a day.',
    'Your net spend averaged US−$0.61 a day.',
    'Your net spend averaged AU$0.61 a day.',
    'Your net spend averaged 86 dollars a day.',
    'Your net spend averaged 30 cents a day.',
    'The next 30 days are projected at 30$19.47.',
    'The next 30 days are projected at −, $19.47.',
    'Your net spend averaged -USD $0.61 a day.',
    'Your net spend averaged $0.61- a day.',
    'Your net spend averaged $0.61 − a day.',
    'Your net spend averaged −\u200B$0.61 a day.',
    'Your net spend averaged −\u2060$0.61 a day.',
    'Your net spend averaged −~$0.61 a day.',
    'Your net spend averaged −_$0.61_ a day.',
    'Your net spend averaged −−$0.61 a day.',
    'Your net spend averaged - −$0.61 a day.',
    'Your net spend averaged +$0.61 a day.',
    'Your net spend averaged \u00B1$0.61 a day.',
    'Your net spend averaged \uFF040.61 a day.',
    'Your net spend averaged $0.61 a day below $0.',
    'Your net spend averaged below $0.',
    'Your net spend averaged $0.61 in credits.',
    'The next 30 days are projected at minus $19.47.',
    'The next 30 days are projected at –$19.47.',
    'The next 30 days are projected at \u2011$19.47.',
    'The next 30 days are projected at −US$19.47.',
    'The next 30 days are projected at $19.47 CR.',
    'The next 30 days are projected as a loss, $19.47.',
    'The next 30 days are projected as a net credit, $19.47.',
    'The next 30 days are projected at less $19.47.',
    'The next 30 days are projected at a loss of $19.47.',
    'The next 30 days are projected at a surplus of about $19.47.',
    'Your net spend averaged a refund of $0.61 a day.',
    'Your net spend averaged – about $0.61 a day.',
    'The next 30 days are projected at a credit of $19.47.',
    'The next 30 days are projected at $19.47 below zero.',
    'The next 30 days are projected to be negative.',
    'The next 30 days are projected to end below $0.',
  ])('rejects "%s"', (text) => {
    expect(checkSummary(text, facts)).not.toEqual([]);
  });

  it.each(['Your net spend averaged ($0.61) a day.', 'Your net spend averaged a negative amount, $0.61 a day.', 'Your net spend averaged $0.61- a day.', 'Your net spend averaged −US$0.61 a day.', 'Your net spend averaged –$0.61 a day.', 'Your net spend averaged minus $0.61 a day.'])('by the amount check itself: "%s"', (text) => {
    expect(checkSummary(text, facts)).toContain('amount');
  });

  it('an unlisted character is rejected by name', () => {
    expect(checkSummary('Your net spend averaged −\u200B$0.61 a day.', facts)).toContain('character');
  });

  it('risk lines too', () => {
    for (const amount of ['–$1.38', 'minus $1.38', '\u2011$1.38', '$1.38-']) {
      expect([amount, checkEvidenceLines([`[E2] A single spike day (Nov 5) reached ${amount}.`], facts, 'risks')]).toEqual([amount, { rejected: expect.any(Array) }]);
    }
  });

  // R08 / G04, N-4: there is no negative "<$0.01". G13 / R07: "<$0.01" is not "$0.00".
  it('"−<$0.01", "<−$0.01" and "$0.00" are rejected where "<$0.01" is a fact; "<$0.01" passes', () => {
    const subCent = forecastFacts(withDays({ '2026-11-10': 0.004 }, mockForecast({ credit: false, spike: false })));
    for (const amount of ['−<$0.01', '-<$0.01', '–<$0.01', '<−$0.01', '<-$0.01', '<$-0.01', '<$−0.01', '$0.00', '$0.01', '<$0.02', '<$0.001']) {
      expect([amount, checkSummary(`The lowest finished day was ${amount}, on Nov 10.`, subCent)]).toEqual([amount, expect.arrayContaining(['amount'])]);
    }
    expect(checkSummary('The lowest finished day was <$0.01, on Nov 10.', subCent)).toEqual([]);
    expect(checkSummary('The next 30 days are projected at <$0.01.', subCent)).toContain('amount_role');
  });

  it.each(['$19.47 million', '$19.47k', '$19.47 k', '$19.47M', '$19.47-million', '$19.47 thousand', '$19.47 bn', '$19.47 x 10', '$19.47 times 3', '$19.47,000', '$19.47.5', '$1,9.47', '$019.47', '19.47 dollars', '$19.47 billion', '€19.47', 'USD 19.47'])('rejects a scale, another currency or bad digits: %s', (amount) => {
    expect(checkSummary(`The next 30 days are projected at ${amount}.`, facts)).not.toEqual([]);
  });

  it('a thousands separator in the right place passes', () => {
    const large = forecastFacts({ ...mockForecast(), predicted30Day: 60919.92, predicted90Day: 182000.5 } as CostForecast);
    expect(checkSummary('The next 30 days are projected at $60,919.92, and the next 90 days at $182,000.50.', large)).toEqual([]);
    expect(checkSummary('The next 30 days are projected at $60919.92.', large)).toEqual([]);
    expect(checkSummary('The next 30 days are projected at $609,19.92.', large)).toContain('amount');
  });
});

describe('every amount is the figure of what it is said to be (re-check B-2)', () => {
  it.each([
    ['a credit day as the 30-day projection', 'The next 30 days are projected at −$0.08.'],
    ['the average as the 30-day projection', 'The next 30 days are projected at $0.61.'],
    ['a spike day as the 30-day projection', 'The next 30 days are projected at $1.38.'],
    ['a credit day as the 90-day projection', 'The next 90 days are projected at −$0.08.'],
    ['a credit day as the average', 'Your net spend averaged −$0.08 a day over the last 86 finished days.'],
    ['a credit day as the average, after the history used', 'Your net spend averaged, over the last 86 finished days (Sep 4 – Nov 28), −$0.08.'],
    ['the 30-day projection as the average', 'Your net spend averaged $19.47 a day.'],
    ['the average as the history total', 'Over the last 86 finished days you spent $0.61.'],
    ['a credit day as the history total', 'The last 86 finished days (Sep 4 – Nov 28) came to −$0.08.'],
    ['a projection by its dates', 'From Nov 30 to Dec 29, net spend is −$0.08.'],
    ['a projection with no window', 'We project −$0.08.'],
    ['a true total with no window', 'The projection is $19.47.'],
    ['a 90-day total for a window said another way', 'The next 30 (thirty) days are projected at $58.20.'],
    ['both windows for one amount', 'The next 30 and 90 days are projected at $58.20.'],
    ['both windows for the 30-day total', 'The next 30 and 90 days are projected at $19.47.'],
    ['the 30-day total for a second window', 'The next 30 days are projected at $19.47 over the next 90 days.'],
    ['the 30-day total as the 90-day projection', 'The next 90 days are projected at $19.47.'],
    ['the 90-day total as the 30-day projection', 'The next 30 days are projected at $58.20.'],
    ['the history total by the projection dates', `From Nov 30 to Dec 29, net spend is ${recordedUsd(facts.total)}.`],
    ['an amount across two windows', 'The next 30 days are projected at $58.20 over the next 90 days.'],
    ['a second figure for one window', 'The next 30 days are projected at $19.47, perhaps −$0.08.'],
    ['a range over one window', 'The next 30 days are projected at $19.47 to $58.20.'],
    ['a low end for the projection', 'The next 30 days are projected at $19.47, with the lowest day at −$0.08.'],
    ['the window total as a daily rate', 'The next 30 days are projected at $19.47 a day.'],
    ['the average as a projected daily rate', 'You will spend $0.61 a day over the next 30 days.'],
    ['the average as the projected rate, no verb', 'At $0.61 a day over the next 30 days, spend is steady.'],
    ['the window total as an average', 'The next 30 days are projected at an average of $19.47.'],
    ['the window total as each day', 'Each of the next 30 days is projected at $19.47, every day of them $19.47.'],
    ['a window total as a week', 'The next 30 days are projected at $19.47 a week.'],
    ['the 90-day total as a month', 'The next 90 days are projected at $58.20 a month.'],
    ['the 90-day month figure as the 90-day total', 'The next 90 days are projected at $19.40.'],
    ['the 90-day month figure in a 30-day sentence', 'The next 30 days come to $19.47, about $19.40 a month.'],
    ['a highest day as the lowest', 'The lowest finished day was $1.38, on Nov 5.'],
    ['a lowest day as the highest', 'The highest finished day was −$0.08, on Nov 13.'],
    ['an amount with no meaning', 'Note: −$0.08.'],
    ['an abbreviated month is not a sentence end', 'The next 30 days (Nov. 30 – Dec. 29) are projected at $58.20.'],
    ['a ";" does not end the window', 'Here are the next 30 days; we see $58.20.'],
    ['the window in the sentence before', 'Consider the next 30 days. It comes to $58.20.'],
    ['a dash in the window', 'The 30–day projection is $58.20.'],
    ['a window in words', 'The next thirty days are projected at −$0.08.'],
  ])('rejects %s', (_name, text) => {
    expect(checkSummary(text, facts)).toContain('amount_role');
  });

  it('the correct 30-day and 90-day figures pass', () => {
    expect(checkSummary('The next 30 days are projected at $19.47.', facts)).toEqual([]);
    expect(checkSummary('The next 90 days are projected at $58.20.', facts)).toEqual([]);
  });

  it('a whole-dollar amount is never accepted, even when the figure is whole ("$300", "$0")', () => {
    const whole = forecastFacts({ ...mockForecast(), predicted30Day: 300, predicted90Day: 900 } as CostForecast);
    expect(checkSummary('The next 30 days are projected at $300.00.', whole)).toEqual([]);
    expect(checkSummary('The next 30 days are projected at $300.', whole)).toContain('amount');
    const zero = forecastFacts({ ...mockForecast(), predicted30Day: 0, predicted90Day: 0 } as CostForecast);
    expect(checkSummary('The next 30 days are projected at $0.00.', zero)).toEqual([]);
    expect(checkSummary('The next 30 days are projected at $0.', zero)).toContain('amount');
  });

  it('a "<$0.01" day never makes the projection or the average "$0.00"', () => {
    const subCent = forecastFacts(withDays({ '2026-11-10': 0.004 }, mockForecast({ credit: false, spike: false })));
    expect(checkSummary('The next 30 days are projected at $0.00.', subCent)).toContain('amount');
    expect(checkSummary('Your net spend averaged $0.00 a day.', subCent)).toContain('amount');
  });

  it('a real $0 day never makes the projection or the average "$0.00" (the original S-1 statement)', () => {
    expect(checkSummary('The next 30 days are projected at $0.00.', zeroDayFacts)).toEqual(['amount_role']);
    expect(checkSummary('Your net spend averaged $0.00 a day over the last 86 finished days.', zeroDayFacts)).toEqual(['amount_role']);
    expect(checkSummary('The lowest finished day was $0.00, on Nov 10.', zeroDayFacts)).toEqual([]);
  });

  it.each(['The next 30 days are projected at zero.', 'The next 30 days will cost nothing.', 'The next 30 days will be free.', 'No spend is projected for the next 30 days.'])('"$0" in words is rejected: %s', (text) => {
    expect(checkSummary(text, facts)).toContain('claim:zero');
  });

  it('a negative projection that happens to be minus the window total is rejected for its sign (G12)', () => {
    const x = forecastFacts(withDays({ '2026-11-13': -19.47 }));
    expect(checkSummary('The next 30 days are projected at −$19.47.', x)).toEqual(['amount_role']);
  });

  it('risk lines: no projection, and the average only as the average', () => {
    for (const line of ['[E1] The next thirty days are projected at −$0.08.', '[E1] The projection is −$0.08.', '[E2] Spend averaged $1.38 a day.', '[E1] Spend averaged −$0.08 a day.', '[E1] The daily average (−$0.08) is low.']) {
      expect([line, checkEvidenceLines([line], facts, 'risks')]).toEqual([line, { rejected: expect.arrayContaining(['amount_role']) }]);
    }
  });

  // Truthful text the model is likely to write, and must not lose (N-6: the first line).
  it.each([
    'We expect $19.47 over the next 30 days and $58.20 over the next 90 days.',
    'Your average daily net spend was $0.61 over the last 86 finished days (Sep 4 – Nov 28). The projected spend for the next 30 days (Nov 30 – Dec 29) is $19.47.',
    'Over the last 86 finished days, net spend averaged $0.61 per day, which projects to an estimated $19.47 over the next 30 days.',
    'Based on 86 finished days averaging **$0.61 a day**, the next 30 days are projected at $19.47; the projection is never below $0.',
    'At the daily average of $0.61, the next 30 days come to about $19.47 (an estimate).',
    'The 30-day projection is $19.47 and the 90-day projection is $58.20.',
    'The forecast uses 86 finished days averaging $0.61 a day.',
    '$19.47 is projected for the next 30 days.',
    'The next 30 days (Nov. 30 – Dec. 29) are projected at $19.47.',
    'The next thirty days are projected at ~$19.47.',
    'The lowest finished day was −$0.08 on Nov 13 and the highest was $1.38 on Nov 5.',
    'The lowest and highest finished days were −$0.08 and $1.38.',
    'Daily net spend ranged from −$0.08 on Nov 13 to $1.38 on Nov 5.',
    'One day was negative (−$0.08, Nov 13) because of a credit.',
    'The projection can’t go below zero.',
  ])('accepts "%s"', (text) => {
    expect(checkSummary(text, facts)).toEqual([]);
  });

  it('accepts the history total as the total', () => {
    const total = recordedUsd(facts.total);
    expect(checkSummary(`Net spend over the last 86 finished days totalled ${total}.`, facts)).toEqual([]);
  });

  it('a negative average is stated with its sign, and a sub-cent one as "<$0.01"', () => {
    const negative = forecastFacts({ historicalData: [1, 2].map((d) => ({ date: utc(`2026-11-0${d}`), value: -0.5, actual: true })), forecastStartDate: utc('2026-11-04'), predicted30Day: 0, predicted90Day: 0 } as unknown as CostForecast);
    expect(checkSummary('Your net spend averaged −$0.50 a day over the last 2 finished days. The next 30 days are projected at $0.00.', negative)).toEqual([]);
    expect(checkSummary('Your net spend averaged $0.50 a day over the last 2 finished days.', negative)).toContain('amount');
    expect(checkSummary('Your net spend averaged $0.00 a day over the last 2 finished days.', negative)).toEqual(['amount_role']);
  });
});

describe('an amount given to a named day is that exact day\'s own (round 4)', () => {
  /** Two credit days (Nov 13 −$0.08, Nov 20 −$0.30) and two spike days (Nov 5 $1.38, Oct 3 $2.50). */
  const several = forecastFacts(withDays({ '2026-11-20': -0.3, '2026-10-03': 2.5 }));
  /** Every reading below is of the canonical finished history, never a list of its own. */
  const own = (day: string, x = facts) => recordedUsd(x.finishedAmounts.get(day)!);

  it('the finished amounts are the canonical history\'s own days: filled days are not in it', () => {
    const f = mockForecast();
    f.historicalData[10] = { ...f.historicalData[10], value: 9, actual: false };
    const x = forecastFacts(f);
    const actual = f.historicalData.filter((p) => p.actual !== false);
    expect([...x.finishedAmounts]).toEqual(actual.map((p) => [new Date(p.date).toISOString().slice(0, 10), p.value]));
    expect(x.finishedAmounts.has('2026-09-14')).toBe(false);
    expect([...x.finishedAmounts.values()].reduce((a, b) => a + b, 0)).toBeCloseTo(x.total, 9);
  });

  it('1. the exact day\'s own amount is accepted', () => {
    expect([own('2026-11-05'), own('2026-11-13')]).toEqual(['$1.38', '−$0.08']);
    for (const text of ['Nov 13 was −$0.08.', 'Nov 5 was $1.38.', 'On Nov 5, net spend was $1.38.', 'A spike day (Nov 5, $1.38) stood out.', 'The Nov 5 spike reached $1.38.', 'The lowest finished day was −$0.08, on Nov 13.', 'Spend peaked at $1.38 on Nov 5.', 'The lowest finished day was −$0.08. It was Nov 13.']) {
      expect([text, checkSummary(text, facts)]).toEqual([text, []]);
    }
    for (const [day, text] of [['2026-11-13', 'Nov 13'], ['2026-11-20', 'Nov 20'], ['2026-11-05', 'Nov 5'], ['2026-10-03', 'Oct 3']]) {
      expect([text, checkSummary(`${text} was ${own(day, several)}.`, several)]).toEqual([text, []]);
    }
  });

  it.each([
    ['the brief\'s sentence', 'Nov 5 was −$0.08.'],
    ['the reverse', 'Nov 13 was $1.38.'],
    ['after the amount', 'The lowest finished day was −$0.08, on Nov 5.'],
    ['in parentheses', 'One day was negative (−$0.08, Nov 5) because of a credit.'],
    ['in parentheses, date first', 'A spike day (Nov 5, −$0.08) stood out.'],
    ['as an adjective', 'The Nov 5 spike reached −$0.08.'],
    ['opening the sentence', 'On Nov 5, the lowest finished day was −$0.08.'],
    ['after a reason', 'The lowest finished day was −$0.08 because of a credit on Nov 5.'],
    ['swapped, both named', 'The lowest finished day was −$0.08 on Nov 5 and the highest was $1.38 on Nov 13.'],
    ['a range with its days swapped', 'Daily net spend ranged from −$0.08 on Nov 5 to $1.38 on Nov 13.'],
    ['two days, the amounts in the other order', 'Nov 13 and Nov 5 were spike days of $1.38 and −$0.08.'],
    ['a second amount with no day of its own', 'Nov 5 was $1.38, a credit of −$0.08.'],
    ['the sentence after', 'The lowest finished day was −$0.08. It was Nov 5.'],
    ['"that"', 'The lowest finished day was −$0.08. That was Nov 5.'],
    ['the sentence before', 'Nov 5 stood out. A single spike day reached −$0.08.'],
    ['a heading', 'On Nov 5. The lowest finished day was −$0.08.'],
    ['an abbreviation that is not a sentence end', 'Nov 5 was approx. the lowest day, −$0.08.'],
    ['in markdown', '**Nov 5** was a day with a credit of −$0.08.'],
    ['a no-break space', 'Nov 5 was −$0.08.'],
    ['the average as a day', 'Nov 5 was at the daily average of $0.61.'],
    ['the average on a day', 'Your net spend averaged $0.61 a day on Nov 5.'],
    ['the average opening with a day', 'On Nov 5, net spend averaged $0.61 a day.'],
    ['the history total as its last day', `On Nov 28 you spent ${recordedUsd(facts.total)}.`],
    ['a credit day beside "above the average"', 'Nov 13 was above the daily average ($0.61).'],
    ['"twice the average" for a day that is not', 'Nov 13 was more than twice the daily average ($0.61).'],
    ['"e.g." that is not a sentence end', 'Nov 5 was a notable day, e.g. the lowest day was −$0.08.'],
    ['the sentence before, a longer one', 'Nov 5 stood out from all the others. One credit day reached −$0.08.'],
    ['the sentence after, not a pronoun', 'One credit day of −$0.08 stands out. We see Nov 5 as the cause.'],
    ['a reason before the next amount', 'The lowest finished day was −$0.08 because of a credit on Nov 5 and the highest was $1.38.'],
    ['the average because of a day', 'Your net spend averaged $0.61 a day because of Nov 5.'],
    ['the average, day in parentheses', 'Your net spend averaged $0.61 a day (Nov 5).'],
    ['two days that are not a span', `Sep 4 and Nov 28 totalled ${recordedUsd(facts.total)}.`],
    ['"below $0" for a day that was not', 'Nov 5 ended below $0.'],
  ])('2. another day\'s amount is rejected: %s', (_name, text) => {
    expect(checkSummary(text, facts)).not.toEqual([]);
    expect(checkSummary(text, facts)).toContain('date_amount');
  });

  it('2. with several credit and spike days, each amount only on its own day', () => {
    const days = ['2026-11-13', '2026-11-20', '2026-11-05', '2026-10-03'];
    const named: Record<string, string> = { '2026-11-13': 'Nov 13', '2026-11-20': 'Nov 20', '2026-11-05': 'Nov 5', '2026-10-03': 'Oct 3' };
    for (const day of days) for (const other of days) {
      const result = checkSummary(`${named[day]} was ${own(other, several)}.`, several);
      expect([day, other, result]).toEqual([day, other, day === other ? [] : ['date_amount']]);
    }
    for (const line of ['[E1] Nov 13 ended at −$0.30.', '[E1] The lowest credit day was −$0.30 on Nov 13.', '[E2] Nov 5 reached $2.50.']) {
      expect([line, checkEvidenceLines([line], several, 'risks')]).toEqual([line, { rejected: ['date_amount'] }]);
    }
    expect(checkEvidenceLines(['[E1] Nov 20 ended at −$0.30.', '[E2] Oct 3 reached $2.50.'], several, 'risks')).toEqual({ lines: ['Nov 20 ended at −$0.30.', 'Oct 3 reached $2.50.'] });
  });

  it('3. an amount that is no fact, for a day that exists, is rejected', () => {
    for (const amount of ['$4.20', '−$0.09', '$1.39', '$0.08', '−$1.38', '$0.00', '<$0.01']) {
      for (const day of ['Nov 5', 'Nov 13']) expect([day, amount, checkSummary(`${day} was ${amount}.`, facts)]).not.toEqual([day, amount, []]);
    }
  });

  it('4. a day outside the finished history is rejected, with any fact\'s amount', () => {
    // Before the history, still updating, today, the ends of the two windows, after them, and no such day.
    for (const day of ['Sep 3', 'Nov 29', 'Nov 30', 'Dec 29', 'Feb 27', 'Mar 15', 'Nov 31', 'Feb 30']) {
      for (const amount of ['−$0.08', '$1.38', '$0.61', '$19.47', '$58.20']) {
        for (const text of [`${day} was one day of ${amount}.`, `The lowest finished day was ${amount}, on ${day}.`, `On ${day} the next 30 days are projected at ${amount}.`]) {
          expect([text, checkSummary(text, facts)]).toEqual([text, expect.arrayContaining(['date'])]);
        }
      }
    }
  });

  it('4. a filled (estimated) day is not a finished day', () => {
    const f = withDays({ '2026-11-20': -0.3 });
    const filled = { ...f, historicalData: f.historicalData.map((p) => (new Date(p.date).toISOString().slice(0, 10) === '2026-11-20' ? { ...p, actual: false } : p)) } as CostForecast;
    expect(checkSummary('The lowest finished day was −$0.30, on Nov 20.', forecastFacts(f))).toEqual([]);
    expect(checkSummary('The lowest finished day was −$0.08, on Nov 20.', forecastFacts(filled))).toContain('date');
    // Where a filled day's date is one the text may name, its amount is still not a fact.
    expect(checkSummary('Sep 4 was the lowest day at $0.61.', forecastFacts({ ...filled, historicalData: filled.historicalData.map((p, i) => (i === 0 ? { ...p, actual: false } : p)) } as CostForecast))).toContain('date');
  });

  it.each(NEGATIVE('0.08'))('5. %s: accepted on its own day, rejected on another and as a positive day', (_name, amount) => {
    expect(checkSummary(`Nov 13 was ${amount}.`, facts)).toEqual([]);
    expect(checkSummary(`Nov 5 was ${amount}.`, facts)).toEqual(['date_amount']);
    const positive = forecastFacts(withDays({ '2026-11-13': 0.08 }));
    expect(checkSummary(`Nov 13 was ${amount}.`, positive)).not.toEqual([]);
  });

  it('5. a positive amount is never a negative day\'s, nor a negative one a positive day\'s', () => {
    const both = forecastFacts(withDays({ '2026-11-13': -1.38 }));
    expect(checkSummary('Nov 13 was −$1.38.', both)).toEqual([]);
    expect(checkSummary('Nov 5 was $1.38.', both)).toEqual([]);
    expect(checkSummary('Nov 13 was $1.38.', both)).toEqual(['date_amount']);
    expect(checkSummary('Nov 5 was −$1.38.', both)).toEqual(['date_amount']);
  });

  it('a "$0.00" and a "<$0.01" day keep their own text on their own day', () => {
    const x = forecastFacts(withDays({ '2026-11-10': 0.004 }, mockForecast({ credit: false })));
    expect(checkSummary('The lowest finished day was <$0.01, on Nov 10.', x)).toEqual([]);
    expect(checkSummary('The lowest finished day was <$0.01, on Nov 5.', x)).toEqual(['date_amount']);
    expect(checkSummary('The lowest finished day was $0.00, on Nov 10.', zeroDayFacts)).toEqual([]);
    expect(checkSummary('The lowest finished day was $0.00, on Nov 28.', zeroDayFacts)).toEqual(['date_amount']);
  });

  it('"more than twice the daily average" needs a day above twice it, not just above it', () => {
    const x = forecastFacts(withDays({ '2026-11-13': -2 }));
    expect([recordedUsd(x.average), own('2026-11-28', x)]).toEqual(['$0.59', '$0.61']);
    expect(checkSummary('Nov 28 was more than twice the daily average ($0.59).', x)).toEqual(['date_amount']);
    expect(checkSummary('Nov 28 was above the daily average ($0.59).', x)).toEqual([]);
    expect(checkSummary('Nov 5 was more than twice the daily average ($0.59).', x)).toEqual([]);
  });

  it.each([
    ['a finished day\'s amount as the 30-day projection', 'On Nov 13 the next 30 days are projected at −$0.08.', 'amount_role'],
    ['a finished day\'s amount as the 90-day projection', 'On Nov 5 the next 90 days are projected at $1.38.', 'amount_role'],
    ['the 30-day total as a day\'s amount', 'Nov 5 was $19.47.', 'amount_role'],
    ['the 30-day total on the window\'s last day', 'The next 30 days are projected at $19.47 on Dec 29.', 'date'],
    ['the right total, opening with a finished day', 'On Nov 5, the next 30 days are projected at $19.47.', 'date_amount'],
    ['the 30-day total over the 90-day dates', 'The next 30 days (Nov 30 – Feb 27) are projected at $19.47.', 'date_amount'],
    ['the 90-day total over the 30-day dates', 'The next 90 days (Nov 30 – Dec 29) are projected at $58.20.', 'date_amount'],
    ['the history\'s days with the projection\'s dates', 'Your net spend averaged $0.61 a day over the last 86 finished days (Nov 30 – Dec 29), and the next 30 days come to $19.47.', 'date_amount'],
    ['the average through another day', 'Through Nov 13, net spend averaged $0.61 a day.', 'date_amount'],
    ['the 30-day total over the history\'s dates', 'The next 30 days (Sep 4 – Nov 28) are projected at $19.47.', 'date_amount'],
    ['the 90-day total by the 30-day end', 'The next 90 days, through Dec 29, are projected at $58.20.', 'date_amount'],
    ['the average over other dates', 'Your net spend averaged $0.61 a day from Nov 5 to Nov 13.', 'date_amount'],
    ['the average since a day', 'Your net spend averaged $0.61 a day since Nov 13.', 'date_amount'],
    ['the average after a day', 'Spend after the Nov 5 spike averaged $0.61 a day.', 'date_amount'],
    ['the history total between two other days', `Between Nov 5 and Nov 13 you spent ${recordedUsd(facts.total)}.`, 'date_amount'],
    ['the average of the history said to be a day\'s', 'On Nov 5, spend averaged $0.61 a day over the last 86 finished days.', 'date_amount'],
  ])('6. a date never bypasses the window and average rules: %s', (_name, text, code) => {
    expect(checkSummary(text, facts)).toContain(code);
  });

  it.each([
    'The next 30 days (Nov 30 – Dec 29) are projected at $19.47, and the next 90 days (Nov 30 – Feb 27) at $58.20.',
    'From Nov 30 the next 30 days add up to $19.47.',
    'The next 30 days come to $19.47, from Nov 30 through Dec 29.',
    'Your net spend averaged $0.61 a day between Sep 4 and Nov 28.',
    'Through Nov 28, your net spend averaged $0.61 a day over 86 finished days.',
    'Your net spend averaged $0.61 a day over the last 86 finished days (Sep 4 – Nov 28), with a spike on Nov 5.',
    'Despite a spike on Nov 5, your net spend averaged $0.61 a day over the last 86 finished days.',
    'Despite a spike on Nov 5, the next 30 days are projected at $19.47.',
    'Your net spend averaged $0.61 a day, with a spike on Nov 5, and the next 30 days come to $19.47.',
    'The Nov 5 spike of $1.38 was more than twice the daily average ($0.61).',
    'The highest day was $1.38, on Nov 5. It was more than twice the daily average ($0.61).',
    'The lowest finished day was −$0.08 on Nov 13 and the highest was $1.38.',
    'One day (Nov 13) ended below $0. The highest day was $1.38.',
    'The next 30 days, from today, are projected at $19.47.',
    'Your net spend averaged $0.61 a day after credits and refunds.',
    'Nov 5 was $1.38, Nov 13 was −$0.08.',
    'Nov 5: $1.38, Nov 13: −$0.08.',
    'The lowest finished day was −$0.08 because of a credit on Nov 13 and the highest was $1.38 on Nov 5.',
    `You spent ${recordedUsd(facts.total)} between Sep 4 and Nov 28.`,
    'The highest day was $1.38 Nov 5.',
  ])('6. truthful text that names days beside the windows and averages still passes: %s', (text) => {
    expect(checkSummary(text, facts)).toEqual([]);
  });

  it.each(['Nov 13', 'November 13', 'Nov. 13', 'Nov 13th', 'Nov 13, 2026', 'November 13, 2026', 'November 13 2026'])('read as Nov 13: "%s"', (day) => {
    expect(checkSummary(`The lowest finished day was −$0.08, on ${day}.`, facts)).toEqual([]);
    expect(checkSummary(`The highest finished day was $1.38, on ${day}.`, facts)).toEqual(['date_amount']);
  });

  it.each(['13 Nov', '13 November', '13 Nov 2026', '13 November, 2026', '13th Nov', '13th of November', 'the 13th', 'Nov-13', 'Nov13', 'nov 13', 'NOV 13', '11/13', '11/13/2026', '2026-11-13', '13-Nov', 'November thirteenth', 'the thirteenth of November', 'the 13th of this month', 'Nov 13 \'26', 'Novem 13', '1 Nov 13'])('a form that is not read is rejected, never guessed: "%s"', (day) => {
    expect(checkSummary(`The lowest finished day was −$0.08, on ${day}.`, facts)).toContain('date');
  });

  it('a day-first date is rejected as a date even where its number is a count the text may use', () => {
    // 13 finished days: "13" alone would pass as a count.
    const x = forecastFacts({ historicalData: Array.from({ length: 13 }, (_v, i) => ({ date: new Date(Date.UTC(2026, 10, 1 + i)), value: i === 12 ? -0.08 : 0.61, actual: true })), forecastStartDate: utc('2026-11-15'), predicted30Day: 19.47, predicted90Day: 58.2 } as unknown as CostForecast);
    expect(checkSummary('The lowest finished day was −$0.08, on Nov 13.', x)).toEqual([]);
    for (const day of ['13 Nov', '13 November', 'Nov-13', 'nov 13']) expect([day, checkSummary(`The lowest finished day was −$0.08, on ${day}.`, x)]).toEqual([day, ['date']]);
    expect(checkSummary('Nov 1 to 13 had one credit day of −$0.08.', x)).toContain('date');
  });

  it('a year that is not the day\'s own is rejected, with or without an amount', () => {
    for (const year of [2019, 2025, 2027]) {
      expect(checkSummary(`The lowest finished day was −$0.08, on Nov 13, ${year}.`, facts)).toContain('date');
      // 2027 is a year of the facts (the 90-day window ends in it), but Nov 5, 2027 is not a day of them.
      expect(checkSummary(`A spike on Nov 5, ${year} raised spend.`, facts)).toContain('date');
    }
  });

  describe('a year boundary', () => {
    const across = (start: string, days: number, today: string, values: Record<string, number>) => forecastFacts({
      historicalData: Array.from({ length: days }, (_v, i) => {
        const date = new Date(utc(start).getTime() + i * 86_400_000);
        const key = date.toISOString().slice(0, 10);
        return { date, value: key in values ? values[key] : 0.61, actual: true };
      }),
      forecastStartDate: utc(today), predicted30Day: 19.47, predicted90Day: 58.2,
    } as unknown as CostForecast);

    it('a 90-day history across New Year: each yearless date is the one day it can be', () => {
      const x = across('2026-11-05', 90, '2027-02-04', { '2026-12-20': -0.08, '2027-01-05': 1.38 });
      expect(checkSummary('The lowest finished day was −$0.08 on Dec 20 and the highest was $1.38 on Jan 5.', x)).toEqual([]);
      expect(checkSummary('The lowest finished day was −$0.08, on Dec 20, 2026.', x)).toEqual([]);
      expect(checkSummary('The highest finished day was $1.38, on Jan 5, 2027.', x)).toEqual([]);
      expect(checkSummary('The lowest finished day was −$0.08, on Dec 20, 2027.', x)).toContain('date');
      expect(checkSummary('The highest finished day was $1.38, on Jan 5, 2026.', x)).toContain('date');
      expect(checkSummary('The lowest finished day was −$0.08, on Jan 5.', x)).toContain('date_amount');
    });

    it('a yearless date that could be two days is rejected, never guessed; with its year it is read', () => {
      const x = across('2025-11-01', 395, '2026-12-02', { '2025-11-13': -0.08, '2026-11-05': 1.38 });
      for (const text of ['The lowest finished day was −$0.08, on Nov 13.', 'The highest finished day was $1.38, on Nov 5.', 'A spike on Nov 5 raised spend.']) expect([text, checkSummary(text, x)]).toEqual([text, expect.arrayContaining(['date'])]);
      expect(checkSummary('The lowest finished day was −$0.08, on Nov 13, 2025.', x)).toEqual([]);
      expect(checkSummary('The lowest finished day was −$0.08, on Nov 13, 2026.', x)).toContain('date');
      expect(checkSummary('The highest finished day was $1.38, on Nov 5, 2026.', x)).toEqual([]);
      expect(checkSummary('The highest finished day was $1.38, on Nov 5, 2025.', x)).toContain('date');
    });

    it('one of the two days in the history and the other in the projection is ambiguous too', () => {
      const x = across('2025-12-20', 340, '2026-11-25', { '2025-12-29': -0.08 });
      expect(checkSummary('The lowest finished day was −$0.08, on Dec 29.', x)).toContain('date');
      expect(checkSummary('The lowest finished day was −$0.08, on Dec 29, 2025.', x)).toEqual([]);
    });
  });

  it.each([
    'yesterday', 'two days ago', 'a week ago', 'tomorrow', 'last Tuesday', 'Friday', 'on Fri.', 'last weekend', 'the day before', 'the next day', 'the following day', 'the day after Nov 5', 'the last finished day', 'two days later', 'this month', 'last night', 'today', 'early November', 'mid-November', 'Thanksgiving', 'the eve of Nov 14', 'the week of Nov 9', 'the first day', 'the fifth of its kind',
  ])('a relative day is rejected, never guessed: "%s"', (day) => {
    for (const text of [`A credit day of −$0.08 came ${day}.`, `The lowest finished day, ${day}, was −$0.08.`]) {
      expect([text, checkSummary(text, facts)]).toEqual([text, expect.arrayContaining(['date'])]);
    }
  });

  it('risk lines too, and "today" only where it starts the projected window', () => {
    expect(checkEvidenceLines(['[E1] Yesterday was a credit day of −$0.08.'], facts, 'risks')).toEqual({ rejected: expect.arrayContaining(['date']) });
    expect(checkEvidenceLines(['[E1] The lowest credit day was −$0.08, on Nov 13, 2027.'], facts, 'risks')).toEqual({ rejected: expect.arrayContaining(['date']) });
    expect(checkSummary('From today, one credit day of −$0.08 is in view.', facts)).toContain('date');
    expect(checkSummary('Today the next 30 days are projected at $19.47.', facts)).toEqual(['date']);
    expect(checkSummary('The next 30 days, from today, are projected at $19.47.', facts)).toEqual([]);
  });
});

describe('counts and claims in other words (re-check N-3)', () => {
  it.each(['past 90 days', 'last 90 complete days', 'last ninety days', 'previous 90 days', 'last ninety-nine finished days', 'last 30-day', 'last three months', 'past year', 'most recent 90 days'])('"the %s" is not the 86 finished days', (span) => {
    expect(checkSummary(`Your net spend averaged $0.61 a day over the ${span}.`, facts)).not.toEqual([]);
  });

  it('a larger number in words is a count too, wherever it stands', () => {
    expect(checkSummary('Of the 86 finished days, forty were quiet.', facts)).toContain('count');
    expect(checkSummary('Of the 86 finished days, forty-one were quiet.', facts)).toContain('count');
    expect(checkSummary('All eighty-six were finished days.', facts)).toEqual([]);
  });

  it('the right count passes in other words', () => {
    for (const span of ['past 86 days', 'last 86 complete days', 'last eighty-six days', 'most recent 86 finished days']) {
      expect([span, checkSummary(`Your net spend averaged $0.61 a day over the ${span}.`, facts)]).toEqual([span, []]);
    }
  });

  it.each([
    ['[E2] Nov 5 was twice the usual day.', 'claim:multiple'],
    ['[E2] Nov 5 was a threefold spike.', 'claim:multiple'],
    ['[E2] Nov 5 was a 3-fold spike.', 'claim:multiple'],
    ['[E2] Spend is climbing after Nov 5.', 'claim:trend'],
    ['[E2] Spend soared on Nov 5.', 'claim:trend'],
    ['[E2] Spend will be higher after Nov 5.', 'claim:trend'],
    ['[E2] Spend is going up after Nov 5.', 'claim:trend'],
  ])('risks: rejects %s', (line, code) => {
    expect(checkEvidenceLines([line], facts, 'risks')).toEqual({ rejected: expect.arrayContaining([code]) });
  });

  it('"more than twice the daily average" is the spike rule: only on a spike item', () => {
    expect(checkEvidenceLines(['[E2] Nov 5 was more than twice the daily average ($0.61).'], facts, 'risks')).toEqual({ lines: ['Nov 5 was more than twice the daily average ($0.61).'] });
    expect(checkEvidenceLines(['[E1] Nov 13 was more than twice the daily average.'], facts, 'risks')).toEqual({ rejected: expect.arrayContaining(['claim:multiple']) });
  });
});

describe('figures bound to their meaning (review N-2)', () => {
  it('swapped 30- and 90-day amounts are rejected; in their places they pass', () => {
    expect(checkSummary('The next 30 days are projected at $58.20, and the next 90 days at $19.47.', facts)).toContain('amount_role');
    expect(checkSummary('The next 30 days are projected at $19.47, and the next 90 days at $58.20.', facts)).toEqual([]);
    // The 90-day "a month" third belongs to the 90-day window, not the 30-day one.
    expect(checkSummary('The next 30 days come to about $19.40.', facts)).toContain('amount_role');
    expect(checkSummary('The next 90 days come to $58.20, about $19.40 a month.', facts)).toEqual([]);
  });

  it('a wrong finished-day count is rejected ("the last 90 finished days" with 86)', () => {
    expect(checkSummary('Your net spend averaged $0.61 a day over the last 90 finished days.', facts)).toContain('count');
    expect(checkSummary('Your net spend averaged $0.61 a day over the last 30 days.', facts)).toContain('count');
    expect(checkSummary('Your net spend averaged $0.61 a day over the last 86 finished days.', facts)).toEqual([]);
  });

  it.each([
    ['a trend claim', '[E2] Spend is increasing fast after the Nov 5 spike of $1.38.', 'claim:trend'],
    ['"doubled"', '[E2] Daily spend doubled on Nov 5 and will keep doubling.', 'claim:multiple'],
    ['"three times"', '[E2] Nov 5 was three times the usual day.', 'claim:multiple'],
  ])('risk lines: rejects %s', (_name, line, code) => {
    expect(checkEvidenceLines([line], facts, 'risks')).toEqual({ rejected: expect.arrayContaining([code]) });
  });

  it('risk lines: the approved conditional ("may rise slightly", "may be higher") still passes', () => {
    expect(checkEvidenceLines(['[E1] One day ended below $0 because of a credit; once credits stop, daily spend may rise slightly.', '[E2] A single spike day (Nov 5) was more than twice the average.'], facts, 'risks'))
      .toEqual({ lines: ['One day ended below $0 because of a credit; once credits stop, daily spend may rise slightly.', 'A single spike day (Nov 5) was more than twice the average.'] });
  });

  it('"fell below zero" is a credit claim: rejected without a credit day, accepted on the credit item', () => {
    expect(checkEvidenceLines(['[E2] Net fell below zero on Nov 5.'], facts, 'risks')).toEqual({ rejected: expect.arrayContaining(['claim:credit']) });
    expect(checkSummary('Net fell below zero on Nov 5.', forecastFacts(mockForecast({ credit: false })))).toContain('claim:credit');
    expect(checkEvidenceLines(['[E1] Net fell below zero on Nov 13.'], facts, 'risks')).toEqual({ lines: ['Net fell below zero on Nov 13.'] });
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
    'May days (the month, not the verb)': (() => {
      const f = mockForecast({ credit: false, spike: false });
      f.historicalData = f.historicalData.map((p, i) => ({ ...p, date: new Date(Date.UTC(2026, 3, 1 + i)), value: i === 34 ? -0.2 : i === 40 ? 2 : p.value }));
      return { ...f, forecastStartDate: utc('2026-06-27') };
    })(),
    '30 finished days, 30 of them credits': { historicalData: Array.from({ length: 30 }, (_x, i) => ({ date: new Date(Date.UTC(2026, 9, 1 + i)), value: -1 - i / 10, actual: true })), forecastStartDate: utc('2026-11-01'), predicted30Day: 0, predicted90Day: 0 } as unknown as CostForecast,
    '90 finished days, thousands of dollars': { historicalData: Array.from({ length: 90 }, (_x, i) => ({ date: new Date(Date.UTC(2026, 7, 1 + i)), value: i === 5 ? -420.55 : i === 9 ? 4210.4 : 1851.84, actual: true })), forecastStartDate: utc('2026-11-01'), predicted30Day: 60919.92, predicted90Day: 182000.5 } as unknown as CostForecast,
    'a sub-cent average': { historicalData: Array.from({ length: 10 }, (_x, i) => ({ date: new Date(Date.UTC(2026, 9, 1 + i)), value: 0.002, actual: true })), forecastStartDate: utc('2026-10-12'), predicted30Day: 0.06, predicted90Day: 0.18 } as unknown as CostForecast,
    'all $0': { historicalData: Array.from({ length: 10 }, (_x, i) => ({ date: new Date(Date.UTC(2026, 9, 1 + i)), value: 0, actual: true })), forecastStartDate: utc('2026-10-12'), predicted30Day: 0, predicted90Day: 0 } as unknown as CostForecast,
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

  // Review N-4: "1 finished day", not "1 finished days".
  it('one finished day is singular, and the template still passes its own checks', () => {
    const one = forecastFacts({ historicalData: [{ date: utc('2026-11-28'), value: 1, actual: true }], forecastStartDate: utc('2026-11-30'), predicted30Day: 30, predicted90Day: 90 } as unknown as CostForecast);
    expect(templateSummary(one)).toMatch(/^Your net spend averaged \$1\.00 a day over the last 1 finished day \(Nov 28 – Nov 28\)/);
    expect(checkSummary(templateSummary(one), one)).toEqual([]);
    expect(templateSummary(facts)).toContain('over the last 86 finished days (');
  });

  it('a sub-half-cent projection is "$0.00" in the summary, never "<$0.01" or "—"', () => {
    const x = forecastFacts(shapes['a sub-half-cent projection']);
    expect(templateSummary(x)).toContain('projected at an estimated $0.00, and the next 90 days at $0.00');
  });

  it('risks and recommendations: one per evidence item, none without evidence', () => {
    expect(templateRisks(facts)).toEqual([
      'One day (Nov 13) ended below $0 because of credits or refunds (−$0.08). The projection is built on this net history, so spend may be higher if credits stop.',
      'A single spike day (Nov 5, $1.38) was more than twice the average daily spend ($0.61), counting days below $0 as $0.',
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
    expect(f.aiTextChecked).toBe(true);
    expect(f.aiSummary).toBe('Your net spend averaged about $0.61 a day over the last 86 finished days. The next 30 days come to about $19.47.');
    expect(f.aiRisks).toEqual(['One day (Nov 13) ended below $0 because of a credit.']);
    expect(f.aiRecommendations).toEqual(['Review the Nov 5 spike in Costs.']);
  });

  it('a summary with an amount that is not in the forecast is replaced by the template', async () => {
    answer('SUMMARY: The next 30 days come to about $25.00.\nRISKS:\nRECOMMENDATIONS:\n');
    const f = await service.analyzeForecast(mockForecast());
    expect(f.aiSummarySource).toBe('template');
    expect(f.aiTextChecked).toBe(true);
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
    expect(f).toMatchObject({ aiSummary: templateSummary(facts), aiSummarySource: 'template', aiTextChecked: true, aiRisks: templateRisks(facts), aiRecommendations: templateRecommendations(facts) });
  });

  // The reviewer's S-1 render (variant "signflip"): never shown as model text.
  it('a sign-flipped average or a "$0.00" projection in the model text: the template is shown instead', async () => {
    answer('SUMMARY: Your net spend averaged −$0.61 a day over the last 86 finished days, after credits and refunds. The next 30 days come to $0.00.\nRISKS:\n- [E1] One day ended below $0 because of a credit.\n- [E2] Spend is increasing fast after the Nov 5 spike.\nRECOMMENDATIONS:\n- [E2] Review the Nov 5 spike in Costs to see which service caused it.');
    const f = await service.analyzeForecast(mockForecast());
    expect(f.aiSummarySource).toBe('template');
    expect(f.aiSummary).toBe(templateSummary(facts));
    expect(f.aiRisks).toEqual(templateRisks(facts));
    expect(JSON.stringify([f.aiSummary, f.aiRisks])).not.toMatch(/−\$0\.61|\$0\.00\.|increasing/);
  });

  // f1-recheck.md §4 and f1-recheck-2.md §3: each of these came back as checked model text at f65d63ee.
  it.each([
    ['B-1 en dash', mockForecast(), 'Your net spend averaged –$0.61 a day over the last 86 finished days. The next 30 days are projected at –$19.47.'],
    ['B-1 "minus"', mockForecast(), 'The next 30 days are projected at minus $19.47.'],
    ['B-1 U+2011', mockForecast(), 'The next 30 days are projected at \u2011$19.47.'],
    ['B-1 "−US$"', mockForecast(), 'The next 30 days are projected at −US$19.47.'],
    ['B-1 "–$0.00" where "$0.00" is a fact', withDays({ '2026-11-10': 0 }, mockForecast({ credit: false, spike: false })), 'The lowest finished day was –$0.00, on Nov 10.'],
    ['B-2 credit day as the projection', mockForecast(), 'The next 30 days are projected at −$0.08.'],
    ['B-2 credit day as the average', mockForecast(), 'Your net spend averaged −$0.08 a day over the last 86 finished days.'],
    ['B-2 "$0.00" projection with a real $0 day', withDays({ '2026-11-10': 0 }, mockForecast({ credit: false, spike: false })), 'The next 30 days are projected at $0.00.'],
    ['B-2 "$0" projection', mockForecast(), 'The next 30 days are projected at $0.'],
    ['B-2 average as the projection', mockForecast(), 'The next 30 days are projected at $0.61.'],
    ['N-1 "million"', mockForecast(), 'The next 30 days are projected at $19.47 million.'],
    ['N-1 "k"', mockForecast(), 'The next 30 days are projected at $19.47k.'],
    ['N-3 "Nov. 30"', mockForecast(), 'The next 30 days (Nov. 30 – Dec. 29) are projected at $58.20.'],
    ['Round 4 "Nov 5 was −$0.08"', mockForecast(), 'Nov 5 was −$0.08.'],
    ['Round 4 a named day after the amount', mockForecast(), 'Your net spend averaged $0.61 a day over the last 86 finished days. The lowest finished day was −$0.08, on Nov 5.'],
    ['Round 4 a day outside the history', mockForecast(), 'The lowest finished day was −$0.08, on Nov 30.'],
    ['Round 4 "yesterday"', mockForecast(), 'Yesterday was a credit day of −$0.08.'],
    ['Round 4 another year', mockForecast(), 'The lowest finished day was −$0.08, on Nov 13, 2027.'],
  ])('never shown as the model\'s: %s', async (_name, forecast, text) => {
    answer(`SUMMARY: ${text}\nRISKS:\nRECOMMENDATIONS:\n`);
    const f = await service.analyzeForecast(forecast);
    expect(f.aiSummarySource).toBe('template');
    expect(f.aiSummary).toBe(templateSummary(forecastFacts(forecast)));
  });

  it('a named day with its own amount is shown as the model\'s; risk lines with another day\'s amount become the template', async () => {
    const summary = 'The lowest finished day was −$0.08, on Nov 13. The next 30 days are projected at $19.47.';
    answer(`SUMMARY: ${summary}\nRISKS:\n- [E1] Nov 13 ended at −$0.30.\nRECOMMENDATIONS:\n`);
    const f = await service.analyzeForecast(withDays({ '2026-11-20': -0.3 }));
    expect(f.aiSummarySource).toBe('template'); // the lowest day is Nov 20
    expect(f.aiRisks).toEqual(templateRisks(forecastFacts(withDays({ '2026-11-20': -0.3 }))));
    answer(`SUMMARY: ${summary}\nRISKS:\n- [E1] Nov 13 ended at −$0.08.\nRECOMMENDATIONS:\n`);
    const own = await service.analyzeForecast(mockForecast());
    expect([own.aiSummarySource, own.aiSummary, own.aiRisks]).toEqual(['model', summary, ['Nov 13 ended at −$0.08.']]);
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

/**
 * F1 round 5 (founder rulings 2026-12-01, P-2): the spike rule's average counts
 * days below $0 as $0 (the projection series, forecast-history.ts), and a spike
 * line quotes that average: "more than twice the average daily spend ($X),
 * counting days below $0 as $0". The net average stays the summary's.
 */
describe('spike lines quote the spike rule\'s own average (round 5)', () => {
  /** The mock with −$25 on Nov 13: net average $0.32, the spike rule's average $0.61. */
  const credit25 = forecastFacts(withDays({ '2026-11-13': -25 }));
  /** The same with a second spike day (Oct 3, $2.50). */
  const credit25two = forecastFacts(withDays({ '2026-11-13': -25, '2026-10-03': 2.5 }));
  const spikeLine = (x: ReturnType<typeof forecastFacts>, text: string) => checkEvidenceLines([`[${x.evidence.find((e) => e.kind === 'spike')!.id}] ${text}`], x, 'risks');

  it('the two averages differ only when a day is below $0', () => {
    expect([recordedUsd(credit25.average), recordedUsd(credit25.spikeAverage)]).toEqual(['$0.32', '$0.61']);
    const noCredit = forecastFacts(mockForecast({ credit: false }));
    expect(noCredit.spikeAverage).toBe(noCredit.average);
  });

  it('the template passes its own checks with a credit day, one or several spike days, and a large account', () => {
    const large = forecastFacts({ historicalData: Array.from({ length: 90 }, (_x, i) => ({ date: new Date(Date.UTC(2026, 7, 1 + i)), value: i === 5 ? -420.55 : i === 9 ? 4210.4 : 1851.84, actual: true })), forecastStartDate: utc('2026-11-01'), predicted30Day: 60919.92, predicted90Day: 182000.5 } as unknown as CostForecast);
    for (const x of [credit25, credit25two, large, facts]) {
      const tagged = templateRisks(x).map((l, i) => `[${x.evidence[i].id}] ${l}`);
      expect(checkEvidenceLines(tagged, x, 'risks')).toEqual({ lines: templateRisks(x) });
    }
    expect(templateRisks(credit25)[1]).toBe('A single spike day (Nov 5, $1.38) was more than twice the average daily spend ($0.61), counting days below $0 as $0.');
    expect(templateRisks(credit25two)[1]).toBe('2 spike days were more than twice the average daily spend ($0.63), counting days below $0 as $0; the highest was $2.50 on Oct 3.');
    expect(templateRisks(large)[1]).toBe('A single spike day (Aug 10, $4,210.40) was more than twice the average daily spend ($1,857.47), counting days below $0 as $0.');
  });

  it.each([
    ['the template form', 'A single spike day (Nov 5, $1.38) was more than twice the daily average ($0.32).'],
    ['the new wording', 'A single spike day (Nov 5, $1.38) was more than twice the average daily spend ($0.32), counting days below $0 as $0.'],
    ['a dated sentence', 'Nov 5 was more than twice the daily average ($0.32).'],
    ['no date', 'A spike day was more than twice the daily average ($0.32).'],
    ['the average alone', 'The average daily spend was $0.32.'],
    ['the multi-day form', '1 spike day was more than twice the average daily spend ($0.32), counting days below $0 as $0; the highest was $1.38 on Nov 5.'],
  ])('a spike line quoting the net average as the spike threshold is rejected: %s', (_name, text) => {
    expect(spikeLine(credit25, text)).toEqual({ rejected: expect.any(Array) });
  });

  it.each([
    ['the template text', 'A single spike day (Nov 5, $1.38) was more than twice the average daily spend ($0.61), counting days below $0 as $0.'],
    ['without the phrase', 'A single spike day (Nov 5, $1.38) was more than twice the average daily spend ($0.61).'],
    ['date first', 'Nov 5 was more than twice the average daily spend ($0.61), counting days below $0 as $0.'],
    ['the older wording with this average', 'Nov 5 was more than twice the daily average ($0.61).'],
    ['no figure', 'A single spike day (Nov 5) was more than twice the average daily spend, counting days below $0 as $0.'],
  ])('a spike line with the new wording and valid figures passes (credit account): %s', (_name, text) => {
    expect(spikeLine(credit25, text)).toEqual({ lines: [text] });
  });

  it('the multi-day wording with valid figures passes', () => {
    const text = '2 spike days were more than twice the average daily spend ($0.63), counting days below $0 as $0; the highest was $2.50 on Oct 3.';
    expect(spikeLine(credit25two, text)).toEqual({ lines: [text] });
  });

  it.each([
    ['a day that is not the item\'s, dated', 'Nov 28 was more than twice the average daily spend ($0.61), counting days below $0 as $0.', 'date'],
    ['another day\'s amount', 'A single spike day (Nov 5, $2.50) was more than twice the average daily spend ($0.61), counting days below $0 as $0.', 'amount'],
    ['the phrase with another amount', 'A single spike day (Nov 5, $1.38) was more than twice the average daily spend ($0.61), counting days below $0 as $0.61.', 'number'],
    ['the phrase without its comma', 'A single spike day (Nov 5, $1.38) was more than twice the average daily spend ($0.61) counting days below $0 as $0.', 'amount'],
    ['another phrase', 'A single spike day (Nov 5, $1.38) was more than twice the average daily spend ($0.61), counting credits as $0.', 'amount'],
    ['the phrase followed by more words', 'A single spike day (Nov 5, $1.38) was more than twice the average daily spend ($0.61), counting days below $0 as $0 here.', 'amount'],
    ['a trend claim after the phrase', 'A single spike day (Nov 5, $1.38) was more than twice the average daily spend ($0.61), counting days below $0 as $0, and spend is rising.', 'claim:trend'],
  ])('a spike line is still checked: rejects %s', (_name, text, code) => {
    expect(spikeLine(credit25, text)).toEqual({ rejected: expect.arrayContaining([code]) });
  });

  it('the phrase is read only on a spike line: a credit line or the summary using it is rejected', () => {
    expect(checkEvidenceLines(['[E1] One day (Nov 13) ended below $0, counting days below $0 as $0.'], credit25, 'risks')).toEqual({ rejected: expect.arrayContaining(['amount']) });
    expect(checkSummary('Nov 5 was more than twice the average daily spend ($0.61), counting days below $0 as $0.', credit25)).toEqual(expect.arrayContaining(['amount']));
  });

  it('a credit line\'s average is still the net average', () => {
    expect(checkEvidenceLines(['[E1] One day (Nov 13) ended below $0 because of a credit (−$25.00), against an average of $0.32.'], credit25, 'risks')).toEqual({ lines: ['One day (Nov 13) ended below $0 because of a credit (−$25.00), against an average of $0.32.'] });
    expect(checkEvidenceLines(['[E1] One day (Nov 13) ended below $0 because of a credit (−$25.00), against an average of $0.61.'], credit25, 'risks')).toEqual({ rejected: expect.any(Array) });
  });

  it('the summary keeps the net average: "averaged $0.32 a day" passes, $0.61 as the average does not', () => {
    expect(checkSummary('Your net spend averaged $0.32 a day over the last 86 finished days.', credit25)).toEqual([]);
    expect(checkSummary('Your net spend averaged $0.61 a day over the last 86 finished days.', credit25)).toEqual(expect.arrayContaining(['amount']));
  });

  it('"the average daily spend ($0.61)" reads as a positive amount; accounting parentheses elsewhere are unchanged', () => {
    const noCredit = forecastFacts(mockForecast({ credit: false }));
    expect(recordedUsd(noCredit.average)).toBe('$0.62');
    expect(checkSummary('Nov 5 was more than twice the average daily spend ($0.62).', noCredit)).toEqual([]);
    // Under twice it: the figure is then the day's own amount, which it is not.
    expect(checkSummary('Nov 28 was more than twice the average daily spend ($0.62).', noCredit)).toEqual(['date_amount']);
    expect(checkSummary('Your net spend averaged ($0.61) a day.', noCredit)).toEqual(expect.arrayContaining(['amount']));
    expect(checkSummary('The daily spend was ($0.61).', noCredit)).toEqual(expect.arrayContaining(['amount']));
  });

  it('the prompt fact line states the same rule and average, in the same words', () => {
    expect(factsForPrompt(credit25)).toContain('[E2] spike days, more than twice the average daily spend ($0.61), counting days below $0 as $0: 1; Nov 5 $1.38');
    expect(factsForPrompt(credit25)).toContain('Average daily net spend (after credits and refunds): $0.32 a day');
  });

  it('model text in the new wording with valid figures is used as the model\'s, not replaced by the template', async () => {
    const f = withDays({ '2026-11-13': -25 });
    answer('SUMMARY: Your net spend averaged $0.32 a day over the last 86 finished days, after credits and refunds.\nRISKS:\n'
      + '- [E1] One day (Nov 13) ended below $0 because of a credit (−$25.00).\n'
      + '- [E2] A single spike day (Nov 5, $1.38) was more than twice the average daily spend ($0.61), counting days below $0 as $0.\n'
      + 'RECOMMENDATIONS:\n- [E2] Review the Nov 5 spike in Costs to see which service caused it.');
    const out = await new ForecastAIService().analyzeForecast(f);
    expect(out.aiSummarySource).toBe('model');
    expect(out.aiRisks).toEqual([
      'One day (Nov 13) ended below $0 because of a credit (−$25.00).',
      'A single spike day (Nov 5, $1.38) was more than twice the average daily spend ($0.61), counting days below $0 as $0.',
    ]);
    expect(out.aiRisks).not.toEqual(templateRisks(credit25));
  });

  it('model text quoting the net average as the spike threshold falls back to the template', async () => {
    const f = withDays({ '2026-11-13': -25 });
    answer('SUMMARY: Your net spend averaged $0.32 a day over the last 86 finished days.\nRISKS:\n'
      + '- [E2] A single spike day (Nov 5, $1.38) was more than twice the daily average ($0.32).\nRECOMMENDATIONS:\n');
    const out = await new ForecastAIService().analyzeForecast(f);
    expect(out.aiRisks).toEqual(templateRisks(credit25));
    expect(out.aiRisks.join(' ')).not.toContain('$0.32');
  });
});
