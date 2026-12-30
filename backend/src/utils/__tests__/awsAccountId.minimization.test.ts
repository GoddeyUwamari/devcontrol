/**
 * Account ID minimisation (MA-D13): the last-four helpers and
 * hideAwsAccountIds(), what every AI call site passes its inputs through.
 * Plus the funnel producers' source: no event carries a full account ID.
 */
import fs from 'fs';
import path from 'path';
import { awsAccountEnding, awsAccountLast4, cutAccountIdRemover, hideAwsAccountIds } from '../awsAccountId';
import { knownAccountIdMasker } from '../unlisted-account-ids';

const ID = '111122223333';
const OTHER = '444455556666';
/** A 12-digit YYYYMMDDHHMM stamp, as backups are often named. Joined here: the literals guard allows no such run in source. */
const STAMP = ['20261219', '1200'].join('');

/** What the outbound guard does with the IDs it read, and its check that none is left. */
const maskAccountIds = (text: string, ids: string[]) => knownAccountIdMasker(ids)(text);
const mentionsAccountId = (text: string, ids: string[]) => maskAccountIds(text, ids) !== text;

describe('awsAccountLast4 / awsAccountEnding', () => {
  it('a 12-digit account ID gives its last four digits', () => {
    expect(awsAccountLast4(ID)).toBe('3333');
    expect(awsAccountEnding(ID)).toBe('ending 3333');
    expect(awsAccountEnding(` ${OTHER} `)).toBe('ending 6666');
  });

  it('a malformed or missing ID gives no suffix, never a guessed one', () => {
    for (const value of ['', '   ', '3333', '11112222333', '1111222233334', '1111-2222-3333', '11112222333x', 'unknown', null, undefined, 111122223333, {}]) {
      expect(awsAccountLast4(value)).toBeNull();
      expect(awsAccountEnding(value)).toBeNull();
    }
  });
});

describe('hideAwsAccountIds', () => {
  it('the account fields become "ending 1234", and null when malformed or missing', () => {
    expect(hideAwsAccountIds({ connectedAccountId: ID, nested: [{ accountId: OTHER }] }))
      .toEqual({ connectedAccountId: 'ending 3333', nested: [{ accountId: 'ending 6666' }] });
    expect(hideAwsAccountIds({ connectedAccountId: '11112222333', accountId: null })).toEqual({ connectedAccountId: null, accountId: null });
  });

  it('the account of an ARN is hidden whichever account and partition it names, with no account field present', () => {
    expect(hideAwsAccountIds([
      `arn:aws:iam::${ID}:user/someone`,
      `arn:aws-us-gov:sns:us-gov-west-1:${OTHER}:topic`,
      `two: arn:aws:iam::${ID}:root, arn:aws:iam::${OTHER}:root`,
      'arn:aws:s3:::plain-bucket',
    ])).toEqual([
      'arn:aws:iam::…3333:user/someone',
      'arn:aws-us-gov:sns:us-gov-west-1:…6666:topic',
      'two: arn:aws:iam::…3333:root, arn:aws:iam::…6666:root',
      'arn:aws:s3:::plain-bucket',
    ]);
  });

  it('every other mention of the connected ID is hidden, whatever the order', () => {
    expect(hideAwsAccountIds({ text: `cdk-assets-${ID}-us-east-1, ${ID}.dkr.ecr and ${ID}`, scope: { connectedAccountId: ID } }))
      .toEqual({ text: 'cdk-assets-…3333-us-east-1, …3333.dkr.ecr and ending 3333', scope: { connectedAccountId: 'ending 3333' } });
  });

  it('RD-2: any 12 digits in a text value are hidden, known or not, a date and time too (Q4)', () => {
    expect(hideAwsAccountIds({ name: `logs-${OTHER}`, asked: 'is 4444-5555-6666 mine', backup: `backup-${STAMP}`, list: [`prod${OTHER}`] }))
      .toEqual({ name: 'logs-…6666', asked: 'is ending 6666 mine', backup: 'backup-…1200', list: ['prod…6666'] });
    expect(hideAwsAccountIds(`logs-${OTHER}`)).toBe('logs-…6666');
  });

  it('longer digit runs, whole resource IDs and UUIDs, a year dashed on (L1), and every number are left alone', () => {
    const input = {
      connectedAccountId: null, longer: `9${ID}`, instance: `i-${ID}abcde`, uuid: `11111111-2222-4333-8444-${ID}`, dated: 'logs-1111-2222-3333-2026',
      bytes: 111122223333, cost: 0.111122223333, flag: true, costs: [123456789012, { amount: 111122223333 }],
    };
    expect(hideAwsAccountIds(input)).toEqual(input);
    expect(hideAwsAccountIds({ connectedAccountId: ID, longer: `${ID}4` })).toEqual({ connectedAccountId: 'ending 3333', longer: `${ID}4` });
  });

  it('the input is never changed, and dates pass through', () => {
    const at = new Date('2026-12-04T00:00:00Z');
    const input = { connectedAccountId: ID, at, items: [{ text: `arn:aws:iam::${ID}:root` }] };
    const before = JSON.stringify(input);
    expect(hideAwsAccountIds(input).at).toBe(at);
    expect(JSON.stringify(input)).toBe(before);
  });
});

