-- Rollback: the six tables that hold an AWS account ID refuse another workspace's (M8 V1-B, V1B-1)
-- Paired with: 202701061300_refuse_foreign_aws_accounts.sql
--
-- Manual only. database/migrate.js never runs a file whose name contains "rollback". Run it as
-- postgres, in ONE transaction, stopping at the first error:
--
--   psql -v ON_ERROR_STOP=1 --single-transaction -d <database> \
--     -f 202701061300_refuse_foreign_aws_accounts_rollback.sql
--
-- Drops the six policies and aws_account_is_of_workspace(), and puts back V1-A's own
-- current_aws_account_scope(), body and comment, as 202701031200 wrote them. NO DATA LOSS: no row
-- is read or changed. Afterwards the database again accepts another workspace's account on these
-- six tables, and only the application checks it.
--
-- Before or after the code is rolled back, and before or after 202701031200's own rollback: with
-- V1-A gone there is no function to put back. REFUSES, with nothing changed, when something of
-- these names lacks the paired migration's marker; V1-A's own function, put back by running V1-A's
-- file again, is left as it is. Never CASCADE. Locks and limits as the migration.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5s';

DO $rollback$
DECLARE
  marker CONSTANT TEXT := '[202701061300_refuse_foreign_aws_accounts]';
  scope CONSTANT regprocedure := to_regprocedure('public.current_aws_account_scope()');
  owned CONSTANT regprocedure := to_regprocedure('public.aws_account_is_of_workspace(varchar)');
  t text;
BEGIN
  IF current_setting('is_superuser') <> 'on' THEN
    RAISE EXCEPTION 'run as a superuser (postgres) -- refusing to proceed.';
  END IF;
  LOCK TABLE public.cost_anomaly_credit_evidence, public.cost_anomaly_days, public.cost_anomaly_runs,
    public.observability_collection_scopes, public.resource_discovery_jobs, public.resource_telemetry_observations
    IN ACCESS EXCLUSIVE MODE;

  IF scope IS NOT NULL AND (SELECT md5(prosrc) FROM pg_proc WHERE oid = scope) NOT IN ('2d7e4b1ab59d7eae0be9a1afde548840', 'e13d6d0f2e7f5656bf920d8bc1de12aa') THEN
    RAISE EXCEPTION 'current_aws_account_scope() is neither the paired migration''s nor 202701031200''s -- refusing to replace it.';
  END IF;
  IF owned IS NOT NULL AND NOT starts_with(COALESCE(obj_description(owned, 'pg_proc'), ''), marker) THEN
    RAISE EXCEPTION 'aws_account_is_of_workspace() was not added by the paired migration (no marker) -- refusing to drop it.';
  END IF;
  FOREACH t IN ARRAY ARRAY[
    'cost_anomaly_credit_evidence', 'cost_anomaly_days', 'cost_anomaly_runs',
    'observability_collection_scopes', 'resource_discovery_jobs', 'resource_telemetry_observations'] LOOP
    IF EXISTS (SELECT 1 FROM pg_policy p WHERE p.polrelid = ('public.' || t)::regclass AND p.polname = t || '_aws_account_owned'
                AND NOT starts_with(COALESCE(obj_description(p.oid, 'pg_policy'), ''), marker)) THEN
      RAISE EXCEPTION '%_aws_account_owned was not added by the paired migration (no marker) -- refusing to drop it.', t;
    END IF;
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', t || '_aws_account_owned', t);
  END LOOP;
  DROP FUNCTION IF EXISTS public.aws_account_is_of_workspace(varchar);

  IF scope IS NOT NULL THEN
    -- As in 202701031200_add_aws_account_scope.sql, to the letter (a test compares them).
    EXECUTE $v1a$CREATE OR REPLACE FUNCTION public.current_aws_account_scope() RETURNS varchar
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  chosen text := NULLIF(current_setting('app.current_aws_account_id', true), '');
  org    text := NULLIF(current_setting('app.current_organization_id', true), '');
  n      bigint;
  sole   text;
BEGIN
  IF chosen IS NOT NULL THEN
    IF chosen !~ '^[0-9]{12}$' THEN
      RAISE EXCEPTION 'app.current_aws_account_id is not a 12-digit AWS account' USING ERRCODE = '22023';
    END IF;
    RETURN chosen;
  END IF;
  IF org IS NULL OR org !~* '^[0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12}$' OR to_regclass('public.aws_accounts') IS NULL THEN
    RETURN NULL;
  END IF;
  SELECT count(*), min(a.account_id) INTO n, sole FROM public.aws_accounts a WHERE a.org_id = org::uuid AND a.status = 'active';
  IF n > 1 THEN
    RAISE EXCEPTION 'AWS_ACCOUNT_SCOPE_REQUIRED: the workspace has % active AWS accounts and none was chosen', n
      USING ERRCODE = 'DC409', HINT = 'Set app.current_aws_account_id.';
  END IF;
  RETURN CASE WHEN sole ~ '^[0-9]{12}$' THEN sole END;
END $$;$v1a$;
    COMMENT ON FUNCTION public.current_aws_account_scope() IS
      '[202701031200_add_aws_account_scope] The AWS account this session works in: app.current_aws_account_id, else the workspace''s only active account, else an error (DC409); NULL with none.';
  END IF;
  DELETE FROM public.schema_migrations WHERE migration_name = '202701061300_refuse_foreign_aws_accounts.sql';
  RAISE NOTICE 'Rolled back 202701061300_refuse_foreign_aws_accounts.sql';
END $rollback$;
