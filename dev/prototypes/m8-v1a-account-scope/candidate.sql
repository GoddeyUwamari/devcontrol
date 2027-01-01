-- Locks: every table this file changes, in one ordered statement. statement_timeout caps the
-- TOTAL wait (lock_timeout alone is per lock). Any timeout rolls everything back.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5s';
DO $$
BEGIN
  IF current_setting('is_superuser') <> 'on' THEN
    RAISE EXCEPTION 'run as a superuser (postgres) -- refusing to proceed.';
  END IF;
  EXECUTE 'LOCK TABLE '
    || CASE WHEN to_regclass('public.aws_accounts') IS NULL THEN '' ELSE 'public.aws_accounts, ' END
    || 'public.account_security_findings, public.aws_resources, public.compliance_scans, public.cost_analysis_runs,
        public.cost_anomaly_credit_evidence, public.cost_anomaly_days, public.cost_anomaly_runs,
        public.cost_finding_detections, public.cost_recommendations, public.framework_evaluation_runs,
        public.observability_collection_scopes, public.organization_security_hub_state,
        public.resource_discovery_jobs, public.resource_health_evaluation_runs, public.resource_telemetry_observations,
        public.risk_score_history, public.security_hub_findings, public.soc2_control_evaluations,
        public.soc2_evidence_observations IN ACCESS EXCLUSIVE MODE';
END $$;
SET LOCAL statement_timeout = 0;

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
  IF org IS NULL OR org !~* '^[0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12}$' OR to_regclass('public.aws_accounts') IS NULL THEN
    RETURN chosen IS NULL;
  END IF;
  RETURN (SELECT count(*) <= 1 AND COALESCE(bool_and(chosen IS NULL OR a.account_id = chosen), chosen IS NULL)
            FROM public.aws_accounts a WHERE a.org_id = org::uuid);
END $$;
REVOKE ALL ON FUNCTION public.current_aws_account_scope(), public.aws_account_scope_is_sole() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.current_aws_account_scope(), public.aws_account_scope_is_sole() TO devcontrol;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['account_security_findings','aws_resources','compliance_scans','cost_analysis_runs',
    'cost_finding_detections','cost_recommendations','framework_evaluation_runs','organization_security_hub_state',
    'resource_discovery_jobs','resource_health_evaluation_runs','risk_score_history','security_hub_findings',
    'soc2_control_evaluations','soc2_evidence_observations'] LOOP
    EXECUTE format('ALTER TABLE public.%I ADD COLUMN IF NOT EXISTS aws_account_id VARCHAR(12)', t);
    EXECUTE format('ALTER TABLE public.%I DROP CONSTRAINT IF EXISTS %I', t, t || '_aws_account_scope_digits');
    EXECUTE format('ALTER TABLE public.%I ADD CONSTRAINT %I CHECK (aws_account_id ~ ''^[0-9]{12}$'')', t, t || '_aws_account_scope_digits');
    EXECUTE format('ALTER TABLE public.%I ALTER COLUMN aws_account_id SET DEFAULT public.current_aws_account_scope()', t);
  END LOOP;
  FOREACH t IN ARRAY ARRAY['account_security_findings','aws_resources','compliance_scans','cost_analysis_runs',
    'cost_anomaly_credit_evidence','cost_anomaly_days','cost_anomaly_runs','cost_finding_detections','cost_recommendations',
    'framework_evaluation_runs','observability_collection_scopes','organization_security_hub_state','resource_discovery_jobs',
    'resource_health_evaluation_runs','resource_telemetry_observations','security_hub_findings','soc2_control_evaluations',
    'soc2_evidence_observations'] LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', t || '_aws_account_scope', t);
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', t || '_aws_account_scope_insert', t);
    EXECUTE format($p$CREATE POLICY %I ON public.%I AS RESTRICTIVE FOR ALL USING (
        aws_account_id = (SELECT public.current_aws_account_scope())
        OR ((aws_account_id IS NULL OR (SELECT public.current_aws_account_scope()) IS NULL) AND (SELECT public.aws_account_scope_is_sole())))$p$, t || '_aws_account_scope', t);
    EXECUTE format($p$CREATE POLICY %I ON public.%I AS RESTRICTIVE FOR INSERT WITH CHECK (
        aws_account_id = (SELECT public.current_aws_account_scope())
        OR ((SELECT public.current_aws_account_scope()) IS NULL AND (SELECT public.aws_account_scope_is_sole())))$p$, t || '_aws_account_scope_insert', t);
  END LOOP;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS aws_resources_account_arn_uidx ON public.aws_resources (organization_id, COALESCE(aws_account_id, ''), resource_arn);
