# Administrative migrations

This directory holds migrations that require **ownership-level PostgreSQL
DDL** — operations like `ALTER TABLE ... ENABLE ROW LEVEL SECURITY` or
`CREATE POLICY` that PostgreSQL restricts to a table's owner (or a
superuser), and `CREATE OR REPLACE FUNCTION` on functions owned by a
different role. It is deliberately **separate from `database/migrations/`**,
the canonical directory for ordinary application migrations.

## Why this directory exists

The application's only production database role, `devcontrol`, is
intentionally non-superuser and does not own the tables it operates on —
confirmed live via `pg_roles` (`rolsuper = false`, and ownership checks
against `pg_class`). This is not an oversight; it's what makes Row-Level
Security meaningful in the first place: a role can't be usefully restricted
by RLS on a table it owns, since owners bypass RLS by default. Nearly every
application table in production is owned by `postgres`, an artifact of how
the schema was originally built, not a deliberate ownership model.

The practical consequence: `devcontrol` cannot execute `ENABLE ROW LEVEL
SECURITY` or `CREATE POLICY` against a `postgres`-owned table. Running
`database/migrate.js` with `devcontrol`'s normal credentials against such a
migration fails with `must be owner of table <name>` (PostgreSQL error
`42501`) — this was directly observed and documented while building this
mechanism, not a hypothetical.

This is not unique to any single migration. `022_cost_recommendations_org_scoping.sql`
and `028_alert_history_org_scoping.sql` (both already in
`database/migrations/`, both still pending) target `cost_recommendations`
and `alert_history` respectively — both independently confirmed
`postgres`-owned in production. Any future migration that enables RLS or
otherwise requires ownership will hit the same wall. This directory and its
execution mechanism exist to handle that whole class of migration
consistently, rather than solving it ad hoc each time.

## Why Unix-socket peer authentication

Production's `pg_hba.conf` already grants OS user `postgres` passwordless
access to PostgreSQL role `postgres`, over the Unix socket only:

```
local   all             postgres                                peer
```

This is pre-existing configuration, not something introduced by this
mechanism. Using it means an administrative migration never requires a new
password, a stored credential, or any change to `devcontrol`'s own setup —
peer authentication ties database identity to OS process identity, with
nothing to leak, rotate, or accidentally expose. The alternative (a TCP
password credential for the `postgres` role) was investigated and found not
to exist anywhere in this project's configuration, and deliberately was not
created — provisioning one would be a separate, larger decision than
building an execution path.

## What role actually executes the migration

