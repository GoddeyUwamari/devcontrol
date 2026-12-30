/**
 * M8 V1-B (plan 4.6): the dashboard summary is cached for one AWS connection. Another
 * connection's prose is never served, and with several accounts and none chosen nothing is
 * cached. No database, no model.
 */
import * as fence from '../aws-connection-fence';
import { evidenceFingerprint } from '../ai-context-contract';
import { AISummaryService } from '../ai-summary.service';
import { AIInsightsService } from '../ai-insights.service';

const ORG = '00000000-0000-4000-8000-0000000000d4';
const identity = (id: string, account: string) => JSON.stringify([id, account, `arn:aws:iam::${account}:role/DevControlRole`, 'us-east-1']);
const CONN_A = identity('conn-a', '111122223333');
const CONN_B = identity('conn-b', '444455556666');
let summarize: jest.SpyInstance;
let selected: jest.SpyInstance;

beforeEach(() => {
  for (const level of ['log', 'warn', 'error'] as const) jest.spyOn(console, level).mockImplementation(() => undefined);
  const none = { state: 'unavailable', reason: 'not set up in this test' };
  jest.spyOn(AISummaryService.prototype, 'gatherEvidence').mockResolvedValue({
    sections: Object.fromEntries(['systemScore', 'securityPosture', 'accountFindings', 'securityEvaluation', 'recommendations', 'spend', 'monthOverMonth', 'monitoring'].map((name) => [name, none])),
    evidence: { organizationId: ORG, retrievedAt: '', topics: [], budget: { totalTokens: 1, usedTokens: 0 }, results: [] },
  } as never);
  let n = 0;
  summarize = jest.spyOn(AIInsightsService.prototype, 'summarizeDashboard').mockImplementation(async () => {
    n += 1;
    return { fields: { overallHealth: { score: 80, context: `written ${n}` }, topRisk: null, cloudSpend: null, systemStatus: null }, source: 'ai_written' } as never;
  });
  selected = jest.spyOn(fence, 'selectedConnection');
});
afterEach(() => jest.restoreAllMocks());

const one = (connection: string) => selected.mockResolvedValue({ kind: 'one', identity: connection });
const context = async (service: AISummaryService) => (await service.getSummary(ORG)).overallHealth.context;

it("each connection has its own entry; the same evidence never serves the other's", async () => {
  const service = new AISummaryService();
  one(CONN_A);
  expect(await context(service)).toBe('written 1');
  one(CONN_B);
  expect(await context(service)).toBe('written 2');
  one(CONN_A);
  expect(await context(service)).toBe('written 1');
  one(CONN_B);
  expect(await context(service)).toBe('written 2');
  expect(summarize).toHaveBeenCalledTimes(2);
});

it('several accounts and none chosen: nothing is served from the cache or put in it', async () => {
  const service = new AISummaryService();
  selected.mockResolvedValue({ kind: 'ambiguous' });
  expect([await context(service), await context(service)]).toEqual(['written 1', 'written 2']);
  one(CONN_A);
  expect(await context(service)).toBe('written 3');
});

it('the connection cannot be read: the summary is still written, and nothing is cached', async () => {
  const service = new AISummaryService();
  one(CONN_A);
  expect(await context(service)).toBe('written 1');
  selected.mockRejectedValue(new Error('placeholder'));
  expect([await context(service), await context(service)]).toEqual(['written 2', 'written 3']);
  one(CONN_A);
  expect(await context(service)).toBe('written 1');
});

it('no connection: cached as before, apart from every connection', async () => {
  const service = new AISummaryService();
  selected.mockResolvedValue({ kind: 'none' });
  expect([await context(service), await context(service)]).toEqual(['written 1', 'written 1']);
  one(CONN_A);
  expect(await context(service)).toBe('written 2');
});

it('the fingerprint differs by connection, and names none', () => {
  const of = (connection: string | null) => evidenceFingerprint({ organizationId: ORG, connection, sections: {} });
  expect(new Set([of(CONN_A), of(CONN_B), of(null)]).size).toBe(3);
  expect(of(CONN_A)).toMatch(/^v\d+:[0-9a-f]{64}$/);
});
