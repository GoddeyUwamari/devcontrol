-- Rollback: remove resource_discovery_jobs.region_history and .aws_account_id
-- Paired with: 202612091400_add_discovery_job_region_history.sql
--
-- Manual only. database/migrate.js never runs a file whose name contains
-- "rollback". Run it as postgres, in ONE transaction, stopping at the first error:
--
--   psql -v ON_ERROR_STOP=1 --single-transaction -d <database> \
--     -f 202612091400_add_discovery_job_region_history_rollback.sql
--
-- Precondition: the running release no longer writes either column (a release
-- before multi-region PR-3; PR-3's code checks that the columns exist before
-- writing them, but a running PR-3 release would stop recording history).
--
-- DATA LOSS: every stored region history and every job's recorded AWS account.
-- Nothing else: the rest of resource_discovery_jobs is untouched. Drops only the
-- two columns and two constraints whose comments carry the paired migration's
-- marker, never with CASCADE, then deletes the paired migration's
-- schema_migrations row. Refuses, with nothing changed, if any of the four is
-- missing or unmarked.

SET LOCAL lock_timeout = '3s';

DO $$
DECLARE
  marker CONSTANT TEXT := '[202612091400_add_discovery_job_region_history]';
  rel regclass;
  c TEXT;
BEGIN
  IF current_setting('is_superuser') <> 'on' THEN
    RAISE EXCEPTION 'run as a superuser (postgres) -- refusing to proceed.';
  END IF;
  rel := to_regclass('public.resource_discovery_jobs');
  IF rel IS NULL THEN
    RAISE EXCEPTION 'resource_discovery_jobs does not exist -- refusing to proceed.';
  END IF;
  FOREACH c IN ARRAY ARRAY['region_history', 'aws_account_id'] LOOP
    IF NOT starts_with(COALESCE(col_description(rel, (SELECT attnum FROM pg_attribute WHERE attrelid = rel AND attname = c AND NOT attisdropped)), ''), marker) THEN
      RAISE EXCEPTION 'resource_discovery_jobs.% is missing or was not added by the paired migration (no marker) -- refusing to proceed.', c;
    END IF;
  END LOOP;
  FOREACH c IN ARRAY ARRAY['resource_discovery_jobs_region_history_versioned', 'resource_discovery_jobs_aws_account_id_digits'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = rel AND conname = c
                    AND starts_with(COALESCE(obj_description(oid, 'pg_constraint'), ''), marker)) THEN
      RAISE EXCEPTION 'constraint % is missing or unmarked -- refusing to proceed.', c;
    END IF;
  END LOOP;
END $$;

ALTER TABLE public.resource_discovery_jobs
  DROP CONSTRAINT resource_discovery_jobs_region_history_versioned,
  DROP CONSTRAINT resource_discovery_jobs_aws_account_id_digits,
  DROP COLUMN region_history,
  DROP COLUMN aws_account_id;

DELETE FROM schema_migrations
 WHERE migration_name = '202612091400_add_discovery_job_region_history.sql';
