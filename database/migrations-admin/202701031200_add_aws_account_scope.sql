-- Migration: the AWS account on every AWS-derived row, enforced by the database (M8 V1-A)
--
-- A workspace will be able to connect more than one AWS account. Rows discovered in one
-- account must never be read, counted, changed or ended as another's. Instead of a filter
-- in every query, the database applies it, as it already does for the workspace:
--
--   app.current_aws_account_id     a second session setting beside
--                                  app.current_organization_id: the 12-digit account.
--   current_aws_account_scope()    the setting, when set; otherwise the workspace's only
--                                  active account; with two or more active accounts an ERROR
--                                  (SQLSTATE DC409), never a guess; NULL with none.
--   aws_account_scope_is_sole()    whether the workspace has at most one connection, of any
--                                  status, and the setting (if any) is that one: only then
--                                  are rows with no account shown. False with no workspace.
--
--   + aws_account_id VARCHAR(12)   on thirteen tables (resource_discovery_jobs has it already),
--                                  nullable, twelve digits, DEFAULT current_aws_account_scope()
--                                  on all fourteen. NULL means "not attributed", never "current".
--   + <table>_aws_account_scope, <table>_aws_account_scope_insert: RESTRICTIVE policies on the
--     eighteen tables with row level security. They only ever narrow what the workspace
--     policies allow. An INSERT must carry the account in scope.
--   + nine unique indexes with the account in the key, BESIDE today's keys. Today's keys stay
--     until second connections open (V1-D); COALESCE(aws_account_id, '') so that two rows with
--     no account still collide, as they do today.
--   risk_score_history has no row level security: its statements filter by account themselves.
--
-- With one connection nothing changes: no code sets the setting for it, the scope is that
-- account, and its rows and any unattributed rows are read, counted and changed as before. The
-- release running when this is applied keeps working: its INSERTs take the default, and its
-- ON CONFLICT targets are still there.
--
-- BACKFILL (V-7). Existing rows get the workspace's account only where the workspace has exactly
-- ONE aws_accounts row, active, whose role ARN names the same account, and NOTHING stored for the
-- workspace names another account or another connection (jobs, regions, leases, observations,
-- anomalies, kept decisions, resource and evidence ARNs, connect and check audit events, risk
-- snapshots, remediation runs). Every other row stays unattributed. Run
-- scripts/sql/m8_v1a_account_readiness_check.sql on production first.
--
-- LOCKS. All of them at the start, in one ordered LOCK TABLE, with lock_timeout AND
-- statement_timeout at 5 s: lock_timeout alone is per table. A timeout applies nothing; retry at
-- most twice. Then the work, under ACCESS EXCLUSIVE until commit: about 0.15 s at production's
-- size, 4.5 s at 100 times that (measured; database/prototypes/m8-v1a-account-scope).
--
-- Safe to run again: every statement is IF NOT EXISTS, OR REPLACE or drop-and-create.
-- REFUSES (nothing applied) when not run as a superuser, when a table is missing, when an active
-- connection's account ID and role ARN disagree, or when one of the thirteen tables has an
-- aws_account_id this file did not add. Checks itself before commit.
--
-- ADMINISTRATIVE MIGRATION (database/migrations-admin/README.md): applied by hand as postgres
-- BEFORE the code that uses it is merged. aws_accounts is defined outside the canonical
-- migrations: where it is absent, as in CI's bootstrap, the scope is NULL and nothing is filled.
-- Written for PostgreSQL 14 and later.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5s';
DO $$
BEGIN
  IF current_setting('is_superuser') <> 'on' THEN
    RAISE EXCEPTION 'run as a superuser (postgres) -- refusing to proceed.';
  END IF;
  -- A missing table fails here, before anything is changed.
  EXECUTE 'LOCK TABLE '
    || CASE WHEN to_regclass('public.aws_accounts') IS NULL THEN '' ELSE 'public.aws_accounts, ' END
    || 'public.account_security_findings, public.aws_resources, public.compliance_scans,
        public.cost_analysis_runs, public.cost_anomaly_credit_evidence, public.cost_anomaly_days,
        public.cost_anomaly_runs, public.cost_finding_detections, public.cost_recommendations,
        public.framework_evaluation_runs, public.observability_collection_scopes,
        public.organization_security_hub_state, public.resource_discovery_jobs,
        public.resource_health_evaluation_runs, public.resource_telemetry_observations,
        public.risk_score_history, public.security_hub_findings, public.soc2_control_evaluations,
        public.soc2_evidence_observations IN ACCESS EXCLUSIVE MODE';
