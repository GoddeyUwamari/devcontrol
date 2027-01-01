/**
 * A workspace with two AWS accounts, as after V1-D, for the V1-B suites (M8). Not a test file.
 *
 * Today's keys allow one connection per workspace and one row per natural key, so
 * allowTwoAccounts() takes them off and restoreKeys() puts them back: a suite that uses it is
 * serial (jest.serial-files.js). The application's pool runs as a role like devcontrol, so
 * row level security applies: call useAppRole() before anything loads config/database.
 */
import { Pool } from 'pg';

/** Placeholders, never real accounts. */
export const A = '111122223333';
export const B = '123456789012';
export const C = '444455556666';
export const roleArn = (account: string) => `arn:aws:iam::${account}:role/DevControlRole`;

const KEYED = ['aws_resources', 'cost_recommendations', 'cost_finding_detections', 'account_security_findings', 'security_hub_findings',
  'organization_security_hub_state', 'soc2_evidence_observations', 'soc2_control_evaluations', 'risk_score_history'];

/** Every pool made from now on runs as `role`. Returns what puts the setting back. */
export function useAppRole(role: string): () => void {
  const saved = process.env.PGOPTIONS;
  process.env.PGOPTIONS = `-c role=${role}`; // read by node-pg when config/database builds its pool
  return () => {
    if (saved === undefined) delete process.env.PGOPTIONS;
    else process.env.PGOPTIONS = saved;
  };
}

export class TwoAccountFixture {
  readonly admin: Pool;
  readonly orgs: string[] = [];
  private keys: { t: string; name: string; constraint: boolean; def: string }[] = [];

  constructor(private readonly role: string) {
    this.admin = new Pool({
      max: 2,
      host: process.env.DB_HOST || 'localhost', port: parseInt(process.env.DB_PORT || '5432'), database: process.env.DB_NAME || 'platform_portal',
      user: process.env.DB_USER || 'postgres', password: process.env.DB_PASSWORD || 'postgres', options: '-c role=none',
    });
  }

  async createRole(): Promise<void> {
    const { admin, role } = this;
    await admin.query(`CREATE ROLE ${role} NOLOGIN NOSUPERUSER NOBYPASSRLS`);
    await admin.query(`GRANT USAGE ON SCHEMA public TO ${role}`);
    await admin.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${role}`);
    await admin.query(`GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO ${role}`);
    await admin.query(`GRANT EXECUTE ON FUNCTION current_aws_account_scope(), current_aws_account_ref(), aws_account_scope_is_sole(), aws_account_is_of_workspace(varchar) TO ${role}`);
  }

  async allowTwoAccounts(): Promise<void> {
    await this.admin.query('DELETE FROM aws_accounts WHERE account_id = ANY($1)', [[A, B, C]]);
    this.keys = (await this.admin.query(`
      SELECT i.indrelid::regclass::text AS t, i.indexrelid::regclass::text AS name, c.oid IS NOT NULL AS constraint,
             COALESCE(pg_get_constraintdef(c.oid), pg_get_indexdef(i.indexrelid)) AS def
        FROM pg_index i LEFT JOIN pg_constraint c ON c.conindid = i.indexrelid AND c.contype IN ('p', 'u') AND c.conrelid = i.indrelid
       WHERE i.indisunique AND pg_get_indexdef(i.indexrelid) !~ '\\((id|id, organization_id)\\)' AND pg_get_indexdef(i.indexrelid) !~ 'aws_account_ref'
         AND i.indrelid::regclass::text = ANY($1)`, [KEYED])).rows;
    if (this.keys.length !== KEYED.length) throw new Error(`expected ${KEYED.length} keys without the account, found ${this.keys.length}`);
    for (const key of this.keys) await this.admin.query(key.constraint ? `ALTER TABLE ${key.t} DROP CONSTRAINT ${key.name}` : `DROP INDEX ${key.name}`);
    await this.admin.query('ALTER TABLE aws_accounts DROP CONSTRAINT aws_accounts_org_id_key');
  }

  /** Deletes the workspaces, then puts every key back. */
  async cleanup(): Promise<void> {
    await this.admin.query('DELETE FROM organizations WHERE id = ANY($1)', [this.orgs]);
    await this.admin.query('DELETE FROM aws_accounts WHERE org_id = ANY($1)', [this.orgs]);
    for (const key of this.keys) await this.admin.query(key.constraint ? `ALTER TABLE ${key.t} ADD CONSTRAINT ${key.name} ${key.def}` : key.def);
    if (this.keys.length > 0) await this.admin.query('ALTER TABLE aws_accounts ADD CONSTRAINT aws_accounts_org_id_key UNIQUE (org_id)');
    this.keys = [];
  }

  async end(): Promise<void> {
    try {
      await this.admin.query(`DROP OWNED BY ${this.role}`);
      await this.admin.query(`DROP ROLE ${this.role}`);
    } finally {
      await this.admin.end();
    }
  }

  async workspace(tier = 'free'): Promise<string> {
    const name = `v1b-${process.pid}-${Date.now()}-${this.orgs.length}`;
    const { rows } = await this.admin.query(
      `INSERT INTO organizations (name, slug, display_name, subscription_tier, subscription_status) VALUES ($1, $1, $1, $2, 'active') RETURNING id::text AS id`, [name, tier]);
    this.orgs.push(rows[0].id);
    return rows[0].id;
  }

  /** Connects an account; returns the connection ID (aws_accounts.id). */
  async connect(org: string, account: string, { status = 'active', connectedAt = '2026-01-01' }: { status?: string; connectedAt?: string | null } = {}): Promise<string> {
    const { rows } = await this.admin.query(
      `INSERT INTO aws_accounts (org_id, role_arn, account_id, external_id, status, region, connected_at)
       VALUES ($1, $2, $3, 'placeholder-external-id', $4, 'us-east-1', $5) RETURNING id::text AS id`,
      [org, roleArn(account), account, status, connectedAt]);
    return rows[0].id;
  }

  /** What aws_account_ref holds for an account. */
  async ref(account: string): Promise<string> {
    return (await this.admin.query('SELECT aws_account_ref($1) AS r', [account])).rows[0].r;
  }

  /** Per account, how many rows of `table` the workspace has, read past the rule. */
  async rowsPerAccount(org: string, table: string): Promise<Record<string, number>> {
    const names = new Map(await Promise.all([A, B, C].map(async (a) => [await this.ref(a), a] as const)));
    const { rows } = await this.admin.query(`SELECT aws_account_ref AS r, count(*)::int AS n FROM ${table} WHERE organization_id = $1 GROUP BY 1`, [org]);
    return Object.fromEntries(rows.map((row) => [row.r === null ? 'none' : names.get(row.r) ?? 'unknown', row.n]));
  }

  /** One resource of the workspace, as `account`'s. */
  async resource(org: string, account: string, id: string, type = 'ec2'): Promise<void> {
    await this.admin.query(
      `INSERT INTO aws_resources (organization_id, resource_arn, resource_id, resource_name, resource_type, region, status, aws_account_ref)
       VALUES ($1, $2, $3, $3, $4, 'us-east-1', 'running', $5)`,
      [org, `arn:aws:ec2:us-east-1:${account}:instance/${id}`, id, type, await this.ref(account)]);
  }
}
