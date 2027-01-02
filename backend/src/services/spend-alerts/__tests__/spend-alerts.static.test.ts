/**
 * Spend alerts, read from the source (Alerts PR 1). The database does not limit the
 * alert tables to the chosen AWS account (founder decision alp-3), so the application
 * must: every statement names the organization and the account, and "every account" is
 * something a caller has to ask for.
 */
import fs from 'fs';
import path from 'path';
import ts from 'typescript';
import { withoutComments } from '../../../__tests__/helpers/source-scan';
import { spendAlertRecordingEnabled } from '../../../config/spend-alerts';

const SRC = path.join(__dirname, '../../..');
const REPOSITORY = 'repositories/spend-alerts.repository.ts';
const LISTING = 'services/ai/evidence/data-sources.ts';
const TABLE = /\bspend_alert(?:s|_recording|_days|_events)\b/;
const code = (rel: string) => withoutComments(fs.readFileSync(path.join(SRC, rel), 'utf8'));
const files = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
  const full = path.join(dir, e.name);
  if (e.isDirectory()) return e.name === '__tests__' ? [] : files(full);
  return e.name.endsWith('.ts') && !e.name.endsWith('.test.ts') ? [path.relative(SRC, full).split(path.sep).join('/')] : [];
});

/**
 * What is wrong with each statement on the alert tables in `source`; empty when every one is
 * limited to one organization and one account.
 *
 * It knows the few shapes the repository uses and refuses everything else, so a statement it
 * can't read fails, harmless or not. A new kind of query needs its shape added here, on purpose:
 *   SELECT list FROM table WHERE scope [AND ...] [ORDER BY ...] [FOR UPDATE OF a]
 *   UPDATE table SET ... WHERE scope [AND ...]
 *   INSERT INTO table (organization_id, aws_account_id, ...) VALUES ($1, $2, ...)
 *   INSERT INTO spend_alert_events (organization_id, alert_id, ...) SELECT ... WHERE scope AND a.id = $3
 * scope is organization_id = $1 AND aws_account_id = $2, first in the WHERE and on the table read.
 * Everything after it is joined by AND: OR is allowed only in the ALL_ACCOUNTS form and in the
 * one condition written out in PERIOD.
 */
/** daysToCompare's own condition, word for word. Its subquery names both again. */
const PERIOD = "( a . status in ( 'active' , 'acknowledged' ) or exists ( select 1 from spend_alert_days r where r . organization_id = $1 and r . aws_account_id = $2 and r . alert_id = a . id and r . usage_day >= $3 :: date ) )";
/** A second table, word for word: an alert's own days, and a list of values. */
const JOINS = [
  'spend_alerts a join spend_alert_days d on d . alert_id = a . id and d . organization_id = a . organization_id',
  'spend_alert_days d join unnest ( $3 :: text [ ] , $4 :: date [ ] ) as w ( service , usage_day ) on w . service = d . service and w . usage_day = d . usage_day',
];
const FUNCTIONS = ['count', 'avg', 'extract', 'to_char', 'any', 'in', 'clock_timestamp'];
const NEVER = ['or', 'union', 'intersect', 'except', 'with', 'select', 'join', 'using', 'having', 'group', 'returning', 'into', 'delete', 'truncate', 'merge', 'copy'];
const TOKEN = /\s*(\$\d+|'[\w-]*'|[a-zA-Z_]\w*|\d+(?:\.\d+)?|::|<=|>=|<>|!=|[=<>(),.*[\]+-])/y;

/** The statement's words, one space between them and in lower case; null when it holds anything unknown (a comment, a quoted name, a second statement...). */
function wordsOf(sql: string): string | null {
  const words: string[] = [];
  const text = sql.trim();
  if (text.includes('--')) return null;
  for (TOKEN.lastIndex = 0; TOKEN.lastIndex < text.length;) {
    const m = TOKEN.exec(text);
    if (!m) return null;
    words.push(m[1].startsWith("'") ? m[1] : m[1].toLowerCase());
  }
  return words.join(' ');
}

