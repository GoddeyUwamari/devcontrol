SET LOCAL lock_timeout = '5s'; SET LOCAL statement_timeout = '5s';
DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['account_security_findings','aws_resources','compliance_scans','cost_analysis_runs',
    'cost_anomaly_credit_evidence','cost_anomaly_days','cost_anomaly_runs','cost_finding_detections','cost_recommendations',
    'framework_evaluation_runs','observability_collection_scopes','organization_security_hub_state','resource_discovery_jobs',
    'resource_health_evaluation_runs','resource_telemetry_observations','security_hub_findings','soc2_control_evaluations',
    'soc2_evidence_observations'] LOOP
    EXECUTE format('DROP POLICY %I ON public.%I', t || '_aws_account_scope', t);
    EXECUTE format('DROP POLICY %I ON public.%I', t || '_aws_account_scope_insert', t);
  END LOOP;
  FOREACH t IN ARRAY ARRAY['account_security_findings','aws_resources','compliance_scans','cost_analysis_runs',
    'cost_finding_detections','cost_recommendations','framework_evaluation_runs','organization_security_hub_state',
    'resource_health_evaluation_runs','risk_score_history','security_hub_findings',
    'soc2_control_evaluations','soc2_evidence_observations'] LOOP
    EXECUTE format('ALTER TABLE public.%I DROP COLUMN aws_account_id', t);
  END LOOP;
END $$;
-- resource_discovery_jobs.aws_account_id is older than this migration: kept, with its values.
ALTER TABLE public.resource_discovery_jobs DROP CONSTRAINT resource_discovery_jobs_aws_account_scope_digits, ALTER COLUMN aws_account_id DROP DEFAULT;
DROP FUNCTION public.current_aws_account_scope(), public.aws_account_scope_is_sole();
