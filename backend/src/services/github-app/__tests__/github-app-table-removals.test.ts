/**
 * R2 (R1 review N-5): nothing removes or wipes rows of a GitHub App table
 * without being listed here, with the reason it may.
 *
 * Covers every github_* and pipeline_* table, the ones that exist and any a
 * later migration adds (a new one fails until it is classified below), and
 * every form of removal: DELETE, TRUNCATE and DROP TABLE (any position in a
 * list), MERGE ... DELETE, DROP SCHEMA / OWNED / DATABASE, ALTER TABLE ...
 * DROP COLUMN / RENAME / SET SCHEMA, a table name built at run time, wiping
 * row contents with UPDATE or ON CONFLICT DO UPDATE, and removing a row of a
 * table whose foreign keys cascade into these.
 *
 * The scanner reads SQL text the way the program builds it: TypeScript and
 * JavaScript are parsed, and every string (concatenations folded, template
 * expressions kept as ${...}) is scanned; SQL, shell, Python, YAML and
 * package.json are scanned with comments removed. Not seen: SQL assembled by
 * joining an array, or sent by a tool outside this repository.
 *
 * github-app-installer-retention.db.test.ts stays the installer record's own
 * gate (it also runs every path); this is the wider one.
 */
import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { Pool } from 'pg';
import ts from 'typescript';
import { dbConfig } from './fixtures/db';

const REPO_ROOT = path.join(__dirname, '..', '..', '..', '..', '..');
const D8A = 'database/migrations-admin/202611201200_create_github_app_ingestion.sql';
const D8A_ROLLBACK = 'database/migrations-admin/202611201200_create_github_app_ingestion_rollback.sql';
const R2 = 'database/migrations-admin/202611301200_github_held_delivery_retention.sql';
const R2_ROLLBACK = 'database/migrations-admin/202611301200_github_held_delivery_retention_rollback.sql';
const EVENTS = 'backend/src/repositories/pipeline-events.repository.ts';
const INSTALLATIONS = 'backend/src/repositories/github-installations.repository.ts';
const REPOSITORIES = 'backend/src/repositories/pipeline-repositories.repository.ts';
const LOCAL_SEED = 'dev/local/seed-icp.js';

// ─── The scanner ─────────────────────────────────────────────────────────────

/** SQL comments removed, single-quoted strings respected. Dollar-quoted bodies are SQL and stay. */
function withoutSqlComments(sql: string): string {
  let out = '';
  for (let i = 0; i < sql.length;) {
    if (sql.startsWith('--', i)) {
      const end = sql.indexOf('\n', i);
      i = end < 0 ? sql.length : end;
    } else if (sql.startsWith('/*', i)) {
      const end = sql.indexOf('*/', i + 2);
      i = end < 0 ? sql.length : end + 2;
      out += ' ';
    } else if (sql[i] === "'") {
      const end = sql.indexOf("'", i + 1);
      const stop = end < 0 ? sql.length : end + 1;
      out += sql.slice(i, stop);
      i = stop;
    } else {
      out += sql[i];
      i += 1;
    }
  }
  return out;
}

/** Every string a TypeScript/JavaScript file builds: literals, templates (${...} kept as source), + chains folded. */
function stringsOf(file: string, source: string): string[] {
  const kind = /\.tsx$/.test(file) ? ts.ScriptKind.TSX : /\.[mc]?js$/.test(file) ? ts.ScriptKind.JSX : ts.ScriptKind.TS;
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, false, kind);
  const found: string[] = [];
  const unwrap = (n: ts.Node): ts.Node => (ts.isParenthesizedExpression(n) || ts.isAsExpression(n) ? unwrap(n.expression) : n);
  const text = (raw: ts.Node): string | null => {
    const n = unwrap(raw);
    if (ts.isStringLiteralLike(n)) return n.text;
    if (ts.isTemplateExpression(n)) {
      return n.head.text + n.templateSpans.map((s) => `\${${source.slice(s.expression.pos, s.expression.end).trim()}}${s.literal.text}`).join('');
    }
    if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      const [l, r] = [text(n.left), text(n.right)];
      if (l === null && r === null) return null;
      const or = (t: string | null, side: ts.Node) => t ?? `\${${source.slice(side.pos, side.end).trim()}}`;
      return or(l, n.left) + or(r, n.right);
    }
    return null;
  };
  const visit = (n: ts.Node): void => {
    const t = text(n);
    if (t !== null && !ts.isParenthesizedExpression(n)) {
      found.push(t);
      // Strings inside a template's or chain's expressions are their own.
      const inner = (m: ts.Node): void => {
        const u = unwrap(m);
        if (ts.isTemplateExpression(u)) u.templateSpans.forEach((s) => visit(s.expression));
        else if (ts.isBinaryExpression(u) && u.operatorToken.kind === ts.SyntaxKind.PlusToken) [u.left, u.right].forEach((s) => (text(s) === null ? visit(s) : inner(s)));
      };
      inner(n);
      return;
    }
    ts.forEachChild(n, visit);
  };
  visit(tree);
  return found;
}

