/**
 * The SQL scanner shared by the GitHub App table guard
 * (github-app-table-removals.test.ts), the installer record's inventory
 * (github-app-installer-retention.db.test.ts) and the caller check
 * (github-held-retention-callers.test.ts).
 *
 * It reads SQL text the way the program builds it: TypeScript and JavaScript
 * are parsed, and every string (concatenations folded, template expressions
 * kept as ${...}) is scanned; SQL, shell, Python, YAML and package.json are
 * scanned with comments removed.
 *
 * A tripwire for mistakes, not a security boundary: the database's grants,
 * forced row level security and definer functions are what refuse a write.
 *
 * Not seen:
 *  - SQL built by joining an array, or with +=, .concat() or .replace(): there
 *    is no one expression to fold;
 *  - SQL concat() / concat_ws(), and a verb that is itself a format()
 *    placeholder or a variable in the middle of a statement;
 *  - an interpolated fragment inside a SET value (SET a = 1${more}): only its
 *    own column is read, not what the variable adds;
 *  - SQL split over a shell backslash line break;
 *  - a removal through a view, rule or function the schema half does not know,
 *    and ALTER SCHEMA ... RENAME;
 *  - ONLY (table), with the name in parentheses;
 *  - SQL sent from outside this repository.
 */
import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import ts from 'typescript';

export const REPO_ROOT = path.join(__dirname, '..', '..', '..', '..', '..', '..');

// ─── Reading text ────────────────────────────────────────────────────────────

/** SQL comments removed, single-quoted strings respected. Dollar-quoted bodies are SQL and stay. */
export function withoutSqlComments(sql: string): string {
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
export function stringsOf(file: string, source: string): string[] {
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

export const squash = (s: string) => s.replace(/\s+/g, ' ').trim();

// ─── Reading SQL ─────────────────────────────────────────────────────────────

export interface Clause {
  /** The clause split at its top-level commas (never inside parentheses, brackets, quotes or ${...}). */
  parts: string[];
  /** Where it ends in the text. */
  end: number;
  /** False when the text ran out inside a quote or a parenthesis: what was read can't be trusted. */
  closed: boolean;
}

/**
 * Reads SQL from `from` to the end of the clause: a top-level ';', a ')' that
 * closes something opened before `from`, or a top-level word `stop` accepts.
 * A subquery's own WHERE or FROM, a literal's text and a quoted name never
 * end it; nor does IS [NOT] DISTINCT FROM, or a word after a dot.
 */
export function readClause(sql: string, from: number, stop: RegExp | null = null): Clause {
  const parts: string[] = [];
  const at = (re: RegExp): string | null => {
    re.lastIndex = i;
    return re.exec(sql)?.[0] ?? null;
  };
  const dollarTag = /\$(?:[A-Za-z_]\w*)?\$/y;
  const wordHere = /[A-Za-z_]\w*/y;
  let depth = 0;
  let start = from;
  let i = from;
  let previous = '';
  const done = (end: number, closed = true): Clause => ({ parts: [...parts, sql.slice(start, end)].map((p) => p.trim()).filter(Boolean), end, closed });
  while (i < sql.length) {
    const ch = sql[i];
    const word = at(wordHere);
    const tag = ch === '$' ? at(dollarTag) : null;
    if (word !== null) {
      const distinctFrom = /^from$/i.test(word) && /^distinct$/i.test(previous);
      if (depth === 0 && stop?.test(word) && sql[i - 1] !== '.' && !distinctFrom) return done(i);
      i += word.length;
    } else if (ch === "'") {
      const escapes = /(?:^|\W)e$/i.test(sql.slice(Math.max(0, i - 2), i));
      let close = i + 1;
      while (close < sql.length && sql[close] !== "'") close += escapes && sql[close] === '\\' ? 2 : 1;
      if (close >= sql.length) return done(sql.length, false);
      i = close + 1;
    } else if (ch === '"' || tag !== null) {
      const mark = tag ?? '"';
      const close = sql.indexOf(mark, i + mark.length);
      // No second mark: this one closes what the clause is in (a function body, a shell string).
      if (close < 0) return done(i, depth === 0);
      i = close + mark.length;
    } else if (/[)\]}]/.test(ch) && depth === 0) {
      return done(i);
    } else if (ch === ';' && depth === 0) {
      return done(i);
    } else {
      if (ch === ',' && depth === 0) {
        parts.push(sql.slice(start, i));
        start = i + 1;
      }
      if (/[([{]/.test(ch)) depth += 1;
      if (/[)\]}]/.test(ch)) depth -= 1;
      i += 1;
    }
    if (word !== null) previous = word;
    else if (!/\s/.test(ch)) previous = '';
  }
  return done(sql.length, depth === 0);
}

