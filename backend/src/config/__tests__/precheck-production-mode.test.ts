/**
 * scripts/precheck-production-mode.sh, run whole with stand-in sudo and pm2:
 * its verdicts match the deploy check's mode and validateEnv()'s production
 * checks, and it prints no value.
 */
import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

const BACKEND = path.join(__dirname, '..', '..', '..');
const SCRIPT = fs.readFileSync(path.join(BACKEND, 'scripts/precheck-production-mode.sh'), 'utf8');
const DEFAULT_SECRET = 'dev-jwt-secret-key-please-change-in-production-min-32-chars-long';
const GOOD = { NODE_ENV: 'production', FRONTEND_URL: 'https://app.sentinel.test', JWT_SECRET: 'sentinel-secret-long-enough-for-the-check', AWS_ACCOUNT_ID: '123456789012' };
const NAMES = ['NODE_ENV is production', 'FRONTEND_URL is set and uses https', 'JWT_SECRET is set and is not the public default', 'AWS_ACCOUNT_ID is a valid account ID'];

function run(file: Record<string, string> | null, running: Record<string, string> = {}, pid = '41') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'precheck-'));
  const app = path.join(root, 'backend');
  for (const dir of ['backend', 'bin', 'proc/41']) fs.mkdirSync(path.join(root, dir), { recursive: true });
  fs.symlinkSync(path.dirname(path.dirname(require.resolve('dotenv/package.json'))), path.join(app, 'node_modules'));
  if (file) fs.writeFileSync(path.join(app, '.env'), Object.entries(file).map(([k, v]) => `${k}=${v}\n`).join(''));
  fs.writeFileSync(path.join(root, 'proc/41/environ'), Object.entries(running).map(([k, v]) => `${k}=${v}\0`).join(''));
  fs.writeFileSync(path.join(root, 'bin/sudo'), '#!/bin/bash\nwhile [ $# -gt 0 ]; do case "$1" in -H) shift ;; -u) shift 2 ;; --preserve-env=*) shift ;; *) break ;; esac; done\nexec "$@"\n', { mode: 0o755 });
  fs.writeFileSync(path.join(root, 'bin/pm2'), `#!/bin/sh\n[ "$*" = "pid devcontrol-api" ] || exit 9\nprintf '${pid}\\n'\n`, { mode: 0o755 });
  const script = SCRIPT.replace('APP_DIR=/home/ubuntu/devcontrol/backend', `APP_DIR=${app}`).replace('PROC_DIR=/proc', `PROC_DIR=${root}/proc`);
  // find does not follow the node_modules link; a recursive readdir would list every package.
  const list = () => spawnSync('find', [root], { encoding: 'utf8' }).stdout.split('\n').sort();
  const before = list();
  const result = spawnSync('bash', { input: script, encoding: 'utf8', env: { PATH: `${root}/bin:${path.dirname(process.execPath)}:/usr/bin:/bin` } });
  expect(before).toContain(path.join(app, 'node_modules'));
  expect(list()).toEqual(before);
  const output = result.stdout + result.stderr;
  // 'production' itself is part of the fixed names.
  for (const value of [...Object.values(file ?? {}), ...Object.values(running)]) if (value && value !== 'production') expect(output).not.toContain(value);
  return { status: result.status, lines: output.trim().split('\n') };
}

/** Whether validateEnv() lets the API start in production mode with these values. */
function starts(values: Record<string, string>): boolean {
  const saved = process.env;
  const quiet = (['log', 'warn'] as const).map((m) => jest.spyOn(console, m).mockImplementation(() => {}));
  process.env = { NODE_ENV: 'production', ENCRYPTION_KEY: 'x'.repeat(32), DB_HOST: 'db', DB_NAME: 'n', DB_USER: 'u', DB_PASSWORD: 'p', ...values };
  try {
    jest.requireActual<typeof import('../validateEnv')>('../validateEnv').validateEnv();
    return true;
  } catch {
    return false;
  } finally {
    process.env = saved;
    quiet.forEach((spy) => spy.mockRestore());
  }
}

it('all four pass', () => {
  expect(run(GOOD)).toEqual({ status: 0, lines: NAMES.map((name) => `PASS  ${name}`) });
  expect(starts(GOOD)).toBe(true);
});

it.each<[string, Record<string, string>, number]>([
  ['an http frontend', { FRONTEND_URL: 'http://app.sentinel.test' }, 1],
  ['the public default secret', { JWT_SECRET: DEFAULT_SECRET }, 2],
  ['a malformed account ID', { AWS_ACCOUNT_ID: '12345' }, 3],
  ['no account ID', { AWS_ACCOUNT_ID: '' }, 3],
])('%s fails its own check only, and would stop the start', (_label, bad, index) => {
  const values = { ...GOOD, ...bad };
  expect(run(values)).toEqual({ status: 1, lines: NAMES.map((name, i) => `${i === index ? 'FAIL' : 'PASS'}  ${name}`) });
  expect(starts(values)).toBe(false);
});

it.each([['development'], ['Production'], ['']])('NODE_ENV %p fails its own check only', (NODE_ENV) => {
  expect(run({ ...GOOD, NODE_ENV })).toEqual({ status: 1, lines: NAMES.map((name, i) => `${i === 0 ? 'FAIL' : 'PASS'}  ${name}`) });
});

it("the running process's own value wins over .env, as dotenv does it", () => {
  expect(run(GOOD, { FRONTEND_URL: 'http://saved.sentinel.test' }).lines[1]).toBe(`FAIL  ${NAMES[1]}`);
  expect(run(GOOD, { NODE_ENV: 'development' }).lines[0]).toBe(`FAIL  ${NAMES[0]}`);
  expect(run({ ...GOOD, FRONTEND_URL: 'http://old.sentinel.test' }, { FRONTEND_URL: 'https://saved.sentinel.test' }).status).toBe(0);
});

it.each(['0', '', '41\\n42'])('no single running process (pm2 prints %j): fails', (pid) => {
  expect(run(GOOD, {}, pid)).toEqual({ status: 1, lines: ['FAIL  exactly one running devcontrol-api process'] });
});

it('no .env file: fails with fixed text', () => {
  expect(run(null)).toEqual({ status: 1, lines: ['FAIL  settings could be read'] });
});
