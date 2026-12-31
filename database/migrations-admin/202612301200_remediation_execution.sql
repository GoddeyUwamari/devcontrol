-- Migration: remediation execution (Auto-Remediation PR-2)
--
-- What the execution path needs on PR-1's tables (202612251200). No new table,
-- so the retention purge is unchanged. Each change and its reason:
--   * remediation_executions: lease_token, lease_expires_at, next_run_at. A
--     snapshot can take hours, so a background worker carries a run: one worker
--     at a time, and a time to look again. Runtime state, not history.
--   * UPDATE for devcontrol on what PR-1 withheld because nothing wrote it:
--     precheck, repeat_precheck and the three columns above; a claim's
--     aws_request_id; a verification's progress and result.
--   * the guards of 202612251200 also hold, whatever the application does:
--       - a run's started_at is the database's clock (review N-11);
--       - how a run ended never changes, only its lease does;
--       - a step's outcome is recorded once. One later answer is allowed: a
--         snapshot whose reply was lost, found by its tags. A stop's never is;
--       - a snapshot is claimed only after the first checks passed; a stop only
--         after this run's snapshot completed and the repeated checks passed;
--         each on evidence at most 60 seconds old (D-13);
--       - 'verified' needs a stop that was sent (N-12), and the result
--         'stopped_by_devcontrol' a stop AWS accepted plus that verification (D-7);
--       - a run starts without a result and a step claim without an answer, so
--         neither can be written ready-made, around the rules above (review L-4).
--   * remediation_due_runs(limit): which runs a worker should look at. The
--     tables force row level security per workspace, so without it the worker
--     would query every workspace every few seconds. It answers ids only, and
--     each workspace's first run before any workspace's second, so one with many
--     runs never keeps another's out.
--   * remediation_events.aws_connection_id (founder ruling E1, 2026-12-31): the
--     connection an event is about, for one that has no approval to say so: a
--     check, setup or removal of the remediation role. Every event has an approval
--     or a connection, except a pause and a resume, which are the workspace's.
--     Its foreign key keeps it in the event's workspace, and refuses to delete a
--     connection its history still names. aws_accounts is not created by any
--     migration here: as in 202611111200, the key is added only where it exists.
--   * remediation_approval_account (founder ruling E2, 2026-12-31): an approval's
--     aws_account_id is the account of its aws_connection_id, in its workspace.
--     Asked when it is stored; remediation_approval_guard already lets neither
--     change afterwards. Approvals already stored are checked first, and one that
--     does not match stops this migration.
--
-- ADMINISTRATIVE (database/migrations-admin/README.md), one transaction, as
-- postgres, PostgreSQL 14 and later. Refuses to run unless 202612251200's
-- guards are there.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5s';

DO $$
DECLARE
  f TEXT;
BEGIN
  IF current_setting('is_superuser') <> 'on' THEN
    RAISE EXCEPTION 'run as a superuser (postgres) -- refusing to proceed.';
  END IF;
  IF to_regclass('public.remediation_approvals') IS NULL THEN
    RAISE EXCEPTION 'remediation_approvals does not exist (202612251200_create_remediation_approvals first) -- refusing to proceed.';
  END IF;
  FOREACH f IN ARRAY ARRAY['remediation_execution_guard()', 'remediation_step_claim_guard()', 'remediation_verification_guard()'] LOOP
    IF NOT starts_with(COALESCE(obj_description(to_regprocedure('public.' || f), 'pg_proc'), ''), '[202612251200_create_remediation_approvals]') THEN
      RAISE EXCEPTION '% is missing or was not created by 202612251200_create_remediation_approvals -- refusing to proceed.', f;
    END IF;
  END LOOP;
  IF to_regprocedure('public.remediation_due_runs(integer)') IS NOT NULL THEN
    RAISE EXCEPTION 'remediation_due_runs(integer) already exists -- this migration creates it and refuses to proceed.';
  END IF;
  IF to_regclass('public.aws_accounts') IS NOT NULL AND to_regclass('public.aws_accounts_id_org_uidx') IS NULL THEN
    RAISE EXCEPTION 'aws_accounts_id_org_uidx does not exist (202611111200_create_aws_connection_checks first) -- refusing to proceed.';
  END IF;
END $$;

-- Every table lock this migration needs, taken once, in the order the application uses them. aws_accounts can still be read.
DO $$
BEGIN
  IF to_regclass('public.aws_accounts') IS NOT NULL THEN
    LOCK TABLE public.aws_accounts IN SHARE ROW EXCLUSIVE MODE;
  END IF;
END $$;
LOCK TABLE public.remediation_approvals, public.remediation_executions, public.remediation_step_claims, public.remediation_verifications, public.remediation_events IN ACCESS EXCLUSIVE MODE;