CREATE UNIQUE INDEX IF NOT EXISTS cost_recommendations_account_active_uidx ON public.cost_recommendations (organization_id, COALESCE(aws_account_id, ''), resource_id, issue) WHERE status = 'ACTIVE';
CREATE UNIQUE INDEX IF NOT EXISTS cost_finding_detections_account_uidx ON public.cost_finding_detections (organization_id, COALESCE(aws_account_id, ''), resource_id, issue);
CREATE UNIQUE INDEX IF NOT EXISTS account_security_findings_account_uidx ON public.account_security_findings (organization_id, COALESCE(aws_account_id, ''), finding_key);
CREATE UNIQUE INDEX IF NOT EXISTS security_hub_findings_account_uidx ON public.security_hub_findings (organization_id, COALESCE(aws_account_id, ''), finding_id);
CREATE UNIQUE INDEX IF NOT EXISTS organization_security_hub_state_account_uidx ON public.organization_security_hub_state (organization_id, COALESCE(aws_account_id, ''));
CREATE UNIQUE INDEX IF NOT EXISTS soc2_evidence_observations_account_uidx ON public.soc2_evidence_observations (organization_id, COALESCE(aws_account_id, ''), criterion_id, resource_type, COALESCE(resource_arn, ''));
CREATE UNIQUE INDEX IF NOT EXISTS soc2_control_evaluations_account_uidx ON public.soc2_control_evaluations (organization_id, COALESCE(aws_account_id, ''), criterion_id);
CREATE UNIQUE INDEX IF NOT EXISTS risk_score_history_account_uidx ON public.risk_score_history (organization_id, COALESCE(aws_account_id, ''), snapshot_date);

CREATE TEMP TABLE v1a_sole_accounts (org_id uuid PRIMARY KEY, account_id varchar(12) NOT NULL, connection_id uuid NOT NULL) ON COMMIT DROP;
DO $$
DECLARE t text; n bigint;
BEGIN
  IF to_regclass('public.aws_accounts') IS NULL THEN RAISE NOTICE 'aws_accounts does not exist; backfill skipped.'; RETURN; END IF;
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
  ALTER TABLE public.aws_resources DISABLE TRIGGER update_aws_resources_updated_at;
  FOREACH t IN ARRAY ARRAY['account_security_findings','aws_resources','compliance_scans','cost_analysis_runs',
    'cost_finding_detections','cost_recommendations','framework_evaluation_runs','organization_security_hub_state',
    'resource_discovery_jobs','resource_health_evaluation_runs','risk_score_history','security_hub_findings',
    'soc2_control_evaluations','soc2_evidence_observations'] LOOP
    EXECUTE format('UPDATE public.%I x SET aws_account_id = s.account_id FROM v1a_sole_accounts s WHERE x.organization_id = s.org_id AND x.aws_account_id IS NULL', t);
    GET DIAGNOSTICS n = ROW_COUNT;
    RAISE NOTICE '%: % row(s) attributed', t, n;
  END LOOP;
  ALTER TABLE public.aws_resources ENABLE TRIGGER update_aws_resources_updated_at;
END $$;