const IDENT = String.raw`(?:"[^"]+"|[a-zA-Z_]\w*)`;
const QUALIFIED = String.raw`(?:${IDENT}\s*\.\s*)*${IDENT}`;
const ITEM = String.raw`(?:ONLY\s+)?${QUALIFIED}(?:\s*\*)?`;
export const LIST = String.raw`${ITEM}(?:\s*,\s*${ITEM})*`;
const TABLE = String.raw`(?:${IDENT}\s*\.\s*)*"?(?:github|pipeline)_\w+"?`;
const isOurs = (name: string) => /^"?(?:github|pipeline)_\w+"?$/i.test(name.split('.').pop()!.trim().replace(/\s*\*$/, '').replace(/^ONLY\s+/i, ''));
/**
 * A table name that is not written out, whole or in part: interpolated
 * (${t}, "${t}", ${s}.${t}, github_${t}, Python's {t} and %(t)s), formatted
 * (%I, %1$I, %-10s), concatenated, or a shell/psql variable.
 */
const BUILT = String.raw`(?:ONLY\s+)?(?:"?\w+"?\s*\.\s*)?"?(?:\w*\$\{|\w*\{\w*\}|\w*%(?:\d+\$)?-?(?:\d+|\*(?:\d+\$)?)?[IsL]|%\(|(?:(?:github|pipeline)_\w*)?'\s*\|\||\$\w|:[a-zA-Z"'])`;

export interface Removal { form: string; statement: string }

/** The ALTER TABLE actions that remove or rewrite what is stored. A column's DROP DEFAULT / NOT NULL and DROP CONSTRAINT do not. */
const REMOVING_ACTION = new RegExp(String.raw`^(?:DROP\b(?!\s*CONSTRAINT\b)|RENAME\b|SET\s+SCHEMA\b|ALTER\s+(?:COLUMN\s+)?${IDENT}\s*(?:SET\s+DATA\s+)?TYPE\b)`, 'i');
/** The same, anywhere in a statement whose table name can't be read. */
const REMOVING_WORDS = /\b(?:DROP\b(?!\s*(?:CONSTRAINT|DEFAULT|NOT|EXPRESSION|IDENTITY)\b)|RENAME\b|SET\s+SCHEMA\b|TYPE\b)/i;

export function findRemovals(sql: string): Removal[] {
  const out: Removal[] = [];
  const g = (s: string) => new RegExp(s, 'gi');
  const add = (form: string, re: RegExp, keep: (m: RegExpMatchArray) => boolean = () => true) => {
    for (const m of sql.matchAll(re)) if (keep(m)) out.push({ form, statement: squash(m[0]) });
  };
  const rest = (m: RegExpMatchArray) => readClause(sql, m.index! + m[0].length);
  add('delete', g(String.raw`\bDELETE\s+FROM\s+(?:ONLY\s+)?${TABLE}\b[^;]*`));
  add('truncate', g(String.raw`\bTRUNCATE\s+(?:TABLE\s+)?(${LIST})[^;]*`), (m) => m[1].split(',').some((n) => isOurs(n.trim())));
  add('drop table', g(String.raw`\bDROP\s+(?:FOREIGN\s+)?TABLE\s+(?:IF\s+EXISTS\s+)?(${LIST})[^;]*`), (m) => m[1].split(',').some((n) => isOurs(n.trim())));
  for (const m of sql.matchAll(g(String.raw`\bMERGE\s+INTO\s+(?:ONLY\s+)?${TABLE}(?![\w"])`))) {
    const statement = sql.slice(m.index!, rest(m).end);
    if (/\bTHEN\s+DELETE\b/i.test(statement)) out.push({ form: 'merge', statement: squash(statement) });
  }
  for (const m of sql.matchAll(g(String.raw`\bALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?${TABLE}(?![\w"])(?:\s*\*)?`))) {
    const { parts, end } = rest(m);
    if (parts.some((p) => REMOVING_ACTION.test(p))) out.push({ form: 'alter', statement: squash(sql.slice(m.index!, end)) });
  }
  add('built name', g(String.raw`\b(?:DELETE\s+FROM|MERGE\s+INTO)\s+${BUILT}[^;]*`));
  add('built name', g(String.raw`\b(?:TRUNCATE(?:\s+TABLE)?|DROP\s+(?:FOREIGN\s+)?TABLE(?:\s+IF\s+EXISTS)?)\s+(?:${ITEM}\s*,\s*)*${BUILT}[^;]*`));
  add('built name', g(String.raw`\bALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?${BUILT}[^;]*`), (m) => REMOVING_WORDS.test(m[0]));
  add('built verb', g(String.raw`(?:^|;)\s*\$\{[^}]*\}\s+(?:FROM\s+|TABLE\s+)?(?:ONLY\s+)?${TABLE}\b[^;]*`));
  add('drop all', g(String.raw`\bDROP\s+(?:SCHEMA|OWNED|DATABASE)\s+(?:BY\s+)?(?:IF\s+EXISTS\s+)?[^;]*`));
  add('truncate cascade', g(String.raw`\bTRUNCATE\s+[^;]*?\bCASCADE\b`));
  return out;
}

