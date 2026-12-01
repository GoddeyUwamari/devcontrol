-- Rollback: 202612011200_create_cost_anomalies (Anomalies PR-1)
--
-- Manual only, as postgres, in one transaction:
--   psql -v ON_ERROR_STOP=1 --single-transaction -d <database> -f 202612011200_create_cost_anomalies_rollback.sql
--
-- Safe with PR-1 deployed while COST_ANOMALY_DETECTION_ENABLED is not "true":
-- nothing reads or writes these tables then. With the flag on, turn it off and
-- restart first, or every spend-anomaly route and run fails.
--
-- Order: roll this back BEFORE 202611141200_demo_workspace_foundation_rollback.sql
-- (its demo_workspace_refuse_row triggers use that migration's function; the
-- demo rollback refuses while they exist).
--
-- Loses every spend anomaly, status change, run record and credit-evidence
-- row. Nothing else: no existing table is touched. Drops only the four tables
-- carrying the migration's marker (their policies, indexes and triggers go
-- with them), never with CASCADE, and its schema_migrations row. Refuses with
-- nothing changed if any of the four is missing or unmarked.

SET LOCAL lock_timeout = '3s';

DO $$
DECLARE
  marker CONSTANT TEXT := '[202612011200_create_cost_anomalies]';
  t TEXT;
BEGIN
  IF current_setting('is_superuser') <> 'on' THEN
    RAISE EXCEPTION 'run as a superuser (postgres) -- refusing to proceed.';
  END IF;
  FOREACH t IN ARRAY ARRAY['cost_anomaly_runs', 'cost_anomaly_days', 'cost_anomaly_status_history', 'cost_anomaly_credit_evidence'] LOOP
    IF to_regclass('public.' || t) IS NULL THEN
      RAISE EXCEPTION '% does not exist -- nothing to roll back, or a partial state: investigate.', t;
    END IF;
    IF NOT starts_with(COALESCE(obj_description(('public.' || t)::regclass, 'pg_class'), ''), marker) THEN
      RAISE EXCEPTION '% was not created by the paired migration (no marker) -- refusing to drop it.', t;
    END IF;
  END LOOP;
END $$;

-- Children first: the history references the findings, the evidence the runs.
DROP TABLE public.cost_anomaly_status_history;
DROP TABLE public.cost_anomaly_credit_evidence;
DROP TABLE public.cost_anomaly_days;
DROP TABLE public.cost_anomaly_runs;

DELETE FROM schema_migrations
 WHERE migration_name = '202612011200_create_cost_anomalies.sql';
