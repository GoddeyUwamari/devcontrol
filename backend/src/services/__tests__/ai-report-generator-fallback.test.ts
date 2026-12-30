/**
 * AI Reports truthfulness: every report source is its own ContextSection, and
 * nothing is fabricated to fill a gap.
 *
 * Previously fetchReportData() invented a previous cost (current * 0.9), a
 * previous security score (current - 5), a 3% resource change, a 2.0h
 * lead-time default, and fixed severities per compliance category; labeled the
 * inventory list-price estimate as "spending"; and reported alert counts from
 * a source with no organization-scoped rows as "0 alerts". This suite pins the
 * evidence-grounded replacement.
 *
 * No DB, AWS, or model access: repositories are mocked at the prototype level,
 * the pool is a fake whose query() answers the two SQL reads the service runs
 * itself, and the Anthropic SDK is mocked.
 */
const mockCreate = jest.fn();
// Reports read a complete response through the streaming API (model-client.ts
// ROUTE_CONFIG.report); finalMessage() resolves to what mockCreate returns.
jest.mock('@anthropic-ai/sdk', () => ({
  __esModule: true,
  default: jest.fn().mockImplementation(() => ({
    messages: {
      create: mockCreate,
      stream: (...args: unknown[]) => ({ finalMessage: () => mockCreate(...args) }),
    },
  })),
}));

// Every evidence provider reads through the shared pool; here it is the fake below.
const mockPools: { app?: unknown } = {};
jest.mock('../../config/database', () => {
  const actual = jest.requireActual('../../config/database');
  return { ...actual, get pool() { return mockPools.app; } };
});

import { AIReportGeneratorService, ReportData } from '../ai-report-generator.service';
import { chatCosts } from './chat-context-fixtures';
import { AIChatContextRepository } from '../../repositories/ai-chat-context.repository';
import { AWSResourcesRepository } from '../../repositories/awsResources.repository';
import { CostRecommendationsRepository } from '../../repositories/cost-recommendations.repository';
import { COMPARISON_BASIS, type ChatContext } from '../ai-chat.service';
import { collectSection, type CostExplorerScope, type InventoryScope } from '../ai-context-contract';

const ORG = '11111111-1111-1111-1111-111111111111';
const CE_SCOPE: CostExplorerScope = { kind: 'cost_explorer', connectedAccountId: '111122223333', linkedAccountFilter: 'none', consolidatedBilling: 'unknown', regions: 'all' };
const INVENTORY_SCOPE: InventoryScope = { kind: 'resource_inventory', connectedAccountId: '111122223333', discoveryRegion: 'us-east-1' };
const RANGE = { from: '2026-09-19', to: '2026-09-26' };

function unavailableComparison(note = 'not enough daily Cost Explorer data to compare'): ChatContext['costs']['comparison'] {
  return {
    state: 'unavailable', note, currentWindow: null, previousWindow: null, currentWindowTotal: null, previousWindowTotal: null,
    changeAmount: null, changePercent: null, coverage: null, currentWindowIncludesToday: false, finishedThrough: null, asOf: null, basis: COMPARISON_BASIS,
  };
}

const AVAILABLE_COMPARISON: ChatContext['costs']['comparison'] = {
  state: 'available', note: null,
  currentWindow: { start: '2026-09-01', end: '2026-09-26' }, previousWindow: { start: '2026-08-01', end: '2026-08-26' },
  currentWindowTotal: 120, previousWindowTotal: 100, changeAmount: 20, changePercent: 20,
  coverage: { currentDays: 26, previousDays: 26, expectedCurrentDays: 26, expectedPreviousDays: 26 },
  currentWindowIncludesToday: true, finishedThrough: null, asOf: '2026-09-26T06:00:00.000Z', basis: COMPARISON_BASIS,
};

function actualCosts(amount: number, comparison = unavailableComparison()): ChatContext['costs'] {
  return chatCosts({
    state: 'available', source: 'actual', current: amount, asOf: '2026-09-26T06:00:00.000Z',
    period: { start: '2026-09-01', endExclusive: '2026-09-27' }, scope: CE_SCOPE,
    topSpenders: [{ service: 'Amazon EC2', cost: amount, percentage: amount > 0 ? 100 : null }],
    costExplorer: { state: 'available', reason: null }, estimateCoverage: null, comparison,
  });
}

/** The same estimate with a Lambda figure (before free tier) among its priced resources (review fix round S-2). */
function withLambda(costs: ChatContext['costs']): ChatContext['costs'] {
  return { ...costs, data: { ...costs.data!, estimateCoverage: { ...costs.data!.estimateCoverage!, pricedLambdaResources: 1 } } };
}

function estimatedCosts(amount: number, estimated: number, total: number): ChatContext['costs'] {
  return chatCosts({
    state: estimated < total ? 'partial' : 'available', source: 'estimated', current: amount, asOf: '2026-09-26T05:00:00.000Z',
    period: null, scope: INVENTORY_SCOPE, topSpenders: null,
    costExplorer: { state: 'unavailable', reason: 'no connected AWS account' },
    estimateCoverage: { pricedResources: estimated, totalResources: total },
    comparison: unavailableComparison('no Cost Explorer data for the current period, so there is nothing to compare'),
  });
}

function noCosts(state: 'error' | 'unavailable'): ChatContext['costs'] {
  return chatCosts({
    state, source: 'unavailable', current: null, asOf: null, period: null, scope: null, topSpenders: null,
    costExplorer: { state, reason: state === 'error' ? 'the Cost Explorer request failed' : 'no connected AWS account' },
    estimateCoverage: null, comparison: unavailableComparison(),
  });
}

