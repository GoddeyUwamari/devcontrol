/**
 * The Forecast's AI text is an explanatory layer, never a second source of
 * figures (F1 §5). Everything here is pure and works from one forecast:
 *
 *   - forecastFacts(): the only figures, dates and counts the text may use,
 *     plus the evidence items (credit days, spike days) found in the finished
 *     history. The Forecast page has no cost-findings source, so Risks and
 *     Recommendations can only be about these items (F1 author override).
 *   - checkSummary() / checkEvidenceLines(): reject text with a dollar amount,
 *     date or count that is not a fact, a claim with no evidence behind it
 *     (a credit, a spike, a trend, a confidence or accuracy level, an AWS
 *     service or resource, savings, alerts, an action already taken), or an
 *     unparseable line. Rejection codes only: never the rejected text.
 *   - templateSummary() / templateRisks() / templateRecommendations(): the
 *     deterministic text used when the model's text fails a check. It passes
 *     the same checks (pinned by tests).
 */
import type { CostForecast, TimeSeriesPoint } from '../types/forecast.types';
import { forecastHistoryStats, utcDay } from './forecast-history';

const MINUS = '−';
const USD = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 2 });

/**
 * A recorded (finished-day) amount: cents; a positive amount under half a
 * cent is "<$0.01" (there was spend); a negative one rounds to the zero case
 * "$0.00", never "-$0.00"; below zero uses a true minus sign.
 */
export function recordedUsd(amount: number): string {
  if (amount > 0 && amount < 0.005) return '<$0.01';
  if (Math.abs(amount) < 0.005) return '$0.00';
  const s = USD.format(amount);
  return s.startsWith('-') ? MINUS + s.slice(1) : s;
}

/** A projected amount (floored at $0): cents; under half a cent is "$0.00", an estimate, never "<$0.01" or "—". */
export function projectedUsd(amount: number): string {
  return USD.format(amount < 0.005 ? 0 : amount);
}

/** "Nov 5" for a UTC day. */
export function dayText(d: Date | string): string {
  return new Date(d).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
}

/** A credit day: a finished day whose net is at least one cent below $0. */
const CREDIT_BELOW = -0.005;
/** A spike day: a finished day above this multiple of the finished-day average (average above $0). */
export const SPIKE_MULTIPLE = 2;

export interface EvidenceItem {
  id: string;
  kind: 'credit' | 'spike';
  /** Days of this kind (the item covers all of them). */
  count: number;
  /** The most notable day: the lowest credit day, or the highest spike day. */
  date: string;
  amount: number;
  dates: string[];
  amounts: number[];
}

export interface ForecastFacts {
  finishedDays: number;
  startDate: string;
  endDate: string;
  today: string;
  next30End: string;
  next90End: string;
  average: number;
  total: number;
  next30: number;
  next90: number;
  low: { amount: number; date: string };
  high: { amount: number; date: string };
  evidence: EvidenceItem[];
}

const addDays = (day: string, n: number) => utcDay(new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000));

/** The facts the AI text may use, all from the one forecast (its finished history and its period totals). */
export function forecastFacts(forecast: Pick<CostForecast, 'historicalData' | 'predicted30Day' | 'predicted90Day'> & Partial<Pick<CostForecast, 'forecastStartDate'>>): ForecastFacts {
  const points: TimeSeriesPoint[] = (forecast.historicalData ?? []).map((p) => ({ ...p, date: new Date(p.date) }));
  const stats = forecastHistoryStats(points);
  const actual = points.filter((p) => p.actual !== false);
  const endDate = stats ? utcDay(stats.endDate) : utcDay(new Date(0));
  const today = forecast.forecastStartDate ? utcDay(new Date(forecast.forecastStartDate)) : addDays(endDate, 1);
  const average = stats?.average ?? 0;

  const credits = actual.filter((p) => p.value <= CREDIT_BELOW).sort((a, b) => a.value - b.value);
  const spikes = average > 0 ? actual.filter((p) => p.value > SPIKE_MULTIPLE * average).sort((a, b) => b.value - a.value) : [];
  const evidence: EvidenceItem[] = [];
  const item = (kind: EvidenceItem['kind'], days: TimeSeriesPoint[]) => {
    if (days.length === 0) return;
    evidence.push({
      id: `E${evidence.length + 1}`,
      kind,
      count: days.length,
      date: utcDay(days[0].date),
      amount: days[0].value,
      dates: days.map((p) => utcDay(p.date)),
      amounts: days.map((p) => p.value),
    });
  };
  item('credit', credits);
  item('spike', spikes);

  return {
    finishedDays: stats?.finishedDays ?? 0,
    startDate: stats ? utcDay(stats.startDate) : endDate,
    endDate,
    today,
    next30End: addDays(today, 29),
    next90End: addDays(today, 89),
    average,
    total: stats?.total ?? 0,
    next30: forecast.predicted30Day,
    next90: forecast.predicted90Day,
    low: { amount: stats?.low.amount ?? 0, date: stats ? utcDay(stats.low.date) : endDate },
    high: { amount: stats?.high.amount ?? 0, date: stats ? utcDay(stats.high.date) : endDate },
    evidence,
  };
}

