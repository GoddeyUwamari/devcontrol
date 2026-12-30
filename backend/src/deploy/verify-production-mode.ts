/**
 * Deploy check, run on the host by the deploy and rollback commands in ci.yml
 * right after `pm2 restart`:
 *
 *   node dist/deploy/verify-production-mode.js <release sha>
 *
 * Passes only when the process PM2 runs as devcontrol-api has itself reported
 * (config/runtime-state.ts) this release and production mode, and is still the
 * same process a few seconds later. A crash loop, an old process, a leftover
 * file or a missing one all fail.
 *
 * It reads one file of three fields and asks PM2 for a process ID only. It
 * reads no .env and no process environment, and prints fixed text only: never
 * the file's content, PM2's output, or an error's message.
 */
import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { RUNTIME_STATE_FILE } from '../config/runtime-state';

const APP = 'devcontrol-api';

export type Verdict = 'ok' | 'not-running' | 'not-reported' | 'wrong-release' | 'not-production';

const EXPLANATION: Record<Verdict, string> = {
  ok: 'the running API is in production mode',
  'not-running': `PM2 does not report exactly one running ${APP} process`,
  'not-reported': 'the running process has not reported its mode (still starting, crashed at start, or an older release)',
  'wrong-release': 'the running process reports a different release',
  'not-production': 'the running process is NOT in production mode',
};

/** The one running process ID in `pm2 pid` output, or null. PM2 prints 0 for a stopped app. */
export function parsePid(output: string): number | null {
  const pids = output.split('\n').map((line) => line.trim()).filter((line) => /^\d+$/.test(line));
  return pids.length === 1 && Number(pids[0]) > 0 ? Number(pids[0]) : null;
}

export function judge(pid: number | null, stateJson: string | null, expectedSha: string): Verdict {
  if (pid === null) return 'not-running';
  let state: { pid?: unknown; release_sha?: unknown; node_env?: unknown } | null;
  try {
    state = JSON.parse(stateJson ?? 'null');
  } catch {
    return 'not-reported';
  }
  // Another process's report says nothing about this one.
  if (typeof state !== 'object' || state === null || state.pid !== pid) return 'not-reported';
  if (state.release_sha !== expectedSha) return 'wrong-release';
  return state.node_env === 'production' ? 'ok' : 'not-production';
}

export interface Probe {
  pid(): number | null;
  state(): string | null;
  sleep(ms: number): Promise<void>;
}

/** Waits up to `attempts` x 2 seconds for the process to report, then checks it is still the same one 5 seconds later. */
export async function verify(probe: Probe, expectedSha: string, attempts = 30): Promise<Verdict> {
  let verdict: Verdict = 'not-running';
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (attempt > 0) await probe.sleep(2000);
    const pid = probe.pid();
    verdict = judge(pid, probe.state(), expectedSha);
    if (verdict === 'ok') {
      await probe.sleep(5000);
      if (probe.pid() === pid) return 'ok';
      verdict = 'not-running';
    }
    // The process has spoken: waiting won't change its answer.
    if (verdict === 'not-production' || verdict === 'wrong-release') return verdict;
  }
  return verdict;
}

const hostProbe: Probe = {
  pid() {
    try {
      return parsePid(execFileSync('pm2', ['pid', APP], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 10000 }));
    } catch {
      return null;
    }
  },
  state() {
    try {
      return fs.readFileSync(path.join(__dirname, '..', RUNTIME_STATE_FILE), 'utf8');
    } catch {
      return null;
    }
  },
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

if (require.main === module) {
  const expectedSha = process.argv[2] ?? '';
  if (!/^[0-9a-f]{40}$/.test(expectedSha)) {
    console.error('PRODUCTION_MODE_CHECK_FAILED: usage: verify-production-mode.js <40-character release sha>');
    process.exit(1);
  }
  verify(hostProbe, expectedSha).then(
    (verdict) => {
      if (verdict === 'ok') {
        console.log(`Production mode check passed: ${EXPLANATION.ok}`);
      } else {
        console.error(`PRODUCTION_MODE_CHECK_FAILED: ${EXPLANATION[verdict]}`);
        process.exit(1);
      }
    },
    () => {
      console.error('PRODUCTION_MODE_CHECK_FAILED: the check itself failed');
      process.exit(1);
    },
  );
}
