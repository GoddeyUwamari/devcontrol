/**
 * R2 (R1 review N-5): nothing removes or wipes rows of a GitHub App table
 * without being listed here, with the reason it may.
 *
 * Covers every github_* and pipeline_* table, the ones that exist and any a
 * later migration adds (a new one fails until it is classified below), and
 * every form of removal: DELETE, TRUNCATE and DROP TABLE (any position in a
 * list), MERGE ... DELETE, DROP SCHEMA / OWNED / DATABASE, ALTER TABLE ...
 * DROP [COLUMN] / ALTER ... TYPE / RENAME / SET SCHEMA, a table name built at run time, wiping
 * row contents with UPDATE or ON CONFLICT DO UPDATE, and removing a row of a
 * table whose foreign keys cascade into these.
 *
 * The scanner, and what it does not see, is fixtures/sql-scan.ts.
 *
 * github-app-installer-retention.db.test.ts stays the installer record's own
 * gate (it also runs every path); this is the wider one.
 */
import fs from 'fs';
import path from 'path';
import { Pool } from 'pg';
import { dbConfig } from './fixtures/db';
import { findRemovals, findWrittenColumns, LIST, REPO_ROOT, stringsOf, trackedSources, withoutSqlComments } from './fixtures/sql-scan';

const D8A = 'database/migrations-admin/202611201200_create_github_app_ingestion.sql';
const D8A_ROLLBACK = 'database/migrations-admin/202611201200_create_github_app_ingestion_rollback.sql';
const R2 = 'database/migrations-admin/202611301200_github_held_delivery_retention.sql';
const R2_ROLLBACK = 'database/migrations-admin/202611301200_github_held_delivery_retention_rollback.sql';
const EVENTS = 'backend/src/repositories/pipeline-events.repository.ts';
const INSTALLATIONS = 'backend/src/repositories/github-installations.repository.ts';
const REPOSITORIES = 'backend/src/repositories/pipeline-repositories.repository.ts';
const LOCAL_SEED = 'dev/local/seed-icp.js';
const V1A = 'database/migrations-admin/202701031200_add_aws_account_scope.sql';
const V1A_ROLLBACK = 'database/migrations-admin/202701031200_add_aws_account_scope_rollback.sql';
const V1A_CLAIM = 'backend/src/repositories/aws-account-claim.ts';
const V1A_PROTOTYPE = 'dev/prototypes/m8-v1a-account-scope';

// ─── What is allowed, and why ────────────────────────────────────────────────

/** Every github_* / pipeline_* table, and what keeps its rows. A new table fails here until it is added. */
const PROTECTED: Record<string, { devcontrol: string[]; policies: number; why: string }> = {
  github_installations: { devcontrol: ['DELETE', 'INSERT', 'SELECT', 'UPDATE'], policies: 1, why: 'claims: removed only by the disconnect; the mapping foreign key blocks it while repositories are attached' },
  github_install_states: { devcontrol: ['DELETE', 'INSERT', 'SELECT', 'UPDATE'], policies: 1, why: 'install-flow states: only expired ones are swept' },
  pipeline_repositories: { devcontrol: ['INSERT', 'SELECT', 'UPDATE'], policies: 1, why: 'mappings: never removed; devcontrol has no DELETE' },
  pipeline_events: { devcontrol: ['DELETE', 'INSERT', 'SELECT', 'UPDATE'], policies: 1, why: 'events: removed only by R1 retention; installation.created never' },
  github_held_deliveries: { devcontrol: [], policies: 0, why: 'held deliveries: no privilege; only the definer functions below remove rows' },
};

const D8A_PURGE = "DELETE FROM public.github_held_deliveries WHERE delivery_id IN (SELECT delivery_id FROM public.github_held_deliveries "
  + "WHERE received_at < pg_catalog.now() - interval '7 days' AND NOT (event = 'installation' AND action = 'created') ORDER BY received_at LIMIT 5000)";
