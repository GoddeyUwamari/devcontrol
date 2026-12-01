/**
 * The Forecast's AI text is an explanatory layer, never a second source of
 * figures (F1 §5). Everything here is pure and works from one forecast:
 *
 *   - forecastFacts(): the only figures, dates and counts the text may use,
 *     plus the evidence items (credit days, spike days) found in the finished
 *     history. The Forecast page has no cost-findings source, so Risks and
 *     Recommendations can only be about these items (F1 author override).
 *   - checkSummary() / checkEvidenceLines(): reject text with a dollar amount,
 *     date or count that is not a fact, an amount whose meaning the text does
 *     not state or that is another fact's figure (a projection must be its
 *     own window's total, a named day its own finished-day amount), a date
 *     that is not one certain day, a claim with no evidence behind it
 *     (a credit, a spike, a trend, a confidence or accuracy level, an AWS
 *     service or resource, savings, alerts, an action already taken), or an
 *     unparseable line. Rejection codes only: never the rejected text.
 *   - templateSummary() / templateRisks() / templateRecommendations(): the
 *     deterministic text used when the model's text fails a check. It passes
 *     the same checks (pinned by tests).
 */
import type { CostForecast, TimeSeriesPoint } from '../types/forecast.types';
import { forecastHistoryStats, forecastProjectionAverage, utcDay } from './forecast-history';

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
/**
 * A spike day: a finished day above this multiple of the average daily spend,
 * counting days below $0 as $0 (the projection series' finished-day average,
 * forecastProjectionAverage; above $0). A credit day never lowers it (F1 round 5).
 */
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
  /** The spike rule's average: the average daily spend counting days below $0 as $0 (never the net average). */
  spikeAverage: number;
  total: number;
  next30: number;
  next90: number;
  low: { amount: number; date: string };
  high: { amount: number; date: string };
  evidence: EvidenceItem[];
  /** Every finished day's amount by YYYY-MM-DD: the same days the figures above come from (filled days are not here). */
  finishedAmounts: ReadonlyMap<string, number>;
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
  const spikeAverage = forecastProjectionAverage(points);

  const credits = actual.filter((p) => p.value <= CREDIT_BELOW).sort((a, b) => a.value - b.value);
  const spikes = spikeAverage > 0 ? actual.filter((p) => p.value > SPIKE_MULTIPLE * spikeAverage).sort((a, b) => b.value - a.value) : [];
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
    spikeAverage,
    total: stats?.total ?? 0,
    next30: forecast.predicted30Day,
    next90: forecast.predicted90Day,
    low: { amount: stats?.low.amount ?? 0, date: stats ? utcDay(stats.low.date) : endDate },
    high: { amount: stats?.high.amount ?? 0, date: stats ? utcDay(stats.high.date) : endDate },
    evidence,
    finishedAmounts: new Map(actual.map((p) => [utcDay(p.date), p.value])),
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
  /** The same days as YYYY-MM-DD: a date with a year must be one of these. */
  fullDays: Set<string>;
  counts: Set<number>;
  /** "the last N days" / "N finished days" must be exactly this (review N-2). */
  finishedDays: number;
  credit: boolean;
  spike: boolean;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const isoDay = (y: number, m: number, d: number) => `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
const dayKey = (day: string) => `${Number(day.slice(5, 7))}-${Number(day.slice(8, 10))}`;

/** Signed cents of a fact as the page shows it ("−$0.08" → −8, "$0.00" → 0); null for "<$0.01". */
function shownCents(text: string): number | null {
  if (text.startsWith('<')) return null;
  const cents = Math.round(Number(text.replace(/[^\d.]/g, '')) * 100);
  return (text.startsWith(MINUS) || text.startsWith('-')) && cents !== 0 ? -cents : cents;
}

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
    fullDays: new Set(days),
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
  ['trend', /\b(?:increas|decreas|grow|declin|trend|ris(?:e|es|ing)\b|rose\b|fall|fell\b|drop|upward|downward|accelerat|slow(?:s|ed|ing|down)\b|climb|soar|skyrocket|balloon|escalat|plummet|plung|shr[aiu]nk|higher\b|lower\b|(?:go|goes|going|went|gone)\s+(?:up|down)\b)/i],
  ['multiple', /\b(?:twice|thrice)\b|\b(?:\w+-)?(?:two|three|four|five|six|seven|eight|nine|ten|many|several|multi|\d)-?fold\b|\b(?:doubl|tripl|quadrupl)\w*|\b(?:three|four|five|six|seven|eight|nine|ten|\d+(?:\.\d+)?)\s*(?:times|x)\b/i],
];
/** A conditional rise in a risk line ("may rise slightly", "could be higher"): not a trend claim. */
const CONDITIONAL_RISE = /\b(?:may|might|could)\s+(?:\w+\s+)?(?:rise|increase|grow|go up|be (?:(?:slightly|somewhat) )?higher)\b/gi;
/** The spike rule itself ("more than twice the daily average"): a fact when the text is about a spike day. */
const SPIKE_RULE = /\b(?:more than|over) twice the (?:finished-day |daily )?average\b/gi;
/**
 * "below $0", the only place a whole "$0" may stand (B-2). The checks read it
 * as "below zero", so any "$0" left over is an amount, and is rejected.
 */
const BELOW_WHOLE_ZERO = /\b(below|under|less than)\s+\$0(?!\w|[.,]\d)/gi;
const maskBelowZero = (text: string) => text.replace(BELOW_WHOLE_ZERO, '$1 zero');
/**
 * The spike rule's own wording, after its average: ", counting days below $0
 * as $0" says what that average is. On a spike line only, this exact phrase is
 * taken out before the checks (it is not a credit claim, and its "$0" is no amount).
 */
const SPIKE_AVERAGE_PHRASE = /,\s*counting days below \$0 as \$0(?=[.;]|$)/g;
/** "fell below $0" is a credit claim (checked as one), not a trend claim. */
const FELL_BELOW_ZERO = /\b(?:fell|dropped|dipped|went|goes|go)\s+below\s+zero\b/gi;
/** The projection floor ("never shown below $0", "can't go below zero"): not a claim that a day ended below $0. */
const FLOOR_PHRASE = /\b(?:never|not|cannot|can['’]t|won['’]t|doesn['’]t|isn['’]t)\s+(?:(?:be|is|are|go|goes|fall|falls|drop|drops|dip|dips|get|gets|shown|show|shows|displayed|allowed|projected|estimated|ever|as)\s+){0,2}?(?:below|under|less than)\s+zero\b/gi;
/** Something below $0: needs a credit item. */
const BELOW_ZERO = /\b(?:below|under|less than)\s+zero\b|\bnegative\b/i;
const CREDIT_DAYS = /\bcredit days?\b/i;
/** "Zero" in words where it is not "below zero": the same claim as "$0", and no fact is read that way. */
const ZERO_CLAIM = /(?<!\b(?:below|under|less than)\s+)\bzero\b|\bnil\b|\bnothing\b|\b(?:for|be|is|are)\s+free\b|\bfree of charge\b|\bcost-free\b|\bno\s+(?:net\s+)?(?:spend|spending|costs?|charges?)\b/i;
/** Recommendations have no savings or resource findings behind them. */
const RECOMMENDATION_CLAIMS: Array<[string, RegExp]> = [
  ['savings', /\bsav(?:e|es|ed|ing|ings)\b/i],
  ['resource_action', /rightsiz|right-siz|terminat|delet|shut ?down|downsiz|purchas|\bcommit|\bstop\b|\bremove\b/i],
];

const UNITS = ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen'];
const TENS = ['twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety'];
/** A number in words, up to "ninety-nine". */
const NUMBER_WORD = `(?:(?:${TENS.join('|')})(?:[\\s-](?:${UNITS.slice(0, 9).join('|')})\\b)?|${[...UNITS].reverse().join('|')}|single)`;
/** A count in digits or words. */
const COUNT = `(?:\\d[\\d,]*|${NUMBER_WORD})`;

/** The value of a COUNT match. */
function countValue(text: string): number {
  if (/^\d/.test(text)) return Number(text.replace(/,/g, ''));
  return text.toLowerCase().split(/[\s-]+/).reduce((sum, w) => (
    sum + (w === 'single' ? 1 : TENS.includes(w) ? (TENS.indexOf(w) + 2) * 10 : UNITS.indexOf(w) + 1)), 0);
}

/** Strip markdown emphasis, as the page shows it. */
const plain = (text: string) => text.replace(/\*\*(.*?)\*\*/g, '$1').replace(/\*(.*?)\*/g, '$1').trim();

/** A dollar amount in the text: optional "<", a minus (true, hyphen or en dash) before or after the "$" or "US$", digits, decimals. */
const AMOUNT = /(<\s*)?([−–-]\s*)?(?:US)?\$\s*([−–-]\s*)?(\d[\d,]*)(\.\d+)?/g;

/** A fact's figure as it reads: signed cents, or 'lt' for "<$0.01". */
type Figure = number | 'lt';
const figure = (shown: string): Figure => shownCents(shown) ?? 'lt';

interface WrittenAmount {
  at: number;
  end: number;
  /** What the amount says; null when it is not written in a form a fact is shown in. */
  figure: Figure | null;
}

// --- How an amount is written (B-1). Negative: a true minus, hyphen or en dash
// on the amount ("−$0.61", "-$0.61", "–$0.61", "−US$0.61", "$−0.61"), "minus
// $0.61", and accounting parentheses ("averaged ($0.61) a day"). A negative
// amount is compared as negative, so it can only be a fact below $0. Anything
// else around an amount that a reader could take as a sign, another currency
// or a scale makes it unreadable, and the text is rejected: never read as the
// positive amount.

/** Characters the text may use: any other (other dashes and minus signs, zero-width, full-width, homoglyphs) is rejected. */
const OTHER_CHARACTER = /[^\x20-\x7E\n\r\t\u00A0\u202F−–—‘’“”…≈•]/;
/** Words that may stand between a word and its amount ("projected at about an estimated $19.47"). */
const FILLER = '(?:(?:about|around|roughly|approximately|approx\\.?|an?|the|some|estimated|only|just|nearly|almost|net|at|worth)\\s+)*';
/**
 * What may lead to an unsigned amount (filler between): the start, ordinary
 * punctuation, a verb or preposition, or a spend noun. Any other word ("less",
 * "a loss of", "a credit of", "below") may be a sign, so it is rejected ("minus" is read first).
 */
const LEADS_TO_AMOUNT = new RegExp(`(?:^|[,:;.!?(]|\\b(?:is|was|were|are|be|been|to|at|from|and|or|on|in|with|uses?|using|as|that|projected|expected|forecast(?:ed)?`
  + '|project|projects|estimate|expect|predict|see|spend|spent|cost|costs|costing|reach|reaches|reached|reaching|hit|total|totals|totall?ed|totall?ing|average|averages|averaged|averaging|days?|\\d+'
  + `|(?:average|pace|rate|total|projection|forecast|estimate|spend|spending|cost|figure|amount|value|lowest|highest|peak|spike|low|high|day)\\s+of))\\s*${FILLER}[~≈]?\\s*$`, 'i');
/** Right after an amount: a trailing sign or credit word, a letter or digit, a scale, or arithmetic. */
const CHANGES_AFTER = /^(?:\w|[.,]\d|\s*[\p{Pd}−]|\s*(?:[x*^+]|times\b)|\s*(?:k|m|mm|b|bn|t|tn|mil|bil|hundreds?|thousands?|millions?|billions?|trillions?|grand|dozen|lakhs?|crores?|cr|dr)\b|\s*(?:(?:a|per)\s+day\s+)?(?:(?:in|of|as)\s+)?(?:an?\s+)?(?:credits?|refunds?|deficit|negative|below|under|beneath|less than|in the red)\b)/iu;
/** "the daily average ($0.61)", "the average daily spend ($0.61)" (the spike rule): the one place an unsigned amount may be alone in parentheses (otherwise that is accounting for a negative). */
const AVERAGE_IN_PARENTHESES = /\bthe\s+(?:(?:[\w-]+\s+){0,3}average|average\s+daily\s+spend)\s*\($/i;
/** "dollars", "cents" and currency codes: every amount is written with "$" (or "US$"). */
const CURRENCY_WORD = /\b(?:dollars?|cents?|bucks|USD|EUR|GBP|CAD|AUD)(?![a-z])/i;
/** "minus $0.61", "minus about $0.61": the word right before its amount (elsewhere it is ordinary prose). */
const MINUS_WORD = new RegExp(`\\bminus\\s+${FILLER}$`, 'i');
/** A verb or preposition before "($0.61)": accounting parentheses for a negative. After a noun ("a credit ($0.08)") it may be an aside, so it is unreadable. */
const ACCOUNTING_LEAD = new RegExp(`\\b(?:is|was|were|are|be|been|to|at|projected|estimated|expected|reach(?:es|ed)?|total(?:s|l?ed)?|averages|averaged|averaging)\\s+${FILLER}\\(\\s*$`, 'i');

/** Words for an amount below $0 anywhere in the text: the facts have a sign, or a credit day, and no other word for it. */
const SIGN_NOUN = /\b(?:loss(?:es)?|deficit|surplus|shortfall|overdrawn|in the red)\b|\b(?:as|at|be|is|are|was|to|in)\s+an?\s+(?:net\s+)?(?:credit|refund)\b/i;

/** The sign the text around an amount gives it ("glued": the amount's own sign); null when it cannot be read. */
function signOf(before: string, after: string, glued: boolean): 'positive' | 'negative' | null {
  // Directly before: the start, a space, "~", "≈" or an opening "(" ("AU$", "+$" are not the "$" amount of a fact).
  if (!/(?:^|[\s~≈(])$/.test(before)) return null;
  if (CHANGES_AFTER.test(after)) return null;
  // The nearest character before: a word, a number or ordinary punctuation, never another sign.
  const near = before.replace(/[\s~≈]+$/, '');
  if (near !== '' && !/[A-Za-z0-9,:;.)?!(]$/.test(near)) return null;
  if (MINUS_WORD.test(before)) return glued ? null : 'negative';
  if (glued) return 'negative';
  if (near.endsWith('(')) {
    const closed = /^\s*\)/.test(after);
    if (closed && AVERAGE_IN_PARENTHESES.test(near)) return 'positive';
    return closed && ACCOUNTING_LEAD.test(near) ? 'negative' : null;
  }
  return LEADS_TO_AMOUNT.test(before) ? 'positive' : null;
}

/** Every dollar amount in the text ("below $0" already masked). */
function writtenAmounts(text: string): WrittenAmount[] {
  return [...text.matchAll(AMOUNT)].map((m) => {
    const at = m.index ?? 0;
    const end = at + m[0].length;
    const [lt, s1, s2, whole, frac] = [m[1], m[2], m[3], m[4], m[5]];
    const value = Number(`${whole.replace(/,/g, '')}${frac ?? ''}`);
    const cents = Math.round(value * 100);
    const sign = signOf(text.slice(0, at), text.slice(end), !!(s1 || s2));
    const negative = sign === 'negative';
    const readable = sign !== null
      && frac?.length === 3 // two decimals: a whole-dollar amount is a rounding of a fact
      && /^(?:0|[1-9]\d*|[1-9]\d{0,2}(?:,\d{3})+)$/.test(whole)
      && !(s1 && s2)
      && !/^[–-]\s/.test(s1 ?? s2 ?? '') // "day - $0.08": a dash between words, not a sign
      && !(negative && (cents === 0 || !!lt)) // "−$0.00" and "−<$0.01" are never how a fact reads
      && (!lt || value === 0.01);
    return { at, end, figure: !readable ? null : lt ? 'lt' : negative ? -cents : cents };
  });
}

/**
 * Rejection codes for one piece of text (empty = every amount, date, count and
 * claim is supported). `conditionalRise`: a risk line may say spend "may rise".
 */
function check(text: string, allowed: Allowed, claimSets: Array<Array<[string, RegExp]>>, opts: { conditionalRise?: boolean } = {}): string[] {
  const reasons: string[] = [];
  if (text.length === 0) return ['empty'];
  if (text.length > 900) reasons.push('too_long');

  const masked = maskBelowZero(text);
  let claimText = masked.replace(FELL_BELOW_ZERO, ' below zero ');
  if (allowed.spike) claimText = claimText.replace(SPIKE_RULE, ' ');
  if (opts.conditionalRise) claimText = claimText.replace(CONDITIONAL_RISE, ' ');
  for (const set of claimSets) for (const [code, re] of set) if (re.test(claimText)) reasons.push(`claim:${code}`);
  // "never shown below $0" is the projection floor, not a claim; a day that ended (or fell) below $0 is a credit claim.
  const noFloor = masked.replace(FLOOR_PHRASE, ' ');
  if ((BELOW_ZERO.test(noFloor) || CREDIT_DAYS.test(noFloor)) && !allowed.credit) reasons.push('claim:credit');
  // Only a finished day can be below $0: never the projection, and the average only as its own signed figure.
  if (noFloor.replace(DATE, ' ').replace(AMOUNT, ' ').split(CLAUSE_END).some((c) => BELOW_ZERO.test(c) && (PROJECTION.test(c) || /\baverag/i.test(c) || BARE_WINDOW.test(c)))) reasons.push('claim:below_zero');
  if (ZERO_CLAIM.test(masked)) reasons.push('claim:zero');
  if (/\bspike|\bsurge|\bjump/i.test(text) && !allowed.spike) reasons.push('claim:spike');

  // A "$" that is not followed by a number ("$NaN", "$undefined"), or a non-number word.
  if (/\$(?!\s*[−–-]?\s*\d)/.test(text) || /\b(?:NaN|Infinity|undefined|null)\b/.test(text)) reasons.push('amount');

  if (OTHER_CHARACTER.test(text)) reasons.push('character');
  if (CURRENCY_WORD.test(masked) || SIGN_NOUN.test(masked)) reasons.push('amount');

  // The finished-day count is bound to its meaning: "the last N days" / "N finished days" is exactly the facts' count.
  for (const m of text.matchAll(HISTORY_SPAN)) {
    if (countValue(m[1] ?? m[2]) !== allowed.finishedDays) reasons.push('count');
  }
  // The history is counted in days only.
  if (HISTORY_PERIOD.test(text)) reasons.push('count');

  // Dollar amounts: each written plainly and equal, WITH its sign, to a fact as the page shows it.
  const amounts = writtenAmounts(masked);
  for (const a of amounts) {
    if (a.figure === null || !(a.figure === 'lt' ? allowed.subCent : allowed.cents.has(a.figure))) reasons.push('amount');
  }
  let rest = masked.replace(AMOUNT, ' ');
  // A true minus that is not an amount's sign, a dash stuck to the front of a word, or a sentence calling an unsigned amount negative.
  if (/−/.test(rest) || /(?:^|[\s(])[–—-](?=\w)/.test(rest)) reasons.push('amount');
  for (const sentence of sentences(noFloor)) {
    if (/\bneg(?:ative(?:ly)?)?\b/i.test(sentence) && writtenAmounts(sentence).some((a) => !(typeof a.figure === 'number' && a.figure < 0))) reasons.push('amount');
  }
  // Dates: "Nov 5", "November 5th", "Nov 5, 2026".
  rest = rest.replace(/\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?\b(?:,?\s+(\d{4}))?/g, (_m, mon: string, d: string, y: string | undefined) => {
    if (!allowed.days.has(`${MONTHS.indexOf(mon) + 1}-${Number(d)}`)) reasons.push('date');
    if (y !== undefined && !allowed.fullDays.has(isoDay(Number(y), MONTHS.indexOf(mon) + 1, Number(d)))) reasons.push('date');
    return ' ';
  });
  // Counts in words: "one day", "a single spike day"; from thirteen up, anywhere ("ninety").
  for (const m of rest.matchAll(new RegExp(`\\b(${NUMBER_WORD})\\b(\\s+(?:finished\\s+|credit\\s+|spike\\s+)?days?\\b)?`, 'gi'))) {
    const n = countValue(m[1]);
    if ((m[2] !== undefined || n > 12) && !allowed.counts.has(n)) reasons.push('count');
  }
  if (/\b(?:hundreds?|thousands?|millions?|billions?|dozens?)\b/i.test(rest)) reasons.push('number');
  // Any other number: a whole count the facts contain.
  for (const m of rest.matchAll(/\d+(?:[.,]\d+)*/g)) {
    const n = Number(m[0].replace(/,/g, ''));
    if (!/^\d+$/.test(m[0].replace(/,/g, '')) || !allowed.counts.has(n)) reasons.push('number');
  }
  return [...new Set(reasons)];
}

// ---------------------------------------------------------------------------
// What each amount is said to be (B-2)
// ---------------------------------------------------------------------------

/** The figure each meaning has: an amount may stand only for the meaning the text gives it. */
interface Roles {
  next30: Set<Figure>;
  next90: Set<Figure>;
  /** The 90-day total "a month" (its third). */
  month: Set<Figure>;
  average: Set<Figure>;
  total: Set<Figure>;
  lowest: Set<Figure>;
  highest: Set<Figure>;
  /** A named finished day: any of the days' figures (dateReasons then binds it to that exact day). */
  day: Set<Figure>;
}

const projectedFigures = (...amounts: number[]) => new Set<Figure>(amounts.map((n) => figure(projectedUsd(n))));
const recordedFigures = (...amounts: number[]) => new Set<Figure>(amounts.map((n) => figure(recordedUsd(n))));
const NONE: Set<Figure> = new Set();

/** "Nov 5", "Nov. 5", "November 5th, 2026". */
const DATE = /\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?\b(?:,?\s+(\d{4})\b)?/g;
const CLAUSE_END = /[,;:.!?]\s|\s[–—-]\s|\b(?:and|but|while|although|though)\b/i;
const LOOKING_BACK = '(?:last|past|previous|prior|trailing|preceding|latest|most\\s+recent)';
/** "the last 86 days", "86 finished days", "86 days of history": the history used. */
const HISTORY_SPAN = new RegExp(`\\b${LOOKING_BACK}\\s+(${COUNT})[\\s-]+(?:[a-z]+[\\s-]+){0,2}?days?\\b|\\b(${COUNT})[\\s-]+(?:(?:finished|complete|completed|full|final|recorded|historical)[\\s-]+days?\\b|days?\\s+of\\s+(?:finished\\s+|recorded\\s+)?(?:history|data|spend)\\b)`, 'gi');
const HISTORY_PERIOD = new RegExp(`\\b${LOOKING_BACK}\\s+(?:${COUNT}\\s+)?(?:weeks?|months?|quarters?|years?)\\b`, 'i');
/** A 30- or 90-day mention that is not the history used or a count of days that ended a way (dates and the history are taken out first). */
const BARE_WINDOW = /\b(30|90|thirty|ninety)\b(?!\s+(?:credit|spike)\b|\s+days?\s+(?:ended|were)\b)/i;
/** Another period: "a month" is the 90-day third, the rest have no figure. */
const OTHER_PERIOD = /\b(month|week|quarter|year|annual|fortnight)(?:s|ly)?\b/i;
const PROJECTION = /\b(?:project|forecast|estimat|expect|predict|anticipat)\w*|\b(?:outlook|upcoming|coming|ahead|future|next|following|will|would|should|may|might|could|likely)\b/i;
const AVERAGE = /\baverag\w*|\b(?:mean|median|typical|typically|usual|usually|normal|normally|each|every|per)\b/i;
const DAILY = /\bdaily\b/i;
const TOTAL = /\btotal\w*|\b(?:altogether|overall|sum)\b/i;
const LOWEST = /\blowest\b/i;
const HIGHEST = /\b(?:highest|peak\w*)\b/i;
const RANGE = /\brang(?:e|es|ed|ing)\b/i;
const DAY = /\b(?:one|single|spike|surge|credit)\s+(?:\w+\s+)?days?\b|\bspike\b|\bcredit\s+of\b/i;
/** Straight after an amount: the rate it is, or the window it is for. */
const A_DAY = /^\s*(?:(?:a|per|each|every)\s+day\b|\/\s*day\b|daily\b)/i;
const A_MONTH = /^\s*(?:(?:a|per|each|every)\s+month\b|\/\s*month\b|monthly\b)/i;
const OTHER_RATE = /^\s*(?:(?:an?|per|each|every)\s+(?!day\b|month\b)\w+|\/(?!\s*(?:day|month)\b))/i;
const FOR_WINDOW = /^\s*(?:is\s+|are\s+)?(?:projected\s+|estimated\s+|expected\s+)?(?:over|for|in|during|across)\s+(?:the\s+)?(?:next\s+|coming\s+|upcoming\s+)?(30|90|thirty|ninety)[\s-]+days?\b/i;

/** Sentences; "Nov. 30" does not end one. */
const sentences = (text: string) => text.split(/(?<=[.!?])(?<!\b(?:Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sept?|Oct|Nov|Dec)\.)\s+/);

/** The last place `re` matches in the text, or −1. */
function lastAt(text: string, re: RegExp): number {
  let at = -1;
  for (const m of text.matchAll(new RegExp(re.source, 'gi'))) at = m.index ?? at;
  return at;
}

/**
 * Every amount is bound to the meaning the sentence gives it, and must be that
 * meaning's own figure: a 30- or 90-day projection its window's total, an
 * average (or "a day") the finished-day average, a total, a lowest, highest or
 * named day theirs. An amount the sentence gives no meaning, or two, is
 * rejected, and a sentence about the projection never holds a finished day's
 * amount. "below $0" is already masked.
 */
function roleReasons(text: string, roles: Roles, facts: ForecastFacts): string[] {
  const projectionDays = new Set([facts.today, facts.next30End, facts.next90End].map(dayKey));
  const dayFigures = new Set([facts.low.date, facts.high.date, ...facts.evidence.flatMap((e) => e.dates)].map(dayKey));
  const windowFigures = (word: string) => (/^(?:30|thirty)$/i.test(word) ? roles.next30 : roles.next90);

  for (const raw of sentences(text)) {
    const amounts = writtenAmounts(raw);
    if (amounts.length === 0) continue;
    // Dates and the history used, read as cue words of the same length (so positions stay): they hold numbers of their own.
    let projects = false;
    const cue = (m: string, word: string) => word.padEnd(m.length, ' ').slice(0, m.length);
    const sentence = raw
      .replace(DATE, (m, mon: string, d: string) => {
        const key = `${MONTHS.indexOf(mon) + 1}-${Number(d)}`;
        if (projectionDays.has(key)) { projects = true; return cue(m, ''); }
        return cue(m, dayFigures.has(key) ? '@' : '#');
      })
      .replace(HISTORY_SPAN, (m) => cue(m, '#'));
    const words = sentence.replace(AMOUNT, ' ');
    if (PROJECTION.test(words) || BARE_WINDOW.test(words)) projects = true;

    let previous: Set<Figure> | null = null;
    let lastWindow: Set<Figure> | null = null;
    let from = 0;
    for (const [i, a] of amounts.entries()) {
      const before = sentence.slice(from, a.at);
      const after = sentence.slice(a.end, amounts[i + 1]?.at ?? sentence.length);
      const aDay = after.match(A_DAY);
      const aMonth = after.match(A_MONTH);
      const forWindow = after.match(FOR_WINDOW);
      const attached = aDay ?? aMonth ?? forWindow;
      from = a.end + (attached ? attached[0].length : 0);

      const inBefore = [...before.matchAll(new RegExp(BARE_WINDOW.source, 'gi'))];
      const windows = new Set(inBefore.map((m) => windowFigures(m[1])));
      const windowAt = inBefore.at(-1)?.index ?? -1;
      const averageAt = lastAt(before, AVERAGE);
      const dailyAt = lastAt(before, DAILY);
      const projectionAt = lastAt(before, PROJECTION);
      const dayAt = Math.max(...[LOWEST, HIGHEST, RANGE, DAY, /@/].map((re) => lastAt(before, re)));
      const later = after.match(BARE_WINDOW);

      // Every set the amount must be in; one empty set (or none at all) rejects it.
      const must: Array<Set<Figure>> = [];
      if (OTHER_RATE.test(after) || OTHER_PERIOD.test(before)) {
        must.push(NONE);
      } else if (windows.size > 0) {
        const [w] = windows;
        must.push(windows.size > 1 ? NONE : aMonth && w === roles.next90 ? roles.month : w);
        // "the next 30 days, at $x a day / on average / a day of": not the window's total.
        if (aDay || averageAt > windowAt || dailyAt > windowAt || dayAt > windowAt) must.push(NONE);
        if (forWindow) must.push(windowFigures(forWindow[1]));
      } else if (aDay) {
        must.push(projectionAt > averageAt || FOR_WINDOW.test(after.slice(aDay[0].length)) ? NONE : roles.average);
      } else if (aMonth) {
        must.push(lastWindow === roles.next90 ? roles.month : NONE);
      } else if (averageAt >= 0 && averageAt > projectionAt) {
        must.push(forWindow ? NONE : roles.average);
      } else if (projects) {
        // A projection must say its window: attached to it, earlier in the sentence, or after it.
        must.push(dayAt >= 0 || dailyAt > projectionAt ? NONE
          : forWindow ? windowFigures(forWindow[1])
            : lastWindow ?? (later ? windowFigures(later[1]) : NONE));
      } else {
        must.push(finishedFigures(before, roles) ?? previous ?? finishedFigures(after, roles) ?? (AVERAGE.test(after) ? roles.average : NONE));
      }

      if (a.figure === null || !must.every((set) => set.has(a.figure as Figure))) return ['amount_role'];
      previous = must[0];
      if (windows.size === 1) [lastWindow] = windows;
      if (forWindow) lastWindow = windowFigures(forWindow[1]);
    }
  }
  return [];
}

/** The figures a finished-day cue allows ("the lowest", "a spike day", "on Nov 5", "in total"); null with no cue. `@` is a day with a figure, `#` the history used. */
function finishedFigures(words: string, roles: Roles): Set<Figure> | null {
  const named = [...(LOWEST.test(words) ? [roles.lowest] : []), ...(HIGHEST.test(words) ? [roles.highest] : [])];
  if (named.length > 0) return new Set(named.flatMap((set) => [...set]));
  if (DAILY.test(words) && !RANGE.test(words)) return roles.average;
  if (TOTAL.test(words) || words.includes('#')) return roles.total;
  // A span of days is the history used, not one day.
  if (/@\s*[–—-]\s*@|@\s*(?:to|through|until)\s+@|\bbetween\s+@/i.test(words)) return roles.total;
  return RANGE.test(words) || DAY.test(words) || words.includes('@') ? roles.day : null;
}

// ---------------------------------------------------------------------------
// Which day each named date is, and whose amount it is given (round 4)
// ---------------------------------------------------------------------------

const MONTH_WORD = '(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';
const ORDINAL_WORD = '(?:(?:twenty|thirty)[\\s-])?(?:first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth|eleventh|twelfth|thirteenth|fourteenth|fifteenth|sixteenth|seventeenth|eighteenth|nineteenth|twentieth|thirtieth)';
/**
 * A calendar date in a form that is not read ("5 Nov", "nov 5", "Nov-5",
 * "November fifth", "the 5th", "11/5", "2026-11-05", "Nov 5–13", "Nov 5 '26"):
 * rejected, never guessed. Tested on text whose "Nov 5" dates read "@@".
 */
const UNREAD_DATE: RegExp[] = [
  new RegExp(`\\b${MONTH_WORD}(?![a-z])[\\s.,/–-]*(?:the\\s+)?(?:\\d|${ORDINAL_WORD}\\b)`, 'i'),
  new RegExp(`\\b(?:\\d{1,2}(?:st|nd|rd|th)?|${ORDINAL_WORD})[\\s./–-]*(?:(?:day\\s+)?of\\s+)?${MONTH_WORD}\\b`, 'i'),
  new RegExp(`\\bthe\\s+${ORDINAL_WORD}\\s+of\\b`, 'i'),
  /\b\d{1,2}(?:st|nd|rd|th)\b/i,
  /\b\d{1,4}\/\d{1,2}\b|\b\d{4}[–-]\d{1,2}\b|\b\d{1,2}[–-]\d{1,2}\b/,
  // A second day number on a date ("Nov 5 and 13", "Nov 5–13"), a short year, or a number run into one ("5 Nov 13").
  /@\s*(?:[,/&–-]|and\b|or\b|to\b|through\b|until\b)\s*(?:the\s+)?\d{1,2}\b(?!\s*-?\s*(?:finished|complete|completed|full|final|recorded|historical|credit|spike|days?)\b)/i,
  /@\s*,?\s*['’]\s*\d/,
  /\b\d{1,2}[\s.]*@/,
];
/** A day named by its distance from another, or by its weekday or holiday: never resolved, so rejected. */
const RELATIVE_DAY: RegExp[] = [
  /\b(?:yesterday|tomorrow|tonight|overnight|weekend|ago)\b/i,
  /\b(?:mon|tues|wednes|thurs|fri|satur|sun)days?\b/i,
  /\b(?:Mon|Tues?|Wed|Thur?s?|Fri|Sat|Sun)(?:\.|,|\s|$)/,
  /\b(?:days?|weeks?|months?|years?)\s+(?:earlier|later|beforehand|afterwards?)\b|\bthe\s+day\s+(?:before|after)\b/i,
  /\b(?:(?:the|this|that|very)\s+)?(?:next|following|previous|prior|preceding|other|first|last|final|latest|most\s+recent|second|third)\s+(?:(?:finished|complete|completed|recorded|calendar)\s+)?day\b/i,
  /\b(?:this|last|next|previous|prior|following|same|past|coming)\s+(?:morning|evening|night|week|month|quarter|year)\b/i,
  /\beve\s+of\b|\b(?:thanksgiving|halloween|christmas|new\s+year|hanukkah|easter|labou?r\s+day|memorial\s+day|veterans\s+day|independence\s+day|election\s+day|valentine)/i,
  new RegExp(`\\b(?:early|mid|late|start\\s+of|beginning\\s+of|middle\\s+of|end\\s+of)[\\s-]+${MONTH_WORD}\\b`, 'i'),
];
/** "today" may only start the projected window ("the next 30 days, from today"). */
const TODAY = /\btoday\b/i;
const FROM_TODAY = /\b(?:from|starting|beginning)\s+today\b/i;

/** Words before a date that make it the edge of a span. */
const SPAN_START = /\b(?:from|since|starting|beginning)(?:\s+on)?\s+$/i;
const SPAN_END = /\b(?:through|until|till|by|to|up\s+to|ending|as\s+of)(?:\s+on)?\s+$/i;
/** Another period next to a date: there is no figure for it. */
const SPAN_OTHER = /\b(?:before|after|prior\s+to|following|preceding|past)\s+(?:the\s+)?$/i;
const SPAN_JOIN = /^\s*(?:[–-]|to|through|until|till)\s*$/i;
const SPAN_BETWEEN = /\bbetween\s+(?:the\s+)?$/i;
/** A date right after an amount: "−$0.08 on Nov 13", "($1.38, Nov 5)", "$0.61 a day (Nov 5)". */
const ATTACHED = /^\s*,?\s*(?:\(\s*)?(?:(?:(?:only|just|back|all|again)\s+)?(?:on|for|in|of|at|around|about|near|during|over|dated|from|as)\s+(?:the\s+)?(?:(?:day|date)\s+(?:of\s+)?)?)?$/i;
const ATTACHED_WEAKLY = /^\s*,\s*$/;
const CLAUSE_BREAK = /[,;:()]|[.!?]\s|\s[–-]\s|\b(?:and|but|while|whereas|although|though|with|including|despite)\b/i;
const CONJUNCTION = /;|\b(?:and|but|while|whereas)\b/i;
/** "On Nov 5, …", "Nov 5: …": a date that opens its clause dates everything in it. */
const OPENS_CLAUSE = /(?:^|[,;:(.!?]\s*|\b(?:and|but|while|then|so|also)\s+)(?:(?:on|for|by|in|at|as\s+of|around|about|near|during|over)\s+)(?:the\s+)?$/i;
const OPENS_BARE = /(?:^|[,;:(.!?]\s*)$/;
/** "more than twice the daily average ($0.61)", "… the average daily spend ($0.61)": the average beside a day, not that day's amount. */
const ABOVE_AVERAGE = /\b(?:(?:more\s+than|over)\s+(twice)|above|more\s+than|over|against|versus|vs\.?|compared\s+(?:to|with))\s+(?:the|your|an?|its)?\s*(?:(?:[\w-]+\s+){0,2}average\b|average\s+daily\s+spend\b)(?:\s+of)?\s*[,(]?\s*(?:about\s+)?$/i;
/** The sentence goes on from the one before ("It was …", "That day …"). */
const GOES_ON = /^(?:it|its|that|this|these|those|they|their|both|which|there|then|the\s+(?:day|date|amount|figure|spike|credit|same|former|latter))\b/i;

interface NamedDate {
  at: number;
  end: number;
  /** YYYY-MM-DD; null when it is no day from the history to the end of the projection, or could be two of them. */
  day: string | null;
}

/** Every "Nov 5" in the text as one exact day. A date without a year must be the only such day; it is never guessed. */
function namedDates(text: string, facts: ForecastFacts): NamedDate[] {
  const [firstYear, lastYear] = [facts.startDate, facts.next90End].map((d) => Number(d.slice(0, 4)));
  return [...text.matchAll(DATE)].map((m) => {
    const at = m.index ?? 0;
    const month = MONTHS.indexOf(m[1]) + 1;
    const candidates: string[] = [];
    for (let y = firstYear; y <= lastYear; y++) {
      const iso = isoDay(y, month, Number(m[2]));
      if (iso >= facts.startDate && iso <= facts.next90End && (m[3] === undefined || Number(m[3]) === y)) candidates.push(iso);
    }
    const realMonth = new RegExp(`^${MONTH_WORD}\\b`, 'i').test(m[0]);
    return { at, end: at + m[0].length, day: realMonth && candidates.length === 1 ? candidates[0] : null };
  });
}

/**
 * Every date is one certain day, and an amount given to a day is that day's
 * own finished amount, exactly (sign included). Runs beside roleReasons, so it
 * only ever rejects more. "below $0" is already masked.
 */
function dateReasons(text: string, facts: ForecastFacts): string[] {
  const reasons = new Set<string>();
  const dates = namedDates(text, facts);
  const amounts = writtenAmounts(text);
  if (dates.some((d) => d.day === null)) reasons.add('date');
  // Same length as the text, dates as "@@@" and amounts as "¤¤¤": no digit or full stop of theirs is read as prose.
  let line = text;
  for (const [marks, sign] of [[dates, '@'], [amounts, '¤']] as const) {
    for (const x of marks) line = line.slice(0, x.at) + sign.repeat(x.end - x.at) + line.slice(x.end);
  }
  if ([...UNREAD_DATE, ...RELATIVE_DAY].some((re) => re.test(line))) reasons.add('date');

  for (const [from, to] of sentenceGroups(line)) {
    const within = <T extends { at: number; end: number }>(xs: T[]) => xs.filter((x) => x.at >= from && x.end <= to)
      .map((x) => ({ ...x, at: x.at - from, end: x.end - from }));
    groupReasons(line.slice(from, to), within(dates), within(amounts), facts).forEach((r) => reasons.add(r));
  }
  return [...reasons];
}

/** Sentences as [from, to), joined where one goes on from the other or an amount's only date is in the other. */
function sentenceGroups(line: string): Array<[number, number]> {
  const parts: Array<[number, number]> = [];
  let at = 0;
  for (const m of line.matchAll(/[.!?]\s+/g)) {
    parts.push([at, (m.index ?? 0) + m[0].length]);
    at = (m.index ?? 0) + m[0].length;
  }
  parts.push([at, line.length]);
  const undatedDay = (s: string) => s.includes('¤') && !s.includes('@') && !GIVEN_OTHERWISE.test(s) && s.search(HISTORY_SPAN) < 0;
  const groups: Array<[number, number]> = [];
  let before = '';
  for (const [from, to] of parts) {
    const s = line.slice(from, to);
    const last = groups.at(-1);
    const short = before.includes('@') && (before.match(/[A-Za-z]+/g) ?? []).length <= 3;
    if (last && (GOES_ON.test(s) || /^[^A-Z]/.test(s) || short || (undatedDay(s) && before.includes('@')) || (undatedDay(before) && s.includes('@')))) last[1] = to;
    else groups.push([from, to]);
    before = s;
  }
  return groups;
}

/** A meaning of its own for an amount with no date: the average, a total, a window, the lowest or highest day. */
const GIVEN_OTHERWISE = new RegExp([AVERAGE, DAILY, TOTAL, LOWEST, HIGHEST, RANGE, BARE_WINDOW, OTHER_PERIOD].map((re) => `(?:${re.source})`).join('|'), 'i');

function groupReasons(line: string, dates: NamedDate[], amounts: WrittenAmount[], facts: ForecastFacts): string[] {
  const reasons: string[] = [];
  const amountOf = (day: string | null) => (day === null ? undefined : facts.finishedAmounts.get(day));
  const isFigure = (a: WrittenAmount, ...values: number[]) => values.some((v) => figure(recordedUsd(v)) === a.figure);
  const isProjected = (a: WrittenAmount, ...values: number[]) => values.some((v) => figure(projectedUsd(v)) === a.figure);
  const previousAmount = (at: number) => amounts.filter((a) => a.end <= at).at(-1);
  const nextAmount = (at: number) => amounts.find((a) => a.at >= at);

  if (TODAY.test(line) && amounts.length > 0 && !(FROM_TODAY.test(line) && BARE_WINDOW.test(line))) reasons.push('date');

  // Spans ("Sep 4 – Nov 28", "from Nov 30", "through Dec 29"): the history used or a projected window, with its own figures beside it.
  const singles: NamedDate[] = [];
  const history = (a: WrittenAmount) => isFigure(a, facts.average, facts.total, facts.low.amount, facts.high.amount, ...facts.evidence.flatMap((e) => e.amounts));
  const in30 = (a: WrittenAmount) => isProjected(a, facts.next30);
  const in90 = (a: WrittenAmount) => isProjected(a, facts.next90, facts.next90 / 3);
  const checkSpan = (at: number, end: number, fits: Array<(a: WrittenAmount) => boolean>) => {
    if (amounts.length === 0) return;
    const lead = line.slice(0, at);
    const window = lead.match(/\b(30|90|thirty|ninety)[\s-]+days?\s*[(,]?\s*(?:from\s+)?$/i);
    const bound = lead.search(new RegExp(`(?:${HISTORY_SPAN.source})\\s*[(,]?\\s*(?:from\\s+)?$`, 'i')) >= 0
      ? history
      : window ? (/^(?:30|thirty)$/i.test(window[1]) ? in30 : in90) : null;
    const beside = [previousAmount(at), nextAmount(end)].filter((a): a is WrittenAmount => a !== undefined);
    const ok = bound ? fits.includes(bound) : beside.some((a) => fits.some((f) => f(a)));
    if (!ok) reasons.push('date_amount');
  };
  for (let i = 0; i < dates.length; i++) {
    const d = dates[i];
    const next = dates[i + 1];
    const lead = line.slice(0, d.at);
    const between = next ? line.slice(d.end, next.at) : '';
    if (next && (SPAN_JOIN.test(between) || (/^\s*and\s*$/i.test(between) && SPAN_BETWEEN.test(lead)))) {
      const fits = [
        ...(d.day === facts.startDate && next.day === facts.endDate ? [history] : []),
        ...(d.day === facts.today && next.day === facts.next30End ? [in30] : []),
        ...(d.day === facts.today && next.day === facts.next90End ? [in90] : []),
      ];
      checkSpan(d.at, next.end, fits);
      i++;
    } else if (SPAN_START.test(lead)) {
      checkSpan(d.at, d.end, d.day === facts.startDate ? [history] : d.day === facts.today ? [in30, in90] : []);
    } else if (SPAN_END.test(lead)) {
      checkSpan(d.at, d.end, d.day === facts.endDate ? [history] : d.day === facts.next30End ? [in30] : d.day === facts.next90End ? [in90] : []);
    } else if (SPAN_OTHER.test(lead)) {
      checkSpan(d.at, d.end, []);
    } else {
      singles.push(d);
    }
  }

  // "Nov 5 ended below $0": some day named beside the claim did.
  const claims = line.replace(FLOOR_PHRASE, ' ');
  if (BELOW_ZERO.test(claims) && singles.length > 0 && !singles.some((d) => (amountOf(d.day) ?? 0) <= CREDIT_BELOW)) reasons.push('date_amount');
  if (singles.length === 0 || amounts.length === 0) return reasons;

  // The words that give an amount its meaning: from the amount before it, and its own rate or window after it.
  const start = (a: WrittenAmount) => previousAmount(a.at)?.end ?? 0;
  const rate = (a: WrittenAmount) => line.slice(a.end).match(A_DAY)?.[0] ?? line.slice(a.end).match(A_MONTH)?.[0] ?? '';
  const ownWords = (a: WrittenAmount) => line.slice(start(a), a.at).split(new RegExp(CLAUSE_BREAK.source, 'gi')).at(-1) ?? '';
  const namesPeriod = (words: string) => BARE_WINDOW.test(words) || words.search(HISTORY_SPAN) >= 0;
  /** An average, a total or a window: never one day's amount. */
  const spans = (a: WrittenAmount) => rate(a) !== '' || FOR_WINDOW.test(line.slice(a.end)) || AVERAGE.test(line.slice(start(a), a.at)) || DAILY.test(line.slice(start(a), a.at))
    || TOTAL.test(line.slice(start(a), a.at)) || namesPeriod(line.slice(start(a), a.at));

  const given = new Map<WrittenAmount, NamedDate[]>(amounts.map((a) => [a, []]));
  for (const d of singles) {
    const prev = previousAmount(d.at);
    const next = nextAmount(d.end);
    const gap = prev ? line.slice(prev.end + rate(prev).length, d.at) : '';
    const attached = !!prev && ATTACHED.test(gap);
    const prevDates = prev ? given.get(prev)! : [];
    let owner: WrittenAmount;
    if (prev && attached && !(ATTACHED_WEAKLY.test(gap) && next && prevDates.length > 0)) owner = prev;
    else if (prev && !next) owner = prev;
    else if (prev && next && !spans(prev) && prevDates.length === 0 && CONJUNCTION.test(line.slice(d.end, next.at)) && !CLAUSE_BREAK.test(gap)) owner = prev;
    else owner = next!;
    if (isGivenTo(owner, d, owner === prev && attached)) given.get(owner)!.push(d);
  }

  /** Whether the text gives amount `a` to day `d`, or only names the day near a figure of its own. */
  function isGivenTo(a: WrittenAmount, d: NamedDate, attached: boolean): boolean {
    if (d.at > a.at) return attached || !spans(a) || !CLAUSE_BREAK.test(line.slice(a.end + rate(a).length, d.at));
    const between = line.slice(d.end, a.at);
    const beside = between.match(ABOVE_AVERAGE);
    // The figure beside "above / more than twice the … average": the net average, or after "twice" the spike rule's
    // own average (days below $0 count as $0), each compared as itself. Which of them a text may quote is the allowed list's.
    const besideAverage = beside && isFigure(a, facts.average) ? facts.average
      : beside?.[1] && isFigure(a, facts.spikeAverage) ? facts.spikeAverage : undefined;
    if (beside && besideAverage !== undefined) {
      const amount = amountOf(d.day) ?? -Infinity;
      return !(/against|versus|vs|compared/i.test(beside[0]) || amount > (beside[1] ? SPIKE_MULTIPLE : 1) * besideAverage);
    }
    const after = line.slice(a.end).split(new RegExp(CLAUSE_BREAK.source, 'i'))[0];
    const period = CLAUSE_BREAK.test(between) && (namesPeriod(ownWords(a)) || namesPeriod(after) || FOR_WINDOW.test(line.slice(a.end)));
    const opens = !/[.!?]\s/.test(between) && (OPENS_CLAUSE.test(line.slice(0, d.at)) || (OPENS_BARE.test(line.slice(0, d.at)) && /^\s*[,:–-]/.test(between)));
    return !period || opens;
  }

  for (const a of amounts) {
    if (a.figure === null) continue; // rejected by its spelling
    const days = given.get(a)!;
    if (days.length === 0) {
      // Beside a named day, an amount with no date says what else it is.
      if (!spans(a) && !LOWEST.test(line.slice(start(a), a.at)) && !HIGHEST.test(line.slice(start(a), a.at))) reasons.push('date_amount');
      continue;
    }
    for (const d of days) {
      const amount = amountOf(d.day);
      if (amount === undefined) reasons.push('date');
      else if (!isFigure(a, amount)) reasons.push('date_amount');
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
  const roles: Roles = {
    next30: projectedFigures(facts.next30),
    next90: projectedFigures(facts.next90),
    month: projectedFigures(facts.next90 / 3),
    average: recordedFigures(facts.average),
    total: recordedFigures(facts.total),
    lowest: recordedFigures(facts.low.amount),
    highest: recordedFigures(facts.high.amount),
    day: recordedFigures(facts.low.amount, facts.high.amount, ...(credit?.amounts ?? []), ...(spike?.amounts ?? [])),
  };
  const text = plain(summary);
  return [...new Set([...check(text, allowed, [NO_EVIDENCE_CLAIMS, TREND_CLAIMS]), ...roleReasons(maskBelowZero(text), roles, facts), ...dateReasons(maskBelowZero(text), facts)])];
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
    // A spike line's average is the spike rule's (days below $0 count as $0); a credit line's is the net average.
    const average = item.kind === 'spike' ? facts.spikeAverage : facts.average;
    const checked = item.kind === 'spike' ? text.replace(SPIKE_AVERAGE_PHRASE, '') : text;
    const allowed = allowedFrom(
      { recorded: [...item.amounts, average], projected: [] },
      item.dates,
      [item.count, facts.finishedDays],
      facts.finishedDays,
      { credit: item.kind === 'credit', spike: item.kind === 'spike' },
    );
    // A line has no projected figure, and no total: its item's days and the average only.
    const roles: Roles = {
      next30: NONE,
      next90: NONE,
      month: NONE,
      average: recordedFigures(average),
      total: NONE,
      lowest: recordedFigures(Math.min(...item.amounts)),
      highest: recordedFigures(Math.max(...item.amounts)),
      day: recordedFigures(...item.amounts),
    };
    reasons.push(...roleReasons(maskBelowZero(checked), roles, facts), ...dateReasons(maskBelowZero(checked), facts));
    reasons.push(...(list === 'risks'
      ? check(checked, allowed, [NO_EVIDENCE_CLAIMS, TREND_CLAIMS], { conditionalRise: true })
      : check(checked, allowed, [NO_EVIDENCE_CLAIMS, TREND_CLAIMS, RECOMMENDATION_CLAIMS])));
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
      ? `A single spike day (${dayText(e.date)}, ${recordedUsd(e.amount)}) was more than twice the average daily spend (${recordedUsd(facts.spikeAverage)}), counting days below $0 as $0.`
      : `${e.count} spike days were more than twice the average daily spend (${recordedUsd(facts.spikeAverage)}), counting days below $0 as $0; the highest was ${recordedUsd(e.amount)} on ${dayText(e.date)}.`;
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
      : `[${e.id}] spike days, more than twice the average daily spend (${recordedUsd(facts.spikeAverage)}), counting days below $0 as $0: ${e.count}; ${e.dates.map((d, i) => `${dayText(d)} ${recordedUsd(e.amounts[i])}`).join(', ')}`);
  return `FACTS:\n${lines.map((l) => `- ${l}`).join('\n')}\n\nEVIDENCE:\n${evidence.join('\n')}`;
}