const squash = (s: string) => s.replace(/\s+/g, ' ').trim();
const IDENT = String.raw`(?:"[^"]+"|[a-zA-Z_]\w*)`;
const QUALIFIED = String.raw`(?:${IDENT}\s*\.\s*)*${IDENT}`;
const LIST = String.raw`(?:ONLY\s+)?${QUALIFIED}(?:\s*\*)?(?:\s*,\s*(?:ONLY\s+)?${QUALIFIED}(?:\s*\*)?)*`;
const TABLE = String.raw`(?:${IDENT}\s*\.\s*)*"?(?:github|pipeline)_\w+"?`;
const isOurs = (name: string) => /^"?(?:github|pipeline)_\w+"?$/.test(name.split('.').pop()!.trim().replace(/\s*\*$/, '').replace(/^ONLY\s+/i, ''));
/** A table name that is not written out: interpolated, concatenated, formatted, or a shell/psql variable. */
const BUILT = String.raw`(?:ONLY\s+)?(?:"?\w+"?\s*\.\s*)?"?(?:\$\{|%[IsL]|'\s*\|\||\$\w|:[a-zA-Z"'])`;

export interface Removal { form: string; statement: string }

export function findRemovals(sql: string): Removal[] {
  const out: Removal[] = [];
  const add = (form: string, re: RegExp, keep: (m: RegExpMatchArray) => boolean = () => true) => {
    for (const m of sql.matchAll(re)) if (keep(m)) out.push({ form, statement: squash(m[0]) });
  };
  const g = (s: string) => new RegExp(s, 'gi');
  add('delete', g(String.raw`\bDELETE\s+FROM\s+(?:ONLY\s+)?${TABLE}\b[^;]*`));
  add('truncate', g(String.raw`\bTRUNCATE\s+(?:TABLE\s+)?(${LIST})[^;]*`), (m) => m[1].split(',').some((n) => isOurs(n.trim())));
  add('drop table', g(String.raw`\bDROP\s+(?:FOREIGN\s+)?TABLE\s+(?:IF\s+EXISTS\s+)?(${LIST})[^;]*`), (m) => m[1].split(',').some((n) => isOurs(n.trim())));
  add('merge', g(String.raw`\bMERGE\s+INTO\s+(?:ONLY\s+)?${TABLE}\b[^;]*?\bTHEN\s+DELETE\b`));
  add('alter', g(String.raw`\bALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?${TABLE}\s[^;]*?\b(?:DROP\s+COLUMN|RENAME|SET\s+SCHEMA)\b[^;]*`));
  add('built name', g(String.raw`\b(?:DELETE\s+FROM|TRUNCATE(?:\s+TABLE)?|DROP\s+TABLE(?:\s+IF\s+EXISTS)?|MERGE\s+INTO)\s+${BUILT}[^;]*`));
  add('drop all', g(String.raw`\bDROP\s+(?:SCHEMA|OWNED|DATABASE)\s+(?:BY\s+)?(?:IF\s+EXISTS\s+)?[^;]*`));
  add('truncate cascade', g(String.raw`\bTRUNCATE\s+[^;]*?\bCASCADE\b`));
  return out;
}

