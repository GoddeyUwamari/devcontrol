/**
 * .github/scripts/check-published-template-pins.js (gate G14's published-pin
 * guard) and its CI step.
 *
 * The script runs as CI runs it, as a child process, from a copy inside a
 * small disposable git repository built per test: never this repository's own
 * history (the backend-tests checkout is shallow), never a mock of git. The CI
 * wiring is read from ci.yml as text, like the other ci.yml tests here.
 * No Postgres, network or AWS.
 */

import { execFileSync, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const REPO_ROOT = path.join(__dirname, '../../../../');
const SCRIPT = '.github/scripts/check-published-template-pins.js';
const MANIFEST = 'lib/aws/cloudformation/published-templates.json';

const sha = (digit: string) => digit.repeat(64);
type Entry = Record<string, unknown>;
const V1: Entry = { file: 'devcontrol-role.v1.template.json', sourceSha256: sha('a'), contractVersion: 1, hosted: true };
const V2: Entry = { file: 'devcontrol-role.v2.template.json', sourceSha256: sha('b'), contractVersion: 2, hosted: false };
const V3: Entry = { file: 'devcontrol-role.v3.template.json', sourceSha256: sha('c'), contractVersion: 2, hosted: false };
const V2_HOSTED: Entry = { ...V2, hosted: true };
const without = (entry: Entry, field: string): Entry => Object.fromEntries(Object.entries(entry).filter(([key]) => key !== field));

// Only what git and node need: no GIT_* or GITHUB_* from the environment the tests run in.
const ENV: NodeJS.ProcessEnv = {
  NODE_ENV: 'test',
  PATH: process.env.PATH ?? '',
  HOME: os.tmpdir(),
  GIT_CONFIG_NOSYSTEM: '1',
};

const ORIGIN_MAIN = 'refs/remotes/origin/main';
const BRANCH = 'refs/heads/main'; // what HEAD points at

let blank: string; // an initialised repository holding only the script, copied for each test
let dir: string;
beforeAll(() => {
  blank = fs.mkdtempSync(path.join(os.tmpdir(), 'template-pin-guard-blank-'));
  execFileSync('git', ['init', '-q', '--template=', blank], { env: ENV });
  execFileSync('git', ['symbolic-ref', 'HEAD', BRANCH], { cwd: blank, env: ENV });
  fs.mkdirSync(path.join(blank, path.dirname(SCRIPT)), { recursive: true });
  fs.mkdirSync(path.join(blank, path.dirname(MANIFEST)), { recursive: true });
  fs.copyFileSync(path.join(REPO_ROOT, SCRIPT), path.join(blank, SCRIPT));
});
afterAll(() => fs.rmSync(blank, { recursive: true, force: true }));
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'template-pin-guard-'));
  fs.cpSync(blank, dir, { recursive: true });
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

/** A commit on `ref` holding `manifest` (an object, or raw text; null for none). `parents` are 1-based positions. */
type Commit = { ref: string; manifest: unknown; parents: number[] };
const textOf = (manifest: unknown) => (typeof manifest === 'string' ? manifest : JSON.stringify(manifest, null, 2));

/** Creates the commits in one `git fast-import`, and leaves the last commit's manifest in the working tree. */
function history(...commits: Commit[]): void {
  const data = (text: string) => `data ${Buffer.byteLength(text)}\n${text}\n`;
  const stream = commits.map(({ ref, manifest, parents }, i) => {
    const [from, ...merges] = parents;
    return [
      `commit ${ref}\nmark :${i + 1}\ncommitter Test <test@example.com> ${i} +0000\n${data(`commit ${i + 1}`)}`,
      from ? `from :${from}\n` : '',
      ...merges.map((parent) => `merge :${parent}\n`),
      'deleteall\n',
      manifest === null ? '' : `M 100644 inline ${MANIFEST}\n${data(textOf(manifest))}`,
    ].join('');
  });
  execFileSync('git', ['fast-import', '--quiet'], { cwd: dir, env: ENV, input: stream.join('') });
  const last = commits[commits.length - 1].manifest;
  if (last !== null) fs.writeFileSync(path.join(dir, MANIFEST), textOf(last));
}

