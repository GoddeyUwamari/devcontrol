/**
 * A late database query that nobody handles must not stop the server (H1d,
 * release-blocking). Each case runs in a real Node process of its own, with the
 * real config/database.ts and a real connection: what Node does with an unhandled
 * rejection can only be seen there. The child is an HTTP server, so "keeps
 * running" means it still answers.
 */
import { spawnSync } from 'child_process';
import fs from 'fs';
import path from 'path';

const BACKEND_ROOT = path.join(__dirname, '..', '..', '..');
jest.setTimeout(60_000);

// Transpiles the backend's .ts sources on require, as local-stack-dotenv-flag.test.ts does.
const CHILD = `
const fs = require('fs');
const http = require('http');
const ts = require('typescript');
require.extensions['.ts'] = (module, file) => {
  const { outputText } = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
    fileName: file,
  });
  module._compile(outputText, file);
};
const [src, guard, scenario] = process.argv.slice(1);
const { pool } = require(src + '/config/database');
if (guard === 'guarded') require(src + '/services/late-query-guard').keepRunningAfterLateQueries();
const ORG = 'a0000000-0000-4000-8000-00000000000a';
async function lateWork() {
  const client = await pool.connect();
  await client.query("SELECT set_config('app.current_organization_id', $1, false)", [ORG]);
  client.release();
  await client.query("SELECT 'late statement'");
}
// Every public method of pg's client but query, which reports to its caller.
const methods = ['copyFrom', 'copyTo', 'pauseDrain', 'resumeDrain', 'release'];
for (let at = require('pg').Client.prototype; at !== Object.prototype; at = Object.getPrototypeOf(at)) {
  methods.push(...Object.getOwnPropertyNames(at).filter((name) => !/^(_.*|constructor|query)$/.test(name) && typeof at[name] === 'function'));
}
const lateCalls = {
  release: (a, i) => a.release(i ? new Error(ORG) : undefined),
  destroy: (a) => a.connection.stream.destroy(),
  listen: (a) => ['on', 'once', 'addListener', 'prependListener', 'prependOnceListener'].forEach((name) => a[name]('notice', () => console.log('heard B'))),
  every: (a) => methods.forEach((name) => a[name]('notice', () => console.log('heard B'))),
};
// A releases, B gets the same connection and holds it; then A releases or destroys late,
// twice, where a throw would be an uncaught exception. Afterwards B and the pool are as they were.
async function lateCall(late, from) {
  const pid = async (client) => (await client.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
  const a = await pool.connect();
  const first = await pid(a);
  a.release();
  const b = await pool.connect();
  const same = (await pid(b)) === first;
  await b.query("SELECT set_config('app.current_organization_id', $1, false)", [ORG]);
  const counts = () => [pool.totalCount, pool.idleCount, pool.waitingCount];
  const before = counts();
  const callback = () => {
    for (let i = 0; i < 2; i++) lateCalls[late](a, i);
  };
  if (from === 'timer') setTimeout(callback, 10);
  else {
    const emitter = new (require('events'))();
    emitter.on('done', callback);
    setTimeout(() => emitter.emit('done'), 10);
  }
  await new Promise((resolve) => setTimeout(resolve, 150));
  const after = counts();
  await b.query("DO $$ BEGIN RAISE NOTICE 'for B only'; END $$");
  const held = (await pid(b)) === first && (await b.query("SELECT current_setting('app.current_organization_id') AS tag")).rows[0].tag === ORG;
  b.release();
  await new Promise((resolve) => setTimeout(resolve, 100));
  const next = await pool.connect();
  const returned = (await pid(next)) === first;
  next.release();
  console.log('pool: ' + JSON.stringify({ same, before, after, held, returned }));
}
const scenarios = {
  releaseInTimer: () => { void lateCall('release', 'timer'); },
  releaseInEvent: () => { void lateCall('release', 'event'); },
  destroyInTimer: () => { void lateCall('destroy', 'timer'); },
  destroyInEvent: () => { void lateCall('destroy', 'event'); },
  listenInTimer: () => { void lateCall('listen', 'timer'); },
  listenInEvent: () => { void lateCall('listen', 'event'); },
  everyInTimer: () => { void lateCall('every', 'timer'); },
  everyInEvent: () => { void lateCall('every', 'event'); },
  late: () => { void lateWork(); },
  lateTwice: () => { void lateWork(); void lateWork(); },
  handled: () => { lateWork().catch((error) => console.log('caller got ' + error.code)); },
  secondRelease: () => { void (async () => { const c = await pool.connect(); c.release(); c.release(); })(); },
  other: () => { void Promise.reject(new Error('unrelated failure')); },
  otherAfterLate: () => { void lateWork().catch(() => { void Promise.reject(new Error('unrelated failure')); }); void lateWork(); },
  wrapped: () => { void lateWork().catch((error) => { throw new Error('unrelated failure', { cause: error }); }); },
  notAnError: () => { void Promise.reject('unrelated text'); },
  thrown: () => { setTimeout(() => { throw new Error('unrelated failure'); }); },
  databaseError: () => { void (async () => { const c = await pool.connect(); try { await c.query('SELECT 1/0'); } finally { c.release(); } })(); },
  sameCode: () => { void Promise.reject(Object.assign(new Error('unrelated failure'), { code: 'CONNECTION_RELEASED' })); },
};
scenarios.callbackRethrow = () => { void (async () => {
  const c = await pool.connect();
  c.release();
  c.query("SELECT 'late statement'", (error) => { if (error) throw error; });
})(); };
const server = http.createServer(async (req, res) => {
  res.end(String((await pool.query('SELECT 41 + 1 AS answer')).rows[0].answer));
});
server.listen(0, '127.0.0.1', () => {
  scenarios[scenario]();
  setTimeout(async () => {
    const answer = await (await fetch('http://127.0.0.1:' + server.address().port)).text();
    console.log('still serving: ' + answer);
    process.exit(0);
  }, 700);
});
`;

