/**
 * The outbound account-ID guard (account-id-guard.ts) at the three places a
 * request is sent (model-client.ts), and through every AI feature. No network,
 * no database: a recording model client and a stubbed connection read.
 */
import fs from 'fs';
import path from 'path';
import { ACCOUNT_READ_TIMEOUT_MS, guardModelRequest, setConnectionReaderForTests, type ConnectionIdRow } from '../account-id-guard';
import { AI_MODEL, runModel, ROUTE_CONFIG, setModelClientForTests, streamModelText, type AIRoute } from '../model-client';
import type { ModelOutcome } from '../model-response';
import { fakeModel, msg, textBlock } from './fake-model';
import { AIReportGeneratorService } from '../../ai-report-generator.service';
import { AIChatService, CHAT_ERROR_REPLY } from '../../ai-chat.service';
import { AIInsightsService } from '../../ai-insights.service';
import { AnomalyAIService } from '../../anomaly-ai.service';
import { ForecastAIService } from '../../forecast-ai.service';
import { NLParserUnavailableError, NLQueryService } from '../../nl-query.service';
import { chatCosts, evidenceBundle } from '../../__tests__/chat-context-fixtures';

const ORG = '11111111-1111-1111-1111-111111111111';
const LIVE = '111122223333';
const RETIRED = '444455556666';
/** A 12-digit YYYYMMDDHHMM stamp. Joined here: the literals guard allows no such run in source. */
const STAMP = ['20261225', '1200'].join('');
const row = (id: string | null, role: string | null = null): ConnectionIdRow => ({ account_id: id, role_arn: role });

let logs: string[];
let reads: string[];
beforeEach(() => {
  logs = [];
  reads = [];
  for (const method of ['log', 'warn', 'error'] as const) {
    jest.spyOn(console, method).mockImplementation((...args: unknown[]) => { logs.push(args.map((a) => a instanceof Error ? `${a.message} ${a.stack}` : typeof a === 'string' ? a : JSON.stringify(a)).join(' ')); });
  }
  connections([row(LIVE), row(RETIRED)]);
});
afterEach(() => {
  setModelClientForTests(undefined);
  setConnectionReaderForTests(undefined);
  jest.useRealTimers();
  jest.restoreAllMocks();
});

function connections(rows: ConnectionIdRow[]) {
  setConnectionReaderForTests(async (organizationId) => { reads.push(organizationId); return rows; });
}
function model(count = 1) {
  const fake = fakeModel(Array.from({ length: count }, () => ({ message: msg([textBlock('ok')]) })));
  setModelClientForTests(fake.client);
  return fake;
}

const TEXT = `Account ${LIVE}, was ${RETIRED}; arn:aws:ec2:us-east-1:${LIVE}:instance/i-0abc; cdk-assets-${RETIRED}-eu-west-1; 1111-2222-3333`;
const MASKED = 'Account ending 3333, was ending 6666; arn:aws:ec2:us-east-1:…3333:instance/i-0abc; cdk-assets-…6666-eu-west-1; ending 3333';

async function streamed(content: string): Promise<ModelOutcome> {
  const stream = streamModelText('chat', 'guard_test', { organizationId: ORG, messages: [{ role: 'user', content }] });
  let step = await stream.next();
  while (!step.done) step = await stream.next();
  return step.value;
}
const ran = (route: AIRoute) => async (content: string): Promise<ModelOutcome> =>
  (await runModel(route, 'guard_test', { organizationId: ORG, messages: [{ role: 'user', content }] }, () => ({ ok: true, value: 'used' }))).outcome;

/** The three send calls in model-client.ts. */
const SEND_POINTS: Array<[string, (content: string) => Promise<ModelOutcome>]> = [
  ['streamModelText (chat)', streamed],
  ['runModel, streamed (report)', ran('report')],
  ['runModel, create (Ask AI, summary, forecast, anomaly)', ran('anomaly')],
];

