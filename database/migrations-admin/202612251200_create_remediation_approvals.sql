-- Migration: remediation approvals (Auto-Remediation PR-1)
--
-- What one person approved, for how long, whether it was used, and the switch
-- that stops everything (founder rulings Q1-Q23, 2026-12-19 and 2026-12-25).
-- PR-1 stores approvals and refuses every execution; PR-2 adds the execution
-- path on the same tables.
--
-- ADMINISTRATIVE (database/migrations-admin/README.md): every object is created
-- by postgres. Every table holds one organization's rows, with row level
-- security enabled AND forced and one tenant policy. devcontrol gets exactly:
--   remediation_pause_states              SELECT, INSERT, UPDATE
--   remediation_access_roles              SELECT, INSERT, UPDATE (check result columns only)
--   aws_org_remediation_external_ids      SELECT, INSERT
--   remediation_approvals                 SELECT, INSERT, UPDATE (status, closed_at, closed_reason)
--   remediation_verifications             SELECT, INSERT
--   remediation_snapshots                 SELECT, INSERT, UPDATE (state, state_checked_at)
--   remediation_events                    SELECT, INSERT (append-only)
--   remediation_executions                SELECT, INSERT, UPDATE (state, phase, outcome_code, finished_at)
--   remediation_step_claims               SELECT, INSERT, UPDATE (state, marked_in_flight_at, outcome_at, outcome_code)
-- and DELETE on none of them.
--
-- Rules the database itself enforces, whatever the application does:
--   * approved_at, expires_at (approval + 24 hours), status and pause_epoch are
--     set by a trigger from the database clock and the pause row, never by the
--     caller;
--   * an approval's content never changes. The one exception is approved_by,
--     which may become NULL when that user's row is deleted (Q13);
--   * status only moves forward, and 'approved' becomes 'executing' only before
--     expires_at, while not paused, in the pause epoch it was approved in;
--   * one run per approval, ever (Q10): approval_id is unique, a run can be
--     inserted only for an approval that is 'executing', with that approval's
--     AWS connection, and in state 'running'; and a trigger refuses any change to
--     a run's id, workspace, approval, workflow, kind, connection or started_at,
--     also by the table owner. The started_at given at insert is not checked.
--     devcontrol cannot delete a run;
--   * a run that has left 'running' never returns to it. Its other status
--     columns may still be updated: how a run ended is not immutable here;
--   * each of the two known steps is claimed at most once per run, never while
--     paused, after a pause that followed the approval, or for a run that has
--     ended. A trigger refuses any change to a claim's fencing token, workspace,
--     run, step, attempt or claimed_at, and a claim never returns to 'claimed'.
--     Nothing here can start an instance (Q5);
--   * at most one verification per run. A trigger refuses any change to its id,
--     workspace, run or started_at, and any change at all once its outcome is no
--     longer 'verifying', also by the table owner. devcontrol cannot update one.
-- These hold for ordinary SQL by devcontrol. A superuser, or the table owner
-- after disabling a trigger, is not bound by them.
--
-- Retention (Q12; 2026-12-25 item 4; 2026-12-26 FD-2 (b)): two years from the approval's creation,
-- every linked record with it; a closed workspace's rows from 7 days after
-- organizations.deleted_at. remediation_purge() is the only thing that deletes.
-- It runs only as the role devcontrol_remediation_purge, which devcontrol is not
-- a member of and which nobody can log in as.
--
-- remediation_executions and remediation_step_claims (202611051200) have no
-- writer yet: this refuses to run unless both are empty, then extends them.
--
-- Run with: one transaction (database/migrate.js), as postgres. Written for
-- PostgreSQL 14 and later (production runs 16).

SET LOCAL lock_timeout = '3s';

DO $$
DECLARE
  t TEXT;
BEGIN
  IF current_setting('is_superuser') <> 'on' THEN
    RAISE EXCEPTION 'run as a superuser (postgres) -- refusing to proceed.';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'devcontrol') THEN
    RAISE EXCEPTION 'role devcontrol does not exist -- refusing to proceed.';
  END IF;
  FOREACH t IN ARRAY ARRAY['organizations', 'users'] LOOP
    IF to_regclass('public.' || t) IS NULL THEN
      RAISE EXCEPTION '% does not exist -- refusing to proceed.', t;
    END IF;
  END LOOP;
  IF to_regprocedure('public.demo_workspace_refuse_row()') IS NULL THEN
    RAISE EXCEPTION 'demo_workspace_refuse_row() does not exist (202611141200_demo_workspace_foundation first) -- refusing to proceed.';
  END IF;
  FOREACH t IN ARRAY ARRAY['remediation_pause_states', 'remediation_access_roles', 'aws_org_remediation_external_ids', 'remediation_approvals',
                           'remediation_verifications', 'remediation_snapshots', 'remediation_events'] LOOP
    IF to_regclass('public.' || t) IS NOT NULL THEN
      RAISE EXCEPTION '% already exists -- this migration creates it and refuses to proceed. Investigate before re-running.', t;
    END IF;
  END LOOP;
  FOREACH t IN ARRAY ARRAY['remediation_executions', 'remediation_step_claims'] LOOP
    IF to_regclass('public.' || t) IS NULL
       OR NOT starts_with(COALESCE(obj_description(to_regclass('public.' || t), 'pg_class'), ''), '[202611051200_aws_disconnect_expand]') THEN
      RAISE EXCEPTION '% is missing or was not created by 202611051200_aws_disconnect_expand -- refusing to proceed.', t;
    END IF;
  END LOOP;
  -- A role of this name left by an earlier run (roles outlive the rollback) is reused only if it is exactly this role.
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'devcontrol_remediation_purge'
              AND (rolsuper OR rolcanlogin OR rolcreaterole OR rolcreatedb OR rolreplication OR NOT rolbypassrls)) THEN
    RAISE EXCEPTION 'role devcontrol_remediation_purge exists with other attributes -- refusing to proceed.';
  END IF;