function run(guard: 'guarded' | 'unguarded', scenario: string) {
  const { PATH, DB_HOST, DB_PORT, DB_NAME, DB_USER, DB_PASSWORD } = process.env;
  const result = spawnSync(process.execPath, ['-e', CHILD, path.join(BACKEND_ROOT, 'src'), guard, scenario], {
    cwd: BACKEND_ROOT,
    env: { PATH, DB_HOST, DB_PORT, DB_NAME, DB_USER, DB_PASSWORD },
    encoding: 'utf8',
    timeout: 30_000,
  });
  const lines = result.stderr.split('\n').filter((line) => line.startsWith('[ErrorReference]'));
  return { status: result.status, stdout: result.stdout, stderr: result.stderr, lines };
}

const LINE = /^\[ErrorReference\] reference=DC-[A-Z]{12} surface=database\.released_connection code=internal time=\S+ route=none org=withheld detail=ConnectionReleasedError \(code=CONNECTION_RELEASED\) at .*lateWork/;

describe('a late query nobody handles', () => {
  it('is logged once with a reference, and the server keeps answering', () => {
    const { status, stdout, stderr, lines } = run('guarded', 'late');
    expect(stdout).toContain('still serving: 42');
    expect(status).toBe(0);
    expect(lines).toEqual([expect.stringMatching(LINE)]);
    // The one line is all there is: no raw text, no workspace, no SQL.
    expect(stderr.trim()).toBe(lines[0]);
    for (const secret of ['a0000000', 'late statement', 'set_config', 'nothing was sent']) expect(stderr).not.toContain(secret);
  });

  it('control: without the guard, the same late query ends the process', () => {
    const { status, stdout } = run('unguarded', 'late');
    expect(status).toBe(1);
    expect(stdout).not.toContain('still serving');
  });

  it('two of them: two lines, two references', () => {
    const { status, stdout, lines } = run('guarded', 'lateTwice');
    expect([status, stdout]).toEqual([0, expect.stringContaining('still serving: 42')]);
    expect(new Set(lines.map((line) => line.split(' ')[1])).size).toBe(2);
    expect(lines).toHaveLength(2);
  });

  it('a second release() in work nobody awaits does nothing, and is logged', () => {
    const { status, stdout, lines } = run('guarded', 'secondRelease');
    expect([status, stdout, lines.length]).toEqual([0, expect.stringContaining('still serving: 42'), 1]);
  });

  it('a caller that handles it gets the rejection, and the log has the same one line', () => {
    const { status, stdout, lines } = run('guarded', 'handled');
    expect(status).toBe(0);
    expect(stdout).toContain('caller got CONNECTION_RELEASED');
    expect(lines).toHaveLength(1);
  });
});

