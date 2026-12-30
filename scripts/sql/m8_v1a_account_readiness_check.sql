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
--           backfill = 'leave unattributed': any other case.
--   trace_rows / trace_tables  stored rows that name another account, and in how many tables.
--   trace_connection           risk snapshots and remediation runs of another connection.
--   rows_before_connection     rows older than the connection. No proof, so it does not change
--                              'backfill', but it can be all that a past switch left.
-- Report 3 says which tables the traces are in. Report 4 lists every table that was read.
--
-- Any workspace with a trace, or with rows_before_connection, above 0: stop and take it to the
-- founder before migrating. Rows under an earlier account stop showing once the migration is in
-- (they are kept). A Security Hub administrator's member accounts, or a resource shared from
-- another account, also count as traces: that is the safe side.
--
-- WHAT IS READ: every row, whole, of every table that belongs to a workspace, found from the
-- catalog (aws_accounts is what they are compared with). WHAT NAMES AN ACCOUNT: the account field
-- of an ARN, a stored text of exactly twelve digits, AWS::::Account:, and twelve digits in a name or a sentence
-- (logs-111122223333-us-east-1), unless they read as a date and time, year first. Not seen: an
-- account that is stored nowhere, and a plain JSON number.
-- The rule here and in the migration are the same; a test runs both on the same data.
-- Reading every row takes a while on a large database: 5 minutes at most, then it stops.

BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL statement_timeout = '5min';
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
checked AS (
  SELECT c.relname::text AS name, 't.' || quote_ident(w.attname) AS workspace
    FROM pg_class c JOIN pg_attribute w ON w.attrelid = c.oid AND w.attname IN ('organization_id', 'org_id') AND NOT w.attisdropped
   WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p') AND NOT c.relispartition AND c.relname <> 'aws_accounts'
  UNION ALL SELECT x.r, x.w FROM (VALUES
    ('organizations', 't.id'),
    ('remediation_audit_log', '(SELECT w.organization_id FROM public.remediation_workflows w WHERE w.id = t.workflow_id)'),
    ('scheduled_report_executions', '(SELECT r.organization_id FROM public.scheduled_reports r WHERE r.id = t.scheduled_report_id)')) x(r, w)
   WHERE to_regclass('public.' || x.r) IS NOT NULL
),
trace AS (
  -- One read per table; it returns counts, and the accounts never leave it.
  SELECT x.org_id, t.name, x.n
    FROM checked t
    CROSS JOIN LATERAL xmltable('/table/row' PASSING query_to_xml(format($q$
        SELECT c.org_id, count(DISTINCT t.ctid) AS n
          FROM (SELECT org_id, min(account_id) AS account_id FROM public.aws_accounts WHERE org_id IS NOT NULL GROUP BY org_id) c
          JOIN public.%I t ON %s = c.org_id
         CROSS JOIN LATERAL regexp_matches(CASE WHEN replace(to_jsonb(t)::text, c.account_id, 'x') ~ '[0-9]{12}' THEN to_jsonb(t)::text END, %L, 'g') m
         WHERE COALESCE(m[1], m[2], m[3], m[4]) <> c.account_id
         GROUP BY c.org_id$q$, t.name, t.workspace,
      'arn:[^:"[:space:]]*:[^:"[:space:]]*:[^:"[:space:]]*:([0-9]{12}):|"([0-9]{12})"|AWS::::Account:([0-9]{12})|(?<=[A-Za-z0-9](?:[-_./( =]|: ?))(?<!-[0-9a-f]{4}-)(?!20[0-9]{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12][0-9]|3[01]))([0-9]{12})(?![0-9A-Za-z])'),
      false, false, '') COLUMNS org_id uuid PATH 'org_id', n bigint PATH 'n') x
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
),
numbered AS (
  SELECT w.org_id, 'W' || row_number() OVER (ORDER BY g.created_at NULLS LAST, w.org_id) AS workspace, row_number() OVER (ORDER BY g.created_at NULLS LAST, w.org_id) AS n
    FROM (SELECT org_id FROM conn UNION SELECT org_id FROM rows_of) w LEFT JOIN public.organizations g ON g.id = w.org_id
)
SELECT w.workspace,
       COALESCE(c.connections, 0) AS connections, COALESCE(c.active, 0) AS active,
       COALESCE(t.n, 0) AS trace_rows, COALESCE(t.tables, 0) AS trace_tables, COALESCE(oc.n, 0) AS trace_connection,
       COALESCE(r.existing_rows, 0) AS rows_without_account,
       COALESCE(r.before_connection, 0) AS rows_before_connection,
       CASE WHEN COALESCE(c.sole, false) AND t.org_id IS NULL AND oc.org_id IS NULL THEN 'assign' ELSE 'leave unattributed' END AS backfill
  FROM numbered w
  LEFT JOIN conn c ON c.org_id = w.org_id
  LEFT JOIN (SELECT org_id, sum(n) AS n, count(*) AS tables FROM trace GROUP BY org_id) t ON t.org_id = w.org_id
  LEFT JOIN other_connection oc ON oc.org_id = w.org_id
  LEFT JOIN rows_of r ON r.org_id = w.org_id
 ORDER BY w.n;

