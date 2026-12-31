-- Rollback: remove the database-enforced AWS account (M8 V1-A)
-- Paired with: 202701031200_add_aws_account_scope.sql
--
-- Manual only. database/migrate.js never runs a file whose name contains "rollback". Run it as
-- postgres, in ONE transaction, stopping at the first error:
--
--   psql -v ON_ERROR_STOP=1 --single-transaction -d <database> \
--     -f 202701031200_add_aws_account_scope_rollback.sql
--
-- Before or after the code is rolled back: V1-A's release runs without this too, and a release
-- from before V1-A runs with it. No order shows an account ID.
--
-- DATA LOSS: which account each row of thirteen tables was attributed to; nothing else. The
-- migration can be applied again and fills them again by the same rule. Kept:
-- resource_discovery_jobs.aws_account_id, which is older (202612091400), with every value in it,
-- those the backfill filled included.
--
-- REFUSES, with nothing changed, when a workspace has more than one active connection, or rows
-- of more than one account in one of the thirteen tables: without the rule their rows would mix,
-- and the accounts could not be told apart again. Also when anything is missing or lacks the
-- paired migration's marker. Never CASCADE.
--
-- TIME. All its locks are taken at the start, in 5 s in total. That limit is for the locks only:
-- unlike the migration's, it is lifted after them, and the work that follows has no time limit.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5s';
DO $$
BEGIN
  IF current_setting('is_superuser') <> 'on' THEN
    RAISE EXCEPTION 'run as a superuser (postgres) -- refusing to proceed.';
  END IF;
  EXECUTE 'LOCK TABLE '
    || CASE WHEN to_regclass('public.aws_accounts') IS NULL THEN '' ELSE 'public.aws_accounts, ' END
    || 'public.account_security_findings, public.aws_resources, public.compliance_check_evaluations,
        public.compliance_scans, public.cost_analysis_runs, public.cost_anomaly_credit_evidence, public.cost_anomaly_days,
        public.cost_anomaly_runs, public.cost_finding_detections, public.cost_recommendations,
        public.framework_evaluation_reconciliations, public.framework_evaluation_runs, public.observability_collection_scopes,
        public.organization_security_hub_state, public.resource_discovery_jobs,
        public.resource_health_evaluation_runs, public.resource_telemetry_observations,
        public.risk_score_history, public.security_hub_findings, public.soc2_control_evaluations,
        public.soc2_evidence_observations IN ACCESS EXCLUSIVE MODE';
END $$;
SET LOCAL statement_timeout = 0;

DO $$
DECLARE
  marker CONSTANT TEXT := '[202701031200_add_aws_account_scope]';
  policed CONSTANT TEXT[] := ARRAY[
    'account_security_findings', 'aws_resources', 'compliance_scans', 'cost_analysis_runs',
    'cost_anomaly_credit_evidence', 'cost_anomaly_days', 'cost_anomaly_runs', 'cost_finding_detections',
    'cost_recommendations', 'framework_evaluation_runs', 'observability_collection_scopes',
    'organization_security_hub_state', 'resource_discovery_jobs', 'resource_health_evaluation_runs',
    'resource_telemetry_observations', 'risk_score_history', 'security_hub_findings',
    'soc2_control_evaluations', 'soc2_evidence_observations'];
  followers CONSTANT TEXT[] := ARRAY['compliance_check_evaluations', 'framework_evaluation_reconciliations'];
  added CONSTANT TEXT[] := ARRAY[
    'account_security_findings', 'aws_resources', 'compliance_scans', 'cost_analysis_runs',
    'cost_finding_detections', 'cost_recommendations', 'framework_evaluation_runs',
    'organization_security_hub_state', 'resource_health_evaluation_runs', 'risk_score_history',
    'security_hub_findings', 'soc2_control_evaluations', 'soc2_evidence_observations'];
  t text;
  n bigint;
BEGIN
  IF to_regclass('public.aws_accounts') IS NOT NULL THEN
    SELECT count(*) INTO n FROM (SELECT 1 FROM public.aws_accounts WHERE status = 'active' GROUP BY org_id HAVING count(*) > 1) w;
    IF n > 0 THEN RAISE EXCEPTION '% workspace(s) have more than one active AWS connection -- refusing to proceed.', n; END IF;
  END IF;
  FOREACH t IN ARRAY added LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = ('public.' || t)::regclass AND a.attname = 'aws_account_ref' AND NOT a.attisdropped
                    AND starts_with(COALESCE(col_description(a.attrelid, a.attnum), ''), marker)) THEN
      RAISE EXCEPTION '%.aws_account_ref is missing or was not added by the paired migration -- refusing to proceed.', t;
    END IF;
    EXECUTE format('SELECT count(*) FROM (SELECT 1 FROM public.%I WHERE aws_account_ref IS NOT NULL GROUP BY organization_id HAVING count(DISTINCT aws_account_ref) > 1) w', t) INTO n;
    IF n > 0 THEN RAISE EXCEPTION '% holds rows of more than one AWS account for % workspace(s) -- refusing to proceed.', t, n; END IF;
  END LOOP;
  FOREACH t IN ARRAY policed LOOP
    IF (SELECT count(*) FROM pg_policy p WHERE p.polrelid = ('public.' || t)::regclass
         AND p.polname IN (t || '_aws_account_scope', t || '_aws_account_scope_insert')
         AND starts_with(COALESCE(obj_description(p.oid, 'pg_policy'), ''), marker)) <> 2 THEN
      RAISE EXCEPTION '% does not have the paired migration''s two policies -- refusing to proceed.', t;
    END IF;
  END LOOP;

  FOREACH t IN ARRAY followers || ARRAY['risk_score_history'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_policy p WHERE p.polrelid = ('public.' || t)::regclass
         AND p.polname = CASE t WHEN 'risk_score_history' THEN 'risk_score_history_tenant' ELSE t || '_aws_account_scope' END
         AND starts_with(COALESCE(obj_description(p.oid, 'pg_policy'), ''), marker)) THEN
      RAISE EXCEPTION '% does not have the paired migration''s policy -- refusing to proceed.', t;
    END IF;
  END LOOP;

  FOREACH t IN ARRAY followers LOOP
    EXECUTE format('DROP POLICY %I ON public.%I', t || '_aws_account_scope', t);
  END LOOP;
  -- As it was: no row level security.
  DROP POLICY risk_score_history_tenant ON public.risk_score_history;
  ALTER TABLE public.risk_score_history NO FORCE ROW LEVEL SECURITY;
  ALTER TABLE public.risk_score_history DISABLE ROW LEVEL SECURITY;
  FOREACH t IN ARRAY policed LOOP
    EXECUTE format('DROP POLICY %I ON public.%I', t || '_aws_account_scope', t);
    EXECUTE format('DROP POLICY %I ON public.%I', t || '_aws_account_scope_insert', t);
  END LOOP;
  -- Dropping the column drops its CHECK, its default and the account key built on it.
  FOREACH t IN ARRAY added LOOP
    EXECUTE format('ALTER TABLE public.%I DROP COLUMN aws_account_ref', t);
  END LOOP;
  ALTER TABLE public.resource_discovery_jobs ALTER COLUMN aws_account_id DROP DEFAULT;
  DROP FUNCTION public.current_aws_account_ref(), public.current_aws_account_scope(), public.aws_account_scope_is_sole(), public.aws_account_ref(text);
  -- A later apply makes a new key and fills every reference again.
  DROP TABLE public.aws_account_ref_key;
END $$;

DELETE FROM schema_migrations WHERE migration_name = '202701031200_add_aws_account_scope.sql';
