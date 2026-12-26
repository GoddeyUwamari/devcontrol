/**
 * POST /api/nl-query/parse never logs the question (MA-D13, founder ruling 6,
 * 2026-12-25): it is customer text and can name an AWS account.
 */
import { NLQueryController } from '../nl-query.controller';

const ORG = '11111111-1111-1111-1111-111111111111';
const QUESTION = 'show marker-bucket in 111122223333';

let logs: string[];
beforeEach(() => {
  logs = [];
  for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    jest.spyOn(console, method).mockImplementation((...args: unknown[]) => { logs.push(args.map((a) => typeof a === 'string' ? a : JSON.stringify(a)).join(' ')); });
  }
});
afterEach(() => jest.restoreAllMocks());

async function parse(parseQuery: () => Promise<unknown>) {
  const res: any = { statusCode: 200, status: jest.fn((c: number) => { res.statusCode = c; return res; }), json: jest.fn(() => res) };
  await new NLQueryController({ parseQuery } as never).parseQuery({ body: { query: QUESTION }, user: { organizationId: ORG } } as never, res);
  return res;
}

function expectNoQuestion() {
  const out = logs.join('\n');
  expect(out).not.toMatch(/marker-bucket|111122223333|3333/);
  expect(out).not.toContain(ORG);
}

it('a parsed question: only its length is logged; the answer is unchanged', async () => {
  const intent = { target: 'infrastructure' };
  const res = await parse(async () => intent);
  expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true, data: intent, meta: expect.objectContaining({ query: QUESTION }) }));
  expect(logs).toEqual([`[NL Query] Parsing a question (${QUESTION.length} characters)`]);
  expectNoQuestion();
});

it('a failed parse logs no question either', async () => {
  const res = await parse(async () => { throw new Error('the model call failed'); });
  expect(res.statusCode).toBe(500);
  expectNoQuestion();
});
