-- Multi-region default-on PR-3 (observability): per-run region history and the
-- scanned AWS account on each discovery job.
--
-- Adds two NULLable columns to resource_discovery_jobs, and nothing else:
--
--   region_history  JSONB   D16: one multi-region scan's per-region results, written
--                           once after the job has finished, by the application
--                           (services/region-history.ts). A versioned object: its
--                           "v" key is a positive integer (1 today). NULL means no
--                           history: a home-region-only scan, a scan from before
--                           this migration, or a worker that stopped before writing
--                           it. Staff measurement only: never returned by the API
--                           (repositories/discovery-job-dto.ts).
--   aws_account_id  VARCHAR(12)  MA-D19: the 12-digit AWS account the job scanned,
--                           written when the job opens. NULL means unknown: every job
--                           from before this migration (NO BACKFILL, founder ruling
--                           Q1: a job from before a reconnect may belong to another
--                           account, so it is never assigned from the current
--                           connection) and a job whose account context failed.
--                           Never returned by the API, never logged.
--
-- Each column has a CHECK constraint (the version key; twelve digits) and a
-- comment starting with this migration's marker.
--
-- ADMINISTRATIVE MIGRATION (see README.md): resource_discovery_jobs is
-- postgres-owned in production, so ADD COLUMN needs the owner. No grant is
-- changed: the self-check refuses to commit when devcontrol could write some
-- column of the table but not the new one it writes (INSERT aws_account_id,
-- UPDATE region_history), i.e. when production uses column-level grants that this
-- migration would have to widen. Row level security is not touched: the table's
-- existing policies cover the new columns.
--
-- Locks: ADD COLUMN takes ACCESS EXCLUSIVE on resource_discovery_jobs until COMMIT
-- (no default, so no rewrite); VALIDATE CONSTRAINT scans the table under it (every
-- value is NULL). Fail instead of queueing behind a long transaction.
--
-- Written for PostgreSQL 14 and later. Re-run safe is NOT a goal: it refuses when
-- either column already exists (apply it once; the rollback removes it).
--
-- Rollback: 202612091400_add_discovery_job_region_history_rollback.sql (manual;
-- database/migrate.js never runs a file whose name contains "rollback").

SET LOCAL lock_timeout = '3s';

DO $$
DECLARE
  c TEXT;
BEGIN
  IF current_setting('is_superuser') <> 'on' THEN
    RAISE EXCEPTION 'run as a superuser (postgres) -- refusing to proceed.';
  END IF;
  IF to_regclass('public.resource_discovery_jobs') IS NULL THEN
    RAISE EXCEPTION 'resource_discovery_jobs does not exist -- refusing to proceed.';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'devcontrol') THEN
    RAISE EXCEPTION 'role devcontrol does not exist -- refusing to proceed.';
  END IF;
  FOREACH c IN ARRAY ARRAY['region_history', 'aws_account_id'] LOOP
    IF EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'public.resource_discovery_jobs'::regclass AND attname = c AND NOT attisdropped) THEN
      RAISE EXCEPTION 'resource_discovery_jobs.% already exists -- refusing to proceed. Investigate before re-running.', c;
    END IF;
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.resource_discovery_jobs'::regclass
              AND conname IN ('resource_discovery_jobs_region_history_versioned', 'resource_discovery_jobs_aws_account_id_digits')) THEN
    RAISE EXCEPTION 'a constraint of this migration already exists -- refusing to proceed.';
  END IF;
END $$;

ALTER TABLE public.resource_discovery_jobs
  ADD COLUMN region_history JSONB,
  ADD COLUMN aws_account_id VARCHAR(12);

ALTER TABLE public.resource_discovery_jobs
  ADD CONSTRAINT resource_discovery_jobs_region_history_versioned CHECK (
    region_history IS NULL
    OR (jsonb_typeof(region_history) = 'object'
        -- COALESCE: a missing "v" must fail the check, not make it NULL (which passes).
        AND COALESCE(jsonb_typeof(region_history -> 'v'), '') = 'number'
        AND COALESCE(region_history ->> 'v', '') ~ '^[1-9][0-9]{0,3}$')
  ) NOT VALID,
  ADD CONSTRAINT resource_discovery_jobs_aws_account_id_digits CHECK (
    aws_account_id IS NULL OR aws_account_id ~ '^[0-9]{12}$'
  ) NOT VALID;