END $$;

LOCK TABLE public.remediation_executions, public.remediation_step_claims IN ACCESS EXCLUSIVE MODE;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.remediation_executions) OR EXISTS (SELECT 1 FROM public.remediation_step_claims) THEN
    RAISE EXCEPTION 'remediation_executions or remediation_step_claims holds rows -- refusing to proceed.';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'devcontrol_remediation_purge') THEN
    -- BYPASSRLS: the purge crosses workspaces. It is limited by its table grants, below.
    CREATE ROLE devcontrol_remediation_purge NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION BYPASSRLS;
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- Pause ("Pause applying"): one row per workspace. The row is also the lock
-- that decides a pause against a claim: a claim takes it FOR SHARE, a pause
-- FOR UPDATE. pause_epoch goes up by one at every pause, so an approval given
-- before a pause can never be used after it, even if voiding it was missed.
-- ---------------------------------------------------------------------------
CREATE TABLE public.remediation_pause_states (
  organization_id          UUID PRIMARY KEY REFERENCES public.organizations(id) ON DELETE CASCADE,
  paused                   BOOLEAN NOT NULL DEFAULT FALSE,
  pause_epoch              INTEGER NOT NULL DEFAULT 0 CHECK (pause_epoch >= 0),
  paused_by                UUID REFERENCES public.users(id) ON DELETE SET NULL,
  paused_by_display_name   VARCHAR(255),
  paused_at                TIMESTAMPTZ,
  resumed_by               UUID REFERENCES public.users(id) ON DELETE SET NULL,
  resumed_by_display_name  VARCHAR(255),
  resumed_at               TIMESTAMPTZ,
  created_at               TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT remediation_pause_states_paused_at CHECK (NOT paused OR paused_at IS NOT NULL)
);

CREATE FUNCTION public.remediation_pause_state_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NEW.organization_id IS DISTINCT FROM OLD.organization_id
     OR NEW.pause_epoch <> OLD.pause_epoch + (CASE WHEN NEW.paused AND NOT OLD.paused THEN 1 ELSE 0 END) THEN
    RAISE EXCEPTION 'pause_epoch goes up by one exactly when a workspace is paused' USING ERRCODE = 'RM004';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER remediation_pause_state_guard BEFORE UPDATE ON public.remediation_pause_states
  FOR EACH ROW EXECUTE FUNCTION public.remediation_pause_state_guard();

-- ---------------------------------------------------------------------------
-- The remediation role record and the workspace's remediation External ID (Q1,
-- Q2). Nothing writes them until the role setup ships.
-- ---------------------------------------------------------------------------
CREATE TABLE public.remediation_access_roles (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id    UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  aws_connection_id  UUID NOT NULL,
  aws_account_id     VARCHAR(12) NOT NULL CHECK (aws_account_id ~ '^[0-9]{12}$'),
  role_name          VARCHAR(64) NOT NULL CHECK (role_name ~ '^DevControlRemediation[A-Za-z0-9_+=,.@-]{0,43}$'),
  template_version   SMALLINT NOT NULL CHECK (template_version >= 1),
  status             VARCHAR(24) NOT NULL DEFAULT 'not_set_up'
                       CHECK (status IN ('not_set_up', 'ready', 'trust_mismatch', 'policy_differs', 'policy_unreadable',
                                         'assume_denied', 'account_mismatch', 'connection_inactive', 'removed')),
  status_code        VARCHAR(64) CHECK (status_code ~ '^[a-z0-9_]{1,64}$'),
  last_checked_at    TIMESTAMPTZ,
  last_ready_at      TIMESTAMPTZ,
  removed_at         TIMESTAMPTZ,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT remediation_access_roles_removed CHECK ((status = 'removed') = (removed_at IS NOT NULL))
);
CREATE UNIQUE INDEX remediation_access_roles_live_uidx
  ON public.remediation_access_roles (organization_id, aws_connection_id) WHERE removed_at IS NULL;

CREATE TABLE public.aws_org_remediation_external_ids (
  organization_id  UUID PRIMARY KEY REFERENCES public.organizations(id) ON DELETE CASCADE,
  external_id      VARCHAR(64) NOT NULL UNIQUE CHECK (external_id ~ '^[A-Za-z0-9_-]{32}$'),
  created_at       TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);

-- ---------------------------------------------------------------------------
-- Approvals
-- ---------------------------------------------------------------------------
CREATE TABLE public.remediation_approvals (
  id                         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id            UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  aws_connection_id          UUID NOT NULL,
  aws_account_id             VARCHAR(12) NOT NULL CHECK (aws_account_id ~ '^[0-9]{12}$'),
  region                     VARCHAR(32) NOT NULL CHECK (region ~ '^[a-z]{2}(-[a-z]+)+-[0-9]+$'),
  resource_type              VARCHAR(16) NOT NULL DEFAULT 'ec2_instance' CHECK (resource_type = 'ec2_instance'),
  resource_id                VARCHAR(32) NOT NULL CHECK (resource_id ~ '^i-[0-9a-f]{8,17}$'),
  action                     VARCHAR(32) NOT NULL DEFAULT 'stop_instance' CHECK (action = 'stop_instance'),
  action_version             SMALLINT NOT NULL DEFAULT 1 CHECK (action_version >= 1),
  finding_id                 UUID NOT NULL,
  finding_rule_version       SMALLINT NOT NULL,
  finding_evaluated_at       TIMESTAMPTZ NOT NULL,
  evidence                   JSONB NOT NULL CHECK (jsonb_typeof(evidence) = 'object' AND octet_length(evidence::text) <= 32768),
  evidence_sha256            BYTEA NOT NULL CHECK (octet_length(evidence_sha256) = 32),
  risk_level                 VARCHAR(8) NOT NULL CHECK (risk_level IN ('low', 'medium', 'high')),
  risk_reasons               TEXT[] NOT NULL,
  risk_rules_version         VARCHAR(40) NOT NULL CHECK (risk_rules_version ~ '^[a-z0-9.-]{1,40}$'),
  mode                       VARCHAR(20) NOT NULL CHECK (mode IN ('approve_only', 'approve_and_apply')),
  approved_by                UUID REFERENCES public.users(id) ON DELETE SET NULL,
  approved_by_display_name   VARCHAR(255) NOT NULL,
  approved_at                TIMESTAMPTZ NOT NULL,
  expires_at                 TIMESTAMPTZ NOT NULL,
  pause_epoch                INTEGER NOT NULL,
  status                     VARCHAR(16) NOT NULL DEFAULT 'approved'
                               CHECK (status IN ('approved', 'executing', 'executed', 'failed', 'expired', 'revoked', 'voided')),
  closed_at                  TIMESTAMPTZ,
  closed_reason              VARCHAR(48) CHECK (closed_reason ~ '^[a-z_]{1,48}$'),
  CONSTRAINT remediation_approvals_id_org_key UNIQUE (id, organization_id),
  CONSTRAINT remediation_approvals_expiry CHECK (expires_at = approved_at + interval '24 hours'),
  CONSTRAINT remediation_approvals_closed CHECK ((status IN ('approved', 'executing')) = (closed_at IS NULL))
);
-- One live approval per resource and action.
CREATE UNIQUE INDEX remediation_approvals_live_uidx
  ON public.remediation_approvals (organization_id, aws_connection_id, resource_id, action) WHERE status IN ('approved', 'executing');
