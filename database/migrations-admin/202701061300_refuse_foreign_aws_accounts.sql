-- Migration: the six tables that hold an AWS account ID refuse another workspace's (M8 V1-B, V1B-1)
--
-- 202701031200 (V1-A) stamps thirteen tables with a reference that exists only for an account the
-- workspace has a connection to. Six older tables hold the twelve digits themselves:
--   resource_discovery_jobs, cost_anomaly_runs, cost_anomaly_days, cost_anomaly_credit_evidence,
--   observability_collection_scopes, resource_telemetry_observations
-- and their policies compared them only with the account the session chose, never with the
-- workspace's connections. Two ways to store another workspace's account were left:
--   1. choose it: app.current_aws_account_id was believed whatever it named;
--   2. choose nothing in a workspace with no active connection: the scope is then NULL, and
--      V1-A's policies accept a row with any account.
--
--   + current_aws_account_scope()    closes 1. V1-A's body, and: a chosen account that the tagged
--                                    workspace has no connection to, of any status, gives NULL.
--                                    The policies then show no row and accept none, as they
--                                    already did on the thirteen tables. NULL and not an error,
--                                    so that nothing changes there.
--   + aws_account_is_of_workspace(account)
--                                    whether the tagged workspace has a connection to it, of any
--                                    status. True for no account (not attributed).
--   + <table>_aws_account_owned      closes 2. One RESTRICTIVE policy on each of the six: a row
--                                    written, by INSERT or UPDATE, names an account of the
--                                    workspace or none. Reads and deletes are not narrowed.
--
-- ANY STATUS: work that finishes after its connection ended still records its own account.
-- The application never deletes a connection, it retires it.
--
-- Stored rows are neither read nor changed. What does change for one: a row that already names
-- an account the workspace has no connection to can be read and deleted, but not updated.
-- README.md has a read-only count of them.
--
-- NEEDS 202701031200. REFUSES (nothing applied) when not run as a superuser, when one of the six
-- tables is missing or lacks V1-A's two policies, when current_aws_account_scope() is neither
-- V1-A's nor this file's, or when an object named here exists without this file's marker.
-- Checks itself before commit.
-- V1-A's file, run again after this one, puts its own function back: run this one again then. The
-- six tables stay closed in between, by the policies.
--
-- LOCKS. The six tables, in one ordered LOCK TABLE at the start, held until commit: a policy needs
-- ACCESS EXCLUSIVE. lock_timeout AND statement_timeout are 5 s for every statement. No row is
-- read, so the time does not grow with the data. A timeout applies nothing; run it again.
--
-- Safe in either order with the release, and with an earlier one: no release writes an account of
-- another workspace on purpose. Safe to run again.
--
-- ADMINISTRATIVE MIGRATION (database/migrations-admin/README.md): applied by hand as postgres, in
-- one transaction. Where aws_accounts is absent, as in CI's bootstrap, there is nothing to compare
-- with: both functions then answer as V1-A did. Written for PostgreSQL 14 and later.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5s';

DO $$
DECLARE
  v1a    CONSTANT TEXT := '[202701031200_add_aws_account_scope]';
  marker CONSTANT TEXT := '[202701061300_refuse_foreign_aws_accounts]';
  t text;
  n bigint;
BEGIN
  IF current_setting('is_superuser') <> 'on' THEN
    RAISE EXCEPTION 'run as a superuser (postgres) -- refusing to proceed.';
  END IF;
  LOCK TABLE public.cost_anomaly_credit_evidence, public.cost_anomaly_days, public.cost_anomaly_runs,
    public.observability_collection_scopes, public.resource_discovery_jobs, public.resource_telemetry_observations
    IN ACCESS EXCLUSIVE MODE;

  -- The bodies, by checksum: V1-A's, or this file's when it runs again.
  IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE oid = to_regprocedure('public.current_aws_account_scope()')
                  AND md5(prosrc) IN ('2d7e4b1ab59d7eae0be9a1afde548840', 'e13d6d0f2e7f5656bf920d8bc1de12aa')) THEN
    RAISE EXCEPTION 'current_aws_account_scope() is missing or is not the one 202701031200 made -- refusing to proceed.';
  END IF;
  IF to_regprocedure('public.aws_account_is_of_workspace(varchar)') IS NOT NULL
     AND NOT starts_with(COALESCE(obj_description(to_regprocedure('public.aws_account_is_of_workspace(varchar)'), 'pg_proc'), ''), marker) THEN
    RAISE EXCEPTION 'aws_account_is_of_workspace() exists and was not added by this migration -- refusing to proceed.';
  END IF;
  FOREACH t IN ARRAY ARRAY[
    'cost_anomaly_credit_evidence', 'cost_anomaly_days', 'cost_anomaly_runs',
    'observability_collection_scopes', 'resource_discovery_jobs', 'resource_telemetry_observations'] LOOP
    SELECT count(*) INTO n FROM pg_policy p
     WHERE p.polrelid = ('public.' || t)::regclass AND p.polname IN (t || '_aws_account_scope', t || '_aws_account_scope_insert')
       AND starts_with(COALESCE(obj_description(p.oid, 'pg_policy'), ''), v1a);
    IF n <> 2 THEN
      RAISE EXCEPTION '% does not have the two policies of 202701031200 -- refusing to proceed.', t;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_policy p WHERE p.polrelid = ('public.' || t)::regclass AND p.polname = t || '_aws_account_owned'
                AND NOT starts_with(COALESCE(obj_description(p.oid, 'pg_policy'), ''), marker)) THEN
      RAISE EXCEPTION '%_aws_account_owned exists and was not added by this migration -- refusing to proceed.', t;
    END IF;
  END LOOP;