/** Columns an UPDATE or an ON CONFLICT DO UPDATE writes on these tables: one entry per (table, column). */
export function findWrittenColumns(sql: string): Array<{ table: string; column: string }> {
  const out: Array<{ table: string; column: string }> = [];
  const bare = (t: string) => t.split('.').pop()!.trim().replace(/"/g, '');
  const columns = (table: string, set: string) => {
    // Split the SET list at top-level commas (never inside parentheses, quotes or ${...}).
    let depth = 0;
    let quoted = false;
    let part = '';
    const parts: string[] = [];
    for (const ch of set) {
      if (ch === "'") quoted = !quoted;
      if (!quoted && /[({]/.test(ch)) depth += 1;
      if (!quoted && /[)}]/.test(ch)) depth -= 1;
      if (ch === ',' && depth === 0 && !quoted) {
        parts.push(part);
        part = '';
      } else part += ch;
    }
    parts.push(part);
    for (const p of parts.map((s) => s.trim()).filter(Boolean)) {
      const multi = p.match(/^\(([^)]*)\)\s*=/);
      const single = p.match(/^"?(\w+)"?\s*=/);
      for (const c of multi ? multi[1].split(',') : [single ? single[1] : squash(p)]) out.push({ table, column: c.trim().replace(/"/g, '') });
    }
  };
  const END = String.raw`(?=\bWHERE\b|\bFROM\b(?![^(]*\))|\bRETURNING\b|;|$)`;
  for (const m of sql.matchAll(new RegExp(String.raw`(?<!\bDO\s)(?<!\bFOR\s)(?<!\bOR\s)\bUPDATE\s+(?:ONLY\s+)?(${TABLE})(?:\s+(?:AS\s+)?(?!SET\b)\w+)?\s+SET\s+([\s\S]*?)${END}`, 'gi'))) columns(bare(m[1]), m[2]);
  for (const m of sql.matchAll(new RegExp(String.raw`\bINSERT\s+INTO\s+(${TABLE})\b[^;]*?\bDO\s+UPDATE\s+SET\s+([\s\S]*?)${END}`, 'gi'))) columns(bare(m[1]), m[2]);
  for (const m of sql.matchAll(new RegExp(String.raw`\bMERGE\s+INTO\s+(?:ONLY\s+)?(${TABLE})\b[^;]*?\bUPDATE\s+SET\b`, 'gi'))) out.push({ table: bare(m[1]), column: 'MERGE' });
  for (const m of sql.matchAll(new RegExp(String.raw`(?<!\bDO\s)(?<!\bFOR\s)(?<!\bOR\s)\bUPDATE\s+${BUILT}[^;]*?\bSET\b`, 'gi'))) out.push({ table: 'built name', column: squash(m[0]) });
  return out;
}

interface Source { file: string; texts: string[] }

/** Every tracked source that can send SQL, tests left out, as the SQL-bearing texts it contains. */
function trackedSources(): Source[] {
  const relevant = /github_|pipeline_|\b(?:DELETE\s+FROM|TRUNCATE|DROP\s+(?:TABLE|SCHEMA|OWNED|DATABASE)|MERGE\s+INTO|CREATE\s+TABLE|UPDATE)\b/i;
  return execFileSync('git', ['ls-files'], { cwd: REPO_ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
    .split('\n')
    .filter((f) => /\.(ts|tsx|js|jsx|mjs|cjs|sql|sh|bash|py|ya?ml)$/.test(f) || /(^|\/)(package\.json|Makefile|Dockerfile)$/.test(f))
    .filter((f) => !/(^|\/)(__tests__|__mocks__|node_modules)\//.test(f) && !/\.(test|spec)\.[jt]sx?$/.test(f))
    .filter((f) => fs.existsSync(path.join(REPO_ROOT, f)))
    .map((file) => ({ file, raw: fs.readFileSync(path.join(REPO_ROOT, file), 'utf8') }))
    .filter(({ raw }) => relevant.test(raw))
    .map(({ file, raw }) => ({
      file,
      texts: /\.sql$/.test(file) ? [withoutSqlComments(raw)]
        : /\.(ts|tsx|js|jsx|mjs|cjs)$/.test(file) ? stringsOf(file, raw).map(withoutSqlComments)
          : [raw.replace(/^\s*#.*$/gm, '')],
    }));
}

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
  'built name': ['UPDATE ${lease.key.table} SET'],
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
  ];
  it.each(forms)('%s', (_label, form) => {
    for (const t of T) expect(findRemovals(withoutSqlComments(form(t))).length).toBeGreaterThan(0);
  });

  it.each([
    'DELETE FROM ${table} WHERE id = $1', 'DELETE FROM public.${t}', 'TRUNCATE ${t}', 'DROP TABLE IF EXISTS ${t}', 'MERGE INTO ${t} USING x ON true WHEN MATCHED THEN DELETE',
    "EXECUTE format('DELETE FROM %I', t)", "EXECUTE 'DELETE FROM ' || t", 'psql -c "DELETE FROM $TABLE"', 'DELETE FROM :tbl',
    'DROP SCHEMA public CASCADE', 'DROP OWNED BY devcontrol', 'DROP DATABASE x', 'TRUNCATE organizations CASCADE',
  ])('a built name or a whole-schema removal: %s', (sql) => {
    expect(findRemovals(sql).length).toBeGreaterThan(0);
  });

  it.each([
    'SELECT * FROM pipeline_events', 'DROP FUNCTION public.github_purge_held_deliveries()', 'DELETE FROM deployments WHERE github_repo_id = 1', 'TRUNCATE a, b', 'DROP INDEX pipeline_events_idx',
    'DROP TABLE a', 'INSERT INTO pipeline_events (id) VALUES ($1)', 'ALTER TABLE pipeline_events ENABLE ROW LEVEL SECURITY', 'MERGE INTO github_installations t USING x ON true WHEN MATCHED THEN UPDATE SET a = 1',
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

  it('strings are read as the program builds them: folded, with comments and globs not hiding anything', () => {
    const texts = (code: string) => stringsOf('x.ts', code).map(withoutSqlComments).flatMap(findRemovals).length;
    expect(texts("q('DELETE FROM ' + 'pipeline_events')")).toBe(1);
    expect(texts("q('DELETE FROM ' + table + ' WHERE a')")).toBe(1);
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