CREATE INDEX remediation_approvals_org_idx ON public.remediation_approvals (organization_id, approved_at DESC);
CREATE INDEX remediation_approvals_retention_idx ON public.remediation_approvals (approved_at);

CREATE FUNCTION public.remediation_approval_stamp() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  state RECORD;
BEGIN
  INSERT INTO public.remediation_pause_states (organization_id) VALUES (NEW.organization_id) ON CONFLICT DO NOTHING;
  SELECT paused, pause_epoch INTO state FROM public.remediation_pause_states WHERE organization_id = NEW.organization_id FOR SHARE;
  -- No readable row counts as paused.
  IF state.paused IS DISTINCT FROM FALSE THEN
    RAISE EXCEPTION 'applying is paused for this workspace' USING ERRCODE = 'RM001';
  END IF;
  IF NEW.approved_by IS NULL THEN
    RAISE EXCEPTION 'an approval needs its approver' USING ERRCODE = 'RM004';
  END IF;
  NEW.approved_at := clock_timestamp();
  NEW.expires_at := NEW.approved_at + interval '24 hours';
  NEW.pause_epoch := state.pause_epoch;
  NEW.status := 'approved';
  NEW.closed_at := NULL;
  NEW.closed_reason := NULL;
  RETURN NEW;
END $$;
CREATE TRIGGER remediation_approval_stamp BEFORE INSERT ON public.remediation_approvals
  FOR EACH ROW EXECUTE FUNCTION public.remediation_approval_stamp();

CREATE FUNCTION public.remediation_approval_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  state RECORD;
  mutable CONSTANT TEXT[] := ARRAY['status', 'closed_at', 'closed_reason', 'approved_by'];
BEGIN
  IF (to_jsonb(NEW) - mutable) IS DISTINCT FROM (to_jsonb(OLD) - mutable) THEN
    RAISE EXCEPTION 'an approval cannot be changed' USING ERRCODE = 'RM003';
  END IF;
  -- Q13: only the foreign key's own SET NULL, after the user row is gone.
  IF NEW.approved_by IS DISTINCT FROM OLD.approved_by
     AND (NEW.approved_by IS NOT NULL OR EXISTS (SELECT 1 FROM public.users WHERE id = OLD.approved_by)) THEN
    RAISE EXCEPTION 'the approver of an approval cannot be changed' USING ERRCODE = 'RM003';
  END IF;
  IF NEW.status = OLD.status THEN
    IF NEW.closed_at IS DISTINCT FROM OLD.closed_at OR NEW.closed_reason IS DISTINCT FROM OLD.closed_reason THEN
      RAISE EXCEPTION 'how an approval ended cannot be changed' USING ERRCODE = 'RM003';
    END IF;
    RETURN NEW;
  END IF;
  IF NOT ((OLD.status = 'approved' AND NEW.status IN ('executing', 'expired', 'revoked', 'voided'))
       OR (OLD.status = 'executing' AND NEW.status IN ('executed', 'failed', 'voided'))) THEN
    RAISE EXCEPTION 'approval status cannot go from % to %', OLD.status, NEW.status USING ERRCODE = 'RM004';
  END IF;
  IF NEW.status = 'expired' AND clock_timestamp() < OLD.expires_at THEN
    RAISE EXCEPTION 'this approval has not expired' USING ERRCODE = 'RM004';
  END IF;
  IF NEW.status = 'executing' THEN
    IF clock_timestamp() >= OLD.expires_at THEN
      RAISE EXCEPTION 'this approval has expired' USING ERRCODE = 'RM002';
    END IF;
    SELECT paused, pause_epoch INTO state FROM public.remediation_pause_states WHERE organization_id = OLD.organization_id FOR SHARE;
    IF state.paused IS DISTINCT FROM FALSE OR state.pause_epoch IS DISTINCT FROM OLD.pause_epoch THEN
      RAISE EXCEPTION 'applying was paused after this approval' USING ERRCODE = 'RM001';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER remediation_approval_guard BEFORE UPDATE ON public.remediation_approvals
  FOR EACH ROW EXECUTE FUNCTION public.remediation_approval_guard();