const ALLOWED: Array<{ file: string; form: string; statement: string; why: string }> = [
  { file: INSTALLATIONS, form: 'delete', statement: "DELETE FROM github_install_states WHERE organization_id = $1 AND expires_at < NOW() - interval '1 day'",
    why: 'states expired more than a day ago, of the organization starting an install' },
  { file: INSTALLATIONS, form: 'delete', statement: 'DELETE FROM github_installations WHERE organization_id = $1 AND installation_id = $2',
    why: 'the disconnect: the organization\'s own claim, after its repositories were detached' },
  { file: EVENTS, form: 'delete',
    statement: 'DELETE FROM pipeline_events WHERE organization_id = $1 AND id = ANY(ARRAY( SELECT id FROM pipeline_events '
      + "WHERE organization_id = $1 AND ${retentionEligibleSql({ cutoff: '$2' })} ORDER BY received_at, id LIMIT $3 FOR UPDATE SKIP LOCKED))",
    why: 'R1 retention: never installation.created, never an unfinished event' },
  { file: D8A, form: 'delete', statement: "DELETE FROM public.github_held_deliveries WHERE installation_id = p_installation_id AND event = 'installation' AND action = 'created'",
    why: 'github_hold_delivery, after a held installation.deleted: the installation is gone and its id never reused' },
  { file: D8A, form: 'delete',
    statement: 'DELETE FROM public.github_held_deliveries h WHERE h.installation_id = p_installation_id RETURNING h.* ) INSERT INTO public.pipeline_events '
      + '(delivery_id, organization_id, installation_id, github_repo_id, event, action, event_key, occurred_at, received_at, held_at, normalizer_version, facts, payload_sha256) '
      + 'SELECT delivery_id, owner_org, installation_id, github_repo_id, event, action, event_key, occurred_at, received_at, received_at, normalizer_version, facts, payload_sha256 '
      + 'FROM taken ON CONFLICT DO NOTHING',
    why: 'github_release_held_deliveries: a move into the claiming organization\'s events' },
  { file: D8A, form: 'delete', statement: D8A_PURGE, why: 'the D8a purge, dropped by R2 (an applied migration is never edited)' },
  ...['pipeline_events', 'pipeline_repositories', 'github_install_states', 'github_installations', 'github_held_deliveries'].map((t) => ({
    file: D8A_ROLLBACK, form: 'drop table', statement: `DROP TABLE public.${t}`, why: 'the manual admin rollback removes the whole GitHub App feature' })),
  { file: R2, form: 'delete',
    statement: 'DELETE FROM public.github_held_deliveries WHERE delivery_id = ANY (ARRAY( SELECT delivery_id FROM public.github_held_deliveries '
      + "WHERE received_at < p_cutoff AND NOT (event = 'installation' AND action = 'created') ORDER BY received_at, delivery_id LIMIT p_limit FOR UPDATE SKIP LOCKED))",
    why: 'R2 purge: older than the passed cutoff (never newer than 168 h), never installation.created, at most 5,000' },
  { file: R2_ROLLBACK, form: 'delete', statement: D8A_PURGE, why: 'the R2 rollback restores the D8a function' },
  // Not these tables, but a name the scanner cannot read, so each is listed.
  { file: 'database/migrations-admin/202610191200_create_multi_region_scan_foundation_rollback.sql', form: 'built name', statement: "DROP TABLE %I', t)",
    why: 'a loop over four literal names, none of them a GitHub App table, each only with that migration\'s marker' },
  { file: 'dev/local/bootstrap.js', form: 'drop all', statement: 'DROP OWNED BY ${APP_ROLE}', why: 'the local stack\'s own database, refused elsewhere; APP_ROLE owns none of these tables' },
  { file: V1A_ROLLBACK, form: 'built name', statement: "ALTER TABLE public.%I DROP COLUMN aws_account_ref', t)",
    why: 'a loop over 13 literal names, none of them a GitHub App table (pinned below); only the column its own migration added' },
  { file: `${V1A_PROTOTYPE}/rollback.sql`, form: 'built name', statement: "ALTER TABLE public.%I DROP COLUMN aws_account_id', t)",
    why: 'evidence kept for reading, never packaged or applied: a loop over the same 13 literal names (pinned below)' },
  ...['DROP DATABASE IF EXISTS v1a_proto', 'DROP DATABASE v1a_proto'].map((statement) => ({
    file: `${V1A_PROTOTYPE}/prove.js`, form: 'drop all', statement, why: 'the database this script itself creates on a disposable local server; nothing runs it' })),
];

/** The columns code may change on an existing row. Never what a delivery said (facts, ids, hashes, times). */
const WRITABLE: Record<string, string[]> = {
  github_installations: ['account_login', 'deleted_at', 'events', 'permissions', 'permissions_state', 'repository_selection', 'suspended_at', 'updated_at'],
  github_install_states: ['consumed_at', 'retry_count', 'verified_at', 'verified_github_user_id', 'verified_installation_id'],
  pipeline_repositories: ['access_state', 'default_branch', 'deploy_rule', 'full_name', 'installation_id', 'last_event_at', 'removed_at', 'service_id', 'updated_at'],
  // ${MARK_EXPIRED_SQL}: the repository's expired mark, pinned below.
  pipeline_events: ['${MARK_EXPIRED_SQL}', 'deployment_id', 'processed_at', 'processing_attempts', 'processing_reason', 'processing_status'],
  github_held_deliveries: [],
  // job-lease code: the key's table is 'aws_scan_leases' or 'job_leases' (a union type), never one of these.
  // ${table}: aws-account-claim.ts, a union type of eight tables, and it returns before any statement for github_* / pipeline_*.
  // public.%I x: the V1-A backfill, a loop over literal names that skips github_* / pipeline_*; and its
  // prototype, evidence that nothing applies: literal names, no skip. All pinned below.
  'built name': ['UPDATE ${lease.key.table} SET', 'UPDATE ${table} SET', 'UPDATE public.%I x SET'],
};