END $$;
SET LOCAL statement_timeout = 0;

DO $$
DECLARE
  marker CONSTANT TEXT := '[202701031200_add_aws_account_scope]';
  t text;
  n bigint;
BEGIN
  IF to_regclass('public.aws_accounts') IS NOT NULL THEN
    SELECT count(*) INTO n FROM public.aws_accounts
     WHERE status = 'active' AND account_id ~ '^[0-9]{12}$'
       AND COALESCE(substring(role_arn from '^arn:[^:]*:iam::([0-9]{12}):'), '') <> account_id;
    IF n > 0 THEN
      RAISE EXCEPTION '% active connection(s) have a role ARN of another account than their account ID -- refusing to proceed.', n;
    END IF;
  END IF;
  FOREACH t IN ARRAY ARRAY[
    'account_security_findings', 'aws_resources', 'compliance_scans', 'cost_analysis_runs',
    'cost_finding_detections', 'cost_recommendations', 'framework_evaluation_runs',
    'organization_security_hub_state', 'resource_health_evaluation_runs', 'risk_score_history',
    'security_hub_findings', 'soc2_control_evaluations', 'soc2_evidence_observations'] LOOP
    IF EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = ('public.' || t)::regclass AND a.attname = 'aws_account_id' AND NOT a.attisdropped
                AND NOT starts_with(COALESCE(col_description(a.attrelid, a.attnum), ''), marker)) THEN
      RAISE EXCEPTION '%.aws_account_id exists and was not added by this migration -- refusing to proceed.', t;
    END IF;
  END LOOP;
END $$;

-- ---------------------------------------------------------------------------
-- The scope
-- ---------------------------------------------------------------------------
-- SECURITY DEFINER: the rule must not depend on what the calling role may read of aws_accounts.
-- Each reads only the tagged workspace's connections.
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

CREATE OR REPLACE FUNCTION public.aws_account_scope_is_sole() RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  chosen text := NULLIF(current_setting('app.current_aws_account_id', true), '');
  org    text := NULLIF(current_setting('app.current_organization_id', true), '');
BEGIN
  -- No workspace, no answer: a table with no row level security of its own (risk_score_history)
  -- relies on this too.
  IF org IS NULL OR org !~* '^[0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12}$' THEN
    RETURN false;
  END IF;
  IF to_regclass('public.aws_accounts') IS NULL THEN
    RETURN chosen IS NULL;
  END IF;
  RETURN (SELECT count(*) <= 1 AND COALESCE(bool_and(chosen IS NULL OR a.account_id = chosen), chosen IS NULL)
            FROM public.aws_accounts a WHERE a.org_id = org::uuid);
END $$;
REVOKE ALL ON FUNCTION public.current_aws_account_scope(), public.aws_account_scope_is_sole() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.current_aws_account_scope(), public.aws_account_scope_is_sole() TO devcontrol;
COMMENT ON FUNCTION public.current_aws_account_scope() IS
  '[202701031200_add_aws_account_scope] The AWS account this session works in: app.current_aws_account_id, else the workspace''s only active account, else an error (DC409); NULL with none.';
COMMENT ON FUNCTION public.aws_account_scope_is_sole() IS
  '[202701031200_add_aws_account_scope] Whether the workspace has at most one connection and the session works in it: rows with no account are shown only then.';

