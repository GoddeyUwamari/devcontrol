/**
 * The shared account-ID rule (unlisted-account-ids.ts): founder rulings Q1 to
 * Q4 of 2026-12-30, each exception, known IDs, and the 50 ms limit.
 */
import { AWS_RESOURCE_PREFIXES, accountIdMasker, knownAccountIdMasker } from '../unlisted-account-ids';

const ID = '111122223333';
const OTHER = '444455556666';
/** 12-digit YYYYMMDDHHMM. Joined here: the literals guard allows no such run in source. */
const STAMP = ['20261225', '1200'].join('');
const mask = accountIdMasker();

const HIDDEN: Array<[string, string, string]> = [
  // Q1: 12 digits in a row, whatever touches them except a digit
  ['alone', ID, 'ending 3333'],
  ['in a sentence', `Is ${ID} scanned?`, 'Is ending 3333 scanned?'],
  ['letters before', `prod${ID}`, 'prod…3333'],
  ['letters after', `${ID}prod`, '…3333prod'],
  ['letters both sides', `a${ID}b`, 'a…3333b'],
  ['inside a name', `logs-${ID}-us-east-1`, 'logs-…3333-us-east-1'],
  ['underscores', `x_${ID}_y`, 'x_…3333_y'],
  ['a host name', `${ID}.dkr.ecr.us-east-1.amazonaws.com`, '…3333.dkr.ecr.us-east-1.amazonaws.com'],
  ['a URL path', `https://sqs/${ID}/jobs`, 'https://sqs/…3333/jobs'],
  ['URL-encoded space before', `id=%20${ID}`, 'id=%20…3333'],
  ['JSON-escaped space before', `\\u0020${ID}`, '\\u0020ending 3333'],
  // Punctuation
  ['full stop', `It is ${ID}.`, 'It is ending 3333.'],
  ['brackets and quotes', `(${ID}), "${ID}" [${ID}] <${ID}>`, '(ending 3333), "ending 3333" [ending 3333] <ending 3333>'],
  ['colon, comma, semicolon', `a:${ID},${OTHER};${ID}!`, 'a:ending 3333,ending 6666;ending 3333!'],
  // The account field of an ARN, in every partition, also with nothing after it
  ['ARN', `arn:aws:iam::${ID}:role/x`, 'arn:aws:iam::…3333:role/x'],
  ['ARN, GovCloud', `arn:aws-us-gov:sns:us-gov-west-1:${ID}:topic`, 'arn:aws-us-gov:sns:us-gov-west-1:…3333:topic'],
  ['ARN cut after the account', `arn:aws:iam::${ID}`, 'arn:aws:iam::…3333'],
  ['ARN, URL-encoded', `arn%3Aaws%3Aiam%3A%3A${ID}%3Arole%2Fx`, 'arn%3Aaws%3Aiam%3A%3A…3333%3Arole%2Fx'],
  // Q3: dashed 4-4-4
  ['dashed', '1111-2222-3333', 'ending 3333'],
  ['dashed in a sentence', 'is 1111-2222-3333 ok?', 'is ending 3333 ok?'],
  ['dashed inside a name', 'logs-1111-2222-3333-prod', 'logs-…3333-prod'],
  ['dashed, letters touching', 'x1111-2222-3333y', 'x…3333y'],
  ['dashed after an encoded space', '%201111-2222-3333', '%20…3333'],
  // Q4: a date and time is hidden too
  ['date-like', `backup-${STAMP}`, 'backup-…1200'],
  // Several
  ['several forms', `${ID} and ${OTHER}, 1111-2222-3333`, 'ending 3333 and ending 6666, ending 3333'],
  ['adjacent, one separator', `${ID} ${OTHER}`, 'ending 3333 ending 6666'],
];

