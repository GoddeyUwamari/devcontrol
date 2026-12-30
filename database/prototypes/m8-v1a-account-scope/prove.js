// Prototype proofs for the database-enforced AWS account rule (M8 V1-A). Evidence only: nothing runs it.
// Needs a disposable local server bootstrapped by .github/scripts/ci-bootstrap-schema.js; it creates
// and drops its own database, v1a_proto. Usage: node prove.js <port> <scale: 1 = production-like>
/* eslint-disable @typescript-eslint/no-require-imports */
const { Client } = require('pg');
const fs = require('fs'); const path = require('path'); const assert = require('assert');
const port = +process.argv[2]; const scale = +(process.argv[3] || 1);
const cfg = (database) => ({ host: 'localhost', port, user: 'postgres', password: 'postgres', database });
const sqlOf = (f) => fs.readFileSync(path.join(__dirname, f), 'utf8');
const A = '111122223333', B = '123456789012', C = '444455556666', D = '000000000001', E = '000000000002';
const W = { one: '10000000-0000-4000-8000-000000000001', other: '10000000-0000-4000-8000-000000000002', switched: '10000000-0000-4000-8000-000000000003', two: '10000000-0000-4000-8000-000000000004', none: '10000000-0000-4000-8000-000000000005' };
const results = []; const ok = (n, d) => { results.push([n, 'PASS', d]); console.log('PASS', n, '-', d); };
const code = async (p) => { try { await p; return null; } catch (e) { return e.code; } };
(async () => {
  const admin = new Client(cfg('postgres')); await admin.connect();
  await admin.query('DROP DATABASE IF EXISTS v1a_proto'); await admin.query('CREATE DATABASE v1a_proto TEMPLATE platform_portal'); await admin.end();
  const db = new Client(cfg('v1a_proto')); const notices = []; db.on('notice', (n) => notices.push(n.message)); await db.connect();
  await db.query(`CREATE TABLE aws_accounts (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), org_id uuid NOT NULL, role_arn text NOT NULL, account_id varchar(32) NOT NULL,
     nickname varchar(255), external_id varchar(64), region varchar(32), connected_at timestamp DEFAULT now(), status varchar(32),
     CONSTRAINT aws_accounts_org_id_key UNIQUE (org_id), CONSTRAINT aws_accounts_account_id_unique UNIQUE (account_id));
     GRANT SELECT, INSERT, UPDATE ON aws_accounts TO devcontrol;
     GRANT SELECT, INSERT, UPDATE, DELETE ON aws_resources, cost_recommendations, resource_discovery_jobs, risk_score_history TO devcontrol;
     GRANT USAGE ON SCHEMA public TO devcontrol`);
  for (const [k, id] of Object.entries(W)) await db.query(`INSERT INTO organizations (id, name, slug, display_name) VALUES ($1, $2, $2, $2)`, [id, `v1a-${k}`]);
  const connect = (org, acct) => db.query(`INSERT INTO aws_accounts (org_id, role_arn, account_id, status) VALUES ($1, $2, $3, 'active')`, [org, `arn:aws:iam::${acct}:role/x`, acct]);
  await connect(W.one, A); await connect(W.other, B); await connect(W.switched, C); await connect(W.two, D);
  // W.switched was on another account before: only an old job row says so.
  await db.query(`INSERT INTO resource_discovery_jobs (organization_id, status, aws_account_id) VALUES ($1, 'completed', $2)`, [W.switched, '999999999999']);
  const seed = async (org, n) => {
    await db.query(`INSERT INTO aws_resources (organization_id, resource_arn, resource_id, resource_type, region, status, estimated_monthly_cost, updated_at)
      SELECT $1::uuid, 'arn:aws:ec2:us-east-1:*:instance/i-' || g, 'i-' || g, 'ec2', 'us-east-1', 'running', 10, '2026-01-01' FROM generate_series(1, $2::int) g`, [org, n * 17]);
    await db.query(`INSERT INTO cost_recommendations (organization_id, resource_id, resource_type, issue, severity, status, potential_savings) SELECT $1::uuid, 'i-' || g, 'ec2', 'idle', 'HIGH', 'ACTIVE', 5 FROM generate_series(1, $2::int) g`, [org, n * 48]);
    await db.query(`INSERT INTO cost_finding_detections (organization_id, resource_id, issue, outcome) SELECT $1::uuid, 'i-' || g, 'idle', 'unknown' FROM generate_series(1, $2::int) g`, [org, n * 48]).catch((e) => { throw new Error('detections seed: ' + e.message); });
    await db.query(`INSERT INTO cost_analysis_runs (organization_id, status) SELECT $1::uuid, 'completed' FROM generate_series(1, $2::int)`, [org, n * 235]);
    await db.query(`INSERT INTO risk_score_history (organization_id, snapshot_date, overall_score, grade, encryption_score, public_access_score, backup_score, compliance_score, resource_management_score)
      SELECT $1::uuid, DATE '2026-12-30' - g, 80, 'B', 80, 80, 80, 80, 80 FROM generate_series(1, $2::int) g`, [org, Math.min(n * 200, 3000)]);
  };
  for (const org of Object.values(W)) await seed(org, scale);
  await db.query('ANALYZE');
  const count = async (sql, v = []) => +(await db.query(sql, v)).rows[0].n;
  const rowsBefore = await count('SELECT count(*) n FROM aws_resources');
  const shape = async () => (await db.query(`SELECT md5(string_agg(x, '|' ORDER BY x)) h FROM (
     SELECT to_jsonb(r)::text x FROM aws_resources r UNION ALL SELECT to_jsonb(r)::text FROM cost_recommendations r UNION ALL SELECT to_jsonb(r)::text FROM cost_finding_detections r
     UNION ALL SELECT to_jsonb(r)::text FROM cost_analysis_runs r UNION ALL SELECT to_jsonb(r)::text FROM risk_score_history r
     UNION ALL SELECT (to_jsonb(r) - 'aws_account_id')::text FROM resource_discovery_jobs r) s`)).rows[0].h;
  const catalog = async () => (await db.query(`SELECT md5(string_agg(x, '|' ORDER BY x)) h FROM (
     SELECT table_name || column_name || data_type || is_nullable || COALESCE(column_default, '') x FROM information_schema.columns WHERE table_schema = 'public'
     UNION ALL SELECT indexdef FROM pg_indexes WHERE schemaname = 'public' UNION ALL SELECT tablename || policyname || permissive || cmd || COALESCE(qual, '') || COALESCE(with_check, '') FROM pg_policies
     UNION ALL SELECT conrelid::regclass::text || conname || pg_get_constraintdef(oid) FROM pg_constraint WHERE connamespace = 'public'::regnamespace
     UNION ALL SELECT oid::regprocedure::text FROM pg_proc WHERE pronamespace = 'public'::regnamespace) s`)).rows[0].h;
  const dataBefore = await shape(); const catalogBefore = await catalog();

  // Lock wait: three tables each held by its own session, each released before 5 s. Total must be capped.
  const holders = [];
  for (const [i, t] of ['account_security_findings', 'cost_analysis_runs', 'risk_score_history'].entries()) {
    const h = new Client(cfg('v1a_proto')); await h.connect(); await h.query('BEGIN'); await h.query(`LOCK TABLE ${t} IN ACCESS SHARE MODE`);
    holders.push(new Promise((r) => setTimeout(async () => { await h.query('COMMIT'); await h.end(); r(); }, (i + 1) * 3000)));
  }
  let t0 = Date.now(); await db.query('BEGIN'); const blocked = await code(db.query(sqlOf('candidate.sql'))); const waited = Date.now() - t0; await db.query('ROLLBACK'); await Promise.all(holders);
  assert.equal(blocked, '57014'); assert(waited < 5600, `waited ${waited}`); assert.equal(await catalog(), catalogBefore);
  ok('lock cap', `three tables blocked 3/6/9 s: gave up after ${waited} ms, nothing applied`);

  t0 = Date.now(); await db.query('BEGIN'); await db.query(sqlOf('candidate.sql')); const work = Date.now() - t0; t0 = Date.now(); await db.query('COMMIT');
  ok('apply', `${rowsBefore} resources in total; transaction ${work} ms + commit ${Date.now() - t0} ms = exclusive lock time`);
  t0 = Date.now(); await db.query('BEGIN'); await db.query(sqlOf('candidate.sql')); await db.query('COMMIT'); ok('re-run', `idempotent, ${Date.now() - t0} ms`);

  // 4. Backfill
  const by = async (t, org) => (await db.query(`SELECT COALESCE(aws_account_id, 'none') a, count(*)::int n FROM ${t} WHERE organization_id = $1 GROUP BY 1`, [org])).rows;
  for (const t of ['aws_resources', 'cost_recommendations', 'cost_finding_detections', 'cost_analysis_runs', 'risk_score_history']) {
    assert.deepEqual((await by(t, W.one)).map((r) => r.a), [A], t); assert.deepEqual((await by(t, W.switched)).map((r) => r.a), ['none'], t); assert.deepEqual((await by(t, W.none)).map((r) => r.a), ['none'], t);
  }
  assert.equal(await count(`SELECT count(*) n FROM aws_resources WHERE updated_at <> '2026-01-01'`), 0);
  ok('4 backfill', 'single-account workspace attributed; switched and never-connected workspaces unattributed; updated_at unchanged');

  const app = new Client(cfg('v1a_proto')); await app.connect(); await app.query('SET ROLE devcontrol');
  const scope = (org, acct = '') => app.query(`SELECT set_config('app.current_organization_id', $1, false), set_config('app.current_aws_account_id', $2, false)`, [org, acct]);
  const n = async (sql, v) => +(await app.query(sql, v)).rows[0].n;
  const insertRes = (org, arn) => app.query(`INSERT INTO aws_resources (organization_id, resource_arn, resource_id, resource_type, region, status) VALUES ($1, $2, $2, 's3', 'us-east-1', 'x') RETURNING aws_account_id`, [org, arn]);

  // Single account: nothing changes with no account chosen.
  for (const k of ['one', 'other', 'switched', 'none']) { await scope(W[k]); assert.equal(await n('SELECT count(*) n FROM aws_resources'), scale * 17, k); assert.equal(await n('SELECT count(*) n FROM cost_recommendations'), scale * 48, k); }
  ok('single account', 'same row counts as before for connected, switched and never-connected workspaces, no account chosen');

  // 6. Rollback: really committed, then the migration applied again
  await db.query(`UPDATE cost_recommendations SET status = 'DISMISSED' WHERE organization_id = $1 AND resource_id = 'i-1'`, [W.one]);
  await db.query(`UPDATE cost_recommendations SET status = 'ACTIVE' WHERE organization_id = $1 AND resource_id = 'i-1'`, [W.one]);
  const jobs = await count(`SELECT count(*) n FROM resource_discovery_jobs WHERE aws_account_id = '999999999999'`);
  t0 = Date.now(); await db.query('BEGIN'); await db.query(sqlOf('rollback.sql')); await db.query('COMMIT'); const rb = Date.now() - t0;
  assert.equal(await shape(), dataBefore); assert.equal(await catalog(), catalogBefore); assert.equal(await count(`SELECT count(*) n FROM resource_discovery_jobs WHERE aws_account_id = '999999999999'`), jobs);
  await db.query('BEGIN'); await db.query(sqlOf('candidate.sql')); await db.query('COMMIT'); assert.deepEqual((await by('aws_resources', W.one)).map((r) => r.a), [A]);
  ok('6 rollback', `${rb} ms; every row and the whole catalog identical to before the migration, older job accounts kept; migration applies again`);

  // Simulate V1-D: a second connection, and the old one-account keys gone.
  await db.query(`ALTER TABLE aws_accounts DROP CONSTRAINT aws_accounts_org_id_key; ALTER TABLE aws_resources DROP CONSTRAINT aws_resources_organization_id_resource_arn_key; DROP INDEX idx_cost_recommendations_active_identity`);
  await connect(W.two, E); const base = scale * 17;

  // 1. Inserts
  await scope(W.two, D); assert.equal((await insertRes(W.two, 'arn:same')).rows[0].aws_account_id, D);
  await scope(W.two, E); assert.equal((await insertRes(W.two, 'arn:same')).rows[0].aws_account_id, E); await insertRes(W.two, 'arn:only-e');
  assert.equal(await code(app.query(`INSERT INTO aws_resources (organization_id, resource_arn, resource_id, resource_type, region, aws_account_id) VALUES ($1, 'x', 'x', 's3', 'r', $2)`, [W.two, D])), '42501');
  assert.equal(await code(app.query(`INSERT INTO aws_resources (organization_id, resource_arn, resource_id, resource_type, region, aws_account_id) VALUES ($1, 'x', 'x', 's3', 'r', NULL)`, [W.two])), '42501');
  await scope(W.two); assert.equal(await code(insertRes(W.two, 'arn:nobody')), 'DC409');
  ok('1 inserts', 'default stamps the chosen account; same ARN in both accounts; another account or NULL refused (42501); no choice refused (DC409)');

  // 3. Reads
  await scope(W.two, D); assert.equal(await n('SELECT count(*) n FROM aws_resources'), base + 1); assert.equal(await n(`SELECT count(*) n FROM aws_resources WHERE resource_arn = 'arn:only-e'`), 0);
  await scope(W.two, E); assert.equal(await n('SELECT count(*) n FROM aws_resources'), 2);
  await scope(W.two); assert.equal(await code(app.query('SELECT count(*) FROM aws_resources')), 'DC409'); assert.equal(await code(app.query('SELECT * FROM cost_recommendations LIMIT 1')), 'DC409');
  ok('3 reads', 'each account sees and counts only its rows; no choice with two accounts is an error, never a mix');

  // 2. Updates and deletes
  await scope(W.two, E);
  assert.equal((await app.query(`UPDATE aws_resources SET status = 'terminated' WHERE organization_id = $1`, [W.two])).rowCount, 2);
  assert.equal((await app.query(`UPDATE cost_recommendations SET status = 'DISMISSED' WHERE organization_id = $1`, [W.two])).rowCount, 0);
  assert.equal((await app.query(`DELETE FROM cost_recommendations WHERE organization_id = $1`, [W.two])).rowCount, 0);
  assert.equal(await code(app.query(`UPDATE aws_resources SET aws_account_id = $1`, [D])), '42501');
  assert.equal(await count(`SELECT count(*) n FROM aws_resources WHERE organization_id = $1 AND aws_account_id = $2 AND status = 'terminated'`, [W.two, D]), 0);
  const upsert = (org) => app.query(`INSERT INTO aws_resources (organization_id, resource_arn, resource_id, resource_type, region, status) VALUES ($1, 'arn:same', 's', 's3', 'r', 'again')
     ON CONFLICT (organization_id, (COALESCE(aws_account_id, '')), resource_arn) DO UPDATE SET status = EXCLUDED.status RETURNING (xmax = 0) ins`, [org]);
  assert.equal((await upsert(W.two)).rows[0].ins, false); assert.equal(await count(`SELECT count(*) n FROM aws_resources WHERE organization_id = $1 AND status = 'again'`, [W.two]), 1);
  ok('2 updates', 'whole-workspace UPDATE and DELETE touch one account only; a row cannot be moved to another account; upsert updates its own row');

  // 5. Tenant isolation: app role, row security enabled as today, and again FORCED
  for (const forced of [false, true]) {
  if (forced) await db.query('ALTER TABLE aws_resources FORCE ROW LEVEL SECURITY; ALTER TABLE cost_recommendations FORCE ROW LEVEL SECURITY');
  for (const [org, acct] of [[W.one, B], [W.one, C], [W.none, A]]) { await scope(org, acct); assert.equal(await n('SELECT count(*) n FROM aws_resources WHERE organization_id <> $1', [org]), 0); assert.equal(await n('SELECT count(*) n FROM aws_resources WHERE aws_account_id = $1', [acct]), 0); }
  await scope(W.one, A); assert.equal(await code(insertRes(W.other, 'arn:cross')), '42501'); assert.equal((await app.query(`UPDATE aws_resources SET status = 'x' WHERE organization_id = $1`, [W.other])).rowCount, 0);
  await app.query(`SELECT set_config('app.current_organization_id', '', false), set_config('app.current_aws_account_id', $1, false)`, [A]); assert.equal(await n('SELECT count(*) n FROM aws_resources'), 0);
  assert.equal(await code(app.query('ALTER TABLE aws_resources DISABLE ROW LEVEL SECURITY')), '42501'); assert.equal(await code(app.query('DROP POLICY aws_resources_aws_account_scope ON aws_resources')), '42501');
  }
  ok('5 tenant isolation', "row security enabled, then forced: another workspace's account shows none of its rows; no cross-workspace write; the app role cannot remove the rule");

  // Speed
  await scope(W.one); const plan = async (sql) => { let best = 1e9; for (let i = 0; i < 5; i++) best = Math.min(best, (await app.query('EXPLAIN (ANALYZE, FORMAT JSON) ' + sql)).rows[0]['QUERY PLAN'][0]['Execution Time']); return best; };
  const q = `SELECT * FROM aws_resources WHERE organization_id = '${W.one}' AND status <> 'terminated' ORDER BY created_at DESC LIMIT 50`, f = `SELECT sum(potential_savings) FROM cost_recommendations WHERE organization_id = '${W.one}' AND status = 'ACTIVE'`;
  const withRule = [await plan(q), await plan(f)];
  await db.query('BEGIN'); await db.query('DROP POLICY aws_resources_aws_account_scope ON aws_resources; DROP POLICY cost_recommendations_aws_account_scope ON cost_recommendations'); await db.query('COMMIT');
  const without = [await plan(q), await plan(f)];
  ok('speed', `resources ${withRule[0].toFixed(2)} ms with, ${without[0].toFixed(2)} ms without; findings ${withRule[1].toFixed(2)} with, ${without[1].toFixed(2)} without`);
  await app.end();

  await db.end(); const adm = new Client(cfg('postgres')); await adm.connect();
  await adm.query('DROP DATABASE v1a_proto'); await adm.end();
  console.log(`${results.length} checks passed`);
})().catch((e) => { console.error('FAIL', e); process.exit(1); });