const sources = trackedSources();
const key = (r: { file: string; form: string; statement: string }) => `${r.file} | ${r.form} | ${r.statement}`;

describe('GitHub App tables: nothing removes their rows unlisted', () => {
  it('the scan is not empty: it reads the repositories, migrations and the local seed', () => {
    const files = sources.map((s) => s.file);
    expect(files).toEqual(expect.arrayContaining([D8A, D8A_ROLLBACK, R2, R2_ROLLBACK, EVENTS, INSTALLATIONS, REPOSITORIES, LOCAL_SEED, '.github/workflows/ci.yml']));
    expect(files.length).toBeGreaterThan(200);
  });

  it('every github_* / pipeline_* table any source creates is classified (a new one fails here)', () => {
    const create = /\bCREATE\s+(?:(?:GLOBAL|LOCAL|TEMP|TEMPORARY|UNLOGGED|FOREIGN)\s+)*TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:"?\w+"?\s*\.\s*)?"?((?:github|pipeline)_\w+)/gi;
    const rename = /\bRENAME\s+TO\s+"?((?:github|pipeline)_\w+)/gi;
    const created = new Set(sources.flatMap(({ texts }) => texts.flatMap((t) => [...t.matchAll(create), ...t.matchAll(rename)].map((m) => m[1].toLowerCase()))));
    expect([...created].sort()).toEqual(Object.keys(PROTECTED).sort());
  });

  it('every removal, in any form, is listed word for word', () => {
    const found = sources.flatMap(({ file, texts }) => texts.flatMap((t) => findRemovals(t).map((r) => ({ file, ...r }))))
      // "truncate ${...}" in a React component is Tailwind's class, not SQL (a component sends none).
      .filter((r) => !(r.file.endsWith('.tsx') && r.form === 'built name' && r.statement.startsWith('truncate ')));
    expect(found.map(key).sort()).toEqual(ALLOWED.map(key).sort());
  });

  it('no row contents are wiped: only the listed columns are ever written on an existing row', () => {
    const written = sources.flatMap(({ file, texts }) => texts.flatMap((t) => findWrittenColumns(t).map((w) => ({ file, ...w }))));
    const byTable: Record<string, string[]> = Object.fromEntries(Object.keys(PROTECTED).map((t) => [t, [] as string[]]));
    for (const w of written) byTable[w.table] = [...new Set([...(byTable[w.table] ?? []), w.column])].sort();
    expect(byTable).toEqual(WRITABLE);
    const lease = fs.readFileSync(path.join(REPO_ROOT, 'backend/src/services/scan-lease.ts'), 'utf8').match(/export type LeaseKey =([\s\S]*?);\n\n/)![1];
    expect([...lease.matchAll(/table: '(\w+)'/g)].map((m) => m[1])).toEqual(['aws_scan_leases', 'job_leases']);
    const expired = fs.readFileSync(path.join(REPO_ROOT, EVENTS), 'utf8').match(/const MARK_EXPIRED_SQL = `([^`]*)`/)![1];
    expect(findWrittenColumns(`UPDATE pipeline_events SET ${expired} WHERE true`).map((w) => w.column)).toEqual(['processing_status', 'processing_reason', 'processed_at']);
  });

  it('the account-scope statements with a built name (M8 V1-A) cannot name one: one place each, fixed names, and a skip', () => {
    const read = (file: string) => fs.readFileSync(path.join(REPO_ROOT, file), 'utf8');
    const names = (list: string) => [...list.matchAll(/'(\w+)'/g)].map((m) => m[1]);
    const FILLED = ['account_security_findings', 'aws_resources', 'compliance_scans', 'cost_analysis_runs', 'cost_finding_detections', 'cost_recommendations',
      'framework_evaluation_runs', 'organization_security_hub_state', 'resource_health_evaluation_runs', 'risk_score_history', 'security_hub_findings',
      'soc2_control_evaluations', 'soc2_evidence_observations'];
    // The listed form is only a text, so where it stands is pinned too: a second one elsewhere fails here.
    const writers = (form: string) => sources.filter(({ texts }) => texts.some((t) => findWrittenColumns(t).some((w) => w.table === 'built name' && w.column === form))).map((s) => s.file);
    expect(writers('UPDATE ${table} SET')).toEqual([V1A_CLAIM]);
    expect(writers('UPDATE public.%I x SET')).toEqual([V1A, `${V1A_PROTOTYPE}/candidate.sql`]);

    const claim = read(V1A_CLAIM);
    expect(names(claim.match(/export type ClaimableTable =([\s\S]*?);/)![1])).toEqual(['account_security_findings', 'aws_resources', 'cost_finding_detections',
      'organization_security_hub_state', 'risk_score_history', 'security_hub_findings', 'soc2_control_evaluations', 'soc2_evidence_observations']);
    expect(claim).toMatch(/\): Promise<AccountKeySql> \{\n  if \(\/\^\(github\|pipeline\)_\/i\.test\(table\)\) return '';\n/);

    const backfill = read(V1A).match(/FOREACH t IN ARRAY ARRAY\[([^\]]*)\] LOOP\n(?:\s*--[^\n]*\n)*\s*CONTINUE WHEN t ~ '\^\(github\|pipeline\)_';[\s\S]*?UPDATE public\.%I x SET/)!;
    expect(names(backfill[1]).sort()).toEqual([...FILLED, 'resource_discovery_jobs'].sort());

    const prototype = read(`${V1A_PROTOTYPE}/candidate.sql`).match(/FOREACH t IN ARRAY ARRAY\[([^\]]*)\] LOOP\n[^\n]*UPDATE public\.%I x SET/)!;
    expect(names(prototype[1]).sort()).toEqual([...FILLED, 'resource_discovery_jobs'].sort());

    const rollback = read(V1A_ROLLBACK);
    expect(names(rollback.match(/\badded\s+(?:CONSTANT\s+)?text\[\]\s*:=\s*ARRAY\[([^\]]*)\]/i)![1]).sort()).toEqual(FILLED);
    expect(rollback).toMatch(/FOREACH t IN ARRAY added LOOP\n\s*EXECUTE format\('ALTER TABLE public\.%I DROP COLUMN aws_account_ref', t\);/);
    expect(names(read(`${V1A_PROTOTYPE}/rollback.sql`).match(/ARRAY\[([^\]]*)\] LOOP\n\s*EXECUTE format\('ALTER TABLE/)![1]).sort()).toEqual(FILLED);
  });

  it('rows of the cascading parents (organizations, users) are removed only by the local stack\'s reseed', () => {
    const parent = /\b(?:DELETE\s+FROM\s+(?:ONLY\s+)?|MERGE\s+INTO\s+)(?:"?public"?\s*\.\s*)?"?(organizations|users)"?(?![\w.])/gi;
    const list = new RegExp(String.raw`\b(?:TRUNCATE\s+(?:TABLE\s+)?|DROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?)(${LIST})`, 'gi');
    const removed = sources.flatMap(({ file, texts }) => texts.flatMap((t) => [
      ...[...t.matchAll(parent)].map((m) => `${file} ${m[1].toLowerCase()}`),
      ...[...t.matchAll(list)].flatMap((m) => m[1].split(',').map((n) => n.trim().split('.').pop()!.replace(/"/g, '').toLowerCase())
        .filter((n) => n === 'organizations' || n === 'users').map((n) => `${file} ${n}`)),
    ]));
    expect(removed.sort()).toEqual([`${LOCAL_SEED} organizations`, `${LOCAL_SEED} users`]);
  });
});

describe('the scanner sees every form (and nothing else)', () => {
  const T = ['github_installations', 'github_install_states', 'pipeline_repositories', 'pipeline_events', 'github_held_deliveries', 'github_future_table', 'pipeline_future'];
  const forms: Array<[string, (t: string) => string]> = [
    ['DELETE', (t) => `DELETE FROM ${t} WHERE id = $1`], ['lower case, newlines', (t) => `delete\n  from\n  ${t}`], ['ONLY', (t) => `DELETE FROM ONLY ${t}`],
    ['schema', (t) => `DELETE FROM public.${t}`], ['quoted', (t) => `DELETE FROM "${t}"`], ['quoted schema', (t) => `DELETE FROM "public"."${t}"`],
    ['USING', (t) => `DELETE FROM ${t} USING x`], ['in a CTE', (t) => `WITH d AS (DELETE FROM ${t} RETURNING 1) SELECT 1`],
    ['TRUNCATE', (t) => `TRUNCATE ${t}`], ['TRUNCATE TABLE ONLY', (t) => `TRUNCATE TABLE ONLY public.${t}`], ['TRUNCATE list', (t) => `TRUNCATE users, ${t}, x`],
    ['TRUNCATE CASCADE', (t) => `TRUNCATE "a", "${t}" CASCADE`], ['DROP TABLE', (t) => `DROP TABLE IF EXISTS ${t} CASCADE`], ['DROP list', (t) => `DROP TABLE a, public.${t}`],
    ['MERGE', (t) => `MERGE INTO ${t} t USING x ON true WHEN MATCHED THEN DELETE`], ['MERGE guarded', (t) => `MERGE INTO public.${t} t USING x ON true WHEN NOT MATCHED BY SOURCE AND t.a THEN DELETE`],
    ['drop column', (t) => `ALTER TABLE ${t} DROP COLUMN facts`], ['rename', (t) => `ALTER TABLE public.${t} RENAME TO old`], ['set schema', (t) => `ALTER TABLE ${t} SET SCHEMA x`],
    ['inside plpgsql', (t) => `DO $$ BEGIN EXECUTE 'DELETE FROM ${t}'; END $$`],
    // ALTER TABLE: COLUMN is optional in Postgres, and any action of the list counts.
    ['drop column, COLUMN left out', (t) => `ALTER TABLE ${t} DROP facts`], ['drop column IF EXISTS', (t) => `ALTER TABLE ONLY "${t}" DROP IF EXISTS facts CASCADE`],
    ['drop column, quoted', (t) => `ALTER TABLE ${t} DROP"facts"`],
    ['drop column, second action', (t) => `ALTER TABLE public.${t} ALTER facts SET DEFAULT jsonb_build_object('a', ';', 'b', 2), DROP facts`],
    ['drop column after a DROP CONSTRAINT', (t) => `ALTER TABLE ${t} DROP CONSTRAINT c, DROP COLUMN facts`],
    ['drop column, inside EXECUTE', (t) => `DO $$ BEGIN EXECUTE 'ALTER TABLE ${t} ALTER a SET DEFAULT ''x, y'', DROP facts'; END $$`],
    ['type USING', (t) => `ALTER TABLE ${t} ALTER COLUMN facts TYPE jsonb USING '{}'`], ['type USING, COLUMN left out', (t) => `ALTER TABLE ${t} ALTER facts TYPE jsonb USING '{}'`],
    ['set data type USING, quoted', (t) => `alter table if exists only public."${t}" alter column "facts" set data type jsonb using '{}'::jsonb`],
    ['type USING, after another action', (t) => `ALTER TABLE ${t} ADD COLUMN x int, ALTER facts TYPE jsonb USING (SELECT '{}'::jsonb)`],
    ['type without USING (a time cut to a date)', (t) => `ALTER TABLE ${t} ALTER received_at TYPE date`],
    ['TRUNCATE upper case, *', (t) => `TRUNCATE a, ONLY ${t.toUpperCase()} *, b`], ['TRUNCATE list, schema and quotes', (t) => `TRUNCATE TABLE a, "public"."${t}" RESTART IDENTITY`],
    ['TRUNCATE with an alias (not valid SQL, still seen)', (t) => `TRUNCATE ${t} AS x, y`],
    ['MERGE with a ; in a literal', (t) => `MERGE INTO ${t} t USING (SELECT ';' AS a) x ON true WHEN MATCHED THEN DELETE`],
    ['the verb interpolated', (t) => '${verb} ' + t], ['the verb interpolated, FROM written', (t) => "SELECT 1; ${'DELETE'} FROM public." + t],
  ];
  it.each(forms)('%s', (_label, form) => {
    for (const t of T) expect(findRemovals(withoutSqlComments(form(t))).length).toBeGreaterThan(0);
  });

  it.each([
    'DELETE FROM ${table} WHERE id = $1', 'DELETE FROM public.${t}', 'TRUNCATE ${t}', 'DROP TABLE IF EXISTS ${t}', 'MERGE INTO ${t} USING x ON true WHEN MATCHED THEN DELETE',
    "EXECUTE format('DELETE FROM %I', t)", "EXECUTE 'DELETE FROM ' || t", 'psql -c "DELETE FROM $TABLE"', 'DELETE FROM :tbl',
    'DROP SCHEMA public CASCADE', 'DROP OWNED BY devcontrol', 'DROP DATABASE x', 'TRUNCATE organizations CASCADE',
    // ${t}, at any position and as any part of the name.
    'TRUNCATE deployments, ${t}', 'TRUNCATE TABLE ONLY public.a, "b" *, "${t}"', 'DROP TABLE IF EXISTS a, public.b, ${t} CASCADE', 'DELETE FROM ONLY ${t}', 'DELETE FROM "${t}"',
    'DELETE FROM ${schema}.${t}', 'DELETE FROM github_${t}', 'TRUNCATE a, pipeline_${t}', 'ALTER TABLE ${t} DROP COLUMN facts', 'ALTER TABLE ${t} DROP facts',
    "ALTER TABLE ONLY ${t} ALTER facts TYPE jsonb USING '{}'", 'ALTER TABLE public.${t} RENAME TO old', 'DELETE FROM {t}', 'DELETE FROM %(t)s',
    // format() with numbered, padded and schema placeholders.
    "EXECUTE format('DELETE FROM %1$I', t)", "EXECUTE format('DELETE FROM %2$I.%1$I', t, s)", "EXECUTE format('TRUNCATE a, %1$I', t)", "EXECUTE format('DROP TABLE IF EXISTS public.%1$I CASCADE', t)",
    "EXECUTE format('MERGE INTO %1$I USING x ON true WHEN MATCHED THEN DELETE', t)", "EXECUTE format('ALTER TABLE %1$I DROP COLUMN facts', t)", "EXECUTE format('DELETE FROM %1$s', t)",
    "EXECUTE format('DELETE FROM %-20s', t)", "EXECUTE format('DELETE FROM %1$-20I', t)", "EXECUTE 'DELETE FROM github_' || t",
  ])('a built name or a whole-schema removal: %s', (sql) => {
    expect(findRemovals(sql).length).toBeGreaterThan(0);
  });

  it.each([
    'SELECT * FROM pipeline_events', 'DROP FUNCTION public.github_purge_held_deliveries()', 'DELETE FROM deployments WHERE github_repo_id = 1', 'TRUNCATE a, b', 'DROP INDEX pipeline_events_idx',
    'DROP TABLE a', 'ALTER TABLE pipeline_events DROP CONSTRAINT c, ALTER a DROP NOT NULL, ALTER COLUMN b DROP DEFAULT, ADD COLUMN type text', 'ALTER TABLE deployments DROP COLUMN github_x',
    'ALTER TABLE ${t} ENABLE ROW LEVEL SECURITY', "EXECUTE format('ALTER TABLE %1$I DROP CONSTRAINT %2$I', t, c)", 'TRUNCATE a, b; SELECT ${c} FROM pipeline_events',
    'INSERT INTO pipeline_events (id) VALUES ($1)', 'ALTER TABLE pipeline_events ENABLE ROW LEVEL SECURITY', 'MERGE INTO github_installations t USING x ON true WHEN MATCHED THEN UPDATE SET a = 1',
  ])('not a removal: %s', (sql) => {
    expect(findRemovals(sql)).toEqual([]);
  });

  it('UPDATE, ON CONFLICT and MERGE writes are read column by column', () => {
    const cols = (sql: string) => findWrittenColumns(sql).map((w) => `${w.table}.${w.column}`);
    expect(cols(`UPDATE pipeline_events SET facts = '{}'::jsonb, processed_at = NOW() WHERE id = $1`)).toEqual(['pipeline_events.facts', 'pipeline_events.processed_at']);
    expect(cols(`UPDATE ONLY "public"."github_held_deliveries" AS h SET received_at = LEAST(a, b) RETURNING 1`)).toEqual(['github_held_deliveries.received_at']);
    expect(cols('UPDATE pipeline_events SET (facts, payload_sha256) = (NULL, NULL)')).toEqual(['pipeline_events.facts', 'pipeline_events.payload_sha256']);
    expect(cols(`INSERT INTO github_held_deliveries (a) VALUES (1) ON CONFLICT (a) DO UPDATE SET facts = EXCLUDED.facts`)).toEqual(['github_held_deliveries.facts']);
    expect(cols('UPDATE pipeline_events SET ${X} WHERE a = 1')).toEqual(['pipeline_events.${X}']);
    expect(cols('MERGE INTO pipeline_events t USING x ON true WHEN MATCHED THEN UPDATE SET facts = NULL')).toEqual(['pipeline_events.MERGE']);
    expect(findWrittenColumns('UPDATE ${table} SET a = 1')[0].table).toBe('built name');
    expect(cols('SELECT 1 FROM pipeline_events FOR UPDATE SKIP LOCKED')).toEqual([]);
    expect(cols('UPDATE deployments SET github_repo_id = 1')).toEqual([]);
  });

  // M-1 (R2a review): the SET list was cut at the first WHERE, even inside a subquery or a literal, so a wipe after it was not seen.
  it.each<[string, string, string[]]>([
    ['the reviewer\'s bypass', `UPDATE pipeline_events SET processed_at = (SELECT now() WHERE true), facts = '{}' WHERE true`, ['processed_at', 'facts']],
    ['the same, inside a TypeScript template', 'UPDATE pipeline_events\n  SET processed_at = (SELECT now() WHERE ${cond}),\n      facts = $1\n WHERE id = ${id}', ['processed_at', 'facts']],
    ['FROM inside nested parentheses', `UPDATE pipeline_events SET processed_at = to_timestamp((EXTRACT(epoch FROM now()))), facts = NULL`, ['processed_at', 'facts']],
    ['two levels, WHERE, FROM and commas', `UPDATE pipeline_events SET processing_reason = (SELECT max(a) FROM (SELECT b, a FROM x WHERE a IN (1, 2)) y WHERE true), payload_sha256 = NULL RETURNING id`, ['processing_reason', 'payload_sha256']],
    ['an aggregate FILTER (WHERE ...)', `UPDATE pipeline_events SET processing_attempts = (SELECT count(*) FILTER (WHERE a) FROM x), facts = '{}'`, ['processing_attempts', 'facts']],
    ['WHERE and a comma in a literal', `UPDATE pipeline_events SET processing_reason = 'a where b, c', facts = '{}' WHERE id = $1`, ['processing_reason', 'facts']],
    ['a doubled quote in a literal', `UPDATE pipeline_events SET processing_reason = 'it''s where', facts = '{}' WHERE id = $1`, ['processing_reason', 'facts']],
    ['an escape string', String.raw`UPDATE pipeline_events SET processing_reason = E'it\'s where', facts = '{}' WHERE id = $1`, ['processing_reason', 'facts']],
    ['a dollar-quoted literal', `UPDATE pipeline_events SET processing_reason = $q$ where ; $q$, facts = '{}' WHERE id = $1`, ['processing_reason', 'facts']],
    ['a semicolon in a literal', `UPDATE pipeline_events SET processing_reason = ';', facts = '{}'`, ['processing_reason', 'facts']],
    ['a quoted name', `UPDATE pipeline_events SET processing_reason = "where"."from", facts = '{}'`, ['processing_reason', 'facts']],
    ['a reserved word after a dot', `UPDATE pipeline_events SET processing_reason = r.where, processed_at = r.from, facts = '{}' WHERE id = $1`, ['processing_reason', 'processed_at', 'facts']],
    ['IS DISTINCT FROM', `UPDATE pipeline_events SET processing_attempts = (a IS NOT DISTINCT FROM b)::int, processed_at = b IS DISTINCT FROM c, facts = '{}' FROM x`, ['processing_attempts', 'processed_at', 'facts']],
    ['an array', `UPDATE pipeline_events SET processing_reason = (ARRAY['a', 'b'])[1], facts = '{}'`, ['processing_reason', 'facts']],
    ['several columns from a subquery', `UPDATE pipeline_events SET (processed_at, facts) = (SELECT now(), '{}' WHERE true), received_at = now() WHERE true`, ['processed_at', 'facts', 'received_at']],
    ['in a CTE, ended by its own parenthesis', `WITH u AS (UPDATE pipeline_events SET processed_at = (SELECT 1 WHERE true), facts = '{}') SELECT 1, 2`, ['processed_at', 'facts']],
    ['ON CONFLICT, after a ; in a literal', `INSERT INTO pipeline_events (a) VALUES (';') ON CONFLICT (a) DO UPDATE SET processed_at = (SELECT now() WHERE true), facts = EXCLUDED.facts WHERE true`, ['processed_at', 'facts']],
    ['inside EXECUTE, its quotes doubled', `DO $$ BEGIN EXECUTE 'UPDATE pipeline_events SET processing_reason = ''a where b'', facts = ''{}'''; END $$`, ['processing_reason', 'processing_reason', 'facts']],
    ['a quoted alias and *', `UPDATE ONLY "pipeline_events" * AS "where" SET facts = '{}'`, ['facts']],
    ['no space around a quoted name', `UPDATE "pipeline_events"SET"facts"= '{}'`, ['facts']],
  ])('a SET list is read to its own end: %s', (_label, sql, columns) => {
    expect(findWrittenColumns(sql)).toEqual(columns.map((column) => ({ table: 'pipeline_events', column })));
  });

  it('a SET list that never ends is reported, not trusted', () => {
    expect(findWrittenColumns(`UPDATE pipeline_events SET processed_at = (SELECT 1`).map((w) => w.column)).toEqual(['processed_at', 'SET list not readable to its end']);
    expect(findWrittenColumns(`UPDATE pipeline_events SET processed_at = 'a`).map((w) => w.column)).toEqual(['processed_at', 'SET list not readable to its end']);
  });

  it.each(['UPDATE ${t} SET a = 1', 'UPDATE "${t}" SET a = 1', 'UPDATE ${s}.${t} x SET a = 1', 'UPDATE github_${t} SET a = 1', "EXECUTE format('UPDATE %1$I SET facts = NULL', t)"])('an UPDATE of a built name: %s', (sql) => {
    expect([...new Set(findWrittenColumns(sql).map((w) => w.table))]).toEqual(['built name']);
  });

  it('strings are read as the program builds them: folded, with comments and globs not hiding anything', () => {
    const texts = (code: string) => stringsOf('x.ts', code).map(withoutSqlComments).flatMap(findRemovals).length;
    expect(texts("q('DELETE FROM ' + 'pipeline_events')")).toBe(1);
    expect(texts("q('DELETE FROM ' + table + ' WHERE a')")).toBe(1);
    expect(texts("q('TRUNCATE deployments, ' + table)")).toBe(1);
    expect(texts('q(`TRUNCATE deployments, ${table}`)')).toBe(1);
    expect(texts('q(`${verb} pipeline_events`)')).toBe(1);
    expect(texts('q(`DELETE FROM ${TABLES.events} WHERE a`)')).toBe(1);
    expect(texts("const glob = 'a/**/b'; q(`DELETE /* x */ FROM pipeline_events`); const g2 = 'c/**/d'; // */")).toBe(1);
    expect(texts('q(`${cond ? "DELETE FROM github_installations" : ""}`)')).toBeGreaterThan(0);
    expect(texts('/* DELETE FROM pipeline_events */ // DELETE FROM pipeline_events\nconst a = 1;')).toBe(0);
    expect(texts('q(`SELECT 1 -- DELETE FROM pipeline_events\n`)')).toBe(0);
    expect(withoutSqlComments("SELECT '--' ; DELETE FROM pipeline_events")).toContain('DELETE FROM pipeline_events');
  });
});