const KEPT: Array<[string, string]> = [
  ['11 digits', '11112222333'],
  ['13 digits (Q2)', `${ID}4`],
  ['13 digits, extra in front (Q2)', `9${ID}`],
  ['a millisecond time (Q2)', '1767139200000'],
  ['a 14-digit stamp (Q2)', `${STAMP}00`],
  ['a whole UUID whose last group is all digits', '11111111-2222-4333-8444-555555555555'],
  ['a UUID in a name and in upper case', 'org-AAAAAAAA-1111-4222-8333-444444444444/x'],
  ['a UUID with dashed 4-4-4 digits inside', 'aaaaaaaa-1111-2222-3333-bbbbbbbbbbbb'],
  ['a 16-digit dashed number (L1)', '1111-2222-3333-4444'],
  ['an ID with a year dashed on (L1, a written limit)', 'logs-1111-2222-3333-2026'],
  ['dashed groups of the wrong size', '111-2222-3333 1111-222-3333 1111-2222-333'],
  ['dashed with a digit touching', '91111-2222-3333 1111-2222-33334'],
  ['spaces and dots, ID unknown', '1111 2222 3333 and 1111.2222.3333'],
  ['other dashes', '1111\u20112222\u20113333'],
  ['amounts, dates, short numbers', '$1,111.22 on 2026-12-25T12:00:00.000Z, 42 instances over $100, 123,456,789,012'],
  ['an already shortened ID', 'ending 3333 and logs-…3333'],
];

describe('the shape rule, no known IDs', () => {
  it.each(HIDDEN)('hidden: %s', (_name, text, expected) => {
    expect(mask(text)).toBe(expected);
  });

  it.each(KEPT)('left byte for byte: %s', (_name, text) => {
    expect(mask(text)).toBe(text);
  });

  it.each([...AWS_RESOURCE_PREFIXES])('a whole %s- resource ID with 12 digits in a row is kept, and only a whole one', (prefix) => {
    const id = `${prefix}-${ID}abcde`;
    expect(mask(`is ${id} running, or my_${id}?`)).toBe(`is ${id} running, or my_${id}?`);
    expect(mask(`x${id}`)).toBe(`x${prefix}-…3333abcde`);
    expect(mask(`${id}f`)).toBe(`${prefix}-…3333abcdef`);
  });

  it('the resource ID forms are exactly the approved list', () => {
    expect([...AWS_RESOURCE_PREFIXES].sort()).toEqual(
      ['acl', 'ami', 'eipalloc', 'eni', 'fs', 'i', 'igw', 'lt', 'nat', 'pcx', 'r', 'rtb', 'sg', 'sgr', 'snap', 'subnet', 'tgw', 'vol', 'vpc', 'vpce']);
    expect(mask(`bucket-${ID}abcde`)).toBe('bucket-…3333abcde');
  });

  it('a token that only contains a UUID is not a UUID', () => {
    expect(mask(`x11111111-2222-4333-8444-${ID}`)).toBe('x11111111-2222-4333-8444-…3333');
    expect(mask(`11111111-2222-4333-8444-${ID}z`)).toBe('11111111-2222-4333-8444-…3333z');
  });

  it('an ARN account is hidden beside a UUID and a resource ID that stay', () => {
    const tail = `instance/i-${OTHER}abcde 11111111-2222-4333-8444-555555555555`;
    expect(mask(`arn:aws:ec2:us-east-1:${ID}:${tail}`)).toBe(`arn:aws:ec2:us-east-1:…3333:${tail}`);
    // An ID in the region field does not hide behind the account field.
    expect(mask(`arn:aws:x:${ID}:${OTHER}:y`)).not.toMatch(/\d{12}/);
  });
});

describe('empty, null and non-text values', () => {
  it('come back as they were: numbers are never touched', () => {
    const list = [ID];
    for (const value of ['', null, undefined, 111122223333, 0.111122223333, NaN, true, list]) expect(mask(value)).toBe(value);
    expect(list).toEqual([ID]);
    expect(accountIdMasker([ID])(111122223333)).toBe(111122223333);
  });
});