async function basis(discoveryState: 'available' | 'unavailable' = 'available') {
  const discovery = await collectSection<{ completedAt: string }>({ source: 'DevControl resource discovery runs' }, async () =>
    discoveryState === 'available'
      ? { state: 'available', data: { completedAt: '2026-09-26T05:00:00.000Z' }, asOf: '2026-09-26T05:00:00.000Z' }
      : { state: 'unavailable', reason: 'no discovery run has ever run for this account' });
  const account = await collectSection<{ accountId: string | null; region: string | null }>({ source: 'DevControl connected AWS account record' }, async () => ({
    state: 'available', data: { accountId: '111122223333', region: 'us-east-1' },
  }));
  return { discovery, account, inventoryScope: INVENTORY_SCOPE };
}

type Deployment = { service_id: string; status: string; deployed_at: string };

/**
 * The fake pool: answers the reads the report's sections need (deployments,
 * the top estimated resources, the plan lookup, the cost-finding lifecycle
 * counts); every other read fails, so the sources this suite does not set up
 * are 'error' sections -- never invented data.
 */
function fakePool(deployments: Deployment[] = [], recommendations: unknown[] = [], tier = 'pro') {
  const unexpected = (sql: string) => { throw new Error(`unexpected query: ${sql}`); };
  return {
    query: jest.fn(async (sql: string) => {
      if (/FROM deployments/.test(sql)) return { rows: deployments };
      if (/estimated_monthly_cost > 0/.test(sql)) return { rows: [{ resource_id: 'i-1', resource_type: 'ec2', estimated_monthly_cost: '42.50', resource_name: 'web' }] };
      if (/FROM organizations WHERE id/.test(sql)) return { rows: [{ subscription_tier: tier, billing_lifecycle_state: null, grace_period_ends_at: null }] };
      return unexpected(sql);
    }),
    connect: jest.fn(async () => ({
      query: jest.fn(async (sql: string) => {
        if (/set_config|^(?:BEGIN READ ONLY|COMMIT|ROLLBACK)$/.test(sql)) return { rows: [] };
        // The outbound guard's read of the workspace's account IDs (account-id-guard.ts): none.
        if (/AS recorded$/.test(sql)) return { rows: [{ workspace_set: true, demo: false, connections: [], recorded: [] }] };
        if (/GROUP BY status/.test(sql)) return { rows: [{ status: 'ACTIVE', n: String(recommendations.length) }] };
        return unexpected(sql);
      }),
      release: jest.fn(),
    })),
  } as any;
}

function mockSources(opts: {
  costs?: ChatContext['costs'];
  discovery?: 'available' | 'unavailable';
  issues?: Array<{ resource_type: string; issues: Array<{ severity: string; category: string }> }>;
  statsFails?: boolean;
  recommendations?: Array<{ resource_id: string; resource_type: string; issue: string; potential_savings: number; metadata?: Record<string, unknown> }>;
} = {}) {
  jest.spyOn(AIChatContextRepository.prototype, 'collectCosts').mockImplementation(async () => opts.costs ?? actualCosts(14.83));
  jest.spyOn(AIChatContextRepository.prototype, 'gatherInventoryBasis').mockImplementation(() => basis(opts.discovery));
  const getStats = jest.spyOn(AWSResourcesRepository.prototype, 'getStats');
  if (opts.statsFails) {
    getStats.mockRejectedValue(new Error('relation "aws_resources" does not exist at character 21'));
  } else {
    getStats.mockResolvedValue({ total_resources: 12, by_type: { ec2: 4, s3: 8 } } as any);
  }
  jest.spyOn(AWSResourcesRepository.prototype, 'getComplianceIssues').mockResolvedValue((opts.issues ?? []) as any);
  jest.spyOn(CostRecommendationsRepository.prototype, 'findAll').mockResolvedValue((opts.recommendations ?? []) as any);
}

const ORIGINAL_ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY;

beforeEach(() => {
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  delete process.env.ANTHROPIC_API_KEY;
  mockCreate.mockReset();
});

afterEach(() => jest.restoreAllMocks());

afterAll(() => {
  if (ORIGINAL_ANTHROPIC_API_KEY !== undefined) process.env.ANTHROPIC_API_KEY = ORIGINAL_ANTHROPIC_API_KEY;
});

async function evidence(opts: Parameters<typeof mockSources>[0] = {}, deployments: Deployment[] = [], reportType = 'weekly_summary', tier = 'pro'): Promise<ReportData> {
  mockSources(opts);
  const pool = fakePool(deployments, opts.recommendations ?? [], tier);
  mockPools.app = pool;
  return new AIReportGeneratorService(pool).fetchReportData(ORG, RANGE, reportType);
}

