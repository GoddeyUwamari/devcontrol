-- Migration: Compute Optimizer readiness on aws_connection_checks (Compute Optimizer PR-2, D4)
--
-- EC2 rightsizing reads AWS Compute Optimizer only for a role that is ready for it
-- (role contract v2 with SecurityAudit and ViewOnlyAccess attached). What the
-- post-connect check (Connect, Check again) and the scan last found about that
-- readiness is kept per connection, with the hold that spaces out the next call
-- (not enrolled 24 h; AccessDenied until the role changes or 24 h; any other
-- failure 30 min). Permission readiness is kept apart from enrollment. This
-- migration changes, on aws_connection_checks (one row per aws_accounts row;
-- postgres-owned, row level security forced):
--
--   + compute_optimizer_readiness  jsonb, nullable, no default: a versioned object
--                                  of fixed words and dates (backend
--                                  compute-optimizer-readiness.ts); never an AWS
--                                  message, an ARN, an account ID or a credential
--   + CHECK aws_connection_checks_compute_optimizer_readiness_versioned:
--                                  the value is an object whose "v" is a positive integer,
--                                  stored as a JSON number ({"v":"1"}, a string, is refused)
--   ~ the policy_trigger CHECK allows one more value, 'scan_rightsizing' (a scan
--     re-compared a role with no usable saved compare before deciding whether to
--     call Compute Optimizer, ruling D3). The unnamed column CHECK
--     aws_connection_checks_policy_trigger_check (from 202611111200) is replaced by
--     the named aws_connection_checks_policy_trigger_known with the same four
--     values plus that one. Every existing row keeps its value.
--
-- No backfill: every existing row reads NULL ("nothing checked yet"). Nothing
-- writes the column while the EC2 rightsizing gate is off (the catalog rule is
-- planned), so after this migration it stays NULL in production until C4b-on.
-- Private notes: compute-optimizer/pr2-stage-a.md §2.2, P2-D4; pr2-build.md.
--
-- REFUSES (nothing applied) when not run as a superuser, when
-- aws_connection_checks is missing or not owned by the role running this, when
-- the column or either new constraint already exists, or when the policy_trigger
-- CHECK is not exactly the one 202611111200 created. Checks itself before commit.
--
-- The column and both new constraints carry the marker
-- [202612141200_add_aws_connection_checks_compute_optimizer_readiness] in their
-- comment; the paired rollback changes nothing unless every marker is there.
--
-- ADMINISTRATIVE MIGRATION (database/migrations-admin/README.md):
-- aws_connection_checks is postgres-owned, so ALTER TABLE needs the owner. The
-- application role reaches the new column through its existing table-level
-- SELECT, INSERT and UPDATE; no grant changes. The release running when this is
-- applied never reads or writes the column, and never writes 'scan_rightsizing'.
-- The PR-2 release tolerates the column being absent (it reads as nothing stored,
-- and a write is logged and skipped), so the order of release and migration does
-- not matter while the gate is off. The runner applies this file and its ledger
-- row in ONE transaction: any failure, including the 3 s lock timeout below,
-- leaves nothing applied. Lock: ACCESS EXCLUSIVE on aws_connection_checks for the
-- ADD COLUMN and both CHECK validations (one row per connection; milliseconds
-- once granted).
--
-- Written for PostgreSQL 14 and later.

SET LOCAL lock_timeout = '3s';

DO $$
BEGIN
  IF current_setting('is_superuser') <> 'on' THEN
    RAISE EXCEPTION 'run as a superuser (postgres) -- refusing to proceed.';
  END IF;
  IF to_regclass('public.aws_connection_checks') IS NULL THEN
    RAISE EXCEPTION 'aws_connection_checks does not exist (apply 202611111200_create_aws_connection_checks.sql first) -- refusing to proceed.';
  END IF;
  IF pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid = 'public.aws_connection_checks'::regclass)) <> current_user THEN
    RAISE EXCEPTION 'aws_connection_checks is not owned by the role running this migration -- refusing to proceed.';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_attribute
     WHERE attrelid = 'public.aws_connection_checks'::regclass AND NOT attisdropped
       AND attname = 'compute_optimizer_readiness'
  ) THEN
    RAISE EXCEPTION 'compute_optimizer_readiness already exists on aws_connection_checks -- refusing to proceed. Investigate before re-running.';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'public.aws_connection_checks'::regclass
       AND conname IN ('aws_connection_checks_compute_optimizer_readiness_versioned', 'aws_connection_checks_policy_trigger_known')
  ) THEN
    RAISE EXCEPTION 'a compute optimizer readiness or policy trigger constraint already exists on aws_connection_checks -- refusing to proceed. Investigate before re-running.';
  END IF;
  IF (SELECT count(*) FROM pg_constraint
       WHERE conrelid = 'public.aws_connection_checks'::regclass AND contype = 'c'
         AND conname = 'aws_connection_checks_policy_trigger_check'
         AND pg_get_constraintdef(oid) = 'CHECK (((policy_trigger)::text = ANY ((ARRAY[''connect''::character varying, ''check_again''::character varying, ''scan_access_denied''::character varying, ''role_replaced''::character varying])::text[])))') <> 1 THEN
    RAISE EXCEPTION 'aws_connection_checks_policy_trigger_check is not the CHECK 202611111200 created -- refusing to proceed. Investigate before re-running.';
  END IF;