-- ---------------------------------------------------------------------------
-- Executions and step claims (202611051200), extended.
-- ---------------------------------------------------------------------------
ALTER TABLE public.remediation_executions
  DROP CONSTRAINT remediation_executions_state_check,
  ADD COLUMN approval_id     UUID NOT NULL,
  ADD COLUMN phase           VARCHAR(24) NOT NULL DEFAULT 'prechecks'
    CONSTRAINT remediation_executions_phase_known
    CHECK (phase IN ('prechecks', 'snapshot', 'waiting_for_snapshot', 'repeat_prechecks', 'stop', 'verification', 'done')),
  ADD COLUMN outcome_code    VARCHAR(64) CONSTRAINT remediation_executions_outcome_code CHECK (outcome_code ~ '^[a-z0-9_]{1,64}$'),
  ADD COLUMN precheck        JSONB CONSTRAINT remediation_executions_precheck
    CHECK (jsonb_typeof(precheck) = 'object' AND octet_length(precheck::text) <= 16384),
  ADD COLUMN repeat_precheck JSONB CONSTRAINT remediation_executions_repeat_precheck
    CHECK (jsonb_typeof(repeat_precheck) = 'object' AND octet_length(repeat_precheck::text) <= 16384),
  ADD CONSTRAINT remediation_executions_state_known
    CHECK (state IN ('running', 'completed', 'failed', 'cancelled', 'stopped_by_disconnect', 'outcome_unknown')),
  ADD CONSTRAINT remediation_executions_execute_only CHECK (kind = 'execute'),
  ADD CONSTRAINT remediation_executions_workflow_is_approval CHECK (workflow_id = approval_id),
  ADD CONSTRAINT remediation_executions_one_per_approval UNIQUE (approval_id),
  ADD CONSTRAINT remediation_executions_id_org_key UNIQUE (id, organization_id),
  ADD CONSTRAINT remediation_executions_approval_fk FOREIGN KEY (approval_id, organization_id)
    REFERENCES public.remediation_approvals (id, organization_id);

ALTER TABLE public.remediation_step_claims
  ADD CONSTRAINT remediation_step_claims_known_step CHECK (step IN ('create_snapshot', 'stop_instances')),
  ADD CONSTRAINT remediation_step_claims_sent_once CHECK (attempt = 1),
  ADD CONSTRAINT remediation_step_claims_execution_org_fk FOREIGN KEY (execution_id, organization_id)
    REFERENCES public.remediation_executions (id, organization_id);

CREATE FUNCTION public.remediation_execution_guard() RETURNS trigger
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
CREATE TRIGGER remediation_execution_guard BEFORE INSERT OR UPDATE ON public.remediation_executions
  FOR EACH ROW EXECUTE FUNCTION public.remediation_execution_guard();

CREATE FUNCTION public.remediation_step_claim_guard() RETURNS trigger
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
CREATE TRIGGER remediation_step_claim_guard BEFORE INSERT OR UPDATE ON public.remediation_step_claims
  FOR EACH ROW EXECUTE FUNCTION public.remediation_step_claim_guard();

-- ---------------------------------------------------------------------------
-- What AWS reported afterwards, the snapshots made, and the event trail.
-- Codes and observed values only: never an AWS message.
-- ---------------------------------------------------------------------------
CREATE TABLE public.remediation_verifications (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id  UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  execution_id     UUID NOT NULL UNIQUE,
  started_at       TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  last_polled_at   TIMESTAMPTZ,
  polls            SMALLINT NOT NULL DEFAULT 0 CHECK (polls >= 0),
  observed_state   VARCHAR(16) CHECK (observed_state IN ('pending', 'running', 'stopping', 'stopped', 'shutting-down', 'terminated', 'not_found', 'unreadable')),
  outcome          VARCHAR(16) NOT NULL DEFAULT 'verifying' CHECK (outcome IN ('verifying', 'verified', 'not_confirmed', 'failed')),
  verified_at      TIMESTAMPTZ,
  CONSTRAINT remediation_verifications_execution_fk FOREIGN KEY (execution_id, organization_id)
    REFERENCES public.remediation_executions (id, organization_id),
  -- Verified means one thing: AWS reported the instance as stopped.
  CONSTRAINT remediation_verifications_verified CHECK (
    (outcome = 'verified') = (verified_at IS NOT NULL) AND (outcome <> 'verified' OR observed_state IS NOT DISTINCT FROM 'stopped'))
);

CREATE FUNCTION public.remediation_verification_guard() RETURNS trigger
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
CREATE TRIGGER remediation_verification_guard BEFORE UPDATE ON public.remediation_verifications
  FOR EACH ROW EXECUTE FUNCTION public.remediation_verification_guard();

CREATE TABLE public.remediation_snapshots (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id    UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  execution_id       UUID NOT NULL,
  region             VARCHAR(32) NOT NULL CHECK (region ~ '^[a-z]{2}(-[a-z]+)+-[0-9]+$'),
  snapshot_id        VARCHAR(32) NOT NULL CHECK (snapshot_id ~ '^snap-[0-9a-f]{8,17}$'),
  volume_id          VARCHAR(32) NOT NULL CHECK (volume_id ~ '^vol-[0-9a-f]{8,17}$'),
  volume_size_gb     INTEGER CHECK (volume_size_gb > 0),
  state              VARCHAR(16) NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'completed', 'error', 'not_found')),
  state_checked_at   TIMESTAMPTZ,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT remediation_snapshots_one UNIQUE (organization_id, snapshot_id),
  CONSTRAINT remediation_snapshots_execution_fk FOREIGN KEY (execution_id, organization_id)
    REFERENCES public.remediation_executions (id, organization_id)
);
CREATE INDEX remediation_snapshots_execution_idx ON public.remediation_snapshots (execution_id);