-- ---------------------------------------------------------------------------
-- Columns, defaults, policies
-- ---------------------------------------------------------------------------
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'account_security_findings', 'aws_resources', 'compliance_scans', 'cost_analysis_runs',
    'cost_finding_detections', 'cost_recommendations', 'framework_evaluation_runs',
    'organization_security_hub_state', 'resource_discovery_jobs', 'resource_health_evaluation_runs',
    'risk_score_history', 'security_hub_findings', 'soc2_control_evaluations', 'soc2_evidence_observations'] LOOP
    IF t <> 'resource_discovery_jobs' THEN
      EXECUTE format('ALTER TABLE public.%I ADD COLUMN IF NOT EXISTS aws_account_id VARCHAR(12) CONSTRAINT %I CHECK (aws_account_id ~ ''^[0-9]{12}$'')',
        t, t || '_aws_account_scope_digits');
      EXECUTE format('COMMENT ON COLUMN public.%I.aws_account_id IS %L', t,
        '[202701031200_add_aws_account_scope] The AWS account this row is about; NULL: not attributed. Never sent to customers.');
    END IF;
    EXECUTE format('ALTER TABLE public.%I ALTER COLUMN aws_account_id SET DEFAULT public.current_aws_account_scope()', t);
  END LOOP;

  FOREACH t IN ARRAY ARRAY[
    'account_security_findings', 'aws_resources', 'compliance_scans', 'cost_analysis_runs',
    'cost_anomaly_credit_evidence', 'cost_anomaly_days', 'cost_anomaly_runs', 'cost_finding_detections',
    'cost_recommendations', 'framework_evaluation_runs', 'observability_collection_scopes',
    'organization_security_hub_state', 'resource_discovery_jobs', 'resource_health_evaluation_runs',
    'resource_telemetry_observations', 'security_hub_findings', 'soc2_control_evaluations',
    'soc2_evidence_observations'] LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', t || '_aws_account_scope', t);
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', t || '_aws_account_scope_insert', t);
    -- Each function in a scalar subquery: evaluated once per statement, not once per row.
    EXECUTE format($p$CREATE POLICY %I ON public.%I AS RESTRICTIVE FOR ALL USING (
        aws_account_id = (SELECT public.current_aws_account_scope())
        OR ((aws_account_id IS NULL OR (SELECT public.current_aws_account_scope()) IS NULL)
            AND (SELECT public.aws_account_scope_is_sole())))$p$, t || '_aws_account_scope', t);
    EXECUTE format($p$CREATE POLICY %I ON public.%I AS RESTRICTIVE FOR INSERT WITH CHECK (
        aws_account_id = (SELECT public.current_aws_account_scope())
        OR ((SELECT public.current_aws_account_scope()) IS NULL AND (SELECT public.aws_account_scope_is_sole())))$p$,
      t || '_aws_account_scope_insert', t);
    EXECUTE format('COMMENT ON POLICY %I ON public.%I IS %L', t || '_aws_account_scope', t, '[202701031200_add_aws_account_scope] Only rows of the AWS account in scope.');
    EXECUTE format('COMMENT ON POLICY %I ON public.%I IS %L', t || '_aws_account_scope_insert', t, '[202701031200_add_aws_account_scope] A new row carries the AWS account in scope.');
  END LOOP;
END $$;

-- ---------------------------------------------------------------------------
-- Keys with the account, beside today's keys
-- ---------------------------------------------------------------------------
CREATE UNIQUE INDEX IF NOT EXISTS aws_resources_account_arn_uidx
  ON public.aws_resources (organization_id, COALESCE(aws_account_id, ''), resource_arn);
CREATE UNIQUE INDEX IF NOT EXISTS cost_recommendations_account_active_uidx
  ON public.cost_recommendations (organization_id, COALESCE(aws_account_id, ''), resource_id, issue) WHERE status = 'ACTIVE';
CREATE UNIQUE INDEX IF NOT EXISTS cost_finding_detections_account_uidx
  ON public.cost_finding_detections (organization_id, COALESCE(aws_account_id, ''), resource_id, issue);
CREATE UNIQUE INDEX IF NOT EXISTS account_security_findings_account_uidx
  ON public.account_security_findings (organization_id, COALESCE(aws_account_id, ''), finding_key);
CREATE UNIQUE INDEX IF NOT EXISTS security_hub_findings_account_uidx
  ON public.security_hub_findings (organization_id, COALESCE(aws_account_id, ''), finding_id);
CREATE UNIQUE INDEX IF NOT EXISTS organization_security_hub_state_account_uidx
  ON public.organization_security_hub_state (organization_id, COALESCE(aws_account_id, ''));
CREATE UNIQUE INDEX IF NOT EXISTS soc2_evidence_observations_account_uidx
  ON public.soc2_evidence_observations (organization_id, COALESCE(aws_account_id, ''), criterion_id, resource_type, COALESCE(resource_arn, ''));
CREATE UNIQUE INDEX IF NOT EXISTS soc2_control_evaluations_account_uidx
  ON public.soc2_control_evaluations (organization_id, COALESCE(aws_account_id, ''), criterion_id);
CREATE UNIQUE INDEX IF NOT EXISTS risk_score_history_account_uidx
  ON public.risk_score_history (organization_id, COALESCE(aws_account_id, ''), snapshot_date);