describe('AI Reports evidence -- cost', () => {
  it('a real $0 Cost Explorer month stays actual billed spend, not an estimate', async () => {
    const { sections } = await evidence({ costs: actualCosts(0) });
    expect(sections.spend).toMatchObject({ state: 'available', provenance: 'actual', scope: CE_SCOPE, data: { amount: 0, basis: 'billed_month_to_date' } });
  });

  it('a net-credit Cost Explorer month stays actual, with its negative amount', async () => {
    const { sections } = await evidence({ costs: actualCosts(-3.21) });
    expect(sections.spend).toMatchObject({ state: 'available', provenance: 'actual', data: { amount: -3.21 } });
  });

  it('the inventory estimate is labeled estimated, with inventory scope and incomplete coverage kept', async () => {
    const { sections } = await evidence({ costs: estimatedCosts(3200, 8, 10) });
    expect(sections.spend).toMatchObject({
      state: 'partial', provenance: 'estimated', scope: INVENTORY_SCOPE, period: { kind: 'point_in_time' },
      data: { amount: 3200, basis: 'estimated_monthly_run_rate', topServices: null },
      completeness: { expected: 10, received: 8 },
    });
  });

  it('no previous cost is fabricated: without comparison evidence the comparison is unavailable with no data', async () => {
    const { sections } = await evidence({ costs: actualCosts(1000) });
    expect(sections.monthOverMonth).toMatchObject({ state: 'unavailable', data: null, provenance: null });
    expect(JSON.stringify(sections)).not.toMatch(/"previous":900|"previousCost"/);
  });

  it('a real comparison is derived from the Cost Explorer daily trend, never labeled actual', async () => {
    const { sections } = await evidence({ costs: actualCosts(1000, AVAILABLE_COMPARISON) });
    expect(sections.monthOverMonth).toMatchObject({
      state: 'available', provenance: 'derived',
      data: { currentWindowTotal: 120, previousWindowTotal: 100, changeAmount: 20, changePercent: 20, currentWindowIncludesToday: true },
    });
    expect(sections.monthOverMonth!.derivedFrom).toEqual([expect.objectContaining({ source: 'AWS Cost Explorer daily trend', provenance: 'actual' })]);
  });

  it('missing cost data is unavailable or error -- never $0', async () => {
    for (const state of ['unavailable', 'error'] as const) {
      const { sections } = await evidence({ costs: noCosts(state) });
      expect(sections.spend).toMatchObject({ state, data: null, provenance: null });
    }
  });
});

describe('AI Reports evidence -- security, resources, alerts', () => {
  it('the security score is the plan-gated posture-score provider (A-D12), never a not_supported placeholder; there is no separate previous-score section', async () => {
    const { sections, evidence: bundle } = await evidence();
    expect(sections.securityScore?.state).not.toBe('not_supported');
    expect(sections.securityScore?.source).toBe('DevControl security posture score');
    expect(sections).not.toHaveProperty('securityHistory');
    expect(bundle?.results.find((r) => r.id === 'security.risk_score')?.section).toBe(sections.securityScore);
    expect(JSON.stringify(sections)).not.toMatch(/previousScore/);
  });

  it('finding severities and resource types come from the findings themselves, not a hard-coded category table', async () => {
    const { sections } = await evidence({
      issues: [
        { resource_type: 's3', issues: [{ severity: 'low', category: 'encryption' }, { severity: 'medium', category: 'tagging' }] },
        { resource_type: 'rds', issues: [{ severity: 'high', category: 'backups' }] },
      ],
    });
    expect(sections.securityFindings).toMatchObject({
      state: 'available',
      data: {
        resourcesEvaluated: 12, resourcesWithFindings: 2,
        findingsBySeverity: { critical: 0, high: 1, medium: 1, low: 1 },
      },
    });
    const encryption = sections.securityFindings!.data!.byCategory.find(c => c.category === 'encryption');
    // Previously every encryption finding was reported as 'critical' on 'mixed' resources.
    expect(encryption).toEqual({ category: 'encryption', findings: 1, highestSeverity: 'low', resourceTypes: ['s3'] });
  });

  it('no findings before discovery has completed is unavailable, not "no issues"', async () => {
    const { sections } = await evidence({ discovery: 'unavailable' });
    expect(sections.securityFindings).toMatchObject({ state: 'unavailable', data: null });
  });

  it('resource change over the period is not built -- no invented growth', async () => {
    const { sections } = await evidence();
    expect(sections.resourceChange).toMatchObject({ state: 'not_built', data: null });
    expect(sections.resourceChange?.reason).toMatch(/keeps only the current resource inventory/);
    expect(sections.resourceInventory).toMatchObject({ state: 'available', data: { total: 12 } });
  });

  it('alerts are CloudWatch alarms (A-D10); alarms that could not be read are an error with a safe code, never "0 alerts"; alert history is not built', async () => {
    const { sections } = await evidence();
    expect(sections.cloudwatchAlarms).toMatchObject({ state: 'error', data: null, source: 'Amazon CloudWatch alarms', failure: { code: 'internal' } });
    expect(sections.alertHistory).toMatchObject({ state: 'not_built', data: null, source: 'DevControl alert history' });
    expect(sections).not.toHaveProperty('alerts');
  });

  it('a failed inventory read is an error section with a safe reason, and other sections are unaffected', async () => {
    const { sections } = await evidence({ statsFails: true });
    expect(sections.resourceInventory).toMatchObject({ state: 'error', data: null });
    expect(sections.securityFindings).toMatchObject({ state: 'error', data: null });
    expect(sections.spend).toMatchObject({ state: 'available' });
    expect(JSON.stringify(sections)).not.toMatch(/relation|character 21/);
  });

  it('recommendation savings stay estimates', async () => {
    const { sections } = await evidence({
      recommendations: [
        { resource_id: 'vol-1', resource_type: 'ebs', issue: 'Unused EBS volume', potential_savings: 42, metadata: { savings_basis: 'estimated: list price' } },
        { resource_id: 'i-9', resource_type: 'ec2', issue: 'Oversized instance', potential_savings: 300 },
        // Idle/unused, but no supported savings_basis: never an estimated saving.
        { resource_id: 'i-legacy', resource_type: 'ec2', issue: 'Idle Instance', potential_savings: 70 },
        { resource_id: 'eip-1', resource_type: 'eip', issue: 'Unused Elastic IP', potential_savings: 3.6, metadata: { savings_basis: 'ceiling: hypothetical' } },
      ],
    });
    expect(sections.idleResourceRecommendations).toMatchObject({
      state: 'available', provenance: 'estimated',
      data: { items: [{ resourceId: 'vol-1', estimatedMonthlySavings: 42 }], totalEstimatedMonthlySavings: 42 },
    });
  });
});