CREATE TABLE public.remediation_events (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  seq                 BIGINT GENERATED ALWAYS AS IDENTITY UNIQUE,
  organization_id     UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  approval_id         UUID,
  execution_id        UUID,
  event               VARCHAR(40) NOT NULL CHECK (event IN (
                        'role.checked', 'pause.paused', 'pause.resumed',
                        'approval.created', 'approval.revoked', 'approval.expired', 'approval.voided',
                        'precheck.passed', 'precheck.refused',
                        'execution.started', 'execution.cancelled', 'execution.closed',
                        'step.claimed', 'step.succeeded', 'step.failed', 'step.outcome_unknown',
                        'verification.verified', 'verification.not_confirmed', 'verification.failed', 'snapshot.state_changed')),
  actor_type          VARCHAR(8) NOT NULL CHECK (actor_type IN ('user', 'system')),
  actor_user_id       UUID REFERENCES public.users(id) ON DELETE SET NULL,
  actor_display_name  VARCHAR(255),
  reason_code         VARCHAR(48) CHECK (reason_code ~ '^[a-z_]{1,48}$'),
  details             JSONB CHECK (jsonb_typeof(details) = 'object' AND octet_length(details::text) <= 8192),
  created_at          TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT remediation_events_approval_fk FOREIGN KEY (approval_id, organization_id)
    REFERENCES public.remediation_approvals (id, organization_id),
  CONSTRAINT remediation_events_execution_fk FOREIGN KEY (execution_id, organization_id)
    REFERENCES public.remediation_executions (id, organization_id),
  -- An execution's event always names its approval, so both leave together.
  CONSTRAINT remediation_events_execution_has_approval CHECK (execution_id IS NULL OR approval_id IS NOT NULL),
  CONSTRAINT remediation_events_actor CHECK (actor_type = 'user' OR (actor_user_id IS NULL AND actor_display_name IS NULL))
);
CREATE INDEX remediation_events_approval_idx ON public.remediation_events (approval_id, seq);
CREATE INDEX remediation_events_execution_idx ON public.remediation_events (execution_id) WHERE execution_id IS NOT NULL;
CREATE INDEX remediation_events_workspace_idx ON public.remediation_events (organization_id, created_at) WHERE approval_id IS NULL;

-- ---------------------------------------------------------------------------
-- Retention
-- ---------------------------------------------------------------------------
-- The hook for legal holds (none exists yet): always false. The purge skips a
-- workspace when this answers true or NULL, or fails.
CREATE FUNCTION public.remediation_purge_is_held(p_organization_id UUID) RETURNS BOOLEAN
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $$ SELECT FALSE $$;

-- One bounded pass. 'dry_run' counts what 'delete' would remove and changes
-- nothing. p_limit bounds approvals, workspace events and closed workspaces
-- separately; more = something may be left for another pass.
CREATE FUNCTION public.remediation_purge(
  p_mode TEXT, p_limit INTEGER,
  OUT approvals BIGINT, OUT executions BIGINT, OUT step_claims BIGINT, OUT verifications BIGINT, OUT snapshots BIGINT,
  OUT events BIGINT, OUT workspace_rows BIGINT, OUT held_workspaces INTEGER,
  OUT overdue_workspaces INTEGER, OUT overdue_held_workspaces INTEGER, OUT more BOOLEAN
) RETURNS RECORD
LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  run_at CONSTANT TIMESTAMPTZ := now();
  closed_before CONSTANT TIMESTAMPTZ := run_at - interval '7 days';
  overdue_before CONSTANT TIMESTAMPTZ := run_at - interval '25 days';
  created_before CONSTANT TIMESTAMPTZ := run_at - interval '2 years';
  held UUID[] := '{}';
  org UUID;
  is_held BOOLEAN;
  approval_ids UUID[];
  execution_ids UUID[];
  event_ids UUID[];
  closed_ids UUID[];
