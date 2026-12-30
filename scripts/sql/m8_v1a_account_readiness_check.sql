-- M8 V1-A: the read-only check to run on production BEFORE 202701031200_add_aws_account_scope.sql
-- (founder decision V-7; repeats Q-3). It answers one question per workspace: will the backfill
-- give its existing rows its only AWS account, or leave them unattributed?
--
--   psql -X -v ON_ERROR_STOP=1 -d <database> -f m8_v1a_account_readiness_check.sql
--
-- Run it as postgres (row level security would hide rows from devcontrol). READ ONLY transaction:
-- PostgreSQL refuses any write. Prints counts only: no ID, ARN, name or date. Workspaces are W1,
-- W2, ... in order of creation, only those with an AWS connection or rows to attribute.
--
-- Report 1 must show 0 everywhere, or do NOT run the migration.
-- Report 2, backfill = 'assign': one connection, active, and no trace of another account.
--           backfill = 'leave unattributed': any other case. Each trace column says what was found.
-- Any workspace with a trace > 0: stop and take it to the founder before migrating.
-- The rule here and in the migration are the same; a test runs both on the same data.

BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL statement_timeout = '30s';
SET LOCAL lock_timeout = '2s';

\echo 'Report 1: must all be 0'
SELECT count(*) FILTER (WHERE status = 'active' AND account_id ~ '^[0-9]{12}$'
                          AND COALESCE(substring(role_arn from '^arn:[^:]*:iam::([0-9]{12}):'), '') <> account_id) AS id_and_role_disagree,
       count(*) FILTER (WHERE status = 'active' AND account_id !~ '^[0-9]{12}$') AS active_without_12_digits,
       (SELECT count(*) FROM (SELECT 1 FROM public.aws_accounts GROUP BY org_id HAVING count(*) > 1) w) AS workspaces_with_2_connections
  FROM public.aws_accounts;