describe.each(SEND_POINTS)('send point: %s', (_name, send) => {
  it('hides live and retired IDs; the call site did not (fails without the guard)', async () => {
    const fake = model();
    expect((await send(TEXT)).kind).toBe('text');
    expect(fake.requests).toHaveLength(1);
    expect(fake.requests[0].body.messages[0].content).toBe(MASKED);
    expect(reads).toEqual([ORG]);
  });

  const failures: Array<[string, () => void, string]> = [
    ['the account read fails', () => setConnectionReaderForTests(async () => { throw new Error(`connect failed for ${LIVE} on db.example.com`); }), 'read_failed'],
    ['a connection whose account ID cannot be told', () => connections([row(LIVE), row('not-an-id')]), 'account_unknown'],
    ['a connection with no ID at all', () => connections([row(null)]), 'account_unknown'],
  ];
  it.each(failures)('%s: nothing is sent', async (_case, arrange, reason) => {
    arrange();
    const fake = model();
    expect(await send(TEXT)).toEqual({ kind: 'error', code: 'privacy_guard', httpStatus: null, meta: null });
    expect(fake.requests).toHaveLength(0);
    // Codes only: no ID, no prompt text, no database message.
    const out = logs.join('\n');
    expect(out).toContain(`"reason":"${reason}"`);
    expect(out).toContain('"errorCode":"privacy_guard"');
    expect(out).not.toMatch(new RegExp(`${LIVE}|${RETIRED}|1111-2222-3333|cdk-assets|example\\.com|not-an-id`));
  });

  it('the account read never answers: refused after its limit, nothing is sent, no timer is left', async () => {
    jest.useFakeTimers();
    setConnectionReaderForTests(() => new Promise(() => undefined));
    const fake = model();
    const outcome = send(TEXT);
    await jest.advanceTimersByTimeAsync(ACCOUNT_READ_TIMEOUT_MS);
    expect(await outcome).toMatchObject({ kind: 'error', code: 'privacy_guard' });
    expect(fake.requests).toHaveLength(0);
    expect(jest.getTimerCount()).toBe(0);
    expect(logs.join('\n')).toContain('"reason":"read_timeout"');
  });

  it('a workspace with no connection has nothing to hide: the request goes out as it is', async () => {
    connections([]);
    const fake = model();
    await send('hello');
    expect(fake.requests[0].body.messages[0].content).toBe('hello');
  });

  it('one request, no retry, when the provider fails; its error is not logged', async () => {
    const fake = fakeModel([{ error: new Error(`echo ${TEXT}`) }]);
    setModelClientForTests(fake.client);
    expect((await send(TEXT)).kind).toBe('error');
    expect(fake.requests).toHaveLength(1);
    expect(logs.join('\n')).not.toMatch(/\d{12}|echo/);
  });
});