BEGIN
  IF current_user <> 'devcontrol_remediation_purge' THEN
    RAISE EXCEPTION 'the remediation purge runs only as devcontrol_remediation_purge' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_mode IS NULL OR p_mode NOT IN ('dry_run', 'delete') THEN
    RAISE EXCEPTION 'the purge mode must be dry_run or delete' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 5000 THEN
    RAISE EXCEPTION 'the purge limit must be 1 to 5000' USING ERRCODE = 'invalid_parameter_value';
  END IF;

  FOR org IN
    SELECT o.id FROM public.organizations o
     WHERE (o.deleted_at <= closed_before
            AND (EXISTS (SELECT 1 FROM public.remediation_approvals a WHERE a.organization_id = o.id)
              OR EXISTS (SELECT 1 FROM public.remediation_events e WHERE e.organization_id = o.id)
              OR EXISTS (SELECT 1 FROM public.remediation_pause_states p WHERE p.organization_id = o.id)
              OR EXISTS (SELECT 1 FROM public.remediation_access_roles r WHERE r.organization_id = o.id)
              OR EXISTS (SELECT 1 FROM public.aws_org_remediation_external_ids x WHERE x.organization_id = o.id)))
        OR EXISTS (SELECT 1 FROM public.remediation_approvals a WHERE a.organization_id = o.id AND a.approved_at <= created_before)
        OR EXISTS (SELECT 1 FROM public.remediation_events e WHERE e.organization_id = o.id AND e.approval_id IS NULL AND e.created_at <= created_before)
  LOOP
    BEGIN
      is_held := public.remediation_purge_is_held(org);
    EXCEPTION WHEN OTHERS THEN
      is_held := NULL;
    END;
    IF is_held IS DISTINCT FROM FALSE THEN held := held || org; END IF;
  END LOOP;
  held_workspaces := cardinality(held);

  -- ARRAY(...) is evaluated once, so the limit holds.
  approval_ids := ARRAY(
    SELECT a.id FROM public.remediation_approvals a JOIN public.organizations o ON o.id = a.organization_id
     WHERE (o.deleted_at <= closed_before OR a.approved_at <= created_before) AND a.organization_id <> ALL (held)
     ORDER BY a.approved_at, a.id LIMIT p_limit);
  execution_ids := ARRAY(SELECT e.id FROM public.remediation_executions e WHERE e.approval_id = ANY (approval_ids));
  -- Events of the workspace itself (paused, resumed) belong to no approval: their own creation starts the clock.
  event_ids := ARRAY(
    SELECT e.id FROM public.remediation_events e JOIN public.organizations o ON o.id = e.organization_id
     WHERE e.approval_id IS NULL AND (o.deleted_at <= closed_before OR e.created_at <= created_before) AND e.organization_id <> ALL (held)
     ORDER BY e.created_at, e.id LIMIT p_limit);
  closed_ids := ARRAY(
    SELECT o.id FROM public.organizations o
     WHERE o.deleted_at <= closed_before AND o.id <> ALL (held)
       AND (EXISTS (SELECT 1 FROM public.remediation_pause_states p WHERE p.organization_id = o.id)
         OR EXISTS (SELECT 1 FROM public.remediation_access_roles r WHERE r.organization_id = o.id)
         OR EXISTS (SELECT 1 FROM public.aws_org_remediation_external_ids x WHERE x.organization_id = o.id))
     ORDER BY o.deleted_at, o.id LIMIT p_limit);
  more := cardinality(approval_ids) = p_limit OR cardinality(event_ids) = p_limit OR cardinality(closed_ids) = p_limit;

  approvals := cardinality(approval_ids);
  executions := cardinality(execution_ids);
  SELECT count(*) INTO step_claims FROM public.remediation_step_claims WHERE execution_id = ANY (execution_ids);
  SELECT count(*) INTO verifications FROM public.remediation_verifications WHERE execution_id = ANY (execution_ids);
  SELECT count(*) INTO snapshots FROM public.remediation_snapshots WHERE execution_id = ANY (execution_ids);
  SELECT count(*) INTO events FROM public.remediation_events WHERE approval_id = ANY (approval_ids) OR id = ANY (event_ids);
  SELECT (SELECT count(*) FROM public.remediation_pause_states WHERE organization_id = ANY (closed_ids))
       + (SELECT count(*) FROM public.remediation_access_roles WHERE organization_id = ANY (closed_ids))
       + (SELECT count(*) FROM public.aws_org_remediation_external_ids WHERE organization_id = ANY (closed_ids)) INTO workspace_rows;

  IF p_mode = 'delete' THEN
    DELETE FROM public.remediation_events WHERE approval_id = ANY (approval_ids) OR id = ANY (event_ids);
    DELETE FROM public.remediation_snapshots WHERE execution_id = ANY (execution_ids);
    DELETE FROM public.remediation_verifications WHERE execution_id = ANY (execution_ids);
    DELETE FROM public.remediation_step_claims WHERE execution_id = ANY (execution_ids);
    DELETE FROM public.remediation_executions WHERE id = ANY (execution_ids);
    DELETE FROM public.remediation_approvals WHERE id = ANY (approval_ids);
    DELETE FROM public.remediation_pause_states WHERE organization_id = ANY (closed_ids);
    DELETE FROM public.remediation_access_roles WHERE organization_id = ANY (closed_ids);
    DELETE FROM public.aws_org_remediation_external_ids WHERE organization_id = ANY (closed_ids);
  END IF;

  -- Day 25: whatever is still here, for any reason (dry run, a hold, a failure, a backlog).
  SELECT count(*) FILTER (WHERE o.id <> ALL (held)), count(*) FILTER (WHERE o.id = ANY (held))
    INTO overdue_workspaces, overdue_held_workspaces
    FROM public.organizations o
   WHERE o.deleted_at <= overdue_before
     AND (EXISTS (SELECT 1 FROM public.remediation_approvals a WHERE a.organization_id = o.id)
       OR EXISTS (SELECT 1 FROM public.remediation_events e WHERE e.organization_id = o.id)
       OR EXISTS (SELECT 1 FROM public.remediation_pause_states p WHERE p.organization_id = o.id)
       OR EXISTS (SELECT 1 FROM public.remediation_access_roles r WHERE r.organization_id = o.id)
       OR EXISTS (SELECT 1 FROM public.aws_org_remediation_external_ids x WHERE x.organization_id = o.id));
END $$;

-- ---------------------------------------------------------------------------
-- Row level security, demo refusal, markers: the same for each new table.
-- ---------------------------------------------------------------------------
ALTER TABLE public.remediation_pause_states ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.remediation_pause_states FORCE ROW LEVEL SECURITY;
CREATE POLICY remediation_pause_states_tenant ON public.remediation_pause_states FOR ALL
  USING (organization_id = NULLIF(current_setting('app.current_organization_id', true), '')::uuid)
  WITH CHECK (organization_id = NULLIF(current_setting('app.current_organization_id', true), '')::uuid);
REVOKE ALL ON TABLE public.remediation_pause_states FROM PUBLIC, devcontrol;
CREATE TRIGGER demo_workspace_refuse_row
  BEFORE INSERT OR UPDATE OF organization_id ON public.remediation_pause_states
  FOR EACH ROW EXECUTE FUNCTION public.demo_workspace_refuse_row('organization_id');

ALTER TABLE public.remediation_access_roles ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.remediation_access_roles FORCE ROW LEVEL SECURITY;
CREATE POLICY remediation_access_roles_tenant ON public.remediation_access_roles FOR ALL
  USING (organization_id = NULLIF(current_setting('app.current_organization_id', true), '')::uuid)
  WITH CHECK (organization_id = NULLIF(current_setting('app.current_organization_id', true), '')::uuid);
REVOKE ALL ON TABLE public.remediation_access_roles FROM PUBLIC, devcontrol;
CREATE TRIGGER demo_workspace_refuse_row
  BEFORE INSERT OR UPDATE OF organization_id ON public.remediation_access_roles
  FOR EACH ROW EXECUTE FUNCTION public.demo_workspace_refuse_row('organization_id');

ALTER TABLE public.aws_org_remediation_external_ids ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.aws_org_remediation_external_ids FORCE ROW LEVEL SECURITY;
CREATE POLICY aws_org_remediation_external_ids_tenant ON public.aws_org_remediation_external_ids FOR ALL
  USING (organization_id = NULLIF(current_setting('app.current_organization_id', true), '')::uuid)
  WITH CHECK (organization_id = NULLIF(current_setting('app.current_organization_id', true), '')::uuid);
