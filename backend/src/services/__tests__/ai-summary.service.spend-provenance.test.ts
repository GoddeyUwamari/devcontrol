/**
 * Dashboard AI summary truthfulness: every input is its own ContextSection,
 * and missing evidence is stated as missing.
 *
 * Previously: spend came from getMonthlySpendWithFallback() (a real $0 or
 * net-credit Cost Explorer month fell back to the inventory estimate, and any
 * spend <= 0 was dropped), the month-over-month change was a client-supplied
 * query parameter, "No critical outages are currently active." was asserted
 * from a disabled anomaly source, and one failed source blanked the summary.
 *
 * Every dependency is mocked at the prototype level; assertions are on the
 * actual prompt handed to AIInsightsService.generateStructuredDashboardSummary()
 * and on the returned fields.
 */
// Every evidence provider reads through the shared pool: a fake that refuses
// every read except the two the cost findings need, so a source this suite
// does not set up is an 'error' section, never invented data.
const mockPools: { activeRecommendations: number } = { activeRecommendations: 0 };
jest.mock('../../config/database', () => {
  const actual = jest.requireActual('../../config/database');
  const refuse = async (sql: string) => { throw new Error(`unexpected query: ${String(sql).slice(0, 40)}`); };
  return {
    ...actual,
    pool: {
      query: jest.fn(refuse),
      connect: jest.fn(async () => ({
        query: jest.fn(async (sql: string) => {
          if (/set_config/.test(sql)) return { rows: [] };
          if (/GROUP BY status/.test(sql)) return { rows: [{ status: 'ACTIVE', n: String(mockPools.activeRecommendations) }] };
          return refuse(sql);
        }),
        release: jest.fn(),
      })),
    },
  };
});

import * as connectionFence from '../aws-connection-fence';
import { INVENTORY_ESTIMATE_RULE } from '../ai/evidence/render';
import { AISummaryService, SYSTEM_STATUS_UNAVAILABLE, systemStatusFor } from '../ai-summary.service';
import { operationsSources } from '../ai/evidence/providers/operations';
import { chatCosts } from './chat-context-fixtures';
import { SystemIntelligenceService, SystemIntelligenceResult } from '../system-intelligence.service';
import { RiskTrackingService } from '../risk-tracking.service';
import { AccountSecurityFindingsRepository } from '../../repositories/account-security-findings.repository';
import { CostRecommendationsRepository } from '../../repositories/cost-recommendations.repository';
import { AIChatContextRepository } from '../../repositories/ai-chat-context.repository';
import { AIInsightsService } from '../ai-insights.service';
import { AISummaryController } from '../../controllers/ai-summary.controller';
import { COMPARISON_BASIS, type ChatContext } from '../ai-chat.service';
import * as contextContract from '../ai-context-contract';
import { collectSection, type CostExplorerScope, type InventoryScope } from '../ai-context-contract';

const ORG = '11111111-1111-1111-1111-111111111111';
const CE_SCOPE: CostExplorerScope = { kind: 'cost_explorer', connectedAccountId: '111122223333', linkedAccountFilter: 'none', consolidatedBilling: 'unknown', regions: 'all' };
const INVENTORY_SCOPE: InventoryScope = { kind: 'resource_inventory', connectedAccountId: '111122223333', discoveryRegion: 'us-east-1' };

function unavailableComparison(): ChatContext['costs']['comparison'] {
  return {
    state: 'unavailable', note: 'not enough daily Cost Explorer data to compare', currentWindow: null, previousWindow: null,
    currentWindowTotal: null, previousWindowTotal: null, changeAmount: null, changePercent: null, coverage: null,
    currentWindowIncludesToday: false, finishedThrough: null, asOf: null, basis: COMPARISON_BASIS,
  };
}

function actualCosts(amount: number, comparison = unavailableComparison()): ChatContext['costs'] {
  return chatCosts({
    state: 'available', source: 'actual', current: amount, asOf: '2026-09-26T06:00:00.000Z',
    period: { start: '2026-09-01', endExclusive: '2026-09-27' }, scope: CE_SCOPE, topSpenders: [],
    costExplorer: { state: 'available', reason: null }, estimateCoverage: null, comparison,
  });
}

function estimatedCosts(amount: number): ChatContext['costs'] {
  return chatCosts({
    state: 'available', source: 'estimated', current: amount, asOf: '2026-09-26T05:00:00.000Z', period: null, scope: INVENTORY_SCOPE,
    topSpenders: null, costExplorer: { state: 'unavailable', reason: 'no connected AWS account' },
    estimateCoverage: { pricedResources: 5, totalResources: 5 }, comparison: unavailableComparison(),
  });
}

/** The same estimate with a Lambda figure (before free tier) among its priced resources (review fix round S-2). */
function withLambda(costs: ChatContext['costs']): ChatContext['costs'] {
  return { ...costs, data: { ...costs.data!, estimateCoverage: { ...costs.data!.estimateCoverage!, pricedLambdaResources: 1 } } };
}