describe('the schema itself', () => {
  const pool = new Pool({ ...dbConfig(), max: 1 });
  afterAll(() => pool.end());

  it('exactly the classified tables, row level security forced, exact policies and devcontrol privileges, nothing for PUBLIC', async () => {
    const { rows } = await pool.query(`
      SELECT c.relname AS t, c.relrowsecurity AND c.relforcerowsecurity AS forced,
             (SELECT count(*)::int FROM pg_policy p WHERE p.polrelid = c.oid) AS policies,
             ARRAY(SELECT x FROM unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) x WHERE has_table_privilege('devcontrol', c.oid, x) ORDER BY x) AS devcontrol,
             -- Not "no other role": other suites grant ALL TABLES to throwaway roles of their own.
             (SELECT count(*)::int FROM aclexplode(c.relacl) a WHERE a.grantee = 0) AS public
        FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p', 'f') AND c.relname ~ '^(github|pipeline)_' ORDER BY 1`);
    expect(rows).toEqual(Object.keys(PROTECTED).sort().map((t) => ({ t, forced: true, policies: PROTECTED[t].policies, devcontrol: PROTECTED[t].devcontrol, public: 0 })));
  });

  it('exactly the known foreign keys into and out of them, with their delete actions (a new cascade fails here)', async () => {
    const { rows } = await pool.query(`
      SELECT conrelid::regclass || ' -> ' || confrelid::regclass || ' ' || CASE confdeltype WHEN 'a' THEN 'no action' WHEN 'c' THEN 'cascade' WHEN 'n' THEN 'set null' ELSE confdeltype::text END AS fk
        FROM pg_constraint WHERE contype = 'f' AND ((conrelid::regclass)::text ~ '^(github|pipeline)_' OR (confrelid::regclass)::text ~ '^(github|pipeline)_') ORDER BY 1`);
    expect(rows.map((r) => r.fk).sort()).toEqual([
      'github_install_states -> organizations cascade', 'github_install_states -> users cascade',
      'github_installations -> organizations cascade', 'github_installations -> users set null',
      'pipeline_events -> deployments set null', 'pipeline_events -> organizations cascade',
      'pipeline_repositories -> github_installations no action', 'pipeline_repositories -> organizations cascade', 'pipeline_repositories -> services set null',
    ]);
  });

  it('exactly the known triggers, no rules, and only the known functions delete from them', async () => {
    const triggers = (await pool.query(`SELECT tgrelid::regclass || ' ' || tgname AS t, (tgtype & 8) <> 0 AS on_delete, (tgtype & 32) <> 0 AS on_truncate FROM pg_trigger
      WHERE NOT tgisinternal AND (tgrelid::regclass)::text ~ '^(github|pipeline)_' ORDER BY 1`)).rows;
    expect(triggers.map((r) => r.t).sort()).toEqual(['github_install_states demo_workspace_refuse_row', 'github_installations demo_workspace_refuse_row',
      'pipeline_events demo_workspace_refuse_row', 'pipeline_repositories demo_workspace_refuse_row', 'pipeline_repositories pipeline_repositories_service_same_org']);
    expect(triggers.filter((r) => r.on_delete || r.on_truncate)).toEqual([]);
    expect((await pool.query(`SELECT count(*)::int AS n FROM pg_rewrite WHERE (ev_class::regclass)::text ~ '^(github|pipeline)_'`)).rows[0].n).toBe(0);
    const bodies = (await pool.query<{ f: string; src: string }>(`SELECT p.oid::regprocedure::text AS f, p.prosrc AS src FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.prokind IN ('f', 'p') ORDER BY 1`)).rows;
    expect(bodies.filter((b) => findRemovals(withoutSqlComments(b.src)).length > 0).map((b) => b.f)).toEqual([
      'github_hold_delivery(uuid,bigint,text,text,bigint,text,timestamp with time zone,smallint,jsonb,text)',
      'github_purge_held_deliveries(timestamp with time zone,integer)',
      'github_release_held_deliveries(bigint)']);
  });
});
