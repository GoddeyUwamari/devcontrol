-- Rollback: a risk snapshot can only name its own workspace's AWS connection (M8 V1-B, D1)
-- Paired with: 202701061200_add_snapshot_connection_fk.sql
--
-- Manual only. database/migrate.js never runs a file whose name contains "rollback". Run it as
-- postgres, in ONE transaction, stopping at the first error:
--
--   psql -v ON_ERROR_STOP=1 --single-transaction -d <database> \
--     -f 202701061200_add_snapshot_connection_fk_rollback.sql
--
-- Drops the key and nothing else. NO DATA LOSS: the connections the backfill filled in stay;
-- they are right, and the column is older (202611051200). The migration can be applied again.
-- Before or after the code is rolled back. REFUSES, with nothing changed, when the key lacks the
-- paired migration's marker. Never CASCADE. Locks and limits as the migration.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5s';

DO $$
DECLARE
  marker CONSTANT TEXT := '[202701061200_add_snapshot_connection_fk]';
  existing oid;
BEGIN
  IF current_setting('is_superuser') <> 'on' THEN
    RAISE EXCEPTION 'run as a superuser (postgres) -- refusing to proceed.';
  END IF;
  IF to_regclass('public.aws_accounts') IS NULL THEN
    RAISE NOTICE 'aws_accounts does not exist; there is no key to remove.';
  ELSE
    LOCK TABLE public.aws_accounts, public.risk_score_history IN ACCESS EXCLUSIVE MODE;
    SELECT oid INTO existing FROM pg_constraint
     WHERE conrelid = 'public.risk_score_history'::regclass AND conname = 'risk_score_history_connection_fk';
    IF existing IS NULL THEN
      RAISE NOTICE 'risk_score_history_connection_fk does not exist; nothing to remove.';
    ELSIF NOT starts_with(COALESCE(obj_description(existing, 'pg_constraint'), ''), marker) THEN
      RAISE EXCEPTION 'risk_score_history_connection_fk was not added by the paired migration (no marker) -- refusing to drop it.';
    ELSE
      ALTER TABLE public.risk_score_history DROP CONSTRAINT risk_score_history_connection_fk;
    END IF;
  END IF;
  DELETE FROM public.schema_migrations WHERE migration_name = '202701061200_add_snapshot_connection_fk.sql';
  RAISE NOTICE 'Rolled back 202701061200_add_snapshot_connection_fk.sql';
END $$;