END $$;

ALTER TABLE public.aws_connection_checks
  ADD COLUMN compute_optimizer_readiness JSONB,
  ADD CONSTRAINT aws_connection_checks_compute_optimizer_readiness_versioned
    CHECK (compute_optimizer_readiness IS NULL
           OR (jsonb_typeof(compute_optimizer_readiness) = 'object'
               AND COALESCE(jsonb_typeof(compute_optimizer_readiness->'v'), '') = 'number'
               AND COALESCE(compute_optimizer_readiness->>'v', '') ~ '^[1-9][0-9]{0,8}$')),
  DROP CONSTRAINT aws_connection_checks_policy_trigger_check,
  ADD CONSTRAINT aws_connection_checks_policy_trigger_known
    CHECK (policy_trigger IN ('connect', 'check_again', 'scan_access_denied', 'role_replaced', 'scan_rightsizing'));

COMMENT ON COLUMN public.aws_connection_checks.compute_optimizer_readiness IS
  '[202612141200_add_aws_connection_checks_compute_optimizer_readiness] What the post-connect check or the scan last found about AWS Compute Optimizer for this connection: permission readiness, enrollment, the readiness, the failure class and the hold before the next call. Fixed words and dates only; never an AWS message, ARN, account ID or credential. NULL: nothing checked.';
COMMENT ON CONSTRAINT aws_connection_checks_compute_optimizer_readiness_versioned ON public.aws_connection_checks IS
  '[202612141200_add_aws_connection_checks_compute_optimizer_readiness] The readiness is an object with a positive integer version "v", a JSON number.';
COMMENT ON CONSTRAINT aws_connection_checks_policy_trigger_known ON public.aws_connection_checks IS
  '[202612141200_add_aws_connection_checks_compute_optimizer_readiness] Why the policy compare ran: connect, check_again, scan_access_denied, role_replaced or scan_rightsizing (a scan re-compared before deciding whether to call Compute Optimizer).';

-- Self-check before commit: the marked, nullable jsonb column with no default and
-- no value in any row; the two marked, validated constraints; the old policy_trigger
-- CHECK gone and no other CHECK on policy_trigger; the table still postgres-owned
-- with row level security enabled and forced; the application role reaches the new
-- column with SELECT, INSERT and UPDATE.
DO $$
DECLARE
  marker CONSTANT TEXT := '[202612141200_add_aws_connection_checks_compute_optimizer_readiness]';
BEGIN
  IF (SELECT count(*) FROM pg_attribute
       WHERE attrelid = 'public.aws_connection_checks'::regclass AND NOT attisdropped AND NOT attnotnull AND NOT atthasdef
         AND attname = 'compute_optimizer_readiness' AND format_type(atttypid, atttypmod) = 'jsonb'
         AND starts_with(COALESCE(col_description(attrelid, attnum), ''), marker)) <> 1 THEN
    RAISE EXCEPTION 'compute_optimizer_readiness is not marked, nullable, jsonb and without a default -- refusing to commit.';
  END IF;
  IF EXISTS (SELECT 1 FROM public.aws_connection_checks WHERE compute_optimizer_readiness IS NOT NULL) THEN
    RAISE EXCEPTION 'compute_optimizer_readiness has a value in some row (no backfill) -- refusing to commit.';
  END IF;
  IF (SELECT count(*) FROM pg_constraint
       WHERE conrelid = 'public.aws_connection_checks'::regclass AND contype = 'c' AND convalidated
         AND starts_with(COALESCE(obj_description(oid, 'pg_constraint'), ''), marker)
         AND conname IN ('aws_connection_checks_compute_optimizer_readiness_versioned', 'aws_connection_checks_policy_trigger_known')) <> 2 THEN
    RAISE EXCEPTION 'the two new constraints are not marked and validated -- refusing to commit.';
  END IF;
  IF (SELECT count(*) FROM pg_constraint c
        JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY (c.conkey)
       WHERE c.conrelid = 'public.aws_connection_checks'::regclass AND c.contype = 'c' AND a.attname = 'policy_trigger') <> 1 THEN
    RAISE EXCEPTION 'policy_trigger does not have exactly one CHECK (the new one) -- refusing to commit.';
  END IF;
  IF NOT (SELECT relrowsecurity AND relforcerowsecurity FROM pg_class WHERE oid = 'public.aws_connection_checks'::regclass) THEN
    RAISE EXCEPTION 'row level security is no longer enabled and forced on aws_connection_checks -- refusing to commit.';
  END IF;
  IF EXISTS (
    SELECT 1 FROM unnest(ARRAY['SELECT', 'INSERT', 'UPDATE']) p
     WHERE NOT has_column_privilege('devcontrol', 'public.aws_connection_checks', 'compute_optimizer_readiness', p)
  ) THEN
    RAISE EXCEPTION 'devcontrol cannot SELECT, INSERT and UPDATE compute_optimizer_readiness -- refusing to commit.';
  END IF;
END $$;

DO $$ BEGIN
  RAISE NOTICE 'Migration 202612141200_add_aws_connection_checks_compute_optimizer_readiness completed';
END $$;
