-- Rollback: 202612251200_create_remediation_approvals (Auto-Remediation PR-1)
--
-- Manual only, as postgres, in one transaction:
--   psql -v ON_ERROR_STOP=1 --single-transaction -d <database> -f 202612251200_create_remediation_approvals_rollback.sql
--
-- REFUSES while any approval, run, event, pause, role or External ID row exists:
-- they are the customer's history, and a pause is a safety setting.
--
-- Order: roll this back BEFORE 202611141200_demo_workspace_foundation and
-- 202611051200_aws_disconnect_expand, whose objects it uses.
--
-- Restores remediation_executions and remediation_step_claims to their
-- 202611051200 shape and grants, drops the seven marked tables and the marked functions
-- (never with CASCADE) and deletes the schema_migrations row. The role
-- devcontrol_remediation_purge stays, with no privilege left in this database:
-- roles belong to the whole server, and another database may use it.

SET LOCAL lock_timeout = '3s';

DO $$
DECLARE
  marker CONSTANT TEXT := '[202612251200_create_remediation_approvals]';
  t TEXT;
  f TEXT;
  filled BOOLEAN;
BEGIN
  IF current_setting('is_superuser') <> 'on' THEN
    RAISE EXCEPTION 'run as a superuser (postgres) -- refusing to proceed.';
  END IF;
  FOREACH t IN ARRAY ARRAY['remediation_events', 'remediation_snapshots', 'remediation_verifications', 'remediation_approvals',
                           'aws_org_remediation_external_ids', 'remediation_access_roles', 'remediation_pause_states'] LOOP
    IF to_regclass('public.' || t) IS NULL THEN
      RAISE EXCEPTION '% does not exist -- nothing to roll back, or a partial state: investigate.', t;
    END IF;
    IF NOT starts_with(COALESCE(obj_description(('public.' || t)::regclass, 'pg_class'), ''), marker) THEN
      RAISE EXCEPTION '% was not created by the paired migration (no marker) -- refusing to drop it.', t;
    END IF;
    EXECUTE format('LOCK TABLE public.%I IN ACCESS EXCLUSIVE MODE', t);
    EXECUTE format('SELECT EXISTS (SELECT 1 FROM public.%I)', t) INTO filled;
    IF filled THEN RAISE EXCEPTION '% holds rows -- refusing to roll back.', t; END IF;
  END LOOP;
  FOREACH f IN ARRAY ARRAY['remediation_purge(text,integer)', 'remediation_purge_is_held(uuid)', 'remediation_step_claim_guard()', 'remediation_execution_guard()',
                           'remediation_verification_guard()', 'remediation_approval_guard()', 'remediation_approval_stamp()', 'remediation_pause_state_guard()'] LOOP
    IF NOT starts_with(COALESCE(obj_description(to_regprocedure('public.' || f), 'pg_proc'), ''), marker) THEN
      RAISE EXCEPTION '% is missing or was not created by the paired migration -- refusing to proceed.', f;
    END IF;
  END LOOP;
END $$;

DROP TABLE public.remediation_events;
DROP TABLE public.remediation_snapshots;
DROP TABLE public.remediation_verifications;

-- Back to the table-wide UPDATE of 202611051200. A REVOKE on the table also removes the column grants;
-- before the columns are dropped, or their grants would stay on what PostgreSQL keeps of them.
REVOKE UPDATE ON TABLE public.remediation_executions, public.remediation_step_claims FROM devcontrol;
GRANT UPDATE ON TABLE public.remediation_executions, public.remediation_step_claims TO devcontrol;

DROP TRIGGER remediation_step_claim_guard ON public.remediation_step_claims;
DROP TRIGGER remediation_execution_guard ON public.remediation_executions;
ALTER TABLE public.remediation_step_claims
  DROP CONSTRAINT remediation_step_claims_execution_org_fk,
  DROP CONSTRAINT remediation_step_claims_sent_once,
  DROP CONSTRAINT remediation_step_claims_known_step;
ALTER TABLE public.remediation_executions
  DROP CONSTRAINT remediation_executions_approval_fk,
  DROP CONSTRAINT remediation_executions_id_org_key,
  DROP CONSTRAINT remediation_executions_one_per_approval,
  DROP CONSTRAINT remediation_executions_workflow_is_approval,
  DROP CONSTRAINT remediation_executions_execute_only,
  DROP CONSTRAINT remediation_executions_state_known,
  DROP COLUMN repeat_precheck,
  DROP COLUMN precheck,
  DROP COLUMN outcome_code,
  DROP COLUMN phase,
  DROP COLUMN approval_id,
  ADD CONSTRAINT remediation_executions_state_check
    CHECK (state IN ('running', 'completed', 'failed', 'stopped_by_disconnect', 'outcome_unknown'));

DROP TABLE public.remediation_approvals;
DROP TABLE public.aws_org_remediation_external_ids;
DROP TABLE public.remediation_access_roles;
DROP TABLE public.remediation_pause_states;

DROP FUNCTION public.remediation_purge(TEXT, INTEGER);
DROP FUNCTION public.remediation_purge_is_held(UUID);
DROP FUNCTION public.remediation_verification_guard();
DROP FUNCTION public.remediation_step_claim_guard();
DROP FUNCTION public.remediation_execution_guard();
DROP FUNCTION public.remediation_approval_guard();
DROP FUNCTION public.remediation_approval_stamp();
DROP FUNCTION public.remediation_pause_state_guard();

REVOKE ALL ON TABLE public.remediation_executions, public.remediation_step_claims FROM devcontrol_remediation_purge;
REVOKE SELECT (id, deleted_at) ON TABLE public.organizations FROM devcontrol_remediation_purge;
REVOKE USAGE ON SCHEMA public FROM devcontrol_remediation_purge;

DELETE FROM schema_migrations
 WHERE migration_name = '202612251200_create_remediation_approvals.sql';