/** What is wrong with one statement, run with `first` and `second` as $1 and $2; null when it is one of the shapes above. */
function wrongWith(sql: string, first: string | undefined, second: string | undefined): string | null {
  const text = wordsOf(sql);
  if (text === null) return 'holds something this guard does not read';
  /** Words anywhere but in the forms written out above. */
  const plain = (part: string): string | null => {
    const word = part.split(' ').find((w) => NEVER.includes(w) || w.startsWith('spend_alert'));
    if (word) return `"${word}" is not allowed there`;
    const call = [...part.matchAll(/([a-z_]\w*) \(/g)].find((m) => !FUNCTIONS.includes(m[1]) && !['and', 'not'].includes(m[1]));
    return call ? `${call[1]}() is not a known function` : null;
  };
  /** From the WHERE on: the scope first, on `alias`, then only AND. */
  const where = (part: string, alias: string, all: boolean): string | null => {
    const column = alias ? `${alias} . ` : '';
    const one = `${column}organization_id = $1 and ${column}aws_account_id = $2`;
    const every = `${column}organization_id = $1 and ( $2 :: text is null or ${column}aws_account_id = $2 )`;
    const scope = [one, every].find((s) => part === s || part.startsWith(`${s} and `) || part.startsWith(`${s} order by `));
    if (!scope) return 'is not limited to an organization and an account first';
    if (scope === every && !all) return 'may not cover every account';
    if (scope === every && second !== 'accountOrAll(scope)') return 'covers every account without ALL_ACCOUNTS';
    if (first !== 'organizationId' || (scope === one && second !== 'awsAccountId')) return '$1 and $2 are not the organization and the account';
    return plain(part.slice(scope.length).replace(` and ${PERIOD}`, ''));
  };

  const values = /^insert into spend_alert\w* \( organization_id , aws_account_id((?: , \w+)*) \) values \( \$1 , \$2((?: , (?:\$\d+(?: :: \w+)?|'\w+'))*) \)(?: on conflict \( organization_id , aws_account_id \) do nothing)?(?: returning (?:organization_id|id :: text as id))?$/;
  if (text.startsWith('insert into') && text.includes(' values ')) {
    if (!values.test(text)) return 'is not a known INSERT';
    return first === 'organizationId' && second === 'awsAccountId' ? null : '$1 and $2 are not the organization and the account';
  }
  const event = /^insert into spend_alert_events \( organization_id , alert_id(?: , \w+)* \) select a \. organization_id , a \. id((?: , (?:\$\d+(?: :: \w+)?|'\w+'))*) from spend_alerts a where (.+)$/.exec(text);
  if (event) return where(event[2], 'a', false) ?? (event[2].endsWith(' and a . id = $3') ? null : 'is not about one alert');
  const update = /^update spend_alert\w* set (.+?) where (.+)$/.exec(text);
  if (update) return (/ from /.test(update[1]) ? 'reads a second table' : plain(update[1])) ?? where(update[2], '', false);
  const select = /^select (.+?) from (.+?) where (.+)$/.exec(text.replace('extract ( epoch from ', 'extract ( epoch , '));
  if (!select) return 'is not a shape this guard knows';
  const [, list, source, rest] = select;
  const single = /^spend_alert\w*(?: ([a-z]\w*))?$/.exec(source);
  if (!single && !JOINS.includes(source)) return 'reads from something this guard does not know';
  const alias = single ? single[1] ?? '' : source.split(' ')[1];
  return plain(list) ?? where(rest.replace(/ for update of a$/, ''), alias, true);
}

function unscoped(source: string): string[] {
  const problems: string[] = [];
  const file = ts.createSourceFile('s.ts', source, ts.ScriptTarget.Latest, true);
  const read = new Set<ts.Node>();
  const visit = (node: ts.Node, fn: string): void => {
    const here = ts.isFunctionDeclaration(node) ? node.name?.text ?? fn : fn;
    const say = (what: string) => problems.push(`${here}: ${what}`);
    if (ts.isIdentifier(node) && node.text === 'query') {
      // Only ever client.query(`...`, [...]): never kept, passed on or given a text from elsewhere.
      const access = node.parent;
      const call = ts.isPropertyAccessExpression(access) && access.name === node && ts.isCallExpression(access.parent) && access.parent.expression === access ? access.parent : null;
      const [sql, values] = call?.arguments ?? [];
      if (!sql || !(ts.isStringLiteral(sql) || ts.isNoSubstitutionTemplateLiteral(sql))) say('a statement is put together from pieces, or not written where it runs');
      else {
        read.add(sql);
        const [first, second] = values && ts.isArrayLiteralExpression(values) ? values.elements.map((e) => e.getText(file)) : [];
        const wrong = wrongWith(sql.text, first, second);
        if (wrong) say(wrong);
      }
    }
    if ((ts.isStringLiteralLike(node) || ts.isTemplateExpression(node)) && !read.has(node) && /spend_|\bquery\b/i.test(node.getText(file))) say('a table name or query outside a statement');
    node.forEachChild((c) => visit(c, here));
  };
  visit(file, 'top level');
  return problems;
}

describe('every statement names the organization and the AWS account', () => {
  const source = code(REPOSITORY);
  /** The repository with one more function, which runs `sql` with the right $1 and $2 unless told otherwise. */
  const withQuery = (sql: string, second = 'awsAccountId') =>
    `${source}\nexport async function added(client: Queryable, organizationId: string, awsAccountId: string, scope: AccountScope) { return client.query(${/^[`'"]/.test(sql) ? sql : `\`${sql}\``}, [organizationId, ${second}]); }\n`;
  const ONE = 'organization_id = $1 AND aws_account_id = $2';

  it('in the repository, and the scan really reads its statements', () => {
    expect(unscoped(source)).toEqual([]);
    expect([...source.matchAll(/client\.query\(/g)].length).toBeGreaterThanOrEqual(12);
    expect(source).not.toMatch(/\bDELETE\b|\bTRUNCATE\b/);
  });

  it.each([
    ['a plain read', `SELECT id FROM spend_alerts WHERE ${ONE} AND status = 'active' ORDER BY recorded_at`],
    ['lower case', `select id from spend_alerts a where a.organization_id = $1 and a.aws_account_id = $2`],
  ])('the cases below fail for what they add: %s is allowed', (_name, sql) => {
    expect(unscoped(withQuery(sql))).toEqual([]);
  });

  it.each([
    ['no account', 'SELECT id FROM spend_alerts WHERE organization_id = $1', /not limited/],
    ['no organization', 'SELECT id FROM spend_alerts WHERE aws_account_id = $2', /not limited/],
    ['no condition at all', 'SELECT count(*) FROM spend_alerts', /not a shape/],
    ['the history alone', 'SELECT note FROM spend_alert_events WHERE organization_id = $1 AND alert_id = $3', /not limited/],
    ['a second table left open', 'SELECT 1 FROM spend_alerts a JOIN spend_alert_days d ON d.service = a.service WHERE a.organization_id = $1 AND a.aws_account_id = $2', /reads from something/],
    ['an update of every account', "UPDATE spend_alerts SET status = 'closed' WHERE organization_id = $1", /not limited/],
    ['an insert without the account first', 'INSERT INTO spend_alerts (organization_id, service) VALUES ($1, $3)', /not a known INSERT/],
    ['every account, unasked', 'SELECT 1 FROM spend_alerts WHERE organization_id = $1 AND ($2::text IS NULL OR aws_account_id = $2)', /without ALL_ACCOUNTS/],
    // The independent review's (AR-3).
    ['OR after the two', `SELECT id FROM spend_alerts WHERE ${ONE} OR status = 'active'`, /not limited/],
    ['OR further on', `SELECT id FROM spend_alerts WHERE ${ONE} AND service = $3 OR status = 'active'`, /"or" is not allowed/],
    ['OR around the account', "SELECT id FROM spend_alerts WHERE organization_id = $1 AND (aws_account_id = $2 OR status = 'active')", /not limited/],
    ['a comma join', 'SELECT b.id FROM spend_alerts a, spend_alerts b WHERE a.organization_id = $1 AND a.aws_account_id = $2', /reads from something/],
    ['UNION', `SELECT id FROM spend_alerts WHERE ${ONE} UNION SELECT id FROM spend_alerts WHERE organization_id = $1`, /not limited|"union" is not allowed/],
    ['UNION further on', `SELECT id FROM spend_alerts WHERE ${ONE} AND service = $3 UNION SELECT id FROM spend_alerts`, /"union" is not allowed/],
    ['a subquery with no condition', `SELECT id FROM spend_alerts WHERE ${ONE} AND id IN (SELECT alert_id FROM spend_alert_days)`, /"select" is not allowed/],
    ['a subquery in the list', `SELECT (SELECT count(*) FROM spend_alerts) AS n FROM spend_alerts WHERE ${ONE}`, /not limited|"select" is not allowed|reads from something/],
    ['a subquery to read from', `SELECT id FROM (SELECT * FROM spend_alerts) a WHERE a.organization_id = $1 AND a.aws_account_id = $2`, /reads from something/],
    ['the account only in the SELECT list', 'SELECT aws_account_id = $2 AS mine, id FROM spend_alerts WHERE organization_id = $1', /not limited/],
    ['RETURNING that reads other rows', 'INSERT INTO spend_alerts (organization_id, aws_account_id, service) VALUES ($1, $2, $3) RETURNING (SELECT count(*) FROM spend_alerts)', /not a known INSERT/],
    ['a table name put together from two strings', "'SELECT id FROM spend_' + 'alerts WHERE organization_id = $1'", /from pieces/],
    ['the condition on the wrong table of a LEFT JOIN', `SELECT d.spend FROM spend_alert_days d LEFT JOIN spend_alerts a ON a.id = d.alert_id AND a.organization_id = $1 AND a.aws_account_id = $2`, /not a shape/],
    ['lower-case keywords', 'select id from spend_alerts where organization_id = $1', /not limited/],
    // Other ways to the same mistakes.
    ['the two conditions negated', `SELECT id FROM spend_alerts WHERE NOT (${ONE})`, /not limited/],
    ['a second row', 'INSERT INTO spend_alerts (organization_id, aws_account_id, service) VALUES ($1, $2, $3), ($1, $4, $3)', /not a known INSERT/],
    ['a second statement', `SELECT id FROM spend_alerts WHERE ${ONE}; SELECT id FROM spend_alerts`, /does not read/],
    ['a comment', `SELECT id FROM spend_alerts -- x WHERE ${ONE}`, /does not read/],
    ['a quoted name', `SELECT id FROM "spend_alerts" WHERE ${ONE}`, /does not read/],
    ['UPDATE ... FROM', `UPDATE spend_alerts SET status = b.status FROM spend_alerts b WHERE ${ONE}`, /second table/],
    ['a common table expression', `WITH x AS (SELECT * FROM spend_alerts) SELECT id FROM spend_alerts WHERE ${ONE}`, /not a shape/],
    ['an unknown function', `SELECT query_to_xml($3) FROM spend_alerts WHERE ${ONE}`, /not a known function/],
  ])('a new query with %s is caught', (_name, sql, problem) => {
    expect(unscoped(withQuery(sql)).filter((p) => p.startsWith('added: ')).join('\n')).toMatch(problem);
  });

  it('the right conditions with another value behind them are caught', () => {
    const read = `SELECT id FROM spend_alerts WHERE ${ONE}`;
    for (const second of ['organizationId', 'accountOrAll(scope)', "''"]) expect([second, unscoped(withQuery(read, second)).join()]).toEqual([second, expect.stringMatching(/\$1 and \$2 are not/)]);
    const every = 'SELECT id FROM spend_alerts WHERE organization_id = $1 AND ($2::text IS NULL OR aws_account_id = $2)';
    expect(unscoped(withQuery(every, 'accountOrAll(scope)'))).toEqual([]);
    expect(unscoped(withQuery(every, 'null')).join()).toMatch(/without ALL_ACCOUNTS/);
  });

  it.each([
    ['from pieces', 'export function f(c: any, w: string) { return c.query(`SELECT 1 FROM spend_alerts WHERE ${w}`); }', /from pieces/],
    ['from a table name in a variable', "const T = ['spend', 'alerts'].join('_'); export function f(c: any) { return c.query(`SELECT 1 FROM ${T}`); }", /from pieces/],
    ['somewhere else', "const SQL = 'SELECT 1 FROM spend_alerts'; export function f(c: any) { return c.query(SQL); }", /not written where it runs/],
    ['and run through a name for query', "export function f(c: any) { const { query } = c; return query('SELECT 1'); }", /not written where it runs/],
    ["and run as c['query']", "export function f(c: any, s: string) { return c['query'](s); }", /outside a statement/],
  ])('a statement put together %s is caught', (_name, added, problem) => {
    expect(unscoped(added).join('\n')).toMatch(problem);
  });

  it('only the repository names the tables; the AI evidence list names them as excluded', () => {
    expect(files(SRC).filter((f) => TABLE.test(code(f)))).toEqual([REPOSITORY, LISTING].sort());
    // Nor part of a name, which could be put together: no other file holds a string with "spend_" in it, or one that starts with "_alert".
    const strings = (f: string): string[] => {
      const found: string[] = [];
      const visit = (node: ts.Node): void => {
        if ((ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddleOrTemplateTail(node)) && /\bspend_|^_alert/.test(node.text)) found.push(node.text);
        node.forEachChild(visit);
      };
      visit(ts.createSourceFile(f, code(f), ts.ScriptTarget.Latest, true));
      return found;
    };
    expect(files(SRC).filter((f) => /\bspend_|['"`}]_alert/.test(code(f)) && f !== LISTING && strings(f).length > 0)).toEqual([REPOSITORY]);
    expect([...code(LISTING).matchAll(/^ {2}spend_alert\w+: 'when|^ {2}spend_alert\w+: '[^'\n]*not AI evidence/gm)]).toHaveLength(4);
  });
});

describe('recording stays apart', () => {
  const importers = (module: RegExp) => files(SRC).filter((f) => module.test(code(f))).sort();

  it('only the recorder uses the repository; only the three call points use the recorder; the detector knows nothing of it', () => {
    expect(importers(/from '[./]+(repositories\/)?spend-alerts\.repository'/)).toEqual(['services/spend-alerts/recorder.ts']);
    expect(importers(/from '[./]+(services\/)?spend-alerts\/recorder'/)).toEqual(['jobs/cost-anomaly-daily.job.ts', 'routes/cost-anomalies.routes.ts', 'services/cost-anomalies/piggyback.ts']);
    expect(code('services/cost-anomalies/detector.ts')).not.toMatch(/alert/i);
  });

  it('sends nothing and asks AWS nothing', () => {
    for (const f of ['config/spend-alerts.ts', REPOSITORY, 'services/spend-alerts/recorder.ts', 'services/spend-alerts/rules.ts']) {
      expect([f, /resend|email\.service|nodemailer|aws-sdk|aws-cost|\bfetch\(|axios/i.test(code(f))]).toEqual([f, false]);
    }
  });

  it('the switch is on only for exactly "true", and both ways in ask it first', () => {
    for (const v of [undefined, '', 'TRUE', 'True', '1', 'yes', ' true', 'true ', 'false']) expect([v, spendAlertRecordingEnabled({ SPEND_ALERT_RECORDING_ENABLED: v })]).toEqual([v, false]);
    expect(spendAlertRecordingEnabled({ SPEND_ALERT_RECORDING_ENABLED: 'true' })).toBe(true);
    const recorder = code('services/spend-alerts/recorder.ts');
    expect(recorder).toMatch(/recordSpendAlerts\([^{]*\{\}\): Promise<RecordResult> \{\s*const deps = [^;]+;\s*if \(!deps\.enabled\(\)\) return \{ outcome: 'off' \};/);
    expect(recorder).toMatch(/recordSpendAlertsSoon\([^)]*\): void \{\s*if \(!spendAlertRecordingEnabled\(\)\) return;/);
  });

  it('no file promises that old alerts are deleted (alp-15)', () => {
    const admin = path.join(SRC, '../../database/migrations-admin');
    const all = ['config/spend-alerts.ts', REPOSITORY, 'services/spend-alerts/recorder.ts', 'services/spend-alerts/rules.ts'].map((f) => fs.readFileSync(path.join(SRC, f), 'utf8'))
      .concat(['', '_rollback'].map((s) => fs.readFileSync(path.join(admin, `202701071200_create_spend_alerts${s}.sql`), 'utf8')));
    for (const text of all) expect(text).not.toMatch(/2 years|two years|180 days|30 days|retention/i);
  });
});