COMMENT ON INDEX public.aws_resources_account_arn_uidx IS '[202701031200_add_aws_account_scope] One row per AWS account; replaces the key without the account in V1-D.';
COMMENT ON INDEX public.cost_recommendations_account_active_uidx IS '[202701031200_add_aws_account_scope] One row per AWS account; replaces the key without the account in V1-D.';
COMMENT ON INDEX public.cost_finding_detections_account_uidx IS '[202701031200_add_aws_account_scope] One row per AWS account; replaces the key without the account in V1-D.';
COMMENT ON INDEX public.account_security_findings_account_uidx IS '[202701031200_add_aws_account_scope] One row per AWS account; replaces the key without the account in V1-D.';
COMMENT ON INDEX public.security_hub_findings_account_uidx IS '[202701031200_add_aws_account_scope] One row per AWS account; replaces the key without the account in V1-D.';
COMMENT ON INDEX public.organization_security_hub_state_account_uidx IS '[202701031200_add_aws_account_scope] One row per AWS account; replaces the key without the account in V1-D.';
COMMENT ON INDEX public.soc2_evidence_observations_account_uidx IS '[202701031200_add_aws_account_scope] One row per AWS account; replaces the key without the account in V1-D.';
COMMENT ON INDEX public.soc2_control_evaluations_account_uidx IS '[202701031200_add_aws_account_scope] One row per AWS account; replaces the key without the account in V1-D.';
COMMENT ON INDEX public.risk_score_history_account_uidx IS '[202701031200_add_aws_account_scope] One row per AWS account; replaces the key without the account in V1-D.';

-- ---------------------------------------------------------------------------
-- Backfill (V-7)
-- ---------------------------------------------------------------------------
CREATE TEMP TABLE v1a_sole_accounts (org_id uuid PRIMARY KEY, account_id varchar(12) NOT NULL, connection_id uuid NOT NULL) ON COMMIT DROP;
DO $$
DECLARE
  t text;
  n bigint;
BEGIN
  IF to_regclass('public.aws_accounts') IS NULL THEN
    RAISE NOTICE 'aws_accounts does not exist; backfill skipped.';
    RETURN;
  END IF;
  INSERT INTO v1a_sole_accounts
  SELECT org_id, min(account_id), min(id::text)::uuid FROM public.aws_accounts WHERE org_id IS NOT NULL GROUP BY org_id
  HAVING count(*) = 1 AND bool_and(status = 'active') AND bool_and(account_id ~ '^[0-9]{12}$')
     AND bool_and(COALESCE(substring(role_arn from '^arn:[^:]*:iam::([0-9]{12}):'), '') = account_id);
  DELETE FROM v1a_sole_accounts s WHERE EXISTS (
    SELECT 1 FROM (
      SELECT organization_id o, aws_account_id::text a FROM public.resource_discovery_jobs WHERE aws_account_id IS NOT NULL
      UNION ALL SELECT organization_id, aws_account_id FROM public.aws_account_regions
      UNION ALL SELECT organization_id, aws_account_id FROM public.aws_scan_leases
      UNION ALL SELECT organization_id, aws_account_id FROM public.resource_telemetry_observations
      UNION ALL SELECT organization_id, aws_account_id FROM public.observability_collection_scopes
      UNION ALL SELECT organization_id, aws_account_id FROM public.cost_anomaly_runs
      UNION ALL SELECT organization_id, aws_account_id FROM public.cost_anomaly_days
      UNION ALL SELECT organization_id, aws_account_id FROM public.cost_anomaly_credit_evidence
      UNION ALL SELECT organization_id, aws_account_id FROM public.aws_preserved_customer_decisions
      UNION ALL SELECT organization_id, substring(resource_arn from '^arn:[^:]*:[^:]*:[^:]*:([0-9]{12}):') FROM public.aws_resources
      UNION ALL SELECT organization_id, substring(resource_arn from '^arn:[^:]*:[^:]*:[^:]*:([0-9]{12}):') FROM public.soc2_evidence_observations
      UNION ALL SELECT organization_id, metadata->>'awsAccountId' FROM public.audit_logs WHERE action LIKE 'aws\_account.%'
    ) seen WHERE seen.o = s.org_id AND seen.a IS NOT NULL AND seen.a <> s.account_id)
   OR EXISTS (SELECT 1 FROM public.risk_score_history r WHERE r.organization_id = s.org_id AND r.aws_connection_id <> s.connection_id)
   OR EXISTS (SELECT 1 FROM public.remediation_executions r WHERE r.organization_id = s.org_id AND r.aws_connection_id <> s.connection_id);
  SELECT count(*) INTO n FROM v1a_sole_accounts;
  RAISE NOTICE 'backfill: % workspace(s) with one connection and no trace of another account', n;
  -- The backfill is not a change to the resource: updated_at stays.
  ALTER TABLE public.aws_resources DISABLE TRIGGER update_aws_resources_updated_at;
  FOREACH t IN ARRAY ARRAY[
    'account_security_findings', 'aws_resources', 'compliance_scans', 'cost_analysis_runs',
    'cost_finding_detections', 'cost_recommendations', 'framework_evaluation_runs',
    'organization_security_hub_state', 'resource_discovery_jobs', 'resource_health_evaluation_runs',
    'risk_score_history', 'security_hub_findings', 'soc2_control_evaluations', 'soc2_evidence_observations'] LOOP
    EXECUTE format('UPDATE public.%I x SET aws_account_id = s.account_id FROM v1a_sole_accounts s WHERE x.organization_id = s.org_id AND x.aws_account_id IS NULL', t);
    GET DIAGNOSTICS n = ROW_COUNT;
    RAISE NOTICE 'backfill: %: % row(s) attributed', t, n;
  END LOOP;
  ALTER TABLE public.aws_resources ENABLE TRIGGER update_aws_resources_updated_at;
