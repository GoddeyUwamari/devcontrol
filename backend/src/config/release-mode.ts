/**
 * The mode a deployed release runs in. The deploy job builds with
 * RELEASE_NODE_ENV=production (.github/workflows/ci.yml, "Build backend"), and
 * scripts/generate-version.js compiles that into the release (./version), so:
 *   - every start of that release is in production mode: deploy, PM2 restart,
 *     crash restart, reboot, or a PM2 app created again from scratch;
 *   - it wins over a NODE_ENV saved in PM2 or written in backend/.env, because
 *     this assigns before either dotenv call, and dotenv never replaces a value;
 *   - a rollback puts back the previous release's own mode with its files. PM2
 *     could not do that: it adds variables on restart and never removes one.
 *
 * server.ts imports this before any module that reads NODE_ENV. Any other
 * build (local, CI) has RELEASE_NODE_ENV null, and nothing changes.
 */
import { RELEASE_NODE_ENV } from '../version';

export function applyReleaseMode(mode: 'production' | null, env: Record<string, string | undefined> = process.env): void {
  if (mode !== null) env.NODE_ENV = mode;
}

applyReleaseMode(RELEASE_NODE_ENV);