function noCosts(): ChatContext['costs'] {
  return chatCosts({
    state: 'error', source: 'unavailable', current: null, asOf: null, period: null, scope: null, topSpenders: null,
    costExplorer: { state: 'error', reason: 'the Cost Explorer request failed' }, estimateCoverage: null, comparison: unavailableComparison(),
  });
}

function intelligence(): SystemIntelligenceResult {
  const componentBase = { label: '', detail: '', severity: 'healthy' as const, delta: null, status: 'good' as const, ready: true, state: 'available' as const, reason: null };
  return {
    system_score: 80,
    composite_state: 'available',
    composite_reason: null,
    status: 'Healthy',
    components: {
      cost: { ...componentBase, score: 80, label: 'Cost Efficiency' },
      security: { ...componentBase, score: 80, label: 'Security Posture' },
      observability: { ...componentBase, score: 80, label: 'Observability', state: 'available', reason: null },
    },
    top_action: null,
    top_drivers: [],
    computed_at: new Date().toISOString(),
  };
}

type Counts = { critical: number; high: number; medium: number; low: number };
const counts = (partial: Partial<Counts> = {}): Counts => ({ critical: 0, high: 0, medium: 0, low: 0, ...partial });
const sumCounts = (a: Counts, b: Counts): Counts => ({
  critical: a.critical + b.critical, high: a.high + b.high, medium: a.medium + b.medium, low: a.low + b.low,
});

// A fresh reading: alarms older than five minutes are out of date (the provider's freshness rule).
const ALARMS_AT = new Date().toISOString();
const ALARMS_FAILED_STATUS = "CloudWatch alarm status is unavailable: couldn't be retrieved right now (internal error). See Operational Health for your active CloudWatch alarms.";

const MODEL_FIELDS = { overallHealth: { score: 80, context: 'x' }, topRisk: 'No risks at all', cloudSpend: 'Spend is $0', systemStatus: 'No critical outages are currently active.' };

function mockDependencies(opts: {
  costs?: ChatContext['costs'];
  findings?: Array<{ title: string; severity: string; disposition?: string | null }> | Error;
  combined?: number;
  /** Per-source severity counts; when given, the combined count is their sum. */
  accountCounts?: Counts;
  resourceCounts?: Counts;
  /** Whether the latest security evaluation completed and is current (default true). */
  evaluation?: boolean | Error;
  preliminary?: boolean;
  recommendations?: { active: number; savings: number } | Error;
  model?: typeof MODEL_FIELDS | null;
  intelligence?: SystemIntelligenceResult;
  /** CloudWatch alarms in ALARM; null (the default) = the read failed. */
  alarmsInAlarm?: number | null;
} = {}) {
  const alarmsInAlarm = opts.alarmsInAlarm ?? null;
  jest.spyOn(connectionFence, 'selectedConnection').mockResolvedValue({ kind: 'none' });
  jest.spyOn(operationsSources, 'alarms').mockResolvedValue(alarmsInAlarm === null
    ? { status: 'error', reason: 'failed', checked_at: ALARMS_AT, region: 'us-east-1', in_alarm: null, in_alarm_complete: null, configured_count: null, configured_count_complete: null, truncated: null }
    : { status: 'ok', reason: null, checked_at: ALARMS_AT, region: 'us-east-1', in_alarm: Array.from({ length: alarmsInAlarm }, (_, i) => ({ name: `alarm-${i}`, type: 'metric', namespace: 'AWS/EC2', metric: 'CPUUtilization', comparison: 'GreaterThanThreshold', threshold: 80, state_since: null, resource: null })), in_alarm_complete: true, configured_count: 4, configured_count_complete: true, truncated: false });
  jest.spyOn(operationsSources, 'peekEvaluation').mockReturnValue(null);
  jest.spyOn(SystemIntelligenceService.prototype, 'getSystemIntelligence').mockResolvedValue(opts.intelligence ?? intelligence());
  const perSource = opts.accountCounts && opts.resourceCounts
    ? {
        accountFindingsCounts: opts.accountCounts,
        resourceComplianceCounts: opts.resourceCounts,
        complianceIssueCounts: sumCounts(opts.accountCounts, opts.resourceCounts),
      }
    : { complianceIssueCounts: { critical: 0, high: opts.combined ?? 0, medium: 0, low: 0 } };
  jest.spyOn(RiskTrackingService.prototype, 'getCurrentRiskScore').mockResolvedValue({
    score: 72,
    isPreliminary: opts.preliminary ?? false,
    ...perSource,
  } as any);
  const evaluation = jest.spyOn(AccountSecurityFindingsRepository.prototype, 'isLatestSecurityEvaluationCurrent');
  if (opts.evaluation instanceof Error) evaluation.mockRejectedValue(opts.evaluation);
  else evaluation.mockResolvedValue(opts.evaluation ?? true);
  const getActive = jest.spyOn(AccountSecurityFindingsRepository.prototype, 'getActive');
  if (opts.findings instanceof Error) getActive.mockRejectedValue(opts.findings);
  else getActive.mockResolvedValue((opts.findings ?? []) as any);
  const findAll = jest.spyOn(CostRecommendationsRepository.prototype, 'findAll');
  if (opts.recommendations instanceof Error) {
    findAll.mockRejectedValue(opts.recommendations);
    mockPools.activeRecommendations = 0;
  } else {
    const active = opts.recommendations?.active ?? 0;
    const each = active > 0 ? (opts.recommendations?.savings ?? 0) / active : 0;
    findAll.mockResolvedValue(Array.from({ length: active }, (_, i) => ({
      id: `rec-${i}`, resource_id: `vol-${i}`, resource_type: 'ebs', issue: 'Unused EBS Volume', potential_savings: each,
      severity: 'MEDIUM', status: 'ACTIVE', metadata: { savings_basis: 'estimated: list price' },
    })) as any);
    mockPools.activeRecommendations = active;
  }
  const discoveryBasis = async () => {
    const discovery = await collectSection<{ completedAt: string }>({ source: 'DevControl resource discovery runs' }, async () => ({ state: 'available', data: { completedAt: '2026-09-26T05:00:00.000Z' } }));
    const account = await collectSection<{ accountId: string | null; region: string | null }>({ source: 'DevControl connected AWS account record' }, async () => ({ state: 'available', data: { accountId: '111122223333', region: 'us-east-1' } }));
    return { discovery, account, inventoryScope: INVENTORY_SCOPE };
  };
  jest.spyOn(AIChatContextRepository.prototype, 'gatherInventoryBasis').mockImplementation(discoveryBasis);
  jest.spyOn(AIChatContextRepository.prototype, 'collectCosts').mockImplementation(async () => opts.costs ?? actualCosts(1000));
  const model = opts.model === undefined ? MODEL_FIELDS : opts.model;
  return jest.spyOn(AIInsightsService.prototype, 'summarizeDashboard')
    .mockResolvedValue({ fields: model, source: model ? 'ai_written' : 'ai_unavailable' });
}