describe('maskAccountIds: "…3333" inside an ARN or a name, "ending 3333" on its own', () => {
  it.each([
    [`Is ${ID} scanned?`, 'Is ending 3333 scanned?'],
    [`It is ${ID}.`, 'It is ending 3333.'],
    [`(${ID}), "${ID}"`, '(ending 3333), "ending 3333"'],
    [`Account:${ID}`, 'Account:ending 3333'],
    ['1111-2222-3333 and 1111 2222 3333', 'ending 3333 and ending 3333'],
    ['1111\u20112222\u20113333', 'ending 3333'],
    ['1111%202222%203333', 'ending 3333'],
    // Any run of spaces, dashes and dots between the groups (review L1).
    ['is 1111 - 2222 - 3333 mine', 'is ending 3333 mine'],
    ['1111  2222  3333', 'ending 3333'],
    ['1111--2222---3333', 'ending 3333'],
    ['1111 -2222- 3333', 'ending 3333'],
    ['1111 - 2222  3333', 'ending 3333'],
    ['11112222 - 3333', 'ending 3333'],
    ['1111.2222.3333.', 'ending 3333.'],
    ['1111 . 2222 .- 3333', 'ending 3333'],
    ['1111 \u2013 2222 \u2014 3333', 'ending 3333'],
    ['1111\u00a0\u00a02222\t\n3333', 'ending 3333'],
    ['1111%20%2D%202222%2E3333', 'ending 3333'],
    [JSON.stringify('1111\n\n2222\t3333'), '"ending 3333"'],
    // JSON-escaped twice, and three times (review N3).
    [JSON.stringify(JSON.stringify('1111\n2222\r\n\t3333')), JSON.stringify('"ending 3333"')],
    [JSON.stringify(JSON.stringify(JSON.stringify('is 1111\n2222\t3333'))), JSON.stringify(JSON.stringify('"is ending 3333"'))],
    ['bucket-1111--2222--3333-logs', 'bucket-…3333-logs'],
    [`arn:aws:ec2:us-east-1:${ID}:instance/i-0abc`, 'arn:aws:ec2:us-east-1:…3333:instance/i-0abc'],
    [`arn%3Aaws%3Aiam%3A%3A${ID}%3Arole%2Fx`, 'arn%3Aaws%3Aiam%3A%3A…3333%3Arole%2Fx'],
    [`cdk-assets-${ID}-us-east-1`, 'cdk-assets-…3333-us-east-1'],
    [`logs-${ID}`, 'logs-…3333'],
    [`https://sqs.us-east-1.amazonaws.com/${ID}/queue`, 'https://sqs.us-east-1.amazonaws.com/…3333/queue'],
    [`id=%20${ID}`, 'id=%20…3333'],
    [JSON.stringify({ note: `line\n${ID}`, accountId: ID }), '{"note":"line\\nending 3333","accountId":"ending 3333"}'],
    [`\\u0020${ID}`, '\\u0020ending 3333'],
  ])('%s', (text, expected) => {
    expect(mentionsAccountId(text, [ID])).toBe(true);
    expect(maskAccountIds(text, [ID])).toBe(expected);
    expect(mentionsAccountId(expected, [ID])).toBe(false);
  });

  it('several IDs in one text; with no IDs nothing changes', () => {
    expect(maskAccountIds(`${ID} and ${OTHER}`, [ID, OTHER])).toBe('ending 3333 and ending 6666');
    expect(maskAccountIds(`${ID}`, [])).toBe(ID);
    expect(mentionsAccountId(ID, [])).toBe(false);
  });

  it.each([
    `backup-${STAMP}`, `9${ID}`, `${ID}4`, '1766102400000', '$1,111.22 on 2222-33-33', 'i-0123456789abcdef0', OTHER,
    '1111-2222-3334', '1111,2222,3333', '1111 - 2222 - 3334', '1111  2222  33334', '91111 - 2222 - 3333', '1111 - 2222', '4444 - 5555 - 6666',
    '1111 to 2222 to 3333', '1111.22 - 2222.33 - 3333.44', '10.111.122.223', '1111\\\\n2222\\\\n3334', '4444\\\\n5555\\\\n6666', '1111\\\\2222\\\\3333', '1111\\\\x2222\\\\x3333', '2026-12-25  12:00 - 13:00', '  --  ..  ', '3333', '42 instances, 99.95%', '2026-12-25T00:00:00.000Z',
  ])('left byte for byte: %s', (text) => {
    expect(maskAccountIds(text, [ID])).toBe(text);
  });
});