REVOKE ALL ON TABLE public.aws_org_remediation_external_ids FROM PUBLIC, devcontrol;
CREATE TRIGGER demo_workspace_refuse_row
  BEFORE INSERT OR UPDATE OF organization_id ON public.aws_org_remediation_external_ids
  FOR EACH ROW EXECUTE FUNCTION public.demo_workspace_refuse_row('organization_id');

ALTER TABLE public.remediation_approvals ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.remediation_approvals FORCE ROW LEVEL SECURITY;
CREATE POLICY remediation_approvals_tenant ON public.remediation_approvals FOR ALL
  USING (organization_id = NULLIF(current_setting('app.current_organization_id', true), '')::uuid)
  WITH CHECK (organization_id = NULLIF(current_setting('app.current_organization_id', true), '')::uuid);
REVOKE ALL ON TABLE public.remediation_approvals FROM PUBLIC, devcontrol;
CREATE TRIGGER demo_workspace_refuse_row
  BEFORE INSERT OR UPDATE OF organization_id ON public.remediation_approvals
  FOR EACH ROW EXECUTE FUNCTION public.demo_workspace_refuse_row('organization_id');

ALTER TABLE public.remediation_verifications ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.remediation_verifications FORCE ROW LEVEL SECURITY;
CREATE POLICY remediation_verifications_tenant ON public.remediation_verifications FOR ALL
  USING (organization_id = NULLIF(current_setting('app.current_organization_id', true), '')::uuid)
  WITH CHECK (organization_id = NULLIF(current_setting('app.current_organization_id', true), '')::uuid);
REVOKE ALL ON TABLE public.remediation_verifications FROM PUBLIC, devcontrol;
CREATE TRIGGER demo_workspace_refuse_row
  BEFORE INSERT OR UPDATE OF organization_id ON public.remediation_verifications
  FOR EACH ROW EXECUTE FUNCTION public.demo_workspace_refuse_row('organization_id');

ALTER TABLE public.remediation_snapshots ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.remediation_snapshots FORCE ROW LEVEL SECURITY;
CREATE POLICY remediation_snapshots_tenant ON public.remediation_snapshots FOR ALL
  USING (organization_id = NULLIF(current_setting('app.current_organization_id', true), '')::uuid)
  WITH CHECK (organization_id = NULLIF(current_setting('app.current_organization_id', true), '')::uuid);
REVOKE ALL ON TABLE public.remediation_snapshots FROM PUBLIC, devcontrol;
CREATE TRIGGER demo_workspace_refuse_row
  BEFORE INSERT OR UPDATE OF organization_id ON public.remediation_snapshots
  FOR EACH ROW EXECUTE FUNCTION public.demo_workspace_refuse_row('organization_id');

ALTER TABLE public.remediation_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.remediation_events FORCE ROW LEVEL SECURITY;
CREATE POLICY remediation_events_tenant ON public.remediation_events FOR ALL
  USING (organization_id = NULLIF(current_setting('app.current_organization_id', true), '')::uuid)
  WITH CHECK (organization_id = NULLIF(current_setting('app.current_organization_id', true), '')::uuid);
REVOKE ALL ON TABLE public.remediation_events FROM PUBLIC, devcontrol;
CREATE TRIGGER demo_workspace_refuse_row
  BEFORE INSERT OR UPDATE OF organization_id ON public.remediation_events
  FOR EACH ROW EXECUTE FUNCTION public.demo_workspace_refuse_row('organization_id');

REVOKE ALL ON SEQUENCE public.remediation_events_seq_seq FROM PUBLIC, devcontrol;
GRANT SELECT, INSERT, UPDATE ON TABLE public.remediation_pause_states TO devcontrol;
GRANT SELECT, INSERT, UPDATE (status, status_code, last_checked_at, last_ready_at, removed_at) ON TABLE public.remediation_access_roles TO devcontrol;
GRANT SELECT, INSERT ON TABLE public.aws_org_remediation_external_ids TO devcontrol;
GRANT SELECT, INSERT, UPDATE (status, closed_at, closed_reason) ON TABLE public.remediation_approvals TO devcontrol;
GRANT SELECT, INSERT ON TABLE public.remediation_verifications TO devcontrol;
GRANT SELECT, INSERT, UPDATE (state, state_checked_at) ON TABLE public.remediation_snapshots TO devcontrol;
GRANT SELECT, INSERT ON TABLE public.remediation_events TO devcontrol;
-- 202611051200 granted UPDATE on every column of these two. SELECT and INSERT stay.
REVOKE UPDATE ON TABLE public.remediation_executions, public.remediation_step_claims FROM devcontrol;
GRANT UPDATE (state, phase, outcome_code, finished_at) ON TABLE public.remediation_executions TO devcontrol;
GRANT UPDATE (state, marked_in_flight_at, outcome_at, outcome_code) ON TABLE public.remediation_step_claims TO devcontrol;

GRANT USAGE ON SCHEMA public TO devcontrol_remediation_purge;
GRANT SELECT (id, deleted_at) ON TABLE public.organizations TO devcontrol_remediation_purge;
GRANT SELECT, DELETE ON TABLE public.remediation_pause_states, public.remediation_access_roles, public.aws_org_remediation_external_ids,
  public.remediation_approvals, public.remediation_executions, public.remediation_step_claims, public.remediation_verifications,
  public.remediation_snapshots, public.remediation_events TO devcontrol_remediation_purge;

REVOKE ALL ON FUNCTION public.remediation_pause_state_guard(), public.remediation_approval_stamp(), public.remediation_approval_guard(),
  public.remediation_execution_guard(), public.remediation_step_claim_guard(), public.remediation_verification_guard(),
  public.remediation_purge_is_held(UUID), public.remediation_purge(TEXT, INTEGER) FROM PUBLIC, devcontrol;
GRANT EXECUTE ON FUNCTION public.remediation_purge_is_held(UUID), public.remediation_purge(TEXT, INTEGER) TO devcontrol_remediation_purge;