describe('known IDs', () => {
  const maskKnown = accountIdMasker([ID, OTHER]);

  it.each([
    '1111 2222 3333', '1111.2222.3333', '1111 - 2222  3333', '1111\u20112222\u20113333', '1111%202222%2D3333', '11112222 3333', '1111\\n2222\\t3333',
  ])('hidden in a form the shape rule leaves alone: %s', (form) => {
    expect(mask(form)).toBe(form);
    expect(maskKnown(`is ${form} mine`)).toBe('is ending 3333 mine');
  });

  it('found when it starts at a later group', () => {
    expect(maskKnown('9999 1111 2222 3333')).toBe('9999 ending 3333');
  });

  it('hidden also inside what looks like a UUID or a resource ID; another ID there stays', () => {
    expect(maskKnown(`11111111-2222-4333-8444-${ID} i-${ID}abcde`)).toBe('11111111-2222-4333-8444-…3333 i-…3333abcde');
    const unknown = '11111111-2222-4333-8444-555555555555';
    expect(maskKnown(unknown)).toBe(unknown);
  });

  it('a digit touching it still means a longer number (Q2)', () => {
    expect(maskKnown(`9${ID} ${ID}4`)).toBe(`9${ID} ${ID}4`);
  });

  it('the shape rule still applies to an ID that is not in the list', () => {
    expect(accountIdMasker([ID])(`logs-${OTHER}`)).toBe('logs-…6666');
  });

  it('the known IDs alone, then the shape alone, reads the same, and leaves nothing the outbound guard would still find', () => {
    const guard = knownAccountIdMasker([ID, OTHER]);
    const texts = [
      ...HIDDEN.map(([, text]) => text), ...KEPT.map(([, text]) => text),
      'bucket-1111--2222--3333-logs', '1111 -2222- 3333.', JSON.stringify({ note: `line\n${ID}` }),
    ];
    for (const text of texts) {
      expect(guard(maskKnown(text))).toBe(maskKnown(text));
      expect(maskKnown(text)).toBe(mask(guard(text)));
    }
  });

  it('a malformed known ID is refused, and the error does not name it', () => {
    for (const bad of ['1111-2222-3333', '11112222333', `${ID}4`, '', null as unknown as string]) {
      let message = '';
      try { accountIdMasker([ID, bad]); } catch (error) { message = String((error as Error).stack); }
      expect(message).toContain('A known AWS account ID is not 12 digits');
      expect(message).not.toMatch(/1111|2222|3333/);
    }
  });
});

describe('knownAccountIdMasker: a finished prompt, where amounts are already text', () => {
  const guard = knownAccountIdMasker([ID]);
  it('hides the known ID in every form, and no other 12 digits', () => {
    expect(guard(`logs-${ID}, 1111.2222.3333, i-${ID}abcde`)).toBe('logs-…3333, ending 3333, i-…3333abcde');
    const finished = JSON.stringify({ cost: 123456789012, rate: 0.123456789012, name: `logs-${OTHER}`, dashed: '4444-5555-6666' });
    expect(guard(finished)).toBe(finished);
    expect(guard(111122223333)).toBe(111122223333);
  });
  it('a malformed known ID is refused', () => {
    expect(() => knownAccountIdMasker(['11112222333'])).toThrow('A known AWS account ID is not 12 digits');
  });
});

describe('deterministic and idempotent', () => {
  it('masking twice gives the same text, with and without known IDs', () => {
    const texts = [
      ...HIDDEN.map(([, text]) => text), ...KEPT.map(([, text]) => text),
      // The digits left by one ID are the start of the next.
      `${ID}-4444-5555`, `${ID} 4444 5555 6666`, `%${ID}`, `${ID}-${OTHER}`,
    ];
    for (const m of [mask, accountIdMasker([ID, OTHER, ['3333', '4444', '5555'].join('')])]) {
      for (const text of texts) {
        const once = m(text);
        expect(m(once)).toBe(once);
        expect(m(text)).toBe(once);
      }
    }
    // Once would leave 3333-4444-5555, itself an ID by this rule.
    expect(mask(`${ID}-4444-5555`)).toBe('…ending 5555');
  });

  it('logs nothing', () => {
    const spies = (['log', 'warn', 'error', 'info', 'debug'] as const).map((method) => jest.spyOn(console, method).mockImplementation(() => undefined));
    accountIdMasker([ID])(`logs-${ID} 1111 2222 3333`);
    expect(spies.map((spy) => spy.mock.calls.length)).toEqual([0, 0, 0, 0, 0]);
    spies.forEach((spy) => spy.mockRestore());
  });
});

describe('a chain of known IDs, each ending in the digits the next starts with', () => {
  // One group inside a longer run, so each ID is found only once the one before it is hidden.
  const LOOP = ['1111', '2222', '1111'].join('');
  const m = accountIdMasker([LOOP, ID, OTHER, ['3333', '4444', '5555'].join('')]);

  it.each([
    [`${LOOP} 22221111 22221111 x`, 'ending ending ending 1111 x'],
    [`${LOOP}-22221111-22221111-x`, '………1111-x'],
    [`logs-${LOOP}.22221111/22221111`, 'logs-……1111/22221111'],
    [`${ID} 44445555 and ${ID}-4444-5555-6666`, 'ending ending 5555 and …3333-…6666'],
    // The one in the middle of a UUID breaks it: what is left of it is no exception any more.
    [`aaaaaaaa-1111-2222-3333-${OTHER}`, 'aaaaaaaa-…3333-…6666'],
    [`${LOOP} 22223333 4444`, 'ending ending 3333 4444'],
  ])('%s', (text, expected) => {
    expect(m(text)).toBe(expected);
    expect(m(expected)).toBe(expected);
  });

  it('gives every link of a long chain, and only the chain', () => {
    const tail = ' and 1111 2222 or 22221111 stay';
    expect(m(`${LOOP}${' 22221111'.repeat(400)}${tail}`)).toBe(`${'ending '.repeat(401)}1111${tail}`);
  });
});