DO $$
DECLARE
  n BIGINT;
BEGIN
  IF to_regclass('public.aws_accounts') IS NULL THEN
    SELECT count(*) INTO n FROM public.remediation_approvals;
  ELSE
    SELECT count(*) INTO n FROM public.remediation_approvals p
     WHERE NOT EXISTS (SELECT 1 FROM public.aws_accounts a WHERE a.id = p.aws_connection_id AND a.org_id = p.organization_id AND a.account_id = p.aws_account_id);
  END IF;
  IF n > 0 THEN
    RAISE EXCEPTION '% remediation approval(s) name an AWS account that is not the account of their connection -- refusing to proceed.', n;
  END IF;
  SELECT count(*) INTO n FROM public.remediation_events WHERE approval_id IS NULL AND event NOT IN ('pause.paused', 'pause.resumed');
  IF n > 0 THEN
    RAISE EXCEPTION '% remediation event(s) name no approval and are not a pause or a resume: whose they are is unknown -- refusing to proceed.', n;
  END IF;
END $$;

ALTER TABLE public.remediation_executions
  ADD COLUMN lease_token       UUID,
  ADD COLUMN lease_expires_at  TIMESTAMPTZ,
  ADD COLUMN next_run_at       TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  ADD CONSTRAINT remediation_executions_lease CHECK ((lease_token IS NULL) = (lease_expires_at IS NULL));
CREATE INDEX remediation_executions_due_idx ON public.remediation_executions (next_run_at) WHERE state = 'running';
COMMENT ON COLUMN public.remediation_executions.lease_token IS '[202612301200_remediation_execution] The worker that holds this run now; every write of a worker names it.';
COMMENT ON COLUMN public.remediation_executions.next_run_at IS '[202612301200_remediation_execution] When a worker looks at this run again.';

-- No readable connection counts as a mismatch.
CREATE FUNCTION public.remediation_approval_account() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.aws_accounts a
                  WHERE a.id = NEW.aws_connection_id AND a.org_id = NEW.organization_id AND a.account_id = NEW.aws_account_id) THEN
    RAISE EXCEPTION 'an approval names the AWS account of its connection' USING ERRCODE = 'RM004';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.remediation_approval_account() FROM PUBLIC, devcontrol;
COMMENT ON FUNCTION public.remediation_approval_account() IS '[202612301200_remediation_execution]';
CREATE TRIGGER remediation_approval_account BEFORE INSERT ON public.remediation_approvals
  FOR EACH ROW EXECUTE FUNCTION public.remediation_approval_account();

ALTER TABLE public.remediation_events
  ADD COLUMN aws_connection_id UUID,
  ADD CONSTRAINT remediation_events_whose CHECK (
    approval_id IS NOT NULL OR aws_connection_id IS NOT NULL OR event IN ('pause.paused', 'pause.resumed'));
COMMENT ON COLUMN public.remediation_events.aws_connection_id IS '[202612301200_remediation_execution] The AWS connection an event without an approval is about. NULL on a pause and a resume: they are the workspace''s.';
DO $$
BEGIN
  IF to_regclass('public.aws_accounts') IS NULL THEN
    RAISE NOTICE 'aws_accounts does not exist; the foreign key of remediation_events to it was skipped.';
    RETURN;
  END IF;
  ALTER TABLE public.remediation_events ADD CONSTRAINT remediation_events_connection_fk
    FOREIGN KEY (aws_connection_id, organization_id) REFERENCES public.aws_accounts (id, org_id);
END $$;