describe('AI Reports evidence -- the EC2 default price (PR 4, S4)', () => {
  it('a default figure is marked priceKnown false with the reason; a genuine $50 list price is priceKnown true', async () => {
    const { sections } = await evidence({
      recommendations: [
        { resource_id: 'i-default', resource_type: 'EC2', issue: 'Idle Instance', potential_savings: 50, metadata: { savings_basis: 'estimated: list price', price_source: 'default_unlisted_type' } },
        { resource_id: 'i-listed', resource_type: 'EC2', issue: 'Idle Instance', potential_savings: 50, metadata: { savings_basis: 'estimated: list price', price_source: 'list_table' } },
        { resource_id: 'i-legacy', resource_type: 'EC2', issue: 'Idle Instance', potential_savings: 50, metadata: { savings_basis: 'estimated: list price' } },
      ],
    });
    const section = sections.idleResourceRecommendations!;
    expect(section).toMatchObject({
      state: 'available',
      data: {
        items: [
          { resourceId: 'i-default', estimatedMonthlySavings: 50, priceKnown: false },
          { resourceId: 'i-listed', estimatedMonthlySavings: 50, priceKnown: true },
          { resourceId: 'i-legacy', estimatedMonthlySavings: 50, priceKnown: true },
        ],
        totalEstimatedMonthlySavings: 150,
      },
    });
    expect(section.reason).toBe(
      "lists only active recommendations DevControl has recorded; savings are estimates of potential, not realized, savings; some idle-instance figures use a default because the instance type's price is unknown"
    );
  });

  it('the model input carries priceKnown false and the reason with the default figure', async () => {
    const data = await evidence({
      recommendations: [
        { resource_id: 'i-default', resource_type: 'EC2', issue: 'Idle Instance', potential_savings: 50, metadata: { savings_basis: 'estimated: list price', price_source: 'default_unlisted_type' } },
      ],
    });
    const prompt = new AIReportGeneratorService(fakePool()).buildUserPrompt(data, 'weekly_summary');
    expect(prompt).toContain('"resourceId":"i-default","resourceType":"EC2","issue":"Idle Instance","estimatedMonthlySavings":50,"priceKnown":false');
    expect(prompt).toContain("some idle-instance figures use a default because the instance type's price is unknown");
  });

  const DEFAULT_50 = { resource_id: 'i-default', resource_type: 'EC2', issue: 'Idle Instance', potential_savings: 50, metadata: { savings_basis: 'estimated: list price', price_source: 'default_unlisted_type' } };
  const LISTED_30 = { resource_id: 'i-listed30', resource_type: 'EC2', issue: 'Idle Instance', potential_savings: 30, metadata: { savings_basis: 'estimated: list price', price_source: 'list_table' } };
  const LISTED_50 = { resource_id: 'i-listed50', resource_type: 'EC2', issue: 'Idle Instance', potential_savings: 50, metadata: { savings_basis: 'estimated: list price', price_source: 'list_table' } };

  function modelReply(topRecommendations: Array<Record<string, unknown>>) {
    process.env.ANTHROPIC_API_KEY = 'test-key';
    mockCreate.mockResolvedValue({
      content: [{ type: 'text', text: JSON.stringify({ summary: 's', keyHighlights: [], executiveSummary: 'e', topRecommendations }) }],
    });
  }
  const rec = (title: string, extra: Record<string, unknown>) => ({ title, impact: 'medium', description: 'x', effort: 'low', ...extra });

  it('the prompt explains priceKnown: false -- never a known price', async () => {
    const data = await evidence({ recommendations: [DEFAULT_50] });
    const prompt = new AIReportGeneratorService(fakePool()).buildUserPrompt(data, 'weekly_summary');
    expect(prompt).toContain(
      "An idle/unused-resource item with priceKnown: false carries a DevControl default figure, used because the instance type's price is unknown. Never present that amount as a known price or as the instance's cost; wherever you mention it, say the price is unknown."
    );
  });

  it('a model citation of the $50 default is marked price-unknown by code; a listed figure and the total are not', async () => {
    modelReply([
      rec('Stop the default-price instance', { estimatedSavings: 50 }),
      rec('Stop the listed instance', { estimatedSavings: 30 }),
      rec('All idle resources', { estimatedSavings: 80 }),
      rec('No figure', {}),
    ]);
    const data = await evidence({ recommendations: [DEFAULT_50, LISTED_30] });
    const { report, wasFallback } = await new AIReportGeneratorService(fakePool()).generateWeeklyReport(data);
    expect(wasFallback).toBe(false);
    expect(report.topRecommendations[0]).toMatchObject({ estimatedSavings: 50, estimatedSavingsPriceUnknown: true });
    expect(report.topRecommendations[1]).toEqual(rec('Stop the listed instance', { estimatedSavings: 30 }));
    // D4: the total includes the default and is shown unchanged.
    expect(report.topRecommendations[2]).toEqual(rec('All idle resources', { estimatedSavings: 80 }));
    expect(report.topRecommendations[3]).toEqual(rec('No figure', {}));
  });

  it('a genuine $50 list price cited by the model is not marked', async () => {
    modelReply([rec('Stop the listed instance', { estimatedSavings: 50 })]);
    const data = await evidence({ recommendations: [LISTED_50] });
    const { report } = await new AIReportGeneratorService(fakePool()).generateWeeklyReport(data);
    expect(report.topRecommendations[0]).toEqual(rec('Stop the listed instance', { estimatedSavings: 50 }));
  });

  it('the flag is DevControl\'s, not the model\'s: a model-supplied value is discarded and recomputed', async () => {
    modelReply([
      rec('Listed, model says unknown', { estimatedSavings: 30, estimatedSavingsPriceUnknown: true }),
      rec('Default, model says known', { estimatedSavings: 50, estimatedSavingsPriceUnknown: false }),
      rec('Invented, model says unknown', { estimatedSavings: 999, estimatedSavingsPriceUnknown: true }),
    ]);
    const data = await evidence({ recommendations: [DEFAULT_50, LISTED_30] });
    const { report } = await new AIReportGeneratorService(fakePool()).generateWeeklyReport(data);
    expect(report.topRecommendations[0]).toEqual(rec('Listed, model says unknown', { estimatedSavings: 30 }));
    expect(report.topRecommendations[1]).toMatchObject({ estimatedSavings: 50, estimatedSavingsPriceUnknown: true });
    expect(report.topRecommendations[2]).toEqual(rec('Invented, model says unknown', {}));
  });

  it('the deterministic fallback marks its figure only when it is a default amount', async () => {
    let data = await evidence({ recommendations: [DEFAULT_50] });
    let { report, wasFallback } = await new AIReportGeneratorService(fakePool()).generateWeeklyReport(data);
    expect(wasFallback).toBe(true);
    expect(report.topRecommendations.find((r) => r.estimatedSavings === 50)).toMatchObject({ estimatedSavingsPriceUnknown: true });

    data = await evidence({ recommendations: [LISTED_50] });
    ({ report } = await new AIReportGeneratorService(fakePool()).generateWeeklyReport(data));
    const listed = report.topRecommendations.find((r) => r.estimatedSavings === 50)!;
    expect(listed).toBeDefined();
    expect(listed).not.toHaveProperty('estimatedSavingsPriceUnknown');
  });

  it('re-review 3 N5: one idle recommendation is singular, two plural (every one listed)', async () => {
    const idle = (id: string, savings: number) => ({ resource_id: id, resource_type: 'EC2', issue: 'Idle Instance', potential_savings: savings, metadata: { savings_basis: 'estimated: list price', price_source: 'list_table' } });
    const lines = async (recommendations: Array<ReturnType<typeof idle>>) => {
      const { report } = await new AIReportGeneratorService(fakePool()).generateWeeklyReport(await evidence({ recommendations }));
      return { recs: report.costAnalysis?.recommendations, top: report.topRecommendations.find((r) => r.title === 'Review low-activity or unused resources')?.description };
    };
    expect(await lines([idle('i-one', 40)])).toEqual({
      recs: ['Review 1 active recommendation for low-activity or unused resources (estimated potential savings of $40.00/month; a DevControl estimate, not realized savings).'],
      top: '1 active DevControl recommendation flags low-activity or unused resources. Savings are DevControl estimates, not realized savings.',
    });
    expect(await lines([idle('i-one', 40), idle('i-two', 30)])).toEqual({
      recs: ['Review 2 active recommendations for low-activity or unused resources (estimated potential savings of $70.00/month; a DevControl estimate, not realized savings).'],
      top: '2 active DevControl recommendations flag low-activity or unused resources. Savings are DevControl estimates, not realized savings.',
    });
  });

  it('"Never show $0" (BE-5 guard): idle recommendations whose figures sum to $0 never produce "$0.00/month" in the fallback', async () => {
    const idle = (id: string) => ({ resource_id: id, resource_type: 'EC2', issue: 'Idle Instance', potential_savings: 0, metadata: { savings_basis: 'estimated: list price', price_source: 'list_table' } });
    const { report } = await new AIReportGeneratorService(fakePool()).generateWeeklyReport(await evidence({ recommendations: [idle('i-zero-a'), idle('i-zero-b')] }));
    const text = JSON.stringify(report);
    expect(text).not.toMatch(/(?<![<\d.,])\$0(?:\.0{1,2})?(?![.\d])/);
    for (const rec of report.topRecommendations) expect(rec.estimatedSavings === undefined || rec.estimatedSavings > 0).toBe(true);
  });

  it('with no default figure the reason is unchanged', async () => {
    const { sections } = await evidence({
      recommendations: [
        { resource_id: 'i-listed', resource_type: 'EC2', issue: 'Idle Instance', potential_savings: 50, metadata: { savings_basis: 'estimated: list price', price_source: 'list_table' } },
      ],
    });
    expect(sections.idleResourceRecommendations!.reason).toBe(
      'lists only active recommendations DevControl has recorded; savings are estimates of potential, not realized, savings'
    );
  });
});

