-- Rollback: Compute Optimizer readiness on aws_connection_checks (Compute Optimizer PR-2, D4)
-- Paired with: 202612141200_add_aws_connection_checks_compute_optimizer_readiness.sql
--
-- Manual only. database/migrate.js never runs a file whose name contains
-- "rollback", and CI's schema bootstrap skips it too. Run it as the postgres
-- role in ONE transaction, stopping at the first error:
--
--   psql -v ON_ERROR_STOP=1 --single-transaction -d <database> \
--     -f 202612141200_add_aws_connection_checks_compute_optimizer_readiness_rollback.sql
--
-- Run it only AFTER the application has been reverted to a release before
-- Compute Optimizer PR-2, or while the EC2 rightsizing gate is off (the PR-2
-- release then never writes the column or 'scan_rightsizing', and reads a missing
-- column as nothing stored).
--
-- What is lost: every connection's Compute Optimizer readiness and its hold, and
-- every policy compare a rightsizing scan saved (policy_trigger 'scan_rightsizing'):
-- those rows' policy_result, policy_checked_at, policy_trigger and
-- policy_contract_version become NULL, so the original CHECK can be restored; the
-- next Connect, Check again or refused scan listing compares the role again. Every
-- other column and row of aws_connection_checks is kept.
--
-- Removes only the column and the two constraints carrying the paired migration's
-- marker, restores aws_connection_checks_policy_trigger_check exactly as
-- 202611111200 created it, and deletes the paired schema_migrations row. Refuses
-- (nothing changed) when not run as a superuser, when aws_connection_checks is
-- missing or not owned by the role running this (the apply file's preflight: a
-- non-superuser owner would have its UPDATE filtered by the forced row level
-- security and then fail restoring the CHECK, with a less clear error), unless
-- all three markers are there, or when the original CHECK name is taken. No
-- statement uses CASCADE.

SET LOCAL lock_timeout = '3s';

DO $$
DECLARE
  marker CONSTANT TEXT := '[202612141200_add_aws_connection_checks_compute_optimizer_readiness]';
BEGIN
  IF current_setting('is_superuser') <> 'on' THEN
    RAISE EXCEPTION 'run as a superuser (postgres) -- refusing to roll back.';
  END IF;
  IF to_regclass('public.aws_connection_checks') IS NULL THEN
    RAISE EXCEPTION 'aws_connection_checks does not exist -- refusing to roll back.';
  END IF;
  IF pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid = 'public.aws_connection_checks'::regclass)) <> current_user THEN
    RAISE EXCEPTION 'aws_connection_checks is not owned by the role running this rollback -- refusing to roll back.';
  END IF;
  IF (SELECT count(*) FROM pg_attribute
       WHERE attrelid = 'public.aws_connection_checks'::regclass AND NOT attisdropped
         AND attname = 'compute_optimizer_readiness'
         AND starts_with(COALESCE(col_description(attrelid, attnum), ''), marker)) <> 1 THEN
    RAISE EXCEPTION 'compute_optimizer_readiness is absent or was not created by the paired migration -- refusing to roll back.';
  END IF;
  IF (SELECT count(*) FROM pg_constraint
       WHERE conrelid = 'public.aws_connection_checks'::regclass
         AND conname IN ('aws_connection_checks_compute_optimizer_readiness_versioned', 'aws_connection_checks_policy_trigger_known')
         AND starts_with(COALESCE(obj_description(oid, 'pg_constraint'), ''), marker)) <> 2 THEN
    RAISE EXCEPTION 'the paired migration''s constraints are absent or not all marked -- refusing to roll back.';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_constraint
              WHERE conrelid = 'public.aws_connection_checks'::regclass AND conname = 'aws_connection_checks_policy_trigger_check') THEN
    RAISE EXCEPTION 'aws_connection_checks_policy_trigger_check already exists -- refusing to roll back. Investigate.';
  END IF;
END $$;

UPDATE public.aws_connection_checks
   SET policy_result = NULL, policy_checked_at = NULL, policy_trigger = NULL, policy_contract_version = NULL
 WHERE policy_trigger = 'scan_rightsizing';

ALTER TABLE public.aws_connection_checks
  DROP CONSTRAINT aws_connection_checks_policy_trigger_known,
  ADD CONSTRAINT aws_connection_checks_policy_trigger_check
    CHECK (policy_trigger IN ('connect', 'check_again', 'scan_access_denied', 'role_replaced')),
  DROP CONSTRAINT aws_connection_checks_compute_optimizer_readiness_versioned,
  DROP COLUMN compute_optimizer_readiness;

DELETE FROM schema_migrations
 WHERE migration_name = '202612141200_add_aws_connection_checks_compute_optimizer_readiness.sql';

DO $$ BEGIN
  RAISE NOTICE 'Rolled back 202612141200_add_aws_connection_checks_compute_optimizer_readiness.sql';
END $$;
