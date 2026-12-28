/**
 * A request whose client disconnects while its own writes are still on the
 * database connection keeps them (review M1): the lease releases the connection
 * on `close`, and the time limit on the tenant tag reset (config/database.ts)
 * must not end the queries ahead of that reset.
 *
 * Real pool, lease and request handle; only the response is an EventEmitter.
 */
import { EventEmitter } from 'events';
import type { Response } from 'express';
import { Pool } from 'pg';
import { installTenantTagReset } from '../../config/database';
import { leaseRequestClient } from '../request-lifecycle';

jest.setTimeout(30_000);

const config = {
  host: process.env.DB_HOST || 'localhost',
  port: parseInt(process.env.DB_PORT || '5432'),
  database: process.env.DB_NAME || 'platform_portal',
  user: process.env.DB_USER || 'postgres',
  password: process.env.DB_PASSWORD || 'postgres',
};
const admin = new Pool({ ...config, max: 1 });
const pool = installTenantTagReset(new Pool({ ...config, max: 1 }));
const slug = `inflight-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

afterAll(async () => {
  await pool.end();
  await admin.query('DELETE FROM organizations WHERE slug LIKE $1', [`${slug}-%`]);
  await admin.end();
});

/** An INSERT that takes `seconds` before it writes its row. */
const INSERT = `INSERT INTO organizations (name, slug, display_name, subscription_tier, subscription_status)
  SELECT $1, $1, $1, 'free', 'free' FROM pg_sleep($2)`;

it('client disconnects with a 3 s write running and another queued: both complete, and the connection is reused cleared', async () => {
  const errorLog = jest.spyOn(console, 'error').mockImplementation(() => {});
  const client = await pool.connect();
  const { rows: [{ pid }] } = await client.query('SELECT pg_backend_pid() AS pid');
  const { rows: [org] } = await admin.query('SELECT gen_random_uuid() AS id');
  await client.query("SELECT set_config('app.current_organization_id', $1, false)", [org.id]);
  const res = new EventEmitter();
  const handle = leaseRequestClient(client, res as unknown as Response).bindVerifiedOrganization(org.id);

  const outcome = (write: Promise<unknown>) => write.then(() => 'completed', (e: Error) => `failed: ${e.message}`);
  const running = outcome(handle.query(INSERT, [`${slug}-running`, 3]));
  const queued = outcome(handle.query(INSERT, [`${slug}-queued`, 0]));
  await new Promise((r) => setTimeout(r, 50));
  res.emit('close');

  const outcomes = { running: await running, queued: await queued };
  // On a destroyed connection the server may still finish the running statement: look after it would have.
  await new Promise((r) => setTimeout(r, 1_500));
  const { rows } = await admin.query('SELECT slug FROM organizations WHERE slug LIKE $1 ORDER BY slug', [`${slug}-%`]);
  expect({ outcomes, saved: rows.map((r) => r.slug) }).toEqual({
    outcomes: { running: 'completed', queued: 'completed' },
    saved: [`${slug}-queued`, `${slug}-running`],
  });

  const next = await pool.connect();
  try {
    const { rows: [state] } = await next.query(
      "SELECT pg_backend_pid() AS pid, current_setting('app.current_organization_id', true) AS tag");
    expect(state).toEqual({ pid, tag: '' });
  } finally {
    next.release();
  }
  expect(errorLog).not.toHaveBeenCalled();
  errorLog.mockRestore();
});