describe('AI Reports evidence -- deployments', () => {
  it('no lead-time default: with no repeat successful deployment, time between deployments is unavailable', async () => {
    const { sections } = await evidence({}, [
      { service_id: 'svc-1', status: 'success', deployed_at: '2026-09-20T10:00:00Z' },
      { service_id: 'svc-2', status: 'failed', deployed_at: '2026-09-21T10:00:00Z' },
    ]);
    expect(sections.timeBetweenDeployments).toMatchObject({ state: 'unavailable', data: null });
    expect(sections.deployments).toMatchObject({ state: 'available', provenance: 'actual', data: { total: 2, successful: 1, failed: 1 } });
    expect(sections.deliveryRates).toMatchObject({ provenance: 'derived', data: { successRatePercent: 50, changeFailureRatePercent: 50 } });
  });

  it('time between successful deployments is derived from the records and never called lead time', async () => {
    const { sections } = await evidence({}, [
      { service_id: 'svc-1', status: 'success', deployed_at: '2026-09-20T10:00:00Z' },
      { service_id: 'svc-1', status: 'success', deployed_at: '2026-09-20T13:00:00Z' },
    ]);
    expect(sections.timeBetweenDeployments).toMatchObject({ state: 'available', provenance: 'derived', data: { averageHours: 3, intervalsMeasured: 1, servicesMeasured: 1 } });
  });

  it('no deployments recorded gives null rates, not 0%', async () => {
    const { sections } = await evidence({}, []);
    expect(sections.deployments).toMatchObject({ data: { total: 0 } });
    expect(sections.deliveryRates).toMatchObject({ data: { successRatePercent: null, changeFailureRatePercent: null } });
  });
});