function runGuard(env: Record<string, string> = { GITHUB_EVENT_NAME: 'pull_request', PUSH_BEFORE: '' }) {
  const result = spawnSync(process.execPath, [path.join(dir, SCRIPT)], { cwd: dir, env: { ...ENV, ...env }, encoding: 'utf8' });
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

/** Runs the guard for a change from `base` (on origin/main) to `head`. */
function guardChange(base: unknown, head: unknown) {
  history({ ref: ORIGIN_MAIN, manifest: base, parents: [] }, { ref: BRANCH, manifest: head, parents: [1] });
  return runGuard();
}

const violationsIn = (output: string) => output.split('\n').filter((line) => line.startsWith('  - ')).map((line) => line.slice(4));
function expectViolations(result: { status: number | null; output: string }, expected: string[]) {
  expect({ status: result.status, violations: violationsIn(result.output) }).toEqual({ status: 1, violations: expected });
}
function expectRefusal(result: { status: number | null; output: string }, reason: string) {
  expect(result.output).toContain(`could not verify the pins: ${reason}`);
  expect(result.status).toBe(1);
}

describe('allowed changes', () => {
  it.each<[string, unknown, unknown]>([
    ['nothing changed', { 1: V1, 2: V2 }, { 1: V1, 2: V2 }],
    ['a version is added', { 1: V1, 2: V2 }, { 1: V1, 2: V2, 3: V3 }],
    ['a founder-ruled re-pin of a version that is not hosted', { 1: V1, 2: V2 }, { 1: V1, 2: { ...V2, sourceSha256: sha('d') } }],
    ['a version is marked hosted, its pin unchanged', { 1: V1, 2: V2 }, { 1: V1, 2: V2_HOSTED }],
    ["the first change to add markers to main's unmarked manifest", { 1: without(V1, 'hosted'), 2: without(V2, 'hosted') }, { 1: V1, 2: V2 }],
  ])('%s', (_label, base, head) => {
    const result = guardChange(base, head);
    expect(result.output).toContain('no hosted version changed since');
    expect(result.status).toBe(0);
  });
});

describe('a hosted version never changes', () => {
  const base = { 1: V1, 2: V2_HOSTED };

  it('its sourceSha256 changes (review R11: the tests\' own literals edited along with it would pass TT9)', () => {
    expectViolations(guardChange(base, { 1: V1, 2: { ...V2_HOSTED, sourceSha256: sha('d') } }), ['v2 is hosted and its sourceSha256 changed']);
  });

  it('its file changes', () => {
    expectViolations(guardChange(base, { 1: V1, 2: { ...V2_HOSTED, file: 'other.json' } }), ['v2 is hosted and its file changed']);
  });

  it('it is removed', () => {
    expectViolations(guardChange(base, { 1: V1 }), ['v2 is hosted and was removed']);
  });

  it('its hosted marker is cleared', () => {
    expectViolations(guardChange(base, { 1: V1, 2: V2 }), ['v2 is hosted and its hosted marker was cleared']);
  });

  it('its marker is cleared and its pin moved in one change: both are reported', () => {
    expectViolations(guardChange(base, { 1: V1, 2: { ...V2, sourceSha256: sha('d') } }), [
      'v2 is hosted and its hosted marker was cleared',
      'v2 is hosted and its sourceSha256 changed',
    ]);
  });

  it('its hosted marker is removed', () => {
    expectRefusal(guardChange(base, { 1: V1, 2: without(V2, 'hosted') }), 'v2 in the current manifest must have hosted: true or hosted: false');
  });

  it.each(['sourceSha256', 'file'])('it is marked hosted in the same change that moves its %s', (field) => {
    expectViolations(guardChange({ 1: V1, 2: V2 }, { 1: V1, 2: { ...V2_HOSTED, [field]: sha('d') } }), [
      `v2 is marked hosted in the same change that moves its ${field}`,
    ]);
  });

  // Review L-2: a hosted pin was on main first.
  it('it is added already marked hosted', () => {
    expectViolations(guardChange({ 1: V1, 2: V2 }, { 1: V1, 2: V2, 3: { ...V3, hosted: true } }), ['v3 is marked hosted in the same change that adds it']);
  });

  // Diff check D-1: v2 already hosted, as when v3 arrives, and every added version checked, not only the last or the first.
  it.each<[string, boolean, string[]]>([
    ['only the first', false, ['v3 is marked hosted in the same change that adds it']],
    ['both', true, ['v3 is marked hosted in the same change that adds it', 'v4 is marked hosted in the same change that adds it']],
  ])('with v2 hosted on main, two versions are added and %s already marked hosted', (_label, v4Hosted, expected) => {
    const v4: Entry = { ...V3, file: 'devcontrol-role.v4.template.json', sourceSha256: sha('d'), hosted: v4Hosted };
    expectViolations(guardChange(base, { ...base, 3: { ...V3, hosted: true }, 4: v4 }), expected);
  });

  it('an unmarked version on main is held to the freeze too', () => {
    const unmarked = { 1: without(V1, 'hosted'), 2: without(V2, 'hosted') };
    expectViolations(guardChange(unmarked, { 2: { ...V2, sourceSha256: sha('d') } }), ['v1 is hosted and was removed', 'v2 is hosted and its sourceSha256 changed']);
  });
});

describe('fails closed on a missing or malformed manifest', () => {
  const good = { 1: V1, 2: V2 };
  const malformed: Array<[string, unknown, string]> = [
    ['invalid JSON', '{ "1": ', 'manifest is not valid JSON'],
    ['an array', '[]', 'manifest is not a JSON object'],
    ['null', 'null', 'manifest is not a JSON object'],
    ['no version', {}, 'manifest lists no version'],
    ['a key that is not a version', { ...good, v3: V3 }, 'manifest has a key that is not a version number'],
    // Review L-7: the leading zero and the upper-case hash.
    ['a version key with a leading zero', { ...good, '02': V2 }, 'manifest has a key that is not a version number'],
    ['an entry that is not an object', { ...good, 2: 'x' }, 'manifest is not an object'],
    ['no file', { ...good, 2: without(V2, 'file') }, 'manifest has no valid file'],
    ['an empty file', { ...good, 2: { ...V2, file: '' } }, 'manifest has no valid file'],
    ['no sourceSha256', { ...good, 2: without(V2, 'sourceSha256') }, 'manifest has no valid sourceSha256'],
    ['a short sourceSha256', { ...good, 2: { ...V2, sourceSha256: 'b'.repeat(63) } }, 'manifest has no valid sourceSha256'],
    ['an upper-case sourceSha256', { ...good, 2: { ...V2, sourceSha256: 'B'.repeat(64) } }, 'manifest has no valid sourceSha256'],
    ['a marker that is not a boolean', { ...good, 2: { ...V2, hosted: 'false' } }, 'manifest must have hosted: true or hosted: false'],
  ];

  it.each(malformed)('current manifest: %s', (_label, manifest, reason) => {
    const result = guardChange(good, manifest);
    expect(result.output).toContain('current');
    expect(result.output).toContain(reason);
    expect(result.status).toBe(1);
  });

  it.each(malformed)('merge-base manifest: %s', (_label, manifest, reason) => {
    const result = guardChange(manifest, good);
    expect(result.output).toContain('merge-base');
    expect(result.output).toContain(reason);
    expect(result.status).toBe(1);
  });

  it('the current manifest is missing', () => {
    expectRefusal(guardChange(good, null), 'the current manifest is missing or unreadable');
  });

  it('the merge-base manifest is missing', () => {
    expectRefusal(guardChange(null, good), 'the merge-base manifest is missing or unreadable');
  });
});

describe('the base it compares with', () => {
  const main = { 1: V1, 2: V2 };
  const mainHosted = { 1: V1, 2: V2_HOSTED };

  it('a branch behind main is compared with the merge base, not the tip of main', () => {
    history(
      { ref: ORIGIN_MAIN, manifest: main, parents: [] },
      { ref: ORIGIN_MAIN, manifest: mainHosted, parents: [1] },
      { ref: BRANCH, manifest: { ...main, 3: V3 }, parents: [1] }
    );
    expect(runGuard().status).toBe(0);
  });

  it("on a pull request's merge commit, a marker main gained after the branch forked is enforced", () => {
    const repinned = { 1: V1, 2: { ...V2, sourceSha256: sha('d') } };
    history(
      { ref: ORIGIN_MAIN, manifest: main, parents: [] },
      { ref: ORIGIN_MAIN, manifest: mainHosted, parents: [1] },
      { ref: 'refs/heads/topic', manifest: repinned, parents: [1] },
      // The merge, with the conflict resolved to the branch's stale entry.
      { ref: BRANCH, manifest: repinned, parents: [2, 3] }
    );
    expectViolations(runGuard(), ['v2 is hosted and its hosted marker was cleared', 'v2 is hosted and its sourceSha256 changed']);
  });

  it('refuses when origin/main is absent (a shallow or single-branch checkout)', () => {
    history({ ref: BRANCH, manifest: main, parents: [] });
    expectRefusal(runGuard(), 'no merge base found');
  });

  it('refuses when the histories share no commit', () => {
    history({ ref: ORIGIN_MAIN, manifest: main, parents: [] }, { ref: BRANCH, manifest: main, parents: [] });
    expectRefusal(runGuard(), 'no merge base found');
  });

  /** A push that left both main and origin/main at the same commit, as CI sees it. Returns the first commit. */
  function pushed(...manifests: unknown[]): string {
    const commits = manifests.map((manifest, i) => ({ ref: BRANCH, manifest, parents: i === 0 ? [] : [i] }));
    history(...commits);
    const run = (...args: string[]) => execFileSync('git', args, { cwd: dir, env: ENV, encoding: 'utf8' }).trim();
    run('update-ref', ORIGIN_MAIN, BRANCH);
    return run('rev-list', '--max-parents=0', BRANCH);
  }

  it('on a push, compares with the commit before the push: origin/main is already the pushed commit', () => {
    const before = pushed(mainHosted, { ...mainHosted, 3: V3 }, { 1: V1, 2: { ...V2_HOSTED, sourceSha256: sha('d') }, 3: V3 });
    expectViolations(runGuard({ GITHUB_EVENT_NAME: 'push', PUSH_BEFORE: before }), ['v2 is hosted and its sourceSha256 changed']);
  });

  // Review L-1: the events other than a push, with what GitHub really sends in PUSH_BEFORE.
  it('on a pull request, ignores a non-empty before (the previous head of the PR, sent on every new push to it)', () => {
    const repinned = { 1: V1, 2: { ...V2_HOSTED, sourceSha256: sha('d') } };
    history(
      { ref: ORIGIN_MAIN, manifest: mainHosted, parents: [] },
      { ref: BRANCH, manifest: repinned, parents: [1] },
      { ref: BRANCH, manifest: { ...repinned, 3: V3 }, parents: [2] }
    );
    const before = execFileSync('git', ['rev-parse', `${BRANCH}~1`], { cwd: dir, env: ENV, encoding: 'utf8' }).trim();
    expectViolations(runGuard({ GITHUB_EVENT_NAME: 'pull_request', PUSH_BEFORE: before }), ['v2 is hosted and its sourceSha256 changed']);
  });

  it('a manual run on main passes: a manual deploy is not refused', () => {
    pushed(main, mainHosted);
    const result = runGuard({ GITHUB_EVENT_NAME: 'workflow_dispatch', PUSH_BEFORE: '' });
    expect(result.output).toContain('no hosted version changed since');
    expect(result.status).toBe(0);
  });

  it('a manual run on a branch is compared with origin/main', () => {
    history(
      { ref: ORIGIN_MAIN, manifest: mainHosted, parents: [] },
      { ref: BRANCH, manifest: { 1: V1, 2: { ...V2_HOSTED, sourceSha256: sha('d') } }, parents: [1] }
    );
    expectViolations(runGuard({ GITHUB_EVENT_NAME: 'workflow_dispatch', PUSH_BEFORE: '' }), ['v2 is hosted and its sourceSha256 changed']);
  });

  it.each([
    ['empty', '', 'a push run needs the commit before the push'],
    ['all zeros', '0'.repeat(40), 'a push run needs the commit before the push'],
    ['not a commit SHA', 'origin/main', 'a push run needs the commit before the push'],
    ['not in the history', 'd'.repeat(40), 'no merge base found'],
  ])('on a push, refuses a before commit that is %s', (_label, before, reason) => {
    pushed(main);
    expectRefusal(runGuard({ GITHUB_EVENT_NAME: 'push', PUSH_BEFORE: before }), reason);
  });
});

describe('diagnostics', () => {
  // Joined at run time: a literal ARN or account ID here would trip the repository's own literal guards.
  const account = ['1111', '2222', '3333'].join('');
  const arn = ['arn', 'aws', 'iam', '', account, 'role/Example'].join(':');

  it.each<[string, unknown]>([
    ['a changed file', { 1: { ...V1, file: arn } }],
    ['a malformed pin', { 1: { ...V1, sourceSha256: arn } }],
    ['a malformed marker', { 1: { ...V1, hosted: arn } }],
    ['an account ID as a key', { 1: V1, [account]: V3 }],
    ['an ARN as a key', { 1: V1, [arn]: V3 }],
    ['invalid JSON', `{ "1": ${arn}`],
  ])('never print a value from the manifest: %s', (_label, head) => {
    const result = guardChange({ 1: V1 }, head);
    expect(result.status).toBe(1);
    expect(result.output).toContain(MANIFEST);
    expect(result.output).not.toContain(account);
    expect(result.output).not.toContain('arn:');
  });
});

describe('.github/workflows/ci.yml', () => {
  const ciYml = fs.readFileSync(path.join(REPO_ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');

  it('runs the guard, blocking, in release-compatibility: the job with full history, which lint-and-build needs', () => {
    const job = ciYml.match(/\n {2}release-compatibility:\n[\s\S]*?(?=\n {2}\S)/)![0];
    expect(job).toMatch(/\n {10}fetch-depth: 0\n/);
    expect(job).not.toMatch(/continue-on-error|\n {4}if:/);
    const step = job.slice(job.indexOf('      - name: Check hosted template pins\n')).trimEnd();
    expect(step).toBe(
      [
        '      - name: Check hosted template pins',
        '        env:',
        '          PUSH_BEFORE: ${{ github.event.before }}',
        '        run: node .github/scripts/check-published-template-pins.js',
      ].join('\n')
    );
  });
});

describe("the remediation role's manifest (Auto-Remediation PR-2)", () => {
  const REMEDIATION = 'lib/aws/cloudformation/published-remediation-templates.json';
  const entry = (hosted: boolean, digit = 'd'): Entry => ({ file: 'devcontrol-remediation.v1.template.json', sourceSha256: sha(digit), contractVersion: 1, hosted });
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, env: { ...ENV, GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@example.com' } });
  /** main holds `base` (null: no such file); the working tree then holds `head`. */
  function given(base: unknown, head: unknown) {
    const file = path.join(dir, REMEDIATION);
    fs.writeFileSync(path.join(dir, MANIFEST), textOf({ 1: V1 }));
    if (base !== null) fs.writeFileSync(file, textOf(base));
    git('add', '-A');
    git('commit', '-qm', 'base');
    git('update-ref', ORIGIN_MAIN, 'HEAD');
    if (head === null) fs.rmSync(file, { force: true });
    else fs.writeFileSync(file, textOf(head));
    const result = spawnSync(process.execPath, [path.join(dir, SCRIPT)], { cwd: dir, env: { ...ENV, GITHUB_EVENT_NAME: 'pull_request', PUSH_BEFORE: '' }, encoding: 'utf8' });
    return { status: result.status, out: result.stdout + result.stderr };
  }

  it('may be new, with nothing hosted', () => {
    expect(given(null, { 1: entry(false) }).status).toBe(0);
  });
  it('a new manifest that already says hosted fails', () => {
    const { status, out } = given(null, { 1: entry(true) });
    expect(status).toBe(1);
    expect(out).toContain('v1 is marked hosted in the same change that adds it');
  });
  it('once on main: a hosted pin is frozen', () => {
    const { status, out } = given({ 1: entry(true) }, { 1: entry(true, 'e') });
    expect(status).toBe(1);
    expect(out).toContain('v1 is hosted and its sourceSha256 changed');
  });
  it.each([['removed', null], ['malformed', '{']])('once on main: %s fails', (_label, head) => {
    expect(given({ 1: entry(false) }, head).status).toBe(1);
  });
});