COMMENT ON TABLE public.remediation_pause_states IS '[202612251200_create_remediation_approvals] Pause applying: one row per workspace, its epoch, who paused and resumed.';
COMMENT ON TABLE public.remediation_access_roles IS '[202612251200_create_remediation_approvals] The remediation role of a workspace''s AWS connection and its last check. Codes only.';
COMMENT ON TABLE public.aws_org_remediation_external_ids IS '[202612251200_create_remediation_approvals] The External ID of a workspace''s remediation role, separate from the connection''s. Insert-only.';
COMMENT ON TABLE public.remediation_approvals IS '[202612251200_create_remediation_approvals] What one person approved: evidence, risk and 24-hour expiry. Immutable, single use. Kept two years from creation.';
COMMENT ON TABLE public.remediation_verifications IS '[202612251200_create_remediation_approvals] What AWS reported after a stop. Verified means AWS reported the instance as stopped.';
COMMENT ON TABLE public.remediation_snapshots IS '[202612251200_create_remediation_approvals] Snapshots DevControl made in the customer''s account before a stop. DevControl never deletes them in AWS.';
COMMENT ON TABLE public.remediation_events IS '[202612251200_create_remediation_approvals] The remediation history. Append-only; not copied to audit_logs.';
COMMENT ON FUNCTION public.remediation_pause_state_guard() IS '[202612251200_create_remediation_approvals]';
COMMENT ON FUNCTION public.remediation_approval_stamp() IS '[202612251200_create_remediation_approvals]';
COMMENT ON FUNCTION public.remediation_approval_guard() IS '[202612251200_create_remediation_approvals]';
COMMENT ON FUNCTION public.remediation_execution_guard() IS '[202612251200_create_remediation_approvals]';
COMMENT ON FUNCTION public.remediation_step_claim_guard() IS '[202612251200_create_remediation_approvals]';
COMMENT ON FUNCTION public.remediation_verification_guard() IS '[202612251200_create_remediation_approvals]';
COMMENT ON FUNCTION public.remediation_purge_is_held(UUID) IS '[202612251200_create_remediation_approvals] Hook for legal holds: always false today.';
COMMENT ON FUNCTION public.remediation_purge(TEXT, INTEGER) IS '[202612251200_create_remediation_approvals] One bounded retention pass, dry_run or delete, only as devcontrol_remediation_purge.';
COMMENT ON COLUMN public.remediation_executions.approval_id IS '[202612251200_create_remediation_approvals] The approval this run used. Unique, and never changes: an approval is used at most once.';

-- ---------------------------------------------------------------------------
-- Self-check before commit.
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  t TEXT;
  want TEXT;
  got TEXT;
  expected CONSTANT JSONB := '{
    "remediation_pause_states": "INSERT,SELECT,UPDATE",
    "remediation_access_roles": "INSERT,SELECT,UPDATE(last_checked_at,last_ready_at,removed_at,status,status_code)",
    "aws_org_remediation_external_ids": "INSERT,SELECT",
    "remediation_approvals": "INSERT,SELECT,UPDATE(closed_at,closed_reason,status)",
    "remediation_verifications": "INSERT,SELECT",
    "remediation_snapshots": "INSERT,SELECT,UPDATE(state,state_checked_at)",
    "remediation_events": "INSERT,SELECT",
    "remediation_executions": "INSERT,SELECT,UPDATE(finished_at,outcome_code,phase,state)",
    "remediation_step_claims": "INSERT,SELECT,UPDATE(marked_in_flight_at,outcome_at,outcome_code,state)"}';
BEGIN
  FOR t, want IN SELECT * FROM jsonb_each_text(expected) LOOP
    IF NOT (SELECT c.relrowsecurity AND c.relforcerowsecurity AND pg_get_userbyid(c.relowner) = current_user
              AND (SELECT count(*) FROM pg_policy p WHERE p.polrelid = c.oid) = 1
              FROM pg_class c WHERE c.oid = ('public.' || t)::regclass) THEN
      RAISE EXCEPTION '%: owner, forced row level security or its one policy is not as expected -- refusing to commit.', t;
    END IF;
    SELECT concat_ws(',',
             (SELECT string_agg(p, ',' ORDER BY p) FROM unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']) p
               WHERE has_table_privilege('devcontrol', ('public.' || t)::regclass, p)),
             (SELECT 'UPDATE(' || string_agg(a.attname, ',' ORDER BY a.attname) || ')' FROM pg_attribute a
               WHERE a.attrelid = ('public.' || t)::regclass AND a.attnum > 0 AND NOT a.attisdropped
                 AND has_column_privilege('devcontrol', a.attrelid, a.attnum, 'UPDATE')
                 AND NOT has_table_privilege('devcontrol', a.attrelid, 'UPDATE')))
      INTO got;
    IF got IS DISTINCT FROM want THEN
      RAISE EXCEPTION 'devcontrol has % on % (expected %) -- refusing to commit.', got, t, want;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_class c, aclexplode(c.relacl) a WHERE c.oid = ('public.' || t)::regclass
                AND (a.grantee = 0 OR (a.grantee = 'devcontrol_remediation_purge'::regrole AND a.privilege_type NOT IN ('SELECT', 'DELETE')))) THEN
      RAISE EXCEPTION 'PUBLIC, or the purge role beyond SELECT and DELETE, holds a privilege on % -- refusing to commit.', t;
    END IF;
  END LOOP;
  IF pg_has_role('devcontrol', 'devcontrol_remediation_purge', 'MEMBER')
     OR has_function_privilege('devcontrol', 'public.remediation_purge(text,integer)', 'EXECUTE') THEN
    RAISE EXCEPTION 'devcontrol can run the purge -- refusing to commit.';
  END IF;
  IF has_sequence_privilege('devcontrol', 'public.remediation_events_seq_seq', 'USAGE, SELECT, UPDATE') THEN
    RAISE EXCEPTION 'devcontrol holds a privilege on the event sequence -- refusing to commit.';
  END IF;
END $$;