describe('cutAccountIdRemover: what a length limit left of a known ID', () => {
  const remove = cutAccountIdRemover([ID, OTHER]);
  it.each([
    ['logs-11112…', 'logs-…'], ['logs-11112222333…', 'logs-…'], ['is 1111-2222-33…', 'is …'], ['1111 2222 3…', '…'], ['9999 1111 2222 3…', '9999 …'],
    [`a-${ID.slice(0, 8)}… b-${OTHER.slice(0, 6)}…`, 'a-… b-…'],
  ])('%s', (text, expected) => { expect(remove(text)).toBe(expected); });
  it.each(['logs-1111…', 'logs-11113…', 'logs-911112222…', 'logs-11112222', `${ID}…`, '…'])('left alone: %s', (text) => {
    expect(remove(text)).toBe(text);
  });
  it('no IDs: nothing changes', () => { expect(cutAccountIdRemover([])('logs-11112222…')).toBe('logs-11112222…'); });
});

describe('long text is masked in linear time', () => {
  // 100 KB each. Linear takes a few ms; a quadratic pattern takes far longer than the limit.
  const fill = (unit: string) => unit.repeat(Math.ceil(100_000 / unit.length));
  it.each([
    ['backslashes', `1111${fill('\\')}`],
    ['backslashes after two groups', `1111${fill('\\')}n2222${fill('\\')}`],
    ['escaped line breaks', `1111${fill('\\\\n')}2222${fill('\\\\t')}`],
    ['spaces, dashes and dots', `1111${fill(' -.')}2222${fill(' -.')}`],
    ['first groups over and over', fill('1111\\\\n2222\\\\n')],
    ['digits', fill('1')],
  ])('%s', (_name, text) => {
    const start = performance.now();
    expect(maskAccountIds(text, [ID])).toBe(text);
    expect(mentionsAccountId(text, [ID])).toBe(false);
    expect(performance.now() - start).toBeLessThan(1_000);
    expect(maskAccountIds(`${text} ${ID}`, [ID]).endsWith(`3333`)).toBe(true);
  });
});

describe('funnel event producers', () => {
  const SRC = path.join(__dirname, '..', '..');

  function sources(dir: string): string[] {
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) return entry.name === '__tests__' ? [] : sources(full);
      return entry.name.endsWith('.ts') ? [full] : [];
    });
  }

  /** The text of every trackFunnelEvent(...) / trackFunnelEventOnce(...) call, to its closing bracket. */
  function producerCalls(): string[] {
    return sources(SRC).filter((file) => !file.endsWith('analyticsEvents.ts')).flatMap((file) => {
      const text = fs.readFileSync(file, 'utf8');
      return [...text.matchAll(/await trackFunnelEvent(?:Once)?\(/g)].map((match) => {
        const start = match.index! + match[0].length;
        let depth = 1;
        let end = start;
        while (depth > 0 && end < text.length) {
          if (text[end] === '(') depth += 1;
          if (text[end] === ')') depth -= 1;
          end += 1;
        }
        return text.slice(start, end - 1);
      });
    });
  }

  it('none passes an account ID or an ARN; the connection event passes only accountLast4', () => {
    const calls = producerCalls();
    expect(calls.length).toBeGreaterThanOrEqual(11);
    const connected = calls.filter((call) => call.includes("'aws_connection_completed'"));
    expect(connected).toHaveLength(1);
    expect(connected[0]).toContain('accountLast4: last4');
    for (const call of calls) expect(call).not.toMatch(/account_?id|awsAccount|arn\b/i);
  });
});