// ---------------------------------------------------------------------------
// Checks
// ---------------------------------------------------------------------------

/** What one piece of text may state. */
interface Allowed {
  /**
   * SIGNED amounts in cents, as the facts read on the page (recordedUsd /
   * projectedUsd): "−$0.08" is −8 and never matches "$0.08"; 0 is here only
   * when a fact reads "$0.00" (a real zero, a sub-cent credit, or a projection
   * under half a cent), never by default (review S-1).
   */
  cents: Set<number>;
  /** "<$0.01" may stand only for a recorded fact that reads "<$0.01" (strictly between $0 and half a cent). */
  subCent: boolean;
  /** "M-D" keys of the days the text may name. */
  days: Set<string>;
  years: Set<number>;
  counts: Set<number>;
  /** "the last N days" / "N finished days" must be exactly this (review N-2). */
  finishedDays: number;
  credit: boolean;
  spike: boolean;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const dayKey = (day: string) => `${Number(day.slice(5, 7))}-${Number(day.slice(8, 10))}`;

/** Signed cents of a fact as the page shows it ("−$0.08" → −8, "$0.00" → 0); null for "<$0.01". */
function shownCents(text: string): number | null {
  if (text.startsWith('<')) return null;
  const cents = Math.round(Number(text.replace(/[^\d.]/g, '')) * 100);
  return (text.startsWith(MINUS) || text.startsWith('-')) && cents !== 0 ? -cents : cents;
}

/** Signed cents of an amount written in the text: the sign may sit before or after the "$". */
const writtenCents = (negative: boolean, value: number) => {
  const cents = Math.round(value * 100);
  return negative && cents !== 0 ? -cents : cents;
};

function allowedFrom(
  amounts: { recorded: number[]; projected: number[] },
  days: string[],
  counts: number[],
  finishedDays: number,
  flags: { credit: boolean; spike: boolean },
): Allowed {
  const shown = [...amounts.recorded.map(recordedUsd), ...amounts.projected.map(projectedUsd)];
  return {
    cents: new Set(shown.map(shownCents).filter((c): c is number => c !== null)),
    subCent: shown.includes('<$0.01'),
    days: new Set(days.map(dayKey)),
    years: new Set(days.map((d) => Number(d.slice(0, 4)))),
    counts: new Set(counts.filter((n) => n > 0)),
    finishedDays,
    ...flags,
  };
}

/** Claims no forecast fact supports, anywhere in the Forecast's AI text. */
const NO_EVIDENCE_CLAIMS: Array<[string, RegExp]> = [
  ['percentage', /%|\bper ?cent/i],
  ['confidence', /confiden|accura|reliab|guarantee|predictab|volatil|\bcertain|\bprecise/i],
  ['alerts', /\balert/i],
  ['budget', /\bbudget/i],
  ['pricing_commitment', /reserved instance|savings plan|\bspot instance/i],
  ['action_taken', /\bwe(?:'ve| have| will)\b|\b(?:has|have) been (?:applied|reduced|fixed|optimi[sz]ed|removed|changed)/i],
  // Case-sensitive: AWS service names and resource identifiers (the forecast has no service or resource breakdown).
  ['aws_service', /\b(?:EC2|S3|RDS|Lambda|DynamoDB|CloudFront|EKS|ECS|Fargate|EBS|ELB|ALB|NLB|NAT|Redshift|SageMaker|CloudWatch|Route ?53|API Gateway|Aurora|ElastiCache|OpenSearch|Bedrock|Kinesis|SNS|SQS)\b/],
  ['aws_resource', /arn:aws|\b(?:i|vol|sg|subnet|vpc|db|snap|ami|eni|nat|igw)-[0-9a-f]{6,}\b/i],
];
/**
 * The forecast has no trend or multiple facts: no direction, growth or
 * "doubled / three times" claim in the summary, risks or recommendations
 * (review N-2). Risks may still say spend "may rise" or "may be higher" if
 * credits stop (the approved mock): see CONDITIONAL_RISE.
 */
const TREND_CLAIMS: Array<[string, RegExp]> = [
  ['trend', /\b(?:increas|decreas|grow|declin|trend|ris(?:e|es|ing)\b|rose\b|fall|fell\b|drop|upward|downward|accelerat|slow(?:s|ed|ing|down)\b)/i],
  ['multiple', /\b(?:doubl|tripl|quadrupl)\w*|\b(?:three|four|five|six|seven|eight|nine|ten|\d+(?:\.\d+)?)\s*(?:times|x)\b/i],
];
/** A conditional rise in a risk line ("may rise slightly", "could be higher"): not a trend claim. */
const CONDITIONAL_RISE = /\b(?:may|might|could)\s+(?:\w+\s+)?(?:rise|increase|grow|go up|be higher)\b/gi;
/** "fell below $0" is a credit claim (checked as one), not a trend claim. */
const FELL_BELOW_ZERO = /\b(?:fell|dropped|dipped|went|goes|go)\s+below\s+(?:\$0(?![.\d])|zero)\b/gi;
/** The projection floor ("never shown below $0", "can't go below zero"): not a claim that a day ended below $0. */
const FLOOR_PHRASE = /\b(?:never|not|cannot|can't|won't|doesn't|does not|isn't|is not)\s+(?:\w+\s+){0,2}?(?:below|under|less than)\s+(?:\$0(?![.\d])|zero)\b/gi;
/** A day below $0: needs a credit item. */
const BELOW_ZERO_CLAIM = /\b(?:below|under|less than)\s+(?:\$0(?![.\d])|zero)\b|\bnegative\b|\bcredit days?\b/i;
/** Recommendations have no savings or resource findings behind them. */
const RECOMMENDATION_CLAIMS: Array<[string, RegExp]> = [
  ['savings', /\bsav(?:e|es|ed|ing|ings)\b/i],
  ['resource_action', /rightsiz|right-siz|terminat|delet|shut ?down|downsiz|purchas|\bcommit|\bstop\b|\bremove\b/i],
];

const NUMBER_WORDS: Record<string, number> = { one: 1, single: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12 };

/** Strip markdown emphasis, as the page shows it. */
const plain = (text: string) => text.replace(/\*\*(.*?)\*\*/g, '$1').replace(/\*(.*?)\*/g, '$1').trim();

/** A dollar amount in the text: optional "<", a sign before or after the "$", digits, decimals. */
const AMOUNT = /(<\s*)?([−-]\s*)?\$\s*([−-]\s*)?(\d[\d,]*)(\.\d+)?/g;
/** Number words the checks read as counts. */
const COUNT_WORD = 'one|single|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve';

/**
 * Rejection codes for one piece of text (empty = every amount, date, count and
 * claim is supported). `conditionalRise`: a risk line may say spend "may rise".
 */
function check(text: string, allowed: Allowed, claimSets: Array<Array<[string, RegExp]>>, opts: { conditionalRise?: boolean } = {}): string[] {
  const reasons: string[] = [];
  if (text.length === 0) return ['empty'];
  if (text.length > 900) reasons.push('too_long');

  let claimText = text.replace(FELL_BELOW_ZERO, ' below zero ');
  if (opts.conditionalRise) claimText = claimText.replace(CONDITIONAL_RISE, ' ');
  for (const set of claimSets) for (const [code, re] of set) if (re.test(claimText)) reasons.push(`claim:${code}`);
  // "never shown below $0" is the projection floor, not a claim; a day that ended (or fell) below $0 is a credit claim.
  if (BELOW_ZERO_CLAIM.test(text.replace(FELL_BELOW_ZERO, ' below zero ').replace(FLOOR_PHRASE, ' ')) && !allowed.credit) reasons.push('claim:credit');
  if (/\bspike|\bsurge|\bjump/i.test(text) && !allowed.spike) reasons.push('claim:spike');

  // A "$" that is not followed by a number ("$NaN", "$undefined"), or a non-number word.
  if (/\$(?!\s*[−-]?\s*\d)/.test(text) || /\b(?:NaN|Infinity|undefined|null)\b/.test(text)) reasons.push('amount');

  // The finished-day count is bound to its meaning: "the last N days" / "N finished days" is exactly the facts' count.
  for (const m of text.matchAll(new RegExp(`\\blast\\s+(\\d[\\d,]*|${COUNT_WORD})\\s+(?:finished\\s+)?days?\\b|\\b(\\d[\\d,]*|${COUNT_WORD})\\s+finished\\s+days?\\b`, 'gi'))) {
    const n = m[1] ?? m[2];
    if ((NUMBER_WORDS[n.toLowerCase()] ?? Number(n.replace(/,/g, ''))) !== allowed.finishedDays) reasons.push('count');
  }

  let rest = text;
  // Dollar amounts: two decimals (or exactly "$0"), each equal, WITH its sign, to a fact as the page shows it.
  rest = rest.replace(AMOUNT, (_m, lt, s1, s2, whole: string, frac: string | undefined) => {
    const negative = !!(s1 || s2);
    const value = Number(`${whole.replace(/,/g, '')}${frac ?? ''}`);
    if (lt) {
      if (negative || frac === undefined || frac.length !== 3 || !(value === 0.01 && allowed.subCent)) reasons.push('amount');
    } else if (frac === undefined) {
      // "$0" (never below $0) only; any other whole-dollar amount is a rounding of a fact.
      if (value !== 0 || negative) reasons.push('amount');
    } else {
      // "−$0.00" is never how a fact reads; "$0.00" only when a fact reads "$0.00".
      const cents = writtenCents(negative, value);
      if (frac.length !== 3 || (negative && cents === 0) || !allowed.cents.has(cents)) reasons.push('amount');
    }
    return ' ';
  });
  // Dates: "Nov 5", "November 5th", "Nov 5, 2026".
  rest = rest.replace(/\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?\b(?:,?\s+(\d{4}))?/g, (_m, mon: string, d: string, y: string | undefined) => {
    if (!allowed.days.has(`${MONTHS.indexOf(mon) + 1}-${Number(d)}`)) reasons.push('date');
    if (y !== undefined && !allowed.years.has(Number(y))) reasons.push('date');
    return ' ';
  });
  // Counts of days in words: "one day", "a single spike day".
  for (const m of rest.matchAll(new RegExp(`\\b(${COUNT_WORD})\\s+(?:finished\\s+|credit\\s+|spike\\s+)?days?\\b`, 'gi'))) {
    if (!allowed.counts.has(NUMBER_WORDS[m[1].toLowerCase()])) reasons.push('count');
  }
  // Any other number: a whole count the facts contain.
  for (const m of rest.matchAll(/\d+(?:[.,]\d+)*/g)) {
    const n = Number(m[0].replace(/,/g, ''));
    if (!/^\d+$/.test(m[0].replace(/,/g, '')) || !allowed.counts.has(n)) reasons.push('number');
  }
  return [...new Set(reasons)];
}

/** The 30- and 90-day window a projected amount is written next to: "the next 30 days", "30-day". */
const WINDOW_OR_AMOUNT = /\bnext\s+(30|90|thirty|ninety)\s+days?\b|\b(30|90|thirty|ninety)-day\b|(<\s*)?([−-]\s*)?\$\s*([−-]\s*)?(\d[\d,]*)(\.\d+)?/gi;

/**
 * A projected amount is bound to its window (review N-2): written next to
 * "the next 30 days" it must be the 30-day total; next to "the next 90 days",
 * the 90-day total (or its "a month" third). The nearest window mention
 * before it in the same sentence decides, else the nearest after it.
 */
function windowRoleReasons(text: string, facts: ForecastFacts): string[] {
  const cents = (amount: number) => shownCents(projectedUsd(amount)) as number;
  const in30 = new Set([cents(facts.next30)]);
  const in90 = new Set([cents(facts.next90), cents(facts.next90 / 3)]);
  const reasons: string[] = [];
  for (const sentence of text.split(/(?<=[.;!?])\s+/)) {
    const windows: Array<{ at: number; days: 30 | 90 }> = [];
    const amounts: Array<{ at: number; cents: number }> = [];
    for (const m of sentence.matchAll(WINDOW_OR_AMOUNT)) {
      const w = m[1] ?? m[2];
      if (w) windows.push({ at: m.index ?? 0, days: /^(?:30|thirty)$/i.test(w) ? 30 : 90 });
      else if (!m[3] && m[7] !== undefined) amounts.push({ at: m.index ?? 0, cents: writtenCents(!!(m[4] || m[5]), Number(`${m[6].replace(/,/g, '')}${m[7]}`)) });
    }
    for (const a of amounts) {
      if (!in30.has(a.cents) && !in90.has(a.cents)) continue;
      const w = [...windows].reverse().find((x) => x.at < a.at) ?? windows.find((x) => x.at > a.at);
      if (w && !(w.days === 30 ? in30 : in90).has(a.cents)) reasons.push('amount_role');
    }
  }
  return reasons;
}

/** Rejection codes for a summary (empty = usable). */
export function checkSummary(summary: string, facts: ForecastFacts): string[] {
  const credit = facts.evidence.find((e) => e.kind === 'credit');
  const spike = facts.evidence.find((e) => e.kind === 'spike');
  const allowed = allowedFrom(
    {
      recorded: [facts.average, facts.total, facts.low.amount, facts.high.amount, ...(credit?.amounts ?? []), ...(spike?.amounts ?? [])],
      projected: [facts.next30, facts.next90, facts.next90 / 3],
    },
    [facts.startDate, facts.endDate, facts.today, facts.next30End, facts.next90End, facts.low.date, facts.high.date, ...(credit?.dates ?? []), ...(spike?.dates ?? [])],
    [facts.finishedDays, 30, 90, credit?.count ?? 0, spike?.count ?? 0],
    facts.finishedDays,
    { credit: !!credit, spike: !!spike },
  );
  const text = plain(summary);
  return [...new Set([...check(text, allowed, [NO_EVIDENCE_CLAIMS, TREND_CLAIMS]), ...(text ? windowRoleReasons(text, facts) : [])])];
}

/**
 * Risks or recommendations from the model: each line must cite one evidence
 * item ("[E1] ..."), of a kind the list may use, at most once, and state only
 * that item's facts (and the finished-day average). The cited tag is removed
 * from the text shown. Any failing line rejects the whole list (`rejected`,
 * codes only): the caller then uses the template.
 */
export function checkEvidenceLines(lines: string[], facts: ForecastFacts, list: 'risks' | 'recommendations'): { lines: string[] } | { rejected: string[] } {
  const kinds: EvidenceItem['kind'][] = list === 'risks' ? ['credit', 'spike'] : ['spike'];
  const usable = facts.evidence.filter((e) => kinds.includes(e.kind));
  const reasons: string[] = [];
  const seen = new Set<string>();
  const out: string[] = [];
  if (usable.length === 0 && lines.length > 0) reasons.push('no_evidence');
  if (usable.length > 0 && lines.length === 0) reasons.push('empty');
  for (const raw of lines) {
    const m = plain(raw).match(/^\[(E\d+)\]\s*([\s\S]+)$/);
    const item = m ? usable.find((e) => e.id === m[1]) : undefined;
    if (!m || !item) { reasons.push('evidence_tag'); continue; }
    if (seen.has(item.id)) { reasons.push('evidence_repeated'); continue; }
    seen.add(item.id);
    const text = m[2].trim();
    const allowed = allowedFrom(
      { recorded: [...item.amounts, facts.average], projected: [] },
      item.dates,
      [item.count, facts.finishedDays],
      facts.finishedDays,
      { credit: item.kind === 'credit', spike: item.kind === 'spike' },
    );
    reasons.push(...(list === 'risks'
      ? check(text, allowed, [NO_EVIDENCE_CLAIMS, TREND_CLAIMS], { conditionalRise: true })
      : check(text, allowed, [NO_EVIDENCE_CLAIMS, TREND_CLAIMS, RECOMMENDATION_CLAIMS])));
    out.push(text);
  }
  return reasons.length > 0 ? { rejected: [...new Set(reasons)] } : { lines: out };
}

// ---------------------------------------------------------------------------
// Deterministic text
// ---------------------------------------------------------------------------

/** The summary written from the forecast's own figures (no model). */
export function templateSummary(facts: ForecastFacts): string {
  const credit = facts.evidence.find((e) => e.kind === 'credit');
  const parts = [
    `Your net spend averaged ${recordedUsd(facts.average)} a day over the last ${facts.finishedDays} finished ${facts.finishedDays === 1 ? 'day' : 'days'} (${dayText(facts.startDate)} – ${dayText(facts.endDate)}), after credits and refunds.`,
    `The next 30 days (${dayText(facts.today)} – ${dayText(facts.next30End)}) are projected at an estimated ${projectedUsd(facts.next30)}, and the next 90 days at ${projectedUsd(facts.next90)}; the projection is never shown below $0.`,
  ];
  if (credit) {
    parts.push(credit.count === 1
      ? `One day (${dayText(credit.date)}) ended below $0 because of credits or refunds.`
      : `${credit.count} days ended below $0 because of credits or refunds.`);
  }
  return parts.join(' ');
}

/** Risks from the evidence items only; empty when there are none (the page shows its empty state). */
export function templateRisks(facts: ForecastFacts): string[] {
  return facts.evidence.map((e) => {
    if (e.kind === 'credit') {
      const first = e.count === 1
        ? `One day (${dayText(e.date)}) ended below $0 because of credits or refunds (${recordedUsd(e.amount)}).`
        : `${e.count} days ended below $0 because of credits or refunds; the lowest was ${recordedUsd(e.amount)} on ${dayText(e.date)}.`;
      return `${first} The projection is built on this net history, so spend may be higher if credits stop.`;
    }
    return e.count === 1
      ? `A single spike day (${dayText(e.date)}, ${recordedUsd(e.amount)}) was more than twice the daily average (${recordedUsd(facts.average)}).`
      : `${e.count} spike days were more than twice the daily average (${recordedUsd(facts.average)}); the highest was ${recordedUsd(e.amount)} on ${dayText(e.date)}.`;
  });
}

/** Recommendations from the evidence items only; empty when there are none. */
export function templateRecommendations(facts: ForecastFacts): string[] {
  return facts.evidence.filter((e) => e.kind === 'spike').map((e) => (e.count === 1
    ? `Review the ${dayText(e.date)} spike in Costs to see which service caused it.`
    : `Review the ${dayText(e.date)} spike, the highest, in Costs to see which service caused it.`));
}

/** The prompt's fact block: every figure the model may use, written as the checks expect. */
export function factsForPrompt(facts: ForecastFacts): string {
  const lines = [
    `Finished days of history used: ${facts.finishedDays} (${dayText(facts.startDate)} – ${dayText(facts.endDate)}; later days are still updating in AWS Cost Explorer)`,
    `Average daily net spend (after credits and refunds): ${recordedUsd(facts.average)} a day`,
    `Lowest finished day: ${recordedUsd(facts.low.amount)} on ${dayText(facts.low.date)}`,
    `Highest finished day: ${recordedUsd(facts.high.amount)} on ${dayText(facts.high.date)}`,
    `Projected next 30 days (${dayText(facts.today)} – ${dayText(facts.next30End)}): ${projectedUsd(facts.next30)} (an estimate, never below $0)`,
    `Projected next 90 days (${dayText(facts.today)} – ${dayText(facts.next90End)}): ${projectedUsd(facts.next90)} (an estimate, never below $0)`,
  ];
  const evidence = facts.evidence.length === 0
    ? ['(none)']
    : facts.evidence.map((e) => e.kind === 'credit'
      ? `[${e.id}] credit days (net below $0 because of credits or refunds): ${e.count}; ${e.dates.map((d, i) => `${dayText(d)} ${recordedUsd(e.amounts[i])}`).join(', ')}`
      : `[${e.id}] spike days (more than twice the daily average): ${e.count}; ${e.dates.map((d, i) => `${dayText(d)} ${recordedUsd(e.amounts[i])}`).join(', ')}`);
  return `FACTS:\n${lines.map((l) => `- ${l}`).join('\n')}\n\nEVIDENCE:\n${evidence.join('\n')}`;
}
