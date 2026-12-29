/**
 * The deploy check: passes only for the running process's own report of this
 * release in production mode, and never prints anything it read.
 */
import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import ts from 'typescript';
import { runtimeState, writeRuntimeState, RUNTIME_STATE_FILE } from '../../config/runtime-state';
import { judge, parsePid, verify, type Probe } from '../verify-production-mode';

const SHA = 'ab12'.repeat(10);
const OTHER_SHA = 'cd34'.repeat(10);
const report = (over: Record<string, unknown> = {}) => JSON.stringify({ pid: 41, release_sha: SHA, node_env: 'production', ...over });

describe('runtimeState', () => {
  it.each([[undefined], ['development'], ['test'], [''], ['Production'], ['production '], ['s3cret-value']])('NODE_ENV %p is reported as not-production, never as itself', (value) => {
    const state = runtimeState(SHA, { NODE_ENV: value, JWT_SECRET: 's3cret-value' });
    expect(state).toEqual({ pid: process.pid, release_sha: SHA, node_env: 'not-production' });
  });

  it('writes exactly three fields, readable by the owner only', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'runtime-state-'));
    writeRuntimeState(dir, runtimeState(SHA, { NODE_ENV: 'production', JWT_SECRET: 's3cret-value' }));
    const file = path.join(dir, RUNTIME_STATE_FILE);
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ pid: process.pid, release_sha: SHA, node_env: 'production' });
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(fs.readdirSync(dir)).toEqual([RUNTIME_STATE_FILE]);
  });

  it('a folder that cannot be written does not stop the API', () => {
    const log = jest.spyOn(console, 'error').mockImplementation(() => {});
    expect(() => writeRuntimeState('/nonexistent-folder', runtimeState(SHA))).not.toThrow();
    expect(log).toHaveBeenCalledWith('[RuntimeState] Could not write runtime-state.json: ENOENT');
    log.mockRestore();
  });
});

it.each([
  ['41\n', 41], ['>>>> In-memory PM2 is out-of-date\n41\n', 41], ['0\n', null], ['', null], ['41\n42\n', null], ['name 41\n', null],
])('parsePid(%j) is %p', (output, pid) => {
  expect(parsePid(output)).toBe(pid);
});

it.each<[string, number | null, string | null, string]>([
  ['the running process in production mode', 41, report(), 'ok'],
  ['not in production mode', 41, report({ node_env: 'not-production' }), 'not-production'],
  ['no mode in the report', 41, report({ node_env: undefined }), 'not-production'],
  ['another process wrote the report', 42, report(), 'not-reported'],
  ['another release', 41, report({ release_sha: OTHER_SHA }), 'wrong-release'],
  ['no running process', null, report(), 'not-running'],
  ['no report', 41, null, 'not-reported'],
  ['a damaged report', 41, '{"pid":41', 'not-reported'],
  ['a report that is no object', 41, '41', 'not-reported'],
])('judge: %s', (_label, pid, state, verdict) => {
  expect(judge(pid, state, SHA)).toBe(verdict);
});

it('server.ts reports the mode of every compiled build, once it is listening', () => {
  const source = fs.readFileSync(path.join(__dirname, '../../server.ts'), 'utf8');
  const listening = source.slice(source.indexOf('const onListening = () => {'));
  expect(listening).toContain("if (__filename.endsWith('.js')) writeRuntimeState(__dirname, runtimeState(RELEASE_SHA));");
});

describe('verify', () => {
  const probe = (pids: Array<number | null>, state: () => string | null) => {
    const last = pids[pids.length - 1];
    const sleep = jest.fn().mockResolvedValue(undefined);
    return { pid: () => (pids.length > 0 ? pids.shift()! : last), state, sleep } satisfies Probe;
  };

  it('waits for a process that is still starting', async () => {
    let reads = 0;
    expect(await verify(probe([41], () => (++reads < 4 ? null : report())), SHA)).toBe('ok');
  });

  it('fails at once when the process says it is not in production mode', async () => {
    const p = probe([41], () => report({ node_env: 'not-production' }));
    expect(await verify(p, SHA)).toBe('not-production');
    expect(p.sleep).not.toHaveBeenCalled();
  });

  it('fails when the process never reports, after its last attempt', async () => {
    const p = probe([41], () => null);
    expect(await verify(p, SHA, 5)).toBe('not-reported');
    expect(p.sleep).toHaveBeenCalledTimes(4);
  });

  it('fails for a process that reports and then crashes, however often PM2 starts it again', async () => {
    let pid = 0;
    const p: Probe = { pid: () => ++pid, state: () => report({ pid }), sleep: async () => {} };
    expect(await verify(p, SHA, 5)).toBe('not-running');
  });
});

describe('the command the deploy runs (compiled, with a stand-in pm2)', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-mode-'));
  const src = path.join(__dirname, '..', '..');

  beforeAll(() => {
    for (const file of ['deploy/verify-production-mode', 'config/runtime-state']) {
      const js = ts.transpileModule(fs.readFileSync(path.join(src, `${file}.ts`), 'utf8'), {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
      }).outputText;
      fs.mkdirSync(path.dirname(path.join(root, 'dist', file)), { recursive: true });
      fs.writeFileSync(path.join(root, 'dist', `${file}.js`), js);
    }
    fs.mkdirSync(path.join(root, 'bin'));
    fs.writeFileSync(path.join(root, 'bin/pm2'), '#!/bin/sh\n[ "$*" = "pid devcontrol-api" ] || exit 9\necho "PM2-CHATTER s3cret-value"\necho 41\n', { mode: 0o755 });
  });

  const run = (state: string, sha = SHA) => {
    fs.writeFileSync(path.join(root, 'dist', RUNTIME_STATE_FILE), state);
    return spawnSync(process.execPath, [path.join(root, 'dist/deploy/verify-production-mode.js'), sha], {
      encoding: 'utf8',
      env: { PATH: `${path.join(root, 'bin')}:/usr/bin:/bin`, JWT_SECRET: 's3cret-value' },
    });
  };

  it('production mode: exit 0', () => {
    const result = run(report());
    expect([result.status, result.stdout, result.stderr]).toEqual([0, 'Production mode check passed: the running API is in production mode\n', '']);
  }, 20000);

  it('not production mode: exit 1, and only fixed text', () => {
    const result = run(report({ node_env: 's3cret-value', extra: 's3cret-value' }));
    expect([result.status, result.stdout, result.stderr]).toEqual([1, '', 'PRODUCTION_MODE_CHECK_FAILED: the running process is NOT in production mode\n']);
  });

  it.each([['development'], ['test'], ['staging'], ['']])('a process running with NODE_ENV=%p: its own report fails the check', (NODE_ENV) => {
    const result = run(JSON.stringify({ ...runtimeState(SHA, { NODE_ENV }), pid: 41 }));
    expect([result.status, result.stderr]).toEqual([1, 'PRODUCTION_MODE_CHECK_FAILED: the running process is NOT in production mode\n']);
  });

  it('no release SHA given: exit 1', () => {
    expect(run(report(), '').status).toBe(1);
  });
});