END $$;

-- SECURITY DEFINER, as V1-A's: the rule must not depend on what the calling role may read of
-- aws_accounts. OR REPLACE keeps the owner and the grants.
CREATE OR REPLACE FUNCTION public.current_aws_account_scope() RETURNS varchar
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
    -- V1B-1: only an account the tagged workspace has a connection to, of any status. NULL
    -- otherwise: the policies then show no row and accept none.
    IF org ~* '^[0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12}$' AND to_regclass('public.aws_accounts') IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM public.aws_accounts a WHERE a.org_id = org::uuid AND a.account_id = chosen) THEN
      RETURN NULL;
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
END $$;
COMMENT ON FUNCTION public.current_aws_account_scope() IS
  '[202701061300_refuse_foreign_aws_accounts] The AWS account this session works in: app.current_aws_account_id when the workspace has a connection to it, else (none chosen) the workspace''s only active account, else an error (DC409); NULL with none.';

CREATE OR REPLACE FUNCTION public.aws_account_is_of_workspace(account varchar) RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  org text := NULLIF(current_setting('app.current_organization_id', true), '');
BEGIN
  IF account IS NULL OR to_regclass('public.aws_accounts') IS NULL THEN
    RETURN true;
  END IF;
  -- No workspace, no account of it.
  IF org IS NULL OR org !~* '^[0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12}$' THEN
    RETURN false;
  END IF;
  RETURN EXISTS (SELECT 1 FROM public.aws_accounts a WHERE a.org_id = org::uuid AND a.account_id = account);
END $$;
REVOKE ALL ON FUNCTION public.aws_account_is_of_workspace(varchar) FROM PUBLIC, devcontrol;
GRANT EXECUTE ON FUNCTION public.aws_account_is_of_workspace(varchar) TO devcontrol;
COMMENT ON FUNCTION public.aws_account_is_of_workspace(varchar) IS
  '[202701061300_refuse_foreign_aws_accounts] Whether the tagged workspace has a connection, of any status, to this AWS account; true for no account.';

DO $$
DECLARE
  marker CONSTANT TEXT := '[202701061300_refuse_foreign_aws_accounts]';
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'cost_anomaly_credit_evidence', 'cost_anomaly_days', 'cost_anomaly_runs',
    'observability_collection_scopes', 'resource_discovery_jobs', 'resource_telemetry_observations'] LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', t || '_aws_account_owned', t);
    EXECUTE format('CREATE POLICY %I ON public.%I AS RESTRICTIVE FOR ALL USING (true) WITH CHECK (public.aws_account_is_of_workspace(aws_account_id))', t || '_aws_account_owned', t);
    EXECUTE format('COMMENT ON POLICY %I ON public.%I IS %L', t || '_aws_account_owned', t, marker || ' A row written names an AWS account of its workspace, or none.');
  END LOOP;

  -- Self-check before commit.
  IF (SELECT md5(prosrc) FROM pg_proc WHERE oid = 'public.current_aws_account_scope()'::regprocedure) <> 'e13d6d0f2e7f5656bf920d8bc1de12aa'
     OR (SELECT count(*) FROM pg_proc WHERE oid IN ('public.current_aws_account_scope()'::regprocedure, 'public.aws_account_is_of_workspace(varchar)'::regprocedure)
          AND prosecdef AND provolatile = 's' AND proconfig = ARRAY['search_path=pg_catalog, pg_temp']
          AND starts_with(COALESCE(obj_description(oid, 'pg_proc'), ''), marker)
          AND has_function_privilege('devcontrol', oid, 'EXECUTE')
          AND NOT EXISTS (SELECT 1 FROM aclexplode(COALESCE(proacl, acldefault('f', proowner))) g WHERE g.grantee = 0)) <> 2 THEN
    RAISE EXCEPTION 'self-check: the two functions are not as written here -- refusing to commit.';
  END IF;
  FOREACH t IN ARRAY ARRAY[
    'cost_anomaly_credit_evidence', 'cost_anomaly_days', 'cost_anomaly_runs',
    'observability_collection_scopes', 'resource_discovery_jobs', 'resource_telemetry_observations'] LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_policy p JOIN pg_class c ON c.oid = p.polrelid
       WHERE c.oid = ('public.' || t)::regclass AND c.relrowsecurity AND p.polname = t || '_aws_account_owned'
         AND NOT p.polpermissive AND p.polcmd = '*' AND p.polroles = '{0}'::oid[]
         AND pg_get_expr(p.polwithcheck, p.polrelid) LIKE '%aws_account_is_of_workspace(aws_account_id)%') THEN
      RAISE EXCEPTION 'self-check: % does not refuse an account of another workspace -- refusing to commit.', t;
    END IF;
  END LOOP;
END $$;