describe('a late release(), destroy, listener or any other call but query, where a throw would end the process (founder rulings 2026-12-30)', () => {
  it.each(['releaseInTimer', 'releaseInEvent', 'destroyInTimer', 'destroyInEvent', 'listenInTimer', 'listenInEvent', 'everyInTimer', 'everyInEvent'])(
    '%s: logged once, the server keeps answering, and the pool and the connection\'s next user are untouched', (scenario) => {
      const { status, stdout, stderr, lines } = run('guarded', scenario);
      expect(stdout).toContain('still serving: 42');
      expect(status).toBe(0);
      expect(stdout).toContain('pool: {"same":true,"before":[1,0,0],"after":[1,0,0],"held":true,"returned":true}');
      expect(stdout).not.toContain('heard B');
      expect(lines).toEqual([expect.stringMatching(/^\[ErrorReference\] reference=DC-[A-Z]{12} surface=database\.released_connection code=internal time=\S+ route=none org=withheld detail=ConnectionReleasedError \(code=CONNECTION_RELEASED\) at /)]);
      // The one line is all there is: no raw text, no workspace.
      expect(stderr.trim()).toBe(lines[0]);
      for (const secret of ['a0000000', 'nothing was sent']) expect(stderr).not.toContain(secret);
    });
});

describe('every other unhandled error ends the process exactly as without the guard', () => {
  it.each([
    ['other', 'unrelated'], ['otherAfterLate', 'unrelated'], ['wrapped', 'unrelated'], ['notAnError', 'unrelated'], ['thrown', 'unrelated'],
    // Review M2: a query PostgreSQL itself refused, and the late error's code on an error of another class.
    ['databaseError', 'division by zero'], ['sameCode', 'unrelated'],
  ])('%s', (scenario, text) => {
    const [guarded, unguarded] = (['guarded', 'unguarded'] as const).map((guard) => run(guard, scenario));
    expect(guarded.status).toBe(1);
    expect(guarded.stdout).not.toContain('still serving');
    expect(guarded.stderr).toContain(text);
    // Same exit and the same report from Node (otherAfterLate: without the guard, the late query ends it first).
    const report = ({ stderr }: { stderr: string }) => stderr.replace(/^\[ErrorReference\].*$/gm, '').replace(/^\s+at .*$/gm, '').trim();
    if (scenario !== 'otherAfterLate') expect(report(guarded)).toBe(report(unguarded));
    expect(unguarded.status).toBe(1);
  });
});

it('a query callback that throws the late error again ends the process: known and accepted (founder ruling on review L2)', () => {
  const { status, stdout, stderr, lines } = run('guarded', 'callbackRethrow');
  expect(status).toBe(1);
  expect(stdout).not.toContain('still serving');
  expect(lines).toHaveLength(1); // the late query itself was refused and logged
  expect(stderr).toContain('ConnectionReleasedError: Database connection used after it was released; nothing was sent');
});

it('server.ts installs the guard before it does anything else at start-up', () => {
  const server = fs.readFileSync(path.join(BACKEND_ROOT, 'src', 'server.ts'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  expect(server.match(/^keepRunningAfterLateQueries\(\);$/gm)).toHaveLength(1);
  expect(server.indexOf('\nkeepRunningAfterLateQueries();')).toBeLessThan(server.indexOf('\nvalidateEnv();'));
});
