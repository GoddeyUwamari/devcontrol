/**
 * What the running API says about itself for the deploy check
 * (deploy/verify-production-mode.ts): the mode it is really in, read inside the
 * process once it is listening. /proc/<pid>/environ and PM2 only know what the
 * process was started with, and /health must not say.
 *
 * Exactly three fields, none of them copied from the environment: node_env is
 * one of two fixed words, so no variable's value can reach the file. It lives
 * in dist/, which every deploy replaces, so it never outlives its release.
 */
import fs from 'fs';
import path from 'path';

export const RUNTIME_STATE_FILE = 'runtime-state.json';

export interface RuntimeState {
  pid: number;
  release_sha: string;
  node_env: 'production' | 'not-production';
}

export function runtimeState(releaseSha: string, env: Record<string, string | undefined> = process.env): RuntimeState {
  return {
    pid: process.pid,
    release_sha: releaseSha,
    node_env: env.NODE_ENV === 'production' ? 'production' : 'not-production',
  };
}

/** Never throws: a file that can't be written fails the deploy check, not the API. */
export function writeRuntimeState(dir: string, state: RuntimeState): void {
  const file = path.join(dir, RUNTIME_STATE_FILE);
  try {
    // Renamed into place, so the check never reads half a file.
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(state), { mode: 0o600 });
    fs.renameSync(`${file}.tmp`, file);
  } catch (error) {
    console.error(`[RuntimeState] Could not write ${RUNTIME_STATE_FILE}: ${(error as NodeJS.ErrnoException).code ?? 'unknown'}`);
  }
}
