/** Old and new remediation execution logs as they are read (PR-P2; founder decision D3, safeguard 3). */
import { executionLogForReading } from '../remediation-log';
import { reportError, storedError } from '../error-reference';
import { publicErrorMessage } from '../../config/public-error-messages';
import { FIXED_LOG_REFUSALS } from '../remediation.service';

const ACCOUNT = '111122223333';
const USER = '550e8400-e29b-41d4-a716-446655440000';
const at = (second: number, text: string) => `[2026-11-02T10:00:0${second}.123Z] ${text}`;
const HIDDEN = /^Some details were hidden for security\. Reference: (DC-[B-Z]{12})\.$/;
const read = (log: string) => executionLogForReading(log, 'wf-1').split('\n');

let lines: string[];
beforeEach(() => {
  lines = [];
  jest.spyOn(console, 'error').mockImplementation((...args) => { lines.push(args.map(String).join(' ')); });
});
afterEach(() => jest.restoreAllMocks());

const KNOWN = [
  `Execution started by ${USER}`, 'AWS credentials obtained via STS AssumeRole',
  'Creating pre-stop snapshot of root volume vol-0123456789abcdef0...', 'Snapshot created: snap-0123456789abcdef0 (rollback available)',
  'StopInstances command issued for i-0123456789abcdef0', 'Execution completed successfully', `Rollback initiated by ${USER}`,
  'Instance i-0123456789abcdef0 start command issued', 'Stopping i-0123456789abcdef0 before resize...', 'Changing instance type to t3.micro...',
  'Starting i-0123456789abcdef0 with new instance type...', 'Instance i-0123456789abcdef0 restarted as t3.micro',
  'Deleting snapshot snap-0123456789abcdef0...', 'Snapshot snap-0123456789abcdef0 deleted successfully',
  'Creating pre-deletion snapshot of vol-0123456789abcdef0...', 'Rollback snapshot created: snap-0123456789abcdef0', 'Deleting volume vol-0123456789abcdef0...',
  'Volume vol-0123456789abcdef0 deleted successfully', 'Applying lifecycle policy to bucket my-bucket.logs...',
  'Lifecycle policy applied: Glacier transition at 90 days, expiration at 365 days', 'Modifying RDS instance prod-db to db.t3.medium...',
  'RDS modification queued for prod-db → db.t3.medium (applies at next maintenance window)', 'Releasing Elastic IP allocation eipalloc-0123456789abcdef0...',
  'Elastic IP eipalloc-0123456789abcdef0 released successfully',
  ...[...FIXED_LOG_REFUSALS].map((text) => `ERROR: ${text}`), ...[...FIXED_LOG_REFUSALS].map((text) => `Not executed: ${text}`),
];

it('a log of DevControl lines only is shown as stored, with no notice', () => {
  const log = ['[Starting execution...]', ...KNOWN.map((text) => at(1, text))].join('\n');
  expect(executionLogForReading(log, 'wf-1')).toBe(log);
  expect(lines).toEqual([]);
});

describe('an AWS error in an old log', () => {
  const multiline = [
    `ERROR: User: arn:aws:sts::${ACCOUNT}:assumed-role/DevControlRole/s is not authorized to perform: ec2:StopInstances`,
    `  on resource: arn:aws:ec2:us-east-1:${ACCOUNT}:instance/i-0123456789abcdef0`,
    '',
    'Encoded authorization failure message: AAAA-secret-BBBB',
    `[account ${ACCOUNT}] explicit deny`,
  ].join('\n');

  it.each([['\n'], ['\r\n'], ['\r'], ['\u2028']])('every line of it goes, with %j between lines', (newline) => {
    const shown = read([at(1, `Execution started by ${USER}`), at(2, multiline.split('\n').join(newline)), at(3, 'Execution completed successfully')].join('\n'));
    expect(shown).toEqual([at(1, `Execution started by ${USER}`), at(3, 'Execution completed successfully'), expect.stringMatching(HIDDEN)]);
    expect(shown.join('\n')).not.toMatch(new RegExp(`${ACCOUNT}|authoriz|secret|deny`));
  });

  it.each(['ERROR: ', 'Rollback ERROR: ', 'Warning: could not create rollback snapshot: ', 'Snapshot creation failed: ', 'Warning: snapshot creation failed: '])('after "%s"', (prefix) => {
    expect(read(at(1, `${prefix}denied for ${ACCOUNT}`))).toEqual([expect.stringMatching(HIDDEN)]);
  });

  it('a known line with anything added to it is not a known line', () => {
    for (const text of [`Execution completed successfully ${ACCOUNT}`, `x Execution completed successfully`, `Execution started by ${ACCOUNT}`, `Deleting volume vol-0123456789abcdef0 in ${ACCOUNT}...`, `ERROR: ${[...FIXED_LOG_REFUSALS][0]} ${ACCOUNT}`]) {
      expect(read(at(1, text))).toEqual([expect.stringMatching(HIDDEN)]);
    }
    expect(read('Execution completed successfully')).toEqual([expect.stringMatching(HIDDEN)]); // no time: not a line DevControl wrote
  });

  it('the reference is in the log line that names the workflow, and the same on every read', () => {
    const reference = HIDDEN.exec(read(at(1, multiline)).at(-1)!)![1];
    expect(lines).toEqual([expect.stringMatching(new RegExp(`^\\[ErrorReference\\] reference=${reference} surface=remediation\\.execution_log code=unspecified time=\\S+ route=none row=wf-1 lines=4 detail=stored lines withheld$`))]);
    expect(HIDDEN.exec(read(at(1, multiline)).at(-1)!)![1]).toBe(reference);
  });
});

it.each(['ERROR', 'Rollback ERROR', 'Warning: could not create rollback snapshot', 'Snapshot creation failed'])('a new "%s" line reads as its fixed text and reference', (what) => {
  const failure = reportError('s', Object.assign(new Error('x'), { name: 'AccessDenied' }));
  expect(read(at(1, `${what} [${storedError(failure)}]`))).toEqual([at(1, `${what}: ${publicErrorMessage('access_denied')} Reference: ${failure.reference}.`)]);
});
