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

/** What is wrong with each statement on the alert tables in `source`; empty when every one is limited. */
function unscoped(source: string): string[] {
  const problems: string[] = [];
  const file = ts.createSourceFile('s.ts', source, ts.ScriptTarget.Latest, true);
  const check = (sql: string, owner: string) => {
    const say = (what: string) => problems.push(`${owner}: ${what}`);
    if (sql.includes('${')) say('a statement is put together from pieces');
    const insertValues = /^\s*INSERT INTO spend_alert\w* \(organization_id, aws_account_id\b[^)]*\)\s*VALUES \(\$1, \$2\b/.test(sql);
    if (insertValues) return;
    // Every table the statement reads or changes, by its alias or alone.
    const uses = [...sql.matchAll(/\b(?:FROM|JOIN|UPDATE)\s+(spend_alert\w*)(?:\s+(?!SET\b|WHERE\b|ON\b|JOIN\b)([a-z]\w*))?/g)].map((m) => m[2] ?? '');
    if (uses.length === 0) say('no table it reads was recognised');
    const limited = (alias: string) => {
      const p = alias ? `\\b${alias}\\.` : '(?<![.\\w])';
      return new RegExp(`${p}organization_id = \\$1`).test(sql)
        && new RegExp(`${p}aws_account_id = \\$2|\\(\\$2::text IS NULL OR ${p}aws_account_id = \\$2\\)`).test(sql);
    };
    // A table joined to a limited one on the alert and the organization is limited with it.
    const joined = (alias: string) => new RegExp(`\\b${alias}\\.alert_id = (\\w+)\\.id AND ${alias}\\.organization_id = \\1\\.organization_id`).exec(sql)?.[1];
    for (const alias of uses) {
      const through = alias ? joined(alias) : undefined;
      if (!limited(alias) && !(through && limited(through))) say(`${alias || 'the table'} is not limited to an organization and an account`);
    }
    if (/\$2::text IS NULL/.test(sql) && !/accountOrAll\(scope\)/.test(owner)) say('covers every account without ALL_ACCOUNTS');
  };
  const visit = (node: ts.Node, fn: string): void => {
    const here = ts.isFunctionDeclaration(node) ? `${node.name?.text} ${/accountOrAll\(scope\)/.test(node.getText(file)) ? 'accountOrAll(scope)' : ''}`.trim() : fn;
    if ((ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateExpression(node)) && TABLE.test(node.getText(file))) {
      check(node.getText(file).slice(1, -1), here);
      return;
    }
    node.forEachChild((c) => visit(c, here));
  };
  visit(file, 'top level');
  return problems;
}

describe('every statement names the organization and the AWS account', () => {
  const source = code(REPOSITORY);

  it('in the repository, and the scan really reads its statements', () => {
    expect(unscoped(source)).toEqual([]);
    expect([...source.matchAll(/client\.query\(/g)].length).toBeGreaterThanOrEqual(12);
    expect(source).not.toMatch(/\bDELETE\b|\bTRUNCATE\b/);
  });

  it.each([
    ['no account', 'SELECT id FROM spend_alerts WHERE organization_id = $1', /spend_alerts|the table is not limited/],
    ['no organization', 'SELECT id FROM spend_alerts WHERE aws_account_id = $2', /not limited/],
    ['no condition at all', 'SELECT count(*) FROM spend_alerts', /not limited/],
    ['the history alone', 'SELECT note FROM spend_alert_events WHERE organization_id = $1 AND alert_id = $3', /not limited/],
    ['a second table left open', 'SELECT 1 FROM spend_alerts a JOIN spend_alert_days d ON d.service = a.service WHERE a.organization_id = $1 AND a.aws_account_id = $2', /d is not limited/],
    ['an update of every account', "UPDATE spend_alerts SET status = 'closed' WHERE organization_id = $1", /not limited/],
    ['an insert without the account first', 'INSERT INTO spend_alerts (organization_id, service) VALUES ($1, $3)', /no table it reads/],
    ['every account, unasked', 'SELECT 1 FROM spend_alerts WHERE organization_id = $1 AND ($2::text IS NULL OR aws_account_id = $2)', /without ALL_ACCOUNTS/],
  ])('a new query with %s is caught', (_name, sql, problem) => {
    const added = `${source}\nexport async function added(client: Queryable, organizationId: string) { return client.query(\`${sql}\`, [organizationId]); }\n`;
    expect(unscoped(added).join('\n')).toMatch(problem);
  });

  it('a statement put together from pieces is caught', () => {
    expect(unscoped('export function f(c: any, w: string) { return c.query(`SELECT 1 FROM spend_alerts WHERE ${w}`); }').join()).toMatch(/from pieces/);
  });

  it('only the repository names the tables; the AI evidence list names them as excluded', () => {
    expect(files(SRC).filter((f) => TABLE.test(code(f)))).toEqual([REPOSITORY, LISTING].sort());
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
