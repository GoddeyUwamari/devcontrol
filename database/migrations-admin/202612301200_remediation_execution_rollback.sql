-- Rollback: 202612301200_remediation_execution (Auto-Remediation PR-2)
--
-- Manual only, as postgres, in one transaction:
--   psql -v ON_ERROR_STOP=1 --single-transaction -d <database> -f 202612301200_remediation_execution_rollback.sql
--
-- REFUSES while any run exists: the columns and rules it removes are part of
-- what a run's record means. Refuses too while any event names a connection:
-- without the column, that event no longer says which one it is about. Order: BEFORE 202612251200's rollback.
--
-- Restores 202612251200's three guards word for word, its grants and trigger,
-- drops the marked objects (never with CASCADE) and deletes the ledger row.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5s';

DO $$
BEGIN
  IF current_setting('is_superuser') <> 'on' THEN
    RAISE EXCEPTION 'run as a superuser (postgres) -- refusing to proceed.';
  END IF;
  IF NOT starts_with(COALESCE(obj_description(to_regprocedure('public.remediation_due_runs(integer)'), 'pg_proc'), ''), '[202612301200_remediation_execution]') THEN
    RAISE EXCEPTION 'remediation_due_runs(integer) is missing or was not created by the paired migration -- refusing to proceed.';
  END IF;
END $$;
-- Dropping the foreign key to aws_accounts needs this lock on it too.
DO $$
BEGIN
  IF to_regclass('public.aws_accounts') IS NOT NULL THEN
    LOCK TABLE public.aws_accounts IN ACCESS EXCLUSIVE MODE;
  END IF;
END $$;
LOCK TABLE public.remediation_approvals, public.remediation_executions, public.remediation_step_claims, public.remediation_verifications, public.remediation_events IN ACCESS EXCLUSIVE MODE;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.remediation_executions) THEN
    RAISE EXCEPTION 'remediation_executions holds rows -- refusing to roll back.';
  END IF;
  IF EXISTS (SELECT 1 FROM public.remediation_events WHERE aws_connection_id IS NOT NULL) THEN
    RAISE EXCEPTION 'remediation_events holds rows that name an AWS connection -- refusing to roll back.';
  END IF;
END $$;

DROP FUNCTION public.remediation_due_runs(INTEGER);
DROP TRIGGER remediation_approval_account ON public.remediation_approvals;
DROP FUNCTION public.remediation_approval_account();

REVOKE UPDATE (precheck, repeat_precheck, lease_token, lease_expires_at, next_run_at) ON TABLE public.remediation_executions FROM devcontrol;
REVOKE UPDATE (aws_request_id) ON TABLE public.remediation_step_claims FROM devcontrol;
REVOKE UPDATE (last_polled_at, polls, observed_state, outcome, verified_at) ON TABLE public.remediation_verifications FROM devcontrol;

DROP TRIGGER remediation_verification_guard ON public.remediation_verifications;
CREATE TRIGGER remediation_verification_guard BEFORE UPDATE ON public.remediation_verifications
  FOR EACH ROW EXECUTE FUNCTION public.remediation_verification_guard();

CREATE OR REPLACE FUNCTION public.remediation_execution_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  approval RECORD;
  mutable CONSTANT TEXT[] := ARRAY['state', 'phase', 'outcome_code', 'precheck', 'repeat_precheck', 'finished_at'];
BEGIN
  IF TG_OP = 'INSERT' THEN
    SELECT status, aws_connection_id INTO approval FROM public.remediation_approvals
     WHERE id = NEW.approval_id AND organization_id = NEW.organization_id FOR SHARE;
    -- No readable approval counts as not in use.
    IF approval.status IS DISTINCT FROM 'executing' THEN
      RAISE EXCEPTION 'a run needs an approval that is being used' USING ERRCODE = 'RM004';
    END IF;
    IF NEW.aws_connection_id IS DISTINCT FROM approval.aws_connection_id THEN
      RAISE EXCEPTION 'a run uses the AWS connection of its approval' USING ERRCODE = 'RM004';
    END IF;
    IF NEW.state IS DISTINCT FROM 'running' THEN
      RAISE EXCEPTION 'a run starts as running' USING ERRCODE = 'RM004';
    END IF;
    RETURN NEW;
  END IF;
  IF (to_jsonb(NEW) - mutable) IS DISTINCT FROM (to_jsonb(OLD) - mutable) THEN
    RAISE EXCEPTION 'what a run belongs to cannot be changed' USING ERRCODE = 'RM003';
  END IF;
  IF OLD.state <> 'running' AND NEW.state = 'running' THEN
    RAISE EXCEPTION 'a run that has ended cannot run again' USING ERRCODE = 'RM004';
  END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION public.remediation_step_claim_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  state RECORD;
  run RECORD;
  mutable CONSTANT TEXT[] := ARRAY['state', 'marked_in_flight_at', 'outcome_at', 'outcome_code', 'aws_request_id'];
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF (to_jsonb(NEW) - mutable) IS DISTINCT FROM (to_jsonb(OLD) - mutable) THEN
      RAISE EXCEPTION 'what a step claim belongs to cannot be changed' USING ERRCODE = 'RM003';
    END IF;
    IF OLD.state <> 'claimed' AND NEW.state = 'claimed' THEN
      RAISE EXCEPTION 'a step cannot be claimed again' USING ERRCODE = 'RM004';
    END IF;
    RETURN NEW;
  END IF;
  SELECT paused, pause_epoch INTO state FROM public.remediation_pause_states WHERE organization_id = NEW.organization_id FOR SHARE;
  SELECT e.state AS run_state, a.status, a.pause_epoch INTO run
    FROM public.remediation_executions e JOIN public.remediation_approvals a ON a.id = e.approval_id
   WHERE e.id = NEW.execution_id AND e.organization_id = NEW.organization_id;
  IF state.paused IS DISTINCT FROM FALSE OR state.pause_epoch IS DISTINCT FROM run.pause_epoch THEN
    RAISE EXCEPTION 'applying is paused, or was paused after this approval' USING ERRCODE = 'RM001';
  END IF;
  IF run.run_state IS DISTINCT FROM 'running' OR run.status IS DISTINCT FROM 'executing' THEN
    RAISE EXCEPTION 'this run has ended' USING ERRCODE = 'RM004';
  END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION public.remediation_verification_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  mutable CONSTANT TEXT[] := ARRAY['last_polled_at', 'polls', 'observed_state', 'outcome', 'verified_at'];
BEGIN
  IF (to_jsonb(NEW) - mutable) IS DISTINCT FROM (to_jsonb(OLD) - mutable) THEN
    RAISE EXCEPTION 'what a verification belongs to cannot be changed' USING ERRCODE = 'RM003';
  END IF;
  IF OLD.outcome <> 'verifying' AND to_jsonb(NEW) IS DISTINCT FROM to_jsonb(OLD) THEN
    RAISE EXCEPTION 'a recorded verification result cannot be changed' USING ERRCODE = 'RM003';
  END IF;
  RETURN NEW;
END $$;

ALTER TABLE public.remediation_events
  DROP CONSTRAINT IF EXISTS remediation_events_connection_fk,
  DROP CONSTRAINT remediation_events_whose,
  DROP COLUMN aws_connection_id;
DROP INDEX public.remediation_executions_due_idx;
ALTER TABLE public.remediation_executions
  DROP CONSTRAINT remediation_executions_lease,
  DROP COLUMN next_run_at,
  DROP COLUMN lease_expires_at,
  DROP COLUMN lease_token;

DELETE FROM schema_migrations
 WHERE migration_name = '202612301200_remediation_execution.sql';