\echo 'Report 3: the tables that name another account (no line: none does)'
WITH conn AS (
  SELECT org_id, count(*) AS connections, count(*) FILTER (WHERE status = 'active') AS active,
         min(account_id) AS account_id, min(id::text)::uuid AS connection_id, min(connected_at)::timestamptz AS connected_at,
         count(*) = 1 AND bool_and(status = 'active') AND bool_and(account_id ~ '^[0-9]{12}$')
           AND bool_and(COALESCE(substring(role_arn from '^arn:[^:]*:iam::([0-9]{12}):'), '') = account_id) AS sole
    FROM public.aws_accounts WHERE org_id IS NOT NULL GROUP BY org_id
),
checked AS (
  SELECT c.relname::text AS name, 't.' || quote_ident(w.attname) AS workspace
    FROM pg_class c JOIN pg_attribute w ON w.attrelid = c.oid AND w.attname IN ('organization_id', 'org_id') AND NOT w.attisdropped
   WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p') AND NOT c.relispartition AND c.relname <> 'aws_accounts'
  UNION ALL SELECT x.r, x.w FROM (VALUES
    ('organizations', 't.id'),
    ('remediation_audit_log', '(SELECT w.organization_id FROM public.remediation_workflows w WHERE w.id = t.workflow_id)'),
    ('scheduled_report_executions', '(SELECT r.organization_id FROM public.scheduled_reports r WHERE r.id = t.scheduled_report_id)')) x(r, w)
   WHERE to_regclass('public.' || x.r) IS NOT NULL
),
trace AS (
  -- One read per table; it returns counts, and the accounts never leave it.
  SELECT x.org_id, t.name, x.n
    FROM checked t
    CROSS JOIN LATERAL xmltable('/table/row' PASSING query_to_xml(format($q$
        SELECT c.org_id, count(DISTINCT t.ctid) AS n
          FROM (SELECT org_id, min(account_id) AS account_id FROM public.aws_accounts WHERE org_id IS NOT NULL GROUP BY org_id) c
          JOIN public.%I t ON %s = c.org_id
         CROSS JOIN LATERAL regexp_matches(CASE WHEN replace(to_jsonb(t)::text, c.account_id, 'x') ~ '[0-9]{12}' THEN to_jsonb(t)::text END, %L, 'g') m
         WHERE COALESCE(m[1], m[2], m[3], m[4]) <> c.account_id
         GROUP BY c.org_id$q$, t.name, t.workspace,
      'arn:[^:"[:space:]]*:[^:"[:space:]]*:[^:"[:space:]]*:([0-9]{12}):|"([0-9]{12})"|AWS::::Account:([0-9]{12})|(?<=[A-Za-z0-9](?:[-_./( =]|: ?))(?<!-[0-9a-f]{4}-)(?!20[0-9]{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12][0-9]|3[01]))([0-9]{12})(?![0-9A-Za-z])'),
      false, false, '') COLUMNS org_id uuid PATH 'org_id', n bigint PATH 'n') x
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
),
numbered AS (
  SELECT w.org_id, 'W' || row_number() OVER (ORDER BY g.created_at NULLS LAST, w.org_id) AS workspace, row_number() OVER (ORDER BY g.created_at NULLS LAST, w.org_id) AS n
    FROM (SELECT org_id FROM conn UNION SELECT org_id FROM rows_of) w LEFT JOIN public.organizations g ON g.id = w.org_id
)
SELECT w.workspace, t.name AS trace_table, t.n AS trace_rows
  FROM trace t JOIN numbered w ON w.org_id = t.org_id
 ORDER BY w.n, t.name;

\echo 'Report 4: the tables read'
WITH checked AS (
  SELECT c.relname::text AS name, 't.' || quote_ident(w.attname) AS workspace
    FROM pg_class c JOIN pg_attribute w ON w.attrelid = c.oid AND w.attname IN ('organization_id', 'org_id') AND NOT w.attisdropped
   WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p') AND NOT c.relispartition AND c.relname <> 'aws_accounts'
  UNION ALL SELECT x.r, x.w FROM (VALUES
    ('organizations', 't.id'),
    ('remediation_audit_log', '(SELECT w.organization_id FROM public.remediation_workflows w WHERE w.id = t.workflow_id)'),
    ('scheduled_report_executions', '(SELECT r.organization_id FROM public.scheduled_reports r WHERE r.id = t.scheduled_report_id)')) x(r, w)
   WHERE to_regclass('public.' || x.r) IS NOT NULL
)
SELECT name AS table_read FROM checked ORDER BY 1;

ROLLBACK;