describe('speed: 5,000 known IDs on 4,000 characters in under 50 ms, the slowest of 20 runs', () => {
  const LIMIT_MS = 50;
  const RUNS = 20;
  // 7000 0000 0000 + n: 5,000 different IDs, made here.
  const known = Array.from({ length: 5_000 }, (_, i) => String(700_000_000_000 + i * 7_919));
  const fill = (unit: string) => unit.repeat(Math.ceil(4_000 / unit.length)).slice(0, 4_000);

  const group = (i: number) => String(1_000 + ((i * 7) % 9_000));
  const idFrom = (i: number) => group(i) + group(i + 1) + group(i + 2);
  /** Each ends in the group the next starts with; and one at every group. */
  const linked = Array.from({ length: 5_000 }, (_, i) => (i < 4_500 ? idFrom(2 * i) : known[i]));
  const overlapping = Array.from({ length: 5_000 }, (_, i) => idFrom(i));
  const pair = [ID, ['3333', '4444', '1111'].join(''), ...known.slice(2)];
  const loop = [['1111', '2222', '1111'].join(''), ...known.slice(1)];
  /** An ID, then the rest of the chain two groups at a time: each link is blocked until the one before it is hidden. */
  const chain = (separator: string) =>
    (idFrom(0) + Array.from({ length: 500 }, (_, i) => separator + group(2 * i + 3) + group(2 * i + 4)).join('')).slice(0, 4_000);

  /**
   * The slowest run, in ms of work that blocks the process. That can't be more
   * than the time on the clock, nor than the CPU time of the whole process, so
   * the lower of the two is a safe upper limit. Not the clock alone: a busy
   * machine stops any run for 50 ms or more at random, one that only adds numbers
   * included. Not CPU time alone: it counts the engine's other threads too.
   */
  const slowest = (run: () => void) => Math.max(...Array.from({ length: RUNS }, () => {
    const [clock, cpu] = [performance.now(), process.cpuUsage()];
    run();
    const { user, system } = process.cpuUsage(cpu);
    return Math.min(performance.now() - clock, (user + system) / 1_000);
  }));

  it.each<[string, string[], string]>([
    ['ordinary text with known and unknown IDs', known, fill(`Why did logs-${known[4_999]} and ${ID} cost more than ${known[0].replace(/(\d{4})(?=\d)/g, '$1 ')}? `)],
    ['only digit groups', known, fill('7000 0000 1111 ')],
    ['backslashes', known, fill('1111\\\\\\\\\\\\')],
    ['separators', known, `1111${fill(' -.')}`],
    ['ARN starts', known, fill('arn:aws:')],
    ['digits', known, fill('1')],
    ['almost a UUID', known, fill('11111111-2222-4333-8444-')],
    ['a chain, spaces', linked, chain(' ')],
    ['a chain, dashes', linked, chain('-')],
    ['a chain, escaped separators', linked, chain('%20')],
    ['a chain, the known IDs in reverse', [...linked].reverse(), chain(' ')],
    ['a chain, a known ID at every group', overlapping, chain(' ')],
    ['two known IDs that chain', pair, ID + fill(' 44441111 22223333')],
    ['one known ID that chains into itself', loop, loop[0] + fill(' 22221111')],
    ['a chain after a long dashed name', loop, (fill('5555-').slice(0, 2_000) + loop[0] + fill('-22221111')).slice(0, 4_000)],
  ])('%s, building the list included', (_name, ids, text) => {
    expect(new Set(ids).size).toBe(5_000);
    expect(text.length).toBeGreaterThanOrEqual(3_900);
    expect(slowest(() => accountIdMasker(ids)(text))).toBeLessThan(LIMIT_MS);
  });

  it('and the known IDs are hidden', () => {
    const m = accountIdMasker(known);
    for (const id of known) expect(m(`${id.slice(0, 4)} ${id.slice(4, 8)} ${id.slice(8)}`)).toBe(`ending ${id.slice(8)}`);
  });
});
