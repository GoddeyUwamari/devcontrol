/** What the [ErrorReference] log line may hold of AWS's message, and which request it names (PR-P2 review, item 3 and L9). */
import express from 'express';
import { AddressInfo } from 'net';
import { redactAwsMessage } from '../aws-message-redaction';
import { requestLogContext } from '../request-log-context';
import { errorResponse, reportError } from '../../services/error-reference';

const ACCOUNT = '111122223333';
// Assembled here, so no line of this file looks like a real credential.
const KEY_ID = ['AKIA', 'IOSFODNN7', 'EXAMPLE'].join('');
const SECRET_KEY = ['wJalrXUtnFEMI', 'K7MDENG', 'bPxRfiCYEXAMPLEKEY'].join('/');

it.each([
  [`User: arn:aws:sts::${ACCOUNT}:assumed-role/DevControlRole/s is not authorized to perform: ec2:StopInstances on resource: arn:aws:ec2:us-east-1:${ACCOUNT}:instance/i-0abc`,
    'User: [arn:sts:assumed-role] is not authorized to perform: ec2:StopInstances on resource: [arn:ec2:instance]'],
  [`Account ${ACCOUNT} is not subscribed to AWS Security Hub`, 'Account …3333 is not subscribed to AWS Security Hub'],
  ['Account 1111-2222-3333 is closed', 'Account …3333 is closed'],
  ['no access to arn:aws:s3:::acme-payroll/2026.csv', 'no access to [arn:s3]'],
  [`arn:aws-us-gov:iam::${ACCOUNT}:role/x and arn:aws:sns:us-east-1:${ACCOUNT}:acme-topic`, '[arn:iam:role] and [arn:sns]'],
  ['Rate exceeded', 'Rate exceeded'],
])('%s', (message, expected) => expect(redactAwsMessage(message)).toBe(expected));

it.each([
  ['a key ID', `The key ${KEY_ID} does not exist`, KEY_ID],
  ['a secret key', `signed with ${SECRET_KEY}`, SECRET_KEY],
  ['a named secret', 'password=hunter2 rejected', 'hunter2'],
  ['a quoted token', '{"SessionToken": "short-tok"}', 'short-tok'],
  ['an authorization header', `Authorization: AWS4-HMAC-SHA256 Credential=${KEY_ID}/20261228/us-east-1, Signature=abc123`, 'abc123'],
  ['a bearer token', 'sent Bearer abc.def', 'abc.def'],
  ['an External ID', 'ExternalId: placeholder-ext', 'placeholder-ext'],
  ['an XML token', '<SecurityToken>short-tok</SecurityToken>', 'short-tok'],
  ['an encoded authorization message', `Encoded authorization failure message: ${'aB3_-x'.repeat(40)}`, 'aB3_-x'],
  ['a URL password', 'postgres://admin:hunter2@db.example.test/x', 'hunter2'],
  ['an email', 'root is ops@example.test', 'ops@'],
  ['an ID in a longer run of digits', `at 99${ACCOUNT}`, ACCOUNT],
])('%s is not in it', (_label, message, secret) => {
  expect(redactAwsMessage(message)).not.toContain(secret);
});

it('is one line, bounded, and an ID on the cut is never left in part', () => {
  const text = redactAwsMessage(`first\r\n[ErrorReference] forged\u2028next ${`${ACCOUNT} `.repeat(400)}`);
  expect(text).not.toMatch(/[\r\n\u2028]/);
  expect(text.length).toBeLessThanOrEqual(501);
  expect(text).not.toMatch(/\d{5}/);
});

it('the line names the declared route, the workspace and the time; the answer has none of the message', async () => {
  const lines: string[] = [];
  jest.spyOn(console, 'error').mockImplementation((line) => { lines.push(String(line)); });
  const app = express();
  app.use(requestLogContext);
  const router = express.Router();
  router.post('/:id/run', async (req, res) => {
    req.organizationId = 'org-1';
    await new Promise((resolve) => setImmediate(resolve));
    const error = Object.assign(new Error(`User: arn:aws:iam::${ACCOUNT}:user/x is not authorized to perform: ec2:StopInstances`), { name: 'AccessDenied', $metadata: { httpStatusCode: 403 } });
    res.status(500).json(errorResponse(reportError('s', error)));
  });
  app.use('/api/things', router);
  const server = app.listen(0);
  try {
    const answer = await (await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/things/row-77/run`, { method: 'POST' })).text();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/ time=\d{4}-\d\d-\d\dT[\d:.]+Z route=POST \/api\/things\/:id\/run org=org-1 detail=AccessDenied \(http=403\) awsCode=AccessDenied message="User: \[arn:iam:user\] is not authorized to perform: ec2:StopInstances"$/);
    expect(answer).not.toMatch(/arn|not authorized|StopInstances|AccessDenied/);
  } finally {
    jest.restoreAllMocks();
    await new Promise((resolve) => server.close(resolve));
  }
});