CREATE OR REPLACE FUNCTION public.remediation_execution_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  approval RECORD;
  mutable CONSTANT TEXT[] := ARRAY['state', 'phase', 'outcome_code', 'precheck', 'repeat_precheck', 'finished_at', 'lease_token', 'lease_expires_at', 'next_run_at'];
  lease_only CONSTANT TEXT[] := ARRAY['lease_token', 'lease_expires_at', 'next_run_at'];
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
    IF NEW.outcome_code IS NOT NULL OR NEW.finished_at IS NOT NULL THEN
      RAISE EXCEPTION 'a run starts without a result' USING ERRCODE = 'RM004';
    END IF;
    NEW.started_at := clock_timestamp();
    RETURN NEW;
  END IF;
  IF (to_jsonb(NEW) - mutable) IS DISTINCT FROM (to_jsonb(OLD) - mutable) THEN
    RAISE EXCEPTION 'what a run belongs to cannot be changed' USING ERRCODE = 'RM003';
  END IF;
  IF OLD.state <> 'running' AND NEW.state = 'running' THEN
    RAISE EXCEPTION 'a run that has ended cannot run again' USING ERRCODE = 'RM004';
  END IF;
  IF OLD.state <> 'running' AND (to_jsonb(NEW) - lease_only) IS DISTINCT FROM (to_jsonb(OLD) - lease_only) THEN
    RAISE EXCEPTION 'how a run ended cannot be changed' USING ERRCODE = 'RM003';
  END IF;
  -- D-7: credit only for a stop AWS accepted, of an instance that was running, and that AWS then reported as stopped.
  -- Asked at every change of a row that says so, not only at the one that first writes it.
  IF NEW.outcome_code = 'stopped_by_devcontrol'
     AND NOT (EXISTS (SELECT 1 FROM public.remediation_step_claims c
                       WHERE c.execution_id = NEW.id AND c.step = 'stop_instances' AND c.state = 'succeeded' AND c.outcome_code = 'accepted')
          AND EXISTS (SELECT 1 FROM public.remediation_verifications v WHERE v.execution_id = NEW.id AND v.outcome = 'verified')) THEN
    RAISE EXCEPTION 'no accepted and verified stop stands behind this result' USING ERRCODE = 'RM004';
  END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION public.remediation_step_claim_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  state RECORD;
  run RECORD;
  checks JSONB;
  evidence_from TIMESTAMPTZ;
  mutable CONSTANT TEXT[] := ARRAY['state', 'marked_in_flight_at', 'outcome_at', 'outcome_code', 'aws_request_id'];
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF (to_jsonb(NEW) - mutable) IS DISTINCT FROM (to_jsonb(OLD) - mutable) THEN
      RAISE EXCEPTION 'what a step claim belongs to cannot be changed' USING ERRCODE = 'RM003';
    END IF;
    IF OLD.state <> 'claimed' AND NEW.state = 'claimed' THEN
      RAISE EXCEPTION 'a step cannot be claimed again' USING ERRCODE = 'RM004';
    END IF;
    -- An outcome is recorded once. The one later answer: a snapshot whose reply was lost, found by its tags.
    IF OLD.state NOT IN ('claimed', 'in_flight_at_disconnect') AND to_jsonb(NEW) IS DISTINCT FROM to_jsonb(OLD)
       AND NOT (OLD.step = 'create_snapshot' AND OLD.state = 'outcome_unknown' AND NEW.state = 'succeeded') THEN
      RAISE EXCEPTION 'the recorded outcome of a step cannot be changed' USING ERRCODE = 'RM003';
    END IF;
    RETURN NEW;
  END IF;
  -- The claim comes before the call, so it can hold no answer yet: an answer is only ever recorded on a claim that passed the checks below.
  IF NEW.state IS DISTINCT FROM 'claimed' OR NEW.outcome_code IS NOT NULL OR NEW.outcome_at IS NOT NULL OR NEW.aws_request_id IS NOT NULL THEN
    RAISE EXCEPTION 'a step is claimed before it has an answer' USING ERRCODE = 'RM004';
  END IF;
  SELECT paused, pause_epoch INTO state FROM public.remediation_pause_states WHERE organization_id = NEW.organization_id FOR SHARE;
  SELECT e.state AS run_state, a.status, a.pause_epoch, e.precheck, e.repeat_precheck INTO run
    FROM public.remediation_executions e JOIN public.remediation_approvals a ON a.id = e.approval_id
   WHERE e.id = NEW.execution_id AND e.organization_id = NEW.organization_id;
  IF state.paused IS DISTINCT FROM FALSE OR state.pause_epoch IS DISTINCT FROM run.pause_epoch THEN
    RAISE EXCEPTION 'applying is paused, or was paused after this approval' USING ERRCODE = 'RM001';
  END IF;
  IF run.run_state IS DISTINCT FROM 'running' OR run.status IS DISTINCT FROM 'executing' THEN
    RAISE EXCEPTION 'this run has ended' USING ERRCODE = 'RM004';
  END IF;
  IF NEW.step = 'stop_instances'
     AND (NOT EXISTS (SELECT 1 FROM public.remediation_step_claims c WHERE c.execution_id = NEW.execution_id AND c.step = 'create_snapshot' AND c.state = 'succeeded')
       OR NOT EXISTS (SELECT 1 FROM public.remediation_snapshots s WHERE s.execution_id = NEW.execution_id AND s.state = 'completed')) THEN
    RAISE EXCEPTION 'no completed snapshot of this run' USING ERRCODE = 'RM005';
  END IF;
  -- The first checks stand behind the snapshot, the repeated ones behind the stop.
  checks := CASE NEW.step WHEN 'stop_instances' THEN run.repeat_precheck ELSE run.precheck END;
  IF (checks -> 'passed') IS DISTINCT FROM 'true'::jsonb THEN
    RAISE EXCEPTION 'the checks before this step have not passed' USING ERRCODE = 'RM005';
  END IF;
  -- D-13: evidence_from is the database's clock when those checks began to read. Missing counts as too old.
  evidence_from := (checks ->> 'evidence_from')::timestamptz;
  IF evidence_from IS NULL OR evidence_from > clock_timestamp() OR clock_timestamp() - evidence_from > interval '60 seconds' THEN
    RAISE EXCEPTION 'the checks before this step are too old' USING ERRCODE = 'RM006';
  END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION public.remediation_verification_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  mutable CONSTANT TEXT[] := ARRAY['last_polled_at', 'polls', 'observed_state', 'outcome', 'verified_at'];
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF (to_jsonb(NEW) - mutable) IS DISTINCT FROM (to_jsonb(OLD) - mutable) THEN
      RAISE EXCEPTION 'what a verification belongs to cannot be changed' USING ERRCODE = 'RM003';
    END IF;
    IF OLD.outcome <> 'verifying' AND to_jsonb(NEW) IS DISTINCT FROM to_jsonb(OLD) THEN
      RAISE EXCEPTION 'a recorded verification result cannot be changed' USING ERRCODE = 'RM003';
    END IF;
  END IF;
  IF NEW.outcome = 'verified' AND NOT EXISTS (
       SELECT 1 FROM public.remediation_step_claims c
        WHERE c.execution_id = NEW.execution_id AND c.step = 'stop_instances' AND c.state IN ('succeeded', 'outcome_unknown')) THEN
    RAISE EXCEPTION 'nothing to verify: this run sent no stop' USING ERRCODE = 'RM004';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER remediation_verification_guard ON public.remediation_verifications;
