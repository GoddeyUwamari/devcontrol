#!/usr/bin/env node
/**
 * Retention purge for remediation records (202612251200): two years from an
 * approval's creation, or 14 days after a workspace is closed. Run it once a
 * day. Not an HTTP endpoint and not a job in the application: the application's
 * database role cannot delete these rows. This connects as an operator who may
 * SET ROLE devcontrol_remediation_purge, and does everything as that role.
 *
 * Usage: REMEDIATION_PURGE_MODE=off|dry_run|delete node backend/scripts/purge-remediation-records.js
 *   dry_run is the default: it counts and changes nothing. Any value other than
 *   these three is refused, so a typo never deletes and never looks like a run.
 *
 * Prints counts only. Exit codes, for whatever schedules it:
 *   0  done
 *   1  failed
 *   2  ALERT: records of a workspace closed 25 or more days ago remain. They
 *      must be gone within 30 days of closure. A dry run alerts too.
 *
 * Environment Variables (same as database/migrate.js): DB_HOST, DB_PORT, DB_NAME,
 * DB_USER, DB_PASSWORD.
 */

// A CommonJS script run with plain node (as manage-org-feature-flag.js).
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { Client } = require('pg');

const MODES = ['off', 'dry_run', 'delete'];
const BATCH = 500;
const MAX_BATCHES = 200;
const COUNTS = ['approvals', 'executions', 'step_claims', 'verifications', 'snapshots', 'events', 'workspace_rows'];

function getClient() {
  return new Client({
    host: process.env.DB_HOST || 'localhost',
    port: parseInt(process.env.DB_PORT || '5432'),
    database: process.env.DB_NAME || 'platform_portal',
    user: process.env.DB_USER || 'postgres',
    password: process.env.DB_PASSWORD || 'postgres',
  });
}

/** One purge pass, in its own transaction, as the purge role. */
async function pass(client, mode, limit) {
  await client.query('BEGIN');
  try {
    await client.query('SET LOCAL ROLE devcontrol_remediation_purge');
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended('remediation_purge', 0))");
    const { rows } = await client.query('SELECT * FROM public.remediation_purge($1, $2)', [mode, limit]);
    await client.query('COMMIT');
    return rows[0];
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  }
}

/** Runs the purge on `client` (connected). Returns the exit code. Exported for the test. */
async function run({ client, mode = process.env.REMEDIATION_PURGE_MODE || 'dry_run', batch = BATCH, maxBatches = MAX_BATCHES, log = console.log, error = console.error }) {
  if (!MODES.includes(mode)) {
    error('✗ REMEDIATION_PURGE_MODE must be off, dry_run or delete. Nothing was run.');
    return 1;
  }
  if (mode === 'off') {
    log('Remediation purge is off. Nothing was counted or deleted, and no alert is possible.');
    return 0;
  }
  try {
    const total = Object.fromEntries(COUNTS.map((c) => [c, 0]));
    let last;
    let passes = 0;
    // A dry run removes nothing, so a second pass would count the same rows.
    do {
      last = await pass(client, mode, batch);
      passes += 1;
      for (const c of COUNTS) total[c] += Number(last[c]);
    } while (mode === 'delete' && last.more && passes < maxBatches);
    log(`Remediation purge (${mode}): ${COUNTS.map((c) => `${c}=${total[c]}`).join(' ')} held_workspaces=${last.held_workspaces}${last.more ? ' (more remain)' : ''}`);
    if (last.overdue_workspaces > 0 || last.overdue_held_workspaces > 0) {
      error(`ALERT remediation purge: records of ${last.overdue_workspaces} workspace(s) closed 25 or more days ago remain, and of ${last.overdue_held_workspaces} on hold.`);
      return 2;
    }
    return 0;
  } catch (err) {
    error(`✗ Remediation purge failed (${err.code || 'no code'}): ${err.message}`);
    return 1;
  }
}

async function main() {
  const client = getClient();
  await client.connect();
  try {
    process.exitCode = await run({ client });
  } finally {
    await client.end();
  }
}

module.exports = { run };

if (require.main === module) {
  main().catch((err) => {
    console.error(`✗ Remediation purge failed: ${err.message}`);
    process.exitCode = 1;
  });
}