**PostgreSQL role `postgres`**, via the OS process running as OS user
`postgres` (never `devcontrol`, and this mechanism never touches
`devcontrol`'s grants, ownership, or credentials in any way). The
application continues running as `devcontrol` at all times, completely
unaffected by this directory's existence or use.

## Which migrations are classified as administrative

Currently: **`202608221231_enable_rls_on_anomaly_rules.sql`**,
**`202608270610_add_stripe_fields.sql`**,
**`022_cost_recommendations_org_scoping.sql`**,
**`028_alert_history_org_scoping.sql`**,
**`004_add_multi_tenancy.sql`**,
**`005_migrate_existing_data.sql`**,
**`006_create_service_dependencies.sql`**,
**`008_create_aws_resources.sql`**,
**`009_create_onboarding_progress.sql`**,
**`010_create_analytics_events.sql`**,
**`011_add_cost_attribution_to_aws_resources.sql`**,
**`020_wire_compliance_and_orphaned_scanning.sql`**,
**`021_wire_cost_recommendations_scanning.sql`**,
**`023_create_account_security_findings.sql`**,
**`029_add_resource_reconciliation.sql`**,
**`202608272014_extend_scheduled_reports_ai_types.sql`**,
**`202608312100_add_billing_lifecycle_state.sql`**,
**`202608312300_add_subscription_event_ordering.sql`**,
**`202609010800_add_payment_failed_notification_tracking.sql`**,
**`202609031800_add_cost_recommendations_occurrence_lifecycle.sql`**,
**`202609040035_add_account_security_findings_disposition.sql`**,
**`202610102024_drop_auto_detect_resource_ownership.sql`**,
**`202610112300_create_framework_evaluation_persistence.sql`**,
**`202610161210_create_resource_health_evaluations.sql`**,
**`202610191200_create_multi_region_scan_foundation.sql`**,
**`202610281200_create_resource_telemetry_observations.sql`**,
**`202611021200_extend_cost_analysis_runs.sql`**,
**`202611031200_create_aws_org_external_ids.sql`**,
**`202611071200_add_checkout_reservation.sql`**,
**`202611091200_add_trial_used_at.sql`**,
**`202611091300_harden_database_ownership.sql`**,
**`202611101200_transfer_tenant_table_ownership.sql`**,
**`202611111200_create_aws_connection_checks.sql`**,
**`202611121200_add_users_previous_login_at.sql`**,
**`202611161200_add_aws_connection_checks_home_region_proposal.sql`**,
**`202611201200_create_github_app_ingestion.sql`**,
**`202611301200_github_held_delivery_retention.sql`**,
**`202612011200_create_cost_anomalies.sql`**,
**`202612091200_create_platform_feature_switches.sql`**,
**`202612091400_add_discovery_job_region_history.sql`**,
**`202612141200_add_aws_connection_checks_compute_optimizer_readiness.sql`**,
**`202612251200_create_remediation_approvals.sql`**,
**`202612301200_remediation_execution.sql`**,
**`202701031200_add_aws_account_scope.sql`**,
**`202701061200_add_snapshot_connection_fk.sql`**,
**`202701061300_refuse_foreign_aws_accounts.sql`**, and
**`202701071200_create_spend_alerts.sql`**.

`202611111200_create_aws_connection_checks.sql` (AWS connect PR D1a) creates
the tenant table `aws_connection_checks`, one row per AWS connection: health
from AssumeRole outcomes, the role's unique ID, the saved permission probes,
the policy-set compare, per-source scan outcomes and the Check again
cooldown. It is postgres-owned with row level security enabled and forced,
one tenant policy, and `SELECT, INSERT, UPDATE` for `devcontrol` (no DELETE:
the disconnect cleanup adds its own). When `aws_accounts` exists (production;
no migration here creates it), it also adds the unique index
`aws_accounts_id_org_uidx (id, org_id)` and a composite foreign key from the
new table to it, both owner-only DDL. Its paired rollback drops only the
objects carrying the migration's marker comment, and its ledger row.

`202610191200_create_multi_region_scan_foundation.sql` creates four new
tenant tables (`aws_account_regions`, `aws_scan_leases`, `job_leases`,
`organization_feature_flags`) with row-level security enabled and forced,
and adds one nullable column, `warnings`, to the `postgres`-owned
`resource_discovery_jobs`. The new tables' policies need the owner, and so
does the column, for the same reason as `202608270610_add_stripe_fields.sql`
below. Unlike the other files here it is re-run safe (every statement is
`IF NOT EXISTS` or conditional), and its paired rollback drops only objects
whose comment carries the migration's marker. Its header documents the
lease fencing-token contract.

`202609010800_add_payment_failed_notification_tracking.sql` `ALTER TABLE`s
`organizations` (adding the payment-failed-notification-reliability fix's
`payment_failed_notification_sent_at` column) -- the same table, and the
same ownership finding, as every other `ALTER TABLE organizations`
migration above. Classified here from the start (not reclassified after a
failed attempt) -- the ownership finding was already well-established by
the time this migration was written.

`202608312300_add_subscription_event_ordering.sql` `ALTER TABLE`s
`organizations` (adding the P1 stale-subscription-event fix's
`latest_processed_subscription_event_created_at` column) -- the same
table, and the same ownership finding, as `202608270610_add_stripe_fields.sql`
and `202608312100_add_billing_lifecycle_state.sql` above. Unlike those two,
this file's reclassification was not preventive: it was placed in the
ordinary `database/migrations/` path first, a real `--execute-only` attempt
against production from there failed with the exact `42501` error this
directory exists to solve, and it was moved here as the direct, observed
consequence -- see "Production execution history" below for the record of
the failed ordinary-path attempt.

`202608312100_add_billing_lifecycle_state.sql` `ALTER TABLE`s
`organizations` (adding the P0 payment-failure lifecycle's
`billing_lifecycle_state`/`payment_failed_at`/`grace_period_ends_at`
columns) -- the same table, and the same ownership finding, as
`202608270610_add_stripe_fields.sql` above. No new ownership audit was
needed: `organizations`' ownership hasn't changed, and a local
`pg_get_userbyid(relowner)` check re-confirmed it at the time this
migration was written.

A migration belongs here if and only if it requires ownership-level DDL
that `devcontrol` cannot perform under its normal grants — enabling RLS on
a table it doesn't own, creating a policy, replacing a function it doesn't
own, or **any other DDL — including a plain `ALTER TABLE ... ADD COLUMN`
— against a table `devcontrol` doesn't own.** Anything `devcontrol` can
already do with its existing SELECT/INSERT/UPDATE/DELETE-plus-DDL-it-owns
privileges belongs in the ordinary `database/migrations/` directory instead.

`202608270610_add_stripe_fields.sql` was moved into this directory after a
live `--execute-only` attempt against production failed with PostgreSQL
`42501: must be owner of table organizations`. Direct inspection confirmed
`public.organizations` is owned by `postgres` in production (`pg_class` /
`pg_get_userbyid`), while the ordinary runner connects as `devcontrol`
(`current_user` = `session_user` = `devcontrol`) — the same ownership
pattern already documented above for RLS, just triggered by ordinary
`ADD COLUMN` DDL rather than `ENABLE ROW LEVEL SECURITY`. The failed
attempt rolled back cleanly (`BEGIN`/`ROLLBACK`, per `database/migrate.js`'s
own transaction handling) and was never recorded in `schema_migrations` —
nothing was left partially applied. Only the migration's classification and
deployment path changed; its SQL is untouched.

`022_cost_recommendations_org_scoping.sql` and
`028_alert_history_org_scoping.sql` were moved into this directory
preventively, following a live, read-only production ownership audit (a
single `pg_class`/`pg_namespace` query, not application documentation)
across every table targeted by an `ALTER TABLE` statement anywhere in
`database/migrations/`. That audit **directly observed** that
`cost_recommendations` and `alert_history` are owned by `postgres` in
production, and that the ordinary migration runner connects as
`devcontrol` (`current_user` = `session_user` = `devcontrol`) — the same
identity/ownership mismatch already established for `organizations`
above. Both files also contain real `ALTER TABLE ... ENABLE ROW LEVEL
SECURITY` and `CREATE POLICY` statements against those tables. PostgreSQL
requires ownership of the target table for both `ALTER TABLE` and `CREATE
POLICY` — this classification is made **because live ownership was
verified to not match the connecting role**, not merely because the SQL
happens to contain the words `ROW LEVEL SECURITY`/`POLICY`; a file
containing those exact keywords against a `devcontrol`-owned table would
not belong here, and (per the same audit) a file with neither keyword
against a `postgres`-owned table still would. This is a **preventive**
move: no migration in this directory (including these two) has been
executed as part of this reclassification, and no claim is made here
about whether either file has ever executed successfully against
production historically, through any runner or otherwise — that remains
exactly as unestablished as it was before this change, per the historical
provenance standard already documented in `database/migrations/README.md`.

`004_add_multi_tenancy.sql`, `005_migrate_existing_data.sql`,
`006_create_service_dependencies.sql`, `008_create_aws_resources.sql`,
`009_create_onboarding_progress.sql`, `010_create_analytics_events.sql`,
`011_add_cost_attribution_to_aws_resources.sql`,
`020_wire_compliance_and_orphaned_scanning.sql`,
`021_wire_cost_recommendations_scanning.sql`,
`023_create_account_security_findings.sql`, and
`029_add_resource_reconciliation.sql` were moved into this directory as a
batch, following the same live ownership audit referenced above extended
to every table targeted by an `ALTER TABLE` statement anywhere in
`database/migrations/`. That audit **directly observed** each of these
files' target table(s) — `teams`, `services`, `deployments`,
`infrastructure_resources`, `cost_recommendations`, `alert_history`,
`audit_logs`, `service_dependencies`, `aws_resources`,
`resource_discovery_jobs`, `onboarding_progress`, `analytics_events`, and
`account_security_findings` — as `postgres`-owned, against the same
`devcontrol` connecting identity confirmed throughout this document. Some
of these files also contain real `ENABLE ROW LEVEL SECURITY`/`CREATE
POLICY` DDL; at least one (`005_migrate_existing_data.sql`) contains
**no** RLS or policy keywords at all and is classified here purely on
verified ownership — direct evidence that this classification is
ownership-based, not keyword-based. As with the moves above, this is a
**preventive, classification-only** change:

- No migration among these eleven has been executed as part of this
  reclassification, and none is executed by moving it or by any CI job
  that packages/deploys this directory.
- No claim is made about whether any of these files has or has not
  historically executed successfully against production, through
  `database/migrate.js`, manually, or otherwise — that remains exactly as
  unestablished as before this change, per `database/migrations/README.md`'s
  historical provenance standard.
- No claim is made that these files' effects are reconciled with
  `schema_migrations` — none of them have a ledger row, and moving them
  does not create, remove, or verify one.
- This move does not, by itself, change any table's actual ownership in
  any database. (A later, separate change taught CI's ephemeral schema
  bootstrap to include eligible files from this directory — see "CI
  ephemeral schema inclusion" below — but that was not part of this
  reclassification.)
- `016_create_ai_generated_reports.sql` is deliberately **not** included
  here despite touching a `postgres`-owned table (`scheduled_reports`):
  it also creates a new, unrelated table (`generated_reports`) in the same
  file, so a whole-file move would misclassify its safe portion. Resolving
  it requires a separate content decision, not a plain move.
- `026_api_keys_org_scoping.sql` and `027_webhook_endpoints_org_scoping.sql`
  are deliberately **not** included here: their target tables were not
  found in production at all during the same audit, which is a different,
  already-documented problem (see `database/migrations/README.md`'s
  "Specific audited artifacts" table), not an ownership question this
  directory's mechanism addresses.

`202608272014_extend_scheduled_reports_ai_types.sql` is the resolution of
the `016_create_ai_generated_reports.sql` mixed-file case flagged above.
`scheduled_reports` was already confirmed `postgres`-owned by the same
audit that covers the eleven-file batch. The original file has been
**retired** (deleted, not repurposed) rather than edited in place or
reused under its old name, and split in two:

- `database/migrations/202608272013_create_generated_reports.sql` — the
  `generated_reports` table, its five indexes, and its comments, unchanged
  from the original file except for the separation itself and five
  previously-added `CREATE INDEX IF NOT EXISTS` guards (`generated_reports`
  is a table this migration creates itself, not `postgres`-owned, and
  stays on the ordinary path).
- This file — the `scheduled_reports_report_type_check` constraint
  replacement, preserving the original's exact `DROP CONSTRAINT IF
  EXISTS` / `ADD CONSTRAINT` semantics and its exact six allowed values.
  The original's `DO $$ ... EXCEPTION WHEN OTHERS THEN RAISE NOTICE ...
  END $$;` wrapper has been **removed entirely**: it existed only to
  swallow a `42501` ownership error under the ordinary path so the rest
  of the migration could still commit, which meant a real failure could
  go unnoticed while the migration was still recorded as applied. On this
  path, connecting as the actual table owner, a failure should abort and
  roll back loudly instead.

As with every move above, this is classification and content-separation
only: **no claim is made that either resulting file has been executed,
through any runner or otherwise, and neither has a `schema_migrations`
row.** A prior, separate, read-only production verification (see the
Stripe section below for the equivalent exercise) found both of the
original file's intended effects — the `generated_reports` table/indexes/
comments, and the new AI-inclusive `scheduled_reports` constraint — already
present in production; that finding describes production's current state,
not execution provenance for either new file, and is not re-asserted here
as a reason to treat either as already applied.

Classification is structural, not a naming convention or a maintained
exclusion list: a migration is administrative *because* it lives in this
directory, and nothing here is ever scanned by `database/migrate.js`'s
ordinary `MIGRATIONS_DIR` resolution in **production** (always
`database/migrations/`, hardcoded relative to wherever `migrate.js` itself
is deployed) — there is no list to remember to update there; a migration
simply cannot be swept into a production `--pending` sweep unless it's
physically moved back to the ordinary directory. **This directory's CI
treatment is different — see "CI ephemeral schema inclusion" below.**

## CI ephemeral schema inclusion

`.github/scripts/ci-bootstrap-schema.js` **does** scan this directory as
of a later, separate change from every reclassification above — it no
longer only scans `database/migrations/`. This is deliberately not the
same thing as production execution:

- The reason this directory exists at all is that production's
  `devcontrol` role is non-superuser and doesn't own many application
  tables, so DDL against them must run as `postgres` instead. CI's
  ephemeral `lint-and-build` Postgres container has no such split: both
  the schema-bootstrap step and the subsequent test-run step already
  connect as `DB_USER=postgres` — the actual superuser of that disposable
  database — so the ownership restriction this directory exists to solve
  in production **cannot occur in CI regardless of which directory a
  migration file lives in.**
- Given that, `ci-bootstrap-schema.js` copies eligible `*.sql` files from
  **both** `database/migrations/` and this directory into one shared temp
  directory and applies them through a single `runMigrations()` call —
  not a second pass — so the runner's own alphabetical filename sort
  resolves ordering across both directories (e.g. an admin-classified
  migration that `ALTER`s a table an ordinary migration creates).
- `202608221231_enable_rls_on_anomaly_rules.sql` is excluded from this CI
  sweep specifically, for a reason unrelated to ownership: it intentionally
  `RAISE EXCEPTION`s unless the pre-existing production table
  `anomaly_rules` already exists with an exact assumed shape, and no
  migration in this repository creates that table. It cannot succeed
  against any fresh database, CI included, by its own explicit design —
  this exclusion reflects what that file already says about itself, not a
  new decision made for CI's sake.
- **This CI inclusion does not authorize, perform, or imply execution of
  any admin migration against production.** Every administrative
  migration still requires its own separate, explicit production
  execution authorization exactly as described below — CI building a
  disposable test schema is a different act entirely from applying DDL to
  the real database.

## Explicit authorization required

Every administrative migration requires its own separate, explicit
execution authorization — the same discipline already applied throughout
this mechanism's design and construction. This directory being deployed to
production does **not** mean any migration in it has run; deployment only
stages files (see "Deployment," below), exactly like
`deploy-migration-tooling` already does for the ordinary path.

## Deployment

A dedicated CI job, `deploy-migration-tooling-admin` (parallel to, and
independent from, `deploy-migration-tooling`), packages `database/migrate.js`
together with this directory's `*.sql` files (staged internally as
`migrations/`, matching what `migrate.js`'s hardcoded `MIGRATIONS_DIR`
resolution expects), **plus a self-contained `node_modules/` containing
only `pg` and its own dependencies** — deliberately, so this deployment
never needs to read anything under `/home/ubuntu` (including
`backend/node_modules`, which OS user `postgres` cannot reach). Node's
ordinary module resolution finds this `node_modules/` automatically, as a
sibling of `migrate.js`, with no `NODE_PATH` override needed.

This artifact is deployed to `/opt/devcontrol-admin/`, a location created
for this purpose alone — never a permissions change retrofitted onto
`/home/ubuntu`. It reuses `.github/scripts/deploy-migration-symlink.sh`
completely unmodified (that script already accepts an arbitrary `dest`
argument), so the same atomic, verified, never-blindly-overwriting symlink
logic already relied on for the ordinary path applies here too. The release
directory is created group-owned by `postgres` with no "other" access, so
only OS users `root` and `postgres` can read it — never `ubuntu`, and never
world-readable.

**Like `deploy-migration-tooling`, this job only makes files available on
the host. It never executes `node database/migrate.js` in any mode.**
Running it remains a separate, manually-approved operation performed later
by a human (or an explicitly authorized agent action), exactly as already
documented for the ordinary migration path in
`database/migrations/README.md`.

## Execution mechanism

```bash
# 1. preview: prints current_database(), current_user and the target; executes nothing
cd /opt/devcontrol-admin && runuser -u postgres -- env DB_NAME=<production database name> DB_USER=postgres DB_HOST=/var/run/postgresql node database/migrate.js --execute-only <name> --dry-run
# 2. review the preview output, then the same command without --dry-run:
cd /opt/devcontrol-admin && runuser -u postgres -- env DB_NAME=<production database name> DB_USER=postgres DB_HOST=/var/run/postgresql node database/migrate.js --execute-only <name>
```

`DB_NAME` is required. `database/migrate.js` refuses `--execute-only`
(including its `--dry-run` preview), `--init-baseline` and any non-dry-run
run when `DB_NAME` is unset, before it connects to anything. Without that
check, a command run as OS user `postgres`, whose environment has no
`DB_NAME`, would silently target the runner's `platform_portal` default
instead of the production database. Check the `Database` and `Role` lines
in the preview before running step 2. The production database name is
deliberately not written in this public repository.

This is the canonical `database/migrate.js` — same
checksum validation, same per-migration `BEGIN`/`COMMIT`/`ROLLBACK`, same
advisory lock, same `schema_migrations` insert on success. Only the
connection identity differs from the ordinary path (`DB_USER=postgres`,
`DB_HOST` pointed at the Unix socket directory instead of `devcontrol`'s
usual TCP `localhost`) and the working directory (the self-contained
administrative deployment, not the ordinary one). No `NODE_PATH` override
is needed — `node_modules/pg` ships as part of this deployment, as a
sibling of `migrate.js`, found by Node's default resolution. Nothing about
`migrate.js`'s own code changes, and nothing here bypasses its ledger the
way the historical `sudo -u postgres psql -f` precedent for
`030_fix_tracking_trigger_uuid_type_mismatch.sql` did (see
`database/migrations/README.md`'s "Specific audited artifacts" table) — a
successful administrative migration is recorded in `schema_migrations`
exactly like any other.

This invocation must run as OS user `postgres` (the `runuser -u postgres
-- env ...` form above) for peer authentication to apply — see "Why
Unix-socket peer authentication," above.

## Production execution history — `202608270610_add_stripe_fields.sql`

A real (non-dry-run) `--execute-only 202608270610_add_stripe_fields.sql`
attempt was made against production via the ordinary path, before this
migration was reclassified into this directory (SSM CommandId
`5848b26e-c714-4c8b-94ed-181858692709`, `ExecutionStartDateTime`
`2026-08-27T22:22:58.572Z`). It failed and was rolled back. A fresh,
separate read-only verification was then run against production to
establish current state. What follows distinguishes exactly what each
source actually established.

**Directly observed (fresh `SELECT`s against production, same session):**
- All 6 Stripe columns (`stripe_customer_id`, `stripe_subscription_id`,
  `subscription_status`, `subscription_current_period_start`,
  `subscription_current_period_end`, `subscription_cancel_at_period_end`)
  currently exist on `public.organizations`.
- All 3 Stripe indexes (`idx_organizations_stripe_customer_id`,
  `idx_organizations_stripe_subscription_id`,
  `idx_organizations_stripe_customer_unique`) currently exist, with
  definitions matching this migration's `CREATE INDEX`/`CREATE UNIQUE INDEX`
  statements exactly, including the unique index's partial
  `WHERE (stripe_customer_id IS NOT NULL)` clause.
- `schema_migrations` currently contains exactly 2 rows
  (`202608221231_enable_rls_on_anomaly_rules.sql`,
  `202608231400_create_organization_invitations.sql`) and does **not**
  contain `202608270610_add_stripe_fields.sql`.
- `public.organizations` is owned by `postgres`; the connection identity
  the ordinary migration runner actually used was `devcontrol`
  (`current_user` = `session_user` = `devcontrol`).
- The real execution attempt failed with PostgreSQL
  `42501: must be owner of table organizations`, and `database/migrate.js`
  itself reported `Rolled back. Not recorded as applied.`

**Inference (derived from the above, not a fresh observation on its own):**
the schema state observed by the fresh verification is consistent with the
Stripe columns and indexes having pre-existed this failed execution
attempt, not having been created by it. This follows from combining two
already-established facts — the failed statement almost certainly aborted
before any DDL in the file took effect (ownership errors on the first
statement in a multi-statement batch halt the whole batch), and
`schema_migrations` still has no row for this migration — not from the
rollback log in isolation. The failed transaction reporting `ROLLBACK` does
not, by itself, prove the schema is unchanged; the fresh `SELECT` evidence
above is what establishes the current state.

**Not established:** neither the failed execution nor the fresh
verification can determine *when* or *by what process* the Stripe columns
and indexes already on `public.organizations` were originally created —
only that they exist now, and that this migration's own ledger entry is
still absent now. Net result: the migration remains **unrecorded in
`schema_migrations`** despite its target schema objects already existing
in production, and no successful execution of this migration (by any
runner or path) has occurred as of this writing.

## Production execution history — `202608312300_add_subscription_event_ordering.sql`

A real (non-dry-run) `--execute-only 202608312300_add_subscription_event_ordering.sql`
attempt was made against production via the ordinary path, before this
migration was reclassified into this directory (SSM CommandId
`b777239f-78bd-4350-b7e9-395273dc320d`, `ExecutionStartDateTime`
`2026-09-01T03:01:42.371Z`). A read-only pre-flight in the same session had
already confirmed the deployed release matched the target commit and the
migration file's checksum matched the exact Git blob at that commit before
the attempt was made.

**Directly observed:**
- The attempt failed with PostgreSQL `42501: must be owner of table
  organizations`, and `database/migrate.js` itself reported `Rolled back.
  Not recorded as applied.`
- A fresh read-only check immediately after confirmed `schema_migrations`
  contained zero rows for this migration name, and
  `organizations.latest_processed_subscription_event_created_at` did not
  exist -- the failed attempt left no partial state.
- A separate `/health` check immediately after returned `200`,
  `database: connected` -- the failed attempt did not affect the running
  application.

Only the migration's classification and deployment path changed as a
result; its SQL is unchanged from the ordinary-path version, and its
checksum changed only because this reclassification note was added to the
file's own header comment (the `ALTER TABLE`/`COMMENT ON` statements
themselves are byte-identical).

## Production execution history — `202609031800_add_cost_recommendations_occurrence_lifecycle.sql`

A real (non-dry-run) `--execute-only
202609031800_add_cost_recommendations_occurrence_lifecycle.sql` attempt
was made against production via the ordinary path, before this migration
was reclassified into this directory (SSM CommandId
`840a782e-c42a-4dbb-a18e-8f51eed26d0b`, `ExecutionStartDateTime`
`2026-09-03T18:16:44.254Z`). A read-only precheck for this migration's own
documented deployment precondition (no duplicate `(organization_id,
resource_id, issue)` groups among `ACTIVE` rows in `cost_recommendations`)
had already passed in the same session (`PRECHECK_ROWCOUNT: 0`) before the
attempt was made.

**Directly observed:**
- The attempt failed with PostgreSQL `42501: must be owner of table
  cost_recommendations`, and `database/migrate.js` itself reported
  `Rolled back. Not recorded as applied.`
- A dedicated, separate read-only ownership audit (`pg_class` /
  `pg_get_userbyid(relowner)` joined against `pg_namespace`, plus
  `pg_roles`) run immediately after confirmed `public.cost_recommendations`
  is owned by `postgres` in production, while the ordinary migration
  runner connects as `devcontrol` (`current_user` = `session_user` =
  `devcontrol`, `rolsuper = false`) — the same ownership/identity mismatch
  already documented above for `organizations`. The same audit also
  confirmed `organizations` and `aws_accounts` are `postgres`-owned, and
  enumerated every other `public`-schema table's owner in the same pass.
- A separate `/health` check immediately after the failed attempt returned
  `200`, `database: connected` — the failed attempt did not affect the
  running application.

Only the migration's classification and deployment path changed as a
result; its SQL is unchanged from the ordinary-path version except for the
addition of a PLACEMENT NOTE to its own header comment (the `ALTER TABLE`
/ `CREATE UNIQUE INDEX` statements themselves are byte-identical).

## Classification — `202609040035_add_account_security_findings_disposition.sql`

Unlike every entry above, this file was placed directly in this directory
from the start -- no ordinary-path attempt was made and none is expected to
succeed. `account_security_findings` is already one of the eleven tables
confirmed `postgres`-owned in production by the batch ownership audit
described earlier in this document (the same audit that covers
`023_create_account_security_findings.sql`, this table's own creation
migration, which already lives here). Since that ownership finding was
already established before this migration was written, writing it to the
ordinary path first would only reproduce a known, already-documented
`42501: must be owner of table account_security_findings` failure -- the
same preventive reasoning already applied to
`202609010800_add_payment_failed_notification_tracking.sql`. This migration
adds five nullable/additive columns (`disposition`, `disposition_actor_id`,
`disposition_at`, `disposition_note`, `evidence`) to that table; it contains
no RLS or policy DDL, so, as with `005_migrate_existing_data.sql` above,
this classification is ownership-based, not keyword-based.

## Classification -- `202610102024_drop_auto_detect_resource_ownership.sql`

Removes `public.auto_detect_resource_ownership()`, created by
`011_add_cost_attribution_to_aws_resources.sql`. The reason is tenant
isolation: the function sets `aws_resources.team_id` and `service_id` by
matching the resource's `Team`/`Service` tags against `teams.name` and
`services.name` with no `organization_id` predicate. Run by a role that
bypasses row-level security, as administrative SQL is, it can attach one
organization's resources to another organization's team or service. Nothing
in this repository calls it (no trigger, application code, script, scheduled
job or CI step), and the dead frontend method that targeted a nonexistent
backend route for it is removed in the same change. It is removed as a
precaution, not because a wrong mapping is known to exist.

Placed here from the start: 011 is an administrative migration, so the
function is expected to be `postgres`-owned, and only its owner or a
superuser can drop it. The migration is idempotent (a no-op if 011 never ran
or the function is already gone), targets only the exact zero-argument
`public` signature, and never uses `CASCADE`. Before dropping, it raises an
exception naming anything that uses the function: `pg_depend` dependents,
extension membership, other functions whose source mentions it, and pg_cron
jobs that call it. On that exception the runner rolls back and nothing is
dropped.

The paired `202610102024_drop_auto_detect_resource_ownership_rollback.sql`
is **manual-only and unsafe to execute**: it restores the function
byte-for-byte as 011 defined it, and with it the cross-tenant
ownership-assignment risk. `database/migrate.js` and
`.github/scripts/ci-bootstrap-schema.js` skip any filename containing
`rollback`, so no sweep applies it and `--execute-only` refuses it as not
found. The file also refuses to run without an explicit session opt-in.

As with every entry above, adding this file does not apply it anywhere. No
claim is made that it has been executed against production.

### Applying `202610102024_drop_auto_detect_resource_ownership.sql`

Each step is its own explicitly authorized operation. Steps 1 and 4 are
read-only: each runs inside `BEGIN TRANSACTION READ ONLY` and ends in
`ROLLBACK`. They are psql scripts (they use `\gset`/`\if`), run as OS user
`postgres` against the production database, by name:

```bash
cd /tmp && runuser -u postgres -- psql -X -v ON_ERROR_STOP=1 -d <production database name> -f <check file>
```

The check SQL lives here, not as a `.sql` file in this directory: every
`*.sql` file here is packaged as a migration and would be picked up by the
runner.

**1. Pre-check (read-only).** Expected: the first row shows the production
database and `postgres`; the identity query shows exactly one row,
`auto_detect_resource_ownership()` in schema `public`, owned by `postgres`
(or none, in which case the migration is a no-op); the dependents,
extension and untracked-caller queries return zero rows; and the pg_cron
check either reports pg_cron absent or returns zero rows. Any other result
means stop: the migration would refuse anyway, and the finding needs review
first.

```sql
BEGIN TRANSACTION READ ONLY;

SELECT current_database(), current_user;

-- Function identity, schema and owner (every function with this name)
SELECT p.oid::pg_catalog.regprocedure AS signature,
       n.nspname AS schema,
       pg_catalog.pg_get_userbyid(p.proowner) AS owner,
       l.lanname AS language,
       p.prosecdef AS security_definer,
       p.proconfig
  FROM pg_catalog.pg_proc p
  JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
  JOIN pg_catalog.pg_language l ON l.oid = p.prolang
 WHERE p.proname = 'auto_detect_resource_ownership'
 ORDER BY n.nspname, p.oid::pg_catalog.regprocedure::text;

-- Objects that depend on the target (expect 0 rows)
SELECT pg_catalog.pg_describe_object(d.classid, d.objid, d.objsubid) AS dependent,
       d.deptype
  FROM pg_catalog.pg_depend d
 WHERE d.refclassid = 'pg_catalog.pg_proc'::pg_catalog.regclass
   AND d.refobjid = pg_catalog.to_regprocedure('public.auto_detect_resource_ownership()');

-- Extension membership (expect 0 rows)
SELECT e.extname
  FROM pg_catalog.pg_depend d
  JOIN pg_catalog.pg_extension e ON e.oid = d.refobjid
 WHERE d.classid = 'pg_catalog.pg_proc'::pg_catalog.regclass
   AND d.objid = pg_catalog.to_regprocedure('public.auto_detect_resource_ownership()')
   AND d.refclassid = 'pg_catalog.pg_extension'::pg_catalog.regclass
   AND d.deptype = 'e';

-- Callers pg_depend does not track: other functions whose source mentions it (expect 0 rows)
SELECT p.oid::pg_catalog.regprocedure AS signature
  FROM pg_catalog.pg_proc p
 WHERE p.oid IS DISTINCT FROM pg_catalog.to_regprocedure('public.auto_detect_resource_ownership()')
   AND pg_catalog.strpos(pg_catalog.lower(p.prosrc), 'auto_detect_resource_ownership') > 0;

-- pg_cron: is it installed, and does any job call the function (expect absent, or 0 rows)
SELECT pg_catalog.to_regclass('cron.job') IS NOT NULL AS pg_cron_installed \gset
\if :pg_cron_installed
SELECT jobid, schedule, command
  FROM cron.job
 WHERE pg_catalog.strpos(pg_catalog.lower(command), 'auto_detect_resource_ownership') > 0;
\else
\echo 'pg_cron not installed (cron.job does not exist)'
\endif

ROLLBACK;
```

**2. Preview**, then **3. apply**, with the commands from "Execution
mechanism" above and
`<name>` = `202610102024_drop_auto_detect_resource_ownership.sql`. In the
preview, confirm the `Database` and `Role` lines before applying.

**4. Post-check (read-only).** Expected: the production database and
`postgres`; `function_absent` is `t`; the remaining-functions query shows
only same-named functions in other schemas or with arguments, if any
existed in step 1 (the migration does not touch them); and exactly one
ledger row for the migration.

```sql
BEGIN TRANSACTION READ ONLY;

SELECT current_database(), current_user;

SELECT pg_catalog.to_regprocedure('public.auto_detect_resource_ownership()') IS NULL AS function_absent;

-- Remaining functions with this name, if any (never the public zero-argument one)
SELECT p.oid::pg_catalog.regprocedure AS signature,
       n.nspname AS schema,
       pg_catalog.pg_get_userbyid(p.proowner) AS owner
  FROM pg_catalog.pg_proc p
  JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
 WHERE p.proname = 'auto_detect_resource_ownership'
 ORDER BY n.nspname, p.oid::pg_catalog.regprocedure::text;

-- Ledger row (expect exactly 1)
SELECT migration_name, checksum, executed_at
  FROM public.schema_migrations
 WHERE migration_name = '202610102024_drop_auto_detect_resource_ownership.sql';

ROLLBACK;
```

## Classification -- `202610112300_create_framework_evaluation_persistence.sql`

Placed here from the start: it creates three tables that the `postgres` role
must own (`framework_evaluation_runs`, `compliance_check_evaluations`,
`framework_evaluation_reconciliations`), enables and forces row-level security
on them with one tenant policy each, and may add a unique constraint to
`aws_resources` (`postgres`-owned). `devcontrol` receives `SELECT`, `INSERT`,
`UPDATE` and `DELETE` on the three tables, and not `TRUNCATE`. No sequence
privilege is granted: `framework_evaluation_runs.generation` is an identity
column, and inserting through it needs only the table's `INSERT` privilege.

It is a plain create: it refuses to run if any of the three tables, or
`aws_resources_compliance_evaluation_ref_key`, already exists.

**`aws_resources (id, organization_id)` uniqueness.** The composite foreign
keys need a unique constraint over exactly `(id, organization_id)`. The
migration reuses one if any exists, whatever its name, and otherwise adds its
own as `aws_resources_compliance_evaluation_ref_key`. It never creates or drops
`aws_resources_id_org_unique`, the name
`202610161210_create_resource_health_evaluations.sql` adds when no such
constraint exists; that migration reuses this one instead (see its section
below).

**Nothing applies it automatically.** Like every file in this directory it is
run with `--execute-only` as `postgres`, after explicit authorization (see
"Execution mechanism"). The application works with or without it:

- **Not applied.** Each scan logs one error line containing
  `FRAMEWORK_EVAL_STORAGE_UNAVAILABLE`. Frameworks are not evaluated. Each
  resource's baseline findings are refreshed and its existing framework
  findings are left exactly as they are. `GET /api/services/intelligence`
  reports `framework_evaluation.storage: "unavailable"` and marks framework
  findings `current: false` (`storage_unavailable`).
- **Applied.** The first scan afterwards opens a run and rebuilds every
  resource's framework findings from what it stores.

Apply it before, or at any time after, deploying a release that uses it.

### Rollback

`202610112300_create_framework_evaluation_persistence_rollback.sql`, run
manually as `postgres` in one transaction (the runner and the CI bootstrap skip
files whose name contains `rollback`):

```bash
psql -v ON_ERROR_STOP=1 --single-transaction -d <database> \
  -f 202610112300_create_framework_evaluation_persistence_rollback.sql
```

It drops the three tables and the migration's own `schema_migrations` row. It
drops `aws_resources_compliance_evaluation_ref_key` only if the migration added
it and no other foreign key uses it; otherwise it leaves the constraint in
place and says so. It never uses `CASCADE`, and refuses if another table
references one of the three. Stored evaluations are discarded;
`aws_resources.compliance_issues` is not touched. With the tables gone, a
release that uses them behaves as under "Not applied" above.

### Framework entries stored before this release

No data migration accompanies this one. Entries the scanner wrote into
`aws_resources.compliance_issues` before frameworks had to be explicitly
enabled (HIPAA and SOC 2 entries with no `framework` key) are handled by the
application:

- **Read.** From the moment the release is live they are not findings: scores,
  at-risk counts, reports and exports all skip them
  (`isActiveComplianceFinding`).
- **Next scan.** The scan rewrites each scanned resource's `compliance_issues`
  from this scan's baseline findings plus the stored framework failures, which
  drops them. This happens whether or not this migration is applied.

A resource that is no longer scanned (soft-terminated, or in an organization
with no AWS connection) keeps its old entries in the column; the read rule
above still applies to them.

## Classification -- `202610161210_create_resource_health_evaluations.sql`

Placed here from the start: it creates two tables that the `postgres` role
must own (`resource_health_evaluation_runs`,
`resource_health_evaluation_results`), enables and forces row-level security
on them with one tenant policy each, and may add a unique constraint to
`aws_resources` (`postgres`-owned). `devcontrol` receives `SELECT`, `INSERT`,
`UPDATE` and `DELETE` on both, and not `TRUNCATE`, which row-level security
does not apply to. Schema only: nothing reads or writes these tables yet.

It is a plain create: it refuses to run if either table already exists.

**`aws_resources (id, organization_id)` uniqueness.** Same rule as
`202610112300_create_framework_evaluation_persistence.sql` above: the
migration reuses any unique constraint over exactly `(id, organization_id)`,
whatever its name, and adds its own (`aws_resources_id_org_unique`) only when
there is none. `202610112300` sorts first everywhere and is applied in
production, so on every database this migration reuses
`aws_resources_compliance_evaluation_ref_key` and adds nothing. (The comments
in `202610112300` still describe this migration's earlier, pending form,
which added `aws_resources_id_org_unique` unconditionally; that file is
applied and is not edited.)

**Stored evidence.** A result row is read as written, never re-derived from
rows that may have changed since: `health_state` (`checks_passing`,
`check_failing`, `no_signal`), `reason_code` (set exactly when `no_signal`),
`lifecycle_state` (`aws_resources.status` at evaluation time),
`telemetry_observed_at`, `evidence_basis` and `evidence`. Runs record `source`
and `evaluator_version`, and their `evaluated_at` (the metric window's end,
taken during the run) must lie within `[started_at, finished_at]`.

- **Codes and free-form columns.** `source`, `evaluator_version`,
  `check_name`, `reason_code` and `lifecycle_state` are checked against a
  format, and `status`, `outcome`, `evaluator_status`, `health_state`,
  `failure_code`, `evaluation_range` and `evidence_basis` against allowlists.
  `resource_type` has a format CHECK only (lowercase type names such as `ec2`
  or `load-balancer`), not a list of types. Two columns are free-form JSONB:
  `evidence`, which must be an object with a `schema_version` key and at most
  4096 bytes as text, and `resource_health_evaluation_runs.type_outcomes`,
  which is unchecked. Wording is rendered by the application; no column is
  meant to hold an exception message, an ARN or an AWS response.
- **`evidence_basis` allowlist.** `aws_status_check`, `cloudwatch_metric`
  and `control_plane` are the evaluator's check kinds (`HealthCheckKind` and
  `SUPPORTED_CHECKS` in `backend/src/services/resource-health.ts`);
  `lifecycle_state` is a `down` row decided by the recorded lifecycle state
  (`FAILED_LIFECYCLE_STATES`); `none` is no evidence, as in `202610112300`'s
  evidence contract. `tag` is not allowed: that contract does not count a tag
  as evidence, and the health evaluator never reads tags.
- **Conclusive states.** `checks_passing` and `check_failing` need a basis
  other than `none`, non-NULL `evidence` and a recorded `lifecycle_state`.
  Passing needs an evaluated, monitored resource whose check reported
  `healthy`; failing needs an evaluated resource whose check reported
  `degraded`, `critical` or `down`.

### Showing stored resource health

Health is shown only from a stored, finished evaluation. The staleness rule is
`RESOURCE_HEALTH_MAX_AGE_MS` in `backend/src/services/resource-health.ts`
(15 minutes), measured from the run's `evaluated_at`.

- **Which run.** The latest run with `status` `complete` or `partial`
  (`resource_health_evaluation_runs_org_finished`). A `running` run is never
  read; until it finishes, the previous finished run is used, subject to the
  staleness rule.
- **Per-resource reads join to the run.** A result is read only together
  with its run (`run_id`), and only when that run is `complete` or
  `partial`. A query on `resource_health_evaluation_results` alone (for
  example through `resource_health_evaluation_results_org_resource_time`)
  can return a row whose run is not the one being shown, so it must join
  `resource_health_evaluation_runs` and filter on `status`. Staleness uses the
  run's `evaluated_at`, not the copy on the result row.
- **Stale.** If that run's `evaluated_at` is older than the limit, every
  resource is shown as **Stale** (`no_signal`), never with its stored state.
- **Failed run.** A `failed` run (including `failure_code = 'abandoned'`, a
  `running` run that outlived its time limit) has no results to show. It does
  not replace the previous finished run, which is still subject to the
  staleness rule; with none usable, resources are **Not evaluated**.
- **Partial run.** Resources with an `evaluated` result show their stored
  `health_state`. Resources with an `evaluation_failed` result are **Not
  evaluated**.
- **No row.** A resource with no result in the run (added after the run, or
  outside its inventory) is **Not evaluated**. A resource whose type has no
  check is `not_supported` and is never stored.
- **Never Healthy by default.** Only a stored `checks_passing` result from a
  non-stale run is shown as passing. A service or summary that is passing says
  how many of its resources were evaluated (the run's `inventory_count`,
  `evaluated_count`, `failed_count`); a passing evaluation never implies that
  every resource is healthy.

### Rollback

`202610161210_create_resource_health_evaluations_rollback.sql` ships in the
admin artifact with the other `*.sql` files, but `migrate.js` never executes
it: `getMigrationFiles()` excludes every file whose name contains `rollback`,
so neither a sweep nor `--execute-only` can select it, and
`ci-bootstrap-schema.js` skips it the same way. Running it is a separate,
manually authorized operation, as the `postgres` role, in one transaction:

```bash
psql -v ON_ERROR_STOP=1 --single-transaction -d <database> \
  -f 202610161210_create_resource_health_evaluations_rollback.sql
```

It drops the two tables and this migration's `schema_migrations` row. It
drops `aws_resources_id_org_unique` only if this migration added it and no
foreign key uses it; a reused constraint
(`aws_resources_compliance_evaluation_ref_key` in production) is never
dropped. It never cascades: it refuses if anything else references the two
tables. Roll back the application release that uses these tables first.

## Classification -- `202610281200_create_resource_telemetry_observations.sql`

Creates two tenant tables for the Observability page's memory beyond one
metrics window: `resource_telemetry_observations` (per organization, AWS
account, region and resource: the newest CloudWatch datapoint seen and the
last completed check) and `observability_collection_scopes` (per
organization, AWS account and region: the last fully successful collection,
and the latest attempt's outcome). Administrative for two reasons: the
composite foreign key references the `postgres`-owned `aws_resources (id,
organization_id)`, and ENABLE/FORCE ROW LEVEL SECURITY plus the tenant
policies need the tables' owner.

Additive only: two new tables, every non-key column nullable, no change to
any existing table. It reuses the existing `(id, organization_id)` unique
constraint on `aws_resources` (added or reused by `202610112300`) and refuses
to run without one; it never alters `aws_resources`. It refuses to run when
either table already exists. `devcontrol` receives SELECT, INSERT and UPDATE
only.

The application treats an empty or missing table as "no stored history", so
the order between this migration and the release that reads it does not
affect availability. It is applied before that release is merged, so Last
seen starts accumulating from the first sweep.

### Rollback

`202610281200_create_resource_telemetry_observations_rollback.sql`, manual
only (as postgres, one transaction):

```bash
psql -v ON_ERROR_STOP=1 --single-transaction -d <database> \
  -f 202610281200_create_resource_telemetry_observations_rollback.sql
```

It drops the two tables and this migration's `schema_migrations` row, and
refuses if anything else references them. No release needs rolling back
first; stored Last seen history is discarded.

## Classification -- `202611021200_extend_cost_analysis_runs.sql`

Extends `cost_analysis_runs` into the one record of every cost analysis: manual
runs and the cost step of discovery scans, with detector outcomes and
reconciling counts. `cost_analysis_runs` itself was created on the ordinary
path, and `devcontrol` owns it in production. This file is applied through the
administrative track anyway so that it can be applied by hand **before** the
code that uses it is merged.

It is additive and safe under the release already running: every new column is
nullable or defaulted, and the `status` CHECK only widens. Owner, grants and
row-level security are unchanged. Because the owner bypasses row-level security
here, every statement on this table carries an explicit `organization_id`
predicate, which `cost-analysis-runs.tenant-scope.test.ts` enforces.

### Rollback

`202611021200_extend_cost_analysis_runs_rollback.sql`, manual only, as
`postgres`, in one transaction, **after** reverting the application:

```bash
psql -v ON_ERROR_STOP=1 --single-transaction -d <database> \
  -f 202611021200_extend_cost_analysis_runs_rollback.sql
```

It deletes discovery rows (they would otherwise read as manual runs), turns
`partial` and `interrupted` rows into `failed`, and drops the added columns, so
the counts are discarded.

## Classification -- `202611031200_create_aws_org_external_ids.sql`

Creates `aws_org_external_ids`: one stable AWS External ID per organization,
which the Connect AWS page shows and every new connection uses. It replaces the
one-hour `aws_connect_sessions` value, which changed on the first page load
after it expired. It is administrative because it creates a `postgres`-owned
table with forced row-level security and exact grants, and because it is
applied by hand **before** the code that reads it is merged.

It is additive and safe under the release already running: nothing that exists
is altered, and that release never reads the new table. The backfill copies only
the value AWS already trusts for each existing connection (`aws_accounts`,
`active` first, then newest). Session values are adopted at runtime, at an
organization's first visit or connect after the deploy, because the release
still running keeps replacing expired session values until then. Missing or
malformed values are skipped and counted in a NOTICE. An organization with two
distinct connection values makes the migration raise an exception before it
writes anything. `devcontrol` gets `SELECT` and `INSERT` only, and a trigger
refuses every `UPDATE`, so a value is never changed or rotated.

### Rollback

`202611031200_create_aws_org_external_ids_rollback.sql`, manual only, as
`postgres`, in one transaction, **after** reverting the application:

```bash
psql -v ON_ERROR_STOP=1 --single-transaction -d <database> \
  -f 202611031200_create_aws_org_external_ids_rollback.sql
```

Existing connections keep working: each one's AssumeRole sends its own
`aws_accounts.external_id`. The reverted release goes back to one-hour session
values.

## Classification -- `202611071200_add_checkout_reservation.sql`

Adds the self-serve Checkout reservation to `organizations` (four nullable
columns and a CHECK that they are set together) and two partial unique indexes:
one Stripe subscription, and one Stripe customer, per organization at most. The
customer index already exists where `202608270610_add_stripe_fields.sql` ran; it
is created only if absent, and an existing one must match exactly. It is
administrative because it alters a `postgres`-owned table and is applied by hand
**before** the code that uses it is merged.

It is additive and safe under the release already running: that release never
reads or writes the new columns, and the indexes only refuse what the
application never writes (one subscription or customer on two organizations).
It raises an exception, with nothing applied, if production already holds such
a duplicate.

### Rollback

`202611071200_add_checkout_reservation_rollback.sql`, manual only, as
`postgres`, in one transaction, **after** reverting the application:

```bash
psql -v ON_ERROR_STOP=1 --single-transaction -d <database> \
  -f 202611071200_add_checkout_reservation_rollback.sql
```

Only open Checkout reservations are lost. It drops only objects that carry the
migration's marker, so a customer index from `202608270610` is kept.

## Classification -- `202611091200_add_trial_used_at.sql`

Adds the one-free-trial-per-organization record to `organizations`: two
nullable columns, `trial_used_at` (the only trial-eligibility marker, set once
when Stripe first shows a trial on a subscription verified as the
organization's own, never cleared) and `trial_subscription_id` (the
subscription that used it; audit and reference only), and a CHECK that the
second is set only with the first. It is administrative because it alters a
`postgres`-owned table and is applied by hand **before** the code that uses it
is merged.

It is additive and safe under the release already running: that release never
reads or writes the new columns (a `SELECT *` only returns two more NULLs), no
row is rewritten, and every existing row satisfies the CHECK. It raises an
exception, with nothing applied, if `202611071200_add_checkout_reservation.sql`
is missing or a trial column already exists. No backfill.

### Rollback

`202611091200_add_trial_used_at_rollback.sql`, manual only, as `postgres`, in
one transaction, **after** reverting the application:

```bash
psql -v ON_ERROR_STOP=1 --single-transaction -d <database> \
  -f 202611091200_add_trial_used_at_rollback.sql
```

It loses the record of which organizations already used their trial; export
the used rows first if any exist. It drops only objects that carry the
migration's marker, and its `schema_migrations` row.

## Classification -- `202611091300_harden_database_ownership.sql`

Ownership and privilege hardening for the application role `devcontrol`. One
transaction, all or nothing:

- **`nl_query_analytics`** and its two indexes are created here when absent, so
  no install depends on the application creating them at runtime. The
  application now only checks that they exist
  (`NLQueryAnalyticsService.initializeTable()`). Where they already exist they
  are left as they are, and the table's columns must match.
- **The database is owned by `postgres`.** `devcontrol` is then no longer a
  member of `pg_database_owner`, the owner of schema `public` on PostgreSQL 15
  and later.
- **`CREATE` and `TEMPORARY` on the database** are revoked from `PUBLIC` and
  `devcontrol`, and **`CREATE` on schema `public`** from `PUBLIC` and
  `devcontrol`.
  - `devcontrol` keeps `CONNECT` and `USAGE` on `public` (through `PUBLIC`)
    and every table privilege and ownership it has today.
  - New tables, indexes and other objects therefore come from this directory
    only.
- **`initialize_onboarding_for_organization()`**, the AFTER INSERT trigger on
  `organizations` that creates a new organization's `onboarding_progress` row
  (`009_create_onboarding_progress.sql`), becomes a `postgres`-owned SECURITY
  DEFINER function with `SET search_path = pg_catalog, public, pg_temp` and
  schema-qualified references. Its body and effect are otherwise unchanged.

It refuses to run unless:

- `devcontrol` is not a superuser, `BYPASSRLS`, `CREATEROLE` or a member of
  `postgres`;
- `devcontrol` owns no schema, extension, publication, subscription or event
  trigger;
- the database is owned by `devcontrol` or `postgres`, and `public` by
  `pg_database_owner` or `postgres`;
- the function's body is 009's (whitespace aside), and its trigger is in place.

It records the prior state in `public.admin_migration_prior_state` (owned by
`postgres`, no application access), and its read-back checks the end state.

It takes no lock on the database or on `organizations`. It locks the function
object, and `nl_query_analytics` only if it has to create one of its relations.
The CI and local databases are already owned by `postgres`. CI runs
PostgreSQL 14, where `public` is owned by `postgres` and `PUBLIC` had `CREATE`
on it; production may differ in which role owns `public` (`pg_database_owner`
or `postgres`). Both shapes end with no `CREATE` on `public` for `devcontrol`
or `PUBLIC`.

### Rollback

`202611091300_harden_database_ownership_rollback.sql`, manual only, as
`postgres`, in one transaction. It restores exactly the recorded prior state:

- the database owner and ACL;
- `public`'s ACL;
- the function as it was;
- `nl_query_analytics` and its indexes are removed only if this migration
  created them.

It refuses unless the restored state equals the recorded one. This removes the
hardening, so use it only if the migration itself breaks something:

```bash
psql -v ON_ERROR_STOP=1 --single-transaction -d <database> \
  -f 202611091300_harden_database_ownership_rollback.sql
```

## Classification -- `202611101200_transfer_tenant_table_ownership.sql`

Nine tenant tables were created through the ordinary path, so production's
application role `devcontrol` owned them:

- `security_hub_findings`, `organization_security_hub_state`;
- `soc2_evidence_observations`, `soc2_control_evaluations`;
- `cost_analysis_runs`, `customer_evidence`;
- `organization_optimization_rule_configs`, `refunds`, `slo_definitions`.

Row level security is enabled on each, but a table's owner is exempt from it
unless it is forced. This migration (one transaction, after
`202611091300_harden_database_ownership.sql`) makes `postgres` the owner of
each table and of its indexes, and forces row level security.

It revokes everything from `PUBLIC` and `devcontrol`, then grants `devcontrol`
exactly what the application uses:

- `SELECT, INSERT, UPDATE` on all nine;
- `DELETE` on `soc2_evidence_observations`,
  `organization_optimization_rule_configs` and `slo_definitions` only.

`refunds`' trigger function `update_refunds_updated_at()` becomes
`postgres`-owned as well.

It refuses to run unless:

- each table has exactly its two tenant policies;
- the only user trigger is `refunds_updated_at`, with the expected body;
- there are no views, owned sequences or inbound foreign keys.

It records the prior state in `public.admin_migration_prior_state`, and its
read-back checks owners, `FORCE`, exact privileges, index owners and that no
other relation changed.

The tables' code runs on connections tagged for the row's organization, so
row level security changes no result the application returns.

Future DDL on these tables belongs here (see
`backend/src/config/__tests__/migrations-ownership.static.test.ts`).
`tenant-table-ownership.test.ts` (T-OWN) holds every tenant table to "correct
or on the reviewed allowlist".

### Rollback

`202611101200_transfer_tenant_table_ownership_rollback.sql`, manual only, as
`postgres`, in one transaction. Roll it back **before**
`202611091300_harden_database_ownership.sql`. It restores exactly the recorded
owners, `FORCE` settings, ACL entries and trigger function owner, and refuses
unless the restored state equals the recorded one:

```bash
psql -v ON_ERROR_STOP=1 --single-transaction -d <database> \
  -f 202611101200_transfer_tenant_table_ownership_rollback.sql
```

## Classification -- `202611121200_add_users_previous_login_at.sql`

Adds one nullable column with no default to `users`: `previous_login_at`
(timestamptz), the sign-in before the latest one, for the Dashboard's "Last
login". Both sign-in paths (password login and SAML) set
`previous_login_at = last_login_at, last_login_at = NOW()` in one UPDATE;
token refresh and every other path leave both columns alone. It is
administrative because `users` is `postgres`-owned, and it is applied by hand
**before** the code that uses it is merged: that code writes the column on
every sign-in and reads it in `/me`, and fails without it.

It is additive and safe under the release already running: that release never
reads or writes the column, no row is rewritten (catalog-only `ADD COLUMN`),
and existing rows read NULL. No backfill: the first sign-in after the release
copies the stored `last_login_at`, which is that user's previous sign-in. It
raises an exception, with nothing applied, when not run as a superuser, when
`users.last_login_at` (timestamptz) is missing, or when the column already
exists. The application role reaches the column through its existing
table-level `SELECT` and `UPDATE` on `users`; no grant changes.

### Rollback

`202611121200_add_users_previous_login_at_rollback.sql`, manual only, as
`postgres`, in one transaction, **after** reverting the application to a
release before PR-UI-a:

```bash
psql -v ON_ERROR_STOP=1 --single-transaction -d <database> \
  -f 202611121200_add_users_previous_login_at_rollback.sql
```

It loses each user's previous sign-in time (display only). It drops the column
only if it carries the migration's marker, and its `schema_migrations` row.

## Classification -- `202611141200_demo_workspace_foundation.sql`

The database half of the demo workspace (one server-side organization with
synthetic sample data). One transaction, all or nothing, as `postgres`:

- **`organizations.is_demo`** (boolean, NOT NULL, default false; catalog-only
  add), the partial unique index **`organizations_single_demo_uidx`** (at most
  one demo organization), and the trigger **`organizations_demo_flag_immutable`**:
  `is_demo` is fixed when the row is inserted, so no existing organization can
  become the demo and the demo can never become an ordinary organization.
- **`organizations_demo_holds_no_billing_or_credentials`** (CHECK): the demo is
  on the free tier, its `subscription_status` is NULL or `'free'`, and every
  Stripe, subscription-period, processed-event, payment-failure, grace,
  checkout-reservation, trial and stored-AWS-credential column is NULL
  (`subscription_cancel_at_period_end` not true; `billing_lifecycle_state`
  `'healthy'`). Absence is NULL in all of these: the application never writes
  `''`, and an empty string is refused too. Every other organization keeps
  every state it can hold today.
- **`demo_workspace_access`** (`user_id` PK → `users` ON DELETE CASCADE,
  `granted_at`, `source` `'self'|'founder'`): who may enter the demo. It has no
  organization column, so a grant can name no organization; the one it admits
  to is "the `is_demo` organization". A grant can be inserted only while a demo
  organization exists. It is not a tenant table (T-OWN: no `organization_id`
  or `org_id`), because it is read before the tenant tag is set, like
  `organization_memberships`. `devcontrol` gets `SELECT, INSERT, DELETE` only.
- **`demo_workspace_refuse_row`** (BEFORE INSERT OR UPDATE OF
  `organization_id`) on `organization_invitations`, `scheduled_reports`,
  `observability_collection_scopes`, `aws_org_external_ids` and
  `aws_connection_checks`: a row for the demo organization is refused
  (SQLSTATE 23514).
- **`demo_workspace_constrain_aws_account`** on `aws_accounts`, attached only if
  that table exists (production has it; CI creates it as a fixture after the
  bootstrap): the demo's row must be the documentation account `111122223333`,
  a role in it, and no External ID.

The four trigger functions are `postgres`-owned `SECURITY DEFINER` with
`search_path = pg_catalog, pg_temp` and schema-qualified references, so a
refusal never depends on the caller's grants or on row level security (in CI,
`devcontrol` cannot read `organizations` at all). They return `trigger`, and
EXECUTE is revoked from `PUBLIC`.

Not covered, pending production verification (no canonical migration creates
them, so their production shape is unverified): `sso_configurations`,
`api_usage`, `tenants`. Not in production: `api_keys`, `webhook_endpoints`.

**Ownership caveat:** in production `organization_invitations` is owned by
`devcontrol` (T-OWN allowlist, `C-G2-tenant-rls-off`); the other trigger
tables are `postgres`-owned. A table's owner can always disable or drop a
trigger on it, so the refusal on `organization_invitations` is advisory until
C-G2 moves that table to `postgres`, and the request guard (PR-1b) must not
rely on it. This migration changes no ownership.

It is administrative because it alters the `postgres`-owned `organizations`,
creates a table and functions (since `202611091300` `devcontrol` has no CREATE
on `public`) and creates triggers on tables the application role does not own
(except `organization_invitations`, above). Apply it by hand
**before** PR-1a (shared demo exclusion) is merged: PR-1a's jobs and metrics
select with `o.is_demo = false` and fail without the column. The release
running before PR-1a never reads any of it. Locks, each held to commit and
bounded by a 3 s lock timeout: ACCESS EXCLUSIVE on `organizations` (the column
and the validating CHECK), SHARE for the index, SHARE ROW EXCLUSIVE on `users`
(the new foreign key) and on each table that gets a trigger.

### Rollback

`202611141200_demo_workspace_foundation_rollback.sql`, manual only, as
`postgres`, in one transaction, **after** reverting the application to a
release before PR-1a:

```bash
psql -v ON_ERROR_STOP=1 --single-transaction -d <database> \
  -f 202611141200_demo_workspace_foundation_rollback.sql
```

It refuses while any organization has `is_demo = true`: dropping the column
would turn the demo into an ordinary organization with none of the
protections. Delete the demo first, deliberately. It loses every demo access
grant (export `demo_workspace_access` first if the list matters); no other
row changes. It drops only marked objects, never with CASCADE, and its
`schema_migrations` row.

## Classification -- `202611161200_add_aws_connection_checks_home_region_proposal.sql`

Adds four nullable columns with no default to `aws_connection_checks`, for the
home-region proposal a NEW AWS connection gets at connect (home region HR-0):
`home_region_proposal` (jsonb: the proposed region and its evidence: region
codes, rounded shares and USD usage amounts rounded to cents), `home_region_proposal_state` (proposed,
split, accepted, dismissed, superseded, no_signal or unavailable),
`home_region_proposed_at` and `home_region_decided_at`, plus three named CHECK
constraints that tie them together. It is administrative because
`aws_connection_checks` is `postgres`-owned (row level security forced).

It is additive and safe under the release already running: that release never
reads or writes the columns, no row is rewritten (catalog-only `ADD COLUMN`),
and existing rows read NULL, which means "never proposed". No backfill:
existing connections never get a proposal. It raises an exception, with nothing
applied, when not run as a superuser, when `aws_connection_checks` is missing or
not owned by the role running it, or when any of its columns or constraints
already exists. The application role reaches the columns through its existing
table-level `SELECT`, `INSERT` and `UPDATE`; no grant changes.

### Rollback

`202611161200_add_aws_connection_checks_home_region_proposal_rollback.sql`,
manual only, as `postgres`, in one transaction, **after** reverting the
application to a release before home region HR-1:

```bash
psql -v ON_ERROR_STOP=1 --single-transaction -d <database> \
  -f 202611161200_add_aws_connection_checks_home_region_proposal_rollback.sql
```

It loses every connection's home-region proposal and its state. It drops the
three constraints and four columns only if every one carries the migration's
marker, and its `schema_migrations` row. The home region itself
(`aws_accounts.region`) and its change history (`audit_logs`) are not touched.

## Classification -- `202611201200_create_github_app_ingestion.sql`

The database half of the GitHub App connection (D8a): per-customer pipeline
events arrive through one GitHub App, and each installation is claimed by one
organization. One transaction, all or nothing, as `postgres`, 3 s lock timeout:

- **Four tenant tables**, `postgres`-owned, row level security enabled and
  forced, one tenant policy each (`organization_id` =
  `app.current_organization_id`):
  - `github_installations`: one row per installation. Its primary key is the
    GitHub installation id, global, so one installation can never belong to two
    organizations even though RLS hides other organizations' rows. `devcontrol`:
    `SELECT, INSERT, UPDATE, DELETE` (DELETE for the D8b disconnect).
  - `github_install_states`: install-flow states. Only `sha256(state)` is
    stored, bound to one user and organization, single use, at most one hour
    (15 minutes in code). `SELECT, INSERT, UPDATE, DELETE`.
  - `pipeline_repositories`: one row per `(organization_id, github_repo_id)`,
    keyed by GitHub's stable repository id, never by name. A plain foreign key
    to `services(id)` (`ON DELETE SET NULL`), plus the trigger
    `pipeline_repositories_service_same_org` (invoker rights): a repository maps
    only to a service of its own organization. A composite foreign key
    `(installation_id, organization_id)` to the claim. `SELECT, INSERT, UPDATE`;
    no DELETE (history is kept).
  - `pipeline_events`: one row per delivery. Named fields only (`facts` jsonb,
    64 KB maximum): never a raw payload, commit message, email or PR body.
    `UNIQUE (delivery_id)` is global, and `UNIQUE (organization_id, event_key)`
    holds where `event_key` is set. Indexes include D6's
    `(organization_id, github_repo_id, facts->>'merge_commit_sha')` for pull
    requests. `SELECT, INSERT, UPDATE, DELETE` (DELETE for the event
    retention in `services/github-app/retention.ts`).
- **`github_held_deliveries`**: deliveries of installations no organization has
  claimed yet. No organization column; RLS enabled and forced with **no**
  policy; `devcontrol` has **no** privilege on it. It is reached only through
  the functions below. Retention: 192 hours (since R2, 202611301200, below),
  **except `installation.created`**.
  That row is the installer record a claim needs, and GitHub does not resend
  it, so it is never time-purged: it stays until the claim releases it or a
  held `installation.deleted` for the same installation removes it.
- **Five SECURITY DEFINER functions**, `postgres`-owned, `SET search_path =
  pg_catalog, pg_temp`, schema-qualified, EXECUTE revoked from `PUBLIC` and
  granted to `devcontrol`. They are the only paths past row level security:
  - `github_installation_org(bigint) → uuid`: installation id → organization
    id, nothing else;
  - `github_hold_delivery(…) → text`: holds one delivery (`held` / `duplicate`
    / `claimed`). It takes a transaction advisory lock on the installation id.
    Holding an `installation.deleted` also deletes that installation's held
    `installation.created`;
  - `github_installer_of(bigint) → bigint`: the `sender.id` of the signed
    `installation.created` delivery;
  - `github_release_held_deliveries(bigint) → integer`: moves held deliveries
    to `pipeline_events`, only when the connection's tenant tag is the
    organization holding the claim. It takes the same advisory lock, so a hold
    racing a claim is never left behind;
  - `github_purge_held_deliveries() → integer`: 7-day retention, at most 5,000
    rows per call, never a held `installation.created`. Never called.
    **Replaced by R2** (202611301200, below).
- **`deployments`**:
  - `deployments_github_job_uidx`, UNIQUE
    `(organization_id, (metadata->>'github_job_id')) WHERE metadata ?
    'github_job_id'`;
  - `deployments_github_deployment_uidx`, the same for
    `github_deployment_id`;
  - `aws_region DROP NOT NULL`. NULL means not recorded: a pipeline record
    carries no region.

  The guard refuses to run if production already holds a duplicate job or
  deployment id per organization. Locks: SHARE on `deployments` while each
  index builds (no `CONCURRENTLY` inside `migrate.js`'s transaction), and a
  brief ACCESS EXCLUSIVE lock for the catalog-only `DROP NOT NULL`.
- **Demo workspace:** `demo_workspace_refuse_row('organization_id')` triggers
  on the four tenant tables (202611141200).

It is additive and safe under the release already running:
- that release never reads the new objects;
- the legacy GitHub webhook already stores `github_job_id`, and the unique
  index only turns a concurrent duplicate into an error, which D8a maps to
  "Already recorded";
- `aws_region` stays set on every row the running release writes.

Apply it **before** merging D8a. Without it, the code is still safe while
`GITHUB_APP_ENABLED` is unset. Right after authentication, and before any
role, demo or table check, `GET /api/integrations/github` answers
`{ configured: false }` and every other GitHub App route answers 503 "not
configured". The webhook answers 503 before its signature check. No D8a table
is read or written.

**Ordering:** this migration depends on `demo_workspace_refuse_row()`. Roll
it back **before** `202611141200_demo_workspace_foundation_rollback.sql`, and
**after** `202611301200_github_held_delivery_retention_rollback.sql` (it refuses
otherwise: that migration replaced one of its functions).

### Rollback

`202611201200_create_github_app_ingestion_rollback.sql`, manual only, as
`postgres`, in one transaction, **after** reverting the application to a
release before D8a:

```bash
psql -v ON_ERROR_STOP=1 --single-transaction -d <database> \
  -f 202611201200_create_github_app_ingestion_rollback.sql
```

It refuses, with nothing changed, while any deployment has `aws_region` NULL.
Set those rows deliberately first.

It loses every installation claim, install state, repository mapping, stored
event and held delivery. Deployment rows are kept.

It drops only objects that carry the migration's marker, never with CASCADE,
restores `aws_region NOT NULL`, and deletes its `schema_migrations` row.

## Classification -- `202611301200_github_held_delivery_retention.sql`

R2: retention for `github_held_deliveries`, the deliveries of installations no
organization has claimed. **Policy: 192 hours = 7-day hold + 24-hour grace.**
The 7 days (168 h) are the window in which a claim records a held delivery. The
24 h keep a row that is at the edge of that window while a claim is running.
`installation.created` is never removed by age.

It replaces `github_purge_held_deliveries()` (D8a: 7 calendar days measured with
`now()`, no dry run, never called). One transaction, as `postgres`, 3 s lock
timeout:

- **`github_purge_held_deliveries(p_cutoff timestamptz, p_limit integer) → integer`**
  removes at most `p_limit` (1 to 5,000) rows received strictly before
  `p_cutoff`, oldest first, of every installation, and returns how many. The
  caller computes the cutoff once per run: run start minus 192 hours. Rows are
  chosen by the cutoff alone. `now()` appears once, in a refusal made before any
  row is read: a NULL, infinite or too recent cutoff (newer than 168 hours ago)
  raises `22023`, because it would remove deliveries a claim can still record.
  Rows a claim is releasing are skipped, never waited for.
- **`github_count_purgeable_held_deliveries(p_cutoff timestamptz)`** is the dry
  run: `candidates` and `protected_installer`, counts only. It is `STABLE`:
  Postgres blocks direct writes in it. `STABLE` says nothing about a function it
  would call, so it calls none but the built-ins it needs (`isfinite`, `now`,
  `count`); the migration reads its stored definition and refuses to commit
  otherwise. Same refusal, same row test.
- Both are `postgres`-owned `SECURITY DEFINER`, `SET search_path = pg_catalog,
  pg_temp` and no other setting, EXECUTE for `devcontrol` only, no default
  arguments.
- **Comments only** on `pipeline_events` (its "180 days" was never enforced) and
  `github_held_deliveries`. Both keep the D8a marker, which the D8a rollback
  requires.

No table, column, index, policy, trigger, table grant or row changes. Locks:
`SHARE UPDATE EXCLUSIVE` on the two tables for the comments, which does not
block reads or writes.

**No application code calls either function yet** (the job wiring is R2b). Apply
it before merging; the running release calls neither the old nor the new one.
Never call the purge by hand on production, and not in a rolled-back probe
either: it spans every installation.

### Rollback

`202611301200_github_held_delivery_retention_rollback.sql`, manual only, as
`postgres`, in one transaction, after reverting to a release that calls neither
function, and **before** `202611201200_create_github_app_ingestion_rollback.sql`
(which refuses while the old function is missing):

```bash
psql -v ON_ERROR_STOP=1 --single-transaction -d <database> \
  -f 202611301200_github_held_delivery_retention_rollback.sql
```

It restores the D8a function exactly (checked by hash) and both D8a comments,
and deletes the `schema_migrations` row. It refuses, with nothing changed, if
the functions or comments are not this migration's. No row changes.

## Classification -- `202612011200_create_cost_anomalies.sql`

Anomalies PR-1: spend anomalies per AWS service, detected from the daily
`UnblendedCost` per `SERVICE` that DevControl already reads. One transaction,
as `postgres`, 3 s lock timeout. **Four tenant tables**, `postgres`-owned, row
level security enabled and forced, one tenant policy each (`organization_id` =
`app.current_organization_id`), `demo_workspace_refuse_row` triggers
(202611141200), and **no `DELETE` for `devcontrol` on any of them**:

- `cost_anomaly_days`: one row per (organization, AWS account, service,
  finished UTC day), `UNIQUE` on those four columns: the canonical identity.
  Status `open | acknowledged | resolved | not_anomaly | withdrawn`; the
  figures and evidence a finding is shown with (spend, baseline median, the 14
  baseline dates, thresholds, rule version, severity, check outcomes, first
  detected, last evaluated). A day that no longer qualifies is marked
  `withdrawn` with `withdrawn_at` and the revised spend, never deleted.
  `SELECT, INSERT, UPDATE`.
- `cost_anomaly_status_history`: every status change (actor `system` or a user
  id, from, to, reason, time). A composite foreign key to
  `cost_anomaly_days (id, organization_id)`, so an entry can never name another
  organization's finding. Append-only: `SELECT, INSERT`.
- `cost_anomaly_runs`: one row per detection or credit-evidence run (outcome,
  error code, finished-through day, services evaluated, services with too
  little history). Written once: `SELECT, INSERT`.
- `cost_anomaly_credit_evidence`: per (organization, AWS account, service),
  whether the latest monthly `RECORD_TYPE` read saw Credit lines and the last
  month it did, tied to that read's run (composite foreign key).
  `SELECT, INSERT, UPDATE`.

It refuses to run unless `organizations` and `users` exist with `uuid` ids,
`demo_workspace_refuse_row()` exists and none of the four tables does. Its
self-check refuses to commit unless each table is owned by the runner, forced,
has exactly one policy, the exact privileges above, nothing for `PUBLIC` and
its demo trigger.

Additive: no existing table, column or row changes. Locks: `SHARE ROW
EXCLUSIVE` on `organizations` and `users` for the foreign keys (catalog only,
milliseconds once granted).

**Safe under the release already running and under PR-1 with its flag off.**
Nothing reads or writes these tables while `COST_ANOMALY_DETECTION_ENABLED` is
not `"true"` (`backend/src/config/cost-anomalies.ts`, default off): every
`/api/cost-anomalies` route answers 503 after authentication and the Pro gate,
no detection runs, and the daily job does nothing
(`cost-anomalies-flag-off.test.ts` proves it with the tables absent). PR-1 can
therefore be merged before this migration is applied. **Apply it, separately
authorized, before the flag is turned on.**

### Rollback

`202612011200_create_cost_anomalies_rollback.sql`, manual only, as `postgres`,
in one transaction, with the flag off:

```bash
psql -v ON_ERROR_STOP=1 --single-transaction -d <database> \
  -f 202612011200_create_cost_anomalies_rollback.sql
```

Roll it back **before** `202611141200_demo_workspace_foundation_rollback.sql`,
which refuses while these tables carry its `demo_workspace_refuse_row` trigger.

It drops the four tables (children first, each checked for the migration's
marker, never with `CASCADE`) and deletes the `schema_migrations` row. It
refuses, with nothing changed, if any of the four is missing or unmarked. Loses
every finding, status change, run record and credit-evidence row; nothing
else.

## Classification -- `202612091200_create_platform_feature_switches.sql`

Multi-region default-on PR-1 (founder rulings D1 option A and OD-1): the
platform-wide kill switch and PR-2's signup seed, in one migration. One
transaction, as `postgres`, 3 s lock timeout.

- `platform_feature_switches`: one row per platform switch, keyed by `flag`
  (`CHECK` `^[a-z][a-z0-9_]{0,63}$`). `global_enabled = false` turns the
  feature OFF for every organization, whatever its own
  `organization_feature_flags` row says; `new_org_default` is PR-2's (nothing
  reads it in PR-1). Seeded with one row, `multi_region_discovery`,
  `global_enabled = true`, `new_org_default = false`: every organization keeps
  exactly the effect of its stored row and no new workspace gets one, so
  applying it changes nothing anyone sees. The insert is `ON CONFLICT DO
  NOTHING`: a re-run never overwrites a staff change. **Global, not tenant
  data**: no `organization_id`, so no row level security and no tenant policy
  (the documented exception, like `platform_staff`). `devcontrol`: `SELECT`
  only; it is written by the owner with the kill-switch runbook's SQL.
- `seed_new_org_feature_flags(uuid) RETURNS boolean`: `SECURITY DEFINER`,
  owned by `postgres`, `SET search_path = pg_catalog, public, pg_temp` (pg_temp
  explicitly last, `tenant-table-ownership.test.ts`), every relation
  schema-qualified, `EXECUTE` for `devcontrol` only. It enables
  `multi_region_discovery` only for the caller's own workspace (founder FD-5:
  `p_org::text` must equal `current_setting('app.current_organization_id',
  true)`, the comparison every tenant policy makes; otherwise it returns false
  before reading or writing anything), only for a workspace created in the last
  10 minutes, only while `global_enabled AND new_org_default`, and never changes
  an existing row (`ON CONFLICT DO NOTHING`). **No code calls it until PR-2**,
  whose signup must set the tenant tag to the new workspace before the call.

It refuses to run unless the runner is a superuser, `devcontrol` exists,
`organizations` (`id uuid`, `created_at timestamptz`) and
`organization_feature_flags` exist, and any existing table or function of the
same name carries the marker `[202612091200_create_platform_feature_switches]`
(it never adopts an unmarked object). Re-run over its own objects, it changes
nothing. Its self-check refuses to commit unless the table is owned by the
runner, has no row level security, gives `devcontrol` exactly `SELECT` and
`PUBLIC` nothing, holds the switch row, and the function is owned by the
runner, `SECURITY DEFINER`, sets only that `search_path`, is `EXECUTE` for
`devcontrol` and not `PUBLIC`, and carries the FD-5 tenant check.

Additive: no existing table, column, row, grant or policy changes; no lock on
an existing table beyond the catalog.

**Apply it BEFORE the PR-1 code deploys.** The PR-1 resolver
(`backend/src/repositories/multi-region-switch.repository.ts`) reads a missing
table, like a missing row, as OFF: a PR-1 release running without this
migration scans every workspace's home region only, as if the switch were off.
The release already running does not read the table.

### Rollback

`202612091200_create_platform_feature_switches_rollback.sql`, manual only, as
`postgres`, in one transaction, **after reverting the PR-1 code** (a PR-1
release without the table reads multi-region discovery as OFF for everyone):

```bash
psql -v ON_ERROR_STOP=1 --single-transaction -d <database> \
  -f 202612091200_create_platform_feature_switches_rollback.sql
```

It drops the function and the table (each checked for the marker, never with
`CASCADE`) and deletes the `schema_migrations` row. It refuses, with nothing
changed, if either is missing or unmarked. **Every
`organization_feature_flags` row is kept**: no workspace's stored preference
changes.

## Classification -- `202612091400_add_discovery_job_region_history.sql`

Multi-region default-on PR-3 (observability). Adds two NULLable columns to
`resource_discovery_jobs`, which is `postgres`-owned in production (so the
owner must run it), and nothing else:

- `region_history JSONB`: one multi-region scan's per-region results (founder
  ruling D16), written once after the job finished, in a separate fail-soft
  statement (`backend/src/services/region-history.ts`). A versioned object:
  CHECK `resource_discovery_jobs_region_history_versioned` requires an object
  whose `"v"` is a positive integer. NULL: a home-region-only scan, an older
  job, or a worker that stopped before writing it.
- `aws_account_id VARCHAR(12)`: the 12-digit AWS account the job scanned
  (MA-D19), written when the job opens. CHECK
  `resource_discovery_jobs_aws_account_id_digits` (twelve digits). **No
  backfill** (founder ruling Q1): every older job stays NULL (unknown).

Neither column is returned by the API (`backend/src/repositories/discovery-job-dto.ts`)
or written to a log. No grant, policy or row level security setting changes:
the self-check refuses to commit when `devcontrol` could write some column of the
table but not the new column it writes (column-level grants), when a new column
has a value (no backfill), or when a column or constraint is not as described.
It refuses to run when either column already exists, or as a non-superuser.

One transaction, as `postgres`, 3 s lock timeout. `ADD COLUMN` takes `ACCESS
EXCLUSIVE` on `resource_discovery_jobs` until COMMIT (no default, so no
rewrite); the two `VALIDATE CONSTRAINT`s scan the table under it (every value
is NULL).

**Safe under the release already running**: nothing before PR-3 reads or writes
either column, and the old `SELECT *` job reader is replaced by an allowlist in
PR-3 itself. PR-3's code checks that the columns exist before writing them.
**Apply it before deploying PR-3, after multi-region PR-1's migration.**

### Rollback

`202612091400_add_discovery_job_region_history_rollback.sql`, manual only, as
`postgres`, in one transaction, after reverting to a release that does not
write the columns:

```bash
psql -v ON_ERROR_STOP=1 --single-transaction -d <database> \
  -f 202612091400_add_discovery_job_region_history_rollback.sql
```

It drops the two marked constraints and the two marked columns (never with
`CASCADE`) and deletes the `schema_migrations` row. It refuses, with nothing
changed, if either column or constraint is missing or unmarked. Loses every
stored region history and every job's recorded AWS account; nothing else.

## Classification -- `202612141200_add_aws_connection_checks_compute_optimizer_readiness.sql`

Compute Optimizer PR-2 (founder ruling D4). It is administrative because
`aws_connection_checks` is `postgres`-owned (row level security forced). It
changes that table only:

- adds `compute_optimizer_readiness JSONB`, nullable with no default: what the
  post-connect check (Connect, Check again) or the scan last found about AWS
  Compute Optimizer for the connection: permission readiness kept apart from
  enrollment, the readiness, the failure class and the hold before the next call
  (`backend/src/services/compute-optimizer-readiness.ts`). Fixed words and dates
  only. CHECK `aws_connection_checks_compute_optimizer_readiness_versioned`: an
  object whose `"v"` is a positive integer stored as a JSON number (`{"v":"1"}`
  is refused). **No backfill**: every row reads NULL;
- replaces the unnamed `policy_trigger` CHECK from `202611111200`
  (`aws_connection_checks_policy_trigger_check`) with the named
  `aws_connection_checks_policy_trigger_known`: the same four values plus
  `scan_rightsizing` (a scan re-compared a role with no usable saved compare
  before deciding whether to call Compute Optimizer, ruling D3). Every existing
  row keeps its value.

It refuses, with nothing applied, as a non-superuser, when the table is missing
or owned by another role, when the column or either new constraint exists, or
when `aws_connection_checks_policy_trigger_check` is not exactly the CHECK
`202611111200` created. Its self-check refuses to commit unless the column is
marked, nullable, `jsonb`, without a default and empty; both constraints are
marked and validated; `policy_trigger` has exactly one CHECK; row level security
is still enabled and forced; and `devcontrol` can `SELECT`, `INSERT` and
`UPDATE` the column. No grant changes.

One transaction, as `postgres`, 3 s lock timeout. `ADD COLUMN` and the two
validations take `ACCESS EXCLUSIVE` on `aws_connection_checks` until COMMIT (one
row per connection).

**Safe in either order with the release.** The release before PR-2 never reads
or writes the column and never writes `scan_rightsizing`. The PR-2 release reads
the column only while the EC2 rightsizing gate is on (it is off: the catalog rule
is planned), reads a missing column as nothing stored, and logs and skips a
write it cannot make. It must be applied before C4b-on switches the gate on.

### Rollback

`202612141200_add_aws_connection_checks_compute_optimizer_readiness_rollback.sql`,
manual only, as `postgres`, in one transaction, after reverting to a release
before PR-2 or while the gate is off:

```bash
psql -v ON_ERROR_STOP=1 --single-transaction -d <database> \
  -f 202612141200_add_aws_connection_checks_compute_optimizer_readiness_rollback.sql
```

It loses every connection's stored readiness and hold, and every compare a
rightsizing scan saved: on rows whose `policy_trigger` is `scan_rightsizing`,
`policy_result`, `policy_checked_at`, `policy_trigger` and
`policy_contract_version` become NULL (the next Connect, Check again or refused
scan listing compares again). It then restores
`aws_connection_checks_policy_trigger_check` exactly as `202611111200` created it,
drops the marked column and constraints (never with `CASCADE`) and deletes the
`schema_migrations` row. It refuses, with nothing changed, unless it runs as a
superuser that owns `aws_connection_checks` (the same preflight as the apply
file), the column and both constraints carry the marker, and the original CHECK
name is free.

## Classification -- `202612251200_create_remediation_approvals.sql`

Auto-Remediation PR-1. Creates seven tenant tables, postgres-owned, with row
level security enabled and forced and one tenant policy each:
`remediation_pause_states`, `remediation_access_roles`,
`aws_org_remediation_external_ids`, `remediation_approvals`,
`remediation_verifications`, `remediation_snapshots` and `remediation_events`.
It also extends `remediation_executions` and `remediation_step_claims`
(`202611051200`), which have had no writer: one run per approval, ever, and only
the two known AWS steps. Triggers refuse any change to what a run or a step claim
belongs to, and `devcontrol` may update only their status and timestamp columns
(it had UPDATE on every column; the rollback gives that back). A new run must be
`running` and use its approval's AWS connection. A recorded verification result
cannot be changed, and `devcontrol` cannot update a verification at all.

**`devcontrol` can DELETE from none of them.** Its exact privileges are listed at
the top of the file, and the self-check refuses to commit if any differ.
Approvals are immutable by trigger: only their status moves forward, and
`approved_by` may become NULL when that user's row is deleted. The database clock
sets the 24-hour expiry.

**New role: `devcontrol_remediation_purge`** (`NOLOGIN BYPASSRLS`): SELECT and
DELETE on the nine remediation tables, `organizations (id, deleted_at)`, and
nothing else. It is created once per server. A role of that name with other
attributes is refused. `devcontrol` is not a member of it.

**Retention.** `remediation_purge(mode, limit)` is the only thing that deletes
these rows, and runs only as that role. It removes an approval with everything
linked to it two years after the approval was created, and a closed workspace's
rows from 7 days after `organizations.deleted_at`. `dry_run` counts and changes
nothing. It asks `remediation_purge_is_held(organization)` first, the hook for
legal holds (always false today). An operator runs it once a day with
`backend/scripts/purge-remediation-records.js`: `REMEDIATION_PURGE_MODE` is
`dry_run` unless set, and exit code 2 is the day-25 alert. It must be set to
`delete` before `REMEDIATION_APPROVALS_ENABLED` is turned on.

It refuses, with nothing applied, as a non-superuser, when a new table exists,
when an extended table is missing, unmarked or **holds any row**, or when
`202611141200_demo_workspace_foundation` is not applied. One transaction, as
`postgres`, 3 s lock timeout; ACCESS EXCLUSIVE on the two empty tables.

**Safe in either order with the release.** Until it is applied, the new routes
answer 503. The flag is off, and only pausing is reachable without it.

### Rollback

`202612251200_create_remediation_approvals_rollback.sql`, manual only, as
`postgres`, in one transaction, **before** the rollbacks of
`202611141200_demo_workspace_foundation` and `202611051200_aws_disconnect_expand`:

```bash
psql -v ON_ERROR_STOP=1 --single-transaction -d <database> \
  -f 202612251200_create_remediation_approvals_rollback.sql
```

It refuses, with nothing changed, while any of the seven tables holds a row
(they are customers' history, and a pause is a safety setting) or an object has
no marker. It restores the two extended tables exactly, never uses `CASCADE`,
and deletes the `schema_migrations` row. The role stays, with no privilege left
in this database, because roles belong to the whole server.

## Classification -- `202612301200_remediation_execution.sql`

Auto-Remediation PR-2. **Requires `202612251200_create_remediation_approvals`.**
No new table and no backfill. On that migration's tables it:

- adds `lease_token`, `lease_expires_at` and `next_run_at` to
  `remediation_executions`, for the background worker that carries a run;
- lets `devcontrol` UPDATE what PR-1 withheld because nothing wrote it: the two
  check results and the three columns above, a step claim's `aws_request_id`, and
  a verification's progress and result. Still no DELETE anywhere;
- replaces the three guards, so the database itself refuses a snapshot or a stop
  whose checks did not pass or are over 60 seconds old, a stop without a completed
  snapshot, a second outcome for a step, any change to how a run ended, a
  verification without a stop, and `stopped_by_devcontrol` without an accepted
  and verified stop. A run is inserted without a result and a step claim without
  an answer, so neither can be written ready-made;
- adds `remediation_due_runs(limit)`, `SECURITY DEFINER`: ids of the runs due for
  the worker, across workspaces (each one's first before any one's second), and
  nothing else. EXECUTE for `devcontrol` only;
- adds `aws_connection_id` to `remediation_events` (E1): the AWS connection an
  event is about when it has no approval, with a foreign key to
  `aws_accounts (id, org_id)`, so it is one of the same workspace. A check then
  requires an approval or a connection on every event except `pause.paused` and
  `pause.resumed`. The key has no `ON DELETE`: a connection that this history
  names can't be deleted before the history is (`remediation_purge`). Where
  `aws_accounts` doesn't exist (CI's bootstrap) the key is skipped with a notice;
- adds the trigger `remediation_approval_account` (E2): a new approval is refused
  unless its `aws_account_id` is the account of its `aws_connection_id`, in its
  workspace. `202612251200` already refuses any later change of either.

It refuses, with nothing applied, as a non-superuser, when the guards are missing
or not marked by `202612251200`, when its function already exists, when
`aws_accounts` lacks the index `202611111200` puts on it, when an approval already
stored names another account than its connection's (the message says how many), or
when an event already stored has no approval and is not a pause or a resume. One
transaction, as `postgres`, 5 s lock timeout and 5 s statement timeout. After its
read-only checks it takes every table lock, briefly: SHARE ROW EXCLUSIVE on
`aws_accounts` (it can still be read), then in one statement ACCESS EXCLUSIVE on
`remediation_approvals`, `remediation_executions`, `remediation_step_claims`,
`remediation_verifications` and `remediation_events`, in that order. The rollback does the same, with ACCESS
EXCLUSIVE on `aws_accounts` too, because it drops the foreign key.
Because the two timeouts are equal, a run blocked by another session reports
`canceling statement due to statement timeout`, not a lock timeout. It means the
same: a lock was not free within 5 s and nothing was applied. Try again later.

**Apply it before either remediation flag is turned on**:
`REMEDIATION_APPROVALS_ENABLED` or `ENABLE_AUTOMATED_REMEDIATION`. Either order
with the release is safe while both are off: until it is applied the worker logs
that it is idle, and pausing and resuming work as before.
`REMEDIATION_APPROVALS_ENABLED` is the flag that opens the remediation role
routes: with it on and this migration not applied, setting up, checking or
removing the remediation role fails, with nothing stored, because its history
needs the new column.

### Rollback

`202612301200_remediation_execution_rollback.sql`, manual only, as `postgres`, in
one transaction, **before** `202612251200`'s rollback. It refuses while any run
exists, or any event that names a connection (one is written as soon as an owner
sets up the role), restores the three guards, the trigger and the grants exactly, never uses
`CASCADE`, and deletes the `schema_migrations` row.

## Classification -- `202701031200_add_aws_account_scope.sql`

**The AWS account on every AWS-derived row, enforced by the database (M8 V1-A).**
Adds `aws_account_ref` to thirteen tables, stamped by a column default
(`resource_discovery_jobs` already has `aws_account_id`), and RESTRICTIVE
policies on twenty-one: two on each of the nineteen tables that hold the
account, one on each of the two whose rows follow their resource
(`compliance_check_evaluations`, `framework_evaluation_reconciliations`). A
session then works in one AWS account as it works in one workspace.
`risk_score_history` gets row level security, forced, with a workspace policy.
It needs ownership (columns, policies, functions, indexes).

**No full account ID in the new columns.** Earlier releases return these rows
whole to members and viewers. The columns hold a reference instead: 32 letters
made from the account ID and a random key (`aws_account_ref_key`, one row,
readable by `postgres` only). The key is part of the database: a restore
without it leaves references that match no account.

**Order: either.** The migration and the release run without each other, before,
after, and through a rollback of one or both, and no order shows an account ID
(`aws-account-rollout.db.test.ts`). Planned order:

1. Run `scripts/sql/m8_v1a_account_readiness_check.sql` as `postgres` (read
   only, counts only). Report 1 must be all zeros. Any trace, or any
   `rows_before_connection`, above zero in report 2: stop and ask the founder.
2. Confirm that no login role other than `devcontrol` and superusers reads these
   tables: it could not call the scope functions, and its queries would fail.
3. Apply. Every table it reads or writes is locked at the start, 5 s in total,
   and none later. Every statement after that has the same 5 s limit. A timeout
   applies nothing. While waiting for a lock (the first statement): retry at most
   twice. In the backfill: don't retry, see "How long".
4. Deploy the release.

**Who can turn an account ID into its reference.** `aws_account_ref()` and the
key are `postgres` only. The application role gets a reference only for an
account that the workspace it is tagged with has a connection row for. That is
no barrier against someone who runs SQL as that role. Two ways are left, both
accepted: it can add a connection row for an account no workspace holds yet, as
connecting an account must, and ask; and it can tag itself as another workspace
and read that workspace's reference, without adding a row. The reference
protects what the application returns to people.

**How long.** After the locks, every page and job that reads one of the 21
changed tables or `aws_accounts` waits until the commit. The other tables with a
workspace column are only read: pages and jobs go on using them. No statement may
run for more than 5 s, and the whole backfill is one statement. Longer than that,
and everything is rolled back.

| Rows in the tables it reads | Total, PG 16 / PG 14 | Backfill, PG 16 / PG 14 |
|---|---|---|
| about 6,700 (1x, production-like) | 0.7 s / 0.8 s | 0.5 s / 0.6 s |
| about 33,000 (5x) | 3.0 s / 2.8 s | 2.6 s / 2.4 s |
| about 67,000 (10x) | refused at 5 s / 5.3 s | over 5 s / 4.7 s |

It grows with the number of rows, and with what they hold: a row with any other
12-digit number in it, a byte count for example, takes far longer to read. With
one in every row, about 67,000 rows are refused on both versions. The Q-3 check
reads the same tables with the same pattern, so if it is slow on production, this
will be too. When the backfill is refused, or from about 5x, move it out of this
transaction first.

**Changing a workspace's AWS account in place (by hand; the app has no such
switch), until V1-D drops today's keys:** in the same transaction, set
`aws_account_ref = NULL` on that workspace's rows of the thirteen tables.
Otherwise the earlier account's rows are hidden from the new account but still
hold the keys without the account: the new account's scans fail on them
(`23505`), and its cost findings are dropped without an error. Rows with no
account are read, claimed and refreshed as before V1-A.

**Older migrations of these tables.**
`202611101200_transfer_tenant_table_ownership.sql` can't be run again while this
one is in place: it accepts only the two tenant policies on each of its tables.
Roll this one back first, and apply it again after. If
`202612011200_create_cost_anomalies.sql` or another migration that creates one
of these tables is ever rolled back and applied again, apply this one again too:
its policies went with the tables. It is safe to run twice.

### Rollback

Manually, as `postgres`, before or after the release is rolled back:

```bash
psql -v ON_ERROR_STOP=1 --single-transaction -d <database> \
  -f 202701031200_add_aws_account_scope_rollback.sql
```

It loses only which account the rows of the thirteen tables were attributed to
(and the key); applying the migration again fills them again. It turns row level
security on `risk_score_history` off again, as it was.
`resource_discovery_jobs.aws_account_id` and its values stay. It refuses, with
nothing changed, while a workspace has two active connections or rows of two
accounts, or when an object is missing or unmarked.

## Classification -- `202701061200_add_snapshot_connection_fk.sql`

**A risk snapshot can only name its own workspace's AWS connection (M8 V1-B, D1).**
One composite foreign key, `risk_score_history (aws_connection_id,
organization_id)` to `aws_accounts (id, org_id)`, on the unique index that
`202611111200` added. It needs ownership of both tables. The key holds the
connection's ID and the workspace, never the AWS account ID. A snapshot with no
connection stays allowed.

It also fills the snapshots that have no connection, by V-7, the rule of
`202701031200`'s backfill (V1B-2): only a workspace whose one `aws_accounts` row
is active, with a role ARN that names the same account, and nothing stored for it
that names another account or connection. And only snapshots written since it was
connected. `scripts/sql/m8_v1a_account_readiness_check.sql` shows which workspaces
qualify (`assign`).

**Refuses, with nothing applied**, when a stored snapshot names a connection
that is not its workspace's. It prints how many and clears none: they are
evidence of an earlier connection.

**Order: either.** The release runs without it, and earlier releases run with
it. It needs nothing from `202701031200`.

**Locks.** At the start, in one ordered pass, held until commit: `aws_accounts` and
`risk_score_history` (ACCESS EXCLUSIVE), and every other table with a workspace
column (ACCESS SHARE: only read, pages and jobs go on using them).
`lock_timeout` and `statement_timeout` are 5 s for every statement. A timeout
applies nothing.

**How long.** It reads the same tables as `202701031200`'s backfill, so the table
under "How long" there applies, plus the snapshots.
Measured on an idle laptop, PostgreSQL 16 and 14, 203 workspaces and hardly any
other rows: 0.1 s for 1,000 snapshots, 0.8 s for 11,000, 2.5 s for 31,000, 4.6 s for
61,000; 101,000 are refused at 5 s. Other tables' rows and a loaded machine lower that.
Count the snapshots first (`SELECT count(*) FROM risk_score_history;`), and apply
it at a quiet time.

**From then on** an `aws_accounts` row that a snapshot names cannot be deleted
by hand (`23503`). The application never deletes one: it retires it.

### Rollback

Manually, as `postgres`, before or after the release is rolled back:

```bash
psql -v ON_ERROR_STOP=1 --single-transaction -d <database> \
  -f 202701061200_add_snapshot_connection_fk_rollback.sql
```

It drops the key and loses no data; the migration can be applied again.

## Classification -- `202701061300_refuse_foreign_aws_accounts.sql`

**The six tables that hold an AWS account ID refuse another workspace's (M8 V1-B,
V1B-1).** `resource_discovery_jobs`, `cost_anomaly_runs`, `cost_anomaly_days`,
`cost_anomaly_credit_evidence`, `observability_collection_scopes` and
`resource_telemetry_observations`. It needs ownership of the tables and of V1-A's
function.

- `current_aws_account_scope()` is replaced: V1-A's body, and a chosen account the
  workspace has no connection to gives NULL, so nothing is shown or accepted.
- New `aws_account_is_of_workspace(account)`, and one restrictive policy per table,
  `<table>_aws_account_owned`: a row written names an account the workspace has a
  connection to, of any status, or none. The function alone is not enough: with no
  account chosen and no active connection, V1-A's policies accept any account.

**Order: after `202701031200`**, which it checks, and in either order with
`202701061200` and the release. A separate file from `202701061200` because that one
needs nothing from V1-A, locks other tables and reads rows; each can be applied and
rolled back alone. If V1-A's file is ever run again, run this one again after it.

**Locks.** The six tables, at the start, held until commit; `lock_timeout` and
`statement_timeout` are 5 s for every statement. It reads and changes no row. A
timeout applies nothing.

**Stored rows stay as they are.** One that already names an account the workspace
has no connection to can be read and deleted, but no longer updated. To count them
first, read only (repeat for each of the six tables):

```sql
SELECT count(*) FROM resource_discovery_jobs t
 WHERE aws_account_id IS NOT NULL
   AND NOT EXISTS (SELECT 1 FROM aws_accounts a
                    WHERE a.org_id = t.organization_id AND a.account_id = t.aws_account_id);
```

### Rollback

Manually, as `postgres`, before or after the release is rolled back:

```bash
psql -v ON_ERROR_STOP=1 --single-transaction -d <database> \
  -f 202701061300_refuse_foreign_aws_accounts_rollback.sql
```

It drops the six policies and the new function, and puts back V1-A's own function.
No data is lost. From then on only the application checks the account.

`202612091400`'s rollback drops a column one of these policies uses, and refuses
while it exists: roll this file back first, then `202701031200`. If
`202612011200`'s or `202610281200`'s tables are ever dropped and made again, apply
`202701031200` and then this file again.

## Classification -- `202701071200_create_spend_alerts.sql`

**Four new tables for spend alerts (Alerts PR 1, recording only).** It changes no
existing row, column or policy. Administrative because it makes tenant tables with
forced row level security, and foreign keys and a trigger that need ownership.

- `spend_alert_recording`: when recording started, per workspace and AWS account. The
  database sets the time, and the application can't choose or change it.
- `spend_alerts`: one row per alert, for one workspace, account and service.
- `spend_alert_days`: the days of an alert, each a cost finding. A day is in one alert.
- `spend_alert_events`: what happened to an alert. The application can only add to it.

Each has the tenant policy, for every command. The three with an account also refuse a
new row for an account the workspace has no connection row for (V1B-1); a disconnected
one still counts (al1r-3). That applies to `INSERT` only, so people can still
acknowledge and resolve the alerts of an account whose connection was replaced or
removed (al1-2). None is limited to the *chosen* account:
the application does that (alp-3), and `spend-alerts.static.test.ts` guards it.
`devcontrol` can't delete from any of them, and may set only the columns listed in the
file. `email_state` allows only `emails_off`: nothing is sent, and no recipient is stored.

**Order: after `202612011200`, `202611141200` and `202701061300`**, which it checks.
In either order with the release: without the tables the application runs as
before. With `SPEND_ALERT_RECORDING_ENABLED` on and no tables, each recording pass
logs one line (`tables_missing`) and records nothing. Turn the switch on after both.

**Locks.** `cost_anomaly_days`, `organizations` and `users` at the start, held until
commit: they can be read meanwhile, but not written. `lock_timeout` is 3 s and
`statement_timeout` 5 s. It reads no rows of them. A timeout applies nothing; try again.

### Rollback

Manually, as `postgres`. Turn `SPEND_ALERT_RECORDING_ENABLED` off first.

```bash
psql -v ON_ERROR_STOP=1 --single-transaction -d <database> \
  -f 202701071200_create_spend_alerts_rollback.sql
```

It refuses while any of the four tables holds a row, because those alerts would be
lost. To delete them on purpose, add
`-c "SET LOCAL spend_alerts.delete_recorded_alerts = 'yes'"` before `-f`.
The findings are not touched.
Unlike the migration, it also keeps readers of `organizations`, `users` and
`cost_anomaly_days` waiting until it commits (about 15 ms on an idle laptop).

`202612011200`, `202611141200` and `202701061300` make things these tables use. Before
rolling back any of them, roll this one back.