CREATE TRIGGER remediation_verification_guard BEFORE INSERT OR UPDATE ON public.remediation_verifications
  FOR EACH ROW EXECUTE FUNCTION public.remediation_verification_guard();

-- Runs to look at: due, and held by no live worker. An ended run is listed only
-- while the snapshot it asked for is unaccounted for, and for 15 minutes at most.
-- Closed workspaces are listed: their runs must still be closed.
CREATE FUNCTION public.remediation_due_runs(p_limit INTEGER) RETURNS TABLE (organization_id UUID, execution_id UUID)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT e.organization_id, e.id
    FROM public.remediation_executions e
   WHERE e.next_run_at <= clock_timestamp()
     AND (e.lease_expires_at IS NULL OR e.lease_expires_at <= clock_timestamp())
     AND (e.state = 'running'
          OR (e.finished_at > clock_timestamp() - interval '15 minutes'
              AND EXISTS (SELECT 1 FROM public.remediation_step_claims c
                           WHERE c.execution_id = e.id AND c.step = 'create_snapshot' AND c.state IN ('claimed', 'outcome_unknown'))))
   ORDER BY row_number() OVER (PARTITION BY e.organization_id ORDER BY e.next_run_at, e.id), e.next_run_at, e.id
   LIMIT LEAST(GREATEST(p_limit, 0), 500)
$$;
REVOKE ALL ON FUNCTION public.remediation_due_runs(INTEGER) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.remediation_due_runs(INTEGER) TO devcontrol;
COMMENT ON FUNCTION public.remediation_due_runs(INTEGER) IS '[202612301200_remediation_execution] Ids of the runs a remediation worker should look at now.';

GRANT UPDATE (precheck, repeat_precheck, lease_token, lease_expires_at, next_run_at) ON TABLE public.remediation_executions TO devcontrol;
GRANT UPDATE (aws_request_id) ON TABLE public.remediation_step_claims TO devcontrol;
GRANT UPDATE (last_polled_at, polls, observed_state, outcome, verified_at) ON TABLE public.remediation_verifications TO devcontrol;

DO $$
DECLARE
  t TEXT;
  want TEXT;
  got TEXT;
  expected CONSTANT JSONB := '{
    "remediation_executions": "finished_at,lease_expires_at,lease_token,next_run_at,outcome_code,phase,precheck,repeat_precheck,state",
    "remediation_step_claims": "aws_request_id,marked_in_flight_at,outcome_at,outcome_code,state",
    "remediation_verifications": "last_polled_at,observed_state,outcome,polls,verified_at"}';
BEGIN
  FOR t, want IN SELECT * FROM jsonb_each_text(expected) LOOP
    SELECT string_agg(a.attname, ',' ORDER BY a.attname) INTO got FROM pg_attribute a
     WHERE a.attrelid = ('public.' || t)::regclass AND a.attnum > 0 AND NOT a.attisdropped AND has_column_privilege('devcontrol', a.attrelid, a.attnum, 'UPDATE');
    IF got IS DISTINCT FROM want OR has_table_privilege('devcontrol', ('public.' || t)::regclass, 'DELETE') THEN
      RAISE EXCEPTION 'devcontrol may update % on % (expected %), or delete -- refusing to commit.', got, t, want;
    END IF;
  END LOOP;
END $$;
