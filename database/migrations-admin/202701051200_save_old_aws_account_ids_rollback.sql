-- Rollback: 202701051200_save_old_aws_account_ids (AI-guard older account IDs, D-2)
--
-- Manual only, as postgres, in one transaction:
--   psql -v ON_ERROR_STOP=1 --single-transaction -d <database> -f 202701051200_save_old_aws_account_ids_rollback.sql
--
-- ORDER, each deploy confirmed on every backend process before the next step:
--   1. the AI-guard release that reads workspace_aws_accounts;
--   2. this file;
--   3. the S2-1 release;
--   4. 202701041200_create_workspace_aws_accounts_rollback.sql.
-- This file before 4, always: with the table gone and the trigger still there,
-- every account change and every deletion of a connection row is refused.
--
-- From here on a changed or deleted connection row's account ID is no longer
-- saved, and a malformed new one is no longer refused: NO ACCOUNT SWITCH after this. Rows the trigger saved stay, and so does
-- aws_accounts. Drops only objects carrying the migration's marker, never with
-- CASCADE, and its schema_migrations row. Refuses with nothing changed otherwise.

SET LOCAL lock_timeout = '3s';

DO $$
DECLARE
  marker CONSTANT TEXT := '[202701051200_save_old_aws_account_ids]';
  trigger_oid OID;
BEGIN
  IF current_setting('is_superuser') <> 'on' THEN
    RAISE EXCEPTION 'run as a superuser (postgres) -- refusing to proceed.';
  END IF;
  IF to_regprocedure('public.save_old_aws_account_id()') IS NULL THEN
    RAISE EXCEPTION 'save_old_aws_account_id() does not exist -- nothing to roll back: investigate.';
  END IF;
  IF NOT starts_with(COALESCE(obj_description(to_regprocedure('public.save_old_aws_account_id()'), 'pg_proc'), ''), marker) THEN
    RAISE EXCEPTION 'save_old_aws_account_id() was not created by the paired migration (no marker) -- refusing to drop it.';
  END IF;
  SELECT oid INTO trigger_oid FROM pg_trigger
   WHERE tgrelid = to_regclass('public.aws_accounts') AND tgname = 'aws_accounts_save_old_account_id' AND NOT tgisinternal;
  IF FOUND THEN
    IF NOT starts_with(COALESCE(obj_description(trigger_oid, 'pg_trigger'), ''), marker) THEN
      RAISE EXCEPTION 'aws_accounts_save_old_account_id was not created by the paired migration (no marker) -- refusing to drop it.';
    END IF;
    DROP TRIGGER aws_accounts_save_old_account_id ON public.aws_accounts;
  END IF;
END $$;

DROP FUNCTION public.save_old_aws_account_id();

DELETE FROM schema_migrations
 WHERE migration_name = '202701051200_save_old_aws_account_ids.sql';
