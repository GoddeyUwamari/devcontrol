-- Rollback: 202701041200_create_workspace_aws_accounts (multi-account Stage 2, S2-1)
--
-- Manual only, as postgres, in one transaction:
--   psql -v ON_ERROR_STOP=1 --single-transaction -d <database> -f 202701041200_create_workspace_aws_accounts_rollback.sql
--
-- ORDER, each deploy confirmed on every backend process before the next step:
--   1. the AI-guard PR, if it is merged: it reads this table and sends no AI
--      request when that read fails;
--   2. the S2-1 release: without this table it refuses every new connection and
--      every workspace deletion;
--   3. this file.
-- Never the other way round. Roll it back before
-- 202611141200_demo_workspace_foundation_rollback.sql, whose trigger function it uses.
--
-- Loses the row UUIDs, the first-seen and disconnect times and, after an account
-- switch, the ONLY record of the former account's nickname and dates: if any
-- switch has happened, export those rows privately first. aws_accounts is not
-- touched. Drops only the table carrying the migration's marker, never with
-- CASCADE (so it fails while another table refers to it), and its
-- schema_migrations row. Refuses with nothing changed otherwise.

SET LOCAL lock_timeout = '3s';

DO $$
BEGIN
  IF current_setting('is_superuser') <> 'on' THEN
    RAISE EXCEPTION 'run as a superuser (postgres) -- refusing to proceed.';
  END IF;
  IF to_regclass('public.workspace_aws_accounts') IS NULL THEN
    RAISE EXCEPTION 'workspace_aws_accounts does not exist -- nothing to roll back: investigate.';
  END IF;
  IF NOT starts_with(COALESCE(obj_description('public.workspace_aws_accounts'::regclass, 'pg_class'), ''), '[202701041200_create_workspace_aws_accounts]') THEN
    RAISE EXCEPTION 'workspace_aws_accounts was not created by the paired migration (no marker) -- refusing to drop it.';
  END IF;
END $$;

DROP TABLE public.workspace_aws_accounts;

DELETE FROM schema_migrations
 WHERE migration_name = '202701041200_create_workspace_aws_accounts.sql';