export interface Written { table: string; column: string }

const SET_ENDS = /^(?:where|from|returning)$/i;

/** Columns an UPDATE or an ON CONFLICT DO UPDATE writes on these tables: one entry per (table, column). */
export function findWrittenColumns(sql: string): Written[] {
  const out: Written[] = [];
  const bare = (t: string) => t.split('.').pop()!.trim().replace(/"/g, '');
  const readSet = (table: string, from: number) => {
    const { parts, closed } = readClause(sql, from, SET_ENDS);
    for (const p of parts) {
      const multi = p.match(/^\(([^)]*)\)\s*=/);
      const single = p.match(/^"?(\w+)"?\s*=/);
      for (const c of multi ? multi[1].split(',') : [single ? single[1] : squash(p)]) out.push({ table, column: c.trim().replace(/"/g, '') });
    }
    if (!closed) out.push({ table, column: 'SET list not readable to its end' });
  };
  const after = (m: RegExpMatchArray) => m.index! + m[0].length;
  const UPDATE = String.raw`(?<!\bDO\s)(?<!\bFOR\s)(?<!\bOR\s)\bUPDATE\s+`;
  for (const m of sql.matchAll(new RegExp(String.raw`${UPDATE}(?:ONLY\s+)?(${TABLE})(?:\s*\*)?(?:\s*(?:\bAS\b\s*)?(?!SET\b)(?:"[^"]+"|\b\w+))?\s*\bSET\b`, 'gi'))) readSet(bare(m[1]), after(m));
  for (const m of sql.matchAll(new RegExp(String.raw`\bINSERT\s+INTO\s+(${TABLE})(?![\w"])`, 'gi'))) {
    const statement = sql.slice(0, readClause(sql, after(m)).end);
    const conflict = /\bDO\s+UPDATE\s+SET\b/gi;
    conflict.lastIndex = after(m);
    for (let c = conflict.exec(statement); c; c = conflict.exec(statement)) readSet(bare(m[1]), c.index + c[0].length);
  }
  for (const m of sql.matchAll(new RegExp(String.raw`\bMERGE\s+INTO\s+(?:ONLY\s+)?(${TABLE})(?![\w"])`, 'gi'))) {
    if (/\bUPDATE\s+SET\b/i.test(sql.slice(m.index!, readClause(sql, after(m)).end))) out.push({ table: bare(m[1]), column: 'MERGE' });
  }
  for (const m of sql.matchAll(new RegExp(String.raw`${UPDATE}${BUILT}[^;]*?\bSET\b`, 'gi'))) out.push({ table: 'built name', column: squash(m[0]) });
  // SQL inside a literal (EXECUTE '...'): its own quotes are doubled, so it is read again as the statement it becomes.
  for (const m of sql.matchAll(/'((?:[^']|'')*)'/g)) {
    if (/\b(?:UPDATE|INSERT|MERGE)\b/i.test(m[1])) out.push(...findWrittenColumns(m[1].replace(/''/g, "'")));
  }
  return out;
}

// ─── Reading the repository ──────────────────────────────────────────────────

export interface Source { file: string; texts: string[] }

/** Every tracked source that can send SQL, tests left out, as the SQL-bearing texts it contains. */
export function trackedSources(): Source[] {
  const relevant = /github_|pipeline_|\b(?:DELETE\s+FROM|TRUNCATE|DROP\s+(?:TABLE|SCHEMA|OWNED|DATABASE)|MERGE\s+INTO|(?:CREATE|ALTER)\s+TABLE|UPDATE)\b/i;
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