END $$;
-- Dropped here too, so the file can run twice in one transaction.
DROP TABLE v1a_sole_accounts;

-- ---------------------------------------------------------------------------
-- Self-check before commit
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  marker CONSTANT TEXT := '[202701031200_add_aws_account_scope]';
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'account_security_findings', 'aws_resources', 'compliance_scans', 'cost_analysis_runs',
    'cost_finding_detections', 'cost_recommendations', 'framework_evaluation_runs',
    'organization_security_hub_state', 'resource_discovery_jobs', 'resource_health_evaluation_runs',
    'risk_score_history', 'security_hub_findings', 'soc2_control_evaluations', 'soc2_evidence_observations'] LOOP
    IF (SELECT count(*) FROM pg_attribute a JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
         WHERE a.attrelid = ('public.' || t)::regclass AND a.attname = 'aws_account_id' AND NOT a.attnotnull
           AND format_type(a.atttypid, a.atttypmod) = 'character varying(12)'
           AND pg_get_expr(d.adbin, d.adrelid) LIKE '%current_aws_account_scope()%') <> 1 THEN
      RAISE EXCEPTION 'self-check: %.aws_account_id is not the nullable, defaulted column -- refusing to commit.', t;
    END IF;
    IF has_table_privilege('devcontrol', 'public.' || t, 'INSERT') AND NOT has_column_privilege('devcontrol', 'public.' || t, 'aws_account_id', 'INSERT') THEN
      RAISE EXCEPTION 'self-check: devcontrol cannot write %.aws_account_id -- refusing to commit.', t;
    END IF;
  END LOOP;
  FOREACH t IN ARRAY ARRAY[
    'account_security_findings', 'aws_resources', 'compliance_scans', 'cost_analysis_runs',
    'cost_anomaly_credit_evidence', 'cost_anomaly_days', 'cost_anomaly_runs', 'cost_finding_detections',
    'cost_recommendations', 'framework_evaluation_runs', 'observability_collection_scopes',
    'organization_security_hub_state', 'resource_discovery_jobs', 'resource_health_evaluation_runs',
    'resource_telemetry_observations', 'security_hub_findings', 'soc2_control_evaluations',
    'soc2_evidence_observations'] LOOP
    IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = ('public.' || t)::regclass) THEN
      RAISE EXCEPTION 'self-check: row level security is off on % -- refusing to commit.', t;
    END IF;
    IF (SELECT count(*) FROM pg_policy p WHERE p.polrelid = ('public.' || t)::regclass AND NOT p.polpermissive AND p.polroles = '{0}'::oid[]
         AND starts_with(COALESCE(obj_description(p.oid, 'pg_policy'), ''), marker)) <> 2 THEN
      RAISE EXCEPTION 'self-check: % does not have its two restrictive account policies -- refusing to commit.', t;
    END IF;
  END LOOP;
  IF (SELECT count(*) FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
       WHERE i.indisunique AND i.indisvalid AND starts_with(COALESCE(obj_description(c.oid, 'pg_class'), ''), marker)) <> 9 THEN
    RAISE EXCEPTION 'self-check: the 9 account keys are not all there -- refusing to commit.';
  END IF;
  IF NOT has_function_privilege('devcontrol', 'public.current_aws_account_scope()', 'EXECUTE')
     OR NOT has_function_privilege('devcontrol', 'public.aws_account_scope_is_sole()', 'EXECUTE') THEN
    RAISE EXCEPTION 'self-check: devcontrol cannot execute the scope functions -- refusing to commit.';
  END IF;
END $$;
