/**
 * R2a (ruling D4; review L-3): nothing calls github_purge_held_deliveries or
 * its dry run github_count_purgeable_held_deliveries. The job wiring is R2b,
 * which changes this file on purpose.
 *
 * Read from the repository itself: every tracked file that is not a test or a
 * document (application code, jobs, scripts, workflows, package.json,
 * migrations), and, in the database, every function, view, rule and trigger.
 * That the scheduled runs send neither name is run for real in
 * github-app-installer-retention.db.test.ts.
 */
import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { Pool } from 'pg';
import { dbConfig } from './fixtures/db';
import { REPO_ROOT, stringsOf, withoutSqlComments } from './fixtures/sql-scan';

const NAMES = ['github_purge_held_deliveries', 'github_count_purgeable_held_deliveries'] as const;
const DEFINING = [
  'database/migrations-admin/202611201200_create_github_app_ingestion.sql',
  'database/migrations-admin/202611201200_create_github_app_ingestion_rollback.sql',
  'database/migrations-admin/202611301200_github_held_delivery_retention.sql',
  'database/migrations-admin/202611301200_github_held_delivery_retention_rollback.sql',
];

/** Every tracked text file but tests and documents: what could run or send a call. */
function runnableFiles(): string[] {
  return execFileSync('git', ['ls-files'], { cwd: REPO_ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
    .split('\n')
    .filter((f) => f && !/(^|\/)(__tests__|__mocks__|node_modules)\//.test(f) && !/\.(test|spec)\.[jt]sx?$/.test(f))
    .filter((f) => !/\.(md|mdx|txt|png|jpe?g|gif|svg|ico|webp|pdf|woff2?|ttf|eot|mp4|lock)$/i.test(f))
    .filter((f) => fs.statSync(path.join(REPO_ROOT, f), { throwIfNoEntry: false })?.isFile());
}

/** The text of a file that can run: comments out; TypeScript and JavaScript as the strings they build. */
function runnable(file: string, raw: string): string[] {
  if (/\.sql$/.test(file)) return [withoutSqlComments(raw)];
  if (/\.(ts|tsx|js|jsx|mjs|cjs)$/.test(file)) return stringsOf(file, raw);
  return [raw.replace(/^\s*#.*$/gm, '')];
}

/** A mention of either function, its name whole or with a part interpolated. Not github_release_held_deliveries, not the table. */
const MENTION = /github_purge_held|purgeable_held|purge\w*held_deliver|\$\{[^}]*\}\w*held_deliveries|(?:github|purge|count)_\w*\$\{[^}]*\}\w*(?:held|deliver|\s*\()|held_\$\{/i;

/** Calls in SQL text: the name with "(", where it is not "FUNCTION name(", the name in a string that identifies it, or an error message. */
function calls(sql: string): string[] {
  return NAMES.flatMap((name) => [...sql.replace(/\bRAISE\s+EXCEPTION\s+'(?:[^']|'')*'/gi, '').matchAll(new RegExp(String.raw`([\w']+|\S)?\s*(?:"?public"?\s*\.\s*)?"?${name}"?\s*\(`, 'gi'))]
    .filter((m) => !/^(?:function|'|\))$/i.test(m[1] ?? ''))
    .map((m) => m[0].replace(/\s+/g, ' ').trim()));
}

describe('R2a: the held-delivery purge and its dry run have no caller', () => {
  const files = runnableFiles();
  const mentions = files.flatMap((file) => {
    const raw = fs.readFileSync(path.join(REPO_ROOT, file), 'utf8');
    if (!/held|purge|deliver/i.test(raw)) return [];
    return runnable(file, raw).filter((t) => MENTION.test(t)).map((text) => ({ file, text }));
  });

  it('the scan reads the job, the code it runs, the server that starts it, scripts and workflows', () => {
    expect(files).toEqual(expect.arrayContaining([
      'backend/src/server.ts', 'backend/src/jobs/github-app-events.job.ts', 'backend/src/services/github-app/retention.ts', 'backend/src/services/github-app/retry.ts',
      'backend/src/repositories/pipeline-events.repository.ts', 'backend/src/repositories/github-installations.repository.ts',
      '.github/workflows/ci.yml', 'package.json', 'backend/package.json', ...DEFINING]));
    // Every scheduled job, whatever it is called, wherever it lives.
    const scheduling = files.filter((f) => /\.ts$/.test(f) && /\bcron\.schedule\(/.test(fs.readFileSync(path.join(REPO_ROOT, f), 'utf8')));
    expect(scheduling).toEqual(expect.arrayContaining(['backend/src/jobs/github-app-events.job.ts']));
    expect(scheduling.length).toBeGreaterThanOrEqual(8);
  });

  it('no application code, job, script, workflow or other migration names either function, whole or built', () => {
    expect([...new Set(mentions.map((m) => m.file))].sort()).toEqual(DEFINING);
  });

  it('the defining migrations create, grant, comment and drop them; they never call them', () => {
    for (const { file, text } of mentions.filter((m) => DEFINING.includes(m.file))) expect({ file, calls: calls(text) }).toEqual({ file, calls: [] });
  });

  it('no function, view, rule, trigger or policy of the database calls either', async () => {
    const pool = new Pool({ ...dbConfig(), max: 1 });
    try {
      const read = () => pool.query<{ what: string; src: string }>(`
        SELECT what, coalesce(src, '') AS src FROM (
        SELECT 'function ' || p.oid::regprocedure AS what, p.prosrc AS src FROM pg_proc p
         WHERE p.pronamespace NOT IN ('pg_catalog'::regnamespace, 'information_schema'::regnamespace) AND p.prokind IN ('f', 'p')
        UNION ALL SELECT 'rule ' || r.rulename || ' on ' || r.ev_class::regclass, pg_get_ruledef(r.oid) FROM pg_rewrite r JOIN pg_class c ON c.oid = r.ev_class
         WHERE c.relnamespace NOT IN ('pg_catalog'::regnamespace, 'information_schema'::regnamespace)
        UNION ALL SELECT 'trigger ' || t.tgname, pg_get_triggerdef(t.oid) FROM pg_trigger t WHERE NOT t.tgisinternal
        UNION ALL SELECT 'policy ' || polname, coalesce(pg_get_expr(polqual, polrelid), '') || coalesce(pg_get_expr(polwithcheck, polrelid), '') FROM pg_policy
        UNION ALL SELECT 'default ' || adrelid::regclass, pg_get_expr(adbin, adrelid) FROM pg_attrdef) x`);
      // Once more if another suite dropped an object between listing it and reading it (shared database).
      const { rows } = await read().catch(read);
      // Not vacuous: the functions themselves are in what was read.
      for (const name of NAMES) expect(rows.some((r) => r.what.startsWith(`function ${name}(`))).toBe(true);
      expect(rows.filter((r) => MENTION.test(withoutSqlComments(r.src))).map((r) => r.what)).toEqual([]);
    } finally {
      await pool.end();
    }
  });
});

describe('the caller scan sees a call however it is written', () => {
  const seen = (file: string, text: string) => runnable(file, text).some((t) => MENTION.test(t));
  const PURGE = NAMES[0];
  const COUNT = NAMES[1];

  it.each<[string, string, string]>([
    ['the count in a query', 'x.ts', `client.query('SELECT * FROM ${COUNT}($1)', [cutoff])`],
    ['the purge in a query', 'x.ts', `client.query(\`SELECT ${PURGE}($1, $2)\`)`],
    ['schema-qualified', 'x.ts', `q('SELECT public.${COUNT}($1)')`],
    ['a constant used later', 'x.ts', `const FN = '${COUNT}'; q('SELECT * FROM ' + FN + '($1)')`],
    ['a concatenated name', 'x.ts', `q('SELECT github_count_' + 'purgeable_held_deliveries($1)')`],
    ['an interpolated part', 'x.ts', 'q(`SELECT github_${kind}_held_deliveries($1)`)'],
    ['an interpolated start', 'x.ts', 'q(`SELECT ${prefix}_held_deliveries($1)`)'],
    ['an interpolated end', 'x.ts', 'q(`SELECT github_purge_${what}($1)`)'],
    ['a shell script', 'x.sh', `psql -c "SELECT ${PURGE}(now(), 1)"`],
    ['a workflow', 'x.yml', `run: psql -c 'SELECT * FROM ${COUNT}(now())'`],
    ['package.json', 'package.json', `{"scripts": {"p": "psql -c 'SELECT ${PURGE}(now(), 1)'"}}`],
    ['a migration', 'x.sql', `SELECT cron.schedule('p', '0 3 * * *', 'SELECT ${PURGE}(now(), 1)');`],
  ])('%s', (_label, file, text) => {
    expect(seen(file, text)).toBe(true);
  });

  it.each<[string, string, string]>([
    ['a comment', 'x.ts', `// ${PURGE} stays uncalled\nconst a = 1; /* ${COUNT}() */`], ['the release function', 'x.ts', "q('SELECT github_release_held_deliveries($1)')"],
    ['the table', 'x.ts', "q('SELECT 1 FROM github_held_deliveries')"], ['a SQL comment', 'x.sql', `-- ${COUNT}\nSELECT 1;`],
  ])('not a call: %s', (_label, file, text) => {
    expect(seen(file, text)).toBe(false);
  });

  it('a call inside a defining migration is told from the definition', () => {
    for (const name of NAMES) {
      for (const sql of [`SELECT ${name}(now())`, `PERFORM public.${name}(now(), 1)`, `x := ${name}(now())`, `SELECT * FROM ${name} (now())`, `EXECUTE 'SELECT ${name}(now())'`, `SELECT 1, ${name}(now())`]) {
        expect(calls(sql)).toHaveLength(1);
      }
      for (const sql of [`CREATE FUNCTION public.${name}(a int)`, `DROP FUNCTION ${name}()`, `REVOKE ALL ON FUNCTION public.${name}(INTEGER) FROM PUBLIC`, `x CONSTANT TEXT := 'public.${name}(timestamptz)'`]) {
        expect(calls(sql)).toEqual([]);
      }
    }
  });
});
