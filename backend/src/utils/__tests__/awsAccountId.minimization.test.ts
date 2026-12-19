/**
 * Account ID minimisation (MA-D13): the last-four helpers and
 * hideAwsAccountIds(), what every AI call site passes its inputs through.
 * Plus the funnel producers' source: no event carries a full account ID.
 */
import fs from 'fs';
import path from 'path';
import { awsAccountEnding, awsAccountLast4, hideAwsAccountIds } from '../awsAccountId';

const ID = '111122223333';
const OTHER = '444455556666';
/** A 12-digit YYYYMMDDHHMM stamp, as backups are often named. Joined here: the literals guard allows no such run in source. */
const STAMP = ['20261219', '1200'].join('');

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
      'arn:aws:iam::ending 3333:user/someone',
      'arn:aws-us-gov:sns:us-gov-west-1:ending 6666:topic',
      'two: arn:aws:iam::ending 3333:root, arn:aws:iam::ending 6666:root',
      'arn:aws:s3:::plain-bucket',
    ]);
  });

  it('every other mention of the connected ID is hidden, whatever the order', () => {
    expect(hideAwsAccountIds({ text: `cdk-assets-${ID}-us-east-1, ${ID}.dkr.ecr and ${ID}`, scope: { connectedAccountId: ID } }))
      .toEqual({ text: 'cdk-assets-ending 3333-us-east-1, ending 3333.dkr.ecr and ending 3333', scope: { connectedAccountId: 'ending 3333' } });
  });

  it('other digit runs are left alone: timestamps, longer numbers, numbers', () => {
    const input = { connectedAccountId: null, name: `backup-${STAMP}`, longer: `9${ID}`, bytes: 111122223333, flag: true };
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