describe('guardModelRequest', () => {
  const request = (over: Record<string, unknown> = {}) => ({ model: AI_MODEL, max_tokens: 10, messages: [{ role: 'user' as const, content: 'q' }], ...over }) as Parameters<typeof guardModelRequest>[1];

  it('covers the whole request: system prompt, content blocks, tools and schema, serialized JSON inside text', async () => {
    const guarded = await guardModelRequest(ORG, request({
      system: TEXT,
      messages: [{ role: 'user', content: [{ type: 'text', text: JSON.stringify({ a: [{ b: { id: LIVE, arn: `arn:aws:iam::${RETIRED}:role/x` } }] }) }] }],
      tools: [{ name: 't', description: `for ${LIVE}`, input_schema: { type: 'object', properties: { a: { enum: [`x-${LIVE}`] } } } }],
      output_config: { format: { type: 'json_schema', schema: { description: RETIRED } } },
    }));
    expect(guarded).toEqual(request({
      system: MASKED,
      messages: [{ role: 'user', content: [{ type: 'text', text: '{"a":[{"b":{"id":"ending 3333","arn":"arn:aws:iam::…6666:role/x"}}]}' }] }],
      tools: [{ name: 't', description: 'for ending 3333', input_schema: { type: 'object', properties: { a: { enum: ['x-…3333'] } } } }],
      output_config: { format: { type: 'json_schema', schema: { description: 'ending 6666' } } },
    }));
  });

  it('other numbers are byte for byte the same, and the input is not changed', async () => {
    const text = `backup-${STAMP}, 1766102400000, 9${LIVE}, ${LIVE}4, $1,234.56, 42 of 57, i-0123456789abcdef0, 123456789012`;
    const input = request({ system: text, messages: [{ role: 'user', content: TEXT }] });
    const before = JSON.stringify(input);
    expect((await guardModelRequest(ORG, input)).system).toBe(text);
    expect(JSON.stringify(input)).toBe(before);
  });

  it('an ID it cannot shorten (an object key) is refused, not sent', async () => {
    await expect(guardModelRequest(ORG, request({ tools: [{ name: 't', input_schema: { type: 'object', properties: { [LIVE]: {} } } }] })))
      .rejects.toMatchObject({ reason: 'id_left' });
  });

  it.each(['1111 - 2222 - 3333', '1111  2222  3333', '1111 -- 2222.3333', '1111.2222.3333'])('a run of separators, "%s": hidden in text, refused in a key', async (form) => {
    expect((await guardModelRequest(ORG, request({ system: `Is ${form} mine?` }))).system).toBe('Is ending 3333 mine?');
    await expect(guardModelRequest(ORG, request({ tools: [{ name: 't', input_schema: { type: 'object', properties: { [form]: {} } } }] })))
      .rejects.toMatchObject({ reason: 'id_left' });
  });

  it.each([
    ['once', '1111\\n2222\\r\\t3333'],
    ['twice', '1111\\\\n2222\\\\r\\\\t3333'],
  ])('line breaks and tabs JSON-escaped %s: hidden in text, refused in a key (review N3)', async (_times, form) => {
    expect((await guardModelRequest(ORG, request({ system: `Is ${form} mine?` }))).system).toBe('Is ending 3333 mine?');
    await expect(guardModelRequest(ORG, request({ tools: [{ name: 't', input_schema: { type: 'object', properties: { [form]: {} } } }] })))
      .rejects.toMatchObject({ reason: 'id_left' });
  });

  it("a malformed account_id is not fatal when the connection's role names the account", async () => {
    connections([row('ph-1', `arn:aws:iam::${LIVE}:role/x`)]);
    expect((await guardModelRequest(ORG, request({ system: LIVE }))).system).toBe('ending 3333');
  });

  it('no organization: refused before anything is read', async () => {
    await expect(guardModelRequest('', request())).rejects.toMatchObject({ reason: 'no_organization' });
    expect(reads).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Through each feature
// ---------------------------------------------------------------------------

const stubPool = { query: jest.fn(async () => ({ rows: [] })), connect: jest.fn() } as any;
const none = (source: string) => ({ state: 'unavailable' as const, source, provenance: null, asOf: null, scope: null, period: null, completeness: null, coverage: null, reason: 'no data', derivedFrom: null, data: null });
const chatContext: any = {
  discovery: none('d'), account: none('a'), services: none('s'), resources: none('r'), dora: none('dora'), evidence: evidenceBundle(),
  inventoryScope: { kind: 'resource_inventory', connectedAccountId: null, discoveryRegion: null },
  costs: chatCosts({
    state: 'unavailable', source: 'unavailable', current: null, asOf: null, period: null, scope: null, topSpenders: null,
    costExplorer: { state: 'unavailable', reason: null }, estimateCoverage: null,
    comparison: { state: 'unavailable', note: null, currentWindow: null, previousWindow: null, currentWindowTotal: null, previousWindowTotal: null, changeAmount: null, changePercent: null, coverage: null, currentWindowIncludesToday: false, finishedThrough: null, asOf: null, basis: 'b' },
  }),
};
const forecast: any = {
  id: 'f', organizationId: ORG, generatedAt: new Date(), historicalData: [{ date: '2026-10-01', value: 1 }], historicalStartDate: new Date(), historicalEndDate: new Date(),
  historicalAverage: 10, historicalTotal: 900, predictions: [], predictionStartDate: new Date(), predictionEndDate: new Date(), forecastPeriod: '30d', forecastMethod: 'linear',
  predicted30Day: 300, predicted60Day: 600, predicted90Day: 900, predictedQuarter: 900, predictedYear: 3600,
  trend: 'increasing', growthRate: 5, volatility: 20, confidence: 80, confidenceInterval: { lower: 250, upper: 350 },
};
const anomaly: any = {
  id: 'a', organizationId: ORG, type: 'cost_spike', severity: 'warning', resourceName: `cdk-assets-${LIVE}-us-east-1`, resourceType: 's3', metric: 'cost', currentValue: 200, expectedValue: 100, deviation: 100,
  historicalAverage: 100, historicalStdDev: 10, detectedAt: new Date(), timeWindow: '24h', region: 'us-east-1',
  title: 'Statistical title', description: 'd', aiExplanation: '', impact: '', recommendation: '', confidence: 0,
};
const reportData: any = { organizationId: ORG, reportType: 'weekly_summary', dateRange: { from: '2026-10-29', to: '2026-11-05' }, sections: { cost: { ...none(`cdk-assets-${LIVE}`) } } };

const askChat = (content: string) => new AIChatService(stubPool).chatSync([{ role: 'user', content }], chatContext, ORG);

describe('every feature is guarded, and falls back when the guard refuses', () => {
  it('assistant: a retired account typed with dashes is hidden; refused: the error reply', async () => {
    const fake = model();
    await askChat('Is 4444-5555-6666 still billed?');
    expect(fake.requests[0].body.messages[0].content).toContain('User question: Is ending 6666 still billed?');
    connections([row(null)]);
    const refused = model();
    expect(await askChat('q')).toBe(CHAT_ERROR_REPLY);
    expect(refused.requests).toHaveLength(0);
  });

  it('report: refused: the deterministic report, with the reason recorded', async () => {
    connections([row(null)]);
    const fake = model();
    const result = await new AIReportGeneratorService(stubPool).generateWeeklyReport({ ...reportData, sections: {} });
    expect(result).toMatchObject({ wasFallback: true, fallbackReason: 'error_privacy_guard' });
    expect(fake.requests).toHaveLength(0);
  });

  it('dashboard summary: hidden; refused: no AI fields', async () => {
    const fake = model();
    await new AIInsightsService().summarizeDashboard(`Facts: bucket logs-${LIVE}`, ORG);
    expect(fake.requests[0].body.messages[0].content).toContain('Facts: bucket logs-…3333');
    connections([row(null)]);
    const refused = model();
    expect(await new AIInsightsService().summarizeDashboard('Facts', ORG)).toEqual({ fields: null, source: 'ai_unavailable', notSent: true });
    expect(refused.requests).toHaveLength(0);
  });

  it('Ask AI: hidden; refused: unavailable', async () => {
    const fake = model();
    await new NLQueryService(stubPool).parseQuery(`buckets in ${LIVE}`, ORG).catch(() => undefined);
    expect(fake.requests[0].body.messages[0].content).toContain('User query: "buckets in ending 3333"');
    connections([row(null)]);
    const refused = model();
    await expect(new NLQueryService(stubPool).parseQuery('buckets', ORG)).rejects.toBeInstanceOf(NLParserUnavailableError);
    expect(refused.requests).toHaveLength(0);
  });

  it('anomaly explainer: a resource name is hidden though the anomaly names no account; refused: the statistical finding', async () => {
    const fake = model();
    await new AnomalyAIService().explainAnomalies([anomaly]);
    expect(fake.requests[0].body.messages[0].content).toContain('Resource: cdk-assets-…3333-us-east-1 (s3)');
    connections([row(null)]);
    const refused = model();
    const [explained] = await new AnomalyAIService().explainAnomalies([anomaly]);
    expect(explained?.title ?? anomaly.title).toBe('Statistical title');
    expect(refused.requests).toHaveLength(0);
  });

  it('forecast: guarded too; refused: the template', async () => {
    const fake = model();
    await new ForecastAIService().analyzeForecast(forecast);
    expect(fake.requests).toHaveLength(1);
    expect(reads).toEqual([ORG]);
    connections([row(null)]);
    const refused = model();
    expect((await new ForecastAIService().analyzeForecast(forecast)).aiSummarySource).toBe('template');
    expect(refused.requests).toHaveLength(0);
  });
});

describe('nothing can go around the guard', () => {
  const SRC = path.join(__dirname, '..', '..', '..');
  const files = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) return e.name === '__tests__' ? [] : files(full);
    return e.name.endsWith('.ts') ? [full] : [];
  });
  const code = (file: string) => fs.readFileSync(file, 'utf8');

  it('the model API is called in model-client.ts only, at three places, each with the guarded body', () => {
    const send = /\bmessages\s*\.\s*(?:create|stream|batches|countTokens)\s*\(\s*([^,)]*)/g;
    const calls = files(SRC).flatMap((file) => [...code(file).matchAll(send)].map((m) => [path.relative(SRC, file), m[1]]));
    expect(calls).toEqual(Array(3).fill([path.join('services', 'ai', 'model-client.ts'), 'body']));
    const client = code(path.join(SRC, 'services', 'ai', 'model-client.ts'));
    expect(client.match(/const body = await Promise\.race\(\[guardModelRequest\(input\.organizationId, buildModelRequest\(route, input\)\), deadline\.passed\]\);/g)).toHaveLength(2);
    expect(client.match(/const body\b/g)).toHaveLength(2);
  });

  it('only model-client.ts builds an SDK client, and no code names the provider\'s address', () => {
    const found = files(SRC).filter((f) => /new Anthropic\s*\(|api\.anthropic\.com/.test(code(f))).map((f) => path.relative(SRC, f));
    expect(found).toEqual([path.join('services', 'ai', 'model-client.ts')]);
  });

  it('the account read has no status filter and names the organization', () => {
    const guard = code(path.join(SRC, 'services', 'ai', 'account-id-guard.ts'));
    expect(guard).toContain("'SELECT account_id, role_arn FROM aws_accounts WHERE org_id = $1', [organizationId]");
    expect(Object.keys(ROUTE_CONFIG)).toHaveLength(6);
  });
});