\echo 'Report 2: one line per workspace'
WITH conn AS (
  SELECT org_id, count(*) AS connections, count(*) FILTER (WHERE status = 'active') AS active,
         min(account_id) AS account_id, min(id::text)::uuid AS connection_id, min(connected_at)::timestamptz AS connected_at,
         count(*) = 1 AND bool_and(status = 'active') AND bool_and(account_id ~ '^[0-9]{12}$')
           AND bool_and(COALESCE(substring(role_arn from '^arn:[^:]*:iam::([0-9]{12}):'), '') = account_id) AS sole
    FROM public.aws_accounts WHERE org_id IS NOT NULL GROUP BY org_id
),
seen(o, a, source) AS (
  SELECT organization_id, aws_account_id::text, 'scan' FROM public.resource_discovery_jobs WHERE aws_account_id IS NOT NULL
  UNION ALL SELECT organization_id, aws_account_id, 'scan' FROM public.aws_account_regions
  UNION ALL SELECT organization_id, aws_account_id, 'scan' FROM public.aws_scan_leases
  UNION ALL SELECT organization_id, aws_account_id, 'scan' FROM public.resource_telemetry_observations
  UNION ALL SELECT organization_id, aws_account_id, 'scan' FROM public.observability_collection_scopes
  UNION ALL SELECT organization_id, aws_account_id, 'anomaly' FROM public.cost_anomaly_runs
  UNION ALL SELECT organization_id, aws_account_id, 'anomaly' FROM public.cost_anomaly_days
  UNION ALL SELECT organization_id, aws_account_id, 'anomaly' FROM public.cost_anomaly_credit_evidence
  UNION ALL SELECT organization_id, aws_account_id, 'decision' FROM public.aws_preserved_customer_decisions
  UNION ALL SELECT organization_id, substring(resource_arn from '^arn:[^:]*:[^:]*:[^:]*:([0-9]{12}):'), 'arn' FROM public.aws_resources
  UNION ALL SELECT organization_id, substring(resource_arn from '^arn:[^:]*:[^:]*:[^:]*:([0-9]{12}):'), 'arn' FROM public.soc2_evidence_observations
  UNION ALL SELECT organization_id, metadata->>'awsAccountId', 'audit' FROM public.audit_logs WHERE action LIKE 'aws\_account.%'
),
trace AS (
  SELECT c.org_id,
         count(*) FILTER (WHERE s.source = 'scan') AS scan, count(*) FILTER (WHERE s.source = 'anomaly') AS anomaly,
         count(*) FILTER (WHERE s.source = 'decision') AS decision, count(*) FILTER (WHERE s.source = 'arn') AS arn,
         count(*) FILTER (WHERE s.source = 'audit') AS audit
    FROM conn c JOIN seen s ON s.o = c.org_id AND s.a IS NOT NULL AND s.a <> c.account_id GROUP BY c.org_id
),
other_connection AS (
  SELECT x.organization_id AS org_id, count(*) AS n
    FROM (SELECT organization_id, aws_connection_id FROM public.risk_score_history
          UNION ALL SELECT organization_id, aws_connection_id FROM public.remediation_executions) x
    JOIN conn c ON c.org_id = x.organization_id AND x.aws_connection_id <> c.connection_id
   GROUP BY x.organization_id
),
existing(o, created_at) AS (
  SELECT organization_id, created_at FROM public.aws_resources
  UNION ALL SELECT organization_id, created_at FROM public.cost_recommendations
  UNION ALL SELECT organization_id, observed_at FROM public.cost_finding_detections
  UNION ALL SELECT organization_id, created_at FROM public.account_security_findings
  UNION ALL SELECT organization_id, created_at FROM public.security_hub_findings
  UNION ALL SELECT organization_id, NULL FROM public.organization_security_hub_state
  UNION ALL SELECT organization_id, created_at FROM public.soc2_evidence_observations
  UNION ALL SELECT organization_id, computed_at FROM public.soc2_control_evaluations
  UNION ALL SELECT organization_id, created_at::timestamptz FROM public.risk_score_history
  UNION ALL SELECT organization_id, created_at FROM public.cost_analysis_runs
  UNION ALL SELECT organization_id, created_at FROM public.compliance_scans
  UNION ALL SELECT organization_id, started_at FROM public.framework_evaluation_runs
  UNION ALL SELECT organization_id, NULL FROM public.resource_health_evaluation_runs
  UNION ALL SELECT organization_id, created_at FROM public.resource_discovery_jobs WHERE aws_account_id IS NULL
),
rows_of AS (
  SELECT e.o AS org_id, count(*) AS existing_rows, count(*) FILTER (WHERE e.created_at < c.connected_at) AS before_connection
    FROM existing e LEFT JOIN conn c ON c.org_id = e.o GROUP BY e.o
)
SELECT 'W' || row_number() OVER (ORDER BY g.created_at NULLS LAST, w.org_id) AS workspace,
       COALESCE(c.connections, 0) AS connections, COALESCE(c.active, 0) AS active,
       COALESCE(t.scan, 0) AS trace_scan, COALESCE(t.anomaly, 0) AS trace_anomaly, COALESCE(t.decision, 0) AS trace_decision,
       COALESCE(t.arn, 0) AS trace_arn, COALESCE(t.audit, 0) AS trace_audit, COALESCE(oc.n, 0) AS trace_connection,
       COALESCE(r.existing_rows, 0) AS rows_without_account,
       COALESCE(r.before_connection, 0) AS rows_before_connection_info_only,
       CASE WHEN COALESCE(c.sole, false) AND t.org_id IS NULL AND oc.org_id IS NULL THEN 'assign' ELSE 'leave unattributed' END AS backfill
  FROM (SELECT org_id FROM conn UNION SELECT org_id FROM rows_of) w
  LEFT JOIN public.organizations g ON g.id = w.org_id
  LEFT JOIN conn c ON c.org_id = w.org_id
  LEFT JOIN trace t ON t.org_id = w.org_id
  LEFT JOIN other_connection oc ON oc.org_id = w.org_id
  LEFT JOIN rows_of r ON r.org_id = w.org_id
 ORDER BY g.created_at NULLS LAST, w.org_id;

ROLLBACK;