ALTER TABLE public.resource_discovery_jobs VALIDATE CONSTRAINT resource_discovery_jobs_region_history_versioned;
ALTER TABLE public.resource_discovery_jobs VALIDATE CONSTRAINT resource_discovery_jobs_aws_account_id_digits;

COMMENT ON COLUMN public.resource_discovery_jobs.region_history IS
  '[202612091400_add_discovery_job_region_history] Multi-region scan history (D16): the per-region results of this job, '
  'a versioned JSON object ("v"), written once after the job finished. NULL: none (home-region-only scan, older job, '
  'or the worker stopped first). Staff measurement only; never returned by the API.';
COMMENT ON COLUMN public.resource_discovery_jobs.aws_account_id IS
  '[202612091400_add_discovery_job_region_history] The 12-digit AWS account this job scanned (MA-D19). NULL: unknown '
  '(every job before this migration, never backfilled; or the account context failed). Never returned by the API or logged.';
COMMENT ON CONSTRAINT resource_discovery_jobs_region_history_versioned ON public.resource_discovery_jobs IS
  '[202612091400_add_discovery_job_region_history] region_history is NULL or an object whose "v" is a positive integer.';
COMMENT ON CONSTRAINT resource_discovery_jobs_aws_account_id_digits ON public.resource_discovery_jobs IS
  '[202612091400_add_discovery_job_region_history] aws_account_id is NULL or exactly twelve digits.';

-- Self-check: refuses to commit unless the result is exactly as described.
DO $$
DECLARE
  marker CONSTANT TEXT := '[202612091400_add_discovery_job_region_history]';
  rel CONSTANT regclass := 'public.resource_discovery_jobs'::regclass;
BEGIN
  IF (SELECT format_type(atttypid, atttypmod) FROM pg_attribute WHERE attrelid = rel AND attname = 'region_history' AND NOT attisdropped) IS DISTINCT FROM 'jsonb'
     OR (SELECT format_type(atttypid, atttypmod) FROM pg_attribute WHERE attrelid = rel AND attname = 'aws_account_id' AND NOT attisdropped) IS DISTINCT FROM 'character varying(12)' THEN
    RAISE EXCEPTION 'self-check: a new column is missing or has another type';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = rel AND a.attname IN ('region_history', 'aws_account_id')
              AND (a.attnotnull OR a.atthasdef OR NOT starts_with(COALESCE(col_description(rel, a.attnum), ''), marker))) THEN
    RAISE EXCEPTION 'self-check: a new column is NOT NULL, has a default, or lacks the marker comment';
  END IF;
  IF (SELECT count(*) FROM pg_constraint WHERE conrelid = rel AND contype = 'c' AND convalidated
        AND conname IN ('resource_discovery_jobs_region_history_versioned', 'resource_discovery_jobs_aws_account_id_digits')
        AND starts_with(COALESCE(obj_description(oid, 'pg_constraint'), ''), marker)) <> 2 THEN
    RAISE EXCEPTION 'self-check: the two marked, validated CHECK constraints are not both present';
  END IF;
  IF EXISTS (SELECT 1 FROM public.resource_discovery_jobs WHERE region_history IS NOT NULL OR aws_account_id IS NOT NULL) THEN
    RAISE EXCEPTION 'self-check: a row has a value in a new column (no backfill is allowed)';
  END IF;
  -- No grant changes: devcontrol writes the new columns with the privileges it already has on the table.
  IF has_any_column_privilege('devcontrol', rel, 'INSERT') AND NOT has_column_privilege('devcontrol', rel, 'aws_account_id', 'INSERT') THEN
    RAISE EXCEPTION 'self-check: devcontrol can INSERT into resource_discovery_jobs but not aws_account_id (column-level grants): investigate';
  END IF;
  IF has_any_column_privilege('devcontrol', rel, 'UPDATE') AND NOT has_column_privilege('devcontrol', rel, 'region_history', 'UPDATE') THEN
    RAISE EXCEPTION 'self-check: devcontrol can UPDATE resource_discovery_jobs but not region_history (column-level grants): investigate';
  END IF;
END $$;
