/**
 * Production mode travels in the release: which value wins, and which builds have it.
 */
import { spawnSync } from 'child_process';
import dotenv from 'dotenv';
import fs from 'fs';
import os from 'os';
import path from 'path';

const BACKEND = path.join(__dirname, '..', '..', '..');

function load(mode: 'production' | null): void {
  jest.isolateModules(() => {
    jest.doMock('../../version', () => ({ RELEASE_NODE_ENV: mode }));
    jest.requireActual('../release-mode');
  });
}

describe('applying the release mode', () => {
  const env = process.env as Record<string, string | undefined>;
  const before = env.NODE_ENV;
  afterEach(() => {
    env.NODE_ENV = before;
    jest.dontMock('../../version');
  });

  it.each([[undefined], ['development'], ['']])('a production release wins over a NODE_ENV of %p saved in PM2, and over .env', (saved) => {
    if (saved === undefined) delete env.NODE_ENV;
    else env.NODE_ENV = saved;
    load('production');
    // As loadEnv() does afterwards with backend/.env.
    dotenv.populate(process.env as Record<string, string>, { NODE_ENV: 'development' });
    expect(env.NODE_ENV).toBe('production');
  });

  it('any other build leaves NODE_ENV alone', () => {
    load(null);
    expect(env.NODE_ENV).toBe(before);
    delete env.NODE_ENV;
    load(null);
    expect('NODE_ENV' in env).toBe(false);
  });
});

it('server.ts applies it before any import but the local-stack preload', () => {
  const imports = fs.readFileSync(path.join(BACKEND, 'src/server.ts'), 'utf8').split('\n').filter((line) => line.startsWith('import '));
  expect(imports.slice(0, 2)).toEqual(["import './config/local-stack-preload';", "import './config/release-mode';"]);
});

describe('generate-version.js', () => {
  function generate(releaseNodeEnv?: string) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'generate-version-'));
    fs.mkdirSync(path.join(root, 'backend/scripts'), { recursive: true });
    fs.mkdirSync(path.join(root, 'backend/src'));
    fs.copyFileSync(path.join(BACKEND, 'scripts/generate-version.js'), path.join(root, 'backend/scripts/generate-version.js'));
    const env: Record<string, string> = { PATH: process.env.PATH ?? '', GITHUB_SHA: 'a'.repeat(40), NODE_ENV: 'production' };
    if (releaseNodeEnv !== undefined) env.RELEASE_NODE_ENV = releaseNodeEnv;
    const { status } = spawnSync(process.execPath, [path.join(root, 'backend/scripts/generate-version.js')], { env });
    const file = path.join(root, 'backend/src/version.ts');
    return { status, line: fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').find((l) => l.includes('RELEASE_NODE_ENV')) : undefined };
  }

  it.each([
    ['production', 0, "export const RELEASE_NODE_ENV: 'production' | null = \"production\";"],
    [undefined, 0, "export const RELEASE_NODE_ENV: 'production' | null = null;"],
    ['', 0, "export const RELEASE_NODE_ENV: 'production' | null = null;"],
    ['prod', 1, undefined],
  ])('RELEASE_NODE_ENV=%p', (value, status, line) => {
    expect(generate(value)).toEqual({ status, line });
  });
});