describe('AI Reports prompt grounding', () => {
  it('model input carries each section as evidence: unavailable is not zero, estimates stay estimated', async () => {
    const data = await evidence({ costs: estimatedCosts(3200, 10, 10) });
    const prompt = new AIReportGeneratorService(fakePool()).buildUserPrompt(data, 'weekly_summary');

    expect(prompt).toContain('"provenance":"estimated"');
    expect(prompt).toContain('"basis":"estimated_monthly_run_rate"');
    expect(prompt).toMatch(/### Month-over-month cost comparison\n\{"contractVersion":7,"state":"unavailable"[^\n]*"evidencePresent":false/);
    expect(prompt).toMatch(/### Alert history \(past alerts\)\n[^\n]*"state":"not_built"/);
    expect(prompt).toMatch(/### CloudWatch alarms \(current state\)\n[^\n]*"state":"error"/);
    expect(prompt).toMatch(/never say there were no alerts during the period/);
    expect(prompt).toMatch(/- \[ops\.cloudwatch_alarms\] CloudWatch alarms \(current state\): couldn't be retrieved right now/);
    expect(prompt).toMatch(/never describe it as zero, none, empty, unchanged, flat, or "no findings"/);
    expect(prompt).toMatch(/Never state a previous-period cost, a trend, or a percentage change unless/);
    expect(prompt).toMatch(/never call it lead time/);
  });

  it('never asks for rightsizing, Reserved Instance, or Savings Plan recommendations', async () => {
    const service = new AIReportGeneratorService(fakePool());
    for (const type of ['cost_analysis', 'security_insights', 'infrastructure_health', 'executive_summary', 'weekly_summary']) {
      const system: string = (service as any).buildSystemPrompt(type);
      expect(system).not.toMatch(/Reserved Instance candidates|rightsizing opportunities|SLA/i);
    }
    const data = await evidence();
    expect(service.buildUserPrompt(data, 'cost_analysis')).toMatch(/Do not recommend rightsizing, Reserved Instances, or Savings Plans unless a supplied recommendation says so/);
  });

  it('a model-invented estimatedSavings is dropped; one copied from the evidence is kept', async () => {
    process.env.ANTHROPIC_API_KEY = 'test-key';
    mockCreate.mockResolvedValue({
      content: [{
        type: 'text',
        text: JSON.stringify({
          summary: 's', keyHighlights: [], executiveSummary: 'e',
          topRecommendations: [
            { title: 'Buy Savings Plans', impact: 'high', description: 'x', estimatedSavings: 999, effort: 'low' },
            { title: 'Delete unused volume', impact: 'low', description: 'x', estimatedSavings: 42, effort: 'low' },
          ],
        }),
      }],
    });
    const data = await evidence({ recommendations: [{ resource_id: 'vol-1', resource_type: 'ebs', issue: 'Unused EBS volume', potential_savings: 42, metadata: { savings_basis: 'estimated: list price' } }] });

    const { report, wasFallback } = await new AIReportGeneratorService(fakePool()).generateWeeklyReport(data);

    expect(wasFallback).toBe(false);
    expect(report.topRecommendations[0]).not.toHaveProperty('estimatedSavings');
    expect(report.topRecommendations[1].estimatedSavings).toBe(42);
  });
});

describe('AI Reports deterministic fallback', () => {
  it('is flagged as a fallback', async () => {
    const data = await evidence();
    const { wasFallback } = await new AIReportGeneratorService(fakePool()).generateWeeklyReport(data);
    expect(wasFallback).toBe(true);
  });

  it('states missing evidence as missing: no "$0", no "0 alerts", no invented trend, score, or lead time', async () => {
    const data = await evidence({ costs: noCosts('unavailable') });
    const { report } = await new AIReportGeneratorService(fakePool()).generateWeeklyReport(data);
    const text = JSON.stringify(report);

    expect(text).toContain('Cloud spend is not available');
    expect(text).toContain('CloudWatch alarm status is not available: Amazon CloudWatch alarms could not be retrieved.');
    expect(text).not.toMatch(/Prometheus|not associated with an organization/);
    expect(text).not.toMatch(/\$0(\.00)?\b/);
    expect(text).not.toMatch(/\b0 alerts|no alerts|0 critical alerts/i);
    expect(text).not.toMatch(/Security score is|\/100/);
    expect(text).not.toMatch(/lead time is|Average lead time/i);
    expect(text).not.toMatch(/increased by|decreased by|growth of/i);
    expect(text).not.toMatch(/Reserved Instances|Savings Plans/);
  });

  it('labels the inventory estimate as an estimate, never as spending', async () => {
    const data = await evidence({ costs: estimatedCosts(3200, 10, 10) });
    const { report } = await new AIReportGeneratorService(fakePool()).generateWeeklyReport(data);

    expect(report.costAnalysis!.overview).toContain('DevControl estimates the monthly run-rate of the discovered resources it can price at $3,200.00 (a us-east-1 list-price estimate, not AWS billing data; Estimated from 10 of 10 priced).');
    expect(JSON.stringify(report)).not.toMatch(/AWS spending|Cloud Spending/i);
  });

  it('S-2: an estimate that sums a Lambda figure says "Lambda before free tier"', async () => {
    const data = await evidence({ costs: withLambda(estimatedCosts(3200, 10, 10)) });
    const { report } = await new AIReportGeneratorService(fakePool()).generateWeeklyReport(data);
    expect(report.costAnalysis!.overview).toContain('DevControl estimates the monthly run-rate of the discovered resources it can price at $3,200.00 (us-east-1 list-price estimates; Lambda before free tier, not AWS billing data; Estimated from 10 of 10 priced).');
  });

  // PR B review N-2: a previous window that nets below $0 is not "totals $0.00".
  const noPercentComparison = (previousWindowTotal: number): ChatContext['costs']['comparison'] => ({
    ...AVAILABLE_COMPARISON, currentWindowIncludesToday: false,
    currentWindowTotal: 30, previousWindowTotal, changeAmount: 30 - previousWindowTotal, changePercent: null,
  });

  it('a previous window that nets below $0: the trend says "below $0.00, credits exceeded charges", never "totals $0.00"', async () => {
    const data = await evidence({ costs: actualCosts(30, noPercentComparison(-26)) });
    const { report } = await new AIReportGeneratorService(fakePool()).generateWeeklyReport(data);
    expect(report.costAnalysis!.trends).toBe('Spend from 2026-09-01 to 2026-09-26 was $30.00 vs -$26.00 for 2026-08-01 to 2026-08-26, a change of $56.00 (percentage undefined: the previous window totals below $0.00, credits exceeded charges), from AWS Cost Explorer daily net amounts after credits and refunds, nothing floored at $0.');
    expect(JSON.stringify(report)).not.toMatch(/previous window totals \$0\.00/);
  });

  it('a previous window of exactly $0 keeps the "totals $0.00" wording', async () => {
    const data = await evidence({ costs: actualCosts(30, noPercentComparison(0)) });
    const { report } = await new AIReportGeneratorService(fakePool()).generateWeeklyReport(data);
    expect(report.costAnalysis!.trends).toContain('(percentage undefined: the previous window totals $0.00)');
    expect(report.costAnalysis!.trends).not.toMatch(/credits exceeded charges/);
  });

  it('a $0 actual month is reported as $0.00 of billed spend, not as unavailable or an estimate', async () => {
    const data = await evidence({ costs: actualCosts(0) });
    const { report } = await new AIReportGeneratorService(fakePool()).generateWeeklyReport(data);

    expect(report.costAnalysis!.overview).toMatch(/^AWS Cost Explorer shows \$0\.00 of billed spend month-to-date/);
  });

  it('recommendation savings are described as estimates, and an empty list draws no "no savings" conclusion', async () => {
    const withRecs = await evidence({ recommendations: [{ resource_id: 'vol-1', resource_type: 'ebs', issue: 'Unused EBS volume', potential_savings: 42, metadata: { savings_basis: 'estimated: list price' } }] });
    const { report } = await new AIReportGeneratorService(fakePool()).generateWeeklyReport(withRecs);
    expect(report.executiveSummary).toContain('Estimated potential savings of $42.00/month from low-activity or unused resources (a DevControl estimate, not realized savings).');
    expect(report.topRecommendations.find(r => r.title === 'Review low-activity or unused resources')?.estimatedSavings).toBe(42);

    jest.restoreAllMocks();
    const empty = await evidence();
    const { report: emptyReport } = await new AIReportGeneratorService(fakePool()).generateWeeklyReport(empty);
    expect(JSON.stringify(emptyReport)).not.toMatch(/no (cost[- ])?(optimi[sz]ation|saving)s? (opportunit|found|identified)|nothing to optimi|no savings|well-optimized/i);
  });

  it('only issues supported by findings are emitted -- no hard-coded "critical" claims', async () => {
    const data = await evidence({ issues: [{ resource_type: 's3', issues: [{ severity: 'low', category: 'encryption' }] }] });
    const { report } = await new AIReportGeneratorService(fakePool()).generateWeeklyReport(data);

    expect(report.securityAnalysis!.topRisks).toBe('encryption: 1 findings (highest severity: low; resource types: s3)');
    expect(report.topRecommendations.some(r => /critical/i.test(r.title))).toBe(false);
  });
});

describe('AI Reports evidence -- review fixes (AI truth PR 2 review)', () => {
  it('L1: a section the size budget cut prints no data; its line and truncation say so', async () => {
    // 400 deployments of one service, 7 minutes apart: hundreds of long interval figures, far over the provider's cap.
    const start = Date.parse('2026-09-19T00:00:00Z');
    const many = Array.from({ length: 400 }, (_, i) => ({ service_id: 'svc-1', status: 'success', deployed_at: new Date(start + i * 7 * 60_000).toISOString() }));
    const data = await evidence({}, many, 'infrastructure_health');
    const records = data.evidence!.results.find((r) => r.id === 'delivery.deployments')!;

    expect(records.mode).toBe('header');
    expect(records.section).toMatchObject({ state: 'omitted', reason: 'not included in this answer (too large)', data: null, truncation: { kept: 0, by: 'provider_cap' } });
    expect(data.sections.deployments).toMatchObject({ data: null });
    expect(data.sections.deliveryRates?.reason).toMatch(/DevControl deployment records: not included in this answer \(too large\)/);

    const prompt = new AIReportGeneratorService(fakePool()).buildUserPrompt(data, 'infrastructure_health');
    expect(prompt).toMatch(/- \[delivery\.deployments\] Deployments recorded in the period: not included in this answer \(too large\)\./);
    expect(prompt).toMatch(/### Deployments recorded in the report period\n\{[^\n]*"state":"omitted"[^\n]*"evidencePresent":false[^\n]*"truncation":\{"kept":0,"total":1,"by":"provider_cap"\}[^\n]*"data":null\}/);
    expect(prompt).not.toContain('0.11666');
  });

  it('L4: below the DORA plan, the report\'s deployment rates are not_entitled; counts stay', async () => {
    const records = [
      { service_id: 'svc-1', status: 'success', deployed_at: '2026-09-20T10:00:00Z' },
      { service_id: 'svc-1', status: 'failed', deployed_at: '2026-09-21T10:00:00Z' },
    ];
    const starter = await evidence({}, records, 'infrastructure_health', 'starter');
    expect(starter.sections.deliveryRates).toMatchObject({ state: 'not_entitled', data: null });
    expect(starter.sections.deployments).toMatchObject({ state: 'available', data: { total: 2 } });

    const pro = await evidence({}, records, 'infrastructure_health', 'pro');
    expect(pro.sections.deliveryRates).toMatchObject({ state: 'available', data: { changeFailureRatePercent: 50 } });
  });
});

describe('AI Reports deterministic fallback -- approved copy (AI truth PR 2, founder §L)', () => {
  async function findingsHighlight(dispositions: { dismissed: number; accepted_risk: number }): Promise<string[]> {
    const section = await collectSection({ source: 'DevControl account-level security findings (security groups, IAM)' }, async () => ({
      state: 'available' as const,
      data: {
        outcome: 'found', total: 3, bySeverity: { critical: 1, high: 2, medium: 0, low: 0 },
        byDisposition: { open: 3 - dispositions.dismissed - dispositions.accepted_risk, acknowledged: 0, ...dispositions }, byCategory: { networking: 3 }, items: [],
      },
    }));
    const data: ReportData = { organizationId: ORG, reportType: 'security_insights', dateRange: RANGE, sections: { accountSecurityFindings: section as never } };
    const { report } = await new AIReportGeneratorService(fakePool()).generateWeeklyReport(data, 'security_insights');
    return report.keyHighlights;
  }

  it('one active finding is "1 active finding" (singular), with "is" for the one marked', async () => {
    const section = await collectSection({ source: 'DevControl account-level security findings (security groups, IAM)' }, async () => ({
      state: 'available' as const,
      data: {
        outcome: 'found', total: 1, bySeverity: { critical: 0, high: 1, medium: 0, low: 0 },
        byDisposition: { open: 0, acknowledged: 0, dismissed: 0, accepted_risk: 1 }, byCategory: { networking: 1 }, items: [],
      },
    }));
    const data: ReportData = { organizationId: ORG, reportType: 'security_insights', dateRange: RANGE, sections: { accountSecurityFindings: section as never } };
    const { report } = await new AIReportGeneratorService(fakePool()).generateWeeklyReport(data, 'security_insights');
    expect(report.keyHighlights).toContain(
      "DevControl's account-level checks (security groups, IAM) found 1 active finding (0 critical, 1 high, 0 medium, 0 low); 1 of these is marked as accepted risk or dismissed by your team."
    );
  });

  async function alarmsHighlight(inAlarmCount: number, complete: boolean): Promise<string[]> {
    const section = await collectSection({ source: 'Amazon CloudWatch alarms', scope: { kind: 'aws_account_region', connectedAccountId: null, region: 'us-east-1' } }, async () => ({
      state: complete ? 'available' as const : 'partial' as const,
      asOf: '2026-09-26T06:00:00.000Z',
      data: { outcome: inAlarmCount > 0 ? 'found' : 'none_found', inAlarmCount, inAlarmComplete: complete, configuredCount: 9, configuredCountComplete: complete, items: [] },
      reason: complete ? null : 'capped',
    }));
    const data: ReportData = { organizationId: ORG, reportType: 'infrastructure_health', dateRange: RANGE, sections: { cloudwatchAlarms: section as never } };
    return (await new AIReportGeneratorService(fakePool()).generateWeeklyReport(data, 'infrastructure_health')).report.keyHighlights;
  }

  it('the alarm line: "1 alarm" singular, "at least" when the read was capped', async () => {
    expect(await alarmsHighlight(1, true)).toContain('CloudWatch reported 1 alarm in ALARM in us-east-1 as of 2026-09-26T06:00:00.000Z (current state, not a history for the period).');
    expect(await alarmsHighlight(2, false)).toContain('CloudWatch reported at least 2 alarms in ALARM in us-east-1 as of 2026-09-26T06:00:00.000Z (current state, not a history for the period).');
    expect(await alarmsHighlight(1, false)).toContain('CloudWatch reported at least 1 alarm in ALARM in us-east-1 as of 2026-09-26T06:00:00.000Z (current state, not a history for the period).');
  });

  it('states account-level findings with the counts, and the one the team marked ("is" for one)', async () => {
    expect(await findingsHighlight({ dismissed: 0, accepted_risk: 1 })).toContain(
      "DevControl's account-level checks (security groups, IAM) found 3 active findings (1 critical, 2 high, 0 medium, 0 low); 1 of these is marked as accepted risk or dismissed by your team."
    );
  });

  it('states account-level findings with the counts, and the ones the team marked ("are" for more than one)', async () => {
    expect(await findingsHighlight({ dismissed: 1, accepted_risk: 1 })).toContain(
      "DevControl's account-level checks (security groups, IAM) found 3 active findings (1 critical, 2 high, 0 medium, 0 low); 2 of these are marked as accepted risk or dismissed by your team."
    );
  });
});

describe('AI Reports tenant identity', () => {
  it('fails closed without an organization id', async () => {
    mockSources();
    const service = new AIReportGeneratorService(fakePool());
    await expect(service.fetchReportData('', RANGE)).rejects.toThrow(/organizationId is required/);
    await expect(service.fetchReportData(undefined as any, RANGE)).rejects.toThrow(/organizationId is required/);
  });
});