beforeEach(() => {
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(() => jest.restoreAllMocks());

async function run(opts: Parameters<typeof mockDependencies>[0] = {}) {
  const generate = mockDependencies(opts);
  const result = await new AISummaryService().getSummary(ORG);
  const prompt: string = generate.mock.calls[0]?.[0] ?? '';
  return { result, prompt, generate };
}

describe('Dashboard AI summary -- cost evidence (AI Chat cost path, not getMonthlySpendWithFallback)', () => {
  it('a real $0 Cost Explorer month stays actual billed spend -- not dropped, not an estimate', async () => {
    const { prompt } = await run({ costs: actualCosts(0) });
    expect(prompt).toContain('AWS Cost Explorer month-to-date billed spend (2026-09-01 through 2026-09-26) is $0.00; the current day is still being billed.');
    expect(prompt).not.toMatch(/estimated monthly run-rate of the discovered resources/);
  });

  it('a net-credit month stays actual, with its negative amount', async () => {
    const { prompt } = await run({ costs: actualCosts(-3.21) });
    expect(prompt).toContain('is -$3.21 (net negative: credits and refunds exceed charges)');
  });

  it('S-2: an inventory estimate that sums a Lambda figure says "Lambda before free tier"', async () => {
    const { prompt } = await run({ costs: withLambda(estimatedCosts(3200)) });
    expect(prompt).toContain('The estimated monthly run-rate of the discovered resources DevControl can price is approximately $3,200.00 (us-east-1 list-price estimates; Lambda before free tier, not AWS billed spend; Estimated from 5 of 5 priced).');
  });

  it('an inventory estimate is labeled as an estimate', async () => {
    const { prompt } = await run({ costs: estimatedCosts(3200) });
    expect(prompt).toContain('The estimated monthly run-rate of the discovered resources DevControl can price is approximately $3,200.00 (us-east-1 list-price estimate, not AWS billed spend; Estimated from 5 of 5 priced).');
    expect(prompt).not.toMatch(/cloud spend is approximately/i);
    // Placeholder-costs PR 1: the dashboard summary carries the inventory claim rule.
    expect(prompt).toContain(INVENTORY_ESTIMATE_RULE);
    expect(prompt).not.toMatch(/AWS Cost Explorer month-to-date billed spend/);
  });

  it('missing spend is stated as not available -- never $0', async () => {
    const { prompt } = await run({ costs: noCosts() });
    expect(prompt).toMatch(/Cloud spend: not available \(AWS Cost Explorer could not be retrieved\)\. Do not describe spend as \$0 or unchanged\./);
    expect(prompt).not.toMatch(/spend[^\n]* is \$0/i);
  });

  it('month-over-month change comes from the server-side comparison, and is stated as missing when unavailable', async () => {
    const withComparison = await run({
      costs: actualCosts(120, {
        state: 'available', note: null,
        currentWindow: { start: '2026-09-01', end: '2026-09-26' }, previousWindow: { start: '2026-08-01', end: '2026-08-26' },
        currentWindowTotal: 120, previousWindowTotal: 100, changeAmount: 20, changePercent: 20,
        coverage: { currentDays: 26, previousDays: 26, expectedCurrentDays: 26, expectedPreviousDays: 26 },
        currentWindowIncludesToday: true, finishedThrough: null, asOf: null, basis: COMPARISON_BASIS,
      }),
    });
    expect(withComparison.prompt).toContain('Month-to-date spend vs the same days last month: up 20.0% ($120.00 vs $100.00, daily net amounts after credits and refunds, nothing floored at $0; the current day is still being billed).');

    jest.restoreAllMocks();
    const without = await run();
    expect(without.prompt).toMatch(/Month-over-month change: not available \([^)]*\)\. Do not describe spend as up, down, flat, or unchanged\./);
  });

  // PR B review N-2: a previous window that nets below $0 is not "totals $0.00".
  const noPercentComparison = (previousWindowTotal: number): ChatContext['costs']['comparison'] => ({
    state: 'available', note: null,
    currentWindow: { start: '2026-09-01', end: '2026-09-26' }, previousWindow: { start: '2026-08-01', end: '2026-08-26' },
    currentWindowTotal: 30, previousWindowTotal, changeAmount: 30 - previousWindowTotal, changePercent: null,
    coverage: { currentDays: 26, previousDays: 26, expectedCurrentDays: 26, expectedPreviousDays: 26 },
    currentWindowIncludesToday: false, finishedThrough: null, asOf: null, basis: COMPARISON_BASIS,
  });

  it('a previous window that nets below $0 says "below $0.00 (credits exceeded charges)", never "totals $0.00"', async () => {
    const { prompt } = await run({ costs: actualCosts(30, noPercentComparison(-26)) });
    expect(prompt).toContain('Month-to-date spend vs the same days last month: a percentage change is undefined because the previous window totals below $0.00 (credits exceeded charges) ($30.00 vs -$26.00, daily net amounts after credits and refunds, nothing floored at $0).');
    expect(prompt).not.toMatch(/previous window totals \$0\.00/);
  });

  it('a previous window of exactly $0 keeps the "totals $0.00" wording', async () => {
    const { prompt } = await run({ costs: actualCosts(30, noPercentComparison(0)) });
    expect(prompt).toContain('a percentage change is undefined because the previous window totals $0.00 ($30.00 vs $0.00,');
    expect(prompt).not.toMatch(/credits exceeded charges/);
  });
});

describe('Dashboard AI summary -- monitoring, security, recommendations', () => {
  it('alarms that could not be read can never produce "no outages": System Status says so, the model\'s words are replaced', async () => {
    const { prompt, result } = await run();
    expect(prompt).not.toMatch(/No critical outages/);
    expect(prompt).toMatch(/CloudWatch alarms: couldn't be retrieved right now \(internal error\) -- this is missing data, never "none"\. Do not state or imply that there are no alarms, outages, incidents, or anomalies\./);
    // The model returned "No critical outages are currently active." -- it is replaced.
    expect(result.systemStatus).toBe(ALARMS_FAILED_STATUS);
  });

  it('System Status is the CloudWatch alarm state (A-D10): a real zero is stated as zero in ALARM, never "no outages"', async () => {
    const zero = await run({ alarmsInAlarm: 0 });
    expect(zero.prompt).toContain("CloudWatch alarms in us-east-1: 0 in ALARM, 4 configured (current state only). DevControl does not detect outages or incidents. Cost anomaly results aren't included in this summary; see the Anomalies page.");
    // Review M-1: DevControl does detect cost anomalies, so no line of the prompt may say it doesn't.
    expect(zero.prompt).not.toMatch(/(does not|doesn't) (detect|provide)[^.]*anomal/i);
    expect(zero.result.systemStatus).toBe(`No CloudWatch alarms are in ALARM in us-east-1 as of ${ALARMS_AT}. See Operational Health for details.`);

    jest.restoreAllMocks();
    const two = await run({ alarmsInAlarm: 2 });
    expect(two.result.systemStatus).toBe(`2 CloudWatch alarms are in ALARM in us-east-1 as of ${ALARMS_AT}. See Operational Health for details.`);
    expect(JSON.stringify(two.result)).not.toContain('No critical outages');
  });

  it('the whole-summary failure status names no internal mechanism', () => {
    expect(SYSTEM_STATUS_UNAVAILABLE).toBe('CloudWatch alarm status is unavailable right now. See Operational Health for your active CloudWatch alarms.');
    expect(systemStatusFor).toBeInstanceOf(Function);
  });

  it('failed security evidence is not "no risks": the fact says not available and topRisk is unavailable', async () => {
    const { prompt, result } = await run({ findings: new Error('relation "account_security_findings" does not exist') });
    expect(prompt).toMatch(/Security findings: not available \(DevControl account-level security findings \(security groups, IAM\) could not be retrieved\)\. Do not state or imply that there are no security findings or risks\./);
    expect(prompt).not.toMatch(/relation/);
    expect(result).toMatchObject({ topRisk: null, topRiskStatus: 'unavailable' });
    expect(JSON.stringify(result)).not.toContain('No risks at all');
  });

  it('a preliminary risk score is unavailable, not "no risks"', async () => {
    const { result } = await run({ preliminary: true });
    expect(result).toMatchObject({ topRisk: null, topRiskStatus: 'unavailable' });
  });

  it('"none_identified" only when both security sources were evaluated and are empty -- model text is not used', async () => {
    const { result } = await run({ findings: [], combined: 0 });
    expect(result).toMatchObject({ topRisk: null, topRiskStatus: 'none_identified' });
  });

  it('an identified risk is always the finding itself -- model text can never replace it', async () => {
    // The model returns topRisk "No risks at all" alongside a critical finding.
    const identified = await run({ findings: [{ title: 'SSH open to the internet', severity: 'critical' }], combined: 1 });
    expect(identified.prompt).toContain('Top active finding: severity critical; its title is the "top title" entry of the untrusted_evidence block below.');
    expect(identified.prompt).toMatch(/<untrusted_evidence source="security\.top_risk"[^\n]*>\n\[\{"field":"top title","text":"SSH open to the internet"\}\]\n<\/untrusted_evidence>/);
    expect(identified.result).toMatchObject({ topRisk: 'SSH open to the internet (critical severity)', topRiskStatus: 'identified' });
    expect(JSON.stringify(identified.result)).not.toContain('No risks at all');

    jest.restoreAllMocks();
    const noModel = await run({ findings: [{ title: 'SSH open to the internet', severity: 'critical' }], combined: 1, model: null });
    expect(noModel.result).toMatchObject({ topRisk: 'SSH open to the internet (critical severity)', topRiskStatus: 'identified', systemStatus: ALARMS_FAILED_STATUS });
  });

  it('account findings unavailable, posture available: the combined count is labeled combined -- never resource-compliance-only', async () => {
    const { result } = await run({ findings: new Error('account findings query failed'), combined: 3 });
    expect(result).toMatchObject({ topRisk: '3 security findings (account and resource compliance combined)', topRiskStatus: 'identified' });
    expect(result.topRisk).not.toMatch(/resource compliance issue/);

    jest.restoreAllMocks();
    const one = await run({ findings: new Error('account findings query failed'), combined: 1 });
    expect(one.result.topRisk).toBe('1 security finding (account and resource compliance combined)');
  });

  it('account findings known to be zero: the posture count is resource compliance only, and says so', async () => {
    const { result } = await run({ findings: [], combined: 2 });
    expect(result).toMatchObject({ topRisk: '2 resource compliance issues currently active', topRiskStatus: 'identified' });
  });

  it('both sources unavailable: Top Risk is unavailable, never an invented risk', async () => {
    const { result } = await run({ findings: new Error('account findings query failed'), preliminary: true, combined: 4 });
    expect(result).toMatchObject({ topRisk: null, topRiskStatus: 'unavailable' });
  });

  it('account findings known to be zero but posture unavailable: unavailable, not "no risks"', async () => {
    const { result } = await run({ findings: [], preliminary: true });
    expect(result).toMatchObject({ topRisk: null, topRiskStatus: 'unavailable' });
  });

  it('with no findings, a model-invented risk is never shown', async () => {
    const { result } = await run({ findings: [], combined: 0, model: { ...MODEL_FIELDS, topRisk: 'SSH exposure detected' } });
    expect(result).toMatchObject({ topRisk: null, topRiskStatus: 'none_identified' });
    expect(JSON.stringify(result)).not.toContain('SSH exposure detected');
  });

  it('failed recommendation evidence is stated as not available, never as zero opportunities', async () => {
    const { prompt } = await run({ recommendations: new Error('timeout') });
    expect(prompt).toContain('Cost recommendations: not available (DevControl cost recommendations could not be retrieved).');
    expect(prompt).not.toMatch(/0 active cost optimization|no (cost )?optimi[sz]ation/i);
  });

  it('recommendation savings stay estimates', async () => {
    const { prompt } = await run({ recommendations: { active: 2, savings: 120 } });
    expect(prompt).toMatch(/2 active cost optimizations have estimated potential savings of approximately \$120[^\n]*\/month \(a DevControl estimate, not realized savings\)\./);
  });

  it.each([
    [1, '1 active cost optimization; none has a dollar estimate yet.'],
    [3, '3 active cost optimizations; none has a dollar estimate yet.'],
  ])('Never-show-zero (ruling Q6): %i open findings with no estimate total are stated as having no dollar estimate, never "approximately zero"', async (active, sentence) => {
    const { prompt } = await run({ recommendations: { active, savings: 0 } });
    expect(prompt).toContain(sentence);
    expect(prompt).not.toMatch(/approximately \$0|\$0(\.00)?\/month|\$0\/mo/);
  });

  it('one failed source does not blank the others', async () => {
    const { prompt } = await run({ findings: new Error('x'), recommendations: new Error('y') });
    expect(prompt).toContain('Composite System Intelligence score: 80/100');
    expect(prompt).toContain('AWS Cost Explorer month-to-date billed spend');
  });
});

describe('Dashboard AI summary -- tenant and caching', () => {
  it('fails closed without an organization id', async () => {
    mockDependencies();
    await expect(new AISummaryService().getSummary('')).rejects.toThrow(/organizationId is required/);
  });

  // Review N-1: bump this with PROMPT_VERSION whenever the prompt's text changes, so a summary saved from the old text isn't reused.
  it('the cache fingerprint carries the current prompt version', async () => {
    mockDependencies();
    const fingerprint = jest.spyOn(contextContract, 'evidenceFingerprint');
    await new AISummaryService().getSummary(ORG);
    expect(fingerprint).toHaveBeenCalledTimes(1);
    expect(fingerprint.mock.calls[0][0].promptVersion).toBe('dashboard-summary-v9');
  });

  it('caches per organization on the evidence fingerprint', async () => {
    const generate = mockDependencies();
    const service = new AISummaryService();
    await service.getSummary(ORG);
    await service.getSummary(ORG);
    expect(generate).toHaveBeenCalledTimes(1);
    await service.getSummary('22222222-2222-2222-2222-222222222222');
    expect(generate).toHaveBeenCalledTimes(2);
  });

  it('the controller uses the authenticated org and ignores a client-supplied costDeltaPct or organizationId', async () => {
    const getSummary = jest.spyOn(AISummaryService.prototype, 'getSummary').mockResolvedValue({} as any);
    const res: any = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };

    await new AISummaryController().getSummary(
      { user: { organizationId: ORG }, query: { costDeltaPct: '99', organizationId: 'other-org' } } as any,
      res
    );

    expect(getSummary).toHaveBeenCalledWith(ORG);
    expect(getSummary.mock.calls[0]).toHaveLength(1);
  });

  it('the controller returns 401 without an authenticated org', async () => {
    const getSummary = jest.spyOn(AISummaryService.prototype, 'getSummary');
    const res: any = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };

    await new AISummaryController().getSummary({ query: { organizationId: ORG } } as any, res);

    expect(res.status).toHaveBeenCalledWith(401);
    expect(getSummary).not.toHaveBeenCalled();
  });
});

describe('Dashboard AI summary -- observability and composite state', () => {
  const PARTIAL_REASON = 'Measures EC2 alert coverage only (0 of 1 in-scope resources covered); monitoring coverage, signal freshness, response setup, and ALB/Lambda alert coverage are not supported yet.';

  function partialIntelligence(): SystemIntelligenceResult {
    const base = intelligence();
    return {
      ...base,
      system_score: 51,
      composite_state: 'partial',
      composite_reason: `Alert Coverage: ${PARTIAL_REASON}`,
      components: {
        ...base.components,
        observability: { ...base.components.observability, score: 0, state: 'partial', reason: PARTIAL_REASON },
      },
    };
  }

  it('a partial composite reaches the model as partial, with what observability actually measures', async () => {
    const { prompt } = await run({ intelligence: partialIntelligence() });
    expect(prompt).toContain('Composite System Intelligence score: 51/100 (Cost 80, Security 80, Observability 0, which measures EC2/RDS alert coverage only).');
    expect(prompt).toContain(`This composite is partial and must be described as partial: Alert Coverage: ${PARTIAL_REASON.replace(/\.$/, '')}.`);
  });

  it('the systemScore section itself is partial, not available', async () => {
    mockDependencies({ intelligence: partialIntelligence() });
    const sections = await (new AISummaryService() as any).gatherSections(ORG);
    expect(sections.systemScore.state).toBe('partial');
    expect(sections.systemScore.data.observabilityState).toBe('partial');
    expect(sections.systemScore.reason).toBe(`Alert Coverage: ${PARTIAL_REASON}`);
  });

  it('an observability error leaves no composite: the section is unavailable and no score reaches the model', async () => {
    const base = intelligence();
    const { prompt } = await run({
      intelligence: {
        ...base,
        system_score: null,
        composite_state: null,
        composite_reason: null,
        status: 'Pending',
        components: {
          ...base.components,
          observability: { ...base.components.observability, score: null, ready: false, state: 'error', reason: 'the connected AWS role could not be assumed' },
        },
      },
    });
    expect(prompt).not.toMatch(/Composite System Intelligence score/);
    expect(prompt).not.toMatch(/Observability 0/);
  });

  it('a partial cost component reaches the model under Cost, not attributed to observability', async () => {
    const base = partialIntelligence();
    const COST_REASON = 'Insufficient spend data to assess cost efficiency. Anomaly checks not yet active.';
    const compositeReason = `Cost: ${COST_REASON} Alert Coverage: ${PARTIAL_REASON}`;
    const { prompt } = await run({
      intelligence: {
        ...base,
        composite_reason: compositeReason,
        components: { ...base.components, cost: { ...base.components.cost, state: 'partial', reason: COST_REASON } },
      },
    });
    expect(prompt).toContain(`This composite is partial and must be described as partial: ${compositeReason.replace(/\.$/, '')}.`);
    expect(prompt).not.toMatch(/Observability is partial/);
    // A stated limitation, never an anomaly finding.
    expect(prompt).not.toMatch(/anomal(y|ies) (was|were) (detected|found)/i);
  });

  it('a fully available composite carries no partial caveat', async () => {
    const { prompt } = await run();
    expect(prompt).toContain('Composite System Intelligence score: 80/100 (Cost 80, Security 80, Observability 80).');
    expect(prompt).not.toMatch(/composite is partial/);
  });
});

describe('Dashboard Top Risk -- accepted risk, dismissed, and W11 (founder decision D-B3)', () => {
  const W11_THREE = 'No critical, high or medium findings open. 3 lower-priority findings on the Security page.';

  it('an accepted-risk finding is never the Top Risk, and never reaches the prompt as one', async () => {
    const { result, prompt } = await run({
      findings: [
        { title: 'Security group allows port 80 from anywhere', severity: 'high', disposition: 'accepted_risk' },
        { title: 'IAM user without MFA', severity: 'medium' },
      ],
      accountCounts: counts({ high: 1, medium: 1 }),
      resourceCounts: counts(),
    });
    expect(result).toMatchObject({ topRisk: 'IAM user without MFA (medium severity)', topRiskStatus: 'identified' });
    expect(prompt).not.toContain('port 80');
  });

  it('a dismissed finding is never the Top Risk', async () => {
    const { result } = await run({
      findings: [
        { title: 'Security group allows port 443 from anywhere', severity: 'critical', disposition: 'dismissed' },
        { title: 'Access key older than 90 days', severity: 'high' },
      ],
      accountCounts: counts({ critical: 1, high: 1 }),
      resourceCounts: counts(),
    });
    expect(result).toMatchObject({ topRisk: 'Access key older than 90 days (high severity)', topRiskStatus: 'identified' });
  });

  it('an acknowledged finding stays eligible', async () => {
    const { result } = await run({
      findings: [{ title: 'SSH open to the internet', severity: 'critical', disposition: 'acknowledged' }],
      accountCounts: counts({ critical: 1 }),
      resourceCounts: counts(),
    });
    expect(result).toMatchObject({ topRisk: 'SSH open to the internet (critical severity)', topRiskStatus: 'identified' });
  });

  it('W11 when the evaluation is complete and current and every open finding is low', async () => {
    const { result } = await run({
      findings: [{ title: 'Minor', severity: 'low' }, { title: 'Minor 2', severity: 'low' }],
      accountCounts: counts({ low: 2 }),
      resourceCounts: counts({ low: 1 }),
    });
    expect(result).toMatchObject({ topRisk: W11_THREE, topRiskStatus: 'no_urgent_findings' });
  });

  it('a model-written topRisk never replaces W11', async () => {
    const { result } = await run({
      findings: [{ title: 'Minor', severity: 'low' }],
      accountCounts: counts({ low: 1 }),
      resourceCounts: counts(),
      model: { ...MODEL_FIELDS, topRisk: 'SSH exposure detected' },
    });
    expect(result.topRisk).toBe('No critical, high or medium findings open. 1 lower-priority finding on the Security page.');
  });

  it('no W11 while a resource-compliance medium is open: the count line stays', async () => {
    const { result } = await run({
      findings: [{ title: 'Minor', severity: 'low' }],
      accountCounts: counts({ low: 1 }),
      resourceCounts: counts({ medium: 1, low: 1 }),
    });
    expect(result).toMatchObject({ topRisk: '3 security findings (account and resource compliance combined)', topRiskStatus: 'identified' });
    expect(result.topRisk).not.toContain('No critical, high or medium');
  });

  it('no W11 while an accepted or dismissed medium/high is still open: W11b instead, naming no finding', async () => {
    const { result, prompt } = await run({
      findings: [
        { title: 'Port 80 open', severity: 'high', disposition: 'accepted_risk' },
        { title: 'Port 443 open', severity: 'medium', disposition: 'dismissed' },
        { title: 'Minor', severity: 'low' },
      ],
      accountCounts: counts({ high: 1, medium: 1, low: 1 }),
      resourceCounts: counts(),
    });
    expect(result).toMatchObject({
      topRisk: 'No critical, high or medium findings need attention. 2 you accepted or dismissed are on the Security page.',
      topRiskStatus: 'all_urgent_reviewed',
    });
    expect(result.topRisk).not.toContain('No critical, high or medium findings open');
    expect(result.topRisk).not.toMatch(/Port 80|Port 443/);
    expect(prompt).not.toMatch(/Port 80|Port 443/);
  });

  it.each([
    ['the latest evaluation did not complete or is not current', { evaluation: false }],
    ['the evaluation status cannot be read', { evaluation: new Error('connection refused') }],
  ])('no W11 when %s: the existing count line stays, never "no critical, high or medium"', async (_label, extra) => {
    const { result } = await run({
      findings: [{ title: 'Minor', severity: 'low' }, { title: 'Minor 2', severity: 'low' }],
      accountCounts: counts({ low: 2 }),
      resourceCounts: counts({ low: 1 }),
      ...extra,
    });
    expect(result).toMatchObject({ topRisk: '3 security findings (account and resource compliance combined)', topRiskStatus: 'identified' });
  });

  it('no W11 when the posture score is preliminary (never ran): unavailable, as before', async () => {
    const { result } = await run({
      findings: [{ title: 'Minor', severity: 'low' }],
      accountCounts: counts({ low: 1 }),
      resourceCounts: counts(),
      preliminary: true,
    });
    expect(result).toMatchObject({ topRisk: null, topRiskStatus: 'unavailable' });
  });

  it('no W11 when account findings failed to load: the combined count line stays', async () => {
    const { result } = await run({
      findings: new Error('db down'),
      accountCounts: counts({ low: 1 }),
      resourceCounts: counts({ low: 1 }),
    });
    expect(result).toMatchObject({ topRisk: '2 security findings (account and resource compliance combined)', topRiskStatus: 'identified' });
  });

  it('no W11 when per-source counts are not reported', async () => {
    const { result } = await run({ findings: [{ title: 'Minor', severity: 'low' }], combined: 1 });
    expect(result.topRiskStatus).toBe('identified');
    expect(result.topRisk).not.toContain('No critical, high or medium');
  });

  it('nothing open at all stays "none_identified", not W11', async () => {
    const { result } = await run({ findings: [], accountCounts: counts(), resourceCounts: counts() });
    expect(result).toMatchObject({ topRisk: null, topRiskStatus: 'none_identified' });
  });

  it('a change in the evaluation state regenerates the cached summary', async () => {
    const service = new AISummaryService();
    const opts = { findings: [{ title: 'Minor', severity: 'low' }], accountCounts: counts({ low: 1 }), resourceCounts: counts() };
    mockDependencies({ ...opts, evaluation: true });
    expect((await service.getSummary(ORG)).topRiskStatus).toBe('no_urgent_findings');
    jest.restoreAllMocks();
    mockDependencies({ ...opts, evaluation: false });
    expect((await service.getSummary(ORG)).topRiskStatus).toBe('identified');
  });
});

describe('Dashboard Top Risk -- W11b: every open critical/high/medium finding was accepted or dismissed', () => {
  const reviewedHigh = { title: 'Security group allows port 80 from anywhere', severity: 'high', disposition: 'accepted_risk' };

  it('W11b, singular, with only lows otherwise open', async () => {
    const { result } = await run({
      findings: [reviewedHigh, { title: 'Minor', severity: 'low' }],
      accountCounts: counts({ high: 1, low: 1 }),
      resourceCounts: counts({ low: 2 }),
    });
    expect(result).toMatchObject({
      topRisk: 'No critical, high or medium findings need attention. 1 you accepted or dismissed is on the Security page.',
      topRiskStatus: 'all_urgent_reviewed',
    });
    expect(result.topRisk).not.toContain('port 80');
  });

  it('an accepted high never produces W11 (W11 says nothing critical, high or medium is open)', async () => {
    const { result } = await run({ findings: [reviewedHigh], accountCounts: counts({ high: 1 }), resourceCounts: counts() });
    expect(result.topRiskStatus).not.toBe('no_urgent_findings');
    expect(result.topRisk).not.toContain('findings open');
  });

  it.each([
    ['the latest evaluation did not complete or is not current', { evaluation: false }],
    ['the evaluation status cannot be read', { evaluation: new Error('connection refused') }],
  ])('no W11b when %s: the existing count line stays', async (_label, extra) => {
    const { result } = await run({ findings: [reviewedHigh], accountCounts: counts({ high: 1 }), resourceCounts: counts(), ...extra });
    expect(result).toMatchObject({ topRisk: '1 security finding (account and resource compliance combined)', topRiskStatus: 'identified' });
  });

  it('no W11b while a resource-compliance medium is open', async () => {
    const { result } = await run({ findings: [reviewedHigh], accountCounts: counts({ high: 1 }), resourceCounts: counts({ medium: 1 }) });
    expect(result).toMatchObject({ topRisk: '2 security findings (account and resource compliance combined)', topRiskStatus: 'identified' });
  });

  it('no W11b when the score counts more account critical/high/medium findings than the list shows reviewed', async () => {
    const { result } = await run({ findings: [reviewedHigh], accountCounts: counts({ high: 2 }), resourceCounts: counts() });
    expect(result).toMatchObject({ topRisk: '2 security findings (account and resource compliance combined)', topRiskStatus: 'identified' });
  });

  it('no W11b when the posture score is preliminary', async () => {
    const { result } = await run({ findings: [reviewedHigh], accountCounts: counts({ high: 1 }), resourceCounts: counts(), preliminary: true });
    expect(result).toMatchObject({ topRisk: null, topRiskStatus: 'unavailable' });
  });

  it('an unreviewed high alongside an accepted one is still the Top Risk', async () => {
    const { result } = await run({
      findings: [reviewedHigh, { title: 'Access key older than 90 days', severity: 'high' }],
      accountCounts: counts({ high: 2 }),
      resourceCounts: counts(),
    });
    expect(result).toMatchObject({ topRisk: 'Access key older than 90 days (high severity)', topRiskStatus: 'identified' });
  });
});

